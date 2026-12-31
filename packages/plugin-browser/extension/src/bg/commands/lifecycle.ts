import { isObject, type RequestFrame, type ResponseFrame, type WireGrant } from "../../../../src/protocol";
import { rafSampleExpression, waitExpression, type WaitConditions } from "../../page-scripts";
import { requireAttached } from "../connection";
import { base64Utf8, globToRegExp, publicRoutes, syncFetch } from "../fetch-routes";
import { evaluateInFrame, readTabThrottleState, resolveTargetFrame } from "../frames";
import { enforceProtectedAction, pageDoctor, showHandoffBanner } from "../input-helpers";
import { pageAdopt, pageClose, pageNavigate, pageOpen } from "../navigation";
import {
  ACTING_METHODS,
  OPENS_AFTER_ACTION_MS,
  PageError,
  TRACE_CATEGORIES,
  assertStillGranted,
  bg,
  cdp,
  chromeError,
  evaluate,
  isMidNavigationError,
  markActionBaseline,
  needGrant,
  sendFrame,
  sleep,
  sleepUnlessAborted,
  type Route,
} from "../state";
import { INSPECT_METHODS, handleInspectMethod } from "./inspect";
import { INTERACT_METHODS, handleInteractMethod } from "./interact";

let stopTabHandler: (tabId: number) => Promise<unknown> = async () => {};

export function setStopTabHandler(handler: (tabId: number) => Promise<unknown>): void {
  stopTabHandler = handler;
}

async function handleLifecycleMethod(
  method: string,
  tabId: number,
  grant: WireGrant,
  params: Record<string, unknown>,
  signal: AbortSignal,
): Promise<unknown> {
  switch (method) {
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
      const httpMethod = typeof params.method === "string" ? params.method.toUpperCase() : "";
      const status =
        typeof params.status === "number" && Number.isInteger(params.status) && params.status >= 100 && params.status <= 599
          ? params.status
          : undefined;
      const explicitAfter =
        typeof params.after === "number" && Number.isFinite(params.after)
          ? Math.max(0, Math.floor(params.after))
          : undefined;
      const after = explicitAfter ?? (params.since_action === true ? (runtime.lastActionSeq ?? 0) : 0);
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
          if (httpMethod && item.method.toUpperCase() !== httpMethod) return false;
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
      let routeMethod: string | undefined;
      if (params.method !== undefined) {
        if (typeof params.method !== "string" || !/^[A-Za-z][A-Za-z0-9-]{0,31}$/.test(params.method.trim())) {
          throw new PageError("BAD_REQUEST", "method must be an HTTP method token");
        }
        routeMethod = params.method.trim().toUpperCase();
      }
      const route: Route = {
        id: `r${++runtime.routeSeq}`,
        pattern,
        ...(routeMethod ? { method: routeMethod } : {}),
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
    case "page.handoff": {
      const reason = typeof params.reason === "string" ? params.reason.slice(0, 500) : "The agent needs you to complete a step in this page.";
      const banner = await showHandoffBanner(tabId, reason).catch(() => false);
      await stopTabHandler(tabId);
      return { ok: true, banner };
    }
    case "page.release":
      return { ok: true };
    default:
      throw new PageError("UNKNOWN_METHOD", `unknown method ${method}`);
  }
}

async function dispatchPageMethod(method: string, params: Record<string, unknown>, signal: AbortSignal): Promise<unknown> {
  if (method === "page.open") return pageOpen(params, signal);
  if (method === "page.adopt") return pageAdopt(params, signal);
  if (method === "page.close") return pageClose(params);
  if (method === "tabs.list") {
    const all = await chrome.tabs.query({}).catch(() => []);
    const existingTabIds = all
      .filter((tab) => typeof tab.id === "number" && !tab.incognito)
      .map((tab) => tab.id as number);
    return { tabs: [...bg.tabs.values()], existingTabIds };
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
    for (const [id, approval] of bg.protectedApprovals) if (approval.expiresAt < Date.now()) bg.protectedApprovals.delete(id);
    bg.protectedApprovals.set(token, { tabId, tool, expiresAt: Date.now() + 30_000 });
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

  if (INSPECT_METHODS.has(method)) return handleInspectMethod(method, tabId, grant, params, signal);
  if (INTERACT_METHODS.has(method)) return handleInteractMethod(method, tabId, params, signal);
  return handleLifecycleMethod(method, tabId, grant, params, signal);
}

async function runPageMethod(method: string, params: Record<string, unknown>, signal: AbortSignal): Promise<unknown> {
  if (!ACTING_METHODS.has(method) || typeof params.tabId !== "number") return dispatchPageMethod(method, params, signal);
  const tabId = params.tabId;
  bg.actingUntil.set(tabId, Number.POSITIVE_INFINITY);
  try {
    return await dispatchPageMethod(method, params, signal);
  } finally {
    bg.actingUntil.set(tabId, Date.now() + OPENS_AFTER_ACTION_MS);
  }
}

export async function handleBridgeRequest(frame: RequestFrame): Promise<void> {
  const controller = new AbortController();
  bg.inFlight.set(frame.id, controller);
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
    bg.inFlight.delete(frame.id);
  }
}
