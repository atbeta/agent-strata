import { isObject, parseElementRef, type WireGrant } from "../../../../src/protocol";
import { consoleMessages, networkSummary } from "../../page-diagnostics";
import {
  boxExpression,
  readTextExpression,
  resolveElementExpression,
  snapshotExpression,
} from "../../page-scripts";
import { requireAttached } from "../connection";
import { isCacheableTextResponse, networkKey } from "../debugger-events";
import {
  buildAccessibilityTree,
  evaluateInFrame,
  focusFreeProbe,
  frameViewportRect,
  listFrames,
  readPreAttachTiming,
  readTabThrottleState,
  resolveContextId,
  resolveTargetFrame,
  targetFrom,
  untilReady,
  waitBudget,
} from "../frames";
import {
  MAX_SCREENSHOT,
  NETWORK_BODY_STORE_LIMIT,
  PageError,
  assertStillGranted,
  cdp,
  chromeError,
  evaluate,
  sleep,
  sleepUnlessAborted,
  t,
} from "../state";

export const INSPECT_METHODS = new Set([
  "page.frames",
  "page.text_events",
  "page.snapshot",
  "page.text",
  "page.evaluate",
  "page.screenshot",
  "page.console",
  "page.network",
  "page.network.request",
  "page.downloads",
]);

export async function handleInspectMethod(
  method: string,
  tabId: number,
  grant: WireGrant,
  params: Record<string, unknown>,
  signal: AbortSignal,
): Promise<unknown> {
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
        source = `((value) => (typeof value === "function" ? value() : value))(\n(${code}\n))`;
      }
      const contextId = await resolveContextId(tabId, runtime, frame);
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
      return { entries: consoleMessages(runtime.consoleEntries, params) };
    }
    case "page.network": {
      const runtime = await requireAttached(tabId);
      const { entries, hasDocument, failedOnly, limit } = networkSummary(runtime.networkEntries, params);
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
    default:
      throw new PageError("UNKNOWN_METHOD", `unknown method ${method}`);
  }
}
