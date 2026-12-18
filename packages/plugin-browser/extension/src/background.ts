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
  parseFrame,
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
  currentDocExpression,
  fillExpression,
  focusExpression,
  scrollInfoExpression,
  snapshotExpression,
  waitExpression,
} from "./page-scripts";

const PAIRING_KEY = "strata.pairing.v1";
const CLIENT_KEY = "strata.clientId.v1";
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
}

interface NetworkEntry {
  seq: number;
  requestId: string;
  method: string;
  url: string;
  status?: number;
  type?: string;
  startedAt: number;
  durationMs?: number;
  failed?: string;
}

interface TabRuntime {
  attached: boolean;
  domains: Set<string>;
  refDoc?: string;
  dialog?: string;
  consoleEntries: ConsoleEntry[];
  consoleSeq: number;
  networkEntries: NetworkEntry[];
  networkSeq: number;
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
const runtimes = new Map<number, TabRuntime>();
const attaching = new Map<number, Promise<void>>();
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

function chromeError(error: unknown): string {
  return errorMessage(error).replace(/^Error:\s*/, "");
}

async function cdp(tabId: number, method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const result = await chrome.debugger.sendCommand({ tabId }, method, params);
  return (result ?? {}) as Record<string, unknown>;
}

async function evaluate(tabId: number, expression: string): Promise<unknown> {
  const result = await cdp(tabId, "Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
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
    runtime = { attached: false, domains: new Set(), consoleEntries: [], consoleSeq: 0, networkEntries: [], networkSeq: 0 };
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
    throw new Error(t("只能连接本机 Strata（127.0.0.1 / localhost）。", "Strata's Chrome bridge only listens on this machine (127.0.0.1 or localhost)."));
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
        ? t("Strata：已连接", "Strata: connected")
        : token
          ? t("Strata：正在重连…", "Strata: reconnecting…")
          : t("Strata：尚未配对", "Strata: not paired"),
    });
    const tabs = await chrome.tabs.query({});
    if (generation !== badgeGeneration) return;
    for (const tab of tabs) {
      if (typeof tab.id !== "number") continue;
      const controlled = connected && grants.has(tab.id);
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
  clearPending(new Error("Not connected to Strata"));
  void clearGrantsAfterDisconnect();
  updateBadge();
}

async function clearGrantsAfterDisconnect(): Promise<void> {
  grants.clear();
  tabs = new Map();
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
      lastError = t("连接 Strata 超时。请确认桌面端正在运行。", "Strata did not answer in time. Check that the desktop app is running.");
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
    lastError = t("连接 Strata 失败。请确认桌面端正在运行。", "Could not reach Strata. Check that the desktop app is running.");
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
    clearPending(new Error("Strata disconnected"));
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
      lastError = frame.message || "Strata refused the connection";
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
      else pending.reject(new Error(frame.error?.message || "Strata refused the request"));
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
      reject(new Error(t("尚未连接 Strata。", "Strata is not connected.")));
      return;
    }
    const id = `u${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
    const timer = setTimeout(() => {
      pendingRequests.delete(id);
      reject(new Error(t("Strata 没有及时回应。", "Strata did not answer in time.")));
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
    if (!next.has(tabId)) await detachTab(tabId);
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
    if (!runtimes.get(grant.tabId)?.attached) await attachTab(grant.tabId);
  }
  for (const tabId of [...runtimes.keys()]) {
    const grant = grants.get(tabId);
    if (!grant || grant.status === "blocked") await detachTab(tabId);
  }
}

async function attachTab(tabId: number): Promise<void> {
  const grant = grants.get(tabId);
  if (!grant || grant.status === "blocked") return;
  if (runtimes.get(tabId)?.attached) return;
  const busy = attaching.get(tabId);
  if (busy) return busy;
  const task = (async () => {
    try {
      await chrome.debugger.attach({ tabId }, "1.3");
    } catch (error) {
      const reason = chromeError(error);
      if (/No tab with id/i.test(reason)) return;
      sendEvent({ type: "attach-failed", tabId, reason: friendlyAttachError(reason) });
      return;
    }
    if (!grants.has(tabId)) {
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
      await cdp(tabId, "Runtime.enable");
      runtime.domains.add("Runtime");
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
    if (!tab.url || !isHttpUrl(tab.url)) continue;
    out.push({
      tabId: tab.id,
      title: tab.title ?? "",
      url: tab.url,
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

function pushConsole(runtime: TabRuntime, level: string, text: string): void {
  const seq = ++runtime.consoleSeq;
  runtime.consoleEntries.push({ seq, level, text: text.slice(0, 1500) });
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

function findNetwork(runtime: TabRuntime, requestId: string): NetworkEntry | undefined {
  for (let i = runtime.networkEntries.length - 1; i >= 0; i--) {
    if (runtime.networkEntries[i]!.requestId === requestId) return runtime.networkEntries[i]!;
  }
  return undefined;
}

function onMainFrameNavigated(tabId: number, url: string): void {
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
    sendEvent({ type: "navigated", tabId, url, title });
    for (const waiter of navWaiters.get(tabId) ?? []) waiter();
    navWaiters.delete(tabId);
  })();
}

chrome.debugger.onEvent.addListener((source, method, params) => {
  const tabId = source.tabId;
  if (typeof tabId !== "number") return;
  const runtime = runtimes.get(tabId);
  const grant = grants.get(tabId);
  if (!runtime || !grant) return;
  const data = isObject(params) ? params : {};

  if (method === "Page.frameNavigated") {
    const frame = isObject(data.frame) ? data.frame : undefined;
    if (!frame || frame.parentId !== undefined) return;
    if (typeof frame.url === "string") onMainFrameNavigated(tabId, frame.url);
    return;
  }
  if (method === "Page.javascriptDialogOpening") {
    // A JS dialog freezes the page and would hang every later action. Cancel
    // it (never accept on the model's behalf) and leave a note for the next
    // snapshot so the reader and the model can see what happened.
    runtime.dialog = typeof data.message === "string" ? data.message : "JavaScript dialog";
    void cdp(tabId, "Page.handleJavaScriptDialog", { accept: false }).catch(() => {});
    return;
  }
  if (method === "Runtime.consoleAPICalled") {
    const level = typeof data.type === "string" ? data.type : "log";
    const args = Array.isArray(data.args) ? data.args : [];
    pushConsole(runtime, level, args.map(argumentText).join(" "));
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
    pushConsole(runtime, "error", text);
    return;
  }
  if (method === "Log.entryAdded") {
    const entry = isObject(data.entry) ? data.entry : {};
    const level = entry.level === "warning" ? "warning" : typeof entry.level === "string" ? entry.level : "info";
    pushConsole(runtime, level === "verbose" ? "debug" : level, typeof entry.text === "string" ? entry.text : "");
    return;
  }
  if (method === "Network.requestWillBeSent") {
    const id = typeof data.requestId === "string" ? data.requestId : "";
    const request = isObject(data.request) ? data.request : {};
    if (!id || typeof request.url !== "string") return;
    const seq = ++runtime.networkSeq;
    runtime.networkEntries.push({
      seq,
      requestId: id,
      method: typeof request.method === "string" ? request.method : "GET",
      url: request.url,
      type: typeof data.type === "string" ? data.type : "other",
      startedAt: Date.now(),
    });
    if (runtime.networkEntries.length > 250) runtime.networkEntries.shift();
    return;
  }
  if (method === "Network.responseReceived") {
    const id = typeof data.requestId === "string" ? data.requestId : "";
    const entry = id ? findNetwork(runtime, id) : undefined;
    const response = isObject(data.response) ? data.response : {};
    if (entry && typeof response.status === "number") entry.status = response.status;
    if (entry && typeof data.type === "string") entry.type = data.type;
    return;
  }
  if (method === "Network.loadingFinished") {
    const id = typeof data.requestId === "string" ? data.requestId : "";
    const entry = id ? findNetwork(runtime, id) : undefined;
    if (entry) entry.durationMs = Date.now() - entry.startedAt;
    return;
  }
  if (method === "Network.loadingFailed") {
    const id = typeof data.requestId === "string" ? data.requestId : "";
    const entry = id ? findNetwork(runtime, id) : undefined;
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
  if (!runtimes.has(tabId)) return;
  runtimes.delete(tabId);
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
  sendEvent({ type: "detached", tabId, reason: readable });
});

// ---------------------------------------------------------------------------
// Bridge → extension page commands
// ---------------------------------------------------------------------------

function needGrant(tabId: number): WireGrant {
  const grant = grants.get(tabId);
  if (!grant) throw new PageError("NO_GRANT", t("这个页面没有授权给 Strata。", "Strata has no grant for this page."));
  if (isLocallyStopped(grant)) throw new PageError("STOPPED", t("用户已停止这个页面的自动化。", "The reader stopped automation for this page."));
  if (grant.status !== "active") throw new PageError("PAUSED", grant.reason ?? t("这个页面已暂停。", "This page is paused."));
  return grant;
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

function checkRefDoc(runtime: TabRuntime, doc: unknown): void {
  if (!runtime.refDoc || typeof doc !== "string" || doc !== runtime.refDoc) {
    throw new PageError("STALE_REF", t("元素引用已过期，请重新调用 browser_snapshot_page。", "The element reference is stale. Take a fresh browser_snapshot_page."));
  }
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

async function pressKey(tabId: number, chord: string): Promise<void> {
  const parsed = parseKeyChord(chord);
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

async function runPageMethod(method: string, params: Record<string, unknown>, signal: AbortSignal): Promise<unknown> {
  if (method === "page.open") return pageOpen(params, signal);
  if (method === "page.close") return pageClose(params);
  if (method === "tabs.list") return { tabs: [...tabs.values()] };

  const tabId = typeof params.tabId === "number" ? params.tabId : -1;
  if (tabId <= 0) throw new PageError("BAD_REQUEST", "tabId is required");
  const grant = needGrant(tabId);

  switch (method) {
    case "page.snapshot": {
      const runtime = await requireAttached(tabId);
      const max = Math.min(500, Math.max(1, typeof params.max_elements === "number" ? Math.floor(params.max_elements) : 200));
      const value = await evaluate(tabId, snapshotExpression(max));
      if (!isObject(value)) throw new PageError("PAGE_ERROR", "the page returned no snapshot");
      runtime.refDoc = typeof value.doc === "string" ? value.doc : undefined;
      if (runtime.dialog) {
        const dialog = runtime.dialog;
        runtime.dialog = undefined;
        return { ...(value as Record<string, unknown>), dialog };
      }
      return value;
    }
    case "page.wait": {
      const conditions: { text?: string; selector?: string; url_contains?: string } = {};
      if (typeof params.text === "string") conditions.text = params.text;
      if (typeof params.selector === "string") conditions.selector = params.selector;
      if (typeof params.url_contains === "string") conditions.url_contains = params.url_contains;
      if (Object.keys(conditions).length === 0) throw new PageError("BAD_REQUEST", "nothing to wait for");
      const timeout = Math.min(30_000, Math.max(50, typeof params.timeout_ms === "number" ? params.timeout_ms : 5000));
      const started = Date.now();
      const expression = waitExpression(conditions);
      while (Date.now() - started < timeout) {
        if (signal.aborted) throw new PageError("ABORTED", "wait was interrupted");
        if (grants.get(tabId) !== grant || isLocallyStopped(grant)) {
          throw new PageError("STOPPED", t("用户已停止这个页面的自动化。", "The reader stopped automation for this page."));
        }
        let met = false;
        try {
          met = (await evaluate(tabId, expression)) === true;
        } catch (error) {
          if (error instanceof PageError && error.code === "PAGE_ERROR") {
            // A page that is mid-navigation may not have a document yet.
            met = false;
          } else throw error;
        }
        if (met) return { met: true, waitedMs: Date.now() - started };
        await sleep(200);
      }
      return { met: false, waitedMs: Date.now() - started };
    }
    case "page.click": {
      const runtime = await requireAttached(tabId);
      const ref = typeof params.ref === "string" ? params.ref : "";
      if (!/^e\d{1,5}$/.test(ref)) throw new PageError("BAD_REF", "ref must look like e3");
      const box = await evaluate(tabId, boxExpression(ref));
      if (!isObject(box) || box.ok !== true) {
        const why = isObject(box) && typeof box.why === "string" ? box.why : "not on the page";
        throw new PageError(why.includes("snapshot") ? "STALE_REF" : "BAD_REF", `${why}. Take a fresh browser_snapshot_page.`);
      }
      checkRefDoc(runtime, box.doc);
      const before = typeof box.doc === "string" ? box.doc : "";
      const x = typeof box.x === "number" ? box.x : 0;
      const y = typeof box.y === "number" ? box.y : 0;
      await cdp(tabId, "Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "none", buttons: 0 });
      await cdp(tabId, "Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1 });
      await cdp(tabId, "Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount: 1 });
      await sleep(30);
      const after = await evaluate(tabId, currentDocExpression).catch(() => "");
      if (typeof after === "string" && after !== before) runtime.refDoc = undefined;
      return { ok: true, docChanged: typeof after === "string" && after !== before };
    }
    case "page.fill": {
      const runtime = await requireAttached(tabId);
      const ref = typeof params.ref === "string" ? params.ref : "";
      const text = typeof params.text === "string" ? params.text : "";
      if (!/^e\d{1,5}$/.test(ref)) throw new PageError("BAD_REF", "ref must look like e3");
      if (!runtime.refDoc) throw new PageError("STALE_REF", "Take a fresh browser_snapshot_page before filling an element.");
      const result = await evaluate(tabId, fillExpression(ref, text));
      if (!isObject(result) || result.ok !== true) {
        const why = isObject(result) && typeof result.why === "string" ? result.why : "could not fill the element";
        throw new PageError(why.includes("snapshot") ? "STALE_REF" : "BAD_REF", `${why}. Take a fresh browser_snapshot_page.`);
      }
      checkRefDoc(runtime, result.doc);
      return { ok: true };
    }
    case "page.press": {
      const runtime = await requireAttached(tabId);
      const key = typeof params.key === "string" ? params.key : "";
      if (typeof params.ref === "string") {
        if (!/^e\d{1,5}$/.test(params.ref)) throw new PageError("BAD_REF", "ref must look like e3");
        if (!runtime.refDoc) throw new PageError("STALE_REF", "Take a fresh browser_snapshot_page before focusing an element.");
        const result = await evaluate(tabId, focusExpression(params.ref));
        if (!isObject(result) || result.ok !== true) {
          const why = isObject(result) && typeof result.why === "string" ? result.why : "could not focus the element";
          throw new PageError(why.includes("snapshot") ? "STALE_REF" : "BAD_REF", `${why}. Take a fresh browser_snapshot_page.`);
        }
        checkRefDoc(runtime, result.doc);
      }
      await pressKey(tabId, key);
      await sleep(20);
      return { ok: true };
    }
    case "page.scroll": {
      await requireAttached(tabId);
      const amount = Math.min(3000, Math.max(1, typeof params.amount === "number" ? Math.floor(params.amount) : 600));
      const up = params.direction === "up";
      const size = (await evaluate(tabId, "({ w: innerWidth, h: innerHeight })")) as { w?: number; h?: number } | undefined;
      const x = Math.max(1, Math.floor((size?.w ?? 800) / 2));
      const y = Math.max(1, Math.floor((size?.h ?? 600) / 2));
      await cdp(tabId, "Input.dispatchMouseEvent", { type: "mouseWheel", x, y, deltaX: 0, deltaY: up ? -amount : amount });
      await sleep(60);
      return (await evaluate(tabId, scrollInfoExpression)) ?? {};
    }
    case "page.navigate": {
      const url = typeof params.url === "string" ? params.url : "";
      if (!isHttpUrl(url)) throw new PageError("BAD_URL", "url must be http(s)");
      const gate = waitForNav(tabId, 8000, signal);
      const result = await cdp(tabId, "Page.navigate", { url });
      if (typeof result.errorText === "string" && result.errorText) throw new PageError("NAVIGATION_FAILED", result.errorText);
      const arrived = await gate;
      if (arrived) await sleep(60);
      let current = url;
      try {
        const tab = await chrome.tabs.get(tabId);
        if (tab.url) current = tab.url;
      } catch {}
      return { url: current, arrived };
    }
    case "page.screenshot": {
      await requireAttached(tabId);
      const fullPage = params.full_page === true;
      let shot: Record<string, unknown>;
      let mime = "image/png";
      if (fullPage) {
        const metrics = await cdp(tabId, "Page.getLayoutMetrics");
        const size = (isObject(metrics.cssContentSize) ? metrics.cssContentSize : metrics.contentSize) as
          | { width?: number; height?: number }
          | undefined;
        const clip = { x: 0, y: 0, width: Math.max(1, Math.ceil(size?.width ?? 0)), height: Math.max(1, Math.ceil(size?.height ?? 0)), scale: 1 };
        shot = await cdp(tabId, "Page.captureScreenshot", { format: "png", captureBeyondViewport: true, clip });
      } else {
        shot = await cdp(tabId, "Page.captureScreenshot", { format: "png" });
      }
      if (typeof shot.data !== "string") throw new PageError("PAGE_ERROR", "Chrome returned no screenshot");
      if (shot.data.length > MAX_SCREENSHOT) {
        mime = "image/jpeg";
        shot = await cdp(tabId, "Page.captureScreenshot", {
          format: "jpeg",
          quality: 70,
          ...(fullPage ? { captureBeyondViewport: true } : {}),
        });
        if (typeof shot.data !== "string" || shot.data.length > MAX_SCREENSHOT) {
          throw new PageError("SCREENSHOT_TOO_LARGE", t("截图太大，无法返回。", "The screenshot is too large to return."));
        }
      }
      return { data: shot.data, mime };
    }
    case "page.console": {
      const runtime = await requireAttached(tabId);
      const limit = Math.min(200, Math.max(1, typeof params.limit === "number" ? Math.floor(params.limit) : 50));
      const after = typeof params.after === "number" ? params.after : 0;
      const entries = runtime.consoleEntries.filter((entry) => entry.seq > after).slice(-limit);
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
          ...(entry.status !== undefined ? { status: entry.status } : {}),
          ...(entry.type !== undefined ? { type: entry.type } : {}),
          ...(entry.durationMs !== undefined ? { durationMs: entry.durationMs } : {}),
          ...(entry.failed !== undefined ? { failed: entry.failed } : {}),
        }));
      return { entries };
    }
    case "page.release":
      return { ok: true };
    default:
      throw new PageError("UNKNOWN_METHOD", `unknown method ${method}`);
  }
}

async function pageOpen(params: Record<string, unknown>, signal: AbortSignal): Promise<{ tabId: number; url: string; title: string }> {
  const url = typeof params.url === "string" ? params.url : "";
  if (!isHttpUrl(url)) throw new PageError("BAD_URL", "url must be http(s)");
  const created = await chrome.tabs.create({ url, active: false });
  const tabId = created.id;
  if (typeof tabId !== "number") throw new PageError("OPEN_FAILED", "Chrome did not create a tab");
  await waitForTabComplete(tabId, 12_000, signal);
  if (signal.aborted) return { tabId, url, title: "" };
  // Deliberately no tab group: even a one-character group label is a whole
  // chip in the tab strip. The controlled state is shown by a small dot on
  // our toolbar badge (and in the popup's page list) instead.
  let final = created;
  try {
    final = await chrome.tabs.get(tabId);
  } catch {}
  return { tabId, url: final.url ?? url, title: final.title ?? "" };
}

async function pageClose(params: Record<string, unknown>): Promise<{ ok: boolean }> {
  const tabId = typeof params.tabId === "number" ? params.tabId : -1;
  if (tabId <= 0) throw new PageError("BAD_REQUEST", "tabId is required");
  const grant = grants.get(tabId);
  if (!grant) throw new PageError("NO_GRANT", "Strata has no grant for this page.");
  if (isLocallyStopped(grant)) throw new PageError("STOPPED", "The reader stopped automation for this page.");
  try {
    await chrome.tabs.remove(tabId);
  } catch (error) {
    throw new PageError("CLOSE_FAILED", chromeError(error));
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
    default:
      return false;
  }
});

// ---------------------------------------------------------------------------
// Chrome events and context menus
// ---------------------------------------------------------------------------

chrome.tabs.onCreated.addListener(() => scheduleTabs());
chrome.tabs.onUpdated.addListener(() => scheduleTabs());
chrome.tabs.onActivated.addListener(() => scheduleTabs());
chrome.tabs.onRemoved.addListener((tabId) => {
  tabs.delete(tabId);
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
      chrome.contextMenus.create({ id: "strata-grant", title: t("交给 Agent Strata", "Hand to Agent Strata"), contexts: ["page"] });
      chrome.contextMenus.create({
        id: "strata-stop-tab",
        title: t("Agent Strata：停止并释放此页面", "Agent Strata: stop & release this page"),
        contexts: ["page"],
      });
      chrome.contextMenus.create({
        id: "strata-stop-all",
        title: t("Agent Strata：全部停止", "Agent Strata: stop all automation"),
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
