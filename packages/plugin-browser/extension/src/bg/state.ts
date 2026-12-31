import {
  errorMessage,
  isObject,
  type BrowserAccessMode,
  type BridgeFrame,
  type TabInfo,
  type WireGrant,
} from "../../../src/protocol";
import type { ConsoleEntry, NetworkEntry } from "../page-diagnostics";

export const PAIRING_KEY = "strata.pairing.v1";
export const CLIENT_KEY = "strata.clientId.v1";
export const SESSION_KEY = "strata.browserSession.v1";
export const STOPS_KEY = "strata.stops.v1";
export const RECONNECT_ALARM = "strata-reconnect";
export const PING_MS = 20_000;
export const STOP_TTL_MS = 7 * 24 * 60 * 60_000;
export const MAX_SCREENSHOT = 4 * 1024 * 1024;
/** Request bodies kept in memory for the detail view are bounded per request. */
export const NETWORK_BODY_STORE_LIMIT = 32 * 1024;
/** Proactive response body cache limits (survives reload / navigation). */
export const RESPONSE_CACHE_ITEM_MAX = 512 * 1024;
export const RESPONSE_CACHE_TOTAL_MAX = 20 * 1024 * 1024;
export const BATCH_WAIT_LIMIT_MS = 38_000;
export const BATCH_HARD_LIMIT_MS = 50_000;
export const OPENS_AFTER_ACTION_MS = 5000;
export const ABORTED_LOAD = "net::ERR_ABORTED";
export const CLOSE_WAIT_MS = 10_000;

export const TRACE_CATEGORIES = [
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

/** Methods that can make a page open another tab. */
export const ACTING_METHODS = new Set([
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

export const PROTECTED_METHODS = new Set([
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

export interface StoredPairing {
  server: string;
  token: string;
}

export interface Stops {
  allAt?: number;
  tabs: Record<string, number>;
}

export interface Route {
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

export interface ChildSessionInfo {
  sessionId: string;
  targetId: string;
  url: string;
  mainFrameId?: string;
  parentSessionId?: string;
  navEpoch: number;
  ready: boolean;
  attaching?: Promise<void>;
}

export interface ResolvedFrame {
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

export interface TextEventEntry {
  seq: number;
  ts: number;
  frame: string;
  kind: "toast" | "aria-live" | "dialog" | "alert";
  text: string;
}

export interface CachedResponseBody {
  body: string;
  base64: boolean;
  bytes: number;
}

export interface DownloadRecord {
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

export interface DialogRecord {
  type: string;
  message: string;
  accepted: boolean;
  prompt_text?: string;
  default_prompt?: string;
}

export interface TabRuntime {
  attached: boolean;
  domains: Set<string>;
  refDocs: Map<string, string>;
  refDoc?: string;
  childSessions: Map<string, ChildSessionInfo>;
  frameAliasById: Map<string, string>;
  frameAliasSeq: number;
  navEpoch: number;
  defaultContexts: Map<string, number>;
  contextFrames: Map<string, string>;
  textEvents: TextEventEntry[];
  textEventSeq: number;
  responseCache: Map<string, CachedResponseBody>;
  responseCacheBytes: number;
  dialog?: string;
  dialogPlan?: { action: "accept" | "dismiss"; promptText?: string };
  leaving?: { discardUnsaved: boolean; onBlocked: () => void };
  lastDialog?: DialogRecord;
  consoleEntries: ConsoleEntry[];
  consoleSeq: number;
  networkEntries: NetworkEntry[];
  networkSeq: number;
  lastActionSeq?: number;
  networkExtras: Map<string, { request?: Record<string, string>; response?: Record<string, string> }>;
  mainFrameId?: string;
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

export type DebuggeeTarget = chrome.debugger.Debuggee & { sessionId?: string };
export type Found = { ok?: boolean; why?: string; retry?: boolean; doc?: string } & Record<string, unknown>;

export interface PreAttachNetworkEntry {
  url: string;
  type: string;
  status?: number;
  durationMs?: number;
  transferSize?: number;
}

export class PageError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "PageError";
  }
}

/** Shared service-worker singleton state across background submodules. */
export const bg = {
  clientId: "",
  browserSessionId: "",
  accessMode: "strict" as BrowserAccessMode,
  protectedOrigins: new Set<string>(),
  protectedApprovals: new Map<string, { tabId: number; tool: string; expiresAt: number }>(),
  server: undefined as string | undefined,
  token: undefined as string | undefined,
  pendingCode: undefined as string | undefined,
  socket: undefined as WebSocket | undefined,
  connected: false,
  connecting: false,
  lastError: "",
  attempts: 0,
  reconnectTimer: undefined as ReturnType<typeof setTimeout> | undefined,
  helloTimer: undefined as ReturnType<typeof setTimeout> | undefined,
  pingTimer: undefined as ReturnType<typeof setInterval> | undefined,
  tabsTimer: undefined as ReturnType<typeof setTimeout> | undefined,
  stops: { tabs: {} } as Stops,
  booted: false,
  inbox: Promise.resolve(),
  grants: new Map<number, WireGrant>(),
  legacyGroupsCleaned: false,
  tabs: new Map<number, TabInfo>(),
  errorPageUrls: new Map<number, string>(),
  runtimes: new Map<number, TabRuntime>(),
  attaching: new Map<number, Promise<void>>(),
  opening: new Set<number>(),
  stoppedReports: new Set<string>(),
  navWaiters: new Map<number, Set<() => void>>(),
  inFlight: new Map<string, AbortController>(),
  pendingRequests: new Map<
    string,
    { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }
  >(),
  actingUntil: new Map<number, number>(),
  openedByAction: new Set<number>(),
  badgeGeneration: 0,
};

export function zh(): boolean {
  try {
    return chrome.i18n.getUILanguage().toLowerCase().startsWith("zh");
  } catch {
    return false;
  }
}

export function t(zhText: string, enText: string): string {
  return zh() ? zhText : enText;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Sleep in short slices so a cancelled action stops instead of holding. */
export async function sleepUnlessAborted(ms: number, signal: AbortSignal): Promise<void> {
  const until = Date.now() + ms;
  for (;;) {
    if (signal.aborted) throw new PageError("ABORTED", "the action was interrupted");
    const left = until - Date.now();
    if (left <= 0) return;
    await sleep(Math.min(50, left));
  }
}

export function chromeError(error: unknown): string {
  return errorMessage(error).replace(/^Error:\s*/, "");
}

export async function cdp(
  tabId: number,
  method: string,
  params: Record<string, unknown> = {},
  sessionId?: string,
): Promise<Record<string, unknown>> {
  const target: DebuggeeTarget = sessionId ? { tabId, sessionId } : { tabId };
  const result = await chrome.debugger.sendCommand(target, method, params);
  return (result ?? {}) as Record<string, unknown>;
}

export async function evaluate(tabId: number, expression: string, sessionId?: string, contextId?: number): Promise<unknown> {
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

export function runtimeFor(tabId: number): TabRuntime {
  let runtime = bg.runtimes.get(tabId);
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
    bg.runtimes.set(tabId, runtime);
  }
  return runtime;
}

export function sendFrame(frame: BridgeFrame): void {
  if (!bg.socket || bg.socket.readyState !== WebSocket.OPEN) return;
  try {
    bg.socket.send(JSON.stringify(frame));
  } catch {
    // Socket may have transitioned to closing; onclose will reconcile state.
  }
}

export function sendEvent(event: Record<string, unknown>): void {
  sendFrame({ t: "event", event } as unknown as BridgeFrame);
}

export function normalizeStops(raw: unknown): Stops {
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

export function isLocallyStopped(grant: WireGrant): boolean {
  if (bg.stops.allAt !== undefined && grant.createdAt <= bg.stops.allAt) return true;
  const tabStop = bg.stops.tabs[String(grant.tabId)];
  return tabStop !== undefined && grant.createdAt <= tabStop;
}

export async function saveStops(): Promise<void> {
  await chrome.storage.local.set({ [STOPS_KEY]: bg.stops });
}

export async function ensureBrowserSessionId(): Promise<string> {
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
  } catch {
    // Fallback to an ephemeral id when chrome.storage.session is unavailable.
  }
  return `bs_${crypto.randomUUID().replace(/-/g, "")}`;
}

/** `127.0.0.1:7700`, localhost, or bracketed IPv6 — loopback only. */
export function normalizeServerAddress(input: unknown): string {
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

export function wsUrl(address: string): string {
  return `ws://${address}/plugins/browser/bridge`;
}

export function needGrant(tabId: number, allowPaused = false, allowBlocked = false): WireGrant {
  const grant = bg.grants.get(tabId);
  if (!grant) throw new PageError("NO_GRANT", t("这个页面没有授权给 Agent。", "Agent has no grant for this page."));
  if (isLocallyStopped(grant)) throw new PageError("STOPPED", t("用户已停止这个页面的自动化。", "The reader stopped automation for this page."));
  if (grant.status === "active" || (allowPaused && grant.status === "paused") || (allowBlocked && grant.status === "blocked")) {
    return grant;
  }
  throw new PageError("PAUSED", grant.reason ?? t("这个页面已暂停。", "This page is paused."));
}

export function assertStillGranted(grant: WireGrant): void {
  if (bg.grants.get(grant.tabId)?.id !== grant.id) {
    throw new PageError("STOPPED", t("用户已停止这个页面的自动化。", "The reader stopped automation for this page."));
  }
  needGrant(grant.tabId);
}

/** Chrome's own errors for a document that is being replaced while a read is running. */
export function isMidNavigationError(error: unknown): boolean {
  return /Inspected target navigated or closed|Cannot find (default execution )?context|Execution context was destroyed|Promise was collected|Session with given id not found/i.test(
    chromeError(error),
  );
}

export function checkRefDoc(runtime: TabRuntime, frameId: string, doc: unknown): void {
  const expected = runtime.refDocs.get(frameId);
  if (!expected || typeof doc !== "string" || doc !== expected) {
    throw new PageError("STALE_REF", t("元素引用已过期，请重新调用 browser_snapshot_page。", "The element reference is stale. Take a fresh browser_snapshot_page."));
  }
}

export function markActionBaseline(tabId: number): void {
  const runtime = bg.runtimes.get(tabId);
  if (runtime) runtime.lastActionSeq = runtime.networkSeq;
}

export function protectedUrl(raw: string | undefined): boolean {
  if (!raw) return false;
  try {
    return bg.protectedOrigins.has(new URL(raw).origin);
  } catch {
    return false;
  }
}
