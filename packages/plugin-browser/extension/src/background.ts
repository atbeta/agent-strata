// The Strata Chrome extension's service worker.
//
// It keeps one WebSocket to the local Strata service, executes page commands
// through chrome.debugger, and enforces the reader's grants locally: a page
// the bridge did not grant is never touched, a stopped page stays stopped
// even if a command arrives later, and an origin the reader approved is the
// only origin an action may run in.
//
// There is no polling of page contents. Tabs metadata follows chrome.tabs
// events, and DOM/console/network data is read only when a tool asks.

import {
  BROWSER_PROTOCOL,
  errorMessage,
  isHttpUrl,
  isObject,
  normalizePairingCode,
  originOf,
  parseElementRef,
  parseFrame,
  type BrowserAccessMode,
  type BridgeFrame,
  type HelloFrame,
  type RequestFrame,
  type ResponseFrame,
  type StateFrame,
  type TabInfo,
  type WireGrant,
} from "../../src/protocol";
import {
  boxExpression,
  containerScrollInfoExpression,
  currentDocExpression,
  DRAG_PROBE_EXPRESSION,
  fileInputProbeExpression,
  fillExpression,
  focusExpression,
  focusSelectExpression,
  insertHtmlExpression,
  pasteSecretExpression,
  rafSampleExpression,
  readTextExpression,
  resolveElementExpression,
  scrollInfoExpression,
  setCheckedExpression,
  snapshotExpression,
  TEXT_OBSERVER_SCRIPT,
  waitExpression,
  type Target,
  type WaitConditions,
} from "./page-scripts";
import type { CleanHtml } from "./clean-html";

const PAIRING_KEY = "strata.pairing.v1";
const CLIENT_KEY = "strata.clientId.v1";
const SESSION_KEY = "strata.browserSession.v1";
const STOPS_KEY = "strata.stops.v1";
const RECONNECT_ALARM = "strata-reconnect";
const PING_MS = 20_000;
const STOP_TTL_MS = 7 * 24 * 60 * 60_000;
const MAX_SCREENSHOT = 4 * 1024 * 1024;

interface StoredPairing {
  server: string;
  token: string;
}

interface Stops {
  allAt?: number;
  tabs: Record<string, number>;
}

interface ConsoleEntry {
  seq: number;
  level: string;
  text: string;
  frame?: string;
}

interface NetworkEntry {
  seq: number;
  requestId: string;
  sessionId?: string;
  frame?: string;
  method: string;
  url: string;
  status?: number;
  statusText?: string;
  type?: string;
  mimeType?: string;
  startedAt: number;
  durationMs?: number;
  failed?: string;
  requestHeaders?: Record<string, string>;
  responseHeaders?: Record<string, string>;
  postData?: string;
  postDataTruncated?: boolean;
  hasPostData?: boolean;
}

interface Route {
  id: string;
  pattern: string;
  method?: string;
  regex: RegExp;
  action: "fulfill" | "abort" | "continue";
  status: number;
  headers: { name: string; value: string }[];
  body?: string;
  requestHeaders?: Record<string, string>;
  errorReason?: string;
  times?: number;
  hits: number;
}

interface ChildSessionInfo {
  sessionId: string;
  targetId: string;
  url: string;
  mainFrameId?: string;
  parentSessionId?: string;
  navEpoch: number;
  ready: boolean;
  attaching?: Promise<void>;
}

interface ResolvedFrame {
  alias: string;
  frameId: string;
  parentFrameId?: string;
  parentAlias?: string;
  url: string;
  name: string;
  crossOrigin: boolean;
  sessionId?: string;
  isSessionRoot: boolean;
}

interface TextEventEntry {
  seq: number;
  ts: number;
  frame: string;
  kind: "toast" | "aria-live" | "dialog" | "alert";
  text: string;
}

interface CachedResponseBody {
  body: string;
  base64: boolean;
  bytes: number;
}

interface DownloadRecord {
  id: string;
  guid: string;
  url: string;
  startedAt: number;
  state: "in_progress" | "complete" | "interrupted";
  bytesReceived: number;
  totalBytes: number;
  downloadId?: number;
  filename?: string;
  exists?: boolean;
  error?: string;
}

interface TabRuntime {
  attached: boolean;
  domains: Set<string>;
  /** Per-frame snapshot document ids (keyed by CDP frameId; main frame also mirrored to refDoc). */
  refDocs: Map<string, string>;
  refDoc?: string;
  /** Flattened CDP child sessions for cross-origin iframes (OOPIFs). */
  childSessions: Map<string, ChildSessionInfo>;
  /** Stable short aliases per tab: CDP frameId -> "f1", "f2", ... */
  frameAliasById: Map<string, string>;
  frameAliasSeq: number;
  /** Monotonic counter bumped on each main-frame navigation commit. */
  navEpoch: number;
  /** Default execution contexts per frame: `${sessionId ?? ""}:${frameId}` -> executionContextId. */
  defaultContexts: Map<string, number>;
  /** Reverse lookup for events carrying executionContextId: `${sessionId ?? ""}:${contextId}` -> frameId. */
  contextFrames: Map<string, string>;
  /** Passively captured transient toasts, aria-live announcements, alerts, and dialogs. */
  textEvents: TextEventEntry[];
  textEventSeq: number;
  /** LRU cache of text/JSON XHR/Fetch response bodies so reload does not lose them. */
  responseCache: Map<string, CachedResponseBody>;
  responseCacheBytes: number;
  dialog?: string;
  /** One-shot answer for the next JavaScript dialog an action opens. */
  dialogPlan?: { action: "accept" | "dismiss"; promptText?: string };
  /** The agent's own navigation in progress: decides a "leave site?" prompt. */
  leaving?: { discardUnsaved: boolean; onBlocked: () => void };
  /** The dialog handled during the current action, reported in its result. */
  lastDialog?: DialogRecord;
  consoleEntries: ConsoleEntry[];
  consoleSeq: number;
  networkEntries: NetworkEntry[];
  networkSeq: number;
  /** Network sequence captured just before the latest agent action on this tab. */
  lastActionSeq?: number;
  /** Header sets Chrome reports separately (cookies, raw headers) by requestId. */
  networkExtras: Map<string, { request?: Record<string, string>; response?: Record<string, string> }>;
  mainFrameId?: string;
  /** The main document's HTTP status from the last navigation. */
  lastDocument?: { url: string; status: number };
  routes: Route[];
  routeSeq: number;
  emulated?: { width: number; height: number; deviceScaleFactor: number; mobile: boolean };
  mediaEmulation?: { colorScheme?: string; reducedMotion?: string; forcedColors?: boolean };
  networkEmulation?: string;
  cpuRate?: number;
  downloads: DownloadRecord[];
  tracing?: { startedAt: number };
  traceDone?: (stream: string | undefined) => void;
}

interface DialogRecord {
  type: string;
  message: string;
  accepted: boolean;
  prompt_text?: string;
  default_prompt?: string;
}

class PageError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "PageError";
  }
}

let clientId = "";
let browserSessionId = "";
let accessMode: BrowserAccessMode = "strict";
let protectedOrigins = new Set<string>();
const protectedApprovals = new Map<string, { tabId: number; tool: string; expiresAt: number }>();
let server: string | undefined;
let token: string | undefined;
let pendingCode: string | undefined;
let socket: WebSocket | undefined;
let connected = false;
let connecting = false;
let lastError = "";
let attempts = 0;
let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
let helloTimer: ReturnType<typeof setTimeout> | undefined;
let pingTimer: ReturnType<typeof setInterval> | undefined;
let tabsTimer: ReturnType<typeof setTimeout> | undefined;
let stops: Stops = { tabs: {} };
let booted = false;
let inbox: Promise<void> = Promise.resolve();

let grants = new Map<number, WireGrant>();
let legacyGroupsCleaned = false;
let tabs = new Map<number, TabInfo>();
/** Last http(s) URL a granted tab was loading before Chrome showed chrome-error://. */
const errorPageUrls = new Map<number, string>();
const runtimes = new Map<number, TabRuntime>();
const attaching = new Map<number, Promise<void>>();
/**
 * Tabs browser_open created and attached before loading, so the first
 * document's requests and console are recorded. The grant arrives a moment
 * later in a state frame; until then these must not be detached.
 */
const opening = new Set<number>();
const stoppedReports = new Set<string>();
const navWaiters = new Map<number, Set<() => void>>();
const inFlight = new Map<string, AbortController>();
const pendingRequests = new Map<
  string,
  { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }
>();

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function zh(): boolean {
  try {
    return chrome.i18n.getUILanguage().toLowerCase().startsWith("zh");
  } catch {
    return false;
  }
}

function t(zhText: string, enText: string): string {
  return zh() ? zhText : enText;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Sleep in short slices so a cancelled action stops instead of holding. */
async function sleepUnlessAborted(ms: number, signal: AbortSignal): Promise<void> {
  const until = Date.now() + ms;
  for (;;) {
    if (signal.aborted) throw new PageError("ABORTED", "the action was interrupted");
    const left = until - Date.now();
    if (left <= 0) return;
    await sleep(Math.min(50, left));
  }
}

function chromeError(error: unknown): string {
  return errorMessage(error).replace(/^Error:\s*/, "");
}

type DebuggeeTarget = chrome.debugger.Debuggee & { sessionId?: string };

async function cdp(
  tabId: number,
  method: string,
  params: Record<string, unknown> = {},
  sessionId?: string,
): Promise<Record<string, unknown>> {
  const target: DebuggeeTarget = sessionId ? { tabId, sessionId } : { tabId };
  const result = await chrome.debugger.sendCommand(target, method, params);
  return (result ?? {}) as Record<string, unknown>;
}

async function evaluate(tabId: number, expression: string, sessionId?: string, contextId?: number): Promise<unknown> {
  const result = await cdp(
    tabId,
    "Runtime.evaluate",
    {
      expression,
      returnByValue: true,
      awaitPromise: true,
      ...(contextId !== undefined ? { contextId } : {}),
    },
    sessionId,
  );
  const details = result.exceptionDetails as
    | { text?: string; exception?: { description?: string } }
    | undefined;
  if (details) {
    const text = details.exception?.description ?? details.text ?? "evaluation failed";
    throw new PageError("PAGE_ERROR", text.split("\n")[0] ?? "evaluation failed");
  }
  const inner = result.result as { value?: unknown } | undefined;
  return inner?.value;
}

function runtimeFor(tabId: number): TabRuntime {
  let runtime = runtimes.get(tabId);
  if (!runtime) {
    runtime = {
      attached: false,
      domains: new Set(),
      refDocs: new Map(),
      childSessions: new Map(),
      frameAliasById: new Map(),
      frameAliasSeq: 0,
      navEpoch: 0,
      defaultContexts: new Map(),
      contextFrames: new Map(),
      textEvents: [],
      textEventSeq: 0,
      responseCache: new Map(),
      responseCacheBytes: 0,
      consoleEntries: [],
      consoleSeq: 0,
      networkEntries: [],
      networkSeq: 0,
      networkExtras: new Map(),
      routes: [],
      routeSeq: 0,
      downloads: [],
    };
    runtimes.set(tabId, runtime);
  }
  return runtime;
}

function sendFrame(frame: BridgeFrame): void {
  if (!socket || socket.readyState !== WebSocket.OPEN) return;
  try {
    socket.send(JSON.stringify(frame));
  } catch {}
}

function sendEvent(event: Record<string, unknown>): void {
  sendFrame({ t: "event", event } as unknown as BridgeFrame);
}

function normalizeStops(raw: unknown): Stops {
  const out: Stops = { tabs: {} };
  if (!isObject(raw)) return out;
  if (typeof raw.allAt === "number" && Number.isFinite(raw.allAt)) out.allAt = raw.allAt;
  if (isObject(raw.tabs)) {
    const cutoff = Date.now() - STOP_TTL_MS;
    for (const [key, value] of Object.entries(raw.tabs)) {
      if (typeof value === "number" && value >= cutoff) out.tabs[key] = value;
    }
  }
  return out;
}

function isLocallyStopped(grant: WireGrant): boolean {
  if (stops.allAt !== undefined && grant.createdAt <= stops.allAt) return true;
  const tabStop = stops.tabs[String(grant.tabId)];
  return tabStop !== undefined && grant.createdAt <= tabStop;
}

async function saveStops(): Promise<void> {
  await chrome.storage.local.set({ [STOPS_KEY]: stops });
}

/**
 * Random id for this Chrome browser run.
 *
 * Held in session storage: a service-worker suspension or an extension
 * reconnect keeps it, while a browser restart clears it. The bridge ties
 * saved grants to it so a reconnect can restore the same tabs and a browser
 * restart cannot hand old tab ids to new tabs.
 */
async function ensureBrowserSessionId(): Promise<string> {
  try {
    const area = chrome.storage.session;
    if (area) {
      const got = (await area.get(SESSION_KEY)) as Record<string, unknown>;
      const existing = got[SESSION_KEY];
      if (typeof existing === "string" && /^[A-Za-z0-9_-]{6,80}$/.test(existing)) return existing;
      const next = `bs_${crypto.randomUUID().replace(/-/g, "")}`;
      await area.set({ [SESSION_KEY]: next });
      return next;
    }
  } catch {}
  return `bs_${crypto.randomUUID().replace(/-/g, "")}`;
}

/** `127.0.0.1:7700`, localhost, or bracketed IPv6 — loopback only. */
function normalizeServerAddress(input: unknown): string {
  const raw = typeof input === "string" ? input.trim() : "";
  if (!raw) return "127.0.0.1:7700";
  let text = raw;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) text = `http://${text}`;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new Error(t("服务地址无效。例如 127.0.0.1:7700", "Invalid service address. For example 127.0.0.1:7700"));
  }
  if (url.protocol !== "http:" && url.protocol !== "ws:") {
    throw new Error(t("服务地址必须是 ws:// 或 http://。", "The address must be ws:// or http://."));
  }
  const host = url.hostname.toLowerCase();
  const loopback = host === "localhost" || host === "::1" || host === "[::1]" || host.startsWith("127.");
  if (!loopback) {
    throw new Error(t("只能连接本机 Agent 服务（127.0.0.1 / localhost）。", "The Chrome bridge only listens on this machine (127.0.0.1 or localhost)."));
  }
  const port = url.port ? Number(url.port) : 7700;
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(t("端口无效。", "Invalid port."));
  const hostText = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  return `${hostText}:${port}`;
}

function wsUrl(address: string): string {
  return `ws://${address}/plugins/browser/bridge`;
}

// ---------------------------------------------------------------------------
// Connection
// ---------------------------------------------------------------------------

let badgeGeneration = 0;

/**
 * The badge is per tab when that tab is handed over: a small blue dot on
 * our toolbar icon while the reader is looking at a controlled tab. That is
 * the whole indicator — no Chrome tab-group chip stealing half the strip.
 * Connection trouble still takes precedence with an amber `!`.
 */
async function updateBadge(): Promise<void> {
  const generation = ++badgeGeneration;
  try {
    const text = connected ? "" : token ? "!" : "";
    await chrome.action.setBadgeText({ text });
    await chrome.action.setBadgeBackgroundColor({ color: "#d97706" });
    await chrome.action.setTitle({
      title: connected
        ? t("Agent：已连接", "Agent: connected")
        : token
          ? t("Agent：正在重连…", "Agent: reconnecting…")
          : t("Agent：尚未配对", "Agent: not paired"),
    });
    const tabs = await chrome.tabs.query({});
    if (generation !== badgeGeneration) return;
    for (const tab of tabs) {
      if (typeof tab.id !== "number") continue;
      const grant = grants.get(tab.id);
      // In shared mode every tab is available without a handoff, so a blue dot
      // on all of them would say nothing; mark the ones actually in use.
      const controlled =
        connected && !!grant && (grant.createdBy !== "shared" || runtimes.get(tab.id)?.attached === true);
      await chrome.action.setBadgeText({ tabId: tab.id, text: controlled ? "●" : text });
      await chrome.action.setBadgeBackgroundColor({ tabId: tab.id, color: controlled ? "#2563eb" : "#d97706" });
    }
  } catch {}
}

function stopPing(): void {
  if (pingTimer !== undefined) {
    clearInterval(pingTimer);
    pingTimer = undefined;
  }
}

function startPing(): void {
  stopPing();
  pingTimer = setInterval(() => {
    if (!connected) return;
    void requestBridge("ping", {}, 8000).catch(() => {});
  }, PING_MS);
}

function clearPending(error: Error): void {
  for (const [id, pending] of pendingRequests) {
    clearTimeout(pending.timer);
    pendingRequests.delete(id);
    pending.reject(error);
  }
  for (const controller of inFlight.values()) controller.abort();
  inFlight.clear();
}

function scheduleReconnect(): void {
  if (reconnectTimer !== undefined) return;
  if (!token && !pendingCode) return;
  const delay = Math.min(15_000, 1000 * 2 ** Math.min(attempts, 4));
  attempts += 1;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = undefined;
    void connect();
  }, delay);
}

function failConnection(message: string): void {
  lastError = message;
  connected = false;
  connecting = false;
  stopPing();
  updateBadge();
}

function closeSocket(): void {
  if (helloTimer !== undefined) clearTimeout(helloTimer);
  helloTimer = undefined;
  const current = socket;
  socket = undefined;
  connected = false;
  connecting = false;
  stopPing();
  if (current) {
    current.onopen = null;
    current.onmessage = null;
    current.onclose = null;
    current.onerror = null;
    try {
      current.close();
    } catch {}
  }
  clearPending(new Error("Not connected to Agent"));
  void clearGrantsAfterDisconnect();
  updateBadge();
}

async function clearGrantsAfterDisconnect(): Promise<void> {
  grants.clear();
  tabs = new Map();
  errorPageUrls.clear();
  await detachAll();
}

function connect(): void {
  if (connecting || connected) return;
  if (!server || (!token && !pendingCode)) return;
  const target = wsUrl(server);
  connecting = true;
  let ws: WebSocket;
  try {
    ws = new WebSocket(target);
  } catch (error) {
    connecting = false;
    failConnection(chromeError(error));
    scheduleReconnect();
    return;
  }
  socket = ws;

  ws.onopen = () => {
    if (socket !== ws) return;
    const hello: HelloFrame = {
      t: "hello",
      protocol: BROWSER_PROTOCOL,
      extensionVersion: chrome.runtime.getManifest().version,
      clientId,
      ...(browserSessionId ? { browserSessionId } : {}),
      ...(token ? { token } : pendingCode ? { code: pendingCode } : {}),
      ...(stops.allAt !== undefined ? { stoppedAt: stops.allAt } : {}),
      stoppedTabs: stops.tabs,
    };
    try {
      ws.send(JSON.stringify(hello));
    } catch (error) {
      failConnection(chromeError(error));
      ws.close();
      return;
    }
    if (helloTimer !== undefined) clearTimeout(helloTimer);
    helloTimer = setTimeout(() => {
      if (socket !== ws || connected) return;
      lastError = t("连接 Agent 超时。请确认桌面端正在运行。", "Agent did not answer in time. Check that the desktop app is running.");
      try {
        ws.close();
      } catch {}
    }, 8000);
  };

  ws.onmessage = (event) => {
    if (socket !== ws || typeof event.data !== "string") return;
    const frame = parseFrame(event.data);
    if (!frame) return;
    // Apply frames in the order they arrived: a state update must finish
    // before the next command reads the grants it changed. Requests themselves
    // are started without being awaited, so a long wait does not hold up the
    // cancel frame that should interrupt it.
    inbox = inbox.then(() => onFrame(frame)).catch((error) => {
      lastError = chromeError(error);
    });
  };

  ws.onerror = () => {
    if (socket !== ws) return;
    lastError = t("连接 Agent 失败。请确认桌面端正在运行。", "Could not reach Agent. Check that the desktop app is running.");
  };

  ws.onclose = () => {
    if (socket !== ws) return;
    socket = undefined;
    connecting = false;
    if (!connected) {
      // A pairing attempt that never got a welcome cannot be retried with the
      // same (possibly spent) code.
      if (pendingCode) {
        pendingCode = undefined;
        if (!lastError) lastError = t("配对失败。请重新生成配对码。", "Pairing failed. Generate a new code and try again.");
      }
    }
    connected = false;
    if (helloTimer !== undefined) clearTimeout(helloTimer);
    helloTimer = undefined;
    stopPing();
    clearPending(new Error("Agent disconnected"));
    void clearGrantsAfterDisconnect();
    updateBadge();
    scheduleReconnect();
  };
}

async function onFrame(frame: BridgeFrame): Promise<void> {
  switch (frame.t) {
    case "welcome": {
      if (frame.protocol !== BROWSER_PROTOCOL) {
        lastError = t(
          `协议版本不匹配（扩展 ${BROWSER_PROTOCOL}，桌面端 ${String(frame.protocol)}）。请更新扩展。`,
          `Protocol mismatch (extension ${BROWSER_PROTOCOL}, desktop ${String(frame.protocol)}). Update the extension.`,
        );
        closeSocket();
        return;
      }
      connected = true;
      connecting = false;
      attempts = 0;
      lastError = "";
      if (helloTimer !== undefined) clearTimeout(helloTimer);
      helloTimer = undefined;
      if (frame.token) token = frame.token;
      pendingCode = undefined;
      if (server && token) await chrome.storage.local.set({ [PAIRING_KEY]: { server, token } satisfies StoredPairing });
      await chrome.alarms.create(RECONNECT_ALARM, { periodInMinutes: 0.5 });
      startPing();
      updateBadge();
      void refreshTabs(true).catch(() => {});
      return;
    }
    case "reject": {
      lastError = frame.message || "Agent refused the connection";
      if (frame.code === "unauthorized" || frame.code === "pairing_code") {
        pendingCode = undefined;
        if (token) {
          token = undefined;
          await chrome.storage.local.remove(PAIRING_KEY);
          await chrome.alarms.clear(RECONNECT_ALARM);
        }
      }
      closeSocket();
      return;
    }
    case "state": {
      await applyState(frame);
      return;
    }
    case "req": {
      void handleBridgeRequest(frame);
      return;
    }
    case "res": {
      const pending = pendingRequests.get(frame.id);
      if (!pending) return;
      pendingRequests.delete(frame.id);
      clearTimeout(pending.timer);
      if (frame.ok) pending.resolve(frame.value);
      else pending.reject(new Error(frame.error?.message || "Agent refused the request"));
      return;
    }
    case "event": {
      const event = (frame as unknown as { event?: { type?: string; id?: string } }).event;
      if (event?.type === "cancel" && typeof event.id === "string") {
        inFlight.get(event.id)?.abort();
      }
      return;
    }
    default:
      return;
  }
}

function requestBridge<T = unknown>(method: string, params: Record<string, unknown>, timeoutMs = 15_000): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (!socket || socket.readyState !== WebSocket.OPEN || !connected) {
      reject(new Error(t("尚未连接 Agent。", "Agent is not connected.")));
      return;
    }
    const id = `u${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
    const timer = setTimeout(() => {
      pendingRequests.delete(id);
      reject(new Error(t("Agent 没有及时回应。", "Agent did not answer in time.")));
    }, timeoutMs);
    pendingRequests.set(id, { resolve: (value) => resolve(value as T), reject, timer });
    const frame: RequestFrame = { t: "req", id, method, params };
    try {
      socket.send(JSON.stringify(frame));
    } catch (error) {
      pendingRequests.delete(id);
      clearTimeout(timer);
      reject(new Error(chromeError(error)));
    }
  });
}

// ---------------------------------------------------------------------------
// Grants and debugger attachments
// ---------------------------------------------------------------------------

async function applyState(frame: StateFrame): Promise<void> {
  if (frame.mode === "strict" || frame.mode === "shared") accessMode = frame.mode;
  if (Array.isArray(frame.protectedOrigins)) {
    protectedOrigins = new Set(frame.protectedOrigins.filter((origin): origin is string => typeof origin === "string" && isHttpUrl(origin)));
  }
  const next = new Map<number, WireGrant>();
  for (const grant of frame.grants) {
    if (isLocallyStopped(grant)) {
      const key = `${grant.tabId}:${grant.createdAt}`;
      if (!stoppedReports.has(key)) {
        stoppedReports.add(key);
        void requestBridge("grant.revoke", { tabId: grant.tabId }, 4000).catch(() => {});
      }
      continue;
    }
    next.set(grant.tabId, grant);
  }
  for (const tabId of [...runtimes.keys()]) {
    if (!next.has(tabId) && !opening.has(tabId)) await detachTab(tabId);
  }
  grants = next;
  await refreshTabs(false).catch(() => {});
  await syncAttachments();
  // Older builds put agent-opened tabs in a Chrome tab group; those groups
  // are still in the strip after an upgrade. Remove our own once per worker
  // start. User-granted tabs were never grouped, so their groups stay put.
  if (!legacyGroupsCleaned) {
    legacyGroupsCleaned = true;
    for (const grant of grants.values()) {
      if (grant.createdBy !== "agent") continue;
      try {
        await chrome.tabs.ungroup(grant.tabId);
      } catch {}
    }
  }
  updateBadge();
}

async function syncAttachments(): Promise<void> {
  for (const grant of grants.values()) {
    if (grant.status === "blocked") continue;
    // Shared grants are attached on first use: attaching to every tab would
    // put Chrome's debugging banner on all of them before the agent touches one.
    if (grant.createdBy === "shared") continue;
    if (!runtimes.get(grant.tabId)?.attached) await attachTab(grant.tabId);
  }
  for (const tabId of [...runtimes.keys()]) {
    const grant = grants.get(tabId);
    if (opening.has(tabId)) continue;
    if (!grant || grant.status === "blocked") await detachTab(tabId);
  }
}

async function attachTab(tabId: number): Promise<void> {
  const grant = grants.get(tabId);
  if (!grant || grant.status === "blocked") return;
  await attachDebugger(tabId, () => grants.has(tabId));
}

/** Attach and turn on the domains every granted page records. */
async function attachDebugger(tabId: number, stillWanted: () => boolean): Promise<void> {
  if (runtimes.get(tabId)?.attached) return;
  const busy = attaching.get(tabId);
  if (busy) return busy;
  const task = (async () => {
    try {
      await chrome.debugger.attach({ tabId }, "1.3");
    } catch (error) {
      const reason = chromeError(error);
      if (/No tab with id/i.test(reason)) return;
      if (/already attached/i.test(reason) && runtimes.get(tabId)?.attached) return;
      sendEvent({ type: "attach-failed", tabId, reason: friendlyAttachError(reason) });
      return;
    }
    if (!stillWanted()) {
      try {
        await chrome.debugger.detach({ tabId });
      } catch {}
      return;
    }
    const runtime = runtimeFor(tabId);
    runtime.attached = true;
    try {
      await cdp(tabId, "Page.enable");
      runtime.domains.add("Page");
      const tree = await cdp(tabId, "Page.getFrameTree").catch(() => ({}) as Record<string, unknown>);
      const frame = isObject(tree.frameTree) && isObject(tree.frameTree.frame) ? tree.frameTree.frame : undefined;
      if (frame && typeof frame.id === "string") runtime.mainFrameId = frame.id;
      await cdp(tabId, "Runtime.enable");
      runtime.domains.add("Runtime");
      await cdp(tabId, "DOM.enable");
      runtime.domains.add("DOM");
      // A tab the reader is not looking at is a background tab: Chrome
      // throttles it, and an Input.dispatchMouseEvent (the scroll wheel) can
      // sit unanswered until our 30 s request timeout. Emulate focus so the
      // page runs normally without bringing the tab to the front.
      await cdp(tabId, "Emulation.setFocusEmulationEnabled", { enabled: true });
      runtime.domains.add("Emulation");
      // Handing a tab over is the reader's permission; every granted page
      // records console and network so the agent can answer those questions
      // without yet another set of checkboxes.
      await cdp(tabId, "Log.enable");
      runtime.domains.add("Log");
      await cdp(tabId, "Network.enable");
      runtime.domains.add("Network");
      // Auto-attach flattened child sessions so cross-origin iframes (OOPIFs)
      // can be listed, snapshotted, evaluated, clicked, and uploaded into.
      await autoAttachFrames(tabId, runtime).catch(() => {});
      await installTextObserver(tabId, runtime);
      void updateBadge();
    } catch (error) {
      await detachTab(tabId);
      sendEvent({ type: "attach-failed", tabId, reason: friendlyAttachError(chromeError(error)) });
      return;
    }
  })();
  attaching.set(tabId, task);
  try {
    await task;
  } finally {
    attaching.delete(tabId);
  }
}

function friendlyAttachError(reason: string): string {
  if (/Another debugger is already attached/i.test(reason)) {
    return t("Chrome 开发者工具或另一个调试器正占用此标签页。关闭它后再点重试。", "DevTools or another debugger already holds this tab. Close it, then retry.");
  }
  if (/Cannot access|permission/i.test(reason)) {
    return t("Chrome 不允许调试这个页面。", "Chrome does not allow debugging this page.");
  }
  return reason;
}

async function detachTab(tabId: number): Promise<void> {
  const runtime = runtimes.get(tabId);
  runtimes.delete(tabId);
  runtime?.traceDone?.(undefined);
  if (!runtime?.attached) return;
  try {
    await chrome.debugger.detach({ tabId });
  } catch {}
}

async function detachAll(): Promise<void> {
  for (const tabId of [...runtimes.keys()]) await detachTab(tabId);
}

// ---------------------------------------------------------------------------
// Tabs metadata
// ---------------------------------------------------------------------------

async function queryTabs(): Promise<TabInfo[]> {
  const found = await chrome.tabs.query({});
  const out: TabInfo[] = [];
  for (const tab of found) {
    if (tab.incognito || typeof tab.id !== "number") continue;
    let url = tab.url;
    if (!url || !isHttpUrl(url)) {
      // A granted tab sitting on Chrome's own error page (`chrome-error://`)
      // is still the reader's tab and can recover via navigation; keep its
      // last http(s) URL so shared-mode sync does not drop the grant.
      if (url?.startsWith("chrome-error://") && grants.has(tab.id)) {
        const fallback = errorPageUrls.get(tab.id) ?? grants.get(tab.id)?.url;
        if (fallback && isHttpUrl(fallback)) url = fallback;
        else continue;
      } else {
        continue;
      }
    }
    out.push({
      tabId: tab.id,
      title: tab.title ?? "",
      url,
      ...(typeof tab.windowId === "number" ? { windowId: tab.windowId } : {}),
    });
  }
  return out;
}

async function refreshTabs(push: boolean): Promise<TabInfo[]> {
  const next = await queryTabs();
  tabs = new Map(next.map((tab) => [tab.tabId, tab] as const));
  if (push) sendEvent({ type: "tabs", tabs: next });
  return next;
}

function scheduleTabs(): void {
  if (tabsTimer !== undefined) clearTimeout(tabsTimer);
  tabsTimer = setTimeout(() => {
    tabsTimer = undefined;
    void refreshTabs(true).catch(() => {});
  }, 150);
}

// ---------------------------------------------------------------------------
// Debugger events: navigation, console, network, detach
// ---------------------------------------------------------------------------

function pushConsole(runtime: TabRuntime, level: string, text: string, frame?: string): void {
  const seq = ++runtime.consoleSeq;
  runtime.consoleEntries.push({ seq, level, text: text.slice(0, 1500), ...(frame && frame !== "f0" ? { frame } : {}) });
  if (runtime.consoleEntries.length > 200) runtime.consoleEntries.shift();
}

function argumentText(arg: unknown): string {
  if (!isObject(arg)) return String(arg);
  if (typeof arg.value === "string") return arg.value;
  if (arg.value !== undefined) {
    try {
      return JSON.stringify(arg.value);
    } catch {
      return String(arg.value);
    }
  }
  return typeof arg.description === "string" ? arg.description : typeof arg.type === "string" ? arg.type : "?";
}

function networkKey(requestId: string, sessionId?: string): string {
  return `${sessionId ?? ""}:${requestId}`;
}

function findNetwork(runtime: TabRuntime, requestId: string, sessionId?: string): NetworkEntry | undefined {
  for (let i = runtime.networkEntries.length - 1; i >= 0; i--) {
    const item = runtime.networkEntries[i]!;
    if (item.requestId === requestId && item.sessionId === sessionId) return item;
  }
  return undefined;
}

/** Request bodies kept in memory for the detail view are bounded per request. */
const NETWORK_BODY_STORE_LIMIT = 32 * 1024;
/** Proactive response body cache limits (survives reload / navigation). */
const RESPONSE_CACHE_ITEM_MAX = 512 * 1024;
const RESPONSE_CACHE_TOTAL_MAX = 20 * 1024 * 1024;

function isCacheableTextResponse(entry: NetworkEntry): boolean {
  const type = (entry.type ?? "").toLowerCase();
  if (type !== "xhr" && type !== "fetch" && type !== "document") return false;
  const mime = (entry.mimeType ?? "").toLowerCase();
  if (!mime) return type === "xhr" || type === "fetch";
  return (
    mime.startsWith("text/") ||
    mime.includes("json") ||
    mime.includes("xml") ||
    mime.includes("javascript") ||
    mime.includes("x-www-form-urlencoded")
  );
}

function storeCachedResponse(runtime: TabRuntime, requestId: string, cached: CachedResponseBody): void {
  const existing = runtime.responseCache.get(requestId);
  if (existing) {
    runtime.responseCacheBytes -= existing.bytes;
    runtime.responseCache.delete(requestId);
  }
  runtime.responseCache.set(requestId, cached);
  runtime.responseCacheBytes += cached.bytes;
  while (runtime.responseCacheBytes > RESPONSE_CACHE_TOTAL_MAX && runtime.responseCache.size > 1) {
    const oldest = runtime.responseCache.keys().next().value;
    if (oldest === undefined) break;
    const dropped = runtime.responseCache.get(oldest);
    runtime.responseCache.delete(oldest);
    if (dropped) runtime.responseCacheBytes -= dropped.bytes;
  }
}

async function cacheResponseBody(
  tabId: number,
  runtime: TabRuntime,
  entry: NetworkEntry,
  sessionId?: string,
): Promise<void> {
  if (!isCacheableTextResponse(entry)) return;
  try {
    const payload = await cdp(tabId, "Network.getResponseBody", { requestId: entry.requestId }, sessionId);
    const body = typeof payload.body === "string" ? payload.body : "";
    const base64 = payload.base64Encoded === true;
    const bytes = body.length;
    if (bytes > RESPONSE_CACHE_ITEM_MAX) return;
    storeCachedResponse(runtime, networkKey(entry.requestId, sessionId), { body, base64, bytes });
  } catch {
    // Request may have been redirected, aborted, or evicted already.
  }
}

function pushTextEvent(
  runtime: TabRuntime,
  kind: TextEventEntry["kind"],
  text: string,
  frame = "f0",
  ts = Date.now(),
): void {
  const clean = text.replace(/\s+/g, " ").trim().slice(0, 1000);
  if (!clean) return;
  const seq = ++runtime.textEventSeq;
  runtime.textEvents.push({ seq, ts, frame, kind, text: clean });
  if (runtime.textEvents.length > 200) runtime.textEvents.shift();
}

async function installTextObserver(tabId: number, runtime?: TabRuntime, sessionId?: string): Promise<void> {
  await cdp(tabId, "Runtime.addBinding", { name: "__strataTextEvent" }, sessionId).catch(() => {});
  await cdp(tabId, "Page.addScriptToEvaluateOnNewDocument", { source: TEXT_OBSERVER_SCRIPT }, sessionId).catch(() => {});
  await cdp(tabId, "Runtime.evaluate", { expression: TEXT_OBSERVER_SCRIPT }, sessionId).catch(() => {});
  if (!runtime) return;
  // Also inject into any same-origin subframes that were already loaded before attach.
  const prefix = `${sessionId ?? ""}:`;
  for (const [key, contextId] of runtime.defaultContexts) {
    if (!key.startsWith(prefix)) continue;
    await cdp(tabId, "Runtime.evaluate", { expression: TEXT_OBSERVER_SCRIPT, contextId }, sessionId).catch(() => {});
  }
}

function aliasForFrameId(runtime: TabRuntime, frameId: string): string {
  if (runtime.mainFrameId && frameId === runtime.mainFrameId) return "f0";
  let alias = runtime.frameAliasById.get(frameId);
  if (!alias) {
    alias = `f${++runtime.frameAliasSeq}`;
    runtime.frameAliasById.set(frameId, alias);
  }
  return alias;
}

function frameAliasForSession(runtime: TabRuntime, sessionId: string | undefined): string {
  if (!sessionId) return "f0";
  const child = runtime.childSessions.get(sessionId);
  const fid = child?.mainFrameId ?? child?.targetId;
  if (!fid) return "f0";
  return aliasForFrameId(runtime, fid);
}

function frameAliasForContext(
  runtime: TabRuntime,
  sessionId: string | undefined,
  executionContextId: number | undefined,
): string {
  if (typeof executionContextId === "number") {
    const fid = runtime.contextFrames.get(`${sessionId ?? ""}:${executionContextId}`);
    if (fid) return aliasForFrameId(runtime, fid);
  }
  return frameAliasForSession(runtime, sessionId);
}

function headerRecord(value: unknown): Record<string, string> | undefined {
  if (!isObject(value)) return undefined;
  const out: Record<string, string> = {};
  let count = 0;
  for (const [name, raw] of Object.entries(value)) {
    if (!name || typeof raw !== "string") continue;
    out[name] = raw;
    if (++count >= 200) break;
  }
  return count > 0 ? out : undefined;
}

function forgetNetworkExtras(runtime: TabRuntime): void {
  if (runtime.networkExtras.size <= 300) return;
  const live = new Set(runtime.networkEntries.map((entry) => networkKey(entry.requestId, entry.sessionId)));
  for (const id of runtime.networkExtras.keys()) {
    if (!live.has(id)) runtime.networkExtras.delete(id);
  }
  while (runtime.networkExtras.size > 300) {
    const oldest = runtime.networkExtras.keys().next().value;
    if (oldest === undefined) break;
    runtime.networkExtras.delete(oldest);
  }
}

/**
 * A main-frame commit. Chrome's own error page (`chrome-error://`, after a
 * failed load or an HTTP error with no body) is reported under the URL it
 * failed to load: the tab is still the reader's page and still reachable by
 * a navigation, not a page that left the web.
 */
function onMainFrameNavigated(tabId: number, committed: string, unreachableUrl?: string): void {
  const fallbackUrl = errorPageUrls.get(tabId) ?? grants.get(tabId)?.url ?? tabs.get(tabId)?.url;
  const errorTarget =
    unreachableUrl && isHttpUrl(unreachableUrl)
      ? unreachableUrl
      : fallbackUrl && isHttpUrl(fallbackUrl)
        ? fallbackUrl
        : undefined;
  const errorPage = committed.startsWith("chrome-error://") && !!errorTarget;
  const url = errorPage ? errorTarget! : committed;
  if (errorPage) errorPageUrls.set(tabId, url);
  else errorPageUrls.delete(tabId);
  const runtime = runtimes.get(tabId);
  if (runtime) runtime.refDoc = undefined;
  void (async () => {
    let title = "";
    try {
      const tab = await chrome.tabs.get(tabId);
      // Trust the URL on the frameNavigated event: right after commit,
      // chrome.tabs.get can still report the previous document for a moment.
      // Overwriting frame.url with it would tell the bridge that a
      // cross-origin navigation stayed on the old origin.
      if (tab.title) title = tab.title;
      if (isHttpUrl(url)) {
        tabs.set(tabId, {
          tabId,
          title: tab.title ?? "",
          url,
          ...(typeof tab.windowId === "number" ? { windowId: tab.windowId } : {}),
        });
      }
    } catch {}
    sendEvent({ type: "navigated", tabId, url, title, ...(errorPage ? { errorPage: true } : {}) });
    for (const waiter of navWaiters.get(tabId) ?? []) waiter();
    navWaiters.delete(tabId);
  })();
}

/**
 * Attach to child frames as they appear. While a route is active each new one
 * starts paused, or its first requests would leave before Fetch is on there.
 */
function autoAttachFrames(tabId: number, runtime: TabRuntime, sessionId?: string): Promise<unknown> {
  return cdp(
    tabId,
    "Target.setAutoAttach",
    { autoAttach: true, waitForDebuggerOnStart: runtime.routes.length > 0, flatten: true },
    sessionId,
  );
}

function resumeTarget(tabId: number, sessionId: string): Promise<unknown> {
  return cdp(tabId, "Runtime.runIfWaitingForDebugger", {}, sessionId).catch(() => {});
}

async function attachChildSession(
  tabId: number,
  runtime: TabRuntime,
  sessionId: string,
  targetId: string,
  url: string,
  parentSessionId?: string,
  waiting = false,
): Promise<void> {
  const info: ChildSessionInfo = {
    sessionId,
    targetId,
    url,
    mainFrameId: targetId || undefined,
    ...(parentSessionId ? { parentSessionId } : {}),
    navEpoch: runtime.navEpoch,
    ready: false,
  };
  const task = (async () => {
    try {
      if (waiting || runtime.routes.length > 0) {
        try {
          await syncFetchIn(tabId, runtime, sessionId);
          await autoAttachFrames(tabId, runtime, sessionId);
        } finally {
          if (waiting) await resumeTarget(tabId, sessionId);
        }
      }
      await cdp(tabId, "Page.enable", {}, sessionId);
      const tree = await cdp(tabId, "Page.getFrameTree", {}, sessionId).catch(() => ({}) as Record<string, unknown>);
      const frame = isObject(tree.frameTree) && isObject(tree.frameTree.frame) ? tree.frameTree.frame : undefined;
      if (frame && typeof frame.id === "string") info.mainFrameId = frame.id;
      if (frame && typeof frame.url === "string") info.url = frame.url;
      await cdp(tabId, "Runtime.enable", {}, sessionId);
      await cdp(tabId, "DOM.enable", {}, sessionId);
      await cdp(tabId, "Log.enable", {}, sessionId).catch(() => {});
      await cdp(tabId, "Network.enable", {}, sessionId).catch(() => {});
      await autoAttachFrames(tabId, runtime, sessionId).catch(() => {});
      await installTextObserver(tabId, runtime, sessionId);
    } catch {
      // Subframe navigated away or closed while attaching; drop if still registered.
      if (runtime.childSessions.get(sessionId) === info) {
        removeChildSession(runtime, sessionId);
      }
    } finally {
      info.ready = true;
      info.attaching = undefined;
    }
  })();
  info.attaching = task;
  runtime.childSessions.set(sessionId, info);
  await task;
}

function clearContextsForSession(runtime: TabRuntime, sessionKey: string): void {
  const prefix = `${sessionKey}:`;
  for (const key of [...runtime.defaultContexts.keys()]) {
    if (key.startsWith(prefix)) runtime.defaultContexts.delete(key);
  }
  for (const key of [...runtime.contextFrames.keys()]) {
    if (key.startsWith(prefix)) runtime.contextFrames.delete(key);
  }
}

function removeChildSession(runtime: TabRuntime, sessionId: string, visited = new Set<string>()): void {
  if (visited.has(sessionId)) return;
  visited.add(sessionId);
  for (const [sid, info] of [...runtime.childSessions.entries()]) {
    if (info.parentSessionId === sessionId) removeChildSession(runtime, sid, visited);
  }
  const removed = runtime.childSessions.get(sessionId);
  runtime.childSessions.delete(sessionId);
  clearContextsForSession(runtime, sessionId);
  if (removed?.mainFrameId) runtime.refDocs.delete(removed.mainFrameId);
}

function removeChildSessionsOfParent(runtime: TabRuntime, parentSessionId: string): void {
  for (const [sid, info] of [...runtime.childSessions.entries()]) {
    if (info.parentSessionId === parentSessionId) removeChildSession(runtime, sid);
  }
}

function clearStaleChildSessions(runtime: TabRuntime, beforeEpoch: number): void {
  for (const [sid, info] of [...runtime.childSessions.entries()]) {
    if (info.navEpoch < beforeEpoch && info.ready) {
      removeChildSession(runtime, sid);
    }
  }
}

function syncChromeDownload(item: chrome.downloads.DownloadItem): void {
  const started = Date.parse(item.startTime);
  for (const runtime of runtimes.values()) {
    for (const record of runtime.downloads) {
      const matchesId = record.downloadId === item.id;
      const matchesUrl = record.downloadId === undefined && (record.url === item.url || record.url === item.finalUrl) &&
        Number.isFinite(started) && Math.abs(started - record.startedAt) <= 15_000;
      if (!matchesId && !matchesUrl) continue;
      record.downloadId = item.id;
      record.filename = item.filename || record.filename;
      record.state = item.state === "complete" ? "complete" : item.state === "interrupted" ? "interrupted" : "in_progress";
      record.bytesReceived = item.bytesReceived;
      record.totalBytes = item.totalBytes;
      record.exists = item.exists;
      record.error = item.error;
    }
  }
}

chrome.downloads.onCreated.addListener((item) => syncChromeDownload(item));
chrome.downloads.onChanged.addListener((delta) => {
  const known = [...runtimes.values()].some((runtime) => runtime.downloads.some((record) => record.downloadId === delta.id));
  if (!known) return;
  void chrome.downloads.search({ id: delta.id }).then((items) => {
    if (items[0]) syncChromeDownload(items[0]);
  });
});

chrome.debugger.onEvent.addListener((source, method, params) => {
  const tabId = source.tabId;
  if (typeof tabId !== "number") return;
  const runtime = runtimes.get(tabId);
  const grant = grants.get(tabId);
  const data = isObject(params) ? params : {};
  const waiting = method === "Target.attachedToTarget" && data.waitingForDebugger === true;
  if (!runtime || (!grant && !opening.has(tabId))) {
    // Nobody will set this target up, but it must not stay frozen.
    if (waiting && typeof data.sessionId === "string") void resumeTarget(tabId, data.sessionId);
    return;
  }
  const sessionId = typeof (source as DebuggeeTarget).sessionId === "string"
    ? (source as DebuggeeTarget).sessionId
    : undefined;
  const sessionKey = sessionId ?? "";

  if (method === "Target.attachedToTarget") {
    const childSid = typeof data.sessionId === "string" ? data.sessionId : "";
    const targetInfo = isObject(data.targetInfo) ? data.targetInfo : {};
    if (childSid && targetInfo.type === "iframe") {
      const targetId = typeof targetInfo.targetId === "string" ? targetInfo.targetId : "";
      const url = typeof targetInfo.url === "string" ? targetInfo.url : "";
      void attachChildSession(tabId, runtime, childSid, targetId, url, sessionId, waiting);
    } else if (childSid && waiting) {
      void resumeTarget(tabId, childSid);
    }
    return;
  }
  if (method === "Target.detachedFromTarget") {
    const childSid = typeof data.sessionId === "string" ? data.sessionId : "";
    if (childSid) removeChildSession(runtime, childSid);
    return;
  }
  if (method === "Runtime.executionContextCreated") {
    const ctx = isObject(data.context) ? data.context : {};
    const aux = isObject(ctx.auxData) ? ctx.auxData : {};
    if (typeof aux.frameId === "string" && typeof ctx.id === "number") {
      runtime.contextFrames.set(`${sessionKey}:${ctx.id}`, aux.frameId);
      if (aux.isDefault === true) {
        runtime.defaultContexts.set(`${sessionKey}:${aux.frameId}`, ctx.id);
      }
    }
    return;
  }
  if (method === "Runtime.executionContextDestroyed") {
    const destroyedId = typeof data.executionContextId === "number" ? data.executionContextId : -1;
    const prefix = `${sessionKey}:`;
    runtime.contextFrames.delete(`${sessionKey}:${destroyedId}`);
    for (const [key, id] of [...runtime.defaultContexts.entries()]) {
      if (key.startsWith(prefix) && id === destroyedId) runtime.defaultContexts.delete(key);
    }
    return;
  }
  if (method === "Runtime.executionContextsCleared") {
    clearContextsForSession(runtime, sessionKey);
    return;
  }
  if (method === "Runtime.bindingCalled") {
    if (data.name === "__strataTextEvent" && typeof data.payload === "string") {
      try {
        const parsed = JSON.parse(data.payload) as { kind?: unknown; text?: unknown; ts?: unknown };
        const kind =
          parsed.kind === "alert" || parsed.kind === "aria-live" || parsed.kind === "dialog" ? parsed.kind : "toast";
        const text = typeof parsed.text === "string" ? parsed.text : "";
        const ts = typeof parsed.ts === "number" && Number.isFinite(parsed.ts) ? parsed.ts : Date.now();
        const execCtxId = typeof data.executionContextId === "number" ? data.executionContextId : undefined;
        pushTextEvent(runtime, kind, text, frameAliasForContext(runtime, sessionId, execCtxId), ts);
      } catch {}
    }
    return;
  }

  if (method === "Fetch.requestPaused") {
    void onRequestPaused(tabId, runtime, data, sessionId);
    return;
  }
  if (method === "Tracing.tracingComplete") {
    const done = runtime.traceDone;
    runtime.traceDone = undefined;
    runtime.tracing = undefined;
    done?.(typeof data.stream === "string" ? data.stream : undefined);
    return;
  }
  if (method === "Page.frameDetached") {
    // A cross-site OOPIF process swap fires Page.frameDetached with
    // reason="swap" on the parent session right after Target.attachedToTarget
    // hands the frame to its new child session. Never treat a swap as removal.
    if (data.reason !== "remove") return;
    const detachedFrameId = typeof data.frameId === "string" ? data.frameId : "";
    if (detachedFrameId) {
      runtime.refDocs.delete(detachedFrameId);
      for (const [sid, info] of [...runtime.childSessions.entries()]) {
        if (info.mainFrameId === detachedFrameId || info.targetId === detachedFrameId) {
          removeChildSession(runtime, sid);
        }
      }
    }
    return;
  }
  if (method === "Page.frameNavigated") {
    const frame = isObject(data.frame) ? data.frame : undefined;
    if (!frame) return;
    if (typeof frame.id === "string") runtime.refDocs.delete(frame.id);
    if (sessionId !== undefined) {
      const child = runtime.childSessions.get(sessionId);
      if (child && frame.parentId === undefined) {
        if (typeof frame.id === "string") child.mainFrameId = frame.id;
        if (typeof frame.url === "string") child.url = frame.url;
        removeChildSessionsOfParent(runtime, sessionId);
      }
      return;
    }
    if (frame.parentId !== undefined) return;
    runtime.navEpoch += 1;
    runtime.refDocs.clear();
    clearStaleChildSessions(runtime, runtime.navEpoch);
    if (typeof frame.id === "string") runtime.mainFrameId = frame.id;
    // Drop stale subframe execution contexts from the previous top document.
    for (const key of [...runtime.defaultContexts.keys()]) {
      if (key.startsWith(":") && key !== `:${runtime.mainFrameId ?? ""}`) {
        runtime.defaultContexts.delete(key);
      }
    }
    for (const [key, fid] of [...runtime.contextFrames.entries()]) {
      if (key.startsWith(":") && fid !== runtime.mainFrameId) {
        runtime.contextFrames.delete(key);
      }
    }
    if (typeof frame.url === "string") {
      onMainFrameNavigated(tabId, frame.url, typeof frame.unreachableUrl === "string" ? frame.unreachableUrl : undefined);
    }
    return;
  }
  if (method === "Page.javascriptDialogOpening") {
    // A JS dialog freezes the page and would hang every later action. By
    // default cancel it (never accept on the model's behalf); an action that
    // armed a one-shot plan gets the accept/dismiss it asked for.
    const type = typeof data.type === "string" ? data.type : "alert";
    const message = typeof data.message === "string" ? data.message : "JavaScript dialog";
    const defaultPrompt = typeof data.defaultPrompt === "string" ? data.defaultPrompt : "";
    const leaving = runtime.leaving;
    if (type === "beforeunload" && leaving) {
      if (!leaving.discardUnsaved) leaving.onBlocked();
      void cdp(tabId, "Page.handleJavaScriptDialog", { accept: leaving.discardUnsaved }).catch(() => {});
      return;
    }
    const plan = runtime.dialogPlan;
    runtime.dialogPlan = undefined;
    const accept = plan?.action === "accept";
    const promptText = accept && type === "prompt" && plan?.promptText !== undefined ? plan.promptText : undefined;
    runtime.lastDialog = {
      type,
      message,
      accepted: accept,
      ...(promptText !== undefined ? { prompt_text: promptText } : {}),
      ...(defaultPrompt ? { default_prompt: defaultPrompt } : {}),
    };
    if (!plan) runtime.dialog = message;
    pushTextEvent(runtime, "dialog", `[${type}] ${message}`, frameAliasForSession(runtime, sessionId));
    void cdp(tabId, "Page.handleJavaScriptDialog", {
      accept,
      ...(promptText !== undefined ? { promptText } : {}),
    }).catch(() => {});
    return;
  }
  if (method === "Runtime.consoleAPICalled") {
    const level = typeof data.type === "string" ? data.type : "log";
    const args = Array.isArray(data.args) ? data.args : [];
    const execCtxId = typeof data.executionContextId === "number" ? data.executionContextId : undefined;
    pushConsole(runtime, level, args.map(argumentText).join(" "), frameAliasForContext(runtime, sessionId, execCtxId));
    return;
  }
  if (method === "Runtime.exceptionThrown") {
    const details = isObject(data.exceptionDetails) ? data.exceptionDetails : {};
    const exception = isObject(details.exception) ? details.exception : {};
    const text =
      typeof exception.description === "string"
        ? exception.description
        : typeof details.text === "string"
          ? details.text
          : "Uncaught exception";
    const execCtxId = typeof details.executionContextId === "number" ? details.executionContextId : undefined;
    pushConsole(runtime, "error", text, frameAliasForContext(runtime, sessionId, execCtxId));
    return;
  }
  if (method === "Log.entryAdded") {
    const entry = isObject(data.entry) ? data.entry : {};
    const level = entry.level === "warning" ? "warning" : typeof entry.level === "string" ? entry.level : "info";
    pushConsole(
      runtime,
      level === "verbose" ? "debug" : level,
      typeof entry.text === "string" ? entry.text : "",
      frameAliasForSession(runtime, sessionId),
    );
    return;
  }
  if (method === "Page.downloadWillBegin") {
    const guid = typeof data.guid === "string" ? data.guid : "";
    const url = typeof data.url === "string" ? data.url : "";
    const activeUntil = actingUntil.get(tabId) ?? 0;
    if (!guid || !url || activeUntil < Date.now()) return;
    const record: DownloadRecord = {
      id: `d_${guid}`,
      guid,
      url,
      startedAt: Date.now(),
      state: "in_progress",
      bytesReceived: 0,
      totalBytes: -1,
    };
    runtime.downloads.push(record);
    if (runtime.downloads.length > 20) runtime.downloads.shift();
    void chrome.downloads.search({ url }).then((items) => {
      for (const item of items.slice(-5)) syncChromeDownload(item);
    }).catch(() => {});
    return;
  }
  if (method === "Page.downloadProgress") {
    const guid = typeof data.guid === "string" ? data.guid : "";
    const record = runtime.downloads.find((item) => item.guid === guid);
    if (!record) return;
    if (data.state === "completed") record.state = "complete";
    else if (data.state === "canceled") record.state = "interrupted";
    else record.state = "in_progress";
    if (typeof data.receivedBytes === "number") record.bytesReceived = data.receivedBytes;
    if (typeof data.totalBytes === "number") record.totalBytes = data.totalBytes;
    return;
  }
  if (method === "Network.requestWillBeSent") {
    const id = typeof data.requestId === "string" ? data.requestId : "";
    const request = isObject(data.request) ? data.request : {};
    if (!id || typeof request.url !== "string") return;
    const seq = ++runtime.networkSeq;
    const frameAlias = frameAliasForSession(runtime, sessionId);
    const entry: NetworkEntry = {
      seq,
      requestId: id,
      ...(sessionId ? { sessionId } : {}),
      ...(frameAlias !== "f0" ? { frame: frameAlias } : {}),
      method: typeof request.method === "string" ? request.method : "GET",
      url: request.url,
      type: typeof data.type === "string" ? data.type : "other",
      startedAt: Date.now(),
    };
    const headers = headerRecord(request.headers);
    if (headers) entry.requestHeaders = headers;
    if (typeof request.postData === "string" && request.postData.length > 0) {
      entry.postData =
        request.postData.length > NETWORK_BODY_STORE_LIMIT
          ? request.postData.slice(0, NETWORK_BODY_STORE_LIMIT)
          : request.postData;
      if (request.postData.length > NETWORK_BODY_STORE_LIMIT) entry.postDataTruncated = true;
    }
    if (request.hasPostData === true) entry.hasPostData = true;
    runtime.networkEntries.push(entry);
    if (runtime.networkEntries.length > 250) runtime.networkEntries.shift();
    return;
  }
  if (method === "Network.requestWillBeSentExtraInfo" || method === "Network.responseReceivedExtraInfo") {
    const id = typeof data.requestId === "string" ? data.requestId : "";
    const headers = headerRecord(data.headers);
    if (!id || !headers) return;
    const key = networkKey(id, sessionId);
    const extra = runtime.networkExtras.get(key) ?? {};
    if (method === "Network.requestWillBeSentExtraInfo") extra.request = headers;
    else extra.response = headers;
    runtime.networkExtras.set(key, extra);
    forgetNetworkExtras(runtime);
    return;
  }
  if (method === "Network.responseReceived") {
    const id = typeof data.requestId === "string" ? data.requestId : "";
    const entry = id ? findNetwork(runtime, id, sessionId) : undefined;
    const response = isObject(data.response) ? data.response : {};
    if (entry && typeof response.status === "number") entry.status = response.status;
    if (entry && typeof response.statusText === "string") entry.statusText = response.statusText;
    if (entry && typeof response.mimeType === "string") entry.mimeType = response.mimeType;
    if (entry) {
      const headers = headerRecord(response.headers);
      if (headers) entry.responseHeaders = headers;
    }
    if (
      sessionId === undefined &&
      data.type === "Document" &&
      typeof response.status === "number" &&
      typeof response.url === "string" &&
      (runtime.mainFrameId === undefined || data.frameId === runtime.mainFrameId)
    ) {
      runtime.lastDocument = { url: response.url, status: response.status };
    }
    if (entry && typeof data.type === "string") entry.type = data.type;
    return;
  }
  if (method === "Network.loadingFinished") {
    const id = typeof data.requestId === "string" ? data.requestId : "";
    const entry = id ? findNetwork(runtime, id, sessionId) : undefined;
    if (entry) {
      entry.durationMs = Date.now() - entry.startedAt;
      const encoded = typeof data.encodedDataLength === "number" ? data.encodedDataLength : 0;
      if (encoded <= RESPONSE_CACHE_ITEM_MAX) {
        void cacheResponseBody(tabId, runtime, entry, sessionId);
      }
    }
    return;
  }
  if (method === "Network.loadingFailed") {
    const id = typeof data.requestId === "string" ? data.requestId : "";
    const entry = id ? findNetwork(runtime, id, sessionId) : undefined;
    if (entry) {
      entry.durationMs = Date.now() - entry.startedAt;
      entry.failed = typeof data.errorText === "string" ? data.errorText : "failed";
    }
  }
});

chrome.debugger.onDetach.addListener((source, reason) => {
  const tabId = source.tabId;
  if (typeof tabId !== "number") return;
  // We delete the runtime before detaching on purpose, so a detach we asked
  // for is not reported as something Chrome did to the reader.
  const runtime = runtimes.get(tabId);
  if (!runtime) return;
  runtimes.delete(tabId);
  runtime.traceDone?.(undefined);
  const grant = grants.get(tabId);
  if (!grant) return;
  const raw: string = reason;
  const readable =
    raw === "replaced_with_devtools"
      ? t("Chrome 开发者工具占用了调试器", "DevTools took the debugger")
      : raw === "target_closed"
        ? t("标签页已关闭", "the tab was closed")
        : raw === "canceled_by_user"
          ? t("用户取消了 Chrome 的调试提示", "the user canceled Chrome's debugging prompt")
          : raw;
  sendEvent({ type: "detached", tabId, reason: readable, code: raw });
});

// ---------------------------------------------------------------------------
// Bridge → extension page commands
// ---------------------------------------------------------------------------

/**
 * The grant a command may run under. A paused page (it left the web) can
 * still be navigated back — that is the way out, so it must stay open.
 */
function needGrant(tabId: number, allowPaused = false, allowBlocked = false): WireGrant {
  const grant = grants.get(tabId);
  if (!grant) throw new PageError("NO_GRANT", t("这个页面没有授权给 Agent。", "Agent has no grant for this page."));
  if (isLocallyStopped(grant)) throw new PageError("STOPPED", t("用户已停止这个页面的自动化。", "The reader stopped automation for this page."));
  if (grant.status === "active" || (allowPaused && grant.status === "paused") || (allowBlocked && grant.status === "blocked")) {
    return grant;
  }
  throw new PageError("PAUSED", grant.reason ?? t("这个页面已暂停。", "This page is paused."));
}

/**
 * Re-check a grant inside a long wait. Every state frame rebuilds the grant
 * map with new objects (a navigation or another tab's title is enough), so the
 * grant is the same one when its id is, not when the object is.
 */
function assertStillGranted(grant: WireGrant): void {
  if (grants.get(grant.tabId)?.id !== grant.id) {
    throw new PageError("STOPPED", t("用户已停止这个页面的自动化。", "The reader stopped automation for this page."));
  }
  needGrant(grant.tabId);
}

/** Chrome's own errors for a document that is being replaced while a read is running. */
function isMidNavigationError(error: unknown): boolean {
  return /Inspected target navigated or closed|Cannot find (default execution )?context|Execution context was destroyed|Promise was collected|Session with given id not found/i.test(
    chromeError(error),
  );
}

async function requireAttached(tabId: number): Promise<TabRuntime> {
  let runtime = runtimes.get(tabId);
  if (!runtime?.attached) {
    // The grant may have arrived a moment before the state-driven attach did.
    // Attaching here turns that race into a slightly slower call instead of a
    // spurious "try again".
    await attachTab(tabId);
    runtime = runtimes.get(tabId);
  }
  if (!runtime?.attached) throw new PageError("NOT_ATTACHED", t("Chrome 尚未附着到此页面，请稍后重试。", "Chrome is not attached to this page yet; try again."));
  return runtime;
}

function checkRefDoc(runtime: TabRuntime, frameId: string, doc: unknown): void {
  const expected = runtime.refDocs.get(frameId);
  if (!expected || typeof doc !== "string" || doc !== expected) {
    throw new PageError("STALE_REF", t("元素引用已过期，请重新调用 browser_snapshot_page。", "The element reference is stale. Take a fresh browser_snapshot_page."));
  }
}

const MIME_BY_EXT: Record<string, string> = {
  ".txt": "text/plain",
  ".csv": "text/csv",
  ".tsv": "text/tab-separated-values",
  ".md": "text/markdown",
  ".html": "text/html",
  ".htm": "text/html",
  ".css": "text/css",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".ts": "text/typescript",
  ".json": "application/json",
  ".xml": "application/xml",
  ".pdf": "application/pdf",
  ".zip": "application/zip",
  ".gz": "application/gzip",
  ".tar": "application/x-tar",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".bmp": "image/bmp",
  ".ico": "image/x-icon",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xls": "application/vnd.ms-excel",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".ppt": "application/vnd.ms-powerpoint",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};

function matchesAccept(filePath: string, acceptRaw: string): boolean {
  const tokens = acceptRaw
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (tokens.length === 0) return true;
  const base = filePath.split(/[/\\]/).pop()?.toLowerCase() ?? "";
  const dot = base.lastIndexOf(".");
  const ext = dot >= 0 ? base.slice(dot) : "";
  const mime = ext ? MIME_BY_EXT[ext] : undefined;
  for (const token of tokens) {
    if (token === "*" || token === "*/*") return true;
    if (token.startsWith(".")) {
      if (ext === token) return true;
    } else if (token.endsWith("/*")) {
      const prefix = token.slice(0, -1);
      if (mime && mime.startsWith(prefix)) return true;
    } else if (mime && mime === token) {
      return true;
    }
  }
  // If we don't know the extension's MIME type and the rule only specifies MIME
  // types (no `.ext` tokens), avoid false-rejecting obscure corporate formats.
  if (!mime && tokens.every((t) => !t.startsWith("."))) return true;
  return false;
}

/**
 * Attach or clear files on an `<input type="file">` handle and verify via DOM read-back.
 *
 * Chrome's `DOM.setFileInputFiles({ files: [] })` does not reliably clear an
 * already-populated input (nor emit input/change), so an empty list explicitly
 * clears `input.value` + `DataTransfer` in page context and verifies `files.length === 0`.
 */
async function applyFileInput(
  tabId: number,
  frame: ResolvedFrame,
  objectId: string,
  files: string[],
): Promise<Array<{ name?: string; size?: number; type?: string }>> {
  if (files.length === 0) {
    await cdp(
      tabId,
      "Runtime.callFunctionOn",
      {
        objectId,
        returnByValue: true,
        functionDeclaration: `function() {
          this.value = "";
          if (this.files && this.files.length > 0 && typeof DataTransfer !== "undefined") {
            try { this.files = new DataTransfer().files; } catch {}
          }
          this.dispatchEvent(new Event("input", { bubbles: true }));
          this.dispatchEvent(new Event("change", { bubbles: true }));
        }`,
      },
      frame.sessionId,
    );
  } else {
    await cdp(tabId, "DOM.setFileInputFiles", { objectId, files }, frame.sessionId);
  }
  const readBack = await cdp(
    tabId,
    "Runtime.callFunctionOn",
    {
      objectId,
      returnByValue: true,
      functionDeclaration: `function() {
        const list = this.files ? Array.from(this.files) : [];
        return list.map((f) => ({ name: f.name, size: f.size, type: f.type }));
      }`,
    },
    frame.sessionId,
  );
  const attached =
    isObject(readBack.result) && Array.isArray(readBack.result.value)
      ? (readBack.result.value as Array<{ name?: string; size?: number; type?: string }>)
      : [];
  if (files.length === 0 && attached.length > 0) {
    throw new PageError("CLEAR_FAILED", "Chrome did not clear the file input; files are still attached");
  }
  if (files.length > 0 && attached.length === 0) {
    throw new PageError("UPLOAD_FAILED", "Chrome did not attach the file(s); check file permissions and path");
  }
  return attached;
}

/**
 * Enumerate every frame in the tab (top frame, same-origin subframes, and
 * cross-origin OOPIF child sessions). Assigns stable `f0` / `f1` / ... aliases.
 */
async function listFrames(tabId: number, runtime: TabRuntime): Promise<ResolvedFrame[]> {
  interface RawFrame {
    frameId: string;
    parentFrameId?: string;
    url: string;
    name: string;
    sessionId?: string;
    isSessionRoot: boolean;
  }
  const byId = new Map<string, RawFrame>();
  const order: string[] = [];

  const recordTree = (node: unknown, sessionId: string | undefined, isRoot: boolean, fallbackParentId?: string) => {
    if (!isObject(node) || !isObject(node.frame)) return;
    const f = node.frame;
    const frameId = typeof f.id === "string" ? f.id : "";
    if (!frameId) return;
    const parentFrameId =
      typeof f.parentId === "string" && f.parentId
        ? f.parentId
        : fallbackParentId;
    const url = typeof f.url === "string" ? f.url : "";
    const name = typeof f.name === "string" ? f.name : "";
    const existing = byId.get(frameId);
    if (!existing) {
      order.push(frameId);
      byId.set(frameId, { frameId, parentFrameId, url, name, sessionId, isSessionRoot: isRoot });
    } else {
      // Child session takes ownership of its own OOPIF root/subframes while
      // preserving the parent link reported by the outer session's frame tree.
      if (sessionId !== undefined) {
        existing.sessionId = sessionId;
        existing.isSessionRoot = isRoot;
      }
      if (!existing.parentFrameId && parentFrameId) existing.parentFrameId = parentFrameId;
      if (url) existing.url = url;
      if (name) existing.name = name;
    }
    if (Array.isArray(node.childFrames)) {
      for (const child of node.childFrames) {
        recordTree(child, sessionId, false, frameId);
      }
    }
  };

  const topTree = await cdp(tabId, "Page.getFrameTree").catch(() => ({}) as Record<string, unknown>);
  if (isObject(topTree.frameTree)) {
    recordTree(topTree.frameTree, undefined, true);
  }
  // Briefly await any in-flight child session attaches so a concurrent
  // listFrames call neither misses nor prunes a newly-swapped OOPIF.
  const pendingAttaches = [...runtime.childSessions.values()]
    .map((info) => info.attaching)
    .filter((p): p is Promise<void> => p !== undefined);
  if (pendingAttaches.length > 0) {
    await Promise.race([Promise.allSettled(pendingAttaches), sleep(500)]);
  }
  const deadSessions: string[] = [];
  for (const [sid, info] of [...runtime.childSessions.entries()]) {
    const childTree = await cdp(tabId, "Page.getFrameTree", {}, sid).catch(() => undefined);
    if (childTree && isObject(childTree.frameTree)) {
      recordTree(childTree.frameTree, sid, true);
    } else if (info.ready) {
      // Never synthesize a ghost frame from cached metadata when a ready child
      // session is dead or detached — prune it instead. Keep still-attaching
      // sessions for the next round.
      deadSessions.push(sid);
    }
  }
  for (const sid of deadSessions) removeChildSession(runtime, sid);

  if (order.length === 0) {
    const fallbackId = runtime.mainFrameId ?? "main";
    return [
      {
        alias: "f0",
        frameId: fallbackId,
        url: "",
        name: "",
        crossOrigin: false,
        sessionId: undefined,
        isSessionRoot: true,
      },
    ];
  }

  const mainId = order.find((id) => !byId.get(id)?.parentFrameId && byId.get(id)?.sessionId === undefined) ?? order[0]!;
  runtime.mainFrameId = mainId;
  const mainOrigin = originOf(byId.get(mainId)?.url ?? "");

  // Only include frames whose parent chain reaches mainId; drop any detached
  // or stale OOPIF sessions from a prior document and prune them.
  const reachable = new Set<string>([mainId]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const id of order) {
      if (reachable.has(id)) continue;
      const parentId = byId.get(id)?.parentFrameId;
      if (parentId && reachable.has(parentId)) {
        reachable.add(id);
        grew = true;
      }
    }
  }
  const liveSessions = new Set<string>();
  for (const id of reachable) {
    const sid = byId.get(id)?.sessionId;
    if (sid) liveSessions.add(sid);
  }
  for (const [sid, info] of [...runtime.childSessions.entries()]) {
    if (!liveSessions.has(sid) && info.ready) removeChildSession(runtime, sid);
  }

  const aliasOf = (frameId: string): string => aliasForFrameId(runtime, frameId);

  // Keep f0 first, followed by remaining reachable frames in tree order.
  const orderedIds = [mainId, ...order.filter((id) => id !== mainId && reachable.has(id))];
  return orderedIds.map((id) => {
    const raw = byId.get(id)!;
    const alias = aliasOf(id);
    const parentAlias = raw.parentFrameId ? aliasOf(raw.parentFrameId) : undefined;
    const fOrigin = originOf(raw.url);
    const crossOrigin =
      id !== mainId &&
      (raw.sessionId !== undefined || (fOrigin !== undefined && mainOrigin !== undefined && fOrigin !== mainOrigin));
    return {
      alias,
      frameId: raw.frameId,
      ...(raw.parentFrameId ? { parentFrameId: raw.parentFrameId } : {}),
      ...(parentAlias ? { parentAlias } : {}),
      url: raw.url,
      name: raw.name,
      crossOrigin,
      sessionId: raw.sessionId,
      isSessionRoot: raw.isSessionRoot,
    };
  });
}

async function resolveTargetFrame(
  tabId: number,
  runtime: TabRuntime,
  frameParam: unknown,
  refParam?: unknown,
): Promise<{ frame: ResolvedFrame; all: ResolvedFrame[] }> {
  const all = await listFrames(tabId, runtime);
  const refParsed = typeof refParam === "string" ? parseElementRef(refParam) : undefined;
  const specRaw = typeof frameParam === "string" && frameParam.trim() ? frameParam.trim() : undefined;

  const findBySpec = (spec: string): ResolvedFrame => {
    const lower = spec.toLowerCase();
    const byAlias = all.find((f) => f.alias.toLowerCase() === lower);
    if (byAlias) return byAlias;
    const byId = all.find((f) => f.frameId === spec);
    if (byId) return byId;
    const byName = all.filter((f) => f.name && f.name === spec);
    if (byName.length === 1) return byName[0]!;
    const byUrl = all.filter((f) => f.url.toLowerCase().includes(lower));
    if (byUrl.length === 1) return byUrl[0]!;
    if (byUrl.length > 1) {
      const choices = byUrl.map((f) => `${f.alias} (${f.url})`).join(", ");
      throw new PageError("AMBIGUOUS_FRAME", `frame "${spec}" matches multiple frames: ${choices}. Pass an exact alias from browser_list_frames.`);
    }
    throw new PageError("NO_SUCH_FRAME", `no frame matches "${spec}". Call browser_list_frames to list available frames.`);
  };

  if (specRaw && refParsed?.frameAlias) {
    const explicit = findBySpec(specRaw);
    const fromRef = findBySpec(refParsed.frameAlias);
    if (explicit.frameId !== fromRef.frameId) {
      throw new PageError(
        "BAD_FRAME",
        `frame "${specRaw}" (${explicit.alias}) conflicts with ref ${refParsed.ref} (belongs to ${fromRef.alias}).`,
      );
    }
    return { frame: explicit, all };
  }
  if (specRaw) return { frame: findBySpec(specRaw), all };
  if (refParsed?.frameAlias) return { frame: findBySpec(refParsed.frameAlias), all };
  return { frame: all[0]!, all };
}

/** Resolve the default JS executionContextId for a non-root subframe inside a session. */
async function resolveContextId(
  tabId: number,
  runtime: TabRuntime,
  frame: ResolvedFrame,
): Promise<number | undefined> {
  if (frame.isSessionRoot) return undefined;
  const key = `${frame.sessionId ?? ""}:${frame.frameId}`;
  const existing = runtime.defaultContexts.get(key);
  if (existing !== undefined) return existing;
  // Wait briefly for an in-flight executionContextCreated event.
  for (let i = 0; i < 6; i++) {
    await sleep(25);
    const hit = runtime.defaultContexts.get(key);
    if (hit !== undefined) return hit;
  }
  // Ask Chrome to replay executionContextCreated for existing frames on this session.
  await cdp(tabId, "Runtime.disable", {}, frame.sessionId).catch(() => {});
  await cdp(tabId, "Runtime.enable", {}, frame.sessionId).catch(() => {});
  for (let i = 0; i < 10; i++) {
    await sleep(25);
    const hit = runtime.defaultContexts.get(key);
    if (hit !== undefined) return hit;
  }
  throw new PageError(
    "FRAME_CONTEXT_MISSING",
    `could not find execution context for frame ${frame.alias} (${frame.url || frame.frameId})`,
  );
}

async function evaluateInFrame(
  tabId: number,
  runtime: TabRuntime,
  frame: ResolvedFrame,
  expression: string,
): Promise<unknown> {
  const contextId = await resolveContextId(tabId, runtime, frame);
  return evaluate(tabId, expression, frame.sessionId, contextId);
}

let offscreenQueue: Promise<unknown> = Promise.resolve();

/** Clean HTML for a paste in the offscreen document, which is open only for the call. */
function cleanForPaste(html: string, baseUrl: string): Promise<CleanHtml> {
  const run = async (): Promise<CleanHtml> => {
    await chrome.offscreen
      .createDocument({
        url: "offscreen.html",
        reasons: ["DOM_PARSER" as chrome.offscreen.Reason],
        justification: "Remove scripts and unsafe links from HTML before it is pasted into an editor.",
      })
      .catch((error) => {
        // Left over from a service worker that Chrome suspended mid-call.
        if (!/single offscreen/i.test(chromeError(error))) throw error;
      });
    try {
      const reply: unknown = await chrome.runtime.sendMessage({ type: "clean-html", html, baseUrl });
      if (!isObject(reply) || reply.ok !== true || typeof reply.safe !== "string" || typeof reply.plain !== "string") {
        throw new PageError("BAD_HTML", isObject(reply) && typeof reply.error === "string" ? reply.error : "the HTML could not be cleaned");
      }
      return { safe: reply.safe, plain: reply.plain };
    } finally {
      await chrome.offscreen.closeDocument().catch(() => {});
    }
  };
  const next = offscreenQueue.then(run);
  offscreenQueue = next.catch(() => {});
  return next;
}

function readClipboardSecret(): Promise<string> {
  const run = async (): Promise<string> => {
    const helper = await chrome.windows.create({
      url: chrome.runtime.getURL("offscreen.html"),
      type: "popup",
      focused: true,
      width: 240,
      height: 120,
    });
    if (!helper || typeof helper.id !== "number") throw new PageError("CLIPBOARD_READ", "Chrome could not open the focused clipboard helper window.");
    try {
      let reply: unknown;
      for (let attempt = 0; attempt < 30; attempt++) {
        reply = await chrome.runtime.sendMessage({ type: "read-clipboard" }).catch(() => undefined);
        if (isObject(reply) && reply.ok === true) break;
        if (isObject(reply) && typeof reply.error === "string" && !/not focused/i.test(reply.error)) break;
        await sleep(50);
      }
      if (!isObject(reply) || reply.ok !== true || typeof reply.text !== "string") {
        const reason = isObject(reply) && typeof reply.error === "string" ? `: ${reply.error.slice(0, 300)}` : "";
        throw new PageError("CLIPBOARD_READ", `Chrome did not allow clipboard reading; check the extension permission and try again after approval${reason}`);
      }
      if (!reply.text) throw new PageError("CLIPBOARD_EMPTY", "The clipboard contains no text to paste.");
      if (reply.text.length > 100_000) throw new PageError("CLIPBOARD_TOO_LARGE", "Clipboard text is limited to 100000 characters.");
      return reply.text;
    } finally {
      if (typeof helper.id === "number") await chrome.windows.remove(helper.id).catch(() => {});
    }
  };
  const next = offscreenQueue.then(run);
  offscreenQueue = next.catch(() => {});
  return next;
}

/**
 * Compute a frame's content-box rectangle in top-level viewport CSS pixels by
 * walking its ancestor iframe elements (`DOM.getFrameOwner` -> `getBoundingClientRect`).
 */
async function frameViewportRect(
  tabId: number,
  runtime: TabRuntime,
  frame: ResolvedFrame,
  all: ResolvedFrame[],
  scrollOwner = true,
): Promise<{ x: number; y: number; w: number; h: number }> {
  if (frame.alias === "f0") {
    const size = (await evaluate(tabId, "({ w: innerWidth, h: innerHeight })")) as { w?: number; h?: number } | undefined;
    return { x: 0, y: 0, w: size?.w ?? 800, h: size?.h ?? 600 };
  }
  const byId = new Map(all.map((f) => [f.frameId, f] as const));
  const chain: ResolvedFrame[] = [];
  let cursor: ResolvedFrame | undefined = frame;
  while (cursor && cursor.alias !== "f0") {
    chain.unshift(cursor);
    cursor = cursor.parentFrameId ? byId.get(cursor.parentFrameId) : undefined;
  }
  let x = 0;
  let y = 0;
  let w = 0;
  let h = 0;
  for (const child of chain) {
    const parent = child.parentFrameId ? byId.get(child.parentFrameId) : all[0];
    if (!parent) break;
    const owner = await cdp(tabId, "DOM.getFrameOwner", { frameId: child.frameId }, parent.sessionId);
    const backendNodeId = typeof owner.backendNodeId === "number" ? owner.backendNodeId : undefined;
    if (backendNodeId === undefined) {
      throw new PageError("FRAME_OFFSET_FAILED", `could not locate iframe element for ${child.alias}`);
    }
    const resolved = await cdp(tabId, "DOM.resolveNode", { backendNodeId }, parent.sessionId);
    const objectId = isObject(resolved.object) && typeof resolved.object.objectId === "string"
      ? resolved.object.objectId
      : undefined;
    if (!objectId) {
      throw new PageError("FRAME_OFFSET_FAILED", `could not resolve iframe node for ${child.alias}`);
    }
    try {
      const fn = scrollOwner
        ? `function() {
            const r0 = this.getBoundingClientRect();
            if (r0.bottom <= 0 || r0.top >= innerHeight || r0.right <= 0 || r0.left >= innerWidth) {
              this.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "instant" });
            }
            const r = this.getBoundingClientRect();
            const s = getComputedStyle(this);
            const bl = parseFloat(s.borderLeftWidth) || 0;
            const br = parseFloat(s.borderRightWidth) || 0;
            const bt = parseFloat(s.borderTopWidth) || 0;
            const bb = parseFloat(s.borderBottomWidth) || 0;
            const pl = parseFloat(s.paddingLeft) || 0;
            const pr = parseFloat(s.paddingRight) || 0;
            const pt = parseFloat(s.paddingTop) || 0;
            const pb = parseFloat(s.paddingBottom) || 0;
            return { x: r.left + bl + pl, y: r.top + bt + pt, w: Math.max(0, r.width - bl - br - pl - pr), h: Math.max(0, r.height - bt - bb - pt - pb) };
          }`
        : `function() {
            const r = this.getBoundingClientRect();
            const s = getComputedStyle(this);
            const bl = parseFloat(s.borderLeftWidth) || 0;
            const br = parseFloat(s.borderRightWidth) || 0;
            const bt = parseFloat(s.borderTopWidth) || 0;
            const bb = parseFloat(s.borderBottomWidth) || 0;
            const pl = parseFloat(s.paddingLeft) || 0;
            const pr = parseFloat(s.paddingRight) || 0;
            const pt = parseFloat(s.paddingTop) || 0;
            const pb = parseFloat(s.paddingBottom) || 0;
            return { x: r.left + bl + pl, y: r.top + bt + pt, w: Math.max(0, r.width - bl - br - pl - pr), h: Math.max(0, r.height - bt - bb - pt - pb) };
          }`;
      const call = await cdp(
        tabId,
        "Runtime.callFunctionOn",
        { objectId, functionDeclaration: fn, returnByValue: true },
        parent.sessionId,
      );
      const val = isObject(call.result) && isObject(call.result.value) ? call.result.value : undefined;
      if (!val || typeof val.x !== "number" || typeof val.y !== "number") {
        throw new PageError("FRAME_OFFSET_FAILED", `could not measure iframe bounds for ${child.alias}`);
      }
      x += val.x;
      y += val.y;
      w = typeof val.w === "number" ? val.w : w;
      h = typeof val.h === "number" ? val.h : h;
    } finally {
      await cdp(tabId, "Runtime.releaseObject", { objectId }, parent.sessionId).catch(() => {});
    }
  }
  return { x, y, w, h };
}

async function readTabThrottleState(tabId: number): Promise<{ visibilityState: string; active: boolean; throttled: boolean }> {
  const [vis, tab] = await Promise.all([
    evaluate(tabId, "document.visibilityState").catch(() => "visible"),
    chrome.tabs.get(tabId).catch(() => undefined),
  ]);
  const visibilityState = typeof vis === "string" ? vis : "visible";
  const active = tab ? tab.active === true : true;
  return { visibilityState, active, throttled: !active || visibilityState !== "visible" };
}

const KEY_NAMES: Record<string, { key: string; code: string; vk: number; text?: string }> = {
  Enter: { key: "Enter", code: "Enter", vk: 13, text: "\r" },
  Return: { key: "Enter", code: "Enter", vk: 13, text: "\r" },
  Tab: { key: "Tab", code: "Tab", vk: 9 },
  Escape: { key: "Escape", code: "Escape", vk: 27 },
  Esc: { key: "Escape", code: "Escape", vk: 27 },
  Backspace: { key: "Backspace", code: "Backspace", vk: 8 },
  Delete: { key: "Delete", code: "Delete", vk: 46 },
  Insert: { key: "Insert", code: "Insert", vk: 45 },
  ArrowUp: { key: "ArrowUp", code: "ArrowUp", vk: 38 },
  ArrowDown: { key: "ArrowDown", code: "ArrowDown", vk: 40 },
  ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", vk: 37 },
  ArrowRight: { key: "ArrowRight", code: "ArrowRight", vk: 39 },
  Home: { key: "Home", code: "Home", vk: 36 },
  End: { key: "End", code: "End", vk: 35 },
  PageUp: { key: "PageUp", code: "PageUp", vk: 33 },
  PageDown: { key: "PageDown", code: "PageDown", vk: 34 },
  Space: { key: " ", code: "Space", vk: 32, text: " " },
};

const MODIFIER_BITS: Record<string, number> = {
  alt: 1,
  option: 1,
  ctrl: 2,
  control: 2,
  meta: 4,
  cmd: 4,
  command: 4,
  shift: 8,
};

function parseKeyChord(chord: string): { key: string; code: string; vk: number; text?: string; modifiers: number } {
  const parts = chord.split("+").map((part) => part.trim()).filter(Boolean);
  if (parts.length === 0) throw new PageError("BAD_KEY", t("没有指定按键。", "No key was given."));
  let modifiers = 0;
  for (let i = 0; i < parts.length - 1; i++) {
    const bit = MODIFIER_BITS[parts[i]!.toLowerCase()];
    if (bit === undefined) throw new PageError("BAD_KEY", t(`不认识的修饰键：${parts[i]}`, `Unknown modifier: ${parts[i]}`));
    modifiers |= bit;
  }
  const name = parts[parts.length - 1]!;
  const named = KEY_NAMES[name] ?? KEY_NAMES[name.charAt(0).toUpperCase() + name.slice(1)];
  if (named) {
    let text = named.text;
    if (modifiers & (2 | 4 | 1)) text = undefined;
    return { ...named, ...(text !== undefined ? { text } : {}), modifiers };
  }
  if ([...name].length === 1) {
    const ch = name;
    const upper = ch.toUpperCase();
    const letter = /^[a-z]$/i.test(ch);
    const key = modifiers & 8 && letter ? upper : ch;
    const code = letter ? `Key${upper}` : /^[0-9]$/.test(ch) ? `Digit${ch}` : "";
    const text = modifiers & (2 | 4 | 1) ? undefined : key;
    return { key, code, vk: upper.charCodeAt(0), ...(text !== undefined ? { text } : {}), modifiers };
  }
  throw new PageError("BAD_KEY", t(`不认识的按键：${name}`, `Unknown key: ${name}`));
}

const EDITING_COMMANDS = new Set(["selectAll", "copy", "cut", "paste", "undo", "redo"]);

async function pressKey(tabId: number, chord: string, command?: string): Promise<void> {
  const parsed = parseKeyChord(chord);
  if (command !== undefined) {
    if (!EDITING_COMMANDS.has(command)) throw new PageError("BAD_KEY", `Unknown editing command: ${command}`);
    const common = {
      key: parsed.key,
      code: parsed.code,
      windowsVirtualKeyCode: parsed.vk,
      nativeVirtualKeyCode: parsed.vk,
      modifiers: parsed.modifiers,
    };
    await cdp(tabId, "Input.dispatchKeyEvent", { type: "keyDown", ...common, commands: [command] });
    await cdp(tabId, "Input.dispatchKeyEvent", { type: "keyUp", ...common });
    return;
  }
  const common = {
    key: parsed.key,
    code: parsed.code,
    windowsVirtualKeyCode: parsed.vk,
    nativeVirtualKeyCode: parsed.vk,
    modifiers: parsed.modifiers,
  };
  const down: Record<string, unknown> = {
    type: parsed.text !== undefined ? "keyDown" : "rawKeyDown",
    ...common,
    ...(parsed.text !== undefined ? { text: parsed.text, unmodifiedText: parsed.text } : {}),
  };
  await cdp(tabId, "Input.dispatchKeyEvent", down);
  await cdp(tabId, "Input.dispatchKeyEvent", { type: "keyUp", ...common });
}

/**
 * Type text one code point at a time with real key events, so typeahead and
 * chips widgets that listen to keydown/keyup (or debounce per key) behave as
 * if the reader typed. Newlines and tabs become Enter and Tab.
 */
async function typeText(tabId: number, text: string, delayMs: number, signal: AbortSignal): Promise<number> {
  const chars = Array.from(text);
  for (let i = 0; i < chars.length; i++) {
    if (signal.aborted) throw new PageError("ABORTED", t("输入被中断。", "Typing was interrupted."));
    const ch = chars[i]!;
    if (ch === "\r") {
      if (chars[i + 1] === "\n") continue;
      await pressKey(tabId, "Enter");
    } else if (ch === "\n") {
      await pressKey(tabId, "Enter");
    } else if (ch === "\t") {
      await pressKey(tabId, "Tab");
    } else {
      const cp = ch.codePointAt(0) ?? 0;
      const ascii = cp >= 0x20 && cp <= 0x7e;
      const common: Record<string, unknown> = { key: ch };
      if (ch === " ") common.code = "Space";
      else if (ascii && /^[a-z]$/i.test(ch)) common.code = `Key${ch.toUpperCase()}`;
      else if (ascii && /^[0-9]$/.test(ch)) common.code = `Digit${ch}`;
      else common.code = "";
      if (ascii && (cp === 0x20 || /^[a-z0-9]$/i.test(ch))) {
        const vk = cp === 0x20 ? 32 : ch.toUpperCase().charCodeAt(0);
        common.windowsVirtualKeyCode = vk;
        common.nativeVirtualKeyCode = vk;
      }
      await cdp(tabId, "Input.dispatchKeyEvent", {
        type: "keyDown",
        ...common,
        text: ch,
        unmodifiedText: ch,
      });
      await cdp(tabId, "Input.dispatchKeyEvent", { type: "keyUp", ...common });
    }
    if (delayMs > 0 && i < chars.length - 1) await sleepUnlessAborted(delayMs, signal);
  }
  return chars.length;
}

function waitForNav(tabId: number, timeoutMs: number, signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const entry = () => finish(true);
    const onAbort = () => finish(false);
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      navWaiters.get(tabId)?.delete(entry);
      signal.removeEventListener("abort", onAbort);
      resolve(ok);
    };
    let set = navWaiters.get(tabId);
    if (!set) {
      set = new Set();
      navWaiters.set(tabId, set);
    }
    set.add(entry);
    timer = setTimeout(() => finish(false), timeoutMs);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function waitForTabComplete(tabId: number, timeoutMs: number, signal?: AbortSignal): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (signal?.aborted) return;
    try {
      const tab = await chrome.tabs.get(tabId);
      if (tab.status === "complete") return;
    } catch {
      return;
    }
    await sleep(100);
  }
}

async function handleBridgeRequest(frame: RequestFrame): Promise<void> {
  const controller = new AbortController();
  inFlight.set(frame.id, controller);
  const respond = (ok: boolean, value?: unknown, code?: string, message?: string) => {
    const reply: ResponseFrame = ok
      ? { t: "res", id: frame.id, ok: true, value }
      : { t: "res", id: frame.id, ok: false, error: { code: code ?? "page_error", message: message ?? "Chrome could not complete the request" } };
    sendFrame(reply);
  };
  try {
    const value = await runPageMethod(frame.method, isObject(frame.params) ? frame.params : {}, controller.signal);
    respond(true, value);
  } catch (error) {
    if (error instanceof PageError) respond(false, undefined, error.code, error.message);
    else respond(false, undefined, "page_error", chromeError(error));
  } finally {
    inFlight.delete(frame.id);
  }
}

/** A ref (e.g. e3 or f2:e12), a CSS selector, or visible text (when allowText is true). */
function targetFrom(params: Record<string, unknown>, required: boolean, allowText = false): Target | undefined {
  if (typeof params.ref === "string") {
    const parsed = parseElementRef(params.ref);
    if (!parsed) throw new PageError("BAD_REF", "ref must look like e3 or f2:e12");
    return { ref: parsed.ref };
  }
  if (typeof params.selector === "string" && params.selector.trim()) return { selector: params.selector };
  if (allowText && typeof params.text === "string" && params.text.trim()) {
    return { text: params.text.trim(), ...(params.exact === true ? { exact: true } : {}) };
  }
  if (required) {
    throw new PageError(
      "BAD_REQUEST",
      allowText
        ? "give ref (from browser_snapshot_page), selector, or visible text"
        : "give ref (from browser_snapshot_page) or selector",
    );
  }
  return undefined;
}

/** Build a compact, budget-capped accessibility outline via Accessibility.getFullAXTree. */
async function buildAccessibilityTree(tabId: number, frame: ResolvedFrame): Promise<string | undefined> {
  try {
    const res = await cdp(
      tabId,
      "Accessibility.getFullAXTree",
      { depth: 6, ...(frame.isSessionRoot ? {} : { frameId: frame.frameId }) },
      frame.sessionId,
    );
    const nodes = Array.isArray(res.nodes) ? res.nodes.filter(isObject) : [];
    if (nodes.length === 0) return undefined;
    const byId = new Map<string, Record<string, unknown>>();
    for (const node of nodes) {
      if (typeof node.nodeId === "string") byId.set(node.nodeId, node);
    }
    const lines: string[] = [];
    let chars = 0;
    const MAX_CHARS = 12_000;
    const walk = (id: string, depth: number) => {
      if (chars >= MAX_CHARS) return;
      const node = byId.get(id);
      if (!node) return;
      const ignored = node.ignored === true;
      const roleObj = isObject(node.role) ? node.role : {};
      const nameObj = isObject(node.name) ? node.name : {};
      const role = typeof roleObj.value === "string" ? roleObj.value : "";
      const name = typeof nameObj.value === "string" ? nameObj.value.replace(/\s+/g, " ").trim().slice(0, 160) : "";
      const skip = ignored || role === "none" || role === "generic" || role === "InlineTextBox";
      if (!skip && (role || name)) {
        const indent = "  ".repeat(Math.min(depth, 8));
        const line = name ? `${indent}${role}: ${JSON.stringify(name)}` : `${indent}${role}`;
        if (chars + line.length + 1 <= MAX_CHARS) {
          lines.push(line);
          chars += line.length + 1;
        } else {
          chars = MAX_CHARS;
          return;
        }
      }
      const kids = Array.isArray(node.childIds) ? node.childIds : [];
      for (const kid of kids) {
        if (typeof kid === "string") walk(kid, skip ? depth : depth + 1);
        if (chars >= MAX_CHARS) return;
      }
    };
    const rootId = typeof nodes[0]?.nodeId === "string" ? nodes[0].nodeId : undefined;
    if (rootId) walk(rootId, 0);
    if (chars >= MAX_CHARS) lines.push("… (truncated)");
    return lines.length > 0 ? lines.join("\n") : undefined;
  } catch {
    return undefined;
  }
}

function waitBudget(params: Record<string, unknown>): number {
  return Math.min(30_000, Math.max(0, typeof params.timeout_ms === "number" ? Math.floor(params.timeout_ms) : 5000));
}

type Found = { ok?: boolean; why?: string; retry?: boolean; doc?: string } & Record<string, unknown>;

/**
 * Evaluate a target-resolving expression until it reports ok.
 *
 * This is the auto-wait: a selector with no match yet, an element that is
 * hidden, disabled or covered keeps being retried until `budget` runs out,
 * then the last reason is the error. A stale ref fails at once.
 */
async function untilReady(
  tabId: number,
  runtime: TabRuntime,
  frame: ResolvedFrame,
  target: Target,
  expression: () => string,
  budget: number,
  signal: AbortSignal,
  settle?: (found: Found) => Promise<boolean>,
): Promise<Found> {
  if ("ref" in target && !runtime.refDocs.has(frame.frameId)) {
    throw new PageError("STALE_REF", "Take a fresh browser_snapshot_page before using an element ref.");
  }
  const deadline = Date.now() + budget;
  for (;;) {
    if (signal.aborted) throw new PageError("ABORTED", "the action was interrupted");
    const found = (await evaluateInFrame(tabId, runtime, frame, expression()).catch((error) => {
      if (error instanceof PageError && error.code === "PAGE_ERROR") return { ok: false, why: error.message, retry: true };
      throw error;
    })) as Found | undefined;
    if (isObject(found) && found.ok === true) {
      if ("ref" in target) checkRefDoc(runtime, frame.frameId, found.doc);
      if (!settle || (await settle(found))) return found;
    } else {
      const why = isObject(found) && typeof found.why === "string" ? found.why : "the element is not ready";
      const retry = isObject(found) && found.retry === true;
      if (!retry || Date.now() >= deadline) {
        const stale = why.includes("snapshot");
        const hint = "ref" in target ? " Take a fresh browser_snapshot_page." : "";
        const waited = retry && budget > 0 ? ` (waited ${Math.round(budget / 100) / 10} s)` : "";
        throw new PageError(stale ? "STALE_REF" : retry ? "NOT_READY" : "BAD_TARGET", `${why}${waited}.${hint}`);
      }
    }
    if (Date.now() >= deadline) throw new PageError("NOT_READY", "the element did not settle in time");
    await sleep(100);
  }
}

function globToRegExp(glob: string): RegExp {
  const body = glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${body}$`);
}

async function syncFetchIn(tabId: number, runtime: TabRuntime, sessionId?: string): Promise<void> {
  if (runtime.routes.length === 0) {
    await cdp(tabId, "Fetch.disable", {}, sessionId).catch(() => {});
    return;
  }
  await cdp(
    tabId,
    "Fetch.enable",
    { patterns: runtime.routes.map((route) => ({ urlPattern: route.pattern, requestStage: "Request" })) },
    sessionId,
  );
}

/** Apply the tab's routes to its main session and to every cross-origin frame. */
async function syncFetch(tabId: number, runtime: TabRuntime): Promise<void> {
  await syncFetchIn(tabId, runtime);
  if (runtime.routes.length > 0) runtime.domains.add("Fetch");
  else runtime.domains.delete("Fetch");
  await autoAttachFrames(tabId, runtime).catch(() => {});
  await Promise.all(
    [...runtime.childSessions.keys()].map(async (sessionId) => {
      // A frame can go away between the listing and the call.
      await syncFetchIn(tabId, runtime, sessionId).catch(() => {});
      await autoAttachFrames(tabId, runtime, sessionId).catch(() => {});
    }),
  );
}

function publicRoutes(runtime: TabRuntime) {
  return runtime.routes.map((route) => ({
    id: route.id,
    url: route.pattern,
    ...(route.method ? { method: route.method } : {}),
    action: route.action,
    hits: route.hits,
    ...(route.action === "fulfill" ? { status: route.status } : {}),
    ...(route.times !== undefined ? { times: route.times } : {}),
  }));
}

/** A request matched a route's pattern: answer it, fail it, or let it through changed. */
async function onRequestPaused(
  tabId: number,
  runtime: TabRuntime,
  data: Record<string, unknown>,
  sessionId: string | undefined,
): Promise<void> {
  const requestId = typeof data.requestId === "string" ? data.requestId : "";
  if (!requestId) return;
  const request = isObject(data.request) ? data.request : {};
  const url = typeof request.url === "string" ? request.url : "";
  const method = typeof request.method === "string" ? request.method.toUpperCase() : "GET";
  // The newest route wins, as in Playwright.
  const route = [...runtime.routes].reverse().find((entry) => entry.regex.test(url) && (!entry.method || entry.method === method));
  let resync = false;
  try {
    if (!route) {
      await cdp(tabId, "Fetch.continueRequest", { requestId }, sessionId);
      return;
    }
    route.hits += 1;
    if (route.times !== undefined && route.hits >= route.times) {
      runtime.routes = runtime.routes.filter((entry) => entry !== route);
      resync = true;
    }
    if (route.action === "abort") {
      await cdp(tabId, "Fetch.failRequest", { requestId, errorReason: route.errorReason ?? "Failed" }, sessionId);
    } else if (route.action === "fulfill") {
      await cdp(
        tabId,
        "Fetch.fulfillRequest",
        {
          requestId,
          responseCode: route.status,
          responseHeaders: route.headers,
          ...(route.body !== undefined ? { body: route.body } : {}),
        },
        sessionId,
      );
    } else {
      const original = isObject(request.headers) ? (request.headers as Record<string, unknown>) : {};
      const merged = new Map<string, { name: string; value: string }>();
      for (const [name, value] of Object.entries(original)) {
        if (typeof value === "string") merged.set(name.toLowerCase(), { name, value });
      }
      for (const [name, value] of Object.entries(route.requestHeaders ?? {})) merged.set(name.toLowerCase(), { name, value });
      await cdp(tabId, "Fetch.continueRequest", { requestId, headers: [...merged.values()] }, sessionId);
    }
  } catch {
    await cdp(tabId, "Fetch.continueRequest", { requestId }, sessionId).catch(() => {});
  } finally {
    // Re-sync Fetch only after this paused request is answered; Fetch.disable
    // racing with fulfill/fail would cancel the mock and let the request through.
    if (resync) void syncFetch(tabId, runtime).catch(() => {});
  }
}

/** Base64 of a UTF-8 string, for Fetch.fulfillRequest. */
function base64Utf8(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

const TRACE_CATEGORIES = [
  "devtools.timeline",
  "v8.execute",
  "disabled-by-default-devtools.timeline",
  "disabled-by-default-devtools.timeline.frame",
  "toplevel",
  "blink.console",
  "blink.user_timing",
  "latencyInfo",
  "disabled-by-default-devtools.timeline.stack",
  "disabled-by-default-v8.cpu_profiler",
];

/** Arm a one-shot dialog answer for the action that is about to run. */
function armDialog(runtime: TabRuntime, raw: unknown): void {
  runtime.lastDialog = undefined;
  runtime.dialogPlan = undefined;
  if (!isObject(raw)) return;
  const action = raw.action === "accept" || raw.action === "dismiss" ? raw.action : undefined;
  if (!action) return;
  const promptText = typeof raw.prompt_text === "string" ? raw.prompt_text : undefined;
  runtime.dialogPlan = { action, ...(promptText !== undefined ? { promptText } : {}) };
}

/** Take the dialog handled during an action (if any) and clear the plan. */
function finishDialog(runtime: TabRuntime): { dialog?: DialogRecord } {
  runtime.dialogPlan = undefined;
  const dialog = runtime.lastDialog;
  runtime.lastDialog = undefined;
  if (dialog) runtime.dialog = undefined;
  return dialog ? { dialog } : {};
}

function mouseModifiers(raw: unknown): number {
  if (!Array.isArray(raw)) return 0;
  let bits = 0;
  for (const item of raw) {
    if (typeof item === "string") bits |= MODIFIER_BITS[item.toLowerCase()] ?? 0;
  }
  return bits;
}

/**
 * Time limits for one batch fill, below the 55 s the bridge waits for it: the
 * auto-wait stops at the soft limit (each remaining field still gets one try),
 * and no field starts past the hard one. Without them a few missing fields
 * outlast the request, and the answer about what was filled is lost.
 */
const BATCH_WAIT_LIMIT_MS = 38_000;
const BATCH_HARD_LIMIT_MS = 50_000;

/** Time a batch field is known to need once its target is ready. */
function batchFieldCost(field: Record<string, unknown>): number {
  if (field.kind === "keys") {
    const delay = typeof field.delay_ms === "number" ? field.delay_ms : 0;
    return Array.from(typeof field.text === "string" ? field.text : "").length * Math.min(500, Math.max(0, delay));
  }
  if (field.kind === "paste") return typeof field.wait_ms === "number" ? Math.min(5000, Math.max(0, field.wait_ms)) : 1500;
  return 0;
}

/** Methods that can make a page open another tab. */
const ACTING_METHODS = new Set([
  "page.click",
  "page.drag",
  "page.drop_files",
  "page.evaluate",
  "page.fill",
  "page.fill_form",
  "page.insert_html",
  "page.navigate",
  "page.paste_secret",
  "page.press",
  "page.set_files",
]);

/** Remember the network cursor before an action so a later response assertion cannot match older traffic. */
function markActionBaseline(tabId: number): void {
  const runtime = runtimes.get(tabId);
  if (runtime) runtime.lastActionSeq = runtime.networkSeq;
}

/** Chrome lets a page open a window for about this long after an input. */
const OPENS_AFTER_ACTION_MS = 5000;

/** Granted tabs with an agent action under way or just done: tabId -> until. */
const actingUntil = new Map<number, number>();

/** Tabs that an agent action made a granted page open; only these can be adopted. */
const openedByAction = new Set<number>();

const PROTECTED_METHODS = new Set([
  "page.activate",
  "page.click",
  "page.close",
  "page.drag",
  "page.drop_files",
  "page.emulate",
  "page.evaluate",
  "page.fill",
  "page.fill_form",
  "page.insert_html",
  "page.navigate",
  "page.press",
  "page.resize",
  "page.route",
  "page.scroll",
  "page.set_files",
  "page.unroute",
]);

function protectedUrl(raw: string | undefined): boolean {
  if (!raw) return false;
  try {
    return protectedOrigins.has(new URL(raw).origin);
  } catch {
    return false;
  }
}

async function enforceProtectedAction(tabId: number, grant: WireGrant, method: string, params: Record<string, unknown>): Promise<void> {
  const requiredByMethod = method === "page.paste_secret";
  if (!requiredByMethod && !PROTECTED_METHODS.has(method)) return;
  let framed = false;
  let frameProtected = false;
  const frameSpec = typeof params.frame === "string" ? params.frame : parseElementRef(params.ref)?.frameAlias;
  if (frameSpec) {
    framed = true;
    const runtime = await requireAttached(tabId);
    const { frame } = await resolveTargetFrame(tabId, runtime, frameSpec, params.ref);
    frameProtected = protectedUrl(frame.url);
  }
  const tab = await chrome.tabs.get(tabId).catch(() => undefined);
  const topProtected = protectedUrl(tab?.url) || protectedUrl(grant.url);
  const required = requiredByMethod || topProtected || frameProtected || (framed && protectedOrigins.size > 0);
  if (!required) return;
  const token = typeof params.approval === "string" ? params.approval : "";
  const tool = typeof params.approvalTool === "string" ? params.approvalTool : "";
  const approval = protectedApprovals.get(token);
  if (!approval || approval.expiresAt < Date.now() || approval.tabId !== tabId || approval.tool !== tool) {
    throw new PageError("PROTECTED_CONFIRM", "This page or clipboard action needs fresh reader approval through Strata.");
  }
  protectedApprovals.delete(token);
}

async function pageDoctor(tabId: number): Promise<Record<string, unknown>> {
  needGrant(tabId, true, true);
  const runtime = runtimes.get(tabId);
  if (!runtime?.attached) return { attached: false };
  return {
    attached: true,
    ...(runtime.lastDocument ? { lastDocument: runtime.lastDocument } : {}),
    failedRequests: runtime.networkEntries
      .filter((entry) => entry.failed !== undefined || (entry.status ?? 0) >= 400)
      .slice(-5)
      .map((entry) => ({
        seq: entry.seq,
        method: entry.method,
        url: entry.url,
        ...(entry.frame ? { frame: entry.frame } : {}),
        ...(entry.status !== undefined ? { status: entry.status } : {}),
        ...(entry.failed !== undefined ? { failed: entry.failed } : {}),
      })),
    consoleErrors: runtime.consoleEntries
      .filter((entry) => ["error", "assert"].includes(entry.level.toLowerCase()))
      .slice(-5)
      .map((entry) => ({ seq: entry.seq, text: entry.text.slice(0, 500), ...(entry.frame ? { frame: entry.frame } : {}) })),
    pendingRequests: runtime.networkEntries.filter((entry) => entry.status === undefined && entry.failed === undefined).length,
    routeCount: runtime.routes.length,
    navEpoch: runtime.navEpoch,
    emulated:
      runtime.emulated !== undefined || runtime.mediaEmulation !== undefined || runtime.networkEmulation !== undefined || runtime.cpuRate !== undefined,
    tracing: runtime.tracing !== undefined,
  };
}

async function showHandoffBanner(tabId: number, reason: string): Promise<boolean> {
  const title = t("已交还人工控制", "Control handed back to you");
  const hint = t("完成后可通过 Agent Handoff 扩展重新授权此页。", "When finished, use the Agent Handoff extension to grant this page again.");
  const dismiss = t("关闭提示", "Dismiss notice");
  const result = await evaluate(
    tabId,
    `(() => {
      const reason = ${JSON.stringify(reason)};
      document.getElementById("agent-handoff-notice")?.remove();
      const host = document.createElement("div");
      host.id = "agent-handoff-notice";
      host.style.cssText = "position:fixed;top:12px;left:50%;transform:translateX(-50%);z-index:2147483647;max-width:min(680px,calc(100vw - 32px));font-family:system-ui,sans-serif";
      const root = host.attachShadow({ mode: "closed" });
      const box = document.createElement("div");
      box.style.cssText = "display:flex;align-items:flex-start;gap:12px;padding:14px 16px;border:1px solid #d69e2e;border-radius:12px;background:#fffbeb;color:#451a03;box-shadow:0 8px 30px #0003;font-size:14px;line-height:1.45";
      const copy = document.createElement("div");
      const heading = document.createElement("strong");
      heading.textContent = ${JSON.stringify(title)};
      heading.style.display = "block";
      const detail = document.createElement("div");
      detail.textContent = reason;
      detail.style.marginTop = "4px";
      const hint = document.createElement("div");
      hint.textContent = ${JSON.stringify(hint)};
      hint.style.cssText = "margin-top:4px;opacity:.8;font-size:12px";
      copy.append(heading, detail, hint);
      const close = document.createElement("button");
      close.type = "button";
      close.textContent = "×";
      close.setAttribute("aria-label", ${JSON.stringify(dismiss)});
      close.style.cssText = "border:0;background:transparent;color:inherit;font-size:22px;cursor:pointer;padding:0 2px;line-height:1";
      close.addEventListener("click", () => host.remove());
      box.append(copy, close);
      root.append(box);
      (document.documentElement || document.body).append(host);
      return host.isConnected;
    })()`,
  );
  return result === true;
}

async function runPageMethod(method: string, params: Record<string, unknown>, signal: AbortSignal): Promise<unknown> {
  if (!ACTING_METHODS.has(method) || typeof params.tabId !== "number") return dispatchPageMethod(method, params, signal);
  const tabId = params.tabId;
  actingUntil.set(tabId, Number.POSITIVE_INFINITY);
  try {
    return await dispatchPageMethod(method, params, signal);
  } finally {
    actingUntil.set(tabId, Date.now() + OPENS_AFTER_ACTION_MS);
  }
}

async function dispatchPageMethod(method: string, params: Record<string, unknown>, signal: AbortSignal): Promise<unknown> {
  if (method === "page.open") return pageOpen(params, signal);
  if (method === "page.adopt") return pageAdopt(params, signal);
  if (method === "page.close") return pageClose(params);
  if (method === "tabs.list") {
    // The ordinary list is the grantable http(s) tabs; existingTabIds lets
    // the bridge reconcile saved grants without dropping a tab that simply
    // sits on a non-web page (about:blank, chrome://, file://) right now.
    const all = await chrome.tabs.query({}).catch(() => []);
    const existingTabIds = all
      .filter((tab) => typeof tab.id === "number" && !tab.incognito)
      .map((tab) => tab.id as number);
    return { tabs: [...tabs.values()], existingTabIds };
  }

  const tabId = typeof params.tabId === "number" ? params.tabId : -1;
  if (tabId <= 0) throw new PageError("BAD_REQUEST", "tabId is required");
  if (method === "page.doctor") return pageDoctor(tabId);
  if (method === "page.approve") {
    needGrant(tabId);
    const token = typeof params.approval === "string" ? params.approval : "";
    const tool = typeof params.approvalTool === "string" ? params.approvalTool : "";
    if (!/^ba_[A-Za-z0-9_-]{20,100}$/.test(token) || !/^[a-z][a-z0-9_]*$/.test(tool)) {
      throw new PageError("BAD_REQUEST", "a valid approval token and tool are required");
    }
    for (const [id, approval] of protectedApprovals) if (approval.expiresAt < Date.now()) protectedApprovals.delete(id);
    protectedApprovals.set(token, { tabId, tool, expiresAt: Date.now() + 30_000 });
    return { ok: true };
  }
  if (method === "page.navigate") {
    const grant = needGrant(tabId, true, true);
    await enforceProtectedAction(tabId, grant, method, params);
    markActionBaseline(tabId);
    return pageNavigate(tabId, params, signal);
  }
  const handoff = method === "page.handoff";
  const grant = needGrant(tabId, handoff, handoff);
  await enforceProtectedAction(tabId, grant, method, params);
  if (ACTING_METHODS.has(method)) markActionBaseline(tabId);

  switch (method) {
    case "page.frames": {
      const runtime = await requireAttached(tabId);
      const frames = await listFrames(tabId, runtime);
      return {
        frames: frames.map((f) => ({
          frame: f.alias,
          frameId: f.frameId,
          ...(f.parentAlias ? { parentFrame: f.parentAlias } : {}),
          url: f.url,
          name: f.name,
          crossOrigin: f.crossOrigin,
        })),
      };
    }
    case "page.activate": {
      await requireAttached(tabId);
      const before = await readTabThrottleState(tabId);
      const tab = await chrome.tabs.update(tabId, { active: true });
      if (params.focus_window !== false && tab && typeof tab.windowId === "number") {
        await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
      }
      await cdp(tabId, "Page.bringToFront").catch(() => {});
      await sleep(50);
      const sample = (await evaluate(tabId, rafSampleExpression(200)).catch(() => undefined)) as
        | { visibilityState?: string; fps?: number; frames?: number; maxGapMs?: number }
        | undefined;
      const after = await readTabThrottleState(tabId);
      const afterVisibility = sample?.visibilityState ?? after.visibilityState;
      const fps = typeof sample?.fps === "number" ? sample.fps : 0;
      const maxGapMs = typeof sample?.maxGapMs === "number" ? sample.maxGapMs : 0;
      return {
        beforeVisibility: before.visibilityState,
        beforeActive: before.active,
        afterVisibility,
        afterActive: after.active,
        fps,
        maxGapMs,
        throttled: !after.active || afterVisibility !== "visible" || fps < 10,
      };
    }
    case "page.set_files": {
      const runtime = await requireAttached(tabId);
      const target = targetFrom(params, true)!;
      const { frame } = await resolveTargetFrame(tabId, runtime, params.frame, params.ref);
      const files = Array.isArray(params.files)
        ? params.files.filter((p): p is string => typeof p === "string" && p.length > 0)
        : [];
      const checkAccept = params.check_accept !== false;
      const probe = await untilReady(
        tabId,
        runtime,
        frame,
        target,
        () => fileInputProbeExpression(target),
        waitBudget(params),
        signal,
      );
      const multiple = probe.multiple === true;
      const accept = typeof probe.accept === "string" ? probe.accept : "";
      if (files.length > 1 && !multiple) {
        throw new PageError("NOT_MULTIPLE", "this <input type=\"file\"> does not have the multiple attribute (pass 1 file)");
      }
      if (checkAccept && accept && files.length > 0) {
        const rejected = files.filter((p) => !matchesAccept(p, accept));
        if (rejected.length > 0) {
          const names = rejected.map((p) => p.split(/[/\\]/).pop() ?? p).join(", ");
          throw new PageError(
            "ACCEPT_MISMATCH",
            `file(s) ${names} do not match input accept="${accept}". Pass matching files or set check_accept: false.`,
          );
        }
      }
      const contextId = await resolveContextId(tabId, runtime, frame);
      const evalRes = await cdp(
        tabId,
        "Runtime.evaluate",
        {
          expression: resolveElementExpression(target),
          returnByValue: false,
          ...(contextId !== undefined ? { contextId } : {}),
        },
        frame.sessionId,
      );
      const objectId =
        isObject(evalRes.result) && typeof evalRes.result.objectId === "string" ? evalRes.result.objectId : undefined;
      if (!objectId) throw new PageError("BAD_TARGET", "could not resolve the file input element");
      try {
        const attached = await applyFileInput(tabId, frame, objectId, files);
        return { ok: true, frame: frame.alias, files: attached };
      } finally {
        await cdp(tabId, "Runtime.releaseObject", { objectId }, frame.sessionId).catch(() => {});
      }
    }
    case "page.drop_files": {
      const runtime = await requireAttached(tabId);
      const target = targetFrom(params, true, true)!;
      const { frame, all } = await resolveTargetFrame(tabId, runtime, params.frame, params.ref);
      const files = Array.isArray(params.files)
        ? params.files.filter((p): p is string => typeof p === "string" && p.length > 0)
        : [];
      if (files.length === 0) throw new PageError("BAD_REQUEST", "files is required");
      const box = await untilReady(
        tabId,
        runtime,
        frame,
        target,
        () => boxExpression(target, true, true),
        waitBudget(params),
        signal,
      );
      const offset = frame.alias === "f0" ? { x: 0, y: 0 } : await frameViewportRect(tabId, runtime, frame, all, true);
      const x = offset.x + (typeof box.x === "number" ? box.x : 0);
      const y = offset.y + (typeof box.y === "number" ? box.y : 0);
      const dragData = { items: [], files, dragOperationsMask: 1 };
      await cdp(tabId, "Input.dispatchDragEvent", { type: "dragEnter", x, y, data: dragData });
      await cdp(tabId, "Input.dispatchDragEvent", { type: "dragOver", x, y, data: dragData });
      await sleepUnlessAborted(40, signal);
      await cdp(tabId, "Input.dispatchDragEvent", { type: "drop", x, y, data: dragData });
      await sleep(40);
      return { ok: true, frame: frame.alias };
    }
    case "page.fill_form": {
      const runtime = await requireAttached(tabId);
      const fields = Array.isArray(params.fields) ? params.fields.filter(isObject) : [];
      if (fields.length === 0) throw new PageError("BAD_REQUEST", "fields is required");
      const fieldBudget = waitBudget(params);
      const started = Date.now();
      const results: Record<string, unknown>[] = [];
      let filled = 0;
      for (let i = 0; i < fields.length; i++) {
        if (signal.aborted) throw new PageError("ABORTED", "the action was interrupted");
        const field = fields[i]!;
        const label = typeof field.label === "string" ? field.label : `field #${i + 1}`;
        const mode =
          typeof field.mode === "string"
            ? field.mode
            : field.kind === "paste"
              ? "paste"
              : field.kind === "keys"
                ? "keys"
                : field.kind === "file"
                  ? "files"
                  : "text";
        let paragraphs: number | undefined;
        let lists: number | undefined;
        let listItems: number | undefined;
        let typed: number | undefined;
        try {
          const elapsed = Date.now() - started;
          if (elapsed + batchFieldCost(field) > BATCH_HARD_LIMIT_MS) {
            throw new PageError(
              "BATCH_TIMEOUT",
              `not attempted: the batch had already used ${Math.round(elapsed / 1000)} s; send this field in another call`,
            );
          }
          const budget = Math.min(fieldBudget, Math.max(0, BATCH_WAIT_LIMIT_MS - elapsed));
          const target = targetFrom(field, true)!;
          const { frame } = await resolveTargetFrame(tabId, runtime, field.frame, field.ref);
          if (field.kind === "file") {
            const files = Array.isArray(field.files)
              ? field.files.filter((p): p is string => typeof p === "string" && p.length > 0)
              : [];
            const probe = await untilReady(
              tabId,
              runtime,
              frame,
              target,
              () => fileInputProbeExpression(target),
              budget,
              signal,
            );
            const multiple = probe.multiple === true;
            const accept = typeof probe.accept === "string" ? probe.accept : "";
            if (files.length > 1 && !multiple) {
              throw new PageError("NOT_MULTIPLE", "this <input type=\"file\"> does not allow multiple files");
            }
            if (field.check_accept !== false && accept && files.length > 0) {
              const rejected = files.filter((p) => !matchesAccept(p, accept));
              if (rejected.length > 0) {
                throw new PageError("ACCEPT_MISMATCH", `file(s) do not match accept="${accept}"`);
              }
            }
            const contextId = await resolveContextId(tabId, runtime, frame);
            const evalRes = await cdp(
              tabId,
              "Runtime.evaluate",
              {
                expression: resolveElementExpression(target),
                returnByValue: false,
                ...(contextId !== undefined ? { contextId } : {}),
              },
              frame.sessionId,
            );
            const objectId =
              isObject(evalRes.result) && typeof evalRes.result.objectId === "string"
                ? evalRes.result.objectId
                : undefined;
            if (!objectId) throw new PageError("BAD_TARGET", "could not resolve the file input element");
            try {
              await applyFileInput(tabId, frame, objectId, files);
            } finally {
              await cdp(tabId, "Runtime.releaseObject", { objectId }, frame.sessionId).catch(() => {});
            }
          } else if (field.kind === "checked") {
            const want = field.checked === true;
            await untilReady(
              tabId,
              runtime,
              frame,
              target,
              () => setCheckedExpression(target, want),
              budget,
              signal,
            );
          } else if (field.kind === "paste") {
            const html = typeof field.text === "string" ? field.text : "";
            const waitMs = Math.min(5000, Math.max(0, typeof field.wait_ms === "number" ? Math.floor(field.wait_ms) : 1500));
            const content = await cleanForPaste(html, frame.url);
            const pasted = await untilReady(
              tabId,
              runtime,
              frame,
              target,
              () => insertHtmlExpression(target, content, true, waitMs),
              budget,
              signal,
            );
            if (pasted.handled !== true && pasted.fallback !== true) {
              throw new PageError(
                "PASTE_UNHANDLED",
                t(
                  "页面没有处理 paste 事件，insertHTML 回退也未生效；目标可能不是可接收粘贴的富文本编辑器。",
                  "The page did not handle the paste event and the insertHTML fallback did not apply; the target may not be an editor that accepts pasted HTML.",
                ),
              );
            }
            if (typeof pasted.paragraphs === "number") paragraphs = pasted.paragraphs;
            if (typeof pasted.lists === "number") lists = pasted.lists;
            if (typeof pasted.listItems === "number") listItems = pasted.listItems;
          } else if (field.kind === "keys") {
            const text = typeof field.text === "string" ? field.text : "";
            const delay = Math.min(500, Math.max(0, typeof field.delay_ms === "number" ? Math.floor(field.delay_ms) : 0));
            await untilReady(tabId, runtime, frame, target, () => focusSelectExpression(target, /[\r\n]/.test(text)), budget, signal);
            typed = await typeText(tabId, text, delay, signal);
          } else {
            const text = typeof field.text === "string" ? field.text : "";
            const filledResult = await untilReady(
              tabId,
              runtime,
              frame,
              target,
              () => fillExpression(target, text),
              budget,
              signal,
            );
            if (filledResult.contenteditable === true) {
              paragraphs = typeof filledResult.paragraphs === "number" ? filledResult.paragraphs : 1;
            }
          }
          const result: Record<string, unknown> = { label, ok: true, mode };
          if (paragraphs !== undefined) result.paragraphs = paragraphs;
          if (lists !== undefined && lists > 0) result.lists = lists;
          if (listItems !== undefined && listItems > 0) result.listItems = listItems;
          if (typed !== undefined) result.typed = typed;
          results.push(result);
          filled += 1;
        } catch (error) {
          const code = error instanceof PageError ? error.code : "FORM_ERROR";
          const msg = error instanceof PageError ? error.message : chromeError(error);
          if (code === "ABORTED" || code === "STOPPED") throw new PageError(code, msg);
          results.push({ label, ok: false, mode, error: msg, code });
        }
      }
      return { ok: true, filled, results };
    }
    case "page.text_events": {
      const runtime = await requireAttached(tabId);
      const limit = Math.min(200, Math.max(1, typeof params.limit === "number" ? Math.floor(params.limit) : 50));
      const since = typeof params.since === "number" && Number.isFinite(params.since) ? params.since : 0;
      const after = typeof params.after === "number" && Number.isFinite(params.after) ? params.after : 0;
      const textFilter = typeof params.text === "string" ? params.text.slice(0, 500) : "";
      const waitMs = Math.min(30_000, Math.max(0, typeof params.wait_ms === "number" ? Math.floor(params.wait_ms) : 0));
      const kinds = Array.isArray(params.kinds)
        ? new Set(params.kinds.filter((k): k is string => typeof k === "string"))
        : undefined;
      let frameAlias: string | undefined;
      if (typeof params.frame === "string" && params.frame.trim()) {
        const resolved = await resolveTargetFrame(tabId, runtime, params.frame);
        frameAlias = resolved.frame.alias;
      }
      const collect = () =>
        runtime.textEvents
          .filter((e) => {
            if (e.seq <= after) return false;
            if (e.ts < since) return false;
            if (kinds && kinds.size > 0 && !kinds.has(e.kind)) return false;
            if (frameAlias && e.frame !== frameAlias) return false;
            if (textFilter && !e.text.includes(textFilter)) return false;
            return true;
          })
          .slice(-limit);
      let entries = collect();
      const started = Date.now();
      while (entries.length === 0 && waitMs > 0 && Date.now() - started < waitMs) {
        if (signal.aborted) throw new PageError("ABORTED", t("等待文本事件被中断。", "Waiting for a text event was interrupted."));
        assertStillGranted(grant);
        await sleep(50);
        entries = collect();
      }
      return { entries, waitedMs: Date.now() - started };
    }
    case "page.snapshot": {
      const runtime = await requireAttached(tabId);
      const rootRaw = typeof params.root === "string" ? params.root.trim() : "";
      if (rootRaw.length > 1000) throw new PageError("BAD_REQUEST", t("root 太长（最多 1000 字符）。", "root is too long (max 1000 characters)."));
      const offset = Math.min(
        10_000,
        Math.max(0, typeof params.offset === "number" && Number.isFinite(params.offset) ? Math.floor(params.offset) : 0),
      );
      const rawFilter = Array.isArray(params.filter)
        ? params.filter
        : typeof params.filter === "string"
          ? [params.filter]
          : [];
      const filterTerms = rawFilter
        .filter((term): term is string => typeof term === "string")
        .map((term) => term.trim().toLowerCase())
        .filter(Boolean)
        .slice(0, 20);
      // A root ref may carry a frame prefix (f2:e12); let it choose the frame
      // when frame is omitted and reject a conflicting frame argument.
      const { frame } = await resolveTargetFrame(tabId, runtime, params.frame, rootRaw || undefined);
      const max = Math.min(500, Math.max(1, typeof params.max_elements === "number" ? Math.floor(params.max_elements) : 200));
      const detail =
        params.detail === "with-text" || params.detail === "tree" ? params.detail : "interactive";
      const prefix = frame.alias === "f0" ? "" : frame.alias;
      let rootSpec: { ref?: string; selector?: string } = {};
      if (rootRaw) {
        const parsedRoot = parseElementRef(rootRaw);
        if (parsedRoot) {
          const bare = parsedRoot.frameAlias ? parsedRoot.ref.slice(parsedRoot.frameAlias.length + 1) : parsedRoot.ref;
          rootSpec = { ref: frame.alias === "f0" ? bare : `${frame.alias}:${bare}` };
        } else {
          rootSpec = { selector: rootRaw };
        }
      }
      const value = await evaluateInFrame(
        tabId,
        runtime,
        frame,
        snapshotExpression(max, params.locators === true, prefix, detail, rootSpec, offset, filterTerms),
      );
      if (!isObject(value)) throw new PageError("PAGE_ERROR", "the page returned no snapshot");
      if (typeof value.rootError === "string") throw new PageError("BAD_ROOT", value.rootError);
      if (typeof value.doc === "string") {
        runtime.refDocs.set(frame.frameId, value.doc);
        if (frame.alias === "f0") runtime.refDoc = value.doc;
      }
      const tree = detail === "tree" ? await buildAccessibilityTree(tabId, frame) : undefined;
      const throttle = await readTabThrottleState(tabId);
      const visibilityState =
        typeof value.visibilityState === "string" ? value.visibilityState : throttle.visibilityState;
      const throttled = throttle.throttled || visibilityState !== "visible";
      const out: Record<string, unknown> = {
        ...(value as Record<string, unknown>),
        frame: frame.alias,
        visibilityState,
        tabActive: throttle.active,
        ...(throttled ? { throttled: true } : {}),
        ...(tree ? { tree } : {}),
      };
      if (runtime.dialog) {
        out.dialog = runtime.dialog;
        runtime.dialog = undefined;
      }
      return out;
    }
    case "page.text": {
      const runtime = await requireAttached(tabId);
      const target = targetFrom(params, false);
      const { frame } = await resolveTargetFrame(tabId, runtime, params.frame, params.ref);
      const format = params.format === "html" ? "html" : "text";
      const offset = Math.max(0, typeof params.offset === "number" ? Math.floor(params.offset) : 0);
      const max = Math.min(100_000, Math.max(100, typeof params.max_chars === "number" ? Math.floor(params.max_chars) : 20_000));
      if (!target) {
        const value = await evaluateInFrame(tabId, runtime, frame, readTextExpression(undefined, format, offset, max));
        if (!isObject(value) || value.ok !== true) throw new PageError("PAGE_ERROR", "the page returned no text");
        return { ...(value as Record<string, unknown>), frame: frame.alias };
      }
      const value = await untilReady(
        tabId,
        runtime,
        frame,
        target,
        () => readTextExpression(target, format, offset, max),
        waitBudget(params),
        signal,
      );
      return { ...value, frame: frame.alias };
    }
    case "page.evaluate": {
      const runtime = await requireAttached(tabId);
      const expression = typeof params.expression === "string" ? params.expression : "";
      if (!expression.trim()) throw new PageError("BAD_REQUEST", "expression is required");
      const timeout = Math.min(60_000, Math.max(100, typeof params.eval_timeout_ms === "number" ? Math.floor(params.eval_timeout_ms) : 10_000));
      const target = targetFrom(params, false);
      const { frame } = await resolveTargetFrame(tabId, runtime, params.frame, params.ref);
      const code = expression.replace(/[;\s]+$/, "");
      let fnLike = /^\s*(async\s+)?(function\b|\([^)]*\)\s*=>|[A-Za-z_$][\w$]*\s*=>)/.test(code);
      let source = expression;
      if (fnLike && !target) {
        // It may only look like a function: `() => a(); b()` is a script.
        const compileContext = await resolveContextId(tabId, runtime, frame);
        const compiled = await cdp(
          tabId,
          "Runtime.compileScript",
          {
            expression: `(\n${code}\n)`,
            sourceURL: "",
            persistScript: false,
            ...(compileContext !== undefined ? { executionContextId: compileContext } : {}),
          },
          frame.sessionId,
        );
        if (compiled.exceptionDetails) fnLike = false;
      }
      if (target) {
        if (!fnLike) throw new PageError("BAD_REQUEST", "with ref or selector, expression must be a function such as (el) => el.textContent");
        await untilReady(tabId, runtime, frame, target, () => focusFreeProbe(target), waitBudget(params), signal);
        const element = resolveElementExpression(target);
        source = `((f, el) => { if (typeof f !== "function") throw new TypeError("with ref or selector, expression must be a function such as (el) => el.textContent; this one returned " + typeof f); return f(el); })(\n(${code}\n), ${element})`;
      } else if (fnLike) {
        // An IIFE such as `(() => { … })()` has already run by the time its
        // value is here: call the value only when it is still a function.
        source = `((value) => (typeof value === "function" ? value() : value))(\n(${code}\n))`;
      }
      const contextId = await resolveContextId(tabId, runtime, frame);
      // REPL mode awaits top-level `await`, but a completion value that is
      // itself a promise comes back unsettled: settle it by handle.
      const group = "strata-eval";
      let result = await cdp(
        tabId,
        "Runtime.evaluate",
        {
          expression: source,
          returnByValue: fnLike,
          awaitPromise: true,
          userGesture: true,
          replMode: !fnLike,
          timeout,
          ...(contextId !== undefined ? { contextId } : {}),
          ...(fnLike ? {} : { objectGroup: group }),
        },
        frame.sessionId,
      );
      if (!fnLike) {
        try {
          const handle = (isObject(result.result) ? result.result : {}) as { subtype?: string; objectId?: string };
          if (!result.exceptionDetails && handle.objectId && handle.subtype !== "node") {
            result =
              handle.subtype === "promise"
                ? await cdp(tabId, "Runtime.awaitPromise", { promiseObjectId: handle.objectId, returnByValue: true }, frame.sessionId)
                : await cdp(
                    tabId,
                    "Runtime.callFunctionOn",
                    { objectId: handle.objectId, functionDeclaration: "function () { return this; }", returnByValue: true },
                    frame.sessionId,
                  );
          }
        } finally {
          await cdp(tabId, "Runtime.releaseObjectGroup", { objectGroup: group }, frame.sessionId).catch(() => {});
        }
      }
      const details = result.exceptionDetails as { text?: string; exception?: { description?: string } } | undefined;
      if (details) {
        const text = details.exception?.description ?? details.text ?? "evaluation failed";
        throw new PageError("EVAL_ERROR", text.slice(0, 2000));
      }
      const inner = (isObject(result.result) ? result.result : {}) as { type?: string; subtype?: string; value?: unknown; description?: string; unserializableValue?: string };
      if (inner.type === "undefined") return { type: "undefined", frame: frame.alias };
      if (inner.unserializableValue !== undefined) return { type: inner.type, text: inner.unserializableValue, frame: frame.alias };
      if (inner.subtype === "node" || (inner.value === undefined && inner.description)) {
        return { type: inner.subtype ?? inner.type, text: inner.description ?? "", frame: frame.alias };
      }
      return { type: inner.type, value: inner.value, frame: frame.alias };
    }
    case "page.wait": {
      const runtime = await requireAttached(tabId);
      const conditions: WaitConditions = {};
      if (typeof params.text === "string") conditions.text = params.text;
      if (typeof params.text_gone === "string") conditions.text_gone = params.text_gone;
      if (typeof params.selector === "string") conditions.selector = params.selector;
      if (params.state === "attached" || params.state === "detached" || params.state === "visible" || params.state === "hidden") {
        conditions.state = params.state;
      }
      if (typeof params.url_contains === "string") conditions.url_contains = params.url_contains;
      if (conditions.text === undefined && conditions.text_gone === undefined && conditions.selector === undefined && conditions.url_contains === undefined) {
        throw new PageError("BAD_REQUEST", "nothing to wait for");
      }
      const timeout = Math.min(30_000, Math.max(50, typeof params.timeout_ms === "number" ? params.timeout_ms : 5000));
      const started = Date.now();
      const expression = waitExpression(conditions);
      while (Date.now() - started < timeout) {
        if (signal.aborted) throw new PageError("ABORTED", "wait was interrupted");
        assertStillGranted(grant);
        let met = false;
        try {
          const { frame } = await resolveTargetFrame(tabId, runtime, params.frame);
          met = (await evaluateInFrame(tabId, runtime, frame, expression)) === true;
        } catch (error) {
          // A page or subframe that is mid-navigation may not have a document yet.
          const pending =
            error instanceof PageError
              ? error.code === "PAGE_ERROR" || error.code === "NO_SUCH_FRAME" || error.code === "FRAME_CONTEXT_MISSING"
              : isMidNavigationError(error);
          if (pending) {
            met = false;
          } else throw error;
        }
        if (met) return { met: true, waitedMs: Date.now() - started };
        await sleep(200);
      }
      return { met: false, waitedMs: Date.now() - started };
    }
    case "page.wait_response": {
      const runtime = await requireAttached(tabId);
      if (typeof params.url !== "string" || !params.url || params.url.length > 2000) {
        throw new PageError("BAD_REQUEST", "url must be a non-empty full-URL glob of at most 2000 characters");
      }
      const regex = globToRegExp(params.url);
      const method = typeof params.method === "string" ? params.method.toUpperCase() : "";
      const status =
        typeof params.status === "number" && Number.isInteger(params.status) && params.status >= 100 && params.status <= 599
          ? params.status
          : undefined;
      const explicitAfter =
        typeof params.after === "number" && Number.isFinite(params.after)
          ? Math.max(0, Math.floor(params.after))
          : undefined;
      const after =
        explicitAfter ?? (params.since_action === true ? (runtime.lastActionSeq ?? 0) : 0);
      const timeout = Math.min(30_000, Math.max(50, typeof params.timeout_ms === "number" ? Math.floor(params.timeout_ms) : 5000));
      const frame =
        typeof params.frame === "string" && params.frame
          ? (await resolveTargetFrame(tabId, runtime, params.frame)).frame.alias
          : undefined;
      const started = Date.now();
      for (;;) {
        assertStillGranted(grant);
        const entry = runtime.networkEntries.find((item) => {
          if (item.seq <= after || !regex.test(item.url)) return false;
          if (method && item.method.toUpperCase() !== method) return false;
          if (status !== undefined && item.status !== status) return false;
          if (frame && (item.frame ?? "f0") !== frame) return false;
          return status !== undefined ? item.status === status : item.status !== undefined || item.failed !== undefined;
        });
        if (entry) {
          return {
            met: true,
            waitedMs: Date.now() - started,
            entry: {
              seq: entry.seq,
              method: entry.method,
              url: entry.url,
              ...(entry.frame ? { frame: entry.frame } : {}),
              ...(entry.status !== undefined ? { status: entry.status } : {}),
              ...(entry.durationMs !== undefined ? { durationMs: entry.durationMs } : {}),
              ...(entry.failed !== undefined ? { failed: entry.failed } : {}),
            },
          };
        }
        if (Date.now() - started >= timeout) return { met: false, waitedMs: Date.now() - started };
        await sleepUnlessAborted(Math.min(100, timeout - (Date.now() - started)), signal);
      }
    }
    case "page.click": {
      const runtime = await requireAttached(tabId);
      const force = params.force === true;
      const posObj =
        isObject(params.position) && typeof params.position.x === "number" && typeof params.position.y === "number"
          ? { x: params.position.x, y: params.position.y }
          : undefined;
      const target = targetFrom(params, !posObj, true);
      const { frame, all } = await resolveTargetFrame(tabId, runtime, params.frame, params.ref);
      const budget = waitBudget(params);
      let before = "";
      let localX = posObj?.x ?? 0;
      let localY = posObj?.y ?? 0;
      if (target) {
        // Two reads 60 ms apart must agree before the click unless `force: true`
        // (for continuously animating elements) or `timeout_ms = 0`.
        let previous: Found | undefined;
        const settle =
          budget > 0 && !force
            ? async (found: Found) => {
                const same =
                  previous !== undefined &&
                  Math.abs(Number(found.x) - Number(previous.x)) < 1 &&
                  Math.abs(Number(found.y) - Number(previous.y)) < 1 &&
                  Math.abs(Number(found.w) - Number(previous.w)) < 1 &&
                  Math.abs(Number(found.h) - Number(previous.h)) < 1;
                previous = found;
                if (!same) await sleep(60);
                return same;
              }
            : undefined;
        const box = await untilReady(
          tabId,
          runtime,
          frame,
          target,
          () => boxExpression(target, true, force, posObj),
          budget,
          signal,
          settle,
        );
        before = typeof box.doc === "string" ? box.doc : "";
        localX = typeof box.x === "number" ? box.x : 0;
        localY = typeof box.y === "number" ? box.y : 0;
      } else {
        const cur = await evaluateInFrame(tabId, runtime, frame, currentDocExpression).catch(() => "");
        before = typeof cur === "string" ? cur : "";
      }
      const offset = frame.alias === "f0" ? { x: 0, y: 0 } : await frameViewportRect(tabId, runtime, frame, all, true);
      const x = offset.x + localX;
      const y = offset.y + localY;
      const button = params.button === "right" || params.button === "middle" ? params.button : "left";
      const clickCount = Math.min(3, Math.max(1, typeof params.click_count === "number" ? Math.floor(params.click_count) : 1));
      const buttonBits = button === "right" ? 2 : button === "middle" ? 4 : 1;
      const modifiers = mouseModifiers(params.modifiers);
      armDialog(runtime, params.dialog);
      let dialogResult: { dialog?: DialogRecord } = {};
      try {
        await cdp(tabId, "Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "none", buttons: 0, modifiers });
        for (let n = 1; n <= clickCount; n++) {
          await cdp(tabId, "Input.dispatchMouseEvent", {
            type: "mousePressed",
            x,
            y,
            button,
            buttons: buttonBits,
            clickCount: n,
            modifiers,
          });
          await cdp(tabId, "Input.dispatchMouseEvent", {
            type: "mouseReleased",
            x,
            y,
            button,
            buttons: 0,
            clickCount: n,
            modifiers,
          });
          if (n < clickCount) await sleep(40);
        }
        await sleep(30);
      } finally {
        dialogResult = finishDialog(runtime);
      }
      const after = await evaluateInFrame(tabId, runtime, frame, currentDocExpression).catch(() => "");
      if (typeof after === "string" && after !== before) {
        runtime.refDocs.delete(frame.frameId);
        if (frame.alias === "f0") runtime.refDoc = undefined;
      }
      const throttle = await readTabThrottleState(tabId);
      return {
        ok: true,
        docChanged: typeof after === "string" && after !== before,
        visibilityState: throttle.visibilityState,
        tabActive: throttle.active,
        ...(throttle.throttled ? { throttled: true } : {}),
        ...dialogResult,
      };
    }
    case "page.hover": {
      const runtime = await requireAttached(tabId);
      const force = params.force === true;
      const target = targetFrom(params, true, true)!;
      const { frame, all } = await resolveTargetFrame(tabId, runtime, params.frame, params.ref);
      const box = await untilReady(
        tabId,
        runtime,
        frame,
        target,
        () => boxExpression(target, true, force),
        waitBudget(params),
        signal,
      );
      const offset = frame.alias === "f0" ? { x: 0, y: 0 } : await frameViewportRect(tabId, runtime, frame, all, true);
      const x = offset.x + (typeof box.x === "number" ? box.x : 0);
      const y = offset.y + (typeof box.y === "number" ? box.y : 0);
      if (signal.aborted) throw new PageError("ABORTED", "the action was interrupted");
      await cdp(tabId, "Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "none", buttons: 0 });
      const dwell = Math.min(5000, Math.max(0, typeof params.dwell_ms === "number" ? Math.floor(params.dwell_ms) : 100));
      await sleepUnlessAborted(dwell, signal);
      return { ok: true, x, y };
    }
    case "page.drag": {
      const runtime = await requireAttached(tabId);
      const from = targetFrom(params, true)!;
      const to = targetFrom({ ref: params.to_ref, selector: params.to_selector }, true)!;
      const { frame: fromFrame, all } = await resolveTargetFrame(tabId, runtime, params.frame, params.ref);
      const { frame: toFrame } = await resolveTargetFrame(tabId, runtime, params.frame, params.to_ref);
      const budget = waitBudget(params);
      await untilReady(tabId, runtime, toFrame, to, () => boxExpression(to, true), budget, signal);
      const fromBox = await untilReady(tabId, runtime, fromFrame, from, () => boxExpression(from), budget, signal);
      const toBox = await untilReady(tabId, runtime, toFrame, to, () => boxExpression(to, false), budget, signal);
      const readProbe = async (frame: ResolvedFrame): Promise<{ drops: number }> => {
        const raw = await evaluateInFrame(tabId, runtime, frame, DRAG_PROBE_EXPRESSION).catch(() => undefined);
        return { drops: isObject(raw) ? Number(raw.drops) || 0 : 0 };
      };
      const beforeFromDrops = (await readProbe(fromFrame)).drops;
      const beforeToDrops = fromFrame.frameId === toFrame.frameId ? beforeFromDrops : (await readProbe(toFrame)).drops;
      const fromOffset =
        fromFrame.alias === "f0" ? { x: 0, y: 0 } : await frameViewportRect(tabId, runtime, fromFrame, all, true);
      const toOffset =
        toFrame.alias === "f0"
          ? { x: 0, y: 0 }
          : toFrame.frameId === fromFrame.frameId
            ? fromOffset
            : await frameViewportRect(tabId, runtime, toFrame, all, false);
      const x1 = fromOffset.x + (typeof fromBox.x === "number" ? fromBox.x : 0);
      const y1 = fromOffset.y + (typeof fromBox.y === "number" ? fromBox.y : 0);
      const x2 = toOffset.x + (typeof toBox.x === "number" ? toBox.x : 0);
      const y2 = toOffset.y + (typeof toBox.y === "number" ? toBox.y : 0);
      const steps = Math.min(60, Math.max(2, typeof params.steps === "number" ? Math.floor(params.steps) : 12));
      const hold = Math.min(1000, Math.max(0, typeof params.hold_ms === "number" ? Math.floor(params.hold_ms) : 100));
      let pressed = false;
      let atX = x1;
      let atY = y1;
      try {
        if (signal.aborted) throw new PageError("ABORTED", "the action was interrupted");
        await cdp(tabId, "Input.dispatchMouseEvent", { type: "mouseMoved", x: x1, y: y1, button: "none", buttons: 0 });
        await cdp(tabId, "Input.dispatchMouseEvent", {
          type: "mousePressed",
          x: x1,
          y: y1,
          button: "left",
          buttons: 1,
          clickCount: 1,
        });
        pressed = true;
        await sleepUnlessAborted(hold, signal);
        for (let i = 1; i <= steps; i++) {
          const t = i / steps;
          atX = x1 + (x2 - x1) * t;
          atY = y1 + (y2 - y1) * t;
          await cdp(tabId, "Input.dispatchMouseEvent", {
            type: "mouseMoved",
            x: atX,
            y: atY,
            button: "left",
            buttons: 1,
          });
          await sleepUnlessAborted(10, signal);
        }
        await sleepUnlessAborted(30, signal);
        await cdp(tabId, "Input.dispatchMouseEvent", {
          type: "mouseReleased",
          x: x2,
          y: y2,
          button: "left",
          buttons: 0,
          clickCount: 1,
        });
        pressed = false;
      } finally {
        if (pressed) {
          await cdp(tabId, "Input.dispatchMouseEvent", {
            type: "mouseReleased",
            x: atX,
            y: atY,
            button: "left",
            buttons: 0,
            clickCount: 1,
          }).catch(() => {});
        }
      }
      await sleep(80);
      const after = await evaluateInFrame(tabId, runtime, fromFrame, currentDocExpression).catch(() => "");
      const docChanged = typeof after === "string" && after !== fromBox.doc;
      if (docChanged) {
        runtime.refDocs.delete(fromFrame.frameId);
        if (fromFrame.alias === "f0") runtime.refDoc = undefined;
      }
      const afterToDrops = (await readProbe(toFrame)).drops;
      return { ok: true, docChanged, drops: Math.max(0, afterToDrops - beforeToDrops) };
    }
    case "page.fill": {
      const runtime = await requireAttached(tabId);
      const target = targetFrom(params, true)!;
      const { frame } = await resolveTargetFrame(tabId, runtime, params.frame, params.ref);
      const text = typeof params.text === "string" ? params.text : "";
      const deadline = Date.now() + waitBudget(params);
      let dialogResult: { dialog?: DialogRecord } = {};
      let filled: Found | undefined;
      while (!filled) {
        // Wait first and arm the dialog answer after: a dialog the page opens
        // on its own during the wait is not the one the model answered.
        await untilReady(tabId, runtime, frame, target, () => fillExpression(target, text, true), Math.max(0, deadline - Date.now()), signal);
        armDialog(runtime, params.dialog);
        try {
          filled = await untilReady(tabId, runtime, frame, target, () => fillExpression(target, text), 0, signal);
        } catch (error) {
          // The field stopped being ready between the two reads.
          const again = error instanceof PageError && error.code === "NOT_READY" && !runtime.lastDialog && Date.now() < deadline;
          if (!again) throw error;
          await sleep(100);
        } finally {
          dialogResult = finishDialog(runtime);
        }
      }
      return {
        ok: true,
        ...(filled?.contenteditable === true
          ? { contenteditable: true, paragraphs: typeof filled.paragraphs === "number" ? filled.paragraphs : 1 }
          : {}),
        ...dialogResult,
      };
    }
    case "page.insert_html": {
      const runtime = await requireAttached(tabId);
      const target = targetFrom(params, true)!;
      const { frame } = await resolveTargetFrame(tabId, runtime, params.frame, params.ref);
      const html = params.html;
      if (typeof html !== "string") throw new PageError("BAD_REQUEST", t("html 必须是字符串。", "html must be a string."));
      if (html.length > 200_000) throw new PageError("BAD_REQUEST", t("html 太长（最多 200000 字符）。", "html is too long (max 200000 characters)."));
      const replace = params.replace !== false;
      const at = typeof params.at === "string" ? params.at : "caret";
      if (at !== "caret" && at !== "end" && at !== "new-block") {
        throw new PageError(
          "BAD_REQUEST",
          t('at 只能是 "caret"、"end" 或 "new-block"。', 'at must be "caret", "end", or "new-block".'),
        );
      }
      if (at !== "caret" && replace) {
        throw new PageError(
          "BAD_REQUEST",
          t(`at:"${at}" 只能和 replace:false 一起用。`, `at:"${at}" is only valid with replace:false.`),
        );
      }
      const waitMs = Math.min(5000, Math.max(0, typeof params.wait_ms === "number" ? Math.floor(params.wait_ms) : 1500));
      const content = await cleanForPaste(html, frame.url);
      const result = await untilReady(
        tabId,
        runtime,
        frame,
        target,
        () => insertHtmlExpression(target, content, replace, waitMs, at),
        waitBudget(params),
        signal,
      );
      if (result.handled !== true && result.fallback !== true) {
        throw new PageError(
          "PASTE_UNHANDLED",
          t(
            "页面没有处理 paste 事件，insertHTML 回退也未生效；目标可能不是可接收粘贴的富文本编辑器。",
            "The page did not handle the paste event and the insertHTML fallback did not apply; the target may not be an editor that accepts pasted HTML.",
          ),
        );
      }
      return { ...result, ok: true };
    }
    case "page.paste_secret": {
      const runtime = await requireAttached(tabId);
      const target = targetFrom(params, true)!;
      const { frame } = await resolveTargetFrame(tabId, runtime, params.frame, params.ref);
      const secret = await readClipboardSecret();
      const result = await untilReady(
        tabId,
        runtime,
        frame,
        target,
        () => pasteSecretExpression(target, secret, params.replace !== false),
        waitBudget(params),
        signal,
      );
      if (result.handled !== true && result.fallback !== true) {
        throw new PageError("PASTE_UNHANDLED", "The field did not handle paste and the insertText fallback did not apply.");
      }
      return { ok: true, frame: frame.alias, handled: result.handled === true, fallback: result.fallback === true };
    }
    case "page.press": {
      const runtime = await requireAttached(tabId);
      const key = typeof params.key === "string" ? params.key : "";
      const text = typeof params.text === "string" ? params.text : "";
      if (text && key) throw new PageError("BAD_REQUEST", t("key 和 text 只能给一个。", "Give key or text, not both."));
      if (!text && !key) throw new PageError("BAD_REQUEST", t("没有指定按键或文本。", "No key or text was given."));
      const target = targetFrom(params, false);
      const { frame } = await resolveTargetFrame(tabId, runtime, params.frame, params.ref);
      if (target) await untilReady(tabId, runtime, frame, target, () => focusExpression(target), waitBudget(params), signal);
      armDialog(runtime, params.dialog);
      let dialogResult: { dialog?: DialogRecord } = {};
      let typed = 0;
      try {
        if (text) {
          const delay = Math.min(500, Math.max(0, typeof params.delay_ms === "number" ? Math.floor(params.delay_ms) : 0));
          typed = await typeText(tabId, text, delay, signal);
        } else {
          const command = typeof params.command === "string" ? params.command : undefined;
          await pressKey(tabId, key, command);
        }
        await sleep(20);
      } finally {
        dialogResult = finishDialog(runtime);
      }
      return { ok: true, ...(typed > 0 ? { typed } : {}), ...dialogResult };
    }
    case "page.scroll": {
      const runtime = await requireAttached(tabId);
      const target = targetFrom(params, false);
      const { frame, all } = await resolveTargetFrame(tabId, runtime, params.frame, params.ref);
      const amount = Math.min(3000, Math.max(1, typeof params.amount === "number" ? Math.floor(params.amount) : 600));
      const direction =
        params.direction === "up" || params.direction === "left" || params.direction === "right"
          ? params.direction
          : "down";
      const deltaX = direction === "left" ? -amount : direction === "right" ? amount : 0;
      const deltaY = direction === "up" ? -amount : direction === "down" ? amount : 0;
      let x: number;
      let y: number;
      if (target) {
        const box = await untilReady(
          tabId,
          runtime,
          frame,
          target,
          () => boxExpression(target, true, true),
          waitBudget(params),
          signal,
        );
        const offset = frame.alias === "f0" ? { x: 0, y: 0 } : await frameViewportRect(tabId, runtime, frame, all, true);
        x = Math.max(1, Math.floor(offset.x + (typeof box.x === "number" ? box.x : 0)));
        y = Math.max(1, Math.floor(offset.y + (typeof box.y === "number" ? box.y : 0)));
      } else {
        const rect = await frameViewportRect(tabId, runtime, frame, all, true);
        x = Math.max(1, Math.floor(rect.x + rect.w / 2));
        y = Math.max(1, Math.floor(rect.y + rect.h / 2));
      }
      await cdp(tabId, "Input.dispatchMouseEvent", { type: "mouseWheel", x, y, deltaX, deltaY });
      await sleep(60);
      if (target) {
        return (await evaluateInFrame(tabId, runtime, frame, containerScrollInfoExpression(target))) ?? {};
      }
      return (await evaluateInFrame(tabId, runtime, frame, scrollInfoExpression)) ?? {};
    }
    case "page.resize": {
      const runtime = await requireAttached(tabId);
      if (params.reset === true) {
        await cdp(tabId, "Emulation.clearDeviceMetricsOverride");
        await cdp(tabId, "Emulation.setTouchEmulationEnabled", { enabled: false }).catch(() => {});
        runtime.emulated = undefined;
      } else {
        const width = Math.min(4000, Math.max(200, typeof params.width === "number" ? Math.floor(params.width) : 0));
        const height = Math.min(4000, Math.max(200, typeof params.height === "number" ? Math.floor(params.height) : 0));
        const deviceScaleFactor = typeof params.device_scale_factor === "number" ? Math.min(4, Math.max(0.5, params.device_scale_factor)) : 1;
        const mobile = params.mobile === true;
        await cdp(tabId, "Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor, mobile });
        await cdp(tabId, "Emulation.setTouchEmulationEnabled", mobile ? { enabled: true, maxTouchPoints: 5 } : { enabled: false }).catch(() => {});
        runtime.emulated = { width, height, deviceScaleFactor, mobile };
      }
      await sleep(80);
      const viewport = await evaluate(tabId, "({ width: innerWidth, height: innerHeight, dpr: devicePixelRatio })").catch(() => undefined);
      return { emulated: runtime.emulated ?? null, viewport: isObject(viewport) ? viewport : null };
    }
    case "page.emulate": {
      const runtime = await requireAttached(tabId);
      if (params.reset === true) {
        await cdp(tabId, "Emulation.setEmulatedMedia", { features: [] });
        await cdp(tabId, "Network.emulateNetworkConditions", {
          offline: false,
          latency: 0,
          downloadThroughput: -1,
          uploadThroughput: -1,
        });
        await cdp(tabId, "Emulation.setCPUThrottlingRate", { rate: 1 });
        runtime.mediaEmulation = undefined;
        runtime.networkEmulation = undefined;
        runtime.cpuRate = undefined;
      } else {
        const current = runtime.mediaEmulation ?? {};
        const media = {
          colorScheme: typeof params.color_scheme === "string" ? params.color_scheme : current.colorScheme,
          reducedMotion: typeof params.reduced_motion === "string" ? params.reduced_motion : current.reducedMotion,
          forcedColors: typeof params.forced_colors === "boolean" ? params.forced_colors : current.forcedColors,
        };
        if (params.color_scheme !== undefined || params.reduced_motion !== undefined || params.forced_colors !== undefined) {
          const features = [
            ...(media.colorScheme ? [{ name: "prefers-color-scheme", value: media.colorScheme }] : []),
            ...(media.reducedMotion ? [{ name: "prefers-reduced-motion", value: media.reducedMotion }] : []),
            ...(media.forcedColors !== undefined ? [{ name: "forced-colors", value: media.forcedColors ? "active" : "none" }] : []),
          ];
          await cdp(tabId, "Emulation.setEmulatedMedia", { features });
          runtime.mediaEmulation = media;
        }
        if (typeof params.network === "string") {
          const presets: Record<string, { offline: boolean; latency: number; downloadThroughput: number; uploadThroughput: number }> = {
            online: { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 },
            offline: { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 },
            "slow-3g": { offline: false, latency: 400, downloadThroughput: 50_000, uploadThroughput: 50_000 },
            "fast-3g": { offline: false, latency: 150, downloadThroughput: 200_000, uploadThroughput: 200_000 },
          };
          const preset = presets[params.network];
          if (!preset) throw new PageError("BAD_REQUEST", "unknown network preset");
          await cdp(tabId, "Network.emulateNetworkConditions", preset);
          runtime.networkEmulation = params.network;
        }
        if (typeof params.cpu_rate === "number") {
          const rate = Math.min(20, Math.max(1, params.cpu_rate));
          await cdp(tabId, "Emulation.setCPUThrottlingRate", { rate });
          runtime.cpuRate = rate;
        }
      }
      await sleep(80);
      return {
        active: {
          ...(runtime.mediaEmulation ? { media: runtime.mediaEmulation } : {}),
          ...(runtime.networkEmulation ? { network: runtime.networkEmulation } : {}),
          ...(runtime.cpuRate !== undefined ? { cpuRate: runtime.cpuRate } : {}),
        },
      };
    }
    case "page.route": {
      const runtime = await requireAttached(tabId);
      const pattern = typeof params.url === "string" ? params.url : "";
      if (!pattern || pattern.length > 2000) throw new PageError("BAD_REQUEST", "url pattern is required");
      const action = params.action === "abort" || params.action === "continue" ? params.action : "fulfill";
      const headers: { name: string; value: string }[] = [];
      if (isObject(params.headers)) {
        for (const [name, value] of Object.entries(params.headers)) if (typeof value === "string") headers.push({ name, value });
      }
      let body: string | undefined;
      if (typeof params.body === "string") body = base64Utf8(params.body);
      if (typeof params.content_type === "string" && !headers.some((h) => h.name.toLowerCase() === "content-type")) {
        headers.push({ name: "Content-Type", value: params.content_type });
      }
      const requestHeaders: Record<string, string> = {};
      if (isObject(params.request_headers)) {
        for (const [name, value] of Object.entries(params.request_headers)) if (typeof value === "string") requestHeaders[name] = value;
      }
      let method: string | undefined;
      if (params.method !== undefined) {
        if (typeof params.method !== "string" || !/^[A-Za-z][A-Za-z0-9-]{0,31}$/.test(params.method.trim())) {
          throw new PageError("BAD_REQUEST", "method must be an HTTP method token");
        }
        method = params.method.trim().toUpperCase();
      }
      const route: Route = {
        id: `r${++runtime.routeSeq}`,
        pattern,
        ...(method ? { method } : {}),
        regex: globToRegExp(pattern),
        action,
        status: typeof params.status === "number" ? Math.min(599, Math.max(100, Math.floor(params.status))) : 200,
        headers,
        ...(body !== undefined ? { body } : {}),
        ...(Object.keys(requestHeaders).length > 0 ? { requestHeaders } : {}),
        ...(typeof params.error === "string" ? { errorReason: params.error } : {}),
        ...(typeof params.times === "number" && params.times >= 1 ? { times: Math.floor(params.times) } : {}),
        hits: 0,
      };
      runtime.routes.push(route);
      try {
        await syncFetch(tabId, runtime);
      } catch (error) {
        runtime.routes = runtime.routes.filter((entry) => entry !== route);
        throw new PageError("ROUTE_FAILED", chromeError(error));
      }
      return { id: route.id, routes: publicRoutes(runtime) };
    }
    case "page.unroute": {
      const runtime = await requireAttached(tabId);
      const id = typeof params.id === "string" ? params.id : "all";
      const before = runtime.routes.length;
      runtime.routes = id === "all" ? [] : runtime.routes.filter((route) => route.id !== id);
      if (runtime.routes.length === before && id !== "all") throw new PageError("NO_ROUTE", `no route ${id} on this page`);
      await syncFetch(tabId, runtime);
      return { removed: before - runtime.routes.length, routes: publicRoutes(runtime) };
    }
    case "page.routes": {
      const runtime = await requireAttached(tabId);
      return { routes: publicRoutes(runtime) };
    }
    case "page.trace.start": {
      const runtime = await requireAttached(tabId);
      if (runtime.tracing) throw new PageError("TRACING", "a trace is already recording on this page");
      const included = [...TRACE_CATEGORIES];
      if (params.screenshots !== false) included.push("disabled-by-default-devtools.screenshot");
      await cdp(tabId, "Tracing.start", {
        transferMode: "ReturnAsStream",
        streamFormat: "json",
        traceConfig: { includedCategories: included, excludedCategories: ["*"] },
      });
      runtime.tracing = { startedAt: Date.now() };
      return { startedAt: runtime.tracing.startedAt };
    }
    case "page.trace.stop": {
      const runtime = await requireAttached(tabId);
      if (!runtime.tracing) throw new PageError("NOT_TRACING", "no trace is recording on this page; start one first");
      const startedAt = runtime.tracing.startedAt;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const stream = new Promise<string | undefined>((resolve) => {
        runtime.traceDone = resolve;
        timer = setTimeout(() => resolve(undefined), 30_000);
      });
      let handle: string | undefined;
      try {
        await cdp(tabId, "Tracing.end");
        handle = await stream;
      } finally {
        if (timer !== undefined) clearTimeout(timer);
        runtime.traceDone = undefined;
        runtime.tracing = undefined;
      }
      if (!handle) throw new PageError("TRACE_FAILED", "Chrome did not hand back the trace");
      return { handle, startedAt, durationMs: Date.now() - startedAt };
    }
    case "page.pdf": {
      await requireAttached(tabId);
      const result = await cdp(tabId, "Page.printToPDF", {
        transferMode: "ReturnAsStream",
        printBackground: params.background !== false,
        landscape: params.landscape === true,
        preferCSSPageSize: true,
      });
      if (typeof result.stream !== "string") throw new PageError("PDF_FAILED", "Chrome returned no PDF");
      return { handle: result.stream };
    }
    case "page.stream.read": {
      await requireAttached(tabId);
      const handle = typeof params.handle === "string" ? params.handle : "";
      const size = Math.min(2 * 1024 * 1024, Math.max(1024, typeof params.size === "number" ? Math.floor(params.size) : 1024 * 1024));
      const chunk = await cdp(tabId, "IO.read", { handle, size });
      return { data: typeof chunk.data === "string" ? chunk.data : "", base64: chunk.base64Encoded === true, eof: chunk.eof === true };
    }
    case "page.stream.close": {
      const handle = typeof params.handle === "string" ? params.handle : "";
      await cdp(tabId, "IO.close", { handle }).catch(() => {});
      return { ok: true };
    }
    case "page.screenshot": {
      const runtime = await requireAttached(tabId);
      const target = targetFrom(params, false);
      const { frame, all } = await resolveTargetFrame(tabId, runtime, params.frame, params.ref);
      const fullPage = params.full_page === true && !target;
      const requestedFormat = params.format === "jpeg" || params.format === "webp" ? params.format : "png";
      const requestedQuality =
        typeof params.quality === "number" && Number.isFinite(params.quality)
          ? Math.min(100, Math.max(1, Math.floor(params.quality)))
          : 80;
      let shot: Record<string, unknown>;
      let mime =
        requestedFormat === "jpeg" ? "image/jpeg" : requestedFormat === "webp" ? "image/webp" : "image/png";
      let clip: { x: number; y: number; width: number; height: number; scale: number } | undefined;
      if (target) {
        const box = await untilReady(
          tabId,
          runtime,
          frame,
          target,
          () => boxExpression(target, true, true),
          waitBudget(params),
          signal,
        );
        const offset = frame.alias === "f0" ? { x: 0, y: 0 } : await frameViewportRect(tabId, runtime, frame, all, true);
        const scrollPos = (await evaluate(tabId, "({ x: window.scrollX, y: window.scrollY })").catch(() => ({
          x: 0,
          y: 0,
        }))) as { x?: number; y?: number };
        const left = typeof box.left === "number" ? box.left : (typeof box.x === "number" ? box.x - (Number(box.w) || 0) / 2 : 0);
        const top = typeof box.top === "number" ? box.top : (typeof box.y === "number" ? box.y - (Number(box.h) || 0) / 2 : 0);
        clip = {
          x: Math.max(0, Math.floor(offset.x + left + (scrollPos.x ?? 0))),
          y: Math.max(0, Math.floor(offset.y + top + (scrollPos.y ?? 0))),
          width: Math.max(1, Math.ceil(Number(box.w) || 1)),
          height: Math.max(1, Math.ceil(Number(box.h) || 1)),
          scale: 1,
        };
      } else if (frame.alias !== "f0") {
        const rect = await frameViewportRect(tabId, runtime, frame, all, true);
        const scrollPos = (await evaluate(tabId, "({ x: window.scrollX, y: window.scrollY })").catch(() => ({
          x: 0,
          y: 0,
        }))) as { x?: number; y?: number };
        clip = {
          x: Math.max(0, Math.floor(rect.x + (scrollPos.x ?? 0))),
          y: Math.max(0, Math.floor(rect.y + (scrollPos.y ?? 0))),
          width: Math.max(1, Math.ceil(rect.w)),
          height: Math.max(1, Math.ceil(rect.h)),
          scale: 1,
        };
      } else if (fullPage) {
        const metrics = await cdp(tabId, "Page.getLayoutMetrics");
        const size = (isObject(metrics.cssContentSize) ? metrics.cssContentSize : metrics.contentSize) as
          | { width?: number; height?: number }
          | undefined;
        clip = { x: 0, y: 0, width: Math.max(1, Math.ceil(size?.width ?? 0)), height: Math.max(1, Math.ceil(size?.height ?? 0)), scale: 1 };
      }
      shot = await cdp(tabId, "Page.captureScreenshot", {
        format: requestedFormat,
        ...(requestedFormat !== "png" ? { quality: requestedQuality } : {}),
        ...(fullPage || target || frame.alias !== "f0" ? { captureBeyondViewport: true } : {}),
        ...(clip ? { clip } : {}),
      });
      if (typeof shot.data !== "string") throw new PageError("PAGE_ERROR", "Chrome returned no screenshot");
      if (shot.data.length > MAX_SCREENSHOT) {
        mime = "image/jpeg";
        shot = await cdp(tabId, "Page.captureScreenshot", {
          format: "jpeg",
          quality: 70,
          ...(fullPage || target || frame.alias !== "f0" ? { captureBeyondViewport: true } : {}),
          ...(clip ? { clip } : {}),
        });
        if (typeof shot.data !== "string" || shot.data.length > MAX_SCREENSHOT) {
          throw new PageError("SCREENSHOT_TOO_LARGE", t("截图太大，无法返回。", "The screenshot is too large to return."));
        }
      }
      const throttle = await readTabThrottleState(tabId);
      return {
        data: shot.data,
        mime,
        frame: frame.alias,
        visibilityState: throttle.visibilityState,
        tabActive: throttle.active,
        ...(throttle.throttled ? { throttled: true } : {}),
      };
    }
    case "page.console": {
      const runtime = await requireAttached(tabId);
      const limit = Math.min(200, Math.max(1, typeof params.limit === "number" ? Math.floor(params.limit) : 50));
      const after = typeof params.after === "number" ? params.after : 0;
      const rawLevels = Array.isArray(params.level)
        ? params.level
        : typeof params.level === "string"
          ? [params.level]
          : [];
      const wanted = new Set(
        rawLevels.filter((value): value is string => typeof value === "string").map((value) => value.toLowerCase()),
      );
      const entries = runtime.consoleEntries
        .filter((entry) => {
          if (entry.seq <= after) return false;
          if (wanted.size === 0) return true;
          const level = entry.level.toLowerCase();
          let group = "log";
          if (level === "error" || level === "assert") group = "error";
          else if (level === "warning" || level === "warn") group = "warning";
          else if (level === "info") group = "info";
          else if (level === "debug" || level === "verbose" || level === "trace") group = "debug";
          return wanted.has(group);
        })
        .slice(-limit);
      return { entries };
    }
    case "page.network": {
      const runtime = await requireAttached(tabId);
      const limit = Math.min(100, Math.max(1, typeof params.limit === "number" ? Math.floor(params.limit) : 30));
      const failedOnly = params.failed_only === true;
      const entries = runtime.networkEntries
        .filter((entry) => !failedOnly || entry.failed !== undefined || (entry.status ?? 0) >= 400)
        .slice(-limit)
        .map((entry) => ({
          seq: entry.seq,
          method: entry.method,
          url: entry.url,
          ...(entry.frame ? { frame: entry.frame } : {}),
          ...(entry.status !== undefined ? { status: entry.status } : {}),
          ...(entry.type !== undefined ? { type: entry.type } : {}),
          ...(entry.durationMs !== undefined ? { durationMs: entry.durationMs } : {}),
          ...(entry.failed !== undefined ? { failed: entry.failed } : {}),
        }));
      const hasDocument = runtime.networkEntries.some((entry) => entry.type === "Document");
      const preAttach = hasDocument ? [] : await readPreAttachTiming(tabId, failedOnly, limit);
      return {
        entries,
        ...(preAttach.length > 0 ? { preAttach } : {}),
      };
    }
    case "page.network.request": {
      const runtime = await requireAttached(tabId);
      const seq = typeof params.seq === "number" && Number.isFinite(params.seq) ? Math.floor(params.seq) : -1;
      const entry = runtime.networkEntries.find((item) => item.seq === seq);
      if (!entry) {
        throw new PageError("NOT_FOUND", `request #${seq} is not in the recent list (the last 250 requests are kept)`);
      }
      const cap = Math.min(100_000, Math.max(100, typeof params.max_chars === "number" ? Math.floor(params.max_chars) : 20_000));
      const key = networkKey(entry.requestId, entry.sessionId);
      const extra = runtime.networkExtras.get(key);
      const requestHeaders = { ...entry.requestHeaders, ...extra?.request };
      const responseHeaders = { ...entry.responseHeaders, ...extra?.response };
      let requestBody = entry.postData;
      let requestBodyTruncated = entry.postDataTruncated === true;
      let requestBodyUnavailable = false;
      if (requestBody === undefined && entry.hasPostData === true) {
        try {
          const payload = await cdp(tabId, "Network.getRequestPostData", { requestId: entry.requestId }, entry.sessionId);
          if (typeof payload.postData === "string") {
            const raw = payload.postData;
            requestBody =
              raw.length > NETWORK_BODY_STORE_LIMIT ? raw.slice(0, NETWORK_BODY_STORE_LIMIT) : raw;
            if (raw.length > NETWORK_BODY_STORE_LIMIT) requestBodyTruncated = true;
          } else {
            requestBodyUnavailable = true;
          }
        } catch {
          requestBodyUnavailable = true;
        }
      }
      let responseBody: string | undefined;
      let responseBodyEncoding: "text" | "base64" | undefined;
      let responseBodyTotalChars: number | undefined;
      let responseBodyBytes: number | undefined;
      let responseBodyTruncated = false;
      let responseBodyError: string | undefined;
      if (entry.failed === undefined) {
        const cached = runtime.responseCache.get(key);
        if (cached) {
          if (cached.base64) {
            const padding = cached.body.endsWith("==") ? 2 : cached.body.endsWith("=") ? 1 : 0;
            responseBodyEncoding = "base64";
            responseBodyBytes = Math.max(0, Math.floor((cached.body.length * 3) / 4) - padding);
          } else {
            responseBodyEncoding = "text";
            responseBodyTotalChars = cached.body.length;
            if (cached.body.length > cap) {
              responseBody = cached.body.slice(0, cap);
              responseBodyTruncated = true;
            } else {
              responseBody = cached.body;
            }
          }
        } else {
          try {
            const payload = await cdp(tabId, "Network.getResponseBody", { requestId: entry.requestId }, entry.sessionId);
            const raw = typeof payload.body === "string" ? payload.body : "";
            if (payload.base64Encoded === true) {
              const padding = raw.endsWith("==") ? 2 : raw.endsWith("=") ? 1 : 0;
              responseBodyEncoding = "base64";
              responseBodyBytes = Math.max(0, Math.floor((raw.length * 3) / 4) - padding);
            } else {
              responseBodyEncoding = "text";
              responseBodyTotalChars = raw.length;
              if (raw.length > cap) {
                responseBody = raw.slice(0, cap);
                responseBodyTruncated = true;
              } else {
                responseBody = raw;
              }
            }
          } catch (error) {
            const rawErr = chromeError(error);
            if (/No resource with given identifier|No data found for resource/i.test(rawErr)) {
              responseBodyError = isCacheableTextResponse(entry)
                ? "not cached: >512KB, evicted from LRU, or Chrome discarded it after navigation"
                : "not cached: binary or non-text/non-XHR/fetch response";
            } else {
              responseBodyError = rawErr.slice(0, 300);
            }
          }
        }
      }
      return {
        seq: entry.seq,
        ...(entry.frame ? { frame: entry.frame } : {}),
        method: entry.method,
        url: entry.url,
        ...(entry.status !== undefined ? { status: entry.status } : {}),
        ...(entry.statusText ? { statusText: entry.statusText } : {}),
        ...(entry.type !== undefined ? { type: entry.type } : {}),
        ...(entry.mimeType ? { mimeType: entry.mimeType } : {}),
        ...(entry.durationMs !== undefined ? { durationMs: entry.durationMs } : {}),
        ...(entry.failed !== undefined ? { failed: entry.failed } : {}),
        requestHeaders,
        responseHeaders,
        ...(requestBody !== undefined ? { requestBody } : {}),
        ...(requestBodyTruncated ? { requestBodyTruncated: true } : {}),
        ...(requestBodyUnavailable ? { requestBodyUnavailable: true } : {}),
        ...(responseBody !== undefined ? { responseBody } : {}),
        ...(responseBodyEncoding !== undefined ? { responseBodyEncoding } : {}),
        ...(responseBodyTotalChars !== undefined ? { responseBodyTotalChars } : {}),
        ...(responseBodyBytes !== undefined ? { responseBodyBytes } : {}),
        ...(responseBodyTruncated ? { responseBodyTruncated: true } : {}),
        ...(responseBodyError ? { responseBodyError } : {}),
      };
    }
    case "page.downloads": {
      const runtime = await requireAttached(tabId);
      const id = typeof params.id === "string" ? params.id : "";
      const waitMs = Math.min(30_000, Math.max(0, typeof params.wait_ms === "number" ? Math.floor(params.wait_ms) : 0));
      const started = Date.now();
      for (;;) {
        assertStillGranted(grant);
        const entries = runtime.downloads.filter((entry) => !id || entry.id === id);
        const settled = id
          ? entries.some((entry) => entry.state !== "in_progress")
          : entries.length > 0 && entries.every((entry) => entry.state !== "in_progress");
        if ((entries.length > 0 && (waitMs === 0 || settled)) || Date.now() - started >= waitMs) {
          return {
            entries: entries.slice(-20).map((entry) => ({
              id: entry.id,
              url: entry.url,
              state: entry.state,
              bytesReceived: entry.bytesReceived,
              totalBytes: entry.totalBytes,
              ...(entry.filename ? { filename: entry.filename } : {}),
              ...(entry.exists !== undefined ? { exists: entry.exists } : {}),
              ...(entry.error ? { error: entry.error } : {}),
            })),
          };
        }
        await sleepUnlessAborted(100, signal);
      }
    }
    case "page.handoff": {
      const reason = typeof params.reason === "string" ? params.reason.slice(0, 500) : "The agent needs you to complete a step in this page.";
      const banner = await showHandoffBanner(tabId, reason).catch(() => false);
      await stopTabLocal(tabId);
      return { ok: true, banner };
    }
    case "page.release":
      return { ok: true };
    default:
      throw new PageError("UNKNOWN_METHOD", `unknown method ${method}`);
  }
}

interface PreAttachNetworkEntry {
  url: string;
  type: string;
  status?: number;
  durationMs?: number;
  transferSize?: number;
}

/**
 * Best-effort summary of requests the page loaded before Strata attached.
 *
 * Uses the standard Performance Timing API inside the already-authorized page,
 * requiring zero extra Chrome permissions. Headers and bodies are unavailable
 * here; callers that need them can reload the page.
 */
async function readPreAttachTiming(
  tabId: number,
  failedOnly: boolean,
  limit: number,
): Promise<PreAttachNetworkEntry[]> {
  try {
    const raw = await evaluate(
      tabId,
      `(() => {
        const out = [];
        const add = (entry, fallbackType) => {
          const url = typeof entry.name === "string" ? entry.name : "";
          if (!/^https?:\\/\\//i.test(url)) return;
          const status = typeof entry.responseStatus === "number" && entry.responseStatus > 0 ? entry.responseStatus : undefined;
          const durationMs = typeof entry.duration === "number" && Number.isFinite(entry.duration) ? Math.round(entry.duration) : undefined;
          const transferSize = typeof entry.transferSize === "number" && entry.transferSize > 0 ? entry.transferSize : undefined;
          const type = (typeof entry.initiatorType === "string" && entry.initiatorType) || fallbackType;
          out.push({ url, type, status, durationMs, transferSize });
        };
        for (const e of performance.getEntriesByType("navigation")) add(e, "document");
        for (const e of performance.getEntriesByType("resource")) add(e, "other");
        return out;
      })()`,
    );
    if (!Array.isArray(raw)) return [];
    const entries: PreAttachNetworkEntry[] = [];
    for (const item of raw) {
      if (!isObject(item) || typeof item.url !== "string" || !isHttpUrl(item.url)) continue;
      const status = typeof item.status === "number" ? item.status : undefined;
      if (failedOnly && (status === undefined || status < 400)) continue;
      entries.push({
        url: item.url,
        type: typeof item.type === "string" ? item.type : "other",
        ...(status !== undefined ? { status } : {}),
        ...(typeof item.durationMs === "number" ? { durationMs: item.durationMs } : {}),
        ...(typeof item.transferSize === "number" ? { transferSize: item.transferSize } : {}),
      });
    }
    return entries.slice(-limit);
  } catch {
    return [];
  }
}

/** Resolve a target without side effects: evaluate only needs it to exist. */
function focusFreeProbe(target: Target): string {
  return readTextExpression(target, "text", 0, 100);
}

const ABORTED_LOAD = "net::ERR_ABORTED";

/** How long a tab may take to close before the call says it did not. */
const CLOSE_WAIT_MS = 10_000;

/**
 * Go somewhere: a URL, back, forward, or a reload.
 *
 * A paused page (or one whose debugger Chrome dropped on an error page) is
 * allowed here — that is how it comes back. Without a debugger the tabs API
 * moves the tab instead and the debugger is attached again once it lands.
 */
async function pageNavigate(tabId: number, params: Record<string, unknown>, signal: AbortSignal): Promise<unknown> {
  needGrant(tabId, true, true);
  const action = params.action === "back" || params.action === "forward" || params.action === "reload" ? params.action : "goto";
  const url = typeof params.url === "string" ? params.url : "";
  if (action === "goto" && !isHttpUrl(url)) throw new PageError("BAD_URL", "url must be http(s)");
  let runtime = runtimes.get(tabId);
  if (!runtime?.attached) {
    if (action === "goto") await chrome.tabs.update(tabId, { url });
    else if (action === "back") await chrome.tabs.goBack(tabId);
    else if (action === "forward") await chrome.tabs.goForward(tabId);
    else await chrome.tabs.reload(tabId, { bypassCache: params.ignore_cache === true });
    await sleep(150);
    await waitForTabComplete(tabId, 15_000, signal);
    await attachDebugger(tabId, () => grants.has(tabId));
    runtime = runtimes.get(tabId);
    let current = url;
    let errorPage = false;
    try {
      const tab = await chrome.tabs.get(tabId);
      if (tab.url) {
        if (tab.url.startsWith("chrome-error://")) {
          errorPage = true;
          current = errorPageUrls.get(tabId) ?? current;
        } else {
          current = tab.url;
          errorPageUrls.delete(tabId);
        }
      }
    } catch {}
    return {
      url: current,
      arrived: true,
      reattached: !!runtime?.attached,
      ...(errorPage ? { errorPage: true } : {}),
    };
  }
  runtime.lastDocument = undefined;
  const gate = waitForNav(tabId, 10_000, signal);
  let errorText: string | undefined;
  let unloadBlocked = false;
  let arrived = false;
  let onBlocked = () => {};
  const blocked = new Promise<boolean>((resolve) => {
    onBlocked = () => {
      unloadBlocked = true;
      resolve(false);
    };
  });
  const leaving = { discardUnsaved: params.discard_unsaved === true, onBlocked };
  runtime.leaving = leaving;
  try {
    if (action === "goto") {
      const result = await cdp(tabId, "Page.navigate", { url });
      if (typeof result.errorText === "string" && result.errorText) errorText = result.errorText;
    } else if (action === "reload") {
      await cdp(tabId, "Page.reload", { ignoreCache: params.ignore_cache === true });
    } else {
      const history = await cdp(tabId, "Page.getNavigationHistory");
      const entries = Array.isArray(history.entries) ? (history.entries as { id?: number }[]) : [];
      const index = (typeof history.currentIndex === "number" ? history.currentIndex : 0) + (action === "back" ? -1 : 1);
      const entry = entries[index];
      if (!entry || typeof entry.id !== "number") {
        throw new PageError("NO_HISTORY", action === "back" ? "there is no earlier page in this tab" : "there is no later page in this tab");
      }
      await cdp(tabId, "Page.navigateToHistoryEntry", { entryId: entry.id });
    }
    const outcomes = [gate, blocked];
    // An aborted load (a download, a 204) never commits, so do not sit out
    // the whole wait; a commit already on its way still gets a moment.
    if (errorText === ABORTED_LOAD) outcomes.push(sleep(1500).then(() => false));
    arrived = await Promise.race(outcomes);
  } finally {
    if (runtime.leaving === leaving) runtime.leaving = undefined;
  }
  if (arrived) await waitForTabComplete(tabId, 8000, signal);
  let current = url;
  let errorPage = errorPageUrls.has(tabId);
  try {
    const tab = await chrome.tabs.get(tabId);
    if (tab.url) {
      if (tab.url.startsWith("chrome-error://")) {
        errorPage = true;
        current = errorPageUrls.get(tabId) ?? current;
      } else {
        current = tab.url;
      }
    }
  } catch {}
  const document = runtimes.get(tabId)?.lastDocument;
  const aborted = !arrived && !unloadBlocked && errorText === ABORTED_LOAD;
  return {
    url: current,
    arrived,
    ...(document && !unloadBlocked && !aborted ? { status: document.status } : {}),
    ...(errorText && !unloadBlocked ? { errorText } : {}),
    ...(unloadBlocked ? { unloadBlocked: true } : {}),
    ...(errorPage ? { errorPage: true } : {}),
  };
}

/**
 * Open a background tab already under the debugger, then load the URL: the
 * first document's requests and console output are recorded from the start,
 * which an attach after the load could never see.
 */
async function pageOpen(
  params: Record<string, unknown>,
  signal: AbortSignal,
): Promise<{ tabId: number; url: string; title: string; status?: number; errorText?: string; errorPage?: boolean }> {
  const url = typeof params.url === "string" ? params.url : "";
  if (!isHttpUrl(url)) throw new PageError("BAD_URL", "url must be http(s)");
  const created = await chrome.tabs.create({ url: "about:blank", active: false });
  const tabId = created.id;
  if (typeof tabId !== "number") throw new PageError("OPEN_FAILED", "Chrome did not create a tab");
  opening.add(tabId);
  // The bridge grants the tab right after this returns; if it never does,
  // do not keep a debugger on a tab nobody can use.
  setTimeout(() => {
    opening.delete(tabId);
    if (!grants.has(tabId)) void detachTab(tabId);
  }, 20_000);
  await attachDebugger(tabId, () => opening.has(tabId) || grants.has(tabId));
  const runtime = runtimes.get(tabId);
  let errorText: string | undefined;
  if (runtime?.attached) {
    const gate = waitForNav(tabId, 12_000, signal);
    const nav = await cdp(tabId, "Page.navigate", { url }).catch(() => undefined);
    if (typeof nav?.errorText === "string" && nav.errorText) errorText = nav.errorText;
    await gate;
  } else {
    await chrome.tabs.update(tabId, { url });
    await sleep(150);
  }
  await waitForTabComplete(tabId, 12_000, signal);
  if (signal.aborted) return { tabId, url, title: "" };
  // Deliberately no tab group: even a one-character group label is a whole
  // chip in the tab strip. The controlled state is shown by a small dot on
  // our toolbar badge (and in the popup's page list) instead.
  let final = created;
  try {
    final = await chrome.tabs.get(tabId);
  } catch {}
  const errorPage = Boolean(final.url?.startsWith("chrome-error://")) || errorPageUrls.has(tabId);
  const finalUrl = final.url && isHttpUrl(final.url) ? final.url : (errorPageUrls.get(tabId) ?? url);
  if (errorPage && isHttpUrl(finalUrl)) errorPageUrls.set(tabId, finalUrl);
  const document = runtimes.get(tabId)?.lastDocument;
  return {
    tabId,
    url: finalUrl,
    title: final.title ?? "",
    ...(document ? { status: document.status } : {}),
    ...(errorText ? { errorText } : {}),
    ...(errorPage ? { errorPage: true } : {}),
  };
}

/** Take control of a tab that an agent action opened. The bridge grants it next. */
async function pageAdopt(
  params: Record<string, unknown>,
  signal: AbortSignal,
): Promise<{ tabId: number; url: string; title: string; errorPage?: boolean }> {
  const tabId = typeof params.tabId === "number" ? params.tabId : -1;
  if (!openedByAction.has(tabId)) throw new PageError("NOT_OPENED", "no agent action opened this tab");
  const read = async () => {
    const tab = await chrome.tabs.get(tabId).catch(() => undefined);
    if (!tab) throw new PageError("CLOSED", "the new tab was closed");
    if (tab.incognito) throw new PageError("INCOGNITO", "the new tab is in an incognito window");
    return tab;
  };
  let tab = await read();
  // A page often opens an empty window first and sends it somewhere later.
  const deadline = Date.now() + 5000;
  while (!isHttpUrl(tab.url ?? "") && !tab.url?.startsWith("chrome-error://") && Date.now() < deadline && !signal.aborted) {
    await sleep(100);
    tab = await read();
  }
  const errorPage = tab.url?.startsWith("chrome-error://") === true;
  if (!errorPage && !isHttpUrl(tab.url ?? "")) {
    throw new PageError("NOT_HTTP", `the new tab is on ${tab.url || "an empty page"}, not an http(s) page`);
  }
  opening.add(tabId);
  setTimeout(() => {
    opening.delete(tabId);
    if (!grants.has(tabId)) void detachTab(tabId);
  }, 20_000);
  await attachDebugger(tabId, () => opening.has(tabId) || grants.has(tabId));
  if (!runtimes.get(tabId)?.attached) {
    throw new PageError("ATTACH_FAILED", "Chrome did not let Agent attach to the new tab; close DevTools on it and try again");
  }
  await waitForTabComplete(tabId, 8000, signal);
  tab = await read();
  const url = errorPage ? (errorPageUrls.get(tabId) ?? tab.pendingUrl ?? "") : (tab.url ?? "");
  return { tabId, url, title: tab.title ?? "", ...(errorPage ? { errorPage: true } : {}) };
}

async function pageClose(params: Record<string, unknown>): Promise<{ ok: boolean; unloadBlocked?: boolean }> {
  const tabId = typeof params.tabId === "number" ? params.tabId : -1;
  if (tabId <= 0) throw new PageError("BAD_REQUEST", "tabId is required");
  const grant = grants.get(tabId);
  if (!grant) throw new PageError("NO_GRANT", "Agent has no grant for this page.");
  if (isLocallyStopped(grant)) throw new PageError("STOPPED", "The reader stopped automation for this page.");
  // The debugger is what answers a page's "leave site?" question; without it
  // Chrome asks the reader and tabs.remove stays pending until they answer.
  if (!runtimes.get(tabId)?.attached) await attachDebugger(tabId, () => grants.has(tabId)).catch(() => {});
  const runtime = runtimes.get(tabId);
  let onBlocked = () => {};
  const blocked = new Promise<"blocked">((resolve) => {
    onBlocked = () => resolve("blocked");
  });
  const leaving = { discardUnsaved: params.discard_unsaved === true, onBlocked };
  if (runtime) runtime.leaving = leaving;
  try {
    const outcome = await Promise.race([
      chrome.tabs.remove(tabId).then(() => "closed" as const),
      blocked,
      sleep(CLOSE_WAIT_MS).then(() => "pending" as const),
    ]);
    if (outcome === "blocked") return { ok: false, unloadBlocked: true };
    if (outcome === "pending") {
      throw new PageError("CLOSE_FAILED", "the tab did not close; Chrome may be asking the reader whether to leave the page");
    }
  } catch (error) {
    if (error instanceof PageError) throw error;
    throw new PageError("CLOSE_FAILED", chromeError(error));
  } finally {
    if (runtime?.leaving === leaving) runtime.leaving = undefined;
  }
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Reader-side actions (popup / context menu)
// ---------------------------------------------------------------------------

function statusSnapshot() {
  return {
    connected,
    connecting,
    paired: !!token,
    server: server ?? "",
    lastError,
    clientId,
    extensionVersion: chrome.runtime.getManifest().version,
    accessMode,
    grants: [...grants.values()],
    tabs: [...tabs.values()],
  };
}

async function pair(serverInput: unknown, codeInput: unknown): Promise<{ ok: boolean; error?: string }> {
  let address: string;
  try {
    address = normalizeServerAddress(serverInput);
  } catch (error) {
    return { ok: false, error: chromeError(error) };
  }
  const code = normalizePairingCode(codeInput);
  if (!code) return { ok: false, error: t("配对码应是 8 位字母和数字。", "The pairing code is 8 letters and digits.") };
  closeSocket();
  if (reconnectTimer !== undefined) clearTimeout(reconnectTimer);
  reconnectTimer = undefined;
  attempts = 0;
  await chrome.storage.local.remove(PAIRING_KEY);
  token = undefined;
  server = address;
  pendingCode = code;
  lastError = "";
  connect();
  return { ok: true };
}

async function forgetPairing(): Promise<void> {
  if (reconnectTimer !== undefined) clearTimeout(reconnectTimer);
  reconnectTimer = undefined;
  pendingCode = undefined;
  token = undefined;
  server = undefined;
  lastError = "";
  await chrome.storage.local.remove(PAIRING_KEY);
  await chrome.alarms.clear(RECONNECT_ALARM);
  closeSocket();
  updateBadge();
}

async function stopAllLocal(): Promise<{ ok: true; revoked: number }> {
  const at = Date.now();
  stops = { ...stops, allAt: at };
  await saveStops();
  const revoked = grants.size;
  grants = new Map();
  await detachAll();
  try {
    await requestBridge("grant.stop-all", {}, 4000);
  } catch {}
  updateBadge();
  return { ok: true, revoked };
}

async function stopTabLocal(tabId: number): Promise<{ ok: true }> {
  const at = Date.now();
  stops = { ...stops, tabs: { ...stops.tabs, [String(tabId)]: at } };
  await saveStops();
  grants.delete(tabId);
  await detachTab(tabId);
  try {
    await requestBridge("grant.revoke", { tabId }, 4000);
  } catch {}
  updateBadge();
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Extension UI messages
// ---------------------------------------------------------------------------

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!isObject(message) || typeof message.type !== "string") return false;
  const reply = (promise: Promise<unknown>) => {
    promise.then(
      (value) => sendResponse(value),
      (error) => sendResponse({ ok: false, error: chromeError(error) }),
    );
    return true;
  };
  switch (message.type) {
    case "status":
      sendResponse(statusSnapshot());
      return false;
    case "pair":
      return reply(pair(message.server, message.code));
    case "forget":
      return reply(forgetPairing().then(() => ({ ok: true })));
    case "stop-all":
      return reply(stopAllLocal());
    case "stop-tab": {
      const tabId = typeof message.tabId === "number" ? message.tabId : -1;
      if (tabId <= 0) {
        sendResponse({ ok: false, error: "tabId is required" });
        return false;
      }
      return reply(stopTabLocal(tabId));
    }
    case "grant": {
      // Handing over a tab is the whole permission decision.
      return reply(
        requestBridge<{ grant?: WireGrant }>("grant.create", { tabId: message.tabId }).then((result) => ({
          ok: true,
          grant: result?.grant,
        })),
      );
    }
    case "set-mode": {
      const mode = message.mode === "strict" || message.mode === "shared" ? message.mode : undefined;
      if (!mode) {
        sendResponse({ ok: false, error: "mode must be strict or shared" });
        return false;
      }
      return reply(
        requestBridge<{ mode?: BrowserAccessMode }>("access-mode.set", { mode }, 5000).then(async (result) => {
          accessMode = result?.mode === "shared" || result?.mode === "strict" ? result.mode : mode;
          if (mode === "shared") {
            // Choosing to share all tabs is a fresh consent; old per-tab stops
            // must not silently exclude them.
            stops = { tabs: {} };
            await saveStops();
          }
          updateBadge();
          return { ok: true, mode: accessMode };
        }),
      );
    }
    default:
      return false;
  }
});

// ---------------------------------------------------------------------------
// Chrome events and context menus
// ---------------------------------------------------------------------------

// tabs.onCreated cannot tell who opened a tab: window.open leaves openerTabId
// out, and the reader's own Ctrl+T sets it. This event names the page itself.
chrome.webNavigation.onCreatedNavigationTarget.addListener((details) => {
  const { sourceTabId, tabId, url } = details;
  if (!grants.has(sourceTabId) || Date.now() > (actingUntil.get(sourceTabId) ?? 0)) return;
  openedByAction.add(tabId);
  sendEvent({ type: "opened", tabId, openerTabId: sourceTabId, url });
});
chrome.tabs.onCreated.addListener(() => scheduleTabs());
chrome.tabs.onUpdated.addListener(() => scheduleTabs());
chrome.tabs.onActivated.addListener(() => scheduleTabs());
chrome.tabs.onRemoved.addListener((tabId) => {
  tabs.delete(tabId);
  errorPageUrls.delete(tabId);
  openedByAction.delete(tabId);
  actingUntil.delete(tabId);
  const runtime = runtimes.get(tabId);
  if (runtime) {
    runtimes.delete(tabId);
    void chrome.debugger.detach({ tabId }).catch(() => {});
  }
  sendEvent({ type: "closed", tabId });
  if (grants.has(tabId)) {
    grants.delete(tabId);
    updateBadge();
  }
  scheduleTabs();
});

function setupMenus(): void {
  void (async () => {
    try {
      await chrome.contextMenus.removeAll();
      chrome.contextMenus.create({ id: "strata-grant", title: t("交给 Agent", "Hand to Agent"), contexts: ["page"] });
      chrome.contextMenus.create({
        id: "strata-stop-tab",
        title: t("Agent：停止并释放此页面", "Agent: stop & release this page"),
        contexts: ["page"],
      });
      chrome.contextMenus.create({
        id: "strata-stop-all",
        title: t("Agent：全部停止", "Agent: stop all automation"),
        contexts: ["page"],
      });
    } catch {}
  })();
}

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId === "strata-grant") {
    if (typeof tab?.id !== "number") return;
    void requestBridge("grant.create", { tabId: tab.id }).catch((error) => {
      lastError = chromeError(error);
      updateBadge();
    });
    return;
  }
  if (info.menuItemId === "strata-stop-tab") {
    if (typeof tab?.id === "number") void stopTabLocal(tab.id);
    return;
  }
  if (info.menuItemId === "strata-stop-all") {
    void stopAllLocal();
  }
});

chrome.runtime.onInstalled.addListener(() => {
  setupMenus();
  void chrome.alarms.create(RECONNECT_ALARM, { periodInMinutes: 0.5 });
  void boot();
});
chrome.runtime.onStartup.addListener(() => {
  setupMenus();
  void boot();
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== RECONNECT_ALARM) return;
  void boot().then(() => {
    if (!connected) connect();
  });
});

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

async function boot(): Promise<void> {
  if (booted) return;
  booted = true;
  try {
    const stored = (await chrome.storage.local.get([PAIRING_KEY, CLIENT_KEY, STOPS_KEY])) as Record<string, unknown>;
    const existing = stored[CLIENT_KEY];
    clientId = typeof existing === "string" && existing.length >= 6 ? existing : `ext_${crypto.randomUUID().replace(/-/g, "")}`;
    if (typeof existing !== "string") await chrome.storage.local.set({ [CLIENT_KEY]: clientId });
    browserSessionId = await ensureBrowserSessionId();
    stops = normalizeStops(stored[STOPS_KEY]);
    const pairing = stored[PAIRING_KEY];
    if (isObject(pairing) && typeof pairing.server === "string" && typeof pairing.token === "string") {
      server = pairing.server;
      token = pairing.token;
      await chrome.alarms.create(RECONNECT_ALARM, { periodInMinutes: 0.5 });
    }
    updateBadge();
    if (server && token) connect();
  } catch (error) {
    lastError = chromeError(error);
  }
}

void boot();

// All the listeners above are registered synchronously, as MV3 requires for
// a service worker that Chrome may wake just to deliver them.
