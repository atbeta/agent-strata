import {
  BROWSER_PROTOCOL,
  isHttpUrl,
  isObject,
  parseFrame,
  type BridgeFrame,
  type HelloFrame,
  type RequestFrame,
  type StateFrame,
  type TabInfo,
  type WireGrant,
} from "../../../src/protocol";
import { installTextObserver } from "./debugger-events";
import { autoAttachFrames } from "./fetch-routes";
import {
  PAIRING_KEY,
  PING_MS,
  PageError,
  RECONNECT_ALARM,
  bg,
  cdp,
  chromeError,
  isLocallyStopped,
  runtimeFor,
  sendEvent,
  t,
  wsUrl,
  type StoredPairing,
  type TabRuntime,
} from "./state";

let onBridgeRequest: (frame: RequestFrame) => Promise<void> = async () => {};

export function setBridgeRequestHandler(handler: (frame: RequestFrame) => Promise<void>): void {
  onBridgeRequest = handler;
}

export async function updateBadge(): Promise<void> {
  const generation = ++bg.badgeGeneration;
  try {
    const text = bg.connected ? "" : bg.token ? "!" : "";
    await chrome.action.setBadgeText({ text });
    await chrome.action.setBadgeBackgroundColor({ color: "#d97706" });
    await chrome.action.setTitle({
      title: bg.connected
        ? t("Agent：已连接", "Agent: connected")
        : bg.token
          ? t("Agent：正在重连…", "Agent: reconnecting…")
          : t("Agent：尚未配对", "Agent: not paired"),
    });
    const tabs = await chrome.tabs.query({});
    if (generation !== bg.badgeGeneration) return;
    for (const tab of tabs) {
      if (typeof tab.id !== "number") continue;
      const grant = bg.grants.get(tab.id);
      const controlled =
        bg.connected && !!grant && (grant.createdBy !== "shared" || bg.runtimes.get(tab.id)?.attached === true);
      await chrome.action.setBadgeText({ tabId: tab.id, text: controlled ? "●" : text });
      await chrome.action.setBadgeBackgroundColor({ tabId: tab.id, color: controlled ? "#2563eb" : "#d97706" });
    }
  } catch {
    // Badge APIs can race with closing tabs or suspending workers.
  }
}

export function stopPing(): void {
  if (bg.pingTimer !== undefined) {
    clearInterval(bg.pingTimer);
    bg.pingTimer = undefined;
  }
}

export function startPing(): void {
  stopPing();
  bg.pingTimer = setInterval(() => {
    if (!bg.connected) return;
    void requestBridge("ping", {}, 8000).catch(() => {});
  }, PING_MS);
}

export function clearPending(error: Error): void {
  for (const [id, pending] of bg.pendingRequests) {
    clearTimeout(pending.timer);
    bg.pendingRequests.delete(id);
    pending.reject(error);
  }
  for (const controller of bg.inFlight.values()) controller.abort();
  bg.inFlight.clear();
}

export function scheduleReconnect(): void {
  if (bg.reconnectTimer !== undefined) return;
  if (!bg.token && !bg.pendingCode) return;
  const delay = Math.min(15_000, 1000 * 2 ** Math.min(bg.attempts, 4));
  bg.attempts += 1;
  bg.reconnectTimer = setTimeout(() => {
    bg.reconnectTimer = undefined;
    void connect();
  }, delay);
}

export function failConnection(message: string): void {
  bg.lastError = message;
  bg.connected = false;
  bg.connecting = false;
  stopPing();
  void updateBadge();
}

export async function detachTab(tabId: number): Promise<void> {
  const runtime = bg.runtimes.get(tabId);
  bg.runtimes.delete(tabId);
  runtime?.traceDone?.(undefined);
  if (!runtime?.attached) return;
  try {
    await chrome.debugger.detach({ tabId });
  } catch {
    // Debugger may already have detached if the tab closed or navigated away.
  }
}

export async function detachAll(): Promise<void> {
  for (const tabId of [...bg.runtimes.keys()]) await detachTab(tabId);
}

async function clearGrantsAfterDisconnect(): Promise<void> {
  bg.grants.clear();
  bg.tabs = new Map();
  bg.errorPageUrls.clear();
  await detachAll();
}

export function closeSocket(): void {
  if (bg.helloTimer !== undefined) clearTimeout(bg.helloTimer);
  bg.helloTimer = undefined;
  const current = bg.socket;
  bg.socket = undefined;
  bg.connected = false;
  bg.connecting = false;
  stopPing();
  if (current) {
    current.onopen = null;
    current.onmessage = null;
    current.onclose = null;
    current.onerror = null;
    try {
      current.close();
    } catch {
      // Socket is already closed.
    }
  }
  clearPending(new Error("Not connected to Agent"));
  void clearGrantsAfterDisconnect();
  void updateBadge();
}

export function connect(): void {
  if (bg.connecting || bg.connected) return;
  if (!bg.server || (!bg.token && !bg.pendingCode)) return;
  const target = wsUrl(bg.server);
  bg.connecting = true;
  let ws: WebSocket;
  try {
    ws = new WebSocket(target);
  } catch (error) {
    bg.connecting = false;
    failConnection(chromeError(error));
    scheduleReconnect();
    return;
  }
  bg.socket = ws;

  ws.onopen = () => {
    if (bg.socket !== ws) return;
    const hello: HelloFrame = {
      t: "hello",
      protocol: BROWSER_PROTOCOL,
      extensionVersion: chrome.runtime.getManifest().version,
      clientId: bg.clientId,
      ...(bg.browserSessionId ? { browserSessionId: bg.browserSessionId } : {}),
      ...(bg.token ? { token: bg.token } : bg.pendingCode ? { code: bg.pendingCode } : {}),
      ...(bg.stops.allAt !== undefined ? { stoppedAt: bg.stops.allAt } : {}),
      stoppedTabs: bg.stops.tabs,
    };
    try {
      ws.send(JSON.stringify(hello));
    } catch (error) {
      failConnection(chromeError(error));
      ws.close();
      return;
    }
    if (bg.helloTimer !== undefined) clearTimeout(bg.helloTimer);
    bg.helloTimer = setTimeout(() => {
      if (bg.socket !== ws || bg.connected) return;
      bg.lastError = t("连接 Agent 超时。请确认桌面端正在运行。", "Agent did not answer in time. Check that the desktop app is running.");
      try {
        ws.close();
      } catch {
        // Socket may already be closing after timeout.
      }
    }, 8000);
  };

  ws.onmessage = (event) => {
    if (bg.socket !== ws || typeof event.data !== "string") return;
    const frame = parseFrame(event.data);
    if (!frame) return;
    bg.inbox = bg.inbox.then(() => onFrame(frame)).catch((error) => {
      bg.lastError = chromeError(error);
    });
  };

  ws.onerror = () => {
    if (bg.socket !== ws) return;
    bg.lastError = t("连接 Agent 失败。请确认桌面端正在运行。", "Could not reach Agent. Check that the desktop app is running.");
  };

  ws.onclose = () => {
    if (bg.socket !== ws) return;
    bg.socket = undefined;
    bg.connecting = false;
    if (!bg.connected) {
      if (bg.pendingCode) {
        bg.pendingCode = undefined;
        if (!bg.lastError) bg.lastError = t("配对失败。请重新生成配对码。", "Pairing failed. Generate a new code and try again.");
      }
    }
    bg.connected = false;
    if (bg.helloTimer !== undefined) clearTimeout(bg.helloTimer);
    bg.helloTimer = undefined;
    stopPing();
    clearPending(new Error("Agent disconnected"));
    void clearGrantsAfterDisconnect();
    void updateBadge();
    scheduleReconnect();
  };
}

async function onFrame(frame: BridgeFrame): Promise<void> {
  switch (frame.t) {
    case "welcome": {
      if (frame.protocol !== BROWSER_PROTOCOL) {
        bg.lastError = t(
          `协议版本不匹配（扩展 ${BROWSER_PROTOCOL}，桌面端 ${String(frame.protocol)}）。请更新扩展。`,
          `Protocol mismatch (extension ${BROWSER_PROTOCOL}, desktop ${String(frame.protocol)}). Update the extension.`,
        );
        closeSocket();
        return;
      }
      bg.connected = true;
      bg.connecting = false;
      bg.attempts = 0;
      bg.lastError = "";
      if (bg.helloTimer !== undefined) clearTimeout(bg.helloTimer);
      bg.helloTimer = undefined;
      if (frame.token) bg.token = frame.token;
      bg.pendingCode = undefined;
      if (bg.server && bg.token) {
        await chrome.storage.local.set({ [PAIRING_KEY]: { server: bg.server, token: bg.token } satisfies StoredPairing });
      }
      await chrome.alarms.create(RECONNECT_ALARM, { periodInMinutes: 0.5 });
      startPing();
      void updateBadge();
      void refreshTabs(true).catch(() => {});
      return;
    }
    case "reject": {
      bg.lastError = frame.message || "Agent refused the connection";
      if (frame.code === "unauthorized" || frame.code === "pairing_code") {
        bg.pendingCode = undefined;
        if (bg.token) {
          bg.token = undefined;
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
      void onBridgeRequest(frame);
      return;
    }
    case "res": {
      const pending = bg.pendingRequests.get(frame.id);
      if (!pending) return;
      bg.pendingRequests.delete(frame.id);
      clearTimeout(pending.timer);
      if (frame.ok) pending.resolve(frame.value);
      else pending.reject(new Error(frame.error?.message || "Agent refused the request"));
      return;
    }
    case "event": {
      const event = (frame as unknown as { event?: { type?: string; id?: string } }).event;
      if (event?.type === "cancel" && typeof event.id === "string") {
        bg.inFlight.get(event.id)?.abort();
      }
      return;
    }
    default:
      return;
  }
}

export function requestBridge<T = unknown>(method: string, params: Record<string, unknown>, timeoutMs = 15_000): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (!bg.socket || bg.socket.readyState !== WebSocket.OPEN || !bg.connected) {
      reject(new Error(t("尚未连接 Agent。", "Agent is not connected.")));
      return;
    }
    const id = `u${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
    const timer = setTimeout(() => {
      bg.pendingRequests.delete(id);
      reject(new Error(t("Agent 没有及时回应。", "Agent did not answer in time.")));
    }, timeoutMs);
    bg.pendingRequests.set(id, { resolve: (value) => resolve(value as T), reject, timer });
    const frame: RequestFrame = { t: "req", id, method, params };
    try {
      bg.socket.send(JSON.stringify(frame));
    } catch (error) {
      bg.pendingRequests.delete(id);
      clearTimeout(timer);
      reject(new Error(chromeError(error)));
    }
  });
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

export async function attachDebugger(tabId: number, stillWanted: () => boolean): Promise<void> {
  if (bg.runtimes.get(tabId)?.attached) return;
  const busy = bg.attaching.get(tabId);
  if (busy) return busy;
  const task = (async () => {
    try {
      await chrome.debugger.attach({ tabId }, "1.3");
    } catch (error) {
      const reason = chromeError(error);
      if (/No tab with id/i.test(reason)) return;
      if (/already attached/i.test(reason) && bg.runtimes.get(tabId)?.attached) return;
      sendEvent({ type: "attach-failed", tabId, reason: friendlyAttachError(reason) });
      return;
    }
    if (!stillWanted()) {
      try {
        await chrome.debugger.detach({ tabId });
      } catch {
        // Tab was revoked or closed before detach completed.
      }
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
      await cdp(tabId, "Emulation.setFocusEmulationEnabled", { enabled: true });
      runtime.domains.add("Emulation");
      await cdp(tabId, "Log.enable");
      runtime.domains.add("Log");
      await cdp(tabId, "Network.enable");
      runtime.domains.add("Network");
      await autoAttachFrames(tabId, runtime).catch(() => {});
      await installTextObserver(tabId, runtime);
      void updateBadge();
    } catch (error) {
      await detachTab(tabId);
      sendEvent({ type: "attach-failed", tabId, reason: friendlyAttachError(chromeError(error)) });
    }
  })();
  bg.attaching.set(tabId, task);
  try {
    await task;
  } finally {
    bg.attaching.delete(tabId);
  }
}

export async function attachTab(tabId: number): Promise<void> {
  const grant = bg.grants.get(tabId);
  if (!grant || grant.status === "blocked") return;
  await attachDebugger(tabId, () => bg.grants.has(tabId));
}

export async function requireAttached(tabId: number): Promise<TabRuntime> {
  let runtime = bg.runtimes.get(tabId);
  if (!runtime?.attached) {
    await attachTab(tabId);
    runtime = bg.runtimes.get(tabId);
  }
  if (!runtime?.attached) {
    throw new PageError("NOT_ATTACHED", t("Chrome 尚未附着到此页面，请稍后重试。", "Chrome is not attached to this page yet; try again."));
  }
  return runtime;
}

async function syncAttachments(): Promise<void> {
  for (const grant of bg.grants.values()) {
    if (grant.status === "blocked") continue;
    if (grant.createdBy === "shared") continue;
    if (!bg.runtimes.get(grant.tabId)?.attached) await attachTab(grant.tabId);
  }
  for (const tabId of [...bg.runtimes.keys()]) {
    const grant = bg.grants.get(tabId);
    if (bg.opening.has(tabId)) continue;
    if (!grant || grant.status === "blocked") await detachTab(tabId);
  }
}

async function applyState(frame: StateFrame): Promise<void> {
  if (frame.mode === "strict" || frame.mode === "shared") bg.accessMode = frame.mode;
  if (Array.isArray(frame.protectedOrigins)) {
    bg.protectedOrigins = new Set(frame.protectedOrigins.filter((origin): origin is string => typeof origin === "string" && isHttpUrl(origin)));
  }
  const next = new Map<number, WireGrant>();
  for (const grant of frame.grants) {
    if (isLocallyStopped(grant)) {
      const key = `${grant.tabId}:${grant.createdAt}`;
      if (!bg.stoppedReports.has(key)) {
        bg.stoppedReports.add(key);
        void requestBridge("grant.revoke", { tabId: grant.tabId }, 4000).catch(() => {});
      }
      continue;
    }
    next.set(grant.tabId, grant);
  }
  for (const tabId of [...bg.runtimes.keys()]) {
    if (!next.has(tabId) && !bg.opening.has(tabId)) await detachTab(tabId);
  }
  bg.grants = next;
  await refreshTabs(false).catch(() => {});
  await syncAttachments();
  if (!bg.legacyGroupsCleaned) {
    bg.legacyGroupsCleaned = true;
    for (const grant of bg.grants.values()) {
      if (grant.createdBy !== "agent") continue;
      try {
        await chrome.tabs.ungroup(grant.tabId);
      } catch {
        // Tab may not be in a legacy group or may have closed.
      }
    }
  }
  void updateBadge();
}

export async function queryTabs(): Promise<TabInfo[]> {
  const found = await chrome.tabs.query({});
  const out: TabInfo[] = [];
  for (const tab of found) {
    if (tab.incognito || typeof tab.id !== "number") continue;
    let url = tab.url;
    if (!url || !isHttpUrl(url)) {
      if (url?.startsWith("chrome-error://") && bg.grants.has(tab.id)) {
        const fallback = bg.errorPageUrls.get(tab.id) ?? bg.grants.get(tab.id)?.url;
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

export async function refreshTabs(push: boolean): Promise<TabInfo[]> {
  const next = await queryTabs();
  bg.tabs = new Map(next.map((tab) => [tab.tabId, tab] as const));
  if (push) sendEvent({ type: "tabs", tabs: next });
  return next;
}

export function scheduleTabs(): void {
  if (bg.tabsTimer !== undefined) clearTimeout(bg.tabsTimer);
  bg.tabsTimer = setTimeout(() => {
    bg.tabsTimer = undefined;
    void refreshTabs(true).catch(() => {});
  }, 150);
}
