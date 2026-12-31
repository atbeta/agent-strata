import { isHttpUrl, isObject } from "../../../src/protocol";
import type { NetworkEntry } from "../page-diagnostics";
import { TEXT_OBSERVER_SCRIPT } from "../page-scripts";
import { autoAttachFrames, onRequestPaused, syncFetchIn } from "./fetch-routes";
import {
  NETWORK_BODY_STORE_LIMIT,
  RESPONSE_CACHE_ITEM_MAX,
  RESPONSE_CACHE_TOTAL_MAX,
  bg,
  cdp,
  sendEvent,
  t,
  type CachedResponseBody,
  type ChildSessionInfo,
  type DebuggeeTarget,
  type DownloadRecord,
  type TabRuntime,
  type TextEventEntry,
} from "./state";

export function pushConsole(runtime: TabRuntime, level: string, text: string, frame?: string): void {
  const seq = ++runtime.consoleSeq;
  runtime.consoleEntries.push({ seq, level, text: text.slice(0, 1500), ...(frame && frame !== "f0" ? { frame } : {}) });
  if (runtime.consoleEntries.length > 200) runtime.consoleEntries.shift();
}

export function argumentText(arg: unknown): string {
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

export function networkKey(requestId: string, sessionId?: string): string {
  return `${sessionId ?? ""}:${requestId}`;
}

export function findNetwork(runtime: TabRuntime, requestId: string, sessionId?: string): NetworkEntry | undefined {
  for (let i = runtime.networkEntries.length - 1; i >= 0; i--) {
    const item = runtime.networkEntries[i]!;
    if (item.requestId === requestId && item.sessionId === sessionId) return item;
  }
  return undefined;
}

export function isCacheableTextResponse(entry: NetworkEntry): boolean {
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

export function pushTextEvent(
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

export async function installTextObserver(tabId: number, runtime?: TabRuntime, sessionId?: string): Promise<void> {
  await cdp(tabId, "Runtime.addBinding", { name: "__strataTextEvent" }, sessionId).catch(() => {});
  await cdp(tabId, "Page.addScriptToEvaluateOnNewDocument", { source: TEXT_OBSERVER_SCRIPT }, sessionId).catch(() => {});
  await cdp(tabId, "Runtime.evaluate", { expression: TEXT_OBSERVER_SCRIPT }, sessionId).catch(() => {});
  if (!runtime) return;
  const prefix = `${sessionId ?? ""}:`;
  for (const [key, contextId] of runtime.defaultContexts) {
    if (!key.startsWith(prefix)) continue;
    await cdp(tabId, "Runtime.evaluate", { expression: TEXT_OBSERVER_SCRIPT, contextId }, sessionId).catch(() => {});
  }
}

export function aliasForFrameId(runtime: TabRuntime, frameId: string): string {
  if (runtime.mainFrameId && frameId === runtime.mainFrameId) return "f0";
  let alias = runtime.frameAliasById.get(frameId);
  if (!alias) {
    alias = `f${++runtime.frameAliasSeq}`;
    runtime.frameAliasById.set(frameId, alias);
  }
  return alias;
}

export function frameAliasForSession(runtime: TabRuntime, sessionId: string | undefined): string {
  if (!sessionId) return "f0";
  const child = runtime.childSessions.get(sessionId);
  const fid = child?.mainFrameId ?? child?.targetId;
  if (!fid) return "f0";
  return aliasForFrameId(runtime, fid);
}

export function frameAliasForContext(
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

function onMainFrameNavigated(tabId: number, committed: string, unreachableUrl?: string): void {
  const fallbackUrl = bg.errorPageUrls.get(tabId) ?? bg.grants.get(tabId)?.url ?? bg.tabs.get(tabId)?.url;
  const errorTarget =
    unreachableUrl && isHttpUrl(unreachableUrl)
      ? unreachableUrl
      : fallbackUrl && isHttpUrl(fallbackUrl)
        ? fallbackUrl
        : undefined;
  const errorPage = committed.startsWith("chrome-error://") && !!errorTarget;
  const url = errorPage ? errorTarget! : committed;
  if (errorPage) bg.errorPageUrls.set(tabId, url);
  else bg.errorPageUrls.delete(tabId);
  const runtime = bg.runtimes.get(tabId);
  if (runtime) runtime.refDoc = undefined;
  void (async () => {
    let title = "";
    try {
      const tab = await chrome.tabs.get(tabId);
      if (tab.title) title = tab.title;
      if (isHttpUrl(url)) {
        bg.tabs.set(tabId, {
          tabId,
          title: tab.title ?? "",
          url,
          ...(typeof tab.windowId === "number" ? { windowId: tab.windowId } : {}),
        });
      }
    } catch {
      // Tab may have closed before chrome.tabs.get resolved.
    }
    sendEvent({ type: "navigated", tabId, url, title, ...(errorPage ? { errorPage: true } : {}) });
    for (const waiter of bg.navWaiters.get(tabId) ?? []) waiter();
    bg.navWaiters.delete(tabId);
  })();
}

function resumeTarget(tabId: number, sessionId: string): Promise<unknown> {
  return cdp(tabId, "Runtime.runIfWaitingForDebugger", {}, sessionId).catch(() => {});
}

export function clearContextsForSession(runtime: TabRuntime, sessionKey: string): void {
  const prefix = `${sessionKey}:`;
  for (const key of [...runtime.defaultContexts.keys()]) {
    if (key.startsWith(prefix)) runtime.defaultContexts.delete(key);
  }
  for (const key of [...runtime.contextFrames.keys()]) {
    if (key.startsWith(prefix)) runtime.contextFrames.delete(key);
  }
}

export function removeChildSession(runtime: TabRuntime, sessionId: string, visited = new Set<string>()): void {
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

export function syncChromeDownload(item: chrome.downloads.DownloadItem): void {
  const started = Date.parse(item.startTime);
  for (const runtime of bg.runtimes.values()) {
    for (const record of runtime.downloads) {
      const matchesId = record.downloadId === item.id;
      const matchesUrl =
        record.downloadId === undefined &&
        (record.url === item.url || record.url === item.finalUrl) &&
        Number.isFinite(started) &&
        Math.abs(started - record.startedAt) <= 15_000;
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

export function registerDebuggerEventListeners(): void {
  chrome.downloads.onCreated.addListener((item) => syncChromeDownload(item));
  chrome.downloads.onChanged.addListener((delta) => {
    const known = [...bg.runtimes.values()].some((runtime) => runtime.downloads.some((record) => record.downloadId === delta.id));
    if (!known) return;
    void chrome.downloads.search({ id: delta.id }).then((items) => {
      if (items[0]) syncChromeDownload(items[0]);
    });
  });

  chrome.debugger.onEvent.addListener((source, method, params) => {
    const tabId = source.tabId;
    if (typeof tabId !== "number") return;
    const runtime = bg.runtimes.get(tabId);
    const grant = bg.grants.get(tabId);
    const data = isObject(params) ? params : {};
    const waiting = method === "Target.attachedToTarget" && data.waitingForDebugger === true;
    if (!runtime || (!grant && !bg.opening.has(tabId))) {
      if (waiting && typeof data.sessionId === "string") void resumeTarget(tabId, data.sessionId);
      return;
    }
    const sessionId =
      typeof (source as DebuggeeTarget).sessionId === "string"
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
        } catch {
          // Malformed page binding payload is ignored so page scripts cannot fault the worker.
        }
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
      const activeUntil = bg.actingUntil.get(tabId) ?? 0;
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
    const runtime = bg.runtimes.get(tabId);
    if (!runtime) return;
    bg.runtimes.delete(tabId);
    runtime.traceDone?.(undefined);
    const grant = bg.grants.get(tabId);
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
}
