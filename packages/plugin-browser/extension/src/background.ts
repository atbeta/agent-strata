// The Strata Chrome extension's service worker entry point.
//
// Keeps one WebSocket to the local Strata service (bg/connection.ts), listens
// to Chrome debugger events (bg/debugger-events.ts), dispatches page commands
// (bg/commands/*), and enforces the reader's grants locally.
//
// All Chrome event listeners are registered synchronously at module load, as
// MV3 requires for a service worker Chrome may wake just to deliver them.

import {
  isObject,
  normalizePairingCode,
  type BrowserAccessMode,
  type WireGrant,
} from "../../src/protocol";
import { handleBridgeRequest, setStopTabHandler } from "./bg/commands/lifecycle";
import {
  closeSocket,
  connect,
  detachAll,
  detachTab,
  requestBridge,
  scheduleTabs,
  setBridgeRequestHandler,
  updateBadge,
} from "./bg/connection";
import { registerDebuggerEventListeners } from "./bg/debugger-events";
import {
  CLIENT_KEY,
  PAIRING_KEY,
  RECONNECT_ALARM,
  STOPS_KEY,
  bg,
  chromeError,
  ensureBrowserSessionId,
  normalizeServerAddress,
  normalizeStops,
  saveStops,
  sendEvent,
  t,
} from "./bg/state";

// ---------------------------------------------------------------------------
// Reader-side actions (popup / context menu)
// ---------------------------------------------------------------------------

function statusSnapshot() {
  return {
    connected: bg.connected,
    connecting: bg.connecting,
    paired: !!bg.token,
    server: bg.server ?? "",
    lastError: bg.lastError,
    clientId: bg.clientId,
    extensionVersion: chrome.runtime.getManifest().version,
    accessMode: bg.accessMode,
    grants: [...bg.grants.values()],
    tabs: [...bg.tabs.values()],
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
  if (bg.reconnectTimer !== undefined) clearTimeout(bg.reconnectTimer);
  bg.reconnectTimer = undefined;
  bg.attempts = 0;
  await chrome.storage.local.remove(PAIRING_KEY);
  bg.token = undefined;
  bg.server = address;
  bg.pendingCode = code;
  bg.lastError = "";
  connect();
  return { ok: true };
}

async function forgetPairing(): Promise<void> {
  if (bg.reconnectTimer !== undefined) clearTimeout(bg.reconnectTimer);
  bg.reconnectTimer = undefined;
  bg.pendingCode = undefined;
  bg.token = undefined;
  bg.server = undefined;
  bg.lastError = "";
  await chrome.storage.local.remove(PAIRING_KEY);
  await chrome.alarms.clear(RECONNECT_ALARM);
  closeSocket();
  void updateBadge();
}

async function stopAllLocal(): Promise<{ ok: true; revoked: number }> {
  const at = Date.now();
  bg.stops = { ...bg.stops, allAt: at };
  await saveStops();
  const revoked = bg.grants.size;
  bg.grants = new Map();
  await detachAll();
  try {
    await requestBridge("grant.stop-all", {}, 4000);
  } catch {
    // Local stop timestamp has already been persisted and enforced; bridge reconciles on reconnect.
  }
  void updateBadge();
  return { ok: true, revoked };
}

async function stopTabLocal(tabId: number): Promise<{ ok: true }> {
  const at = Date.now();
  bg.stops = { ...bg.stops, tabs: { ...bg.stops.tabs, [String(tabId)]: at } };
  await saveStops();
  bg.grants.delete(tabId);
  await detachTab(tabId);
  try {
    await requestBridge("grant.revoke", { tabId }, 4000);
  } catch {
    // Local stop timestamp has already been persisted and enforced; bridge reconciles on reconnect.
  }
  void updateBadge();
  return { ok: true };
}

setBridgeRequestHandler(handleBridgeRequest);
setStopTabHandler(stopTabLocal);
registerDebuggerEventListeners();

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
    case "grant":
      return reply(
        requestBridge<{ grant?: WireGrant }>("grant.create", { tabId: message.tabId }).then((result) => ({
          ok: true,
          grant: result?.grant,
        })),
      );
    case "set-mode": {
      const mode = message.mode === "strict" || message.mode === "shared" ? message.mode : undefined;
      if (!mode) {
        sendResponse({ ok: false, error: "mode must be strict or shared" });
        return false;
      }
      return reply(
        requestBridge<{ mode?: BrowserAccessMode }>("access-mode.set", { mode }, 5000).then(async (result) => {
          bg.accessMode = result?.mode === "shared" || result?.mode === "strict" ? result.mode : mode;
          if (mode === "shared") {
            bg.stops = { tabs: {} };
            await saveStops();
          }
          void updateBadge();
          return { ok: true, mode: bg.accessMode };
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

chrome.webNavigation.onCreatedNavigationTarget.addListener((details) => {
  const { sourceTabId, tabId, url } = details;
  if (!bg.grants.has(sourceTabId) || Date.now() > (bg.actingUntil.get(sourceTabId) ?? 0)) return;
  bg.openedByAction.add(tabId);
  sendEvent({ type: "opened", tabId, openerTabId: sourceTabId, url });
});
chrome.tabs.onCreated.addListener(() => scheduleTabs());
chrome.tabs.onUpdated.addListener(() => scheduleTabs());
chrome.tabs.onActivated.addListener(() => scheduleTabs());
chrome.tabs.onRemoved.addListener((tabId) => {
  bg.tabs.delete(tabId);
  bg.errorPageUrls.delete(tabId);
  bg.openedByAction.delete(tabId);
  bg.actingUntil.delete(tabId);
  const runtime = bg.runtimes.get(tabId);
  if (runtime) {
    bg.runtimes.delete(tabId);
    void chrome.debugger.detach({ tabId }).catch(() => {});
  }
  sendEvent({ type: "closed", tabId });
  if (bg.grants.has(tabId)) {
    bg.grants.delete(tabId);
    void updateBadge();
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
    } catch {
      // Context menu registration can race with concurrent startup/install events.
    }
  })();
}

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId === "strata-grant") {
    if (typeof tab?.id !== "number") return;
    void requestBridge("grant.create", { tabId: tab.id }).catch((error) => {
      bg.lastError = chromeError(error);
      void updateBadge();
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
    if (!bg.connected) connect();
  });
});

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

async function boot(): Promise<void> {
  if (bg.booted) return;
  bg.booted = true;
  try {
    const stored = (await chrome.storage.local.get([PAIRING_KEY, CLIENT_KEY, STOPS_KEY])) as Record<string, unknown>;
    const existing = stored[CLIENT_KEY];
    bg.clientId = typeof existing === "string" && existing.length >= 6 ? existing : `ext_${crypto.randomUUID().replace(/-/g, "")}`;
    if (typeof existing !== "string") await chrome.storage.local.set({ [CLIENT_KEY]: bg.clientId });
    bg.browserSessionId = await ensureBrowserSessionId();
    bg.stops = normalizeStops(stored[STOPS_KEY]);
    const pairing = stored[PAIRING_KEY];
    if (isObject(pairing) && typeof pairing.server === "string" && typeof pairing.token === "string") {
      bg.server = pairing.server;
      bg.token = pairing.token;
      await chrome.alarms.create(RECONNECT_ALARM, { periodInMinutes: 0.5 });
    }
    void updateBadge();
    if (bg.server && bg.token) connect();
  } catch (error) {
    bg.lastError = chromeError(error);
  }
}

void boot();
