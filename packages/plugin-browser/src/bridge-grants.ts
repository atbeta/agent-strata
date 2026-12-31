import { randomBytes } from "node:crypto";
import type { BridgeState } from "./bridge-state";
import {
  BrowserError,
  OPENED_TAB_TTL_MS,
  normalizeTabs,
  readJson,
  tryCloseSocket,
  trySendFrame,
  type BrowserGrant,
  type Connection,
  type OpenedPage,
} from "./bridge-types";
import {
  PAIRING_ALPHABET,
  PAIRING_CODE_LENGTH,
  errorMessage,
  isHttpUrl,
  originOf,
  type BrowserAccessMode,
  type StateFrame,
  type TabInfo,
  type WireGrant,
} from "./protocol";

export function wireGrant(grant: BrowserGrant): WireGrant {
  return {
    id: grant.id,
    tabId: grant.tabId,
    origin: grant.origin,
    url: grant.url,
    title: grant.title,
    status: grant.status,
    ...(grant.reason ? { reason: grant.reason } : {}),
    createdBy: grant.createdBy,
    createdAt: grant.createdAt,
    lastUsedAt: grant.lastUsedAt,
  };
}

export function settingsGrant(grant: BrowserGrant) {
  return {
    ...wireGrant(grant),
    clientId: grant.clientId,
  };
}

export function grantForTab(state: BridgeState, clientId: string, tabId: number): BrowserGrant | undefined {
  for (const grant of state.grants.values()) {
    if (grant.clientId === clientId && grant.tabId === tabId) return grant;
  }
  return undefined;
}

export function dropGrant(state: BridgeState, grant: BrowserGrant): void {
  state.grants.delete(grant.id);
  state.lastActor.delete(grant.id);
  for (const [sessionId, pageId] of state.activePage) {
    if (pageId === grant.id) state.activePage.delete(sessionId);
  }
}

export function dropGrantsFor(state: BridgeState, clientId: string): void {
  for (const grant of [...state.grants.values()]) {
    if (grant.clientId === clientId) dropGrant(state, grant);
  }
}

export function excludeTab(state: BridgeState, clientId: string, tabId: number): void {
  let set = state.excludedTabs.get(clientId);
  if (!set) {
    set = new Set();
    state.excludedTabs.set(clientId, set);
  }
  set.add(tabId);
}

export function releaseGrant(state: BridgeState, grant: BrowserGrant): void {
  if (state.store.accessMode() === "shared") excludeTab(state, grant.clientId, grant.tabId);
  dropGrant(state, grant);
}

export function persistResume(state: BridgeState, clientId?: string): void {
  const ids =
    clientId !== undefined
      ? [clientId]
      : [
          ...new Set([
            ...state.browserSessions.keys(),
            ...state.store
              .clients()
              .map((client) => client.browserClientId)
              .filter((value): value is string => typeof value === "string"),
          ]),
        ];
  for (const id of ids) {
    const browserSessionId = state.browserSessions.get(id);
    if (!browserSessionId) continue;
    const grants = [...state.grants.values()].filter((grant) => grant.clientId === id).map((grant) => wireGrant(grant));
    const excluded = [...(state.excludedTabs.get(id) ?? [])];
    if (grants.length === 0 && excluded.length === 0) state.store.clearResume(id);
    else state.store.setResume(id, { browserSessionId, grants, excluded });
  }
}

export function pushState(state: BridgeState, clientId?: string): void {
  for (const conn of state.byClient.values()) {
    if (clientId !== undefined && conn.clientId !== clientId) continue;
    if (!conn.clientId) continue;
    const frame: StateFrame = {
      t: "state",
      mode: state.store.accessMode(),
      protectedOrigins: [...state.protectedOrigins],
      grants: [...state.grants.values()]
        .filter((grant) => grant.clientId === conn.clientId)
        .map((grant) => wireGrant(grant)),
    };
    trySendFrame(conn.ws, frame);
  }
  try {
    persistResume(state, clientId);
  } catch (error) {
    state.options.logger?.warn("could not save the browser grant list", errorMessage(error));
  }
}

export function sweepGrants(state: BridgeState, now = state.now()): void {
  if (!state.idleMs) return;
  let changed = false;
  for (const grant of [...state.grants.values()]) {
    if (now - grant.lastUsedAt > state.idleMs) {
      dropGrant(state, grant);
      changed = true;
    }
  }
  if (changed) pushState(state);
}

export function reconcileExplicitGrants(
  state: BridgeState,
  clientId: string,
  existingTabIds: ReadonlySet<number>,
): void {
  let changed = false;
  for (const grant of [...state.grants.values()]) {
    if (grant.clientId !== clientId || grant.createdBy === "shared") continue;
    if (!existingTabIds.has(grant.tabId)) {
      dropGrant(state, grant);
      changed = true;
    }
  }
  if (changed) pushState(state, clientId);
}

export function restoreGrants(
  state: BridgeState,
  clientId: string,
  saved: { browserSessionId: string; grants: WireGrant[]; excluded: number[] },
): void {
  const now = state.now();
  for (const wire of saved.grants) {
    if (!wire || typeof wire.id !== "string" || typeof wire.tabId !== "number" || typeof wire.url !== "string") continue;
    const origin = typeof wire.origin === "string" && wire.origin ? wire.origin : originOf(wire.url);
    if (!origin) continue;
    const createdBy =
      wire.createdBy === "user" || wire.createdBy === "agent" || wire.createdBy === "shared" ? wire.createdBy : "user";
    if (createdBy === "shared" && state.store.accessMode() !== "shared") continue;
    const grant: BrowserGrant = {
      id: wire.id,
      clientId,
      tabId: wire.tabId,
      origin,
      url: wire.url,
      title: typeof wire.title === "string" ? wire.title : "",
      createdBy,
      createdAt: typeof wire.createdAt === "number" ? wire.createdAt : now,
      lastUsedAt: typeof wire.lastUsedAt === "number" ? wire.lastUsedAt : now,
      status: wire.status === "paused" || wire.status === "blocked" ? wire.status : "active",
      ...(typeof wire.reason === "string" ? { reason: wire.reason } : {}),
    };
    state.grants.set(grant.id, grant);
  }
  if (saved.excluded.length > 0) {
    const excluded = new Set(saved.excluded.filter((tabId) => Number.isInteger(tabId)));
    if (excluded.size > 0) state.excludedTabs.set(clientId, excluded);
  }
}

export function syncSharedTabs(
  state: BridgeState,
  clientId: string,
  tabs: Map<number, TabInfo>,
  push = true,
): void {
  if (state.store.accessMode() !== "shared") return;
  const excluded = state.excludedTabs.get(clientId);
  let changed = false;
  for (const grant of [...state.grants.values()]) {
    if (grant.clientId !== clientId || grant.createdBy !== "shared") continue;
    if (excluded?.has(grant.tabId)) {
      dropGrant(state, grant);
      changed = true;
      continue;
    }
    const tab = tabs.get(grant.tabId);
    const origin = tab ? originOf(tab.url) : undefined;
    if (!tab || !origin) {
      dropGrant(state, grant);
      changed = true;
      continue;
    }
    if (grant.url !== tab.url || grant.title !== tab.title || grant.origin !== origin) {
      grant.url = tab.url;
      grant.title = tab.title;
      grant.origin = origin;
      changed = true;
    }
  }
  for (const tab of tabs.values()) {
    if (excluded?.has(tab.tabId)) continue;
    if (grantForTab(state, clientId, tab.tabId)) continue;
    const origin = originOf(tab.url);
    if (!origin) continue;
    const now = state.now();
    const grant: BrowserGrant = {
      id: `p_${randomBytes(6).toString("hex")}`,
      clientId,
      tabId: tab.tabId,
      origin,
      url: tab.url,
      title: tab.title,
      createdBy: "shared",
      createdAt: now,
      lastUsedAt: now,
      status: "active",
    };
    state.grants.set(grant.id, grant);
    changed = true;
  }
  if (changed && push) pushState(state, clientId);
}

export function setTabs(state: BridgeState, conn: Connection, raw: unknown): void {
  if (!conn.clientId) return;
  const tabs = normalizeTabs(raw);
  const byTab = new Map(tabs.map((tab) => [tab.tabId, tab] as const));
  state.tabsByClient.set(conn.clientId, byTab);
  if (conn.reconcileGrants) {
    conn.reconcileGrants = false;
    reconcileExplicitGrants(state, conn.clientId, new Set(byTab.keys()));
  }
  syncSharedTabs(state, conn.clientId, byTab);
}

export function tabsFor(state: BridgeState, clientId: string): TabInfo[] {
  return [...(state.tabsByClient.get(clientId)?.values() ?? [])];
}

export function createPairingCode(state: BridgeState): { code: string; expiresAt: number } {
  let code = "";
  for (let i = 0; i < PAIRING_CODE_LENGTH; i++) {
    code += PAIRING_ALPHABET[randomBytes(1)[0]! % PAIRING_ALPHABET.length]!;
  }
  const expiresAt = state.now() + state.pairingTtlMs;
  state.pairing = { code, expiresAt };
  return { code, expiresAt };
}

export function stopAllGrants(state: BridgeState): { revoked: number; mode: BrowserAccessMode } {
  const all = [...state.grants.values()];
  for (const grant of all) dropGrant(state, grant);
  state.excludedTabs.clear();
  state.openedTabs.clear();
  state.store.clearAllResume();
  state.store.setAccessMode("strict");
  pushState(state);
  return { revoked: all.length, mode: "strict" };
}

export function changeAccessMode(state: BridgeState, mode: BrowserAccessMode): void {
  state.store.setAccessMode(mode);
  state.excludedTabs.clear();
  if (mode === "strict") {
    for (const grant of [...state.grants.values()]) {
      if (grant.createdBy === "shared") dropGrant(state, grant);
    }
  } else {
    for (const [clientId, tabs] of state.tabsByClient) {
      if (state.byClient.has(clientId)) syncSharedTabs(state, clientId, tabs, false);
    }
  }
  pushState(state);
}

export function createGrantFromBody(
  state: BridgeState,
  body: Record<string, unknown>,
  createdBy: "user" | "agent",
): BrowserGrant {
  const tabId = typeof body.tabId === "number" && Number.isInteger(body.tabId) ? body.tabId : undefined;
  if (tabId === undefined) throw new BrowserError("tabId is required");
  let clientId = typeof body.clientId === "string" ? body.clientId : undefined;
  if (!clientId) {
    const matches = [...state.tabsByClient.entries()].filter(([id, tabs]) => state.byClient.has(id) && tabs.has(tabId));
    if (matches.length !== 1) throw new BrowserError("clientId is required to tell Chrome instances apart", "ambiguous_client", 409);
    clientId = matches[0]![0];
  }
  if (!state.byClient.has(clientId)) throw new BrowserError("Chrome is not connected", "not_connected", 409);
  const tab = state.tabsByClient.get(clientId)?.get(tabId);
  if (!tab) throw new BrowserError("no such tab — it may have been closed or is not a normal web page", "no_such_tab", 404);
  const origin = originOf(tab.url);
  if (!origin) throw new BrowserError("only http(s) pages can be granted", "not_http", 400);

  state.excludedTabs.get(clientId)?.delete(tabId);
  const existing = grantForTab(state, clientId, tabId);
  const now = state.now();
  if (existing) {
    Object.assign(existing, {
      url: tab.url,
      title: tab.title,
      origin,
      lastUsedAt: now,
      status: "active",
      createdBy,
    });
    existing.reason = undefined;
    pushState(state, clientId);
    return existing;
  }
  const grant: BrowserGrant = {
    id: `p_${randomBytes(6).toString("hex")}`,
    clientId,
    tabId,
    origin,
    url: tab.url,
    title: tab.title,
    createdBy,
    createdAt: now,
    lastUsedAt: now,
    status: "active",
  };
  state.grants.set(grant.id, grant);
  pushState(state, clientId);
  return grant;
}

export function patchGrant(state: BridgeState, id: string, body: Record<string, unknown>): BrowserGrant {
  const grant = state.grants.get(id);
  if (!grant) throw new BrowserError("no such grant", "no_such_grant", 404);
  if (body.retry === true && grant.status === "blocked") {
    grant.status = "active";
    grant.reason = undefined;
  }
  pushState(state, grant.clientId);
  return grant;
}

export function revokeGrant(state: BridgeState, id: string): void {
  const grant = state.grants.get(id);
  if (!grant) throw new BrowserError("no such grant", "no_such_grant", 404);
  releaseGrant(state, grant);
  pushState(state, grant.clientId);
}

export function revokeClient(state: BridgeState, id: string): void {
  const paired = state.store.get(id);
  if (!paired) throw new BrowserError("no such pairing", "no_such_client", 404);
  const offlineClientId = paired.browserClientId;
  state.store.revoke(id);
  if (offlineClientId) {
    dropGrantsFor(state, offlineClientId);
    state.excludedTabs.delete(offlineClientId);
    state.browserSessions.delete(offlineClientId);
    state.tabsByClient.delete(offlineClientId);
    state.store.clearResume(offlineClientId);
  }
  for (const [clientId, conn] of [...state.byClient.entries()]) {
    if (conn.credentialId !== id) continue;
    for (const grant of [...state.grants.values()]) {
      if (grant.clientId === clientId) dropGrant(state, grant);
    }
    state.excludedTabs.delete(clientId);
    state.browserSessions.delete(clientId);
    state.tabsByClient.delete(clientId);
    state.store.clearResume(clientId);
    state.byClient.delete(clientId);
    tryCloseSocket(conn.ws, 4003, "pairing revoked");
  }
}

export function settingsState(state: BridgeState) {
  const now = state.now();
  sweepGrants(state, now);
  const connectedCredentials = new Set<string>();
  for (const conn of state.byClient.values()) {
    if (conn.credentialId) connectedCredentials.add(conn.credentialId);
  }
  const clients = state.store.clients().map((client) => ({
    id: client.id,
    extensionId: client.extensionId,
    extensionVersion: client.extensionVersion,
    pairedAt: client.pairedAt,
    lastSeenAt: client.lastSeenAt,
    connected: connectedCredentials.has(client.id),
  }));
  const tabs: Record<string, unknown>[] = [];
  for (const [clientId, byTab] of state.tabsByClient) {
    if (!state.byClient.has(clientId)) continue;
    for (const tab of byTab.values()) {
      const grant = grantForTab(state, clientId, tab.tabId);
      tabs.push({
        clientId,
        tabId: tab.tabId,
        title: tab.title,
        url: tab.url,
        windowId: tab.windowId,
        page: grant?.id,
      });
    }
  }
  return {
    paired: clients.length > 0,
    connected: state.byClient.size > 0,
    accessMode: state.store.accessMode(),
    pairingCode:
      state.pairing && state.pairing.expiresAt > now
        ? { code: state.pairing.code, expiresAt: state.pairing.expiresAt }
        : null,
    clients,
    tabs,
    grants: [...state.grants.values()].map((grant) => settingsGrant(grant)),
  };
}

export async function handleBridgeRoute(
  state: BridgeState,
  req: Request,
  subpath: string,
): Promise<Response | undefined> {
  const method = req.method.toUpperCase();
  const json = (data: unknown, status = 200) => Response.json(data, { status });
  try {
    if (subpath === "/state" && method === "GET") return json(settingsState(state));
    if (subpath === "/access-mode" && method === "PATCH") {
      const body = await readJson(req);
      const mode = body.mode === "strict" || body.mode === "shared" ? body.mode : undefined;
      if (!mode) throw new BrowserError('mode must be "strict" or "shared"', "bad_mode", 400);
      changeAccessMode(state, mode);
      return json({ mode });
    }
    if (subpath === "/pairing-code" && method === "POST") return json(createPairingCode(state));
    if (subpath === "/pairing-code" && method === "DELETE") {
      state.pairing = undefined;
      return json({ ok: true });
    }
    if (subpath === "/stop-all" && method === "POST") return json(stopAllGrants(state));
    if (subpath === "/grants" && method === "POST") {
      const body = await readJson(req);
      const grant = createGrantFromBody(state, body, "user");
      return json({ grant: settingsGrant(grant) }, 201);
    }
    const grantMatch = /^\/grants\/(p_[a-f0-9]+)$/.exec(subpath);
    if (grantMatch && method === "PATCH") {
      const body = await readJson(req);
      return json({ grant: settingsGrant(patchGrant(state, grantMatch[1]!, body)) });
    }
    if (grantMatch && method === "DELETE") {
      revokeGrant(state, grantMatch[1]!);
      return json({ ok: true });
    }
    const clientMatch = /^\/clients\/([A-Za-z0-9_-]+)$/.exec(subpath);
    if (clientMatch && method === "DELETE") {
      revokeClient(state, clientMatch[1]!);
      return json({ ok: true });
    }
    return undefined;
  } catch (error) {
    if (error instanceof BrowserError) return json({ error: error.message, code: error.code }, error.status);
    throw error;
  }
}

export function noteOpenedTab(state: BridgeState, clientId: string, event: Record<string, unknown>): void {
  const { tabId, openerTabId } = event;
  if (typeof tabId !== "number" || typeof openerTabId !== "number") return;
  const opener = grantForTab(state, clientId, openerTabId);
  const sessionId = opener ? state.lastActor.get(opener.id) : undefined;
  if (!opener || !sessionId) return;
  for (const [id, opened] of state.openedTabs) if (state.now() - opened.at > OPENED_TAB_TTL_MS) state.openedTabs.delete(id);
  state.openedTabs.set(`t_${randomBytes(4).toString("hex")}`, {
    clientId,
    tabId,
    sessionId,
    openerId: opener.id,
    url: typeof event.url === "string" ? event.url : "",
    at: state.now(),
    told: false,
  });
}

export function grantOpenedPage(
  state: BridgeState,
  clientId: string,
  tabId: number,
  result: OpenedPage | undefined,
  fallbackUrl: string,
  sessionId: string,
): BrowserGrant {
  const finalUrl = typeof result?.url === "string" && isHttpUrl(result.url) ? result.url : fallbackUrl;
  const origin = originOf(finalUrl);
  if (!origin) throw new BrowserError("the new tab did not end up on an http(s) page", "bad_open", 502);
  const now = state.now();
  const existing = grantForTab(state, clientId, tabId);
  const title = typeof result?.title === "string" ? result.title : (existing?.title ?? "");
  const errorPage = result?.errorPage === true;
  let grant: BrowserGrant;
  if (existing) {
    Object.assign(existing, { origin, url: finalUrl, title, createdBy: "agent", lastUsedAt: now, status: "active" });
    existing.reason = undefined;
    existing.detachCode = undefined;
    existing.errorPage = errorPage;
    state.excludedTabs.get(clientId)?.delete(tabId);
    grant = existing;
  } else {
    grant = {
      id: `p_${randomBytes(6).toString("hex")}`,
      clientId,
      tabId,
      origin,
      url: finalUrl,
      title,
      createdBy: "agent",
      createdAt: now,
      lastUsedAt: now,
      status: "active",
      ...(errorPage ? { errorPage: true } : {}),
    };
    state.grants.set(grant.id, grant);
  }
  state.activePage.set(sessionId, grant.id);
  const tabs = state.tabsByClient.get(clientId);
  tabs?.set(tabId, { tabId, url: finalUrl, title: grant.title });
  pushState(state, clientId);
  return grant;
}
