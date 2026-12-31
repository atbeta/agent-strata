import type {
  PluginSocket,
  PluginUpgradeContext,
  PluginUpgradeResult,
} from "@agent-strata/plugin-sdk";
import {
  changeAccessMode,
  createGrantFromBody,
  dropGrant,
  dropGrantsFor,
  excludeTab,
  grantForTab,
  noteOpenedTab,
  pushState,
  reconcileExplicitGrants,
  releaseGrant,
  restoreGrants,
  setTabs,
  stopAllGrants,
  tabsFor,
  wireGrant,
} from "./bridge-grants";
import type { BridgeState } from "./bridge-state";
import {
  ACTION_NOT_SENT_CODES,
  BrowserError,
  isLoopbackHostHeader,
  isLoopbackPeer,
  tryCloseSocket,
  trySendFrame,
  type Connection,
  type Pending,
} from "./bridge-types";
import {
  BROWSER_PROTOCOL,
  BRIDGE_PATH,
  MAX_FRAME_CHARS,
  errorMessage,
  isHttpUrl,
  isObject,
  normalizePairingCode,
  originOf,
  parseFrame,
  textIn,
  type EventFrame,
  type HelloFrame,
  type RequestFrame,
  type ResponseFrame,
} from "./protocol";
import { hashToken, newClientId, newToken, type PairedClient } from "./store";

function rejectAndClose(conn: Connection, code: string, message: string): void {
  trySendFrame(conn.ws, { t: "reject", code, message });
  tryCloseSocket(conn.ws, 1008, message.slice(0, 100));
}

export function askConnection<T>(
  state: BridgeState,
  conn: Connection,
  method: string,
  params: unknown,
  opts?: { timeoutMs?: number; signal?: AbortSignal },
): Promise<T> {
  if (!conn.welcomed || state.bySocket.get(conn.ws) !== conn) {
    return Promise.reject(new BrowserError("Chrome is not connected.", "not_connected", 503));
  }
  if (opts?.signal?.aborted) {
    return Promise.reject(new BrowserError("The action was interrupted.", "aborted", 499));
  }
  const id = `b${++state.sequence}`;
  return new Promise<T>((resolve, reject) => {
    const timeoutMs = opts?.timeoutMs ?? state.timeoutMs;
    const finish = (error?: Error, value?: unknown) => {
      const pending = state.pending.get(id);
      if (!pending) return;
      state.pending.delete(id);
      clearTimeout(pending.timer);
      if (pending.signal && pending.onAbort) pending.signal.removeEventListener("abort", pending.onAbort);
      if (error) reject(error);
      else resolve(value as T);
    };
    const timer = setTimeout(() => {
      const pending = state.pending.get(id);
      if (pending) {
        finish(
          new BrowserError(
            `Chrome did not answer ${method} within ${Math.round(timeoutMs / 1000)} seconds.`,
            "timeout",
            504,
            true,
          ),
        );
      }
      trySendFrame(conn.ws, { t: "event", event: { type: "cancel", id } });
    }, timeoutMs);
    const entry: Pending = { conn, method, timer, resolve: (v) => resolve(v as T), reject, signal: opts?.signal };
    if (opts?.signal) {
      const signal = opts.signal;
      entry.onAbort = () => {
        finish(new BrowserError("The action was interrupted; its page outcome is unknown.", "aborted", 499, true));
        trySendFrame(conn.ws, { t: "event", event: { type: "cancel", id } });
      };
      signal.addEventListener("abort", entry.onAbort, { once: true });
    }
    state.pending.set(id, entry);
    try {
      conn.ws.send(JSON.stringify({ t: "req", id, method, params }));
    } catch (error) {
      finish(new BrowserError(`Could not reach Chrome: ${errorMessage(error)}`, "not_connected", 503));
    }
  });
}

function acceptHello(state: BridgeState, conn: Connection, frame: HelloFrame): void {
  if (frame.protocol !== BROWSER_PROTOCOL) {
    rejectAndClose(
      conn,
      "unsupported_protocol",
      `This Agent build speaks browser protocol ${BROWSER_PROTOCOL}; the extension sent ${String(frame.protocol)}. Update the extension.`,
    );
    return;
  }
  const clientId = typeof frame.clientId === "string" ? frame.clientId : "";
  if (!/^[A-Za-z0-9_-]{6,80}$/.test(clientId)) {
    rejectAndClose(conn, "bad_client", "The extension sent an invalid client id");
    return;
  }
  const requestedSessionId =
    typeof frame.browserSessionId === "string" && /^[A-Za-z0-9_-]{6,80}$/.test(frame.browserSessionId)
      ? frame.browserSessionId
      : undefined;
  const extensionVersion = textIn(frame.extensionVersion, "unknown", 60);
  const now = state.now();
  let credential: PairedClient | undefined;
  let issuedToken: string | undefined;

  if (typeof frame.token === "string" && frame.token.length > 0) {
    credential = state.store.byToken(frame.token);
    if (credential && credential.extensionId !== conn.extensionId) credential = undefined;
    if (!credential) {
      rejectAndClose(conn, "unauthorized", "This Chrome extension is not paired with Agent (or the pairing was revoked)");
      return;
    }
  } else if (typeof frame.code === "string") {
    const code = normalizePairingCode(frame.code);
    const pairing = state.pairing;
    if (!code || !pairing || pairing.expiresAt <= now || pairing.code !== code) {
      rejectAndClose(conn, "pairing_code", "The pairing code is wrong, expired, or was already used");
      return;
    }
    state.pairing = undefined;
    issuedToken = newToken();
    credential = {
      id: newClientId(),
      extensionId: conn.extensionId,
      tokenHash: hashToken(issuedToken),
      pairedAt: now,
      lastSeenAt: now,
      extensionVersion,
    };
    state.store.add(credential);
  } else {
    rejectAndClose(conn, "unauthorized", "This Chrome extension is not paired with Agent");
    return;
  }

  const old = state.byClient.get(clientId);
  const knownSession = state.browserSessions.get(clientId);
  if (requestedSessionId === undefined) {
    if (old || knownSession !== undefined) dropGrantsFor(state, clientId);
    state.excludedTabs.delete(clientId);
    state.browserSessions.delete(clientId);
  } else if (knownSession !== requestedSessionId) {
    dropGrantsFor(state, clientId);
    state.excludedTabs.delete(clientId);
    const saved = state.store.resumeFor(clientId);
    if (saved && saved.browserSessionId === requestedSessionId) {
      restoreGrants(state, clientId, saved);
    } else if (saved) {
      state.store.clearResume(clientId);
    }
    state.browserSessions.set(clientId, requestedSessionId);
  }
  if (old && old !== conn) {
    state.tabsByClient.delete(clientId);
    state.byClient.delete(clientId);
    tryCloseSocket(old.ws, 4001, "replaced");
  }

  conn.clientId = clientId;
  conn.credentialId = credential.id;
  conn.extensionVersion = extensionVersion;
  conn.browserSessionId = requestedSessionId;
  conn.reconcileGrants = true;
  conn.welcomed = true;
  if (conn.hello) clearTimeout(conn.hello);
  state.byClient.set(clientId, conn);
  try {
    state.store.touch(credential.id, now, extensionVersion, clientId);
  } catch (error) {
    state.options.logger?.warn("could not record the extension's last connection", errorMessage(error));
  }

  const stoppedAt = typeof frame.stoppedAt === "number" ? frame.stoppedAt : undefined;
  if (stoppedAt !== undefined) {
    for (const grant of [...state.grants.values()]) {
      if (grant.clientId === clientId && grant.createdAt <= stoppedAt) dropGrant(state, grant);
    }
  }
  if (isObject(frame.stoppedTabs)) {
    for (const [key, at] of Object.entries(frame.stoppedTabs)) {
      const tabId = Number(key);
      if (!Number.isInteger(tabId) || typeof at !== "number") continue;
      const grant = grantForTab(state, clientId, tabId);
      if (state.store.accessMode() === "shared") {
        if (!grant || grant.createdAt <= at) {
          excludeTab(state, clientId, tabId);
          if (grant) dropGrant(state, grant);
        }
      } else if (grant && grant.createdAt <= at) {
        dropGrant(state, grant);
      }
    }
  }

  const welcome = {
    t: "welcome",
    protocol: BROWSER_PROTOCOL,
    name: "Agent",
    ...(issuedToken ? { token: issuedToken } : {}),
    clientId,
  };
  trySendFrame(conn.ws, welcome);
  pushState(state, clientId);
  void askConnection(state, conn, "tabs.list", {}).then(
    (value) => {
      if (!isObject(value) || !Array.isArray(value.tabs)) return;
      const existing = Array.isArray((value as { existingTabIds?: unknown }).existingTabIds)
        ? (value as { existingTabIds: unknown[] }).existingTabIds.filter(
            (tabId): tabId is number => typeof tabId === "number" && Number.isInteger(tabId),
          )
        : undefined;
      if (existing && conn.clientId) {
        conn.reconcileGrants = false;
        reconcileExplicitGrants(state, conn.clientId, new Set(existing));
      }
      setTabs(state, conn, value.tabs);
    },
    () => {},
  );
}

function acceptResponse(state: BridgeState, frame: ResponseFrame): void {
  const pending = state.pending.get(frame.id);
  if (!pending) return;
  state.pending.delete(frame.id);
  clearTimeout(pending.timer);
  if (pending.signal && pending.onAbort) pending.signal.removeEventListener("abort", pending.onAbort);
  if (frame.ok) {
    pending.resolve(frame.value);
  } else {
    const error = frame.error;
    if (error?.code === "UNKNOWN_METHOD") {
      pending.reject(
        new BrowserError(
          `The Agent Handoff extension is older than this build and does not know ${pending.method}. Reload it in chrome://extensions (the desktop app writes the current build there on start).`,
          "extension_outdated",
          409,
        ),
      );
      return;
    }
    const code = error?.code || "extension_error";
    pending.reject(
      new BrowserError(
        error?.message || "The Chrome extension refused the request",
        code,
        500,
        !ACTION_NOT_SENT_CODES.has(code.toUpperCase()),
      ),
    );
  }
}

function acceptRequest(state: BridgeState, conn: Connection, frame: RequestFrame): void {
  const id = typeof frame.id === "string" ? frame.id : "";
  const fail = (error: unknown) => {
    const message = errorMessage(error);
    const code = error instanceof BrowserError ? error.code : "bad_request";
    trySendFrame(conn.ws, { t: "res", id, ok: false, error: { code, message } });
  };
  const ok = (value: unknown) => {
    trySendFrame(conn.ws, { t: "res", id, ok: true, value });
  };
  if (!id || typeof frame.method !== "string") {
    fail(new BrowserError("A request needs an id and a method", "bad_request"));
    return;
  }
  try {
    if (frame.method === "ping") {
      ok({ ok: true });
      return;
    }
    if (frame.method === "tabs.list") {
      ok({ tabs: tabsFor(state, conn.clientId!) });
      return;
    }
    if (frame.method === "grant.create") {
      const params = isObject(frame.params) ? frame.params : {};
      const grant = createGrantFromBody(state, { ...params, clientId: conn.clientId }, "user");
      ok({ grant: wireGrant(grant) });
      return;
    }
    if (frame.method === "grant.revoke") {
      const params = isObject(frame.params) ? frame.params : {};
      const tabId = typeof params.tabId === "number" ? params.tabId : -1;
      const grant = conn.clientId ? grantForTab(state, conn.clientId, tabId) : undefined;
      if (grant) {
        releaseGrant(state, grant);
        pushState(state, grant.clientId);
      }
      ok({ ok: true });
      return;
    }
    if (frame.method === "grant.stop-all") {
      ok(stopAllGrants(state));
      return;
    }
    if (frame.method === "access-mode.set") {
      const params = isObject(frame.params) ? frame.params : {};
      const mode = params.mode === "strict" || params.mode === "shared" ? params.mode : undefined;
      if (!mode) fail(new BrowserError('mode must be "strict" or "shared"', "bad_mode"));
      else {
        changeAccessMode(state, mode);
        ok({ mode });
      }
      return;
    }
    fail(new BrowserError(`unknown request method ${frame.method}`, "unknown_method"));
  } catch (error) {
    fail(error);
  }
}

function acceptEvent(state: BridgeState, conn: Connection, frame: EventFrame): void {
  const clientId = conn.clientId;
  if (!clientId) return;
  const event = frame.event;
  if (!isObject(event) || typeof event.type !== "string") return;
  if (event.type === "tabs") {
    setTabs(state, conn, (event as { tabs?: unknown }).tabs);
    return;
  }
  if (event.type === "navigated") {
    const tabId = typeof event.tabId === "number" ? event.tabId : -1;
    const grant = grantForTab(state, clientId, tabId);
    if (!grant) return;
    const rawUrl = typeof event.url === "string" ? event.url : "";
    if (typeof event.title === "string") grant.title = event.title.slice(0, 500);
    const tab = state.tabsByClient.get(clientId)?.get(tabId);
    if (tab && isHttpUrl(rawUrl)) {
      tab.url = rawUrl;
      state.tabsByClient.get(clientId)!.set(tabId, tab);
    }
    if (grant.status === "blocked") return;
    const origin = isHttpUrl(rawUrl) ? originOf(rawUrl) : undefined;
    grant.url = rawUrl;
    grant.errorPage = (event as { errorPage?: unknown }).errorPage === true;
    if (origin) {
      grant.origin = origin;
      grant.status = "active";
      grant.reason = undefined;
    } else {
      grant.status = "paused";
      grant.reason = "The page left the http(s) web. Reading and acting are paused.";
    }
    pushState(state, clientId);
    return;
  }
  if (event.type === "opened") {
    noteOpenedTab(state, clientId, event as unknown as Record<string, unknown>);
    return;
  }
  if (event.type === "closed") {
    const tabId = typeof event.tabId === "number" ? event.tabId : -1;
    const grant = grantForTab(state, clientId, tabId);
    state.tabsByClient.get(clientId)?.delete(tabId);
    state.excludedTabs.get(clientId)?.delete(tabId);
    for (const [id, opened] of state.openedTabs) {
      if (opened.clientId === clientId && opened.tabId === tabId) state.openedTabs.delete(id);
    }
    if (grant) {
      dropGrant(state, grant);
      pushState(state, clientId);
    }
    return;
  }
  if (event.type === "detached" || event.type === "attach-failed") {
    const tabId = typeof event.tabId === "number" ? event.tabId : -1;
    const grant = grantForTab(state, clientId, tabId);
    if (!grant) return;
    const why = typeof event.reason === "string" && event.reason ? event.reason : "Chrome detached the debugger";
    const code =
      event.type === "detached" && typeof (event as { code?: unknown }).code === "string"
        ? (event as { code: string }).code
        : event.type === "attach-failed"
          ? "attach_failed"
          : undefined;
    grant.status = "blocked";
    grant.detachCode = code;
    grant.reason =
      event.type === "detached"
        ? `Chrome stopped debugging this page (${why}). Click "Retry" in Settings → Plugins → Browser, or grant the page again.`
        : `Agent could not attach to this page: ${why}. Close DevTools on this tab or check the page, then click "Retry" in Settings → Plugins → Browser.`;
    pushState(state, clientId);
  }
}

function onOpen(state: BridgeState, ws: PluginSocket, extensionId: string): void {
  const conn: Connection = { ws, extensionId, openedAt: state.now(), welcomed: false };
  conn.hello = setTimeout(() => {
    if (!conn.welcomed) rejectAndClose(conn, "hello_timeout", "The extension did not introduce itself");
  }, 10_000);
  state.bySocket.set(ws, conn);
}

function onMessage(state: BridgeState, ws: PluginSocket, message: string | Uint8Array): void {
  const conn = state.bySocket.get(ws);
  if (!conn) return;
  const raw = typeof message === "string" ? message : new TextDecoder().decode(message);
  if (raw.length > MAX_FRAME_CHARS) {
    rejectAndClose(conn, "frame_too_large", "A frame was too large");
    return;
  }
  const frame = parseFrame(raw);
  if (!frame) {
    rejectAndClose(conn, "bad_frame", "A frame was not valid JSON");
    return;
  }
  if (!conn.welcomed) {
    if (frame.t !== "hello") {
      rejectAndClose(conn, "hello_expected", "The first frame must be hello");
      return;
    }
    acceptHello(state, conn, frame);
    return;
  }
  switch (frame.t) {
    case "res":
      acceptResponse(state, frame);
      break;
    case "req":
      void acceptRequest(state, conn, frame);
      break;
    case "event":
      acceptEvent(state, conn, frame);
      break;
    case "hello":
      rejectAndClose(conn, "already_hello", "hello was already received");
      break;
    default:
      break;
  }
}

function onClose(state: BridgeState, ws: PluginSocket): void {
  const conn = state.bySocket.get(ws);
  if (!conn) return;
  state.bySocket.delete(ws);
  if (conn.hello) clearTimeout(conn.hello);
  for (const [id, pending] of [...state.pending.entries()]) {
    if (pending.conn !== conn) continue;
    state.pending.delete(id);
    clearTimeout(pending.timer);
    if (pending.signal && pending.onAbort) pending.signal.removeEventListener("abort", pending.onAbort);
    pending.reject(new BrowserError("Chrome disconnected before the action finished.", "disconnected", 503));
  }
  if (!conn.clientId || state.byClient.get(conn.clientId) !== conn) return;
  state.byClient.delete(conn.clientId);
  state.tabsByClient.delete(conn.clientId);
  if (conn.browserSessionId === undefined) {
    dropGrantsFor(state, conn.clientId);
    state.excludedTabs.delete(conn.clientId);
    state.browserSessions.delete(conn.clientId);
  }
}

export async function handleBridgeUpgrade(
  state: BridgeState,
  req: Request,
  subpath: string,
  context?: PluginUpgradeContext,
): Promise<PluginUpgradeResult | Response | undefined> {
  if (subpath !== BRIDGE_PATH) return undefined;
  const origin = req.headers.get("origin") ?? "";
  const extensionId = /^chrome-extension:\/\/([a-p]{32})$/.exec(origin)?.[1];
  if (!extensionId) return new Response("forbidden", { status: 403 });
  if (!isLoopbackHostHeader(req.headers.get("host") ?? "")) return new Response("forbidden", { status: 403 });
  if (!isLoopbackPeer(context?.peer)) return new Response("forbidden", { status: 403 });
  return {
    handlers: {
      open: (ws) => onOpen(state, ws, extensionId),
      message: (ws, message) => onMessage(state, ws, message),
      close: (ws) => onClose(state, ws),
    },
  };
}
