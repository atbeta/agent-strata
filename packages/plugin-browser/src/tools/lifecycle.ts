import { appendFileSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ToolCallResult } from "@agent-strata/plugin-sdk";
import {
  BrowserError,
  KEEP_ARTIFACTS,
  MAX_ARTIFACT_BYTES,
  batchStepProblem,
  expectationIn,
  intIn,
  pauseNoteFor,
  responseConditionIn,
  responseLineFor,
  routeLinesFor,
  stringRecord,
  validVisibility,
  type BrowserGrant,
  type OpenedPage,
} from "../bridge-types";
import { validateBrowserToolInput } from "../input-check";
import { errorMessage, isHttpUrl, isObject, originOf, textIn } from "../protocol";
import type { BridgeToolHost } from "./types";

function artifactsDir(host: BridgeToolHost): string {
  const dir = join(host.dataDir, "artifacts");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

function artifactPath(host: BridgeToolHost, kind: string, grant: BrowserGrant, ext: string): string {
  const stamp = new Date(host.now()).toISOString().replace(/[:.]/g, "-").replace(/Z$/, "");
  return join(artifactsDir(host), `${kind}-${grant.id}-${stamp}.${ext}`);
}

function pruneArtifacts(host: BridgeToolHost): void {
  try {
    const dir = artifactsDir(host);
    const files = readdirSync(dir)
      .map((name) => ({ path: join(dir, name), at: statSync(join(dir, name)).mtimeMs }))
      .sort((a, b) => b.at - a.at);
    for (const file of files.slice(KEEP_ARTIFACTS)) rmSync(file.path, { force: true });
  } catch (error) {
    host.logger?.warn("could not prune browser artifacts", errorMessage(error));
  }
}

/** Read a Chrome IO stream into a file, chunk by chunk over the bridge. */
async function saveStream(
  host: BridgeToolHost,
  grant: BrowserGrant,
  handle: string,
  path: string,
  signal?: AbortSignal,
): Promise<{ bytes: number; cut: boolean }> {
  writeFileSync(path, "", { mode: 0o600 });
  let bytes = 0;
  let cut = false;
  try {
    for (;;) {
      const chunk = await host.sendToGrant<{ data?: string; base64?: boolean; eof?: boolean }>(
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
    await host.sendToGrant(grant, "page.stream.close", { handle }).catch(() => {});
    pruneArtifacts(host);
  }
  return { bytes, cut };
}

async function navigationEpoch(host: BridgeToolHost, grant: BrowserGrant, signal?: AbortSignal): Promise<number> {
  const result = await host.sendToGrant<{ navEpoch?: number }>(grant, "page.doctor", {}, signal);
  return typeof result.navEpoch === "number" ? result.navEpoch : -1;
}

export async function activateTool(
  host: BridgeToolHost,
  input: Record<string, unknown>,
  sessionId: string,
  signal?: AbortSignal,
): Promise<ToolCallResult> {
  const grant = host.resolveTargets(sessionId, input.page)[0]!;
  host.requireActive(grant);
  host.requireExtensionFor(grant, [1, 4], "browser_activate");
  const focusWindow = input.focus_window !== false;
  const result = await host.sendToGrant<{
    beforeVisibility?: string;
    beforeActive?: boolean;
    afterVisibility?: string;
    afterActive?: boolean;
    fps?: number;
    maxGapMs?: number;
    throttled?: boolean;
  }>(grant, "page.activate", { focus_window: focusWindow }, signal);
  host.touch(grant);
  const before = validVisibility(result?.beforeVisibility);
  const after = validVisibility(result?.afterVisibility);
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

export async function waitResponseTool(
  host: BridgeToolHost,
  input: Record<string, unknown>,
  sessionId: string,
  signal?: AbortSignal,
): Promise<ToolCallResult> {
  const grant = host.resolveTargets(sessionId, input.page)[0]!;
  host.requireActive(grant);
  host.requireExtensionFor(grant, [1, 6], "browser_wait_response");
  const condition = responseConditionIn(input);
  const after = intIn(input.after, 0, 0, Number.MAX_SAFE_INTEGER);
  const result = await host.sendToGrant<{ met?: boolean; waitedMs?: number; entry?: unknown }>(
    grant,
    "page.wait_response",
    { ...condition, after, timeout_ms: intIn(input.timeout_ms, 5000, 50, 30_000) },
    signal,
    45_000,
  );
  host.touch(grant);
  const waited = Math.round(result?.waitedMs ?? 0);
  return {
    output: result?.met
      ? `Response matched after ${waited} ms: ${responseLineFor(result.entry)}`
      : `No matching response within ${waited} ms (after request #${after}).`,
  };
}

export async function assertTool(
  host: BridgeToolHost,
  input: Record<string, unknown>,
  sessionId: string,
  signal?: AbortSignal,
): Promise<ToolCallResult> {
  const grant = host.resolveTargets(sessionId, input.page)[0]!;
  host.requireActive(grant);
  host.requireExtensionFor(grant, [1, 6], "browser_assert");
  const expected = expectationIn(input);
  const responseAfter =
    input.after === undefined ? "last_action" : intIn(input.after, 0, 0, Number.MAX_SAFE_INTEGER);
  const checked = await host.checkExpectation(grant, expected, host.frameIn(input, grant), responseAfter, signal);
  return { ...checked, output: `${checked.isError ? "Assertion failed" : "Assertion passed"}:\n${checked.output}` };
}

export async function batchTool(
  host: BridgeToolHost,
  input: Record<string, unknown>,
  sessionId: string,
  signal?: AbortSignal,
): Promise<ToolCallResult> {
  const steps = host.batchSteps(input, sessionId);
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
  const grant = host.resolveTargets(sessionId, input.page)[0]!;
  host.requireActive(grant);
  host.requireExtensionFor(grant, [1, 6], "browser_batch");
  const deadline = Date.now() + 90_000;
  const lines = [`Batch on page ${grant.id}: ${steps.length} authorized step${steps.length === 1 ? "" : "s"}.`];
  for (let index = 0; index < steps.length; index++) {
    if (signal?.aborted) throw new BrowserError("The batch was interrupted; earlier steps may have completed.", "aborted", 499, true);
    if (Date.now() >= deadline) {
      lines.push(`Stopped before step ${index + 1}: the 90-second batch budget was exhausted.`);
      return { output: lines.join("\n"), isError: true };
    }
    const step = steps[index]!;
    const before = await navigationEpoch(host, grant, signal);
    if (typeof step.input.__browserApproval === "string") {
      step.input.__browserApproval = await host.issueApproval(grant, step.tool);
    }
    const result = await host.callTool(step.tool, step.input, sessionId, signal);
    const output = result.output.length > 4000 ? `${result.output.slice(0, 4000)}\n… step output truncated` : result.output;
    lines.push(`Step ${index + 1} · ${step.tool}:\n${output}`);
    if (result.isError) {
      lines.push(`Stopped after step ${index + 1}; later steps were not executed.`);
      return { output: lines.join("\n"), isError: true };
    }
    const after = await navigationEpoch(host, grant, signal);
    if (before !== after) {
      lines.push(`Stopped after step ${index + 1}: the page navigated; later steps were not executed.`);
      return { output: lines.join("\n"), isError: true };
    }
  }
  lines.push(`Batch completed: ${steps.length}/${steps.length} steps succeeded.`);
  return { output: lines.join("\n") };
}

export async function waitTool(
  host: BridgeToolHost,
  input: Record<string, unknown>,
  sessionId: string,
  signal?: AbortSignal,
): Promise<ToolCallResult> {
  const grant = host.resolveTargets(sessionId, input.page)[0]!;
  host.requireActive(grant);
  const frame = host.frameIn(input, grant);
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
  const result = await host.sendToGrant<{ met?: boolean; waitedMs?: number }>(grant, "page.wait", params, signal);
  host.touch(grant);
  const waited = typeof result?.waitedMs === "number" ? Math.round(result.waitedMs) : params.timeout_ms;
  return {
    output: result?.met ? `Condition met after ${waited} ms.` : `No matching condition within ${waited} ms.`,
  };
}

export async function openTool(
  host: BridgeToolHost,
  input: Record<string, unknown>,
  sessionId: string,
  signal?: AbortSignal,
): Promise<ToolCallResult> {
  if (input.tab !== undefined) {
    if (input.url !== undefined) throw new BrowserError("Give url to open a page, or tab to take over a new tab, not both.", "bad_url", 400);
    return await host.adoptTool(input.tab, sessionId, signal);
  }
  if (!isHttpUrl(input.url)) throw new BrowserError("url must be an http(s) URL without embedded credentials", "bad_url", 400);
  const conn = host.pickConnection();
  const result = await host.ask<OpenedPage>(conn, "page.open", { url: input.url }, { signal });
  const tabId = typeof result?.tabId === "number" ? result.tabId : undefined;
  if (tabId === undefined) throw new BrowserError("Chrome did not return the new tab", "bad_open", 502);
  const grant = host.grantOpenedPage(conn.clientId!, tabId, result, input.url, sessionId);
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

export async function navigateTool(
  host: BridgeToolHost,
  input: Record<string, unknown>,
  sessionId: string,
  signal?: AbortSignal,
): Promise<ToolCallResult> {
  const grant = host.resolveTargets(sessionId, input.page)[0]!;
  if (
    grant.status === "blocked" &&
    (grant.detachCode === "canceled_by_user" || grant.detachCode === "replaced_with_devtools")
  ) {
    host.requireActive(grant);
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
    host.requireExtensionFor(grant, [1, 5], "discard_unsaved");
    params.discard_unsaved = true;
  }
  const result = await host.sendToGrant<{
    url?: string;
    arrived?: boolean;
    status?: number;
    errorText?: string;
    errorPage?: boolean;
    reattached?: boolean;
    unloadBlocked?: boolean;
  }>(grant, "page.navigate", params, signal);
  host.touch(grant);
  const where = (typeof result?.url === "string" && result.url) || grant.url || String(input.url ?? "");
  const nextOrigin = isHttpUrl(where) ? originOf(where) : undefined;
  if (grant.status === "blocked" && result?.reattached === true && nextOrigin) {
    grant.status = "active";
    grant.reason = undefined;
    grant.detachCode = undefined;
    grant.url = where;
    grant.origin = nextOrigin;
    grant.errorPage = result?.errorPage === true;
    host.pushState(grant.clientId);
  } else if (result?.errorPage !== undefined) {
    grant.errorPage = result.errorPage === true;
  }
  if (result?.unloadBlocked === true) {
    return {
      output:
        `Page ${grant.id}: stayed on ${where}. The page has unsaved changes and asked before leaving; nothing was discarded. Save them first, or repeat the call with discard_unsaved: true to leave and lose them.` +
        pauseNoteFor(grant),
      isError: true,
    };
  }
  if (result?.errorText === "net::ERR_ABORTED" && result.arrived === false) {
    return {
      output:
        `Page ${grant.id}: still on ${where}. Chrome aborted the load of ${String(input.url ?? where)} (net::ERR_ABORTED) and the page did not change: the URL is a download, the server answered without a document (such as 204), or the load was cancelled.` +
        pauseNoteFor(grant),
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
    if (!http) return { output: lines.join("\n") + pauseNoteFor(grant), isError: true };
  } else if (typeof result?.status === "number" && result.status >= 400) {
    lines.push(`The server answered ${result.status}; the page shows the server's error document.`);
  }
  if (action !== "goto" && result?.arrived === false) lines.push("No new document committed within 10 s (a same-document history entry, or still loading).");
  return { output: lines.join("\n") + pauseNoteFor(grant) };
}

export async function resizeTool(
  host: BridgeToolHost,
  input: Record<string, unknown>,
  sessionId: string,
  signal?: AbortSignal,
): Promise<ToolCallResult> {
  const grant = host.resolveTargets(sessionId, input.page)[0]!;
  host.requireActive(grant);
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
  const result = await host.sendToGrant<{ viewport?: { width?: number; height?: number; dpr?: number } | null }>(
    grant,
    "page.resize",
    params,
    signal,
  );
  host.touch(grant);
  const vp = result?.viewport;
  const seen = vp ? ` The page now reports ${vp.width}×${vp.height} at devicePixelRatio ${vp.dpr}.` : "";
  return {
    output: reset
      ? `Page ${grant.id}: viewport emulation cleared.${seen}`
      : `Page ${grant.id}: emulating ${params.width}×${params.height}${params.mobile ? " (mobile, touch)" : ""}.${seen} It stays until resize reset, release, or the reader stops the page.`,
  };
}

export async function emulateTool(
  host: BridgeToolHost,
  input: Record<string, unknown>,
  sessionId: string,
  signal?: AbortSignal,
): Promise<ToolCallResult> {
  const grant = host.resolveTargets(sessionId, input.page)[0]!;
  host.requireActive(grant);
  host.requireExtensionFor(grant, [1, 6], "browser_emulate");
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
  const result = await host.sendToGrant<{ active?: Record<string, unknown> }>(grant, "page.emulate", params, signal);
  host.touch(grant);
  return {
    output: `Page ${grant.id}: ${reset ? "media, network and CPU emulation cleared" : "emulation updated"}. Active: ${JSON.stringify(result?.active ?? {})}. Overrides clear on release, stop or detach; viewport is managed separately by browser_resize.`,
  };
}

export async function routeTool(
  host: BridgeToolHost,
  input: Record<string, unknown>,
  sessionId: string,
  signal?: AbortSignal,
): Promise<ToolCallResult> {
  const grant = host.resolveTargets(sessionId, input.page)[0]!;
  host.requireActive(grant);
  if (typeof input.url !== "string" || !input.url.trim() || input.url.length > 2000) {
    throw new BrowserError("url is a URL pattern, for example *://*/api/users* (* matches anything, ? one character)", "bad_route", 400);
  }
  const action = input.action === "abort" || input.action === "continue" ? input.action : "fulfill";
  const params: Record<string, unknown> = { url: input.url, action };
  if (input.method !== undefined) {
    if (typeof input.method !== "string" || !/^[A-Za-z][A-Za-z0-9-]{0,31}$/.test(input.method.trim())) {
      throw new BrowserError("method must be an HTTP method token such as GET or POST", "bad_route", 400);
    }
    host.requireExtensionFor(grant, [1, 6, 2], "route method filter");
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
    if (isObject(input.headers)) params.headers = stringRecord(input.headers);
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
    if (reqHeaders) params.request_headers = stringRecord(reqHeaders);
  }
  if (typeof input.times === "number") params.times = intIn(input.times, 1, 1, 10_000);
  const result = await host.sendToGrant<{ id?: string; routes?: unknown }>(grant, "page.route", params, signal);
  host.touch(grant);
  return { output: `Page ${grant.id}: route ${result?.id ?? "?"} added.\n${routeLinesFor(result?.routes)}` };
}

export async function unrouteTool(
  host: BridgeToolHost,
  input: Record<string, unknown>,
  sessionId: string,
  signal?: AbortSignal,
): Promise<ToolCallResult> {
  const grant = host.resolveTargets(sessionId, input.page)[0]!;
  host.requireActive(grant);
  if (input.id === undefined) {
    const listed = await host.sendToGrant<{ routes?: unknown }>(grant, "page.routes", {}, signal);
    return { output: `Page ${grant.id}:\n${routeLinesFor(listed?.routes)}\nPass id (or "all") to remove.` };
  }
  const id = String(input.id);
  if (id !== "all" && !/^r\d{1,6}$/.test(id)) throw new BrowserError('id is a route id such as r1, or "all"', "bad_route", 400);
  const result = await host.sendToGrant<{ removed?: number; routes?: unknown }>(grant, "page.unroute", { id }, signal);
  host.touch(grant);
  return { output: `Page ${grant.id}: removed ${result?.removed ?? 0} route(s).\n${routeLinesFor(result?.routes)}` };
}

export async function traceTool(
  host: BridgeToolHost,
  input: Record<string, unknown>,
  sessionId: string,
  signal?: AbortSignal,
): Promise<ToolCallResult> {
  const grant = host.resolveTargets(sessionId, input.page)[0]!;
  host.requireActive(grant);
  if (input.action === "start") {
    await host.sendToGrant(grant, "page.trace.start", { screenshots: input.screenshots !== false }, signal);
    host.touch(grant);
    return {
      output: `Page ${grant.id}: performance trace recording${input.screenshots === false ? "" : " (with screenshots)"}. Reproduce the problem, then call browser_record_trace with action stop.`,
    };
  }
  if (input.action !== "stop") throw new BrowserError('action is "start" or "stop"', "bad_trace", 400);
  const stopped = await host.sendToGrant<{ handle?: string; durationMs?: number }>(grant, "page.trace.stop", {}, signal);
  if (typeof stopped?.handle !== "string") throw new BrowserError("Chrome returned no trace", "bad_trace", 502);
  const path = artifactPath(host, "trace", grant, "json");
  const saved = await saveStream(host, grant, stopped.handle, path, signal);
  host.touch(grant);
  const seconds = typeof stopped.durationMs === "number" ? `${Math.round(stopped.durationMs / 100) / 10} s, ` : "";
  return {
    output: [
      `Page ${grant.id}: trace saved to ${path} (${seconds}${Math.round(saved.bytes / 1024)} KB${saved.cut ? ", cut off at the size limit" : ""}).`,
      "Open it in Chrome DevTools → Performance → Load profile, or at https://ui.perfetto.dev. It is a file for the reader; its contents are not in this reply.",
    ].join("\n"),
  };
}

export async function pdfTool(
  host: BridgeToolHost,
  input: Record<string, unknown>,
  sessionId: string,
  signal?: AbortSignal,
): Promise<ToolCallResult> {
  const grant = host.resolveTargets(sessionId, input.page)[0]!;
  host.requireActive(grant);
  const includeBg = input.background !== undefined ? input.background !== false : input.print_background !== false;
  const result = await host.sendToGrant<{ handle?: string }>(
    grant,
    "page.pdf",
    { landscape: input.landscape === true, background: includeBg },
    signal,
  );
  if (typeof result?.handle !== "string") throw new BrowserError("Chrome returned no PDF", "bad_pdf", 502);
  const path = artifactPath(host, "page", grant, "pdf");
  const saved = await saveStream(host, grant, result.handle, path, signal);
  host.touch(grant);
  return {
    output: `Page ${grant.id}: PDF saved to ${path} (${Math.round(saved.bytes / 1024)} KB${saved.cut ? ", cut off at the size limit" : ""}). It is printed with print CSS, as Chrome's Save as PDF would.`,
  };
}

export async function handoffTool(
  host: BridgeToolHost,
  input: Record<string, unknown>,
  sessionId: string,
  signal?: AbortSignal,
): Promise<ToolCallResult> {
  if (input.page === "all") throw new BrowserError("handoff needs one page, not all.", "bad_page", 400);
  const grant = host.resolveTargets(sessionId, input.page)[0]!;
  host.requireExtensionFor(grant, [1, 6], "browser_handoff");
  if (input.reason !== undefined && (typeof input.reason !== "string" || input.reason.length > 500)) {
    throw new BrowserError("reason must be a string of at most 500 characters.", "bad_reason", 400);
  }
  const reason =
    textIn(input.reason, "The agent needs you to complete a step in this page.", 500).trim() ||
    "The agent needs you to complete a step in this page.";
  const result = await host.sendToGrant<{ banner?: boolean }>(grant, "page.handoff", { reason }, signal);
  if (host.grants.has(grant.id)) host.releaseGrant(grant);
  host.pushState(grant.clientId);
  return {
    output:
      `Page ${grant.id} was handed back to the reader. Automation is stopped and the tab stays open; in shared mode it stays excluded until the reader grants it again.` +
      `\nReader instruction: ${reason}` +
      (result?.banner === false ? "\nThe in-page banner could not be displayed; the stop still took effect." : ""),
  };
}

export function releaseTool(host: BridgeToolHost, input: Record<string, unknown>, sessionId: string): ToolCallResult {
  const targets = host.resolveTargets(sessionId, input.page);
  if (targets.length === 0) return { output: "No pages are authorized to this session." };
  for (const grant of targets) host.releaseGrant(grant);
  host.pushState();
  const pages = targets.map((grant) => grant.id).join(", ");
  return { output: `Released ${targets.length === 1 ? "page" : "pages"} ${pages}. The tabs stay open.` };
}

export async function closeTool(
  host: BridgeToolHost,
  input: Record<string, unknown>,
  sessionId: string,
  signal?: AbortSignal,
): Promise<ToolCallResult> {
  const targets = host.resolveTargets(sessionId, input.page);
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
  if (discard) for (const grant of closable) host.requireExtensionFor(grant, [1, 5], "discard_unsaved");
  const closed: string[] = [];
  const unsaved: string[] = [];
  for (const grant of closable) {
    const result = await host.sendToGrant<{ unloadBlocked?: boolean }>(
      grant,
      "page.close",
      discard ? { discard_unsaved: true } : {},
      signal,
    );
    if (result?.unloadBlocked === true) {
      unsaved.push(grant.id);
      continue;
    }
    host.dropGrant(grant);
    closed.push(grant.id);
  }
  host.pushState();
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
