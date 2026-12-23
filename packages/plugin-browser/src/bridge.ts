// The browser bridge: pairing, page ownership, and the tool-facing side of
// the Chrome connection.
//
// Everything here is local to the Strata service. The Chrome extension is a
// separate, explicitly paired program; this file is the only place that
// decides what a session may read, click or close. The extension mirrors the
// grants so it can refuse on its own when the desktop cannot answer, but the
// bridge never trusts it to decide.

import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";
import { appendFileSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve as resolvePath } from "node:path";
import type {
  Logger,
  PluginSocket,
  PluginUpgradeContext,
  PluginUpgradeResult,
  ToolCallResult,
} from "@agent-strata/plugin-sdk";
import { BATCH_TOOL_NAMES } from "./manifest";
import { normalizeBrowserToolInput, validateBrowserToolInput } from "./input-check";
import {
  BROWSER_PROTOCOL,
  BRIDGE_PATH,
  MAX_FRAME_CHARS,
  PAIRING_ALPHABET,
  PAIRING_CODE_LENGTH,
  PAIRING_CODE_TTL_MS,
  errorMessage,
  isHttpUrl,
  isObject,
  normalizePairingCode,
  originOf,
  parseElementRef,
  parseFrame,
  redactUrl,
  type BrowserAccessMode,
  type EventFrame,
  type GrantStatus,
  type HelloFrame,
  type RequestFrame,
  type ResponseFrame,
  type StateFrame,
  type TabInfo,
  type WireGrant,
} from "./protocol";
import { PairingStore, hashToken, newClientId, newToken, type PairedClient } from "./store";

/** A refusal a caller can show to a person (HTTP route or tool result). */
export class BrowserError extends Error {
  readonly actionSent: boolean;
  readonly outcome: "not_sent" | "unknown";

  constructor(
    message: string,
    readonly code = "browser_error",
    readonly status = 400,
    actionSent = false,
  ) {
    super(message);
    this.name = "BrowserError";
    this.actionSent = actionSent;
    this.outcome = actionSent ? "unknown" : "not_sent";
  }
}

export interface BrowserGrant {
  /** Opaque handle the agent sees. Chrome's tab id never leaves the bridge. */
  id: string;
  clientId: string;
  tabId: number;
  origin: string;
  url: string;
  title: string;
  createdBy: "user" | "agent" | "shared";
  createdAt: number;
  lastUsedAt: number;
  status: GrantStatus;
  reason?: string;
  /** The tab shows Chrome's error page for `url` (failed load or empty HTTP error). */
  errorPage?: boolean;
  /** Raw Chrome detach reason when status is "blocked"; distinguishes user cancel/DevTools from error-page detach. */
  detachCode?: string;
}

export interface BrowserBridgeOptions {
  dataDir: string;
  now?: () => number;
  logger?: Logger;
  /**
   * Why this session may not hold a local Chrome page, or undefined when it
   * may. Remote backends, web-mode use and unattended sessions are refused
   * here — at the execution boundary, not by hiding a button.
   */
  sessionBlocked?: (sessionId: string) => string | undefined;
  requestTimeoutMs?: number;
  idleMs?: number;
  pairingTtlMs?: number;
  protectedOrigins?: string;
}

interface Connection {
  ws: PluginSocket;
  extensionId: string;
  openedAt: number;
  welcomed: boolean;
  clientId?: string;
  credentialId?: string;
  extensionVersion?: string;
  browserSessionId?: string;
  /** Check restored explicit grants against the first tab list after hello. */
  reconcileGrants?: boolean;
  hello?: ReturnType<typeof setTimeout>;
}

interface Pending {
  conn: Connection;
  method: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  signal?: AbortSignal;
  onAbort?: () => void;
}

interface SnapshotElement {
  ref?: unknown;
  role?: unknown;
  tag?: unknown;
  name?: unknown;
  context?: unknown;
  type?: unknown;
  accept?: unknown;
  multiple?: unknown;
  hidden?: unknown;
  disabled?: unknown;
  checked?: unknown;
  locator?: unknown;
  css?: unknown;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 45_000;
/** A batch fill waits per field; the extension answers within 50 s and the tool itself is cut at 60 s. */
const BATCH_REQUEST_TIMEOUT_MS = 55_000;
/** Grants last until the reader stops or releases them; no idle timeout. */
const DEFAULT_GRANT_IDLE_MS = 0;
/** The most base64 a screenshot may carry back over the bridge. */
export const MAX_SCREENSHOT_BASE64 = 4 * 1024 * 1024;
/** browser_evaluate_script's answer is cut here; read_text pages instead. */
const MAX_EVAL_OUTPUT = 50_000;
/** A trace or PDF larger than this is cut off rather than filling the disk. */
const MAX_ARTIFACT_BYTES = 200 * 1024 * 1024;
/** Saved traces and PDFs kept in the plugin's data directory. */
const KEEP_ARTIFACTS = 30;

function intIn(value: unknown, fallback: number, min: number, max: number): number {
  const number = typeof value === "number" && Number.isFinite(value) ? Math.floor(value) : fallback;
  return Math.min(max, Math.max(min, number));
}

function textIn(value: unknown, fallback = "", max = 4000): string {
  if (typeof value !== "string") return fallback;
  return value.length > max ? value.slice(0, max) : value;
}

/** Download filenames arrive as full local paths; keep the reader's home folder out of tool output. */
function redactLocalPath(raw: string): string {
  if (!raw) return "";
  const value = raw.replace(/\\/g, "/");
  const home = homedir().replace(/\\/g, "/").replace(/\/+$/, "");
  if (home && (value === home || value.startsWith(`${home}/`))) {
    const rest = value === home ? "" : value.slice(home.length + 1);
    return rest ? `~/${rest}` : "~";
  }
  const standard = value.replace(
    /^(?:\/home\/[^/]+|\/Users\/[^/]+|[A-Za-z]:\/Users\/[^/]+)(?=\/|$)/,
    "~",
  );
  return standard;
}

function isLoopbackHostHeader(host: string): boolean {
  if (!host) return false;
  try {
    const name = new URL(`http://${host}`).hostname.toLowerCase();
    return name === "localhost" || name === "::1" || name === "[::1]" || name.startsWith("127.");
  } catch {
    return false;
  }
}

function isLoopbackPeer(peer: string | undefined): boolean {
  if (!peer) return false;
  const address = peer.trim().toLowerCase();
  if (address === "::1" || address === "localhost") return true;
  if (address.startsWith("127.")) return true;
  if (address === "::ffff:7f00:1" || address === "0:0:0:0:0:ffff:7f00:1") return true;
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(address);
  return !!mapped && mapped[1]!.startsWith("127.");
}

/** What the extension answers after opening or adopting a tab. */
interface OpenedPage {
  tabId?: number;
  url?: string;
  title?: string;
  status?: number;
  errorText?: string;
  errorPage?: boolean;
}

interface OpenedTab {
  clientId: string;
  tabId: number;
  sessionId: string;
  /** The page that opened it. */
  openerId: string;
  url: string;
  at: number;
  /** The session has been told. */
  told: boolean;
}

interface HistoryEntry {
  seq: number;
  at: number;
  tool: string;
  page?: string;
  durationMs: number;
  outcome: "completed" | "failed" | "unverified" | "not_sent" | "unknown";
  code?: string;
  retryable?: boolean;
}

interface ResponseCondition {
  url: string;
  method?: string;
  status?: number;
  frame?: string;
}

interface Expectation {
  response?: ResponseCondition;
  wait: Record<string, unknown>;
  timeoutMs: number;
}

interface BatchStep {
  tool: string;
  input: Record<string, unknown>;
}

const BATCH_PLAN = Symbol("browser.batch.plan");
type BatchInput = Record<string, unknown> & { [BATCH_PLAN]?: BatchStep[] };
const EXPECT_FAILED = Symbol("browser.expect.failed");
type BrowserToolResult = ToolCallResult & { [EXPECT_FAILED]?: boolean };

/** How long a session may still take over a tab its action opened. */
const OPENED_TAB_TTL_MS = 10 * 60_000;

/** Tools whose action can make a page open another tab. */
const ACTING_TOOLS = new Set([
  "click_element",
  "drag_element",
  "drop_files",
  "evaluate_script",
  "fill_element",
  "fill_form_fields",
  "insert_html",
  "press_key",
  "set_files",
]);
const WRITE_TOOLS = new Set([
  ...ACTING_TOOLS,
  "activate",
  "batch",
  "close",
  "emulate",
  "handoff",
  "navigate_page",
  "open",
  "paste_secret",
  "release",
  "resize",
  "route",
  "scroll_page",
  "unroute",
]);
const EXPECT_TOOLS = new Set(["click_element", "fill_element", "press_key", "navigate_page", "drag_element"]);

function editingCommandForChord(chord: string): string | undefined {
  const parts = chord
    .split("+")
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean);
  if (parts.length < 2) return undefined;
  const key = parts[parts.length - 1]!;
  let ctrl = false;
  let meta = false;
  let shift = false;
  let alt = false;
  for (const mod of parts.slice(0, -1)) {
    if (mod === "ctrl" || mod === "control") ctrl = true;
    else if (mod === "meta" || mod === "cmd" || mod === "command") meta = true;
    else if (mod === "shift") shift = true;
    else if (mod === "alt" || mod === "option") alt = true;
    else return undefined;
  }
  if (alt || ctrl === meta) return undefined;
  if (key === "z") return shift ? "redo" : "undo";
  if (shift) return undefined;
  if (key === "a") return "selectAll";
  if (key === "c") return "copy";
  if (key === "x") return "cut";
  if (key === "v") return "paste";
  if (key === "y") return "redo";
  return undefined;
}

function batchStepProblem(tool: string, input: Record<string, unknown>): string | undefined {
  const hasTarget = typeof input.ref !== "undefined" || (typeof input.selector === "string" && input.selector.trim().length > 0) ||
    (typeof input.text === "string" && input.text.trim().length > 0);
  const hasRefOrSelector = (typeof input.ref === "string" && input.ref.trim().length > 0) ||
    (typeof input.selector === "string" && input.selector.trim().length > 0);
  switch (tool) {
    case "click_element":
      return hasTarget || isObject(input.position) ? undefined : "needs a target (selector, ref, text, or position)";
    case "hover_element":
      return hasTarget ? undefined : "needs a target (selector, ref, or text)";
    case "fill_element":
      if (Array.isArray(input.fields) && input.fields.length > 0) return undefined;
      return hasRefOrSelector && typeof input.text === "string"
        ? undefined
        : "needs either fields, or a selector/ref together with text";
    case "insert_html":
      return hasRefOrSelector && typeof input.html === "string" ? undefined : "needs a selector/ref and html";
    case "press_key":
      return (typeof input.key === "string" && input.key.trim().length > 0) ||
        (typeof input.text === "string" && input.text.length > 0)
        ? undefined
        : "needs key or text";
    default:
      return undefined;
  }
}
const HISTORY_LIMIT = 50;
const BATCH_TOOLS = new Set<string>(BATCH_TOOL_NAMES);
const PROTECTED_TOOLS = new Set(
  [...WRITE_TOOLS].filter((tool) => !["batch", "handoff", "open", "paste_secret", "release"].includes(tool)),
);
const ACTION_NOT_SENT_CODES = new Set([
  "ACCEPT_MISMATCH",
  "AMBIGUOUS_FRAME",
  "ATTACH_FAILED",
  "BAD_FRAME",
  "BAD_HTML",
  "BAD_KEY",
  "BAD_REF",
  "BAD_REQUEST",
  "BAD_ROOT",
  "BAD_TARGET",
  "BAD_URL",
  "CLIPBOARD_EMPTY",
  "CLIPBOARD_READ",
  "CLIPBOARD_TOO_LARGE",
  "CONFIRMATION_REQUIRED",
  "PROTECTED_CONFIRM",
  "FRAME_CONTEXT_MISSING",
  "FRAME_OFFSET_FAILED",
  "INCOGNITO",
  "NO_GRANT",
  "NO_HISTORY",
  "NO_ROUTE",
  "NO_SUCH_FRAME",
  "NOT_ATTACHED",
  "NOT_FOUND",
  "NOT_HTTP",
  "NOT_MULTIPLE",
  "NOT_OPENED",
  "NOT_READY",
  "NOT_TRACING",
  "PAUSED",
  "STALE_REF",
  "STOPPED",
  "TRACING",
  "UNKNOWN_METHOD",
]);

function parseProtectedOrigins(raw: string | undefined): Set<string> {
  const out = new Set<string>();
  for (const item of (raw ?? "").split(/[\n,]/).map((value) => value.trim()).filter(Boolean).slice(0, 100)) {
    try {
      const url = new URL(item);
      if (!isHttpUrl(item) || url.origin !== item.replace(/\/$/, "") || url.pathname !== "/" && url.pathname !== "") {
        throw new Error("origin");
      }
      out.add(url.origin);
    } catch {
      throw new Error(`protectedOrigins entries must be exact http(s) origins such as https://example.com: ${item}`);
    }
  }
  return out;
}

function normalizeTabs(raw: unknown): TabInfo[] {
  if (!Array.isArray(raw)) return [];
  const tabs: TabInfo[] = [];
  for (const item of raw.slice(0, 500)) {
    if (!isObject(item)) continue;
    if (typeof item.tabId !== "number" || !Number.isInteger(item.tabId) || item.tabId <= 0) continue;
    if (typeof item.url !== "string" || !isHttpUrl(item.url)) continue;
    tabs.push({
      tabId: item.tabId,
      title: textIn(item.title, "", 500),
      url: item.url,
      ...(typeof item.windowId === "number" ? { windowId: item.windowId } : {}),
    });
  }
  return tabs;
}

export class BrowserBridge {
  readonly store: PairingStore;
  private readonly options: BrowserBridgeOptions;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private readonly idleMs: number;
  private readonly pairingTtlMs: number;

  private readonly bySocket = new Map<PluginSocket, Connection>();
  private readonly byClient = new Map<string, Connection>();
  private readonly pending = new Map<string, Pending>();
  private readonly grants = new Map<string, BrowserGrant>();
  /** Tabs stopped one by one while all normal tabs are shared. */
  private readonly excludedTabs = new Map<string, Set<number>>();
  /** The Chrome browser run each client's saved grants belong to. */
  private readonly browserSessions = new Map<string, string>();
  /** The page each session last chose to work with; a convenience, not a lock. */
  private readonly activePage = new Map<string, string>();
  private readonly tabsByClient = new Map<string, Map<number, TabInfo>>();
  /** The session whose action last ran on each page, by grant id. */
  private readonly lastActor = new Map<string, string>();
  /** Tabs a session's action opened, by the id that session can take them over with. */
  private readonly openedTabs = new Map<string, OpenedTab>();
  private readonly histories = new Map<string, HistoryEntry[]>();
  private readonly protectedOrigins: Set<string>;
  private readonly approvalContext = new AsyncLocalStorage<{ token: string; tool: string }>();
  private pairing: { code: string; expiresAt: number } | undefined;
  private sequence = 0;
  private historySequence = 0;

  constructor(options: BrowserBridgeOptions) {
    this.options = options;
    this.now = options.now ?? (() => Date.now());
    this.timeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.idleMs = options.idleMs ?? DEFAULT_GRANT_IDLE_MS;
    this.pairingTtlMs = options.pairingTtlMs ?? PAIRING_CODE_TTL_MS;
    this.protectedOrigins = parseProtectedOrigins(options.protectedOrigins);
    this.store = new PairingStore(options.dataDir);
    // A corrupt file is a visible failure on enable, not a silent reset.
    this.store.load();
  }

  // -----------------------------------------------------------------------
  // Settings surface (HTTP routes; only reachable through the service's own
  // authenticated surface, i.e. the reader's settings page)
  // -----------------------------------------------------------------------

  async handleRoute(req: Request, subpath: string): Promise<Response | undefined> {
    const method = req.method.toUpperCase();
    const json = (data: unknown, status = 200) => Response.json(data, { status });
    try {
      if (subpath === "/state" && method === "GET") return json(this.settingsState());
      if (subpath === "/access-mode" && method === "PATCH") {
        const body = await readJson(req);
        const mode = body.mode === "strict" || body.mode === "shared" ? body.mode : undefined;
        if (!mode) throw new BrowserError('mode must be "strict" or "shared"', "bad_mode", 400);
        this.changeAccessMode(mode);
        return json({ mode });
      }
      if (subpath === "/pairing-code" && method === "POST") return json(this.createPairingCode());
      if (subpath === "/pairing-code" && method === "DELETE") {
        this.pairing = undefined;
        return json({ ok: true });
      }
      if (subpath === "/stop-all" && method === "POST") return json(this.stopAll());
      if (subpath === "/grants" && method === "POST") {
        const body = await readJson(req);
        const grant = this.createGrantFromBody(body, "user");
        return json({ grant: this.settingsGrant(grant) }, 201);
      }
      const grantMatch = /^\/grants\/(p_[a-f0-9]+)$/.exec(subpath);
      if (grantMatch && method === "PATCH") {
        const body = await readJson(req);
        return json({ grant: this.settingsGrant(this.patchGrant(grantMatch[1]!, body)) });
      }
      if (grantMatch && method === "DELETE") {
        this.revokeGrant(grantMatch[1]!);
        return json({ ok: true });
      }
      const clientMatch = /^\/clients\/([A-Za-z0-9_-]+)$/.exec(subpath);
      if (clientMatch && method === "DELETE") {
        this.revokeClient(clientMatch[1]!);
        return json({ ok: true });
      }
      return undefined;
    } catch (error) {
      if (error instanceof BrowserError) return json({ error: error.message, code: error.code }, error.status);
      throw error;
    }
  }

  private settingsState() {
    const now = this.now();
    this.sweep(now);
    const connectedCredentials = new Set<string>();
    for (const conn of this.byClient.values()) {
      if (conn.credentialId) connectedCredentials.add(conn.credentialId);
    }
    const clients = this.store.clients().map((client) => ({
      id: client.id,
      extensionId: client.extensionId,
      extensionVersion: client.extensionVersion,
      pairedAt: client.pairedAt,
      lastSeenAt: client.lastSeenAt,
      connected: connectedCredentials.has(client.id),
    }));
    const tabs: Record<string, unknown>[] = [];
    for (const [clientId, byTab] of this.tabsByClient) {
      if (!this.byClient.has(clientId)) continue;
      for (const tab of byTab.values()) {
        const grant = this.grantForTab(clientId, tab.tabId);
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
      connected: this.byClient.size > 0,
      accessMode: this.store.accessMode(),
      pairingCode:
        this.pairing && this.pairing.expiresAt > now
          ? { code: this.pairing.code, expiresAt: this.pairing.expiresAt }
          : null,
      clients,
      tabs,
      grants: [...this.grants.values()].map((grant) => this.settingsGrant(grant)),
    };
  }

  private createPairingCode(): { code: string; expiresAt: number } {
    let code = "";
    for (let i = 0; i < PAIRING_CODE_LENGTH; i++) {
      code += PAIRING_ALPHABET[randomBytes(1)[0]! % PAIRING_ALPHABET.length]!;
    }
    const expiresAt = this.now() + this.pairingTtlMs;
    this.pairing = { code, expiresAt };
    return { code, expiresAt };
  }

  private stopAll(): { revoked: number; mode: BrowserAccessMode } {
    const all = [...this.grants.values()];
    for (const grant of all) this.dropGrant(grant);
    this.excludedTabs.clear();
    this.openedTabs.clear();
    this.store.clearAllResume();
    this.store.setAccessMode("strict");
    this.pushState();
    return { revoked: all.length, mode: "strict" };
  }

  /** Switch handoff-only vs all-tabs, dropping or creating shared grants. */
  private changeAccessMode(mode: BrowserAccessMode): void {
    this.store.setAccessMode(mode);
    // A fresh choice to share (or stop sharing) forgets per-tab stops.
    this.excludedTabs.clear();
    if (mode === "strict") {
      for (const grant of [...this.grants.values()]) {
        if (grant.createdBy === "shared") this.dropGrant(grant);
      }
    } else {
      for (const [clientId, tabs] of this.tabsByClient) {
        if (this.byClient.has(clientId)) this.syncSharedTabs(clientId, tabs, false);
      }
    }
    this.pushState();
  }

  /**
   * In shared mode every ordinary http(s) tab of a connected Chrome is usable.
   * Shared grants are created from the extension's tab list and kept in sync
   * with it; explicit reader/agent grants are left alone.
   */
  private syncSharedTabs(clientId: string, tabs: Map<number, TabInfo>, push = true): void {
    if (this.store.accessMode() !== "shared") return;
    const excluded = this.excludedTabs.get(clientId);
    let changed = false;
    for (const grant of [...this.grants.values()]) {
      if (grant.clientId !== clientId || grant.createdBy !== "shared") continue;
      if (excluded?.has(grant.tabId)) {
        this.dropGrant(grant);
        changed = true;
        continue;
      }
      const tab = tabs.get(grant.tabId);
      const origin = tab ? originOf(tab.url) : undefined;
      if (!tab || !origin) {
        this.dropGrant(grant);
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
      if (this.grantForTab(clientId, tab.tabId)) continue;
      const origin = originOf(tab.url);
      if (!origin) continue;
      const now = this.now();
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
      this.grants.set(grant.id, grant);
      changed = true;
    }
    if (changed && push) this.pushState(clientId);
  }

  private createGrantFromBody(body: Record<string, unknown>, createdBy: "user" | "agent"): BrowserGrant {
    // A tab is the whole grant. It is shared by every session that may use
    // Chrome; the caller never selects a conversation or a permission level.
    const tabId = typeof body.tabId === "number" && Number.isInteger(body.tabId) ? body.tabId : undefined;
    if (tabId === undefined) throw new BrowserError("tabId is required");
    let clientId = typeof body.clientId === "string" ? body.clientId : undefined;
    if (!clientId) {
      const matches = [...this.tabsByClient.entries()].filter(([id, tabs]) => this.byClient.has(id) && tabs.has(tabId));
      if (matches.length !== 1) throw new BrowserError("clientId is required to tell Chrome instances apart", "ambiguous_client", 409);
      clientId = matches[0]![0];
    }
    if (!this.byClient.has(clientId)) throw new BrowserError("Chrome is not connected", "not_connected", 409);
    const tab = this.tabsByClient.get(clientId)?.get(tabId);
    if (!tab) throw new BrowserError("no such tab — it may have been closed or is not a normal web page", "no_such_tab", 404);
    const origin = originOf(tab.url);
    if (!origin) throw new BrowserError("only http(s) pages can be granted", "not_http", 400);

    this.excludedTabs.get(clientId)?.delete(tabId);
    const existing = this.grantForTab(clientId, tabId);
    const now = this.now();
    if (existing) {
      // Choosing the tab again is a fresh reader decision: refresh the page's
      // facts and clear a paused or blocked state. It stays the same page.
      Object.assign(existing, {
        url: tab.url,
        title: tab.title,
        origin,
        lastUsedAt: now,
        status: "active",
        // Choosing a tab that was auto-shared makes it an explicit grant,
        // which survives a later switch back to handoff-only.
        createdBy,
      });
      existing.reason = undefined;
      this.pushState(clientId);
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
    this.grants.set(grant.id, grant);
    this.pushState(clientId);
    return grant;
  }

  private patchGrant(id: string, body: Record<string, unknown>): BrowserGrant {
    const grant = this.grants.get(id);
    if (!grant) throw new BrowserError("no such grant", "no_such_grant", 404);
    if (body.retry === true && grant.status === "blocked") {
      grant.status = "active";
      grant.reason = undefined;
    }
    this.pushState(grant.clientId);
    return grant;
  }

  private revokeClient(id: string): void {
    const paired = this.store.get(id);
    if (!paired) throw new BrowserError("no such pairing", "no_such_client", 404);
    const offlineClientId = paired.browserClientId;
    this.store.revoke(id);
    if (offlineClientId) {
      this.dropGrantsFor(offlineClientId);
      this.excludedTabs.delete(offlineClientId);
      this.browserSessions.delete(offlineClientId);
      this.tabsByClient.delete(offlineClientId);
      this.store.clearResume(offlineClientId);
    }
    for (const [clientId, conn] of [...this.byClient.entries()]) {
      if (conn.credentialId !== id) continue;
      for (const grant of [...this.grants.values()]) {
        if (grant.clientId === clientId) this.dropGrant(grant);
      }
      this.excludedTabs.delete(clientId);
      this.browserSessions.delete(clientId);
      this.tabsByClient.delete(clientId);
      this.store.clearResume(clientId);
      this.byClient.delete(clientId);
      try {
        conn.ws.close(4003, "pairing revoked");
      } catch {}
    }
  }

  /** The reader's revoke: drop the grant and tell the extension at once. */
  private revokeGrant(id: string): void {
    const grant = this.grants.get(id);
    if (!grant) throw new BrowserError("no such grant", "no_such_grant", 404);
    this.releaseGrant(grant);
    this.pushState(grant.clientId);
  }

  private excludeTab(clientId: string, tabId: number): void {
    let set = this.excludedTabs.get(clientId);
    if (!set) {
      set = new Set();
      this.excludedTabs.set(clientId, set);
    }
    set.add(tabId);
  }

  /** The reader hands a page back: in shared mode that tab stays out until re-granted. */
  private releaseGrant(grant: BrowserGrant): void {
    if (this.store.accessMode() === "shared") this.excludeTab(grant.clientId, grant.tabId);
    this.dropGrant(grant);
  }

  private assertSession(sessionId: string): void {
    const blocked = this.options.sessionBlocked?.(sessionId);
    if (blocked) throw new BrowserError(blocked, "session_not_allowed", 403);
  }

  private settingsGrant(grant: BrowserGrant) {
    return {
      ...this.wireGrant(grant),
      clientId: grant.clientId,
    };
  }

  private wireGrant(grant: BrowserGrant): WireGrant {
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

  private pushState(clientId?: string): void {
    for (const conn of this.byClient.values()) {
      if (clientId !== undefined && conn.clientId !== clientId) continue;
      if (!conn.clientId) continue;
      const frame: StateFrame = {
        t: "state",
        mode: this.store.accessMode(),
        protectedOrigins: [...this.protectedOrigins],
        grants: [...this.grants.values()]
          .filter((grant) => grant.clientId === conn.clientId)
          .map((grant) => this.wireGrant(grant)),
      };
      try {
        conn.ws.send(JSON.stringify(frame));
      } catch {}
    }
    try {
      this.persistResume(clientId);
    } catch (error) {
      this.options.logger?.warn("could not save the browser grant list", errorMessage(error));
    }
  }

  private dropGrant(grant: BrowserGrant): void {
    this.grants.delete(grant.id);
    this.lastActor.delete(grant.id);
    for (const [sessionId, pageId] of this.activePage) {
      if (pageId === grant.id) this.activePage.delete(sessionId);
    }
  }

  private grantForTab(clientId: string, tabId: number): BrowserGrant | undefined {
    for (const grant of this.grants.values()) {
      if (grant.clientId === clientId && grant.tabId === tabId) return grant;
    }
    return undefined;
  }

  /**
   * Keep the grant list of each client that named its Chrome session, so a
   * service restart can hand the same tabs back. A browser run without one
   * (an older extension, or a test socket) has nothing safe to restore.
   */
  private persistResume(clientId?: string): void {
    const ids =
      clientId !== undefined
        ? [clientId]
        : [
            ...new Set([
              ...this.browserSessions.keys(),
              ...this.store
                .clients()
                .map((client) => client.browserClientId)
                .filter((value): value is string => typeof value === "string"),
            ]),
          ];
    for (const id of ids) {
      const browserSessionId = this.browserSessions.get(id);
      if (!browserSessionId) continue;
      const grants = [...this.grants.values()].filter((grant) => grant.clientId === id).map((grant) => this.wireGrant(grant));
      const excluded = [...(this.excludedTabs.get(id) ?? [])];
      if (grants.length === 0 && excluded.length === 0) this.store.clearResume(id);
      else this.store.setResume(id, { browserSessionId, grants, excluded });
    }
  }

  private dropGrantsFor(clientId: string): void {
    for (const grant of [...this.grants.values()]) {
      if (grant.clientId === clientId) this.dropGrant(grant);
    }
  }

  /** Drop restored user/agent grants whose tab no longer exists in Chrome. */
  private reconcileExplicitGrants(clientId: string, existingTabIds: ReadonlySet<number>): void {
    let changed = false;
    for (const grant of [...this.grants.values()]) {
      if (grant.clientId !== clientId || grant.createdBy === "shared") continue;
      if (!existingTabIds.has(grant.tabId)) {
        this.dropGrant(grant);
        changed = true;
      }
    }
    if (changed) this.pushState(clientId);
  }

  /** Bring a saved grant list back only for the Chrome run that produced it. */
  private restoreGrants(clientId: string, saved: { browserSessionId: string; grants: WireGrant[]; excluded: number[] }): void {
    const now = this.now();
    for (const wire of saved.grants) {
      if (!wire || typeof wire.id !== "string" || typeof wire.tabId !== "number" || typeof wire.url !== "string") continue;
      const origin = typeof wire.origin === "string" && wire.origin ? wire.origin : originOf(wire.url);
      if (!origin) continue;
      const createdBy =
        wire.createdBy === "user" || wire.createdBy === "agent" || wire.createdBy === "shared" ? wire.createdBy : "user";
      if (createdBy === "shared" && this.store.accessMode() !== "shared") continue;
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
      this.grants.set(grant.id, grant);
    }
    if (saved.excluded.length > 0) {
      const excluded = new Set(saved.excluded.filter((tabId) => Number.isInteger(tabId)));
      if (excluded.size > 0) this.excludedTabs.set(clientId, excluded);
    }
  }

  sweep(now = this.now()): void {
    if (!this.idleMs) return;
    let changed = false;
    for (const grant of [...this.grants.values()]) {
      if (now - grant.lastUsedAt > this.idleMs) {
        this.dropGrant(grant);
        changed = true;
      }
    }
    if (changed) this.pushState();
  }

  // -----------------------------------------------------------------------
  // The WebSocket upgrade
  // -----------------------------------------------------------------------

  async upgrade(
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
        open: (ws) => this.onOpen(ws, extensionId),
        message: (ws, message) => this.onMessage(ws, message),
        close: (ws) => this.onClose(ws),
      },
    };
  }

  private onOpen(ws: PluginSocket, extensionId: string): void {
    const conn: Connection = { ws, extensionId, openedAt: this.now(), welcomed: false };
    conn.hello = setTimeout(() => {
      if (!conn.welcomed) this.rejectAndClose(conn, "hello_timeout", "The extension did not introduce itself");
    }, 10_000);
    this.bySocket.set(ws, conn);
  }

  private rejectAndClose(conn: Connection, code: string, message: string): void {
    try {
      conn.ws.send(JSON.stringify({ t: "reject", code, message }));
    } catch {}
    try {
      conn.ws.close(1008, message.slice(0, 100));
    } catch {}
  }

  private onMessage(ws: PluginSocket, message: string | Uint8Array): void {
    const conn = this.bySocket.get(ws);
    if (!conn) return;
    const raw = typeof message === "string" ? message : new TextDecoder().decode(message);
    if (raw.length > MAX_FRAME_CHARS) {
      this.rejectAndClose(conn, "frame_too_large", "A frame was too large");
      return;
    }
    const frame = parseFrame(raw);
    if (!frame) {
      this.rejectAndClose(conn, "bad_frame", "A frame was not valid JSON");
      return;
    }
    if (!conn.welcomed) {
      if (frame.t !== "hello") {
        this.rejectAndClose(conn, "hello_expected", "The first frame must be hello");
        return;
      }
      this.acceptHello(conn, frame);
      return;
    }
    switch (frame.t) {
      case "res":
        this.acceptResponse(frame);
        break;
      case "req":
        void this.acceptRequest(conn, frame);
        break;
      case "event":
        this.acceptEvent(conn, frame);
        break;
      case "hello":
        this.rejectAndClose(conn, "already_hello", "hello was already received");
        break;
      default:
        break;
    }
  }

  private onClose(ws: PluginSocket): void {
    const conn = this.bySocket.get(ws);
    if (!conn) return;
    this.bySocket.delete(ws);
    if (conn.hello) clearTimeout(conn.hello);
    for (const [id, pending] of [...this.pending.entries()]) {
      if (pending.conn !== conn) continue;
      this.pending.delete(id);
      clearTimeout(pending.timer);
      if (pending.signal && pending.onAbort) pending.signal.removeEventListener("abort", pending.onAbort);
      pending.reject(new BrowserError("Chrome disconnected before the action finished.", "disconnected", 503));
    }
    if (!conn.clientId || this.byClient.get(conn.clientId) !== conn) return;
    this.byClient.delete(conn.clientId);
    this.tabsByClient.delete(conn.clientId);
    // The same Chrome run reconnects with the same session id and gets its
    // grants back; a new browser run is reconciled in acceptHello. An older
    // extension that cannot name its run keeps the old drop-on-close rule.
    if (conn.browserSessionId === undefined) {
      this.dropGrantsFor(conn.clientId);
      this.excludedTabs.delete(conn.clientId);
      this.browserSessions.delete(conn.clientId);
    }
  }

  private acceptHello(conn: Connection, frame: HelloFrame): void {
    if (frame.protocol !== BROWSER_PROTOCOL) {
      this.rejectAndClose(
        conn,
        "unsupported_protocol",
        `This Agent build speaks browser protocol ${BROWSER_PROTOCOL}; the extension sent ${String(frame.protocol)}. Update the extension.`,
      );
      return;
    }
    const clientId = typeof frame.clientId === "string" ? frame.clientId : "";
    if (!/^[A-Za-z0-9_-]{6,80}$/.test(clientId)) {
      this.rejectAndClose(conn, "bad_client", "The extension sent an invalid client id");
      return;
    }
    const requestedSessionId =
      typeof frame.browserSessionId === "string" && /^[A-Za-z0-9_-]{6,80}$/.test(frame.browserSessionId)
        ? frame.browserSessionId
        : undefined;
    const extensionVersion = textIn(frame.extensionVersion, "unknown", 60);
    const now = this.now();
    let credential: PairedClient | undefined;
    let issuedToken: string | undefined;

    if (typeof frame.token === "string" && frame.token.length > 0) {
      credential = this.store.byToken(frame.token);
      if (credential && credential.extensionId !== conn.extensionId) credential = undefined;
      if (!credential) {
        this.rejectAndClose(conn, "unauthorized", "This Chrome extension is not paired with Agent (or the pairing was revoked)");
        return;
      }
    } else if (typeof frame.code === "string") {
      const code = normalizePairingCode(frame.code);
      const pairing = this.pairing;
      if (!code || !pairing || pairing.expiresAt <= now || pairing.code !== code) {
        this.rejectAndClose(conn, "pairing_code", "The pairing code is wrong, expired, or was already used");
        return;
      }
      // Single use: spend it before anything else can go wrong.
      this.pairing = undefined;
      issuedToken = newToken();
      credential = {
        id: newClientId(),
        extensionId: conn.extensionId,
        tokenHash: hashToken(issuedToken),
        pairedAt: now,
        lastSeenAt: now,
        extensionVersion,
      };
      this.store.add(credential);
    } else {
      this.rejectAndClose(conn, "unauthorized", "This Chrome extension is not paired with Agent");
      return;
    }

    const old = this.byClient.get(clientId);
    const knownSession = this.browserSessions.get(clientId);
    if (requestedSessionId === undefined) {
      // An extension that cannot name its browser run keeps the old rule:
      // nothing survives a reconnect.
      if (old || knownSession !== undefined) this.dropGrantsFor(clientId);
      this.excludedTabs.delete(clientId);
      this.browserSessions.delete(clientId);
    } else if (knownSession !== requestedSessionId) {
      // First hello in this bridge process, or a different Chrome run. Saved
      // grants are only good for the run that created them — a browser
      // restart renumbers every tab, so restoring by id would hit strangers.
      this.dropGrantsFor(clientId);
      this.excludedTabs.delete(clientId);
      const saved = this.store.resumeFor(clientId);
      if (saved && saved.browserSessionId === requestedSessionId) {
        this.restoreGrants(clientId, saved);
      } else if (saved) {
        this.store.clearResume(clientId);
      }
      this.browserSessions.set(clientId, requestedSessionId);
    }
    // If another connection already speaks for this Chrome (a reload, say),
    // retire it; the grants stay with the browser run and the new socket.
    if (old && old !== conn) {
      this.tabsByClient.delete(clientId);
      this.byClient.delete(clientId);
      try {
        old.ws.close(4001, "replaced");
      } catch {}
    }

    conn.clientId = clientId;
    conn.credentialId = credential.id;
    conn.extensionVersion = extensionVersion;
    conn.browserSessionId = requestedSessionId;
    conn.reconcileGrants = true;
    conn.welcomed = true;
    if (conn.hello) clearTimeout(conn.hello);
    this.byClient.set(clientId, conn);
    try {
      this.store.touch(credential.id, now, extensionVersion, clientId);
    } catch (error) {
      this.options.logger?.warn("could not record the extension's last connection", errorMessage(error));
    }

    // Timestamps the reader's Chrome recorded while the desktop could not
    // hear about them still void the grants they name.
    const stoppedAt = typeof frame.stoppedAt === "number" ? frame.stoppedAt : undefined;
    if (stoppedAt !== undefined) {
      for (const grant of [...this.grants.values()]) {
        if (grant.clientId === clientId && grant.createdAt <= stoppedAt) this.dropGrant(grant);
      }
    }
    if (isObject(frame.stoppedTabs)) {
      for (const [key, at] of Object.entries(frame.stoppedTabs)) {
        const tabId = Number(key);
        if (!Number.isInteger(tabId) || typeof at !== "number") continue;
        const grant = this.grantForTab(clientId, tabId);
        if (this.store.accessMode() === "shared") {
          if (!grant || grant.createdAt <= at) {
            this.excludeTab(clientId, tabId);
            if (grant) this.dropGrant(grant);
          }
        } else if (grant && grant.createdAt <= at) {
          this.dropGrant(grant);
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
    try {
      conn.ws.send(JSON.stringify(welcome));
    } catch {}
    this.pushState(clientId);
    void this.ask(conn, "tabs.list", {}).then(
      (value) => {
        if (!isObject(value) || !Array.isArray(value.tabs)) return;
        const existing = Array.isArray((value as { existingTabIds?: unknown }).existingTabIds)
          ? (value as { existingTabIds: unknown[] }).existingTabIds.filter(
              (tabId): tabId is number => typeof tabId === "number" && Number.isInteger(tabId),
            )
          : undefined;
        if (existing && conn.clientId) {
          conn.reconcileGrants = false;
          this.reconcileExplicitGrants(conn.clientId, new Set(existing));
        }
        this.setTabs(conn, value.tabs);
      },
      () => {},
    );
  }

  private acceptResponse(frame: ResponseFrame): void {
    const pending = this.pending.get(frame.id);
    if (!pending) return;
    this.pending.delete(frame.id);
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

  private acceptRequest(conn: Connection, frame: RequestFrame): void {
    const id = typeof frame.id === "string" ? frame.id : "";
    const fail = (error: unknown) => {
      const message = errorMessage(error);
      const code = error instanceof BrowserError ? error.code : "bad_request";
      try {
        conn.ws.send(JSON.stringify({ t: "res", id, ok: false, error: { code, message } }));
      } catch {}
    };
    const ok = (value: unknown) => {
      try {
        conn.ws.send(JSON.stringify({ t: "res", id, ok: true, value }));
      } catch {}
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
        ok({ tabs: this.tabsFor(conn.clientId!) });
        return;
      }
      if (frame.method === "grant.create") {
        const params = isObject(frame.params) ? frame.params : {};
        const grant = this.createGrantFromBody({ ...params, clientId: conn.clientId }, "user");
        ok({ grant: this.wireGrant(grant) });
        return;
      }
      if (frame.method === "grant.revoke") {
        const params = isObject(frame.params) ? frame.params : {};
        const tabId = typeof params.tabId === "number" ? params.tabId : -1;
        const grant = conn.clientId ? this.grantForTab(conn.clientId, tabId) : undefined;
        if (grant) {
          this.releaseGrant(grant);
          this.pushState(grant.clientId);
        }
        ok({ ok: true });
        return;
      }
      if (frame.method === "grant.stop-all") {
        ok(this.stopAll());
        return;
      }
      if (frame.method === "access-mode.set") {
        const params = isObject(frame.params) ? frame.params : {};
        const mode = params.mode === "strict" || params.mode === "shared" ? params.mode : undefined;
        if (!mode) fail(new BrowserError('mode must be "strict" or "shared"', "bad_mode"));
        else {
          this.changeAccessMode(mode);
          ok({ mode });
        }
        return;
      }
      fail(new BrowserError(`unknown request method ${frame.method}`, "unknown_method"));
    } catch (error) {
      fail(error);
    }
  }

  private setTabs(conn: Connection, raw: unknown): void {
    if (!conn.clientId) return;
    const tabs = normalizeTabs(raw);
    const byTab = new Map(tabs.map((tab) => [tab.tabId, tab] as const));
    this.tabsByClient.set(conn.clientId, byTab);
    if (conn.reconcileGrants) {
      conn.reconcileGrants = false;
      this.reconcileExplicitGrants(conn.clientId, new Set(byTab.keys()));
    }
    this.syncSharedTabs(conn.clientId, byTab);
  }

  private tabsFor(clientId: string): TabInfo[] {
    return [...(this.tabsByClient.get(clientId)?.values() ?? [])];
  }

  private acceptEvent(conn: Connection, frame: EventFrame): void {
    const clientId = conn.clientId;
    if (!clientId) return;
    const event = frame.event;
    if (!isObject(event) || typeof event.type !== "string") return;
    if (event.type === "tabs") {
      this.setTabs(conn, (event as { tabs?: unknown }).tabs);
      return;
    }
    if (event.type === "navigated") {
      const tabId = typeof event.tabId === "number" ? event.tabId : -1;
      const grant = this.grantForTab(clientId, tabId);
      if (!grant) return;
      const rawUrl = typeof event.url === "string" ? event.url : "";
      if (typeof event.title === "string") grant.title = event.title.slice(0, 500);
      const tab = this.tabsByClient.get(clientId)?.get(tabId);
      if (tab && isHttpUrl(rawUrl)) {
        tab.url = rawUrl;
        this.tabsByClient.get(clientId)!.set(tabId, tab);
      }
      if (grant.status === "blocked") return;
      const origin = isHttpUrl(rawUrl) ? originOf(rawUrl) : undefined;
      grant.url = rawUrl;
      // Chrome's own error page, reported under the URL that failed: the
      // grant stays active so the page can be read and navigated away from.
      grant.errorPage = (event as { errorPage?: unknown }).errorPage === true;
      if (origin) {
        // The tab is the grant. A navigation to another origin stays active:
        // browser_open can already open any URL without a confirmation, so
        // pausing here was friction rather than a boundary. The origin field
        // is kept current as metadata for the extension and the reader.
        grant.origin = origin;
        grant.status = "active";
        grant.reason = undefined;
      } else {
        // A non-web page cannot be read or acted on. It stays parked until the
        // tab returns to an http(s) page.
        grant.status = "paused";
        grant.reason = "The page left the http(s) web. Reading and acting are paused.";
      }
      this.pushState(clientId);
      return;
    }
    if (event.type === "opened") {
      this.noteOpenedTab(clientId, event as unknown as Record<string, unknown>);
      return;
    }
    if (event.type === "closed") {
      const tabId = typeof event.tabId === "number" ? event.tabId : -1;
      const grant = this.grantForTab(clientId, tabId);
      this.tabsByClient.get(clientId)?.delete(tabId);
      this.excludedTabs.get(clientId)?.delete(tabId);
      for (const [id, opened] of this.openedTabs) {
        if (opened.clientId === clientId && opened.tabId === tabId) this.openedTabs.delete(id);
      }
      if (grant) {
        this.dropGrant(grant);
        this.pushState(clientId);
      }
      return;
    }
    if (event.type === "detached" || event.type === "attach-failed") {
      const tabId = typeof event.tabId === "number" ? event.tabId : -1;
      const grant = this.grantForTab(clientId, tabId);
      if (!grant) return;
      const why = typeof event.reason === "string" && event.reason ? event.reason : "Chrome detached the debugger";
      const code = event.type === "detached" && typeof (event as { code?: unknown }).code === "string"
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
      this.pushState(clientId);
    }
  }

  // -----------------------------------------------------------------------
  // Requests to the extension
  // -----------------------------------------------------------------------

  private ask<T>(
    conn: Connection,
    method: string,
    params: unknown,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<T> {
    if (!conn.welcomed || this.bySocket.get(conn.ws) !== conn) {
      return Promise.reject(new BrowserError("Chrome is not connected.", "not_connected", 503));
    }
    if (opts?.signal?.aborted) {
      return Promise.reject(new BrowserError("The action was interrupted.", "aborted", 499));
    }
    const id = `b${++this.sequence}`;
    return new Promise<T>((resolve, reject) => {
      const timeoutMs = opts?.timeoutMs ?? this.timeoutMs;
      const finish = (error?: Error, value?: unknown) => {
        const pending = this.pending.get(id);
        if (!pending) return;
        this.pending.delete(id);
        clearTimeout(pending.timer);
        if (pending.signal && pending.onAbort) pending.signal.removeEventListener("abort", pending.onAbort);
        if (error) reject(error);
        else resolve(value as T);
      };
      const timer = setTimeout(() => {
        const pending = this.pending.get(id);
        if (pending) finish(new BrowserError(`Chrome did not answer ${method} within ${Math.round(timeoutMs / 1000)} seconds.`, "timeout", 504, true));
        try {
          conn.ws.send(JSON.stringify({ t: "event", event: { type: "cancel", id } }));
        } catch {}
      }, timeoutMs);
      const entry: Pending = { conn, method, timer, resolve: (v) => resolve(v as T), reject, signal: opts?.signal };
      if (opts?.signal) {
        const signal = opts.signal;
        entry.onAbort = () => {
          finish(new BrowserError("The action was interrupted; its page outcome is unknown.", "aborted", 499, true));
          try {
            conn.ws.send(JSON.stringify({ t: "event", event: { type: "cancel", id } }));
          } catch {}
        };
        signal.addEventListener("abort", entry.onAbort, { once: true });
      }
      this.pending.set(id, entry);
      try {
        conn.ws.send(JSON.stringify({ t: "req", id, method, params }));
      } catch (error) {
        finish(new BrowserError(`Could not reach Chrome: ${errorMessage(error)}`, "not_connected", 503));
      }
    });
  }

  private connFor(grant: BrowserGrant): Connection {
    const conn = this.byClient.get(grant.clientId);
    if (!conn || !conn.welcomed) {
      throw new BrowserError(
        "Chrome is not connected. Open Chrome with the Agent Handoff extension, or check Settings → Plugins → Browser.",
        "not_connected",
        503,
      );
    }
    return conn;
  }

  private sendToGrant<T>(
    grant: BrowserGrant,
    method: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
    timeoutMs?: number,
  ): Promise<T> {
    const approval = this.approvalContext.getStore();
    return this.ask<T>(
      this.connFor(grant),
      method,
      {
        tabId: grant.tabId,
        ...params,
        ...(approval?.token && approval.tool !== "batch" ? { approval: approval.token, approvalTool: approval.tool } : {}),
      },
      { signal, timeoutMs },
    );
  }

  private touch(grant: BrowserGrant): void {
    grant.lastUsedAt = this.now();
  }

  /** The plugin is being shut down (disable, restart, service stop). */
  shutdown(): void {
    try {
      this.persistResume();
    } catch (error) {
      this.options.logger?.warn("could not save the browser grant list", errorMessage(error));
    }
    for (const [id, pending] of [...this.pending.entries()]) {
      this.pending.delete(id);
      clearTimeout(pending.timer);
      if (pending.signal && pending.onAbort) pending.signal.removeEventListener("abort", pending.onAbort);
      pending.reject(new BrowserError("The browser plugin was stopped.", "shutdown", 503));
    }
    for (const conn of this.bySocket.values()) {
      if (conn.hello) clearTimeout(conn.hello);
      try {
        conn.ws.close(1001, "browser plugin stopped");
      } catch {}
    }
    this.byClient.clear();
    this.bySocket.clear();
    this.tabsByClient.clear();
    this.grants.clear();
    this.excludedTabs.clear();
    this.openedTabs.clear();
    this.lastActor.clear();
    this.histories.clear();
    this.browserSessions.clear();
    this.pairing = undefined;
  }

  /** A session was deleted: its pages go back to the reader, no one else gets them. */
  sessionEnded(sessionId: string): void {
    // A page is shared: deleting a conversation must not take it away from
    // the others. Only that conversation's "current page" pointer goes.
    this.activePage.delete(sessionId);
    this.histories.delete(sessionId);
    for (const [id, opened] of this.openedTabs) if (opened.sessionId === sessionId) this.openedTabs.delete(id);
  }

  // -----------------------------------------------------------------------
  // Tabs a page opened
  // -----------------------------------------------------------------------

  /** A tab opened by a session's action. It is not a grant: the session is told and may take it over. */
  private noteOpenedTab(clientId: string, event: Record<string, unknown>): void {
    const { tabId, openerTabId } = event;
    if (typeof tabId !== "number" || typeof openerTabId !== "number") return;
    const opener = this.grantForTab(clientId, openerTabId);
    const sessionId = opener ? this.lastActor.get(opener.id) : undefined;
    if (!opener || !sessionId) return;
    for (const [id, opened] of this.openedTabs) if (this.now() - opened.at > OPENED_TAB_TTL_MS) this.openedTabs.delete(id);
    this.openedTabs.set(`t_${randomBytes(4).toString("hex")}`, {
      clientId,
      tabId,
      sessionId,
      openerId: opener.id,
      url: typeof event.url === "string" ? event.url : "",
      at: this.now(),
      told: false,
    });
  }

  /**
   * What this session still has to hear about tabs its actions opened.
   *
   * A shared-mode tab gets its page from the next tab list, so wait briefly
   * for that instead of announcing a tab the session cannot name.
   */
  private async openedTabsNote(sessionId: string): Promise<string> {
    const news = [...this.openedTabs].filter(([, opened]) => opened.sessionId === sessionId && !opened.told);
    if (news.length === 0) return "";
    if (this.store.accessMode() === "shared") {
      const deadline = Date.now() + 1000;
      while (Date.now() < deadline && news.some(([, opened]) => !this.grantForTab(opened.clientId, opened.tabId))) await Bun.sleep(50);
    }
    const lines: string[] = [];
    for (const [id, opened] of news) {
      if (!this.openedTabs.has(id)) continue;
      opened.told = true;
      const grant = this.grantForTab(opened.clientId, opened.tabId);
      if (grant) {
        lines.push(`Page ${opened.openerId} opened a new tab: page ${grant.id} (${grant.url}). Pass page: "${grant.id}" to work with it.`);
        continue;
      }
      // The reader has not shared this tab, so name only its site.
      const listed = this.tabsByClient.get(opened.clientId)?.get(opened.tabId)?.url;
      const site = originOf(listed ?? "") ?? originOf(opened.url);
      lines.push(
        `Page ${opened.openerId} opened a new tab${site ? ` at ${site}` : ""}. It is not under Agent's control; if the task needs it, take it over with browser_open {"tab": "${id}"}.`,
      );
    }
    return lines.map((line) => `\n${line}`).join("");
  }

  private async adoptTool(id: unknown, sessionId: string, signal?: AbortSignal): Promise<ToolCallResult> {
    const opened = typeof id === "string" ? this.openedTabs.get(id) : undefined;
    if (!opened || opened.sessionId !== sessionId || this.now() - opened.at > OPENED_TAB_TTL_MS) {
      throw new BrowserError(
        "No such new tab. tab takes the id a result reported after this session's own action opened a tab; it expires after 10 minutes or when the tab closes.",
        "no_such_tab",
        404,
      );
    }
    const conn = this.byClient.get(opened.clientId);
    if (!conn?.welcomed) throw new BrowserError("Chrome is not connected.", "not_connected", 503);
    const held = this.grantForTab(opened.clientId, opened.tabId);
    if (held && held.createdBy !== "shared") {
      this.activePage.set(sessionId, held.id);
      return { output: `The new tab is already page ${held.id} (${held.url}). It is now this session's current page.` };
    }
    const result = await this.ask<OpenedPage>(conn, "page.adopt", { tabId: opened.tabId }, { signal });
    if (!this.openedTabs.has(String(id))) throw new BrowserError("The new tab is no longer available.", "no_such_tab", 404);
    const grant = this.grantOpenedPage(opened.clientId, opened.tabId, result, opened.url, sessionId);
    this.openedTabs.delete(String(id));
    return {
      output:
        `Took over the new tab as page ${grant.id} (${grant.title || "untitled"}): ${grant.url}. It is now this session's current page and browser_close can close it.` +
        (grant.errorPage ? " Chrome shows its error page there." : "") +
        "\nIts requests and console are recorded from now on; reload it to record its first load.",
    };
  }

  /** Fresh approval for a protected write/exec, or every clipboard-secret paste. */
  approvalFor(tool: string, input: Record<string, unknown>, sessionId: string): "ask" | undefined {
    if (tool === "paste_secret") return "ask";
    if (!PROTECTED_TOOLS.has(tool) || this.protectedOrigins.size === 0) return undefined;
    try {
      const grant = this.resolveTargets(sessionId, input.page)[0]!;
      const framed = typeof input.frame === "string" || (typeof input.ref === "string" && input.ref.includes(":"));
      return this.protectedOrigins.has(grant.origin) || (framed && this.protectedOrigins.size > 0) ? "ask" : undefined;
    } catch {
      return undefined;
    }
  }

  /** Issue a one-use extension credential after the reader accepted the host's prompt. */
  async approved(
    tool: string,
    input: Record<string, unknown>,
    sessionId: string,
  ): Promise<Record<string, unknown> | undefined> {
    if (this.approvalFor(tool, input, sessionId) !== "ask") return undefined;
    const grant = this.resolveTargets(sessionId, input.page)[0]!;
    this.requireActive(grant);
    const token = await this.issueApproval(grant, tool);
    return { __browserApproval: token };
  }

  /**
   * Mint a one-use extension credential for an already-authorized action.
   * Batch steps reissue right before each step runs: the reader approved
   * before a possibly 90-second batch began, so a ticket issued then would
   * expire behind earlier steps, waits or confirmations.
   */
  private async issueApproval(grant: BrowserGrant, tool: string): Promise<string> {
    this.requireExtensionFor(grant, [1, 6], "protected actions and clipboard-secret paste");
    const token = `ba_${randomBytes(24).toString("base64url")}`;
    await this.sendToGrant(grant, "page.approve", { approval: token, approvalTool: tool }, undefined, 5000);
    return token;
  }

  nestedToolCalls(tool: string, input: Record<string, unknown>, sessionId: string): BatchStep[] | undefined {
    if (tool !== "batch") return undefined;
    return this.batchSteps(input, sessionId);
  }

  private batchSteps(raw: Record<string, unknown>, sessionId: string): BatchStep[] {
    const input = raw as BatchInput;
    if (input[BATCH_PLAN]) return input[BATCH_PLAN];
    if (!Array.isArray(input.steps) || input.steps.length < 1 || input.steps.length > 12) {
      throw new BrowserError(
        `steps must contain 1–12 items: [{ tool, input }]. Allowed tools: ${BATCH_TOOL_NAMES.join(", ")}.`,
        "bad_batch",
        400,
      );
    }
    const plan: BatchStep[] = input.steps.map((rawStep, index) => {
      if (!isObject(rawStep) || typeof rawStep.tool !== "string" || !BATCH_TOOLS.has(rawStep.tool)) {
        throw new BrowserError(
          `Step ${index + 1} has a tool outside the batch whitelist. Allowed tools: ${BATCH_TOOL_NAMES.join(", ")}.`,
          "bad_batch",
          400,
        );
      }
      if (rawStep.input !== undefined && !isObject(rawStep.input)) {
        throw new BrowserError(`Step ${index + 1} input must be an object.`, "bad_batch", 400);
      }
      const stepInput: Record<string, unknown> = normalizeBrowserToolInput(
        rawStep.tool,
        { ...(isObject(rawStep.input) ? rawStep.input : {}) },
      );
      if (input.page !== undefined) {
        if (stepInput.page !== undefined && stepInput.page !== input.page) {
          throw new BrowserError("Every batch step must use the batch's page.", "bad_batch", 400);
        }
        stepInput.page = input.page;
      } else if (stepInput.page === undefined) {
        const current = this.activePage.get(sessionId);
        if (current) stepInput.page = current;
      }
      return { tool: rawStep.tool, input: stepInput };
    });
    Object.defineProperty(input, BATCH_PLAN, { value: plan, enumerable: false });
    return plan;
  }

  // -----------------------------------------------------------------------
  // Tools
  // -----------------------------------------------------------------------

  async callTool(
    tool: string,
    input: Record<string, unknown>,
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<ToolCallResult> {
    const token = typeof input.__browserApproval === "string" ? input.__browserApproval : "";
    return this.approvalContext.run({ token, tool }, async () => {
      const started = this.now();
      let result: ToolCallResult;
      let failure: BrowserError | undefined;
      try {
        if (this.approvalFor(tool, input, sessionId) === "ask" && !token) {
          throw new BrowserError("This action needs fresh reader approval.", "confirmation_required", 403);
        }
        result = await this.runTool(tool, input, sessionId, signal);
    } catch (error) {
      failure =
        error instanceof BrowserError
          ? error
          : new BrowserError(`browser tool failed: ${errorMessage(error)}`, "browser_error", 500, WRITE_TOOLS.has(tool));
      result = this.failureResult(tool, failure);
    }
      const verificationFailed = (result as BrowserToolResult)[EXPECT_FAILED] === true;
      if (tool !== "history") this.recordHistory(tool, input, sessionId, started, result, failure, verificationFailed);
      const note = await this.openedTabsNote(sessionId).catch(() => "");
      return note ? { ...result, output: result.output + note } : result;
    });
  }

  private async runTool(
    tool: string,
    input: Record<string, unknown>,
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<ToolCallResult> {
    this.sweep();
    this.assertSession(sessionId);
    const inputErr = validateBrowserToolInput(tool, input);
    if (inputErr) throw new BrowserError(inputErr, "bad_request", 400);
    if (ACTING_TOOLS.has(tool)) {
      const target = this.resolveTargets(sessionId, input.page)[0];
      if (target) this.lastActor.set(target.id, sessionId);
    }
    const expected = input.expect === undefined ? undefined : this.expectationIn(input.expect);
    if (expected && !EXPECT_TOOLS.has(tool)) {
      throw new BrowserError(`expect is not supported for ${tool}.`, "bad_expect", 400);
    }
    let grant: BrowserGrant | undefined;
    let responseAfter = 0;
    if (expected) {
      grant = this.resolveTargets(sessionId, input.page)[0]!;
      this.requireActive(grant);
      this.requireExtensionFor(grant, [1, 6], "action expectations");
      if (expected.response) responseAfter = await this.networkBaseline(grant, signal);
    }
    const result = await this.dispatchTool(tool, input, sessionId, signal);
    if (!expected || !grant) return result;
    if (result.isError) return { ...result, output: `${result.output}\nExpectation was not checked because the action failed.` };
    const checked = await this.checkExpectation(grant, expected, this.frameIn(input, grant), responseAfter, signal);
    if (checked.isError) {
      const failed: BrowserToolResult = {
        output:
          `${result.output}\n${checked.output}\n` +
          "The action ran, but its expectation failed. Do not retry the action automatically; inspect the page and browser_history before deciding.",
        isError: true,
        [EXPECT_FAILED]: true,
      };
      return failed;
    }
    return {
      output: `${result.output}\n${checked.output}`,
    };
  }

  private async dispatchTool(
    tool: string,
    input: Record<string, unknown>,
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<ToolCallResult> {
    switch (tool) {
      case "status":
        return this.statusTool(sessionId);
      case "tabs":
        return this.tabsTool(sessionId);
      case "history":
        return this.historyTool(input, sessionId);
      case "doctor":
        return await this.doctorTool(input, sessionId, signal);
      case "list_frames":
        return await this.framesTool(input, sessionId, signal);
      case "activate":
        return await this.activateTool(input, sessionId, signal);
      case "set_files":
        return await this.setFilesTool(input, sessionId, signal);
      case "drop_files":
        return await this.dropFilesTool(input, sessionId, signal);
      case "fill_form_fields":
        return await this.fillFieldsTool(input, sessionId, signal);
      case "text_events":
        return await this.textEventsTool(input, sessionId, signal);
      case "snapshot_page":
        return await this.snapshotTool(input, sessionId, signal);
      case "read_text":
        return await this.readTextTool(input, sessionId, signal);
      case "evaluate_script":
        return await this.evaluateTool(input, sessionId, signal);
      case "resize":
        return await this.resizeTool(input, sessionId, signal);
      case "emulate":
        return await this.emulateTool(input, sessionId, signal);
      case "route":
        return await this.routeTool(input, sessionId, signal);
      case "unroute":
        return await this.unrouteTool(input, sessionId, signal);
      case "record_trace":
        return await this.traceTool(input, sessionId, signal);
      case "save_pdf":
        return await this.pdfTool(input, sessionId, signal);
      case "wait_for":
        return await this.waitTool(input, sessionId, signal);
      case "wait_response":
        return await this.waitResponseTool(input, sessionId, signal);
      case "assert":
        return await this.assertTool(input, sessionId, signal);
      case "batch":
        return await this.batchTool(input, sessionId, signal);
      case "click_element":
        return await this.clickTool(input, sessionId, signal);
      case "hover_element":
        return await this.hoverTool(input, sessionId, signal);
      case "drag_element":
        return await this.dragTool(input, sessionId, signal);
      case "fill_element":
        return await this.fillTool(input, sessionId, signal);
      case "insert_html":
        return await this.insertHtmlTool(input, sessionId, signal);
      case "press_key":
        return await this.pressTool(input, sessionId, signal);
      case "scroll_page":
        return await this.scrollTool(input, sessionId, signal);
      case "open":
        return await this.openTool(input, sessionId, signal);
      case "navigate_page":
        return await this.navigateTool(input, sessionId, signal);
      case "take_screenshot":
        return await this.screenshotTool(input, sessionId, signal);
      case "console_messages":
        return await this.consoleTool(input, sessionId, signal);
      case "network":
        return await this.networkTool(input, sessionId, signal);
      case "downloads":
        return await this.downloadsTool(input, sessionId, signal);
      case "paste_secret":
        return await this.pasteSecretTool(input, sessionId, signal);
      case "release":
        return this.releaseTool(input, sessionId);
      case "handoff":
        return await this.handoffTool(input, sessionId, signal);
      case "close":
        return await this.closeTool(input, sessionId, signal);
      default:
        return { output: `unknown browser tool ${tool}`, isError: true };
    }
  }

  private failureResult(tool: string, error: BrowserError): ToolCallResult {
    const retryable = this.retryable(tool, error);
    const failure = {
      code: error.code.toLowerCase(),
      action: tool,
      actionSent: error.actionSent,
      outcome: error.outcome,
      retryable,
      message: error.message,
      hint: this.failureHint(tool, error, retryable),
    };
    return { output: `${error.message}\nFailure: ${JSON.stringify(failure)}`, isError: true };
  }

  private retryable(tool: string, error: BrowserError): boolean {
    if (WRITE_TOOLS.has(tool)) return !error.actionSent && error.code === "not_connected";
    return ["not_connected", "timeout", "not_attached", "page_error"].includes(error.code.toLowerCase());
  }

  private failureHint(tool: string, error: BrowserError, retryable: boolean): string {
    const code = error.code.toLowerCase();
    if (code === "stale_ref") return "Take a fresh browser_snapshot_page and use its new ref.";
    if (code === "extension_outdated") return "Reload the extension in chrome://extensions, then retry.";
    if (["confirmation_required", "protected_confirmation"].includes(code)) return "Ask for fresh reader approval; do not retry until it is granted.";
    if (["stopped", "paused", "blocked", "no_grant"].includes(code)) return "Ask the reader to grant or resume the page; do not repeat the action.";
    if (WRITE_TOOLS.has(tool) && error.actionSent) return "Do not retry automatically. Inspect browser_history, page state and network first; the action may already have run.";
    if (retryable) return "Restore the connection or page attachment, then retry once.";
    if (code.startsWith("bad_")) return "Correct the arguments before calling the tool again.";
    return "Use browser_history, then inspect the current snapshot or network state before deciding the next step.";
  }

  private recordHistory(
    tool: string,
    input: Record<string, unknown>,
    sessionId: string,
    started: number,
    result: ToolCallResult,
    failure?: BrowserError,
    verificationFailed = false,
  ): void {
    const entries = this.histories.get(sessionId) ?? [];
    const rawPage = typeof input.page === "string" && input.page !== "all" ? input.page : this.activePage.get(sessionId);
    entries.push({
      seq: ++this.historySequence,
      at: started,
      tool,
      ...(rawPage ? { page: textIn(rawPage, "", 100) } : {}),
      durationMs: Math.max(0, this.now() - started),
      outcome: failure?.outcome ?? (verificationFailed ? "unverified" : result.isError ? "failed" : "completed"),
      ...(failure
        ? { code: failure.code.toLowerCase(), retryable: this.retryable(tool, failure) }
        : verificationFailed
          ? { code: "expectation_failed", retryable: false }
          : result.isError
            ? { code: "tool_failed" }
            : {}),
    });
    this.histories.set(sessionId, entries.slice(-HISTORY_LIMIT));
  }

  private allGrants(): BrowserGrant[] {
    return [...this.grants.values()];
  }

  /**
   * Which page a call is about.
   *
   * A page is shared by every conversation, so a caller can name any grant.
   * With no `page`, the call uses the page this conversation last worked
   * with; a reader-granted tab is usable without ever picking a session.
   */
  private resolveTargets(sessionId: string, page: unknown): BrowserGrant[] {
    const all = this.allGrants();
    if (page === "all") return all;
    if (typeof page === "string" && page.length > 0) {
      const found = all.find((grant) => grant.id === page);
      if (!found) throw new BrowserError(`No page ${page} is authorized. browser_tabs lists the shared pages.`, "no_such_page", 404);
      this.activePage.set(sessionId, found.id);
      return [found];
    }
    const currentId = this.activePage.get(sessionId);
    const current = currentId ? all.find((grant) => grant.id === currentId) : undefined;
    if (current) return [current];
    if (all.length === 1) {
      this.activePage.set(sessionId, all[0]!.id);
      return [all[0]!];
    }
    if (all.length === 0) {
      throw new BrowserError(
        "No Chrome page is authorized yet. The reader hands one over with the Agent Handoff extension (Chrome right-click → “Hand to Agent”, or the settings page).",
        "no_page",
        404,
      );
    }
    throw new BrowserError(
      `No current page for this session. Call browser_tabs, then pass page (for example "${all[0]!.id}").`,
      "page_required",
      400,
    );
  }

  private requireActive(grant: BrowserGrant): void {
    if (grant.status !== "active") {
      throw new BrowserError(
        grant.reason || "The page is paused; ask the reader to confirm it in Settings → Plugins → Browser.",
        grant.status === "blocked" ? "blocked" : "paused",
        409,
      );
    }
  }

  private statusTool(sessionId: string): ToolCallResult {
    const clients = [...this.byClient.values()].filter((conn) => conn.welcomed);
    const paired = this.store.clients().length;
    const all = this.allGrants();
    const lines: string[] = [];
    if (clients.length > 0) {
      const versions = [...new Set(clients.map((conn) => conn.extensionVersion ?? "unknown"))].join(", ");
      lines.push(`Chrome extension: connected (${clients.length} connection${clients.length === 1 ? "" : "s"}, v${versions}).`);
    } else if (paired > 0) {
      lines.push("Chrome extension: paired but not connected. Open Chrome with the Agent Handoff extension, or re-pair in Settings → Plugins → Browser.");
    } else {
      lines.push("Chrome extension: not paired. Ask the reader to pair it in Settings → Plugins → Browser.");
    }
    lines.push(
      this.store.accessMode() === "shared"
        ? "Access mode: shared — every normal http(s) tab in the reader's Chrome is available."
        : "Access mode: handoff — only tabs the reader handed over are available.",
    );
    const currentId = this.activePage.get(sessionId);
    if (all.length === 0) {
      lines.push("No Chrome page is authorized. The reader hands one over in Chrome or in Settings → Plugins → Browser.");
    } else {
      lines.push(`Authorized pages, shared by every session (${all.length}):`);
      for (const grant of all) {
        lines.push(`- ${this.summaryLine(grant)}${grant.id === currentId ? " · this session's current page" : ""}`);
      }
    }
    return { output: lines.join("\n") };
  }

  private historyTool(input: Record<string, unknown>, sessionId: string): ToolCallResult {
    const limit = intIn(input.limit, 20, 1, HISTORY_LIMIT);
    const page = typeof input.page === "string" && input.page ? input.page : undefined;
    const failedOnly = input.failed_only === true;
    const entries = (this.histories.get(sessionId) ?? [])
      .filter((entry) => (!page || entry.page === page) && (!failedOnly || entry.outcome !== "completed"))
      .slice(-limit)
      .reverse();
    if (entries.length === 0) return { output: "No matching browser actions in this session's history." };
    const lines = entries.map((entry) => {
      const pageText = entry.page ? ` page ${entry.page}` : "";
      const code = entry.code ? ` code=${entry.code}` : "";
      const retry = entry.retryable !== undefined ? ` retryable=${entry.retryable}` : "";
      return `#${entry.seq} ${new Date(entry.at).toISOString()} ${entry.tool}${pageText} · ${entry.outcome} · ${Math.round(entry.durationMs)} ms${code}${retry}`;
    });
    return { output: `Browser history for this session (${entries.length}, newest first):\n${lines.join("\n")}` };
  }

  private async doctorTool(input: Record<string, unknown>, sessionId: string, signal?: AbortSignal): Promise<ToolCallResult> {
    const grant = this.resolveTargets(sessionId, input.page)[0]!;
    this.requireExtensionFor(grant, [1, 6], "browser_doctor");
    const conn = this.connFor(grant);
    const result = await this.sendToGrant<{
      attached?: boolean;
      lastDocument?: { url?: string; status?: number };
      failedRequests?: unknown;
      consoleErrors?: unknown;
      pendingRequests?: number;
      routeCount?: number;
      emulated?: boolean;
      tracing?: boolean;
    }>(grant, "page.doctor", {}, signal);
    const lines = [
      `Diagnosis for page ${grant.id}:`,
      `- Extension: v${conn.extensionVersion ?? "unknown"}; grant ${grant.status}; debugger ${result.attached ? "attached" : "not attached"}.`,
      `- Page: ${redactUrl(grant.url)}${grant.errorPage ? " · Chrome error page" : ""}${grant.reason ? ` · ${grant.reason}` : ""}`,
    ];
    if (result.lastDocument) {
      lines.push(
        `- Last document: ${redactUrl(textIn(result.lastDocument.url, "", 2000))}${typeof result.lastDocument.status === "number" ? ` · HTTP ${result.lastDocument.status}` : ""}`,
      );
    }
    lines.push(
      `- Runtime: ${result.pendingRequests ?? 0} pending request(s), ${result.routeCount ?? 0} route(s), emulation ${result.emulated ? "on" : "off"}, trace ${result.tracing ? "recording" : "off"}.`,
    );
    const failed = Array.isArray(result.failedRequests) ? result.failedRequests.filter(isObject) : [];
    if (failed.length > 0) {
      lines.push("Recent failed requests:");
      for (const entry of failed) {
        const seq = typeof entry.seq === "number" ? entry.seq : 0;
        const state = typeof entry.status === "number" ? `HTTP ${entry.status}` : textIn(entry.failed, "failed", 200);
        lines.push(`- #${seq} ${textIn(entry.method, "GET", 20)} ${redactUrl(textIn(entry.url, "", 2000))} → ${state}`);
      }
      lines.push("Use browser_network with a listed seq for detail; inspect before repeating any write.");
    }
    const consoleErrors = Array.isArray(result.consoleErrors) ? result.consoleErrors.filter(isObject) : [];
    if (consoleErrors.length > 0) {
      lines.push("Recent console/page errors:");
      for (const entry of consoleErrors) {
        const seq = typeof entry.seq === "number" ? entry.seq : 0;
        lines.push(`- #${seq} ${textIn(entry.text, "", 500).replace(/\s+/g, " ")}`);
      }
      lines.push("Use browser_console_messages with level=error for more context.");
    }
    const recent = (this.histories.get(sessionId) ?? [])
      .filter((entry) => entry.page === grant.id && entry.outcome !== "completed")
      .slice(-5)
      .reverse();
    if (recent.length > 0) {
      lines.push("Recent session failures:");
      for (const entry of recent) {
        lines.push(`- #${entry.seq} ${entry.tool}: ${entry.outcome}${entry.code ? ` · ${entry.code}` : ""}${entry.retryable === true ? " · retryable" : ""}`);
      }
    }
    if (failed.length === 0 && consoleErrors.length === 0 && recent.length === 0 && result.attached) {
      lines.push("No recent console, network or session failures were recorded.");
    }
    lines.push("No repair action was taken.");
    return { output: lines.join("\n") };
  }

  private summaryLine(grant: BrowserGrant): string {
    return `${grant.id} · ${grant.title || "(untitled)"} · ${grant.url} · ${grant.status}${grant.errorPage ? " · Chrome error page" : ""}`;
  }

  private tabsTool(sessionId: string): ToolCallResult {
    const all = this.allGrants();
    if (all.length === 0) {
      return {
        output:
          "No Chrome page is authorized yet. The reader hands one over with the Agent Handoff extension (Chrome right-click → “Hand to Agent”, or the settings page).",
      };
    }
    const currentId = this.activePage.get(sessionId);
    const lines: string[] = [];
    for (const grant of all) {
      lines.push(`${grant.id} — ${grant.title || "(untitled)"}${grant.id === currentId ? "  [this session's current page]" : ""}`);
      lines.push(`  URL: ${grant.url}`);
      lines.push(`  ${grant.status}${grant.createdBy === "agent" ? " · opened by a session" : ""}${grant.reason ? ` · ${grant.reason}` : ""}`);
    }
    lines.push("Pages are shared by every allowed session. Pass page on a call to switch this session's current page.");
    return { output: lines.join("\n") };
  }

  private validVisibility(raw: unknown): "visible" | "hidden" | undefined {
    return raw === "visible" || raw === "hidden" ? raw : undefined;
  }

  private throttlingNote(value: unknown): string {
    if (!isObject(value)) return "";
    const vis = this.validVisibility(value.visibilityState);
    const tabActive = value.tabActive !== false && value.visibilityState !== "background";
    if (value.throttled !== true && vis !== "hidden" && tabActive) return "";
    if (vis === "hidden") {
      return `\nNote: this tab is hidden (document.visibilityState=hidden); Chrome throttles rAF/timers/animations. Call browser_activate before visual or animation assertions.`;
    }
    const visDetail = vis ? `document.visibilityState=${vis}, focus-emulated` : "background tab, focus-emulated";
    return `\nNote: tab not focused (${visDetail}); rAF may still run normally, but call browser_activate if animations or visual updates appear throttled.`;
  }

  private frameIn(input: Record<string, unknown>, grant: BrowserGrant): { frame?: string } {
    if (input.frame === undefined || input.frame === "") return {};
    if (typeof input.frame !== "string" || !input.frame.trim() || input.frame.length > 500) {
      throw new BrowserError("frame must be a non-empty frame alias (e.g. f1), frameId, name, or URL substring.", "bad_frame", 400);
    }
    this.requireExtensionFor(grant, [1, 4], "frame targeting");
    return { frame: input.frame.trim() };
  }

  private async framesTool(input: Record<string, unknown>, sessionId: string, signal?: AbortSignal): Promise<ToolCallResult> {
    const grant = this.resolveTargets(sessionId, input.page)[0]!;
    this.requireActive(grant);
    this.requireExtensionFor(grant, [1, 4], "browser_list_frames");
    const result = await this.sendToGrant<{ frames?: unknown }>(grant, "page.frames", {}, signal);
    this.touch(grant);
    const frames = Array.isArray(result?.frames) ? result.frames.filter(isObject) : [];
    if (frames.length === 0) return { output: `Page ${grant.id}: no frames reported.` };
    const lines = [`Frames in page ${grant.id} (${frames.length}):`];
    for (const f of frames) {
      const alias = textIn(f.frame, "?", 16);
      const frameId = textIn(f.frameId, "", 80);
      const url = textIn(f.url, "", 500) || "(about:blank)";
      const name = textIn(f.name, "", 120);
      const parent = typeof f.parentFrame === "string" && f.parentFrame ? `parent=${f.parentFrame}` : "main";
      const originKind = f.crossOrigin === true ? "cross-origin" : "same-origin";
      const bits = [`- ${alias} (${parent}${f.parentFrame ? `, ${originKind}` : ""})`];
      if (name) bits.push(`name=${JSON.stringify(name)}`);
      bits.push(url);
      if (frameId) bits.push(`[id=${frameId}]`);
      lines.push(bits.join(" · "));
    }
    lines.push("Pass frame (e.g. f1, frameId, name, or a unique URL substring) to snapshot_page, read_text, evaluate_script, click_element, fill_element, press_key, wait_for, scroll_page, take_screenshot, or set_files.");
    return { output: lines.join("\n") };
  }

  private async activateTool(input: Record<string, unknown>, sessionId: string, signal?: AbortSignal): Promise<ToolCallResult> {
    const grant = this.resolveTargets(sessionId, input.page)[0]!;
    this.requireActive(grant);
    this.requireExtensionFor(grant, [1, 4], "browser_activate");
    const focusWindow = input.focus_window !== false;
    const result = await this.sendToGrant<{
      beforeVisibility?: string;
      beforeActive?: boolean;
      afterVisibility?: string;
      afterActive?: boolean;
      fps?: number;
      maxGapMs?: number;
      throttled?: boolean;
    }>(grant, "page.activate", { focus_window: focusWindow }, signal);
    this.touch(grant);
    const before = this.validVisibility(result?.beforeVisibility);
    const after = this.validVisibility(result?.afterVisibility);
    const wasInactive = result?.beforeActive === false || result?.beforeVisibility === "background";
    const parts: string[] = [];
    if (wasInactive) parts.push("tab: inactive → active");
    if (before && after) parts.push(`document.visibilityState: ${before} → ${after}`);
    else if (after) parts.push(`document.visibilityState: ${after}`);
    const fps = typeof result?.fps === "number" ? `${result.fps} fps` : "unknown fps";
    const gap = typeof result?.maxGapMs === "number" ? `, max frame gap ${result.maxGapMs} ms` : "";
    parts.push(`sampled ${fps}${gap}`);
    const warn =
      result?.throttled === true
        ? "\nNote: rendering still appears throttled (e.g. window minimized or headless compositor cap)."
        : "";
    return {
      output: `Page ${grant.id}: activated (${parts.join(", ")}).${warn}`,
    };
  }

  private resolveUploadPaths(raw: unknown): string[] {
    if (!Array.isArray(raw)) throw new BrowserError("paths must be an array of local file paths.", "bad_files", 400);
    if (raw.length > 50) throw new BrowserError("at most 50 files can be attached at once.", "bad_files", 400);
    const home = homedir();
    const out: string[] = [];
    for (const item of raw) {
      if (typeof item !== "string" || !item.trim()) {
        throw new BrowserError("every entry in paths must be a non-empty file path string.", "bad_files", 400);
      }
      const trimmed = item.trim();
      const expanded =
        trimmed === "~"
          ? home
          : trimmed.startsWith("~/") || trimmed.startsWith("~\\")
            ? join(home, trimmed.slice(2))
            : trimmed;
      const abs = resolvePath(expanded);
      let stat: ReturnType<typeof statSync>;
      try {
        stat = statSync(abs);
      } catch {
        throw new BrowserError(`File not found: ${abs}`, "file_not_found", 400);
      }
      if (!stat.isFile()) {
        throw new BrowserError(`Not a regular file: ${abs}`, "not_a_file", 400);
      }
      out.push(abs);
    }
    return out;
  }

  private async setFilesTool(input: Record<string, unknown>, sessionId: string, signal?: AbortSignal): Promise<ToolCallResult> {
    const grant = this.resolveTargets(sessionId, input.page)[0]!;
    this.requireActive(grant);
    this.requireExtensionFor(grant, [1, 4], "browser_set_files");
    const frame = this.frameIn(input, grant);
    const target = this.targetIn(input, true, grant);
    const files = this.resolveUploadPaths(input.paths);
    const checkAccept = input.check_accept !== false;
    const result = await this.sendToGrant<{
      frame?: string;
      files?: { name?: string; size?: number; type?: string }[];
    }>(
      grant,
      "page.set_files",
      { ...frame, ...target.params, files, check_accept: checkAccept },
      signal,
    );
    this.touch(grant);
    const frameTag = typeof result?.frame === "string" && result.frame !== "f0" ? ` (frame ${result.frame})` : "";
    const attached = Array.isArray(result?.files) ? result.files : [];
    if (files.length === 0) {
      return { output: `Page ${grant.id}${frameTag}: cleared files on ${target.label}.` + this.pauseNote(grant) };
    }
    const list = attached
      .map((f) => {
        const name = textIn(f.name, "?", 200);
        const size = typeof f.size === "number" ? ` (${f.size} bytes)` : "";
        return `${name}${size}`;
      })
      .join(", ");
    return {
      output:
        `Page ${grant.id}${frameTag}: attached ${attached.length || files.length} file(s) to ${target.label}${list ? `: ${list}` : ""}.` +
        this.pauseNote(grant),
    };
  }

  private async dropFilesTool(input: Record<string, unknown>, sessionId: string, signal?: AbortSignal): Promise<ToolCallResult> {
    const grant = this.resolveTargets(sessionId, input.page)[0]!;
    this.requireActive(grant);
    this.requireExtensionFor(grant, [1, 4], "browser_drop_files");
    const frame = this.frameIn(input, grant);
    const target = this.targetIn(input, true, grant, true);
    const files = this.resolveUploadPaths(input.paths);
    if (files.length === 0) throw new BrowserError("paths must include at least one local file.", "bad_files", 400);
    const result = await this.sendToGrant<{ frame?: string }>(
      grant,
      "page.drop_files",
      { ...frame, ...target.params, files },
      signal,
    );
    this.touch(grant);
    const frameTag = typeof result?.frame === "string" && result.frame !== "f0" ? ` (frame ${result.frame})` : "";
    const names = files.map((p) => p.split(/[/\\]/).pop() ?? p).join(", ");
    return {
      output: `Page ${grant.id}${frameTag}: dropped ${files.length} file(s) onto ${target.label}: ${names}.` + this.pauseNote(grant),
    };
  }

  private async fillFieldsTool(input: Record<string, unknown>, sessionId: string, signal?: AbortSignal): Promise<ToolCallResult> {
    const grant = this.resolveTargets(sessionId, input.page)[0]!;
    this.requireActive(grant);
    this.requireExtensionFor(grant, [1, 5], "batch fill_element fields");
    const defaultFrame = this.frameIn(input, grant);
    if (!Array.isArray(input.fields) || input.fields.length === 0) {
      throw new BrowserError("fields must be a non-empty array of form field updates.", "bad_form", 400);
    }
    if (input.fields.length > 50) throw new BrowserError("at most 50 fields can be filled in one call.", "bad_form", 400);
    const timeoutMs = input.timeout_ms !== undefined ? intIn(input.timeout_ms, 5000, 0, 30_000) : undefined;
    const fields: Record<string, unknown>[] = [];
    let keysWaitTotal = 0;
    for (let i = 0; i < input.fields.length; i++) {
      const raw = input.fields[i];
      if (!isObject(raw)) throw new BrowserError(`field #${i + 1} must be an object`, "bad_form", 400);
      const fieldFrame = raw.frame !== undefined ? this.frameIn(raw, grant) : defaultFrame;
      const target = this.targetIn(raw, true, grant, false);
      if (raw.mode !== undefined && raw.mode !== "text" && raw.mode !== "paste" && raw.mode !== "keys") {
        throw new BrowserError(`field #${i + 1}: mode must be "text", "paste" or "keys"`, "bad_mode", 400);
      }
      if (raw.html !== undefined && typeof raw.html !== "boolean") {
        throw new BrowserError(`field #${i + 1}: html must be a boolean`, "bad_mode", 400);
      }
      const modeFromHtml = raw.html === true ? "paste" : "text";
      if (raw.mode !== undefined && raw.html !== undefined && raw.mode !== modeFromHtml) {
        throw new BrowserError(
          `field #${i + 1}: mode ${JSON.stringify(raw.mode)} conflicts with html: ${String(raw.html)}`,
          "bad_mode",
          400,
        );
      }
      const mode = raw.mode !== undefined ? raw.mode : raw.html === true ? "paste" : "text";

      if (raw.paths !== undefined) {
        if (mode !== "text") throw new BrowserError(`field #${i + 1}: paths cannot be combined with mode ${mode}`, "bad_mode", 400);
        if (raw.value !== undefined) throw new BrowserError(`field #${i + 1}: give paths or value, not both`, "bad_form", 400);
        const files = this.resolveUploadPaths(raw.paths);
        fields.push({
          ...fieldFrame,
          ...target.params,
          mode: "files",
          kind: "file",
          files,
          check_accept: raw.check_accept !== false,
          label: target.label,
        });
        continue;
      }

      if (raw.delay_ms !== undefined && mode !== "keys") {
        throw new BrowserError(`field #${i + 1}: delay_ms is only valid with mode "keys"`, "bad_mode", 400);
      }
      if (raw.wait_ms !== undefined && mode !== "paste") {
        throw new BrowserError(`field #${i + 1}: wait_ms is only valid with mode "paste"`, "bad_mode", 400);
      }

      if (mode === "keys") {
        if (typeof raw.value !== "string") throw new BrowserError(`field #${i + 1}: mode "keys" needs a string value`, "bad_form", 400);
        if (raw.value.length === 0) throw new BrowserError(`field #${i + 1}: mode "keys" needs a non-empty value`, "bad_form", 400);
        if (raw.value.length > 1000) throw new BrowserError(`field #${i + 1}: keys value is too long (max 1000 characters)`, "bad_text", 400);
        if (raw.value.includes("\t")) {
          throw new BrowserError(
            `field #${i + 1}: a tab in mode "keys" would press Tab and move to the next field; remove it or use mode "text"`,
            "bad_text",
            400,
          );
        }
        if (
          raw.delay_ms !== undefined &&
          (typeof raw.delay_ms !== "number" || !Number.isInteger(raw.delay_ms) || raw.delay_ms < 0 || raw.delay_ms > 500)
        ) {
          throw new BrowserError(`field #${i + 1}: delay_ms must be an integer from 0 to 500`, "bad_delay", 400);
        }
        const delayMs = raw.delay_ms === undefined ? 0 : raw.delay_ms;
        keysWaitTotal += Array.from(raw.value).length * delayMs;
        if (keysWaitTotal > 20_000) throw new BrowserError("keys mode delays would exceed 20000 ms in one call", "too_long", 400);
        fields.push({
          ...fieldFrame,
          ...target.params,
          mode: "keys",
          kind: "keys",
          text: raw.value,
          delay_ms: delayMs,
          label: target.label,
        });
        continue;
      }

      if (mode === "paste") {
        if (typeof raw.value !== "string") throw new BrowserError(`field #${i + 1}: mode "paste" needs a string HTML value`, "bad_form", 400);
        if (raw.value.length > 200_000) throw new BrowserError(`field #${i + 1} value is too long (max 200000 characters)`, "bad_text", 400);
        if (
          raw.wait_ms !== undefined &&
          (typeof raw.wait_ms !== "number" || !Number.isInteger(raw.wait_ms) || raw.wait_ms < 0 || raw.wait_ms > 5000)
        ) {
          throw new BrowserError(`field #${i + 1}: wait_ms must be an integer from 0 to 5000`, "bad_wait", 400);
        }
        fields.push({
          ...fieldFrame,
          ...target.params,
          mode: "paste",
          kind: "paste",
          text: raw.value,
          ...(raw.wait_ms !== undefined ? { wait_ms: raw.wait_ms } : {}),
          label: target.label,
        });
        continue;
      }

      if (typeof raw.value === "boolean") {
        fields.push({
          ...fieldFrame,
          ...target.params,
          mode: "text",
          kind: "checked",
          checked: raw.value,
          label: target.label,
        });
      } else if (typeof raw.value === "string") {
        if (raw.value.length > 100_000) throw new BrowserError(`field #${i + 1} value is too long`, "bad_text", 400);
        fields.push({
          ...fieldFrame,
          ...target.params,
          mode: "text",
          kind: "text",
          text: raw.value,
          label: target.label,
        });
      } else {
        throw new BrowserError(`field #${i + 1} needs value (string or boolean) or paths (string[])`, "bad_form", 400);
      }
    }
    const result = await this.sendToGrant<{ results?: unknown }>(
      grant,
      "page.fill_form",
      { fields, ...(timeoutMs !== undefined ? { timeout_ms: timeoutMs } : {}) },
      signal,
      Math.max(this.timeoutMs, BATCH_REQUEST_TIMEOUT_MS),
    );
    this.touch(grant);
    const rawResults = Array.isArray(result?.results) ? result.results.filter(isObject) : [];
    const results = rawResults.map((entry, index) => {
      const selector = textIn(entry.label, `field #${index + 1}`, 300);
      const mode = textIn(entry.mode, "text", 20);
      const item: Record<string, unknown> = { selector, ok: entry.ok === true, mode };
      if (typeof entry.paragraphs === "number") item.paragraphs = entry.paragraphs;
      if (typeof entry.lists === "number" && entry.lists > 0) item.lists = entry.lists;
      if (typeof entry.listItems === "number" && entry.listItems > 0) item.listItems = entry.listItems;
      if (entry.ok !== true) item.error = textIn(entry.error, "unknown field error", 600);
      return item;
    });
    const okCount = results.filter((item) => item.ok === true).length;
    const total = fields.length;
    const header = `Page ${grant.id}: filled ${okCount}/${total} field${total === 1 ? "" : "s"}:`;
    const lines = results.map((item) => `- ${JSON.stringify(item)}`);
    return {
      output: [header, ...lines].join("\n") + this.pauseNote(grant),
      ...(okCount === total ? {} : { isError: true }),
    };
  }

  private async textEventsTool(input: Record<string, unknown>, sessionId: string, signal?: AbortSignal): Promise<ToolCallResult> {
    const grant = this.resolveTargets(sessionId, input.page)[0]!;
    this.requireActive(grant);
    this.requireExtensionFor(grant, [1, 4], "browser_text_events");
    const frame = this.frameIn(input, grant);
    let textFilter = "";
    if (input.text !== undefined) {
      if (typeof input.text !== "string") throw new BrowserError("text must be a string.", "bad_text", 400);
      textFilter = input.text.trim();
      if (textFilter.length > 500) throw new BrowserError("text filter is too long (max 500 characters).", "bad_text", 400);
    }
    if (
      input.wait_ms !== undefined &&
      (typeof input.wait_ms !== "number" || !Number.isInteger(input.wait_ms) || input.wait_ms < 0 || input.wait_ms > 30_000)
    ) {
      throw new BrowserError("wait_ms must be an integer from 0 to 30000.", "bad_wait", 400);
    }
    const waitMs = input.wait_ms === undefined ? 0 : input.wait_ms;
    if (textFilter || waitMs > 0) this.requireExtensionFor(grant, [1, 5], "text event filtering/waiting");
    const params: Record<string, unknown> = {
      ...frame,
      limit: intIn(input.limit, 50, 1, 200),
    };
    if (Array.isArray(input.kinds)) {
      const allowed = new Set(["toast", "aria-live", "dialog", "alert"]);
      const kinds = input.kinds.filter((k): k is string => typeof k === "string" && allowed.has(k));
      if (kinds.length > 0) params.kinds = kinds;
    }
    if (typeof input.since === "number" && Number.isFinite(input.since)) params.since = Math.max(0, Math.floor(input.since));
    if (typeof input.after === "number" && Number.isFinite(input.after)) params.after = Math.max(0, Math.floor(input.after));
    if (textFilter) params.text = textFilter;
    if (waitMs > 0) params.wait_ms = waitMs;
    const result = await this.sendToGrant<{ entries?: unknown; waitedMs?: number }>(grant, "page.text_events", params, signal);
    this.touch(grant);
    const entries = Array.isArray(result?.entries) ? result.entries.filter(isObject) : [];
    if (entries.length === 0) {
      if (waitMs > 0) return { output: `Page ${grant.id}: no matching text events within ${waitMs} ms.` };
      return { output: `Page ${grant.id}: no transient text events captured.` };
    }
    const lines = entries.map((entry) => {
      const seq = typeof entry.seq === "number" ? entry.seq : 0;
      const kind = textIn(entry.kind, "toast", 20);
      const frameAlias = typeof entry.frame === "string" && entry.frame && entry.frame !== "f0" ? ` ${entry.frame}` : "";
      const ts = typeof entry.ts === "number" ? `${new Date(entry.ts).toISOString().slice(11, 23)}Z` : "";
      const text = textIn(entry.text, "", 800).replace(/\s+/g, " ");
      return `#${seq} [${kind}${frameAlias}${ts ? ` ${ts}` : ""}] ${text}`;
    });
    const waited =
      waitMs > 0 && typeof result?.waitedMs === "number" ? `, waited ${Math.max(0, Math.round(result.waitedMs))} ms` : "";
    return { output: `Text events for page ${grant.id} (${entries.length}${waited}, timestamps UTC):\n${lines.join("\n")}` };
  }

  private formatSnapshot(grant: BrowserGrant, value: unknown, root?: string, filter: string[] = []): string {
    if (!isObject(value)) throw new BrowserError("Chrome returned an empty snapshot", "bad_snapshot", 502);
    const doc = typeof value.doc === "string" ? value.doc : "?";
    const url = typeof value.url === "string" ? value.url : grant.url;
    const title = typeof value.title === "string" ? value.title : grant.title;
    const frameTag = typeof value.frame === "string" && value.frame && value.frame !== "f0" ? ` [frame ${value.frame}]` : "";
    const elements = Array.isArray(value.elements) ? (value.elements as SnapshotElement[]) : [];
    const shown = elements.length;
    const legacyTruncated = typeof value.truncated === "number" ? Math.max(0, Math.floor(value.truncated)) : 0;
    const pagingResponse = typeof value.offset === "number";
    const offset = pagingResponse ? Math.max(0, Math.floor(value.offset as number)) : 0;
    const total = typeof value.total === "number" ? Math.max(0, Math.floor(value.total)) : undefined;
    const remaining = typeof value.remaining === "number" ? Math.max(0, Math.floor(value.remaining)) : undefined;
    const moreFlag = value.more === true;
    const more =
      moreFlag ||
      (total !== undefined ? offset + shown < total : remaining !== undefined ? remaining > 0 : legacyTruncated > 0);
    const rootTag = root ? ` in ${JSON.stringify(root)}` : "";
    const filterText = filter.join(" | ");
    const filterTag = filter.length > 0 ? ` matching ${JSON.stringify(filterText)}` : "";
    const lines = [`Page ${grant.id}${frameTag}: ${title || "(untitled)"}`, `URL: ${url}`, `Document: ${doc}`];
    if (grant.errorPage) lines.push("Chrome is showing its own error page for this URL; browser_navigate_page can go elsewhere, back or reload.");
    if (typeof value.dialog === "string" && value.dialog) {
      lines.push(`A page dialog was dismissed with Cancel: ${value.dialog.slice(0, 500)}`);
    }
    if (shown === 0) {
      if (offset > 0) {
        lines.push(
          `No interactive elements at offset ${offset}${filter.length > 0 ? ` matching ${JSON.stringify(filterText)}` : ""}${total !== undefined ? ` (${total} in total)` : ""}.`,
        );
      } else if (filter.length > 0) {
        lines.push(`No interactive elements matched filter ${JSON.stringify(filterText)}.`);
      } else {
        lines.push("No interactive elements were found.");
      }
    } else {
      const span = offset > 0 ? `${offset + 1}–${offset + shown}` : `${shown}`;
      let count: string;
      if (total !== undefined) {
        count =
          total === shown && offset === 0
            ? `${shown} shown`
            : offset > 0
              ? `${span} of ${total}`
              : `${shown} shown of ${total}`;
      } else if (remaining !== undefined && remaining > 0) {
        count = offset > 0 ? `${span}, ${remaining} more` : `${shown} shown, ${remaining} more`;
      } else if (!pagingResponse && legacyTruncated > 0) {
        count = `${shown} shown, ${legacyTruncated} more`;
      } else if (more) {
        count = offset > 0 ? `${span}, more available` : `${shown} shown, more available`;
      } else {
        count = offset > 0 ? span : `${shown} shown`;
      }
      lines.push(`Interactive elements${rootTag}${filterTag} (${count}):`);
      for (const element of elements) {
        const ref = textIn(element.ref, "?", 20);
        const role = textIn(element.role, "element", 40);
        const name = textIn(element.name, "", 240).replace(/\s+/g, " ");
        const context = textIn(element.context, "", 80).replace(/\s+/g, " ");
        const bits = [`[${ref}] ${role}`];
        if (name) bits.push(JSON.stringify(name));
        if (context) bits.push(`ctx=${JSON.stringify(context)}`);
        if (typeof element.type === "string" && element.type) bits.push(`type=${element.type}`);
        if (typeof element.accept === "string" && element.accept) bits.push(`accept=${JSON.stringify(element.accept)}`);
        if (element.multiple === true) bits.push("multiple");
        if (element.hidden === true) bits.push("hidden");
        if (element.disabled === true) bits.push("disabled");
        if (element.checked === true) bits.push("checked");
        if (typeof element.css === "string" && element.css) bits.push(`css=${textIn(element.css, "", 200)}`);
        if (typeof element.locator === "string" && element.locator) bits.push(`→ page.${textIn(element.locator, "", 400)}`);
        lines.push(bits.join(" "));
      }
    }
    if (typeof value.tree === "string" && value.tree.trim()) {
      lines.push("", "Accessibility tree:", value.tree);
    }
    if (more) {
      if (pagingResponse && shown > 0) {
        const nextOffset = offset + shown;
        const rootArg = root ? `, root=${JSON.stringify(root)}` : "";
        const filterArg =
          filter.length > 0 ? `, filter=${JSON.stringify(filter.length === 1 ? filter[0]! : filter)}` : "";
        lines.push(
          `More elements: call browser_snapshot_page with offset=${nextOffset}${rootArg}${filterArg} (same page/frame) to list the next page; controls not listed can still be targeted with selector or visible text.`,
        );
      } else if (legacyTruncated > 0) {
        lines.push("More elements exist; controls not listed can still be targeted with selector or visible text.");
      }
    }
    return lines.join("\n") + this.throttlingNote(value);
  }

  private async snapshotTool(input: Record<string, unknown>, sessionId: string, signal?: AbortSignal): Promise<ToolCallResult> {
    const grant = this.resolveTargets(sessionId, input.page)[0]!;
    this.requireActive(grant);
    const frame = this.frameIn(input, grant);
    const rootRaw = input.root;
    let root: string | undefined;
    if (rootRaw !== undefined) {
      if (typeof rootRaw !== "string") throw new BrowserError("root must be a CSS selector or an element ref string.", "bad_root", 400);
      const trimmed = rootRaw.trim();
      if (trimmed.length > 1000) throw new BrowserError("root is too long (max 1000 characters).", "bad_root", 400);
      if (trimmed) root = trimmed;
    }
    const rawOffset = input.offset;
    if (
      rawOffset !== undefined &&
      (typeof rawOffset !== "number" || !Number.isInteger(rawOffset) || rawOffset < 0 || rawOffset > 10_000)
    ) {
      throw new BrowserError("offset must be an integer from 0 to 10000.", "bad_offset", 400);
    }
    const offset = rawOffset === undefined ? 0 : rawOffset;
    let filterTerms: string[] = [];
    if (input.filter !== undefined) {
      const rawFilters = Array.isArray(input.filter) ? input.filter : [input.filter];
      if (rawFilters.length === 0 || rawFilters.length > 20) {
        throw new BrowserError("filter must be a non-empty string or an array of up to 20 strings.", "bad_filter", 400);
      }
      for (const raw of rawFilters) {
        if (typeof raw !== "string") {
          throw new BrowserError("filter entries must be strings.", "bad_filter", 400);
        }
        const term = raw.trim();
        if (!term || term.length > 200) {
          throw new BrowserError("filter entries must be 1–200 characters.", "bad_filter", 400);
        }
        const lower = term.toLowerCase();
        if (!filterTerms.includes(lower)) filterTerms.push(lower);
      }
    }
    if (filterTerms.length > 0) this.requireExtensionFor(grant, [1, 5, 1], "snapshot text filtering");
    if (root || offset > 0) {
      this.requireExtensionFor(grant, [1, 5], root ? "snapshot root scoping" : "snapshot offset paging");
    }
    const detail = input.detail === "with-text" || input.detail === "tree" ? input.detail : "interactive";
    if (detail !== "interactive") this.requireExtensionFor(grant, [1, 4], "snapshot detail modes");
    const maxElements = intIn(input.max_elements, 200, 1, 500);
    const result = await this.sendToGrant<unknown>(
      grant,
      "page.snapshot",
      {
        ...frame,
        max_elements: maxElements,
        locators: input.locators === true,
        ...(detail !== "interactive" ? { detail } : {}),
        ...(root ? { root } : {}),
        ...(offset > 0 ? { offset } : {}),
        ...(filterTerms.length > 0 ? { filter: filterTerms } : {}),
      },
      signal,
    );
    this.touch(grant);
    return { output: this.formatSnapshot(grant, result, root, filterTerms) };
  }

  private responseConditionIn(raw: unknown): ResponseCondition {
    if (!isObject(raw)) throw new BrowserError("response must be an object with a url glob.", "bad_response", 400);
    if (typeof raw.url !== "string" || !raw.url.trim() || raw.url.length > 2000) {
      throw new BrowserError("response.url must be a non-empty full-URL glob of at most 2000 characters.", "bad_response", 400);
    }
    if (raw.method !== undefined && (typeof raw.method !== "string" || !/^[A-Za-z]{1,20}$/.test(raw.method))) {
      throw new BrowserError("response.method must be an HTTP method name.", "bad_response", 400);
    }
    if (
      raw.status !== undefined &&
      (typeof raw.status !== "number" || !Number.isInteger(raw.status) || raw.status < 100 || raw.status > 599)
    ) {
      throw new BrowserError("response.status must be an integer from 100 to 599.", "bad_response", 400);
    }
    if (raw.frame !== undefined && (typeof raw.frame !== "string" || !raw.frame.trim() || raw.frame.length > 500)) {
      throw new BrowserError("response.frame must be a frame alias from browser_list_frames.", "bad_response", 400);
    }
    return {
      url: raw.url,
      ...(typeof raw.method === "string" ? { method: raw.method.toUpperCase() } : {}),
      ...(typeof raw.status === "number" ? { status: raw.status } : {}),
      ...(typeof raw.frame === "string" ? { frame: raw.frame.trim() } : {}),
    };
  }

  private expectationIn(raw: unknown): Expectation {
    if (!isObject(raw)) throw new BrowserError("expect must be an object.", "bad_expect", 400);
    const expected: Expectation = { wait: {}, timeoutMs: intIn(raw.timeout_ms, 5000, 50, 30_000) };
    for (const key of ["text", "text_gone", "selector", "url_contains"] as const) {
      if (raw[key] === undefined) continue;
      if (typeof raw[key] !== "string" || !raw[key]) {
        throw new BrowserError(`${key} must be a non-empty string.`, "bad_expect", 400);
      }
      expected.wait[key] = raw[key];
    }
    if (raw.state !== undefined) {
      if (!["attached", "detached", "visible", "hidden"].includes(String(raw.state))) {
        throw new BrowserError("state must be attached, detached, visible or hidden.", "bad_expect", 400);
      }
      if (typeof raw.selector !== "string") {
        throw new BrowserError("state requires selector.", "bad_expect", 400);
      }
      expected.wait.state = raw.state;
    }
    if (raw.response !== undefined) expected.response = this.responseConditionIn(raw.response);
    if (!expected.response && Object.keys(expected.wait).length === 0) {
      throw new BrowserError("Give at least one page or response condition.", "bad_expect", 400);
    }
    return expected;
  }

  private async networkBaseline(grant: BrowserGrant, signal?: AbortSignal): Promise<number> {
    const result = await this.sendToGrant<{ entries?: unknown }>(grant, "page.network", { limit: 1 }, signal);
    const entries = Array.isArray(result?.entries) ? result.entries : [];
    const last = entries.length > 0 && isObject(entries.at(-1)) ? entries.at(-1)! : {};
    return typeof last.seq === "number" && Number.isInteger(last.seq) ? last.seq : 0;
  }

  private responseLine(raw: unknown): string {
    const entry = isObject(raw) ? raw : {};
    const seq = typeof entry.seq === "number" ? `#${entry.seq} ` : "";
    const method = textIn(entry.method, "GET", 20);
    const url = redactUrl(textIn(entry.url, "", 2000));
    const status =
      typeof entry.status === "number"
        ? `HTTP ${entry.status}`
        : typeof entry.failed === "string"
          ? `failed: ${textIn(entry.failed, "", 300)}`
          : "pending";
    const duration = typeof entry.durationMs === "number" ? ` · ${Math.round(entry.durationMs)} ms` : "";
    const frame = typeof entry.frame === "string" && entry.frame !== "f0" ? ` · ${entry.frame}` : "";
    return `${seq}${method} ${url} → ${status}${duration}${frame}`;
  }

  private async waitResponseTool(input: Record<string, unknown>, sessionId: string, signal?: AbortSignal): Promise<ToolCallResult> {
    const grant = this.resolveTargets(sessionId, input.page)[0]!;
    this.requireActive(grant);
    this.requireExtensionFor(grant, [1, 6], "browser_wait_response");
    const condition = this.responseConditionIn(input);
    const after = intIn(input.after, 0, 0, Number.MAX_SAFE_INTEGER);
    const result = await this.sendToGrant<{ met?: boolean; waitedMs?: number; entry?: unknown }>(
      grant,
      "page.wait_response",
      { ...condition, after, timeout_ms: intIn(input.timeout_ms, 5000, 50, 30_000) },
      signal,
      45_000,
    );
    this.touch(grant);
    const waited = Math.round(result?.waitedMs ?? 0);
    return {
      output: result?.met
        ? `Response matched after ${waited} ms: ${this.responseLine(result.entry)}`
        : `No matching response within ${waited} ms (after request #${after}).`,
    };
  }

  private async assertTool(input: Record<string, unknown>, sessionId: string, signal?: AbortSignal): Promise<ToolCallResult> {
    const grant = this.resolveTargets(sessionId, input.page)[0]!;
    this.requireActive(grant);
    this.requireExtensionFor(grant, [1, 6], "browser_assert");
    const expected = this.expectationIn(input);
    const responseAfter =
      input.after === undefined ? "last_action" : intIn(input.after, 0, 0, Number.MAX_SAFE_INTEGER);
    const checked = await this.checkExpectation(grant, expected, this.frameIn(input, grant), responseAfter, signal);
    return { ...checked, output: `${checked.isError ? "Assertion failed" : "Assertion passed"}:\n${checked.output}` };
  }

  private async checkExpectation(
    grant: BrowserGrant,
    expected: Expectation,
    frame: { frame?: string },
    responseAfter: number | "last_action",
    signal?: AbortSignal,
  ): Promise<ToolCallResult> {
    const checks: Promise<{ ok: boolean; text: string }>[] = [];
    if (expected.response) {
      const condition = expected.response;
      checks.push(
        this.sendToGrant<{ met?: boolean; waitedMs?: number; entry?: unknown }>(
          grant,
          "page.wait_response",
          {
            ...condition,
            ...(responseAfter === "last_action" ? { since_action: true } : { after: responseAfter }),
            timeout_ms: expected.timeoutMs,
          },
          signal,
          45_000,
        ).then((result) => ({
          ok: result?.met === true,
          text: result?.met
            ? `Response: ${this.responseLine(result.entry)}`
            : `Response not matched ${responseAfter === "last_action" ? "since the last action" : `after #${responseAfter}`}: ${JSON.stringify(condition)}`,
        })),
      );
    }
    if (Object.keys(expected.wait).length > 0) {
      checks.push(
        this.sendToGrant<{ met?: boolean; waitedMs?: number }>(
          grant,
          "page.wait",
          { ...frame, ...expected.wait, timeout_ms: expected.timeoutMs },
          signal,
          45_000,
        ).then((result) => ({
          ok: result?.met === true,
          text: result?.met
            ? `Page conditions met: ${JSON.stringify(expected.wait)}`
            : `Page conditions not met: ${JSON.stringify(expected.wait)}`,
        })),
      );
    }
    const results = await Promise.all(checks);
    this.touch(grant);
    return {
      output: results.map((result) => `${result.ok ? "PASS" : "FAIL"} ${result.text}`).join("\n"),
      ...(results.every((result) => result.ok) ? {} : { isError: true }),
    };
  }

  private async navigationEpoch(grant: BrowserGrant, signal?: AbortSignal): Promise<number> {
    const result = await this.sendToGrant<{ navEpoch?: number }>(grant, "page.doctor", {}, signal);
    return typeof result.navEpoch === "number" ? result.navEpoch : -1;
  }

  private async batchTool(input: Record<string, unknown>, sessionId: string, signal?: AbortSignal): Promise<ToolCallResult> {
    const steps = this.batchSteps(input, sessionId);
    for (let index = 0; index < steps.length; index++) {
      const step = steps[index]!;
      const stepErr = validateBrowserToolInput(step.tool, step.input);
      if (stepErr) throw new BrowserError(`Step ${index + 1}: ${stepErr}`, "bad_request", 400);
      const missing = batchStepProblem(step.tool, step.input);
      if (missing) {
        throw new BrowserError(
          `Step ${index + 1} (${step.tool}) ${missing}. Wrap that tool's arguments in step.input, e.g. { "tool": ${JSON.stringify(step.tool)}, "input": { "selector": "#target" } } — putting selector/ref on the step itself is invalid and agent runtimes strip such undeclared step keys before the tool runs.`,
          "bad_batch",
          400,
        );
      }
    }
    const grant = this.resolveTargets(sessionId, input.page)[0]!;
    this.requireActive(grant);
    this.requireExtensionFor(grant, [1, 6], "browser_batch");
    const deadline = Date.now() + 90_000;
    const lines = [`Batch on page ${grant.id}: ${steps.length} authorized step${steps.length === 1 ? "" : "s"}.`];
    for (let index = 0; index < steps.length; index++) {
      if (signal?.aborted) throw new BrowserError("The batch was interrupted; earlier steps may have completed.", "aborted", 499, true);
      if (Date.now() >= deadline) {
        lines.push(`Stopped before step ${index + 1}: the 90-second batch budget was exhausted.`);
        return { output: lines.join("\n"), isError: true };
      }
      const step = steps[index]!;
      const before = await this.navigationEpoch(grant, signal);
      // Authorizations were decided before the batch started; give this step
      // a fresh one-use ticket now so earlier waits and confirmations cannot
      // consume its 30-second window before the action is dispatched.
      if (typeof step.input.__browserApproval === "string") {
        step.input.__browserApproval = await this.issueApproval(grant, step.tool);
      }
      const result = await this.callTool(step.tool, step.input, sessionId, signal);
      const output = result.output.length > 4000 ? `${result.output.slice(0, 4000)}\n… step output truncated` : result.output;
      lines.push(`Step ${index + 1} · ${step.tool}:\n${output}`);
      if (result.isError) {
        lines.push(`Stopped after step ${index + 1}; later steps were not executed.`);
        return { output: lines.join("\n"), isError: true };
      }
      const after = await this.navigationEpoch(grant, signal);
      if (before !== after) {
        lines.push(`Stopped after step ${index + 1}: the page navigated; later steps were not executed.`);
        return { output: lines.join("\n"), isError: true };
      }
    }
    lines.push(`Batch completed: ${steps.length}/${steps.length} steps succeeded.`);
    return { output: lines.join("\n") };
  }

  private async waitTool(input: Record<string, unknown>, sessionId: string, signal?: AbortSignal): Promise<ToolCallResult> {
    const grant = this.resolveTargets(sessionId, input.page)[0]!;
    this.requireActive(grant);
    const frame = this.frameIn(input, grant);
    const params: Record<string, unknown> = {
      ...frame,
      timeout_ms: intIn(input.timeout_ms, 5000, 50, 30_000),
    };
    if (typeof input.text === "string" && input.text.length > 0) params.text = input.text;
    if (typeof input.text_gone === "string" && input.text_gone.length > 0) params.text_gone = input.text_gone;
    if (typeof input.selector === "string" && input.selector.length > 0) params.selector = input.selector;
    if (["attached", "detached", "visible", "hidden"].includes(String(input.state))) params.state = input.state;
    if (typeof input.url_contains === "string" && input.url_contains.length > 0) params.url_contains = input.url_contains;
    if (!("text" in params) && !("text_gone" in params) && !("selector" in params) && !("url_contains" in params)) {
      throw new BrowserError("Give one of text, text_gone, selector or url_contains to wait for.", "bad_wait", 400);
    }
    const result = await this.sendToGrant<{ met?: boolean; waitedMs?: number }>(grant, "page.wait", params, signal);
    this.touch(grant);
    const waited = typeof result?.waitedMs === "number" ? Math.round(result.waitedMs) : params.timeout_ms;
    return {
      output: result?.met ? `Condition met after ${waited} ms.` : `No matching condition within ${waited} ms.`,
    };
  }

  private refIn(value: unknown, grant?: BrowserGrant): string {
    const parsed = parseElementRef(value);
    if (!parsed) {
      throw new BrowserError(
        "ref must be an element reference from browser_snapshot_page, such as e3 or f2:e12.",
        "bad_ref",
        400,
      );
    }
    if (parsed.frameAlias && grant) {
      this.requireExtensionFor(grant, [1, 4], "frame-scoped element refs");
    }
    return parsed.ref;
  }

  /** `{ ref }`, `{ selector }`, or (when allowed) `{ text, exact }` plus the auto-wait budget. */
  private targetIn(
    input: Record<string, unknown>,
    required: boolean,
    grant?: BrowserGrant,
    allowText = false,
  ): { params: Record<string, unknown>; label: string } {
    const params: Record<string, unknown> = {};
    if (input.timeout_ms !== undefined) params.timeout_ms = intIn(input.timeout_ms, 5000, 0, 30_000);
    const hasRef = input.ref !== undefined;
    const hasSelector = typeof input.selector === "string" && input.selector.trim().length > 0;
    const hasText = allowText && typeof input.text === "string" && input.text.trim().length > 0;
    const count = Number(hasRef) + Number(hasSelector) + Number(hasText);
    if (count > 1) {
      throw new BrowserError(
        allowText ? "Give only one of ref, selector, or text." : "Give ref or selector, not both.",
        "bad_target",
        400,
      );
    }
    if (hasRef) {
      params.ref = this.refIn(input.ref, grant);
      return { params, label: String(params.ref) };
    }
    if (hasSelector) {
      const sel = String(input.selector);
      if (sel.length > 1000) throw new BrowserError("selector is too long", "bad_target", 400);
      params.selector = sel;
      return { params, label: sel };
    }
    if (hasText) {
      if (grant) this.requireExtensionFor(grant, [1, 4], "visible-text targeting");
      const text = String(input.text).trim();
      if (text.length > 500) throw new BrowserError("text is too long", "bad_target", 400);
      params.text = text;
      if (input.exact === true) params.exact = true;
      return { params, label: `text=${JSON.stringify(text)}` };
    }
    if (required) {
      throw new BrowserError(
        (allowText
          ? "Give ref (from browser_snapshot_page), a CSS selector, or visible text."
          : "Give ref (from browser_snapshot_page) or a CSS selector.") +
          " If you already passed a target key, check its spelling and nesting — undeclared parameter names are stripped by agent runtimes before reaching the tool.",
        "bad_target",
        400,
      );
    }
    return { params, label: "" };
  }

  private positionIn(raw: unknown): { x: number; y: number } | undefined {
    if (raw === undefined) return undefined;
    if (!isObject(raw) || typeof raw.x !== "number" || typeof raw.y !== "number" || !Number.isFinite(raw.x) || !Number.isFinite(raw.y)) {
      throw new BrowserError("position must be { x: number, y: number }", "bad_position", 400);
    }
    return { x: raw.x, y: raw.y };
  }

  private async clickTool(input: Record<string, unknown>, sessionId: string, signal?: AbortSignal): Promise<ToolCallResult> {
    const grant = this.resolveTargets(sessionId, input.page)[0]!;
    this.requireActive(grant);
    const frame = this.frameIn(input, grant);
    const position = this.positionIn(input.position);
    const force = input.force === true;
    if (force || position) this.requireExtensionFor(grant, [1, 4], "force/position click");
    const target = this.targetIn(input, !position, grant, true);
    if (input.button !== undefined && input.button !== "left" && input.button !== "right" && input.button !== "middle") {
      throw new BrowserError('button must be "left", "right" or "middle"', "bad_button", 400);
    }
    const button = input.button ?? "left";
    if (
      input.click_count !== undefined &&
      (typeof input.click_count !== "number" || !Number.isInteger(input.click_count) || input.click_count < 1 || input.click_count > 3)
    ) {
      throw new BrowserError("click_count must be 1, 2 or 3", "bad_click_count", 400);
    }
    const clickCount = input.click_count ?? 1;
    if (input.button !== undefined || input.click_count !== undefined || input.modifiers !== undefined || input.dialog !== undefined) {
      this.requireExtensionFor(grant, [1, 2], "click options and dialog handling");
    }
    const modifiers = this.modifiersIn(input.modifiers);
    const dialog = this.dialogIn(input);
    const result = await this.sendToGrant<Record<string, unknown>>(
      grant,
      "page.click",
      {
        ...frame,
        ...target.params,
        ...(force ? { force: true } : {}),
        ...(position ? { position } : {}),
        button,
        click_count: clickCount,
        modifiers,
        ...dialog,
      },
      signal,
    );
    this.touch(grant);
    const where = target.label || (position ? `(${Math.round(position.x)}, ${Math.round(position.y)})` : "target");
    const detail = [
      button === "left" ? "" : button,
      clickCount > 1 ? `${clickCount} clicks` : "",
      modifiers.length > 0 ? `with ${modifiers.join("+")}` : "",
      force ? "forced" : "",
    ].filter(Boolean).join(", ");
    return {
      output:
        `Page ${grant.id}: clicked ${where}${detail ? ` (${detail})` : ""}.${this.dialogLine(result)}` +
        this.throttlingNote(result) +
        this.pauseNote(grant),
    };
  }

  private async hoverTool(input: Record<string, unknown>, sessionId: string, signal?: AbortSignal): Promise<ToolCallResult> {
    const grant = this.resolveTargets(sessionId, input.page)[0]!;
    this.requireActive(grant);
    this.requireExtensionFor(grant, [1, 2], "browser_hover_element");
    const frame = this.frameIn(input, grant);
    const force = input.force === true;
    if (force) this.requireExtensionFor(grant, [1, 4], "force hover");
    const target = this.targetIn(input, true, grant, true);
    const dwell = intIn(input.dwell_ms, 100, 0, 5000);
    await this.sendToGrant(grant, "page.hover", { ...frame, ...target.params, ...(force ? { force: true } : {}), dwell_ms: dwell }, signal);
    this.touch(grant);
    return { output: `Page ${grant.id}: hovered over ${target.label}.` + this.pauseNote(grant) };
  }

  private async dragTool(input: Record<string, unknown>, sessionId: string, signal?: AbortSignal): Promise<ToolCallResult> {
    const grant = this.resolveTargets(sessionId, input.page)[0]!;
    this.requireActive(grant);
    this.requireExtensionFor(grant, [1, 2], "browser_drag_element");
    const frame = this.frameIn(input, grant);
    const from = this.targetIn(input, true, grant);
    if (input.to_ref !== undefined && input.to_selector !== undefined) {
      throw new BrowserError("Give to_ref or to_selector, not both.", "bad_target", 400);
    }
    let to: { params: Record<string, unknown>; label: string };
    if (input.to_ref !== undefined) {
      const value = this.refIn(input.to_ref, grant);
      to = { params: { to_ref: value }, label: value };
    } else if (typeof input.to_selector === "string" && input.to_selector.trim()) {
      if (input.to_selector.length > 1000) throw new BrowserError("to_selector is too long", "bad_target", 400);
      to = { params: { to_selector: input.to_selector }, label: input.to_selector };
    } else {
      throw new BrowserError("Give to_ref or to_selector for the drop target.", "bad_target", 400);
    }
    const steps = intIn(input.steps, 12, 2, 60);
    const hold = intIn(input.hold_ms, 100, 0, 1000);
    const result = await this.sendToGrant<{ drops?: unknown }>(
      grant,
      "page.drag",
      { ...frame, ...from.params, ...to.params, steps, hold_ms: hold },
      signal,
    );
    this.touch(grant);
    const dropNote =
      typeof result?.drops !== "number"
        ? ""
        : result.drops > 0
          ? " (drop event fired)"
          : " (mouse released, but no DOM drop event fired — normal for pointer-based drag; for HTML5 drag the target must preventDefault() on dragover. Verify state with expect or browser_assert)";
    return { output: `Page ${grant.id}: dragged ${from.label} to ${to.label}${dropNote}.` + this.pauseNote(grant) };
  }

  private modifiersIn(raw: unknown): string[] {
    if (raw === undefined) return [];
    if (!Array.isArray(raw)) {
      throw new BrowserError("modifiers must be an array of alt, control, meta, shift", "bad_modifiers", 400);
    }
    const allowed = new Set(["alt", "control", "meta", "shift"]);
    const out: string[] = [];
    for (const item of raw) {
      if (typeof item !== "string" || !allowed.has(item)) {
        throw new BrowserError("modifiers must be alt, control, meta or shift", "bad_modifiers", 400);
      }
      if (!out.includes(item)) out.push(item);
    }
    return out;
  }

  private dialogIn(input: Record<string, unknown>): { dialog?: { action: "accept" | "dismiss"; prompt_text?: string } } {
    if (input.dialog === undefined) return {};
    if (!isObject(input.dialog)) throw new BrowserError("dialog must be an object", "bad_dialog", 400);
    const action =
      input.dialog.action === "accept" || input.dialog.action === "dismiss" ? input.dialog.action : undefined;
    if (!action) throw new BrowserError('dialog.action must be "accept" or "dismiss"', "bad_dialog", 400);
    if (input.dialog.prompt_text !== undefined && typeof input.dialog.prompt_text !== "string") {
      throw new BrowserError("dialog.prompt_text must be a string", "bad_dialog", 400);
    }
    if (typeof input.dialog.prompt_text === "string" && input.dialog.prompt_text.length > 10_000) {
      throw new BrowserError("dialog.prompt_text is too long", "bad_dialog", 400);
    }
    const promptText = typeof input.dialog.prompt_text === "string" ? input.dialog.prompt_text : undefined;
    if (promptText !== undefined && action !== "accept") {
      throw new BrowserError("prompt_text needs dialog.action accept", "bad_dialog", 400);
    }
    return { dialog: { action, ...(promptText !== undefined ? { prompt_text: promptText } : {}) } };
  }

  private dialogLine(result: unknown): string {
    if (!isObject(result) || !isObject(result.dialog)) return "";
    const dialog = result.dialog;
    const type = textIn(dialog.type, "dialog", 30);
    const message = textIn(dialog.message, "", 500);
    const accepted = dialog.accepted === true;
    const prompt = typeof dialog.prompt_text === "string" ? ` with ${JSON.stringify(dialog.prompt_text.slice(0, 200))}` : "";
    return `\nJavaScript ${type}${message ? ` ${JSON.stringify(message)}` : ""}: ${accepted ? "accepted" : "dismissed"}${prompt}.`;
  }

  /** New action options need the extension build that understands them; never silently run a plain click instead. */
  private requireExtensionFor(grant: BrowserGrant, minimum: [number, number, number?], what: string): void {
    const conn = this.connFor(grant);
    const match = /^(\d+)\.(\d+)(?:\.(\d+))?/.exec(conn.extensionVersion ?? "");
    const major = match ? Number(match[1]) : -1;
    const minor = match ? Number(match[2]) : -1;
    const patch = match ? Number(match[3] ?? 0) : -1;
    const minPatch = minimum[2] ?? 0;
    const ok =
      major > minimum[0] ||
      (major === minimum[0] &&
        (minor > minimum[1] || (minor === minimum[1] && patch >= minPatch)));
    if (ok) return;
    const need = minPatch > 0 ? `v${minimum[0]}.${minimum[1]}.${minPatch}` : `v${minimum[0]}.${minimum[1]}`;
    throw new BrowserError(
      `${what} needs the current Agent Handoff extension (${need} or newer). Reload it in chrome://extensions (the desktop app writes the current build there on start), then try again.`,
      "extension_outdated",
      409,
    );
  }

  private pauseNote(grant: BrowserGrant): string {
    if (grant.status === "paused" || grant.status === "blocked") {
      return `\n${grant.reason ?? "The page is now paused."}`;
    }
    return "";
  }

  private async fillTool(input: Record<string, unknown>, sessionId: string, signal?: AbortSignal): Promise<ToolCallResult> {
    const grant = this.resolveTargets(sessionId, input.page)[0]!;
    this.requireActive(grant);
    if (input.fields !== undefined) {
      if (input.text !== undefined || input.ref !== undefined || input.selector !== undefined) {
        throw new BrowserError(
          "Give fields for a batch, or ref/selector + text for one field, not both. Batch shape: { fields: [{ ref|selector, value|paths, mode? }] }.",
          "bad_form",
          400,
        );
      }
      if (input.dialog !== undefined) {
        throw new BrowserError("dialog is only supported for a single-field fill_element, not fields batches.", "bad_dialog", 400);
      }
      if (input.html !== undefined) {
        throw new BrowserError("Set html on each field when using fields, not at the top level.", "bad_html", 400);
      }
      return await this.fillFieldsTool(input, sessionId, signal);
    }
    if (input.html !== undefined && typeof input.html !== "boolean") {
      throw new BrowserError(
        'html must be a boolean on browser_fill_element (pass HTML in "text" with html: true, or call browser_insert_html({ ref|selector, html })).',
        "bad_html",
        400,
      );
    }
    if (input.html === true) {
      if (typeof input.text !== "string") {
        throw new BrowserError(
          'text must be a string when html is true (shape: { ref|selector, text: "<p>...</p>", html: true }, or call browser_insert_html({ ref|selector, html })).',
          "bad_text",
          400,
        );
      }
      if (input.dialog !== undefined) {
        throw new BrowserError("dialog is only supported for plain-text fill_element, not html:true.", "bad_dialog", 400);
      }
      return await this.insertHtmlTool(
        { page: input.page, frame: input.frame, ref: input.ref, selector: input.selector, html: input.text, replace: true },
        sessionId,
        signal,
      );
    }
    const frame = this.frameIn(input, grant);
    const target = this.targetIn(input, true, grant);
    if (typeof input.text !== "string") {
      throw new BrowserError(
        "text must be a string (single field: { ref|selector, text, html? }; batch: { fields: [{ ref|selector, value|paths, mode? }] }).",
        "bad_text",
        400,
      );
    }
    if (input.text.length > 100_000) throw new BrowserError("text is too long", "bad_text", 400);
    if (input.dialog !== undefined) this.requireExtensionFor(grant, [1, 2], "dialog handling");
    const dialog = this.dialogIn(input);
    const result = await this.sendToGrant<Record<string, unknown>>(
      grant,
      "page.fill",
      { ...frame, ...target.params, text: input.text, ...dialog },
      signal,
    );
    this.touch(grant);
    const contenteditable = result?.contenteditable === true;
    const paragraphs = typeof result?.paragraphs === "number" ? result.paragraphs : input.text.trim() ? 1 : 0;
    return {
      output:
        `Page ${grant.id}: filled ${target.label} (${input.text.length} characters).${this.dialogLine(result)}` +
        (contenteditable
          ? `\nNote: contenteditable was filled as plain text (${paragraphs} paragraph block${paragraphs === 1 ? "" : "s"}); newlines/lists are flattened. Use browser_insert_html to preserve paragraphs/lists.`
          : "") +
        this.pauseNote(grant),
    };
  }

  private async insertHtmlTool(input: Record<string, unknown>, sessionId: string, signal?: AbortSignal): Promise<ToolCallResult> {
    const grant = this.resolveTargets(sessionId, input.page)[0]!;
    this.requireActive(grant);
    this.requireExtensionFor(grant, [1, 5], "rich HTML insertion");
    const frame = this.frameIn(input, grant);
    const target = this.targetIn(input, true, grant);
    if (typeof input.html !== "string") {
      throw new BrowserError(
        'html must be a string (shape: { ref|selector, html: "<p>...</p>", replace?: boolean, at?: "caret"|"end"|"new-block" }).',
        "bad_html",
        400,
      );
    }
    if (input.html.length > 200_000) throw new BrowserError("html is too long (max 200000 characters).", "bad_html", 400);
    if (input.replace !== undefined && typeof input.replace !== "boolean") {
      throw new BrowserError("replace must be a boolean.", "bad_replace", 400);
    }
    if (input.at !== undefined && input.at !== "caret" && input.at !== "end" && input.at !== "new-block") {
      throw new BrowserError('at must be "caret", "end", or "new-block".', "bad_at", 400);
    }
    if (
      input.wait_ms !== undefined &&
      (typeof input.wait_ms !== "number" || !Number.isInteger(input.wait_ms) || input.wait_ms < 0 || input.wait_ms > 5000)
    ) {
      throw new BrowserError("wait_ms must be an integer from 0 to 5000.", "bad_wait", 400);
    }
    const replace = input.replace !== false;
    const at = input.at === "end" || input.at === "new-block" ? input.at : "caret";
    if (at !== "caret" && replace) {
      throw new BrowserError(`at:"${at}" is only valid with replace:false.`, "bad_at", 400);
    }
    if (at === "new-block") this.requireExtensionFor(grant, [1, 6, 1], 'insert_html at:"new-block"');
    else if (input.at !== undefined) this.requireExtensionFor(grant, [1, 5, 1], "insert_html at placement");
    const waitMs = input.wait_ms === undefined ? 1500 : input.wait_ms;
    const result = await this.sendToGrant<{
      paragraphs?: unknown;
      listItems?: unknown;
      lists?: unknown;
      html?: unknown;
      htmlChars?: unknown;
      handled?: unknown;
      changed?: unknown;
    }>(
      grant,
      "page.insert_html",
      { ...frame, ...target.params, html: input.html, replace, wait_ms: waitMs, ...(at !== "caret" ? { at } : {}) },
      signal,
    );
    this.touch(grant);
    const paragraphs = typeof result?.paragraphs === "number" ? result.paragraphs : 0;
    const listItems = typeof result?.listItems === "number" ? result.listItems : 0;
    const lists = typeof result?.lists === "number" ? result.lists : 0;
    const html = typeof result?.html === "string" ? result.html : "";
    const chars = typeof result?.htmlChars === "number" ? result.htmlChars : html.length;
    const listsNote =
      lists > 0
        ? `, ${lists} list${lists === 1 ? "" : "s"}${listItems > 0 ? ` (${listItems} item${listItems === 1 ? "" : "s"})` : ""}`
        : "";
    const head =
      `Page ${grant.id}: pasted HTML into ${target.label} (${chars} chars, ${paragraphs} paragraph block${paragraphs === 1 ? "" : "s"}${listsNote}).`;
    const max = 4000;
    const clipped = html.length > max;
    const body = html ? `\nHTML${clipped ? ` (first ${max} of ${html.length} chars)` : ""}: ${clipped ? html.slice(0, max) : html}` : "";
    return { output: head + body + this.pauseNote(grant) };
  }

  private async pressTool(input: Record<string, unknown>, sessionId: string, signal?: AbortSignal): Promise<ToolCallResult> {
    const grant = this.resolveTargets(sessionId, input.page)[0]!;
    this.requireActive(grant);
    if (input.text !== undefined) {
      if (typeof input.text !== "string" || input.text.length === 0) {
        throw new BrowserError("text must be a non-empty string.", "bad_text", 400);
      }
      if (input.key !== undefined) throw new BrowserError("Give key or text, not both.", "bad_key", 400);
      if (input.text.length > 1000) throw new BrowserError("text is too long (max 1000 characters).", "bad_text", 400);
      if (
        input.delay_ms !== undefined &&
        (typeof input.delay_ms !== "number" || !Number.isInteger(input.delay_ms) || input.delay_ms < 0 || input.delay_ms > 500)
      ) {
        throw new BrowserError("delay_ms must be an integer from 0 to 500.", "bad_delay", 400);
      }
      const chars = Array.from(input.text).length;
      const delayMs = input.delay_ms === undefined ? 0 : input.delay_ms;
      if (chars * delayMs > 20_000) {
        throw new BrowserError("text and delay_ms would take too long (max 20000 ms of waits); shorten the text or delay.", "too_long", 400);
      }
      if (input.dialog !== undefined) this.requireExtensionFor(grant, [1, 2], "dialog handling");
      this.requireExtensionFor(grant, [1, 5], "text typing");
      const frame = this.frameIn(input, grant);
      const dialog = this.dialogIn(input);
      const params: Record<string, unknown> = {
        ...frame,
        text: input.text,
        delay_ms: delayMs,
        ...this.targetIn(input, false, grant).params,
        ...dialog,
      };
      const result = await this.sendToGrant<Record<string, unknown>>(grant, "page.press", params, signal);
      this.touch(grant);
      const typed = typeof result?.typed === "number" ? result.typed : chars;
      const preview = input.text.length > 40 ? `${input.text.slice(0, 40)}…` : input.text;
      return {
        output:
          `Page ${grant.id}: typed ${typed} character${typed === 1 ? "" : "s"} ${JSON.stringify(preview)}` +
          (delayMs > 0 ? ` (${delayMs} ms between keys)` : "") +
          `.${this.dialogLine(result)}` +
          this.pauseNote(grant),
      };
    }
    if (typeof input.key !== "string" || input.key.length === 0 || input.key.length > 40) {
      throw new BrowserError("key is required (for example Enter, Tab, or ctrl+a)", "bad_key", 400);
    }
    if (input.delay_ms !== undefined) throw new BrowserError("delay_ms is only valid with text.", "bad_delay", 400);
    if (input.dialog !== undefined) this.requireExtensionFor(grant, [1, 2], "dialog handling");
    const command = editingCommandForChord(input.key);
    if (command) this.requireExtensionFor(grant, [1, 6, 2], "editing key commands");
    const frame = this.frameIn(input, grant);
    const dialog = this.dialogIn(input);
    const params: Record<string, unknown> = {
      ...frame,
      key: input.key,
      ...(command ? { command } : {}),
      ...this.targetIn(input, false, grant).params,
      ...dialog,
    };
    const result = await this.sendToGrant<Record<string, unknown>>(grant, "page.press", params, signal);
    this.touch(grant);
    return { output: `Page ${grant.id}: pressed ${input.key}.${this.dialogLine(result)}` + this.pauseNote(grant) };
  }

  private async scrollTool(input: Record<string, unknown>, sessionId: string, signal?: AbortSignal): Promise<ToolCallResult> {
    const grant = this.resolveTargets(sessionId, input.page)[0]!;
    this.requireActive(grant);
    const frame = this.frameIn(input, grant);
    const target = this.targetIn(input, false, grant);
    const dir = ["up", "down", "left", "right"].includes(String(input.direction)) ? String(input.direction) : "down";
    if (target.label || dir === "left" || dir === "right") {
      this.requireExtensionFor(grant, [1, 4], "container/horizontal scrolling");
    }
    const amount = intIn(input.amount, 600, 1, 3000);
    const result = await this.sendToGrant<{ scrollY?: number; scrollX?: number; scrollTop?: number; scrollLeft?: number }>(
      grant,
      "page.scroll",
      { ...frame, ...target.params, direction: dir, amount },
      signal,
    );
    this.touch(grant);
    const pos =
      typeof result?.scrollTop === "number"
        ? ` (scrollTop ${Math.round(result.scrollTop)}, scrollLeft ${Math.round(result.scrollLeft ?? 0)})`
        : typeof result?.scrollY === "number"
          ? ` (scrollY ${Math.round(result.scrollY)}${dir === "left" || dir === "right" ? `, scrollX ${Math.round(result.scrollX ?? 0)}` : ""})`
          : "";
    const scope = target.label ? ` inside ${target.label}` : "";
    return { output: `Page ${grant.id}: scrolled ${dir} ${amount}px${scope}${pos}.` + this.pauseNote(grant) };
  }

  private pickConnection(): Connection {
    const conns = [...this.byClient.values()].filter((conn) => conn.welcomed);
    if (conns.length === 0) {
      throw new BrowserError(
        "Chrome is not connected. Open Chrome with the Agent Handoff extension, or check Settings → Plugins → Browser.",
        "not_connected",
        503,
      );
    }
    return conns[0]!;
  }

  private async openTool(input: Record<string, unknown>, sessionId: string, signal?: AbortSignal): Promise<ToolCallResult> {
    if (input.tab !== undefined) {
      if (input.url !== undefined) throw new BrowserError("Give url to open a page, or tab to take over a new tab, not both.", "bad_url", 400);
      return await this.adoptTool(input.tab, sessionId, signal);
    }
    if (!isHttpUrl(input.url)) throw new BrowserError("url must be an http(s) URL without embedded credentials", "bad_url", 400);
    const conn = this.pickConnection();
    // No Chrome tab group: its label took a chip's worth of the tab strip.
    // The extension shows a small badge dot for a controlled tab instead.
    const result = await this.ask<OpenedPage>(
      conn,
      "page.open",
      { url: input.url },
      { signal },
    );
    const tabId = typeof result?.tabId === "number" ? result.tabId : undefined;
    if (tabId === undefined) throw new BrowserError("Chrome did not return the new tab", "bad_open", 502);
    const grant = this.grantOpenedPage(conn.clientId!, tabId, result, input.url, sessionId);
    const errorPage = grant.errorPage === true;
    const status = typeof result?.status === "number" ? ` · HTTP ${result.status}` : "";
    const lines = [`Opened ${grant.url} as page ${grant.id} (${grant.title || "untitled"})${status}.`];
    if (result?.errorText || errorPage) {
      const http = typeof result?.status === "number";
      const cause = result?.errorText ? ` (${result.errorText})` : "";
      lines.push(
        http
          ? `Chrome shows its own error page${cause}: the server answered ${result.status} with no body. Page ${grant.id} is still usable — read it, reload, or navigate elsewhere.`
          : `Chrome could not load it${cause} and shows its error page. Page ${grant.id} is still usable — reload, navigate elsewhere, or close it.`,
      );
    } else {
      lines.push(
        `It is shared with every allowed session; its requests and console were recorded from the first byte. Use browser_snapshot_page or browser_read_text with page ${grant.id} (or no page from this session) to read it.`,
      );
    }
    return { output: lines.join("\n") };
  }

  /** Make a tab this session opened, or took over, its current page. */
  private grantOpenedPage(clientId: string, tabId: number, result: OpenedPage | undefined, fallbackUrl: string, sessionId: string): BrowserGrant {
    const finalUrl = typeof result?.url === "string" && isHttpUrl(result.url) ? result.url : fallbackUrl;
    const origin = originOf(finalUrl);
    if (!origin) throw new BrowserError("the new tab did not end up on an http(s) page", "bad_open", 502);
    const now = this.now();
    // In shared mode a tabs event can already have auto-granted this new tab
    // while page.open was loading it. Reuse that grant instead of leaving two
    // records for one tab id; making it "agent" is what lets browser_close
    // close a tab this session opened.
    const existing = this.grantForTab(clientId, tabId);
    const title = typeof result?.title === "string" ? result.title : (existing?.title ?? "");
    const errorPage = result?.errorPage === true;
    let grant: BrowserGrant;
    if (existing) {
      Object.assign(existing, { origin, url: finalUrl, title, createdBy: "agent", lastUsedAt: now, status: "active" });
      existing.reason = undefined;
      existing.detachCode = undefined;
      existing.errorPage = errorPage;
      this.excludedTabs.get(clientId)?.delete(tabId);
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
      this.grants.set(grant.id, grant);
    }
    this.activePage.set(sessionId, grant.id);
    const tabs = this.tabsByClient.get(clientId);
    tabs?.set(tabId, { tabId, url: finalUrl, title: grant.title });
    this.pushState(clientId);
    return grant;
  }

  private async navigateTool(input: Record<string, unknown>, sessionId: string, signal?: AbortSignal): Promise<ToolCallResult> {
    const grant = this.resolveTargets(sessionId, input.page)[0]!;
    // A paused page — or one whose debugger Chrome dropped on an error page —
    // can recover by navigating away. Still refuse when the reader canceled
    // Chrome's debugging prompt or DevTools holds the tab.
    if (
      grant.status === "blocked" &&
      (grant.detachCode === "canceled_by_user" || grant.detachCode === "replaced_with_devtools")
    ) {
      this.requireActive(grant);
    }
    const action = ["back", "forward", "reload"].includes(String(input.action)) ? String(input.action) : "goto";
    const params: Record<string, unknown> = { action };
    if (action === "goto") {
      if (!isHttpUrl(input.url)) throw new BrowserError("url must be an http(s) URL without embedded credentials (or pass action back, forward or reload)", "bad_url", 400);
      params.url = input.url;
    }
    if (action === "reload" && input.ignore_cache === true) params.ignore_cache = true;
    if (input.discard_unsaved !== undefined && typeof input.discard_unsaved !== "boolean") {
      throw new BrowserError("discard_unsaved must be a boolean.", "bad_discard", 400);
    }
    if (input.discard_unsaved === true) {
      this.requireExtensionFor(grant, [1, 5], "discard_unsaved");
      params.discard_unsaved = true;
    }
    const result = await this.sendToGrant<{
      url?: string;
      arrived?: boolean;
      status?: number;
      errorText?: string;
      errorPage?: boolean;
      reattached?: boolean;
      unloadBlocked?: boolean;
    }>(
      grant,
      "page.navigate",
      params,
      signal,
    );
    this.touch(grant);
    const where = (typeof result?.url === "string" && result.url) || grant.url || String(input.url ?? "");
    const nextOrigin = isHttpUrl(where) ? originOf(where) : undefined;
    if (grant.status === "blocked" && result?.reattached === true && nextOrigin) {
      grant.status = "active";
      grant.reason = undefined;
      grant.detachCode = undefined;
      grant.url = where;
      grant.origin = nextOrigin;
      grant.errorPage = result?.errorPage === true;
      this.pushState(grant.clientId);
    } else if (result?.errorPage !== undefined) {
      grant.errorPage = result.errorPage === true;
    }
    if (result?.unloadBlocked === true) {
      return {
        output:
          `Page ${grant.id}: stayed on ${where}. The page has unsaved changes and asked before leaving; nothing was discarded. Save them first, or repeat the call with discard_unsaved: true to leave and lose them.` +
          this.pauseNote(grant),
        isError: true,
      };
    }
    if (result?.errorText === "net::ERR_ABORTED" && result.arrived === false) {
      return {
        output:
          `Page ${grant.id}: still on ${where}. Chrome aborted the load of ${String(input.url ?? where)} (net::ERR_ABORTED) and the page did not change: the URL is a download, the server answered without a document (such as 204), or the load was cancelled.` +
          this.pauseNote(grant),
        isError: true,
      };
    }
    const verb = action === "goto" ? "navigated to" : action === "reload" ? "reloaded" : `went ${action} to`;
    const status = typeof result?.status === "number" ? ` (HTTP ${result.status})` : "";
    const lines = [`Page ${grant.id}: ${verb} ${where}${status}.`];
    if (result?.errorText) {
      const http = typeof result.status === "number";
      lines.push(
        http
          ? `Chrome shows its own error page (${result.errorText}): the server answered ${result.status} with no body. The page is still usable — read it, go back, or navigate elsewhere.`
          : `Chrome could not load it (${result.errorText}) and shows its error page. The page is still usable — go back, reload, or navigate elsewhere.`,
      );
      if (!http) return { output: lines.join("\n") + this.pauseNote(grant), isError: true };
    } else if (typeof result?.status === "number" && result.status >= 400) {
      lines.push(`The server answered ${result.status}; the page shows the server's error document.`);
    }
    if (action !== "goto" && result?.arrived === false) lines.push("No new document committed within 10 s (a same-document history entry, or still loading).");
    return { output: lines.join("\n") + this.pauseNote(grant) };
  }

  private async readTextTool(input: Record<string, unknown>, sessionId: string, signal?: AbortSignal): Promise<ToolCallResult> {
    const grant = this.resolveTargets(sessionId, input.page)[0]!;
    this.requireActive(grant);
    const frame = this.frameIn(input, grant);
    const target = this.targetIn(input, false, grant);
    const format = input.format === "html" ? "html" : "text";
    const offset = intIn(input.offset, 0, 0, Number.MAX_SAFE_INTEGER);
    const maxChars = intIn(input.max_chars, 20_000, 100, 100_000);
    const result = await this.sendToGrant<{
      frame?: string;
      url?: string;
      title?: string;
      contentType?: string;
      total?: number;
      offset?: number;
      text?: string;
    }>(
      grant,
      "page.text",
      { ...frame, ...target.params, format, offset, max_chars: maxChars },
      signal,
    );
    this.touch(grant);
    const text = typeof result?.text === "string" ? result.text : "";
    const total = typeof result?.total === "number" ? result.total : text.length;
    const end = offset + text.length;
    const frameTag = typeof result?.frame === "string" && result.frame !== "f0" ? ` [frame ${result.frame}]` : "";
    const head = [
      `Page ${grant.id}${frameTag}: ${textIn(result?.title, grant.title, 300) || "(untitled)"}`,
      `URL: ${textIn(result?.url, grant.url, 2000)}`,
      `Content-Type: ${textIn(result?.contentType, "unknown", 100)}${target.label ? ` · scope: ${target.label}` : ""} · ${format}`,
      total === 0
        ? "The page has no text here."
        : `Characters ${offset}–${end} of ${total}${end < total ? ` (more: call again with offset ${end})` : ""}:`,
    ];
    if (grant.errorPage) head.push("This is Chrome's own error page for the URL above.");
    return { output: `${head.join("\n")}\n\n${text}` };
  }

  private async evaluateTool(input: Record<string, unknown>, sessionId: string, signal?: AbortSignal): Promise<ToolCallResult> {
    const grant = this.resolveTargets(sessionId, input.page)[0]!;
    this.requireActive(grant);
    if (typeof input.expression !== "string" || !input.expression.trim()) {
      throw new BrowserError("expression is required", "bad_expression", 400);
    }
    if (input.expression.length > 100_000) throw new BrowserError("expression is too long", "bad_expression", 400);
    const frame = this.frameIn(input, grant);
    const target = this.targetIn(input, false, grant);
    const params: Record<string, unknown> = {
      ...frame,
      ...target.params,
      expression: input.expression,
      eval_timeout_ms: intIn(input.eval_timeout_ms, 10_000, 100, 60_000),
    };
    const result = await this.sendToGrant<{ type?: string; value?: unknown; text?: string; frame?: string }>(
      grant,
      "page.evaluate",
      params,
      signal,
    );
    this.touch(grant);
    let rendered: string;
    if (result?.type === "undefined") rendered = "undefined";
    else if (typeof result?.text === "string") rendered = result.text;
    else {
      try {
        rendered = typeof result?.value === "string" ? result.value : JSON.stringify(result?.value, null, 2) ?? String(result?.value);
      } catch {
        rendered = String(result?.value);
      }
    }
    const cut = rendered.length > MAX_EVAL_OUTPUT;
    const frameTag = typeof result?.frame === "string" && result.frame !== "f0" ? ` [frame ${result.frame}]` : "";
    return {
      output:
        `Page ${grant.id}${frameTag} → ${result?.type ?? "value"}${cut ? ` (first ${MAX_EVAL_OUTPUT} of ${rendered.length} characters)` : ""}:\n` +
        (cut ? rendered.slice(0, MAX_EVAL_OUTPUT) : rendered),
    };
  }

  private async resizeTool(input: Record<string, unknown>, sessionId: string, signal?: AbortSignal): Promise<ToolCallResult> {
    const grant = this.resolveTargets(sessionId, input.page)[0]!;
    this.requireActive(grant);
    const reset = input.reset === true;
    if (!reset && (typeof input.width !== "number" || typeof input.height !== "number")) {
      throw new BrowserError("Give width and height (CSS pixels), or reset: true.", "bad_size", 400);
    }
    const params: Record<string, unknown> = reset
      ? { reset: true }
      : {
          width: intIn(input.width, 1280, 200, 4000),
          height: intIn(input.height, 800, 200, 4000),
          mobile: input.mobile === true,
          ...(typeof input.device_scale_factor === "number" ? { device_scale_factor: input.device_scale_factor } : {}),
        };
    const result = await this.sendToGrant<{ viewport?: { width?: number; height?: number; dpr?: number } | null }>(
      grant,
      "page.resize",
      params,
      signal,
    );
    this.touch(grant);
    const vp = result?.viewport;
    const seen = vp ? ` The page now reports ${vp.width}×${vp.height} at devicePixelRatio ${vp.dpr}.` : "";
    return {
      output: reset
        ? `Page ${grant.id}: viewport emulation cleared.${seen}`
        : `Page ${grant.id}: emulating ${params.width}×${params.height}${params.mobile ? " (mobile, touch)" : ""}.${seen} It stays until resize reset, release, or the reader stops the page.`,
    };
  }

  private async emulateTool(input: Record<string, unknown>, sessionId: string, signal?: AbortSignal): Promise<ToolCallResult> {
    const grant = this.resolveTargets(sessionId, input.page)[0]!;
    this.requireActive(grant);
    this.requireExtensionFor(grant, [1, 6], "browser_emulate");
    const reset = input.reset === true;
    const params: Record<string, unknown> = reset ? { reset: true } : {};
    if (!reset) {
      if (input.color_scheme !== undefined) {
        if (!["light", "dark", "no-preference"].includes(String(input.color_scheme))) throw new BrowserError("invalid color_scheme", "bad_emulation", 400);
        params.color_scheme = input.color_scheme;
      }
      if (input.reduced_motion !== undefined) {
        if (!["reduce", "no-preference"].includes(String(input.reduced_motion))) throw new BrowserError("invalid reduced_motion", "bad_emulation", 400);
        params.reduced_motion = input.reduced_motion;
      }
      if (input.forced_colors !== undefined) {
        if (typeof input.forced_colors !== "boolean") throw new BrowserError("forced_colors must be boolean", "bad_emulation", 400);
        params.forced_colors = input.forced_colors;
      }
      if (input.network !== undefined) {
        if (!["online", "offline", "slow-3g", "fast-3g"].includes(String(input.network))) throw new BrowserError("invalid network preset", "bad_emulation", 400);
        params.network = input.network;
      }
      if (input.cpu_rate !== undefined) {
        if (typeof input.cpu_rate !== "number" || input.cpu_rate < 1 || input.cpu_rate > 20) {
          throw new BrowserError("cpu_rate must be from 1 to 20.", "bad_emulation", 400);
        }
        params.cpu_rate = input.cpu_rate;
      }
      if (Object.keys(params).length === 0) throw new BrowserError("Give at least one emulation field or reset:true.", "bad_emulation", 400);
    }
    const result = await this.sendToGrant<{ active?: Record<string, unknown> }>(grant, "page.emulate", params, signal);
    this.touch(grant);
    return {
      output: `Page ${grant.id}: ${reset ? "media, network and CPU emulation cleared" : "emulation updated"}. Active: ${JSON.stringify(result?.active ?? {})}. Overrides clear on release, stop or detach; viewport is managed separately by browser_resize.`,
    };
  }

  private async routeTool(input: Record<string, unknown>, sessionId: string, signal?: AbortSignal): Promise<ToolCallResult> {
    const grant = this.resolveTargets(sessionId, input.page)[0]!;
    this.requireActive(grant);
    if (typeof input.url !== "string" || !input.url.trim() || input.url.length > 2000) {
      throw new BrowserError("url is a URL pattern, for example *://*/api/users* (* matches anything, ? one character)", "bad_route", 400);
    }
    const action = input.action === "abort" || input.action === "continue" ? input.action : "fulfill";
    const params: Record<string, unknown> = { url: input.url, action };
    if (input.method !== undefined) {
      if (typeof input.method !== "string" || !/^[A-Za-z][A-Za-z0-9-]{0,31}$/.test(input.method.trim())) {
        throw new BrowserError("method must be an HTTP method token such as GET or POST", "bad_route", 400);
      }
      this.requireExtensionFor(grant, [1, 6, 2], "route method filter");
      params.method = input.method.trim().toUpperCase();
    }
    if (action === "fulfill") {
      params.status = intIn(input.status, 200, 100, 599);
      if (input.json !== undefined && input.body !== undefined) {
        throw new BrowserError("Give json or body for a fulfilled route, not both.", "bad_route", 400);
      }
      let body: string | undefined;
      if (input.json !== undefined) {
        if (typeof input.json === "string") {
          const trimmed = input.json.trim();
          try {
            JSON.parse(trimmed);
            body = trimmed;
          } catch {
            body = JSON.stringify(input.json);
          }
        } else {
          try {
            body = JSON.stringify(input.json);
          } catch {
            throw new BrowserError("json must be JSON-serializable", "bad_route", 400);
          }
        }
        params.content_type = "application/json";
      } else if (typeof input.body === "string") {
        body = input.body;
        params.content_type = "text/plain";
      }
      if (body !== undefined) {
        if (body.length > 2_000_000) throw new BrowserError("the mocked body is limited to 2 MB", "bad_route", 400);
        params.body = body;
      }
      if (typeof input.content_type === "string") params.content_type = input.content_type;
      if (isObject(input.headers)) params.headers = this.stringRecord(input.headers);
    } else if (action === "abort") {
      const reasons = ["Failed", "Aborted", "TimedOut", "AccessDenied", "ConnectionClosed", "ConnectionReset", "ConnectionRefused", "ConnectionAborted", "ConnectionFailed", "NameNotResolved", "InternetDisconnected", "AddressUnreachable", "BlockedByClient", "BlockedByResponse"];
      if (input.error !== undefined && !reasons.includes(String(input.error))) {
        throw new BrowserError(`error must be one of ${reasons.join(", ")}`, "bad_route", 400);
      }
      if (input.error !== undefined) params.error = input.error;
    } else {
      const reqHeaders = isObject(input.request_headers)
        ? input.request_headers
        : isObject(input.headers)
          ? input.headers
          : undefined;
      if (reqHeaders) params.request_headers = this.stringRecord(reqHeaders);
    }
    if (typeof input.times === "number") params.times = intIn(input.times, 1, 1, 10_000);
    const result = await this.sendToGrant<{ id?: string; routes?: unknown }>(grant, "page.route", params, signal);
    this.touch(grant);
    return { output: `Page ${grant.id}: route ${result?.id ?? "?"} added.\n${this.routeLines(result?.routes)}` };
  }

  private async unrouteTool(input: Record<string, unknown>, sessionId: string, signal?: AbortSignal): Promise<ToolCallResult> {
    const grant = this.resolveTargets(sessionId, input.page)[0]!;
    this.requireActive(grant);
    if (input.id === undefined) {
      const listed = await this.sendToGrant<{ routes?: unknown }>(grant, "page.routes", {}, signal);
      return { output: `Page ${grant.id}:\n${this.routeLines(listed?.routes)}\nPass id (or "all") to remove.` };
    }
    const id = String(input.id);
    if (id !== "all" && !/^r\d{1,6}$/.test(id)) throw new BrowserError('id is a route id such as r1, or "all"', "bad_route", 400);
    const result = await this.sendToGrant<{ removed?: number; routes?: unknown }>(grant, "page.unroute", { id }, signal);
    this.touch(grant);
    return { output: `Page ${grant.id}: removed ${result?.removed ?? 0} route(s).\n${this.routeLines(result?.routes)}` };
  }

  private stringRecord(value: Record<string, unknown>): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [name, raw] of Object.entries(value).slice(0, 50)) {
      if (!/^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,100}$/.test(name)) throw new BrowserError(`bad header name ${name}`, "bad_route", 400);
      if (typeof raw !== "string" || raw.length > 8000 || /[\r\n]/.test(raw)) throw new BrowserError(`bad value for header ${name}`, "bad_route", 400);
      out[name] = raw;
    }
    return out;
  }

  private routeLines(raw: unknown): string {
    const routes = Array.isArray(raw) ? raw.filter(isObject) : [];
    if (routes.length === 0) return "No routes are active on this page.";
    const lines = routes.map((route) => {
      const status = typeof route.status === "number" ? ` ${route.status}` : "";
      const times = typeof route.times === "number" ? `, ${route.times} time(s)` : "";
      const method = typeof route.method === "string" && route.method ? `${textIn(route.method, "", 32)} ` : "";
      return `- ${textIn(route.id, "?", 10)}: ${method}${textIn(route.url, "", 300)} → ${textIn(route.action, "?", 10)}${status} (hits ${Number(route.hits) || 0}${times})`;
    });
    return `Active routes (newest wins):\n${lines.join("\n")}`;
  }

  // -----------------------------------------------------------------------
  // Artifacts: traces and PDFs are files for the reader, not model context
  // -----------------------------------------------------------------------

  private artifactsDir(): string {
    const dir = join(this.options.dataDir, "artifacts");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  }

  private artifactPath(kind: string, grant: BrowserGrant, ext: string): string {
    const stamp = new Date(this.now()).toISOString().replace(/[:.]/g, "-").replace(/Z$/, "");
    return join(this.artifactsDir(), `${kind}-${grant.id}-${stamp}.${ext}`);
  }

  /** Read a Chrome IO stream into a file, chunk by chunk over the bridge. */
  private async saveStream(grant: BrowserGrant, handle: string, path: string, signal?: AbortSignal): Promise<{ bytes: number; cut: boolean }> {
    writeFileSync(path, "", { mode: 0o600 });
    let bytes = 0;
    let cut = false;
    try {
      for (;;) {
        const chunk = await this.sendToGrant<{ data?: string; base64?: boolean; eof?: boolean }>(
          grant,
          "page.stream.read",
          { handle, size: 1024 * 1024 },
          signal,
        );
        const data = typeof chunk?.data === "string" ? chunk.data : "";
        const buffer = chunk?.base64 ? Buffer.from(data, "base64") : Buffer.from(data, "utf8");
        if (bytes + buffer.length > MAX_ARTIFACT_BYTES) {
          cut = true;
          break;
        }
        appendFileSync(path, buffer);
        bytes += buffer.length;
        if (chunk?.eof || data.length === 0) break;
      }
    } finally {
      await this.sendToGrant(grant, "page.stream.close", { handle }).catch(() => {});
      this.pruneArtifacts();
    }
    return { bytes, cut };
  }

  private pruneArtifacts(): void {
    try {
      const dir = this.artifactsDir();
      const files = readdirSync(dir)
        .map((name) => ({ path: join(dir, name), at: statSync(join(dir, name)).mtimeMs }))
        .sort((a, b) => b.at - a.at);
      for (const file of files.slice(KEEP_ARTIFACTS)) rmSync(file.path, { force: true });
    } catch (error) {
      this.options.logger?.warn("could not prune browser artifacts", errorMessage(error));
    }
  }

  private async traceTool(input: Record<string, unknown>, sessionId: string, signal?: AbortSignal): Promise<ToolCallResult> {
    const grant = this.resolveTargets(sessionId, input.page)[0]!;
    this.requireActive(grant);
    if (input.action === "start") {
      await this.sendToGrant(grant, "page.trace.start", { screenshots: input.screenshots !== false }, signal);
      this.touch(grant);
      return {
        output: `Page ${grant.id}: performance trace recording${input.screenshots === false ? "" : " (with screenshots)"}. Reproduce the problem, then call browser_record_trace with action stop.`,
      };
    }
    if (input.action !== "stop") throw new BrowserError('action is "start" or "stop"', "bad_trace", 400);
    const stopped = await this.sendToGrant<{ handle?: string; durationMs?: number }>(grant, "page.trace.stop", {}, signal);
    if (typeof stopped?.handle !== "string") throw new BrowserError("Chrome returned no trace", "bad_trace", 502);
    const path = this.artifactPath("trace", grant, "json");
    const saved = await this.saveStream(grant, stopped.handle, path, signal);
    this.touch(grant);
    const seconds = typeof stopped.durationMs === "number" ? `${Math.round(stopped.durationMs / 100) / 10} s, ` : "";
    return {
      output: [
        `Page ${grant.id}: trace saved to ${path} (${seconds}${Math.round(saved.bytes / 1024)} KB${saved.cut ? ", cut off at the size limit" : ""}).`,
        "Open it in Chrome DevTools → Performance → Load profile, or at https://ui.perfetto.dev. It is a file for the reader; its contents are not in this reply.",
      ].join("\n"),
    };
  }

  private async pdfTool(input: Record<string, unknown>, sessionId: string, signal?: AbortSignal): Promise<ToolCallResult> {
    const grant = this.resolveTargets(sessionId, input.page)[0]!;
    this.requireActive(grant);
    const includeBg = input.background !== undefined ? input.background !== false : input.print_background !== false;
    const result = await this.sendToGrant<{ handle?: string }>(
      grant,
      "page.pdf",
      { landscape: input.landscape === true, background: includeBg },
      signal,
    );
    if (typeof result?.handle !== "string") throw new BrowserError("Chrome returned no PDF", "bad_pdf", 502);
    const path = this.artifactPath("page", grant, "pdf");
    const saved = await this.saveStream(grant, result.handle, path, signal);
    this.touch(grant);
    return {
      output: `Page ${grant.id}: PDF saved to ${path} (${Math.round(saved.bytes / 1024)} KB${saved.cut ? ", cut off at the size limit" : ""}). It is printed with print CSS, as Chrome's Save as PDF would.`,
    };
  }

  private async screenshotTool(input: Record<string, unknown>, sessionId: string, signal?: AbortSignal): Promise<ToolCallResult> {
    const grant = this.resolveTargets(sessionId, input.page)[0]!;
    this.requireActive(grant);
    const frame = this.frameIn(input, grant);
    const target = this.targetIn(input, false, grant);
    const fullPage = input.full_page === true;
    const format = input.format === "jpeg" || input.format === "webp" ? input.format : "png";
    const quality = input.quality !== undefined ? intIn(input.quality, 80, 1, 100) : undefined;
    if (target.label || format !== "png" || quality !== undefined) {
      this.requireExtensionFor(grant, [1, 4], "element screenshots and image format options");
    }
    const result = await this.sendToGrant<{ data?: unknown; mime?: unknown; frame?: string; throttled?: boolean; visibilityState?: string }>(
      grant,
      "page.screenshot",
      {
        ...frame,
        ...target.params,
        full_page: fullPage,
        ...(format !== "png" ? { format } : {}),
        ...(quality !== undefined ? { quality } : {}),
      },
      signal,
    );
    this.touch(grant);
    const data = typeof result?.data === "string" ? result.data : "";
    const mime =
      result?.mime === "image/jpeg" || result?.mime === "image/webp" ? result.mime : "image/png";
    if (!data || !/^[A-Za-z0-9+/]+={0,2}$/.test(data.slice(0, 2000)) || data.length > MAX_SCREENSHOT_BASE64) {
      throw new BrowserError("Chrome returned no usable screenshot (it may be too large)", "bad_screenshot", 502);
    }
    const kb = Math.round((data.length * 3) / 4 / 1024);
    const scope = target.label ? `element ${target.label}` : fullPage ? "full page" : "viewport";
    const frameTag = typeof result?.frame === "string" && result.frame !== "f0" ? `, frame ${result.frame}` : "";
    return {
      output: `Screenshot of page ${grant.id} (${scope}${frameTag}, ${mime}, about ${kb} KB).` + this.throttlingNote(result),
      attachments: [{ type: "image", mime, data }],
    };
  }

  private async consoleTool(input: Record<string, unknown>, sessionId: string, signal?: AbortSignal): Promise<ToolCallResult> {
    const grant = this.resolveTargets(sessionId, input.page)[0]!;
    this.requireActive(grant);
    const params: Record<string, unknown> = { limit: intIn(input.limit, 50, 1, 200) };
    if (typeof input.after === "number" && Number.isFinite(input.after)) params.after = Math.max(0, Math.floor(input.after));
    let levels: string[] = [];
    let allLevels = false;
    if (input.level !== undefined) {
      const rawLevels = Array.isArray(input.level) ? input.level : [input.level];
      if (rawLevels.length === 0) {
        throw new BrowserError('level must be "all" or one of "error", "warning", "info", "log", "debug" (or an array of them).', "bad_level", 400);
      }
      for (const raw of rawLevels) {
        if (typeof raw !== "string") {
          throw new BrowserError('level must be "all" or one of "error", "warning", "info", "log", "debug" (or an array of them).', "bad_level", 400);
        }
        let level = raw.toLowerCase();
        if (level === "warn") level = "warning";
        else if (level === "verbose") level = "debug";
        if (level === "all") {
          allLevels = true;
          continue;
        }
        if (!["error", "warning", "info", "log", "debug"].includes(level)) {
          throw new BrowserError(`unknown console level "${raw}"; use all, error, warning, info, log, or debug.`, "bad_level", 400);
        }
        if (!levels.includes(level)) levels.push(level);
      }
      if (allLevels) levels = [];
    }
    if (levels.length > 0) {
      this.requireExtensionFor(grant, [1, 5], "console level filtering");
      params.level = levels;
    }
    const result = await this.sendToGrant<{ entries?: unknown }>(grant, "page.console", params, signal);
    this.touch(grant);
    const entries = Array.isArray(result?.entries) ? result.entries : [];
    if (entries.length === 0) {
      const levelNote = levels.length > 0 ? ` at level ${levels.join("/")}` : "";
      return { output: `Page ${grant.id}: no console messages${levelNote} since it was granted.` };
    }
    const lines = entries.map((raw) => {
      const entry = isObject(raw) ? raw : {};
      const seq = typeof entry.seq === "number" ? entry.seq : 0;
      const level = textIn(entry.level, "log", 20);
      const frameTag = typeof entry.frame === "string" && entry.frame && entry.frame !== "f0" ? ` ${entry.frame}` : "";
      const text = textIn(entry.text, "", 1200).replace(/\s+/g, " ");
      return `#${seq} [${level}${frameTag}] ${text}`;
    });
    return { output: `Console for page ${grant.id} (${entries.length}):\n${lines.join("\n")}` };
  }

  private async networkTool(input: Record<string, unknown>, sessionId: string, signal?: AbortSignal): Promise<ToolCallResult> {
    const grant = this.resolveTargets(sessionId, input.page)[0]!;
    this.requireActive(grant);
    if (input.seq !== undefined) {
      if (typeof input.seq !== "number" || !Number.isInteger(input.seq) || input.seq < 1) {
        throw new BrowserError("seq must be the positive #number of a request from browser_network", "bad_seq", 400);
      }
      this.requireExtensionFor(grant, [1, 3], "network request detail");
      const maxChars = intIn(input.max_chars, 20_000, 100, 100_000);
      const detail = await this.sendToGrant<Record<string, unknown>>(
        grant,
        "page.network.request",
        { seq: input.seq, max_chars: maxChars },
        signal,
      );
      this.touch(grant);
      return { output: this.formatNetworkRequest(grant, detail, maxChars) };
    }
    const params = {
      limit: intIn(input.limit, 30, 1, 100),
      failed_only: input.failed_only === true,
    };
    const result = await this.sendToGrant<{ entries?: unknown; preAttach?: unknown }>(grant, "page.network", params, signal);
    this.touch(grant);
    const entries = Array.isArray(result?.entries) ? result.entries : [];
    const preAttach = Array.isArray(result?.preAttach) ? result.preAttach : [];
    if (entries.length === 0 && preAttach.length === 0) {
      return {
        output: `Page ${grant.id}: no network requests recorded since Agent attached to this tab. To capture the full page load with headers and bodies, call browser_navigate_page with action "reload".`,
      };
    }
    const sections: string[] = [];
    if (entries.length > 0) {
      const lines = entries.map((raw) => {
        const entry = isObject(raw) ? raw : {};
        const seq = typeof entry.seq === "number" ? entry.seq : 0;
        const method = textIn(entry.method, "GET", 10);
        const url = redactUrl(textIn(entry.url, "", 2000));
        const status = typeof entry.status === "number" ? String(entry.status) : typeof entry.failed === "string" ? `failed: ${entry.failed}` : "pending";
        const duration = typeof entry.durationMs === "number" ? `, ${Math.round(entry.durationMs)} ms` : "";
        const type = typeof entry.type === "string" ? ` [${entry.type}]` : "";
        const frameTag = typeof entry.frame === "string" && entry.frame && entry.frame !== "f0" ? ` (${entry.frame})` : "";
        return `#${seq} ${method} ${url} → ${status}${duration}${type}${frameTag}`;
      });
      sections.push(`Network for page ${grant.id} (${entries.length}):\n${lines.join("\n")}`);
    }
    if (preAttach.length > 0) {
      const preLines = preAttach.map((raw) => {
        const entry = isObject(raw) ? raw : {};
        const url = redactUrl(textIn(entry.url, "", 2000));
        const status = typeof entry.status === "number" ? ` → ${entry.status}` : "";
        const duration = typeof entry.durationMs === "number" ? `, ${Math.round(entry.durationMs)} ms` : "";
        const type = typeof entry.type === "string" ? ` [${entry.type}]` : "";
        return `${url}${status}${duration}${type}`;
      });
      sections.push(
        `Loaded before Agent attached (${preAttach.length}, performance timing only — headers and bodies require browser_navigate_page with action "reload"):\n${preLines.join("\n")}`,
      );
    }
    return { output: sections.join("\n\n") };
  }

  private async downloadsTool(input: Record<string, unknown>, sessionId: string, signal?: AbortSignal): Promise<ToolCallResult> {
    const grant = this.resolveTargets(sessionId, input.page)[0]!;
    this.requireActive(grant);
    this.requireExtensionFor(grant, [1, 6], "browser_downloads");
    if (input.id !== undefined && (typeof input.id !== "string" || !/^d_[A-Za-z0-9-]+$/.test(input.id))) {
      throw new BrowserError("id must be a d_… id from browser_downloads.", "bad_download", 400);
    }
    const result = await this.sendToGrant<{ entries?: unknown }>(
      grant,
      "page.downloads",
      { ...(typeof input.id === "string" ? { id: input.id } : {}), wait_ms: intIn(input.wait_ms, 0, 0, 30_000) },
      signal,
      45_000,
    );
    this.touch(grant);
    const entries = Array.isArray(result?.entries) ? result.entries.filter(isObject) : [];
    if (entries.length === 0) return { output: `Page ${grant.id}: no downloads were triggered by its agent actions.` };
    const lines = entries.map((entry) => {
      const id = textIn(entry.id, "d_?", 100);
      const url = redactUrl(textIn(entry.url, "", 2000));
      const state = textIn(entry.state, "in_progress", 30);
      const bytes = typeof entry.bytesReceived === "number" ? entry.bytesReceived : 0;
      const total = typeof entry.totalBytes === "number" && entry.totalBytes >= 0 ? `/${entry.totalBytes}` : "";
      const file =
        typeof entry.filename === "string" && entry.filename
          ? `\n  File: ${redactLocalPath(textIn(entry.filename, "", 2000))}`
          : "";
      const exists = entry.exists === undefined ? "" : ` · file ${entry.exists ? "exists" : "missing"}`;
      const error = typeof entry.error === "string" ? ` · ${textIn(entry.error, "", 200)}` : "";
      return `${id} · ${state} · ${bytes}${total} bytes${exists}${error}\n  ${url}${file}`;
    });
    return { output: `Downloads triggered by actions on page ${grant.id} (${entries.length}):\n${lines.join("\n")}\nFile contents are not read.` };
  }

  private async pasteSecretTool(input: Record<string, unknown>, sessionId: string, signal?: AbortSignal): Promise<ToolCallResult> {
    const grant = this.resolveTargets(sessionId, input.page)[0]!;
    this.requireActive(grant);
    this.requireExtensionFor(grant, [1, 6], "browser_paste_secret");
    const frame = this.frameIn(input, grant);
    const target = this.targetIn(input, true, grant);
    if (input.replace !== undefined && typeof input.replace !== "boolean") {
      throw new BrowserError("replace must be boolean.", "bad_replace", 400);
    }
    const result = await this.sendToGrant<{ handled?: boolean; fallback?: boolean }>(
      grant,
      "page.paste_secret",
      { ...frame, ...target.params, replace: input.replace !== false },
      signal,
    );
    this.touch(grant);
    return {
      output: `Page ${grant.id}: clipboard secret pasted into the requested field (${result?.handled ? "paste event" : "insertText fallback"}). The value and its length were not returned or recorded; the clipboard was left unchanged.`,
    };
  }

  private headerLines(title: string, headers: unknown): string[] {
    if (!isObject(headers)) return [];
    const entries = Object.entries(headers)
      .filter(([name, value]) => typeof name === "string" && typeof value === "string")
      .sort(([a], [b]) => a.localeCompare(b));
    if (entries.length === 0) return [];
    const lines = [`${title} (${entries.length}):`];
    const shown = entries.slice(0, 40);
    for (const [name, value] of shown) {
      lines.push(`  ${textIn(name, "?", 200)}: ${textIn(String(value), "", 1000).replace(/\r?\n/g, " ")}`);
    }
    if (entries.length > shown.length) lines.push(`  … ${entries.length - shown.length} more`);
    return lines;
  }

  private formatNetworkRequest(grant: BrowserGrant, value: unknown, maxChars: number): string {
    if (!isObject(value)) throw new BrowserError("Chrome returned no network detail", "bad_network", 502);
    const seq = typeof value.seq === "number" ? value.seq : 0;
    const method = textIn(value.method, "GET", 10);
    const url = textIn(value.url, "", 2000);
    const status =
      typeof value.status === "number"
        ? String(value.status)
        : typeof value.failed === "string"
          ? `failed: ${value.failed}`
          : "pending";
    const statusText = typeof value.statusText === "string" && value.statusText ? ` ${value.statusText}` : "";
    const duration = typeof value.durationMs === "number" ? ` · ${Math.round(value.durationMs)} ms` : "";
    const type = typeof value.type === "string" ? ` [${value.type}]` : "";
    const mime = typeof value.mimeType === "string" && value.mimeType ? ` · ${value.mimeType}` : "";
    const frameTag = typeof value.frame === "string" && value.frame && value.frame !== "f0" ? ` [frame ${value.frame}]` : "";
    const lines = [`Page ${grant.id}${frameTag}: request #${seq}`, `${method} ${url} → ${status}${statusText}${duration}${type}${mime}`];
    lines.push(...this.headerLines("Request headers", value.requestHeaders));
    if (typeof value.requestBody === "string") {
      const body = textIn(value.requestBody, "", maxChars);
      const truncated = value.requestBodyTruncated === true;
      if (body.length === 0) lines.push("Request body: empty");
      else {
        lines.push(`Request body (${value.requestBody.length} chars${truncated ? ", truncated" : ""}):`, body);
      }
    } else if (value.requestBodyUnavailable === true) {
      lines.push("Request body: unavailable (Chrome no longer holds it)");
    }
    lines.push(...this.headerLines("Response headers", value.responseHeaders));
    if (typeof value.responseBody === "string") {
      const body = textIn(value.responseBody, "", maxChars);
      const total = typeof value.responseBodyTotalChars === "number" ? value.responseBodyTotalChars : body.length;
      if (body.length === 0) lines.push("Response body: empty");
      else {
        const truncated = value.responseBodyTruncated === true;
        lines.push(`Response body (${total} chars${truncated ? `, showing first ${body.length}` : ""}):`, body);
      }
    } else if (value.responseBodyEncoding === "base64") {
      const bytes = typeof value.responseBodyBytes === "number" ? `, ${value.responseBodyBytes} bytes` : "";
      lines.push(`Response body: binary${bytes} (not shown)`);
    } else if (typeof value.responseBodyError === "string" && value.responseBodyError) {
      lines.push(`Response body: unavailable (${textIn(value.responseBodyError, "", 300)})`);
    }
    return lines.join("\n");
  }

  private async handoffTool(input: Record<string, unknown>, sessionId: string, signal?: AbortSignal): Promise<ToolCallResult> {
    if (input.page === "all") throw new BrowserError("handoff needs one page, not all.", "bad_page", 400);
    const grant = this.resolveTargets(sessionId, input.page)[0]!;
    this.requireExtensionFor(grant, [1, 6], "browser_handoff");
    if (input.reason !== undefined && (typeof input.reason !== "string" || input.reason.length > 500)) {
      throw new BrowserError("reason must be a string of at most 500 characters.", "bad_reason", 400);
    }
    const reason = textIn(input.reason, "The agent needs you to complete a step in this page.", 500).trim() ||
      "The agent needs you to complete a step in this page.";
    const result = await this.sendToGrant<{ banner?: boolean }>(grant, "page.handoff", { reason }, signal);
    if (this.grants.has(grant.id)) this.releaseGrant(grant);
    this.pushState(grant.clientId);
    return {
      output:
        `Page ${grant.id} was handed back to the reader. Automation is stopped and the tab stays open; in shared mode it stays excluded until the reader grants it again.` +
        `\nReader instruction: ${reason}` +
        (result?.banner === false ? "\nThe in-page banner could not be displayed; the stop still took effect." : ""),
    };
  }

  private releaseTool(input: Record<string, unknown>, sessionId: string): ToolCallResult {
    const targets = this.resolveTargets(sessionId, input.page);
    if (targets.length === 0) return { output: "No pages are authorized to this session." };
    for (const grant of targets) this.releaseGrant(grant);
    this.pushState();
    const pages = targets.map((grant) => grant.id).join(", ");
    return { output: `Released ${targets.length === 1 ? "page" : "pages"} ${pages}. The tabs stay open.` };
  }

  private async closeTool(input: Record<string, unknown>, sessionId: string, signal?: AbortSignal): Promise<ToolCallResult> {
    const targets = this.resolveTargets(sessionId, input.page);
    if (targets.length === 0) return { output: "No pages are authorized to this session." };
    if (input.page !== "all" && targets.some((grant) => grant.createdBy !== "agent")) {
      throw new BrowserError(
        "Only pages this session opened with browser_open can be closed. Use browser_release to hand the reader's page back.",
        "not_created",
        403,
      );
    }
    const closable = targets.filter((grant) => grant.createdBy === "agent");
    const skipped = targets.filter((grant) => grant.createdBy !== "agent");
    if (input.discard_unsaved !== undefined && typeof input.discard_unsaved !== "boolean") {
      throw new BrowserError("discard_unsaved must be a boolean.", "bad_discard", 400);
    }
    const discard = input.discard_unsaved === true;
    if (discard) for (const grant of closable) this.requireExtensionFor(grant, [1, 5], "discard_unsaved");
    const closed: string[] = [];
    const unsaved: string[] = [];
    for (const grant of closable) {
      const result = await this.sendToGrant<{ unloadBlocked?: boolean }>(
        grant,
        "page.close",
        discard ? { discard_unsaved: true } : {},
        signal,
      );
      if (result?.unloadBlocked === true) {
        unsaved.push(grant.id);
        continue;
      }
      this.dropGrant(grant);
      closed.push(grant.id);
    }
    this.pushState();
    const lines: string[] = [];
    if (closed.length > 0) lines.push(`Closed page${closed.length === 1 ? "" : "s"} ${closed.join(", ")}.`);
    if (unsaved.length > 0) {
      lines.push(
        `Still open: ${unsaved.join(", ")}. The page has unsaved changes and asked before closing; nothing was discarded. Save them first, or repeat the call with discard_unsaved: true to close and lose them.`,
      );
    }
    if (skipped.length > 0) lines.push(`Left open (not opened by this session): ${skipped.map((grant) => grant.id).join(", ")}.`);
    if (lines.length === 0) lines.push("No pages were closed.");
    return { output: lines.join("\n"), ...(unsaved.length > 0 ? { isError: true } : {}) };
  }
}

async function readJson(req: Request): Promise<Record<string, unknown>> {
  const body = await req.json().catch(() => null);
  if (!isObject(body)) throw new BrowserError("expected a JSON object", "bad_json", 400);
  return body;
}

export { isLoopbackHostHeader, isLoopbackPeer, normalizeTabs };
