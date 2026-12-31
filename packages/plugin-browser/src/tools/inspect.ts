import type { ToolCallResult } from "@agent-strata/plugin-sdk";
import {
  BrowserError,
  HISTORY_LIMIT,
  MAX_EVAL_OUTPUT,
  MAX_SCREENSHOT_BASE64,
  formatNetworkRequestOutput,
  formatSnapshotOutput,
  intIn,
  redactLocalPath,
  summaryLineFor,
  throttlingNoteFor,
} from "../bridge-types";
import { formatConsoleMessages, formatNetworkSummary } from "../diagnostic-output";
import { isObject, redactUrl, textIn } from "../protocol";
import type { BridgeToolHost } from "./types";

export function statusTool(host: BridgeToolHost, sessionId: string): ToolCallResult {
  const clients = [...host.byClient.values()].filter((conn) => conn.welcomed);
  const paired = host.store.clients().length;
  const all = host.allGrants();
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
    host.store.accessMode() === "shared"
      ? "Access mode: shared — every normal http(s) tab in the reader's Chrome is available."
      : "Access mode: handoff — only tabs the reader handed over are available.",
  );
  const currentId = host.activePage.get(sessionId);
  if (all.length === 0) {
    lines.push("No Chrome page is authorized. The reader hands one over in Chrome or in Settings → Plugins → Browser.");
  } else {
    lines.push(`Authorized pages, shared by every session (${all.length}):`);
    for (const grant of all) {
      lines.push(`- ${summaryLineFor(grant)}${grant.id === currentId ? " · this session's current page" : ""}`);
    }
  }
  return { output: lines.join("\n") };
}

export function tabsTool(host: BridgeToolHost, sessionId: string): ToolCallResult {
  const all = host.allGrants();
  if (all.length === 0) {
    return {
      output:
        "No Chrome page is authorized yet. The reader hands one over with the Agent Handoff extension (Chrome right-click → “Hand to Agent”, or the settings page).",
    };
  }
  const currentId = host.activePage.get(sessionId);
  const lines: string[] = [];
  for (const grant of all) {
    lines.push(`${grant.id} — ${grant.title || "(untitled)"}${grant.id === currentId ? "  [this session's current page]" : ""}`);
    lines.push(`  URL: ${grant.url}`);
    lines.push(`  ${grant.status}${grant.createdBy === "agent" ? " · opened by a session" : ""}${grant.reason ? ` · ${grant.reason}` : ""}`);
  }
  lines.push("Pages are shared by every allowed session. Pass page on a call to switch this session's current page.");
  return { output: lines.join("\n") };
}

export function historyTool(host: BridgeToolHost, input: Record<string, unknown>, sessionId: string): ToolCallResult {
  const limit = intIn(input.limit, 20, 1, HISTORY_LIMIT);
  const page = typeof input.page === "string" && input.page ? input.page : undefined;
  const failedOnly = input.failed_only === true;
  const entries = (host.histories.get(sessionId) ?? [])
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

export async function doctorTool(
  host: BridgeToolHost,
  input: Record<string, unknown>,
  sessionId: string,
  signal?: AbortSignal,
): Promise<ToolCallResult> {
  const grant = host.resolveTargets(sessionId, input.page)[0]!;
  host.requireExtensionFor(grant, [1, 6], "browser_doctor");
  const conn = host.connFor(grant);
  const result = await host.sendToGrant<{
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
  const recent = (host.histories.get(sessionId) ?? [])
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

export async function framesTool(
  host: BridgeToolHost,
  input: Record<string, unknown>,
  sessionId: string,
  signal?: AbortSignal,
): Promise<ToolCallResult> {
  const grant = host.resolveTargets(sessionId, input.page)[0]!;
  host.requireActive(grant);
  host.requireExtensionFor(grant, [1, 4], "browser_list_frames");
  const result = await host.sendToGrant<{ frames?: unknown }>(grant, "page.frames", {}, signal);
  host.touch(grant);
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

export async function textEventsTool(
  host: BridgeToolHost,
  input: Record<string, unknown>,
  sessionId: string,
  signal?: AbortSignal,
): Promise<ToolCallResult> {
  const grant = host.resolveTargets(sessionId, input.page)[0]!;
  host.requireActive(grant);
  host.requireExtensionFor(grant, [1, 4], "browser_text_events");
  const frame = host.frameIn(input, grant);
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
  if (textFilter || waitMs > 0) host.requireExtensionFor(grant, [1, 5], "text event filtering/waiting");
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
  const result = await host.sendToGrant<{ entries?: unknown; waitedMs?: number }>(grant, "page.text_events", params, signal);
  host.touch(grant);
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

export async function snapshotTool(
  host: BridgeToolHost,
  input: Record<string, unknown>,
  sessionId: string,
  signal?: AbortSignal,
): Promise<ToolCallResult> {
  const grant = host.resolveTargets(sessionId, input.page)[0]!;
  host.requireActive(grant);
  const frame = host.frameIn(input, grant);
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
  const filterTerms: string[] = [];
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
  if (filterTerms.length > 0) host.requireExtensionFor(grant, [1, 5, 1], "snapshot text filtering");
  if (root || offset > 0) {
    host.requireExtensionFor(grant, [1, 5], root ? "snapshot root scoping" : "snapshot offset paging");
  }
  const detail = input.detail === "with-text" || input.detail === "tree" ? input.detail : "interactive";
  if (detail !== "interactive") host.requireExtensionFor(grant, [1, 4], "snapshot detail modes");
  const maxElements = intIn(input.max_elements, 200, 1, 500);
  const result = await host.sendToGrant<unknown>(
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
  host.touch(grant);
  return { output: formatSnapshotOutput(grant, result, root, filterTerms) };
}

export async function readTextTool(
  host: BridgeToolHost,
  input: Record<string, unknown>,
  sessionId: string,
  signal?: AbortSignal,
): Promise<ToolCallResult> {
  const grant = host.resolveTargets(sessionId, input.page)[0]!;
  host.requireActive(grant);
  const frame = host.frameIn(input, grant);
  const target = host.targetIn(input, false, grant);
  const format = input.format === "html" ? "html" : "text";
  const offset = intIn(input.offset, 0, 0, Number.MAX_SAFE_INTEGER);
  const maxChars = intIn(input.max_chars, 20_000, 100, 100_000);
  const result = await host.sendToGrant<{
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
  host.touch(grant);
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

export async function evaluateTool(
  host: BridgeToolHost,
  input: Record<string, unknown>,
  sessionId: string,
  signal?: AbortSignal,
): Promise<ToolCallResult> {
  const grant = host.resolveTargets(sessionId, input.page)[0]!;
  host.requireActive(grant);
  if (typeof input.expression !== "string" || !input.expression.trim()) {
    throw new BrowserError("expression is required", "bad_expression", 400);
  }
  if (input.expression.length > 100_000) throw new BrowserError("expression is too long", "bad_expression", 400);
  const frame = host.frameIn(input, grant);
  const target = host.targetIn(input, false, grant);
  const params: Record<string, unknown> = {
    ...frame,
    ...target.params,
    expression: input.expression,
    eval_timeout_ms: intIn(input.eval_timeout_ms, 10_000, 100, 60_000),
  };
  const result = await host.sendToGrant<{ type?: string; value?: unknown; text?: string; frame?: string }>(
    grant,
    "page.evaluate",
    params,
    signal,
  );
  host.touch(grant);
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

export async function screenshotTool(
  host: BridgeToolHost,
  input: Record<string, unknown>,
  sessionId: string,
  signal?: AbortSignal,
): Promise<ToolCallResult> {
  const grant = host.resolveTargets(sessionId, input.page)[0]!;
  host.requireActive(grant);
  const frame = host.frameIn(input, grant);
  const target = host.targetIn(input, false, grant);
  const fullPage = input.full_page === true;
  const format = input.format === "jpeg" || input.format === "webp" ? input.format : "png";
  const quality = input.quality !== undefined ? intIn(input.quality, 80, 1, 100) : undefined;
  if (target.label || format !== "png" || quality !== undefined) {
    host.requireExtensionFor(grant, [1, 4], "element screenshots and image format options");
  }
  const result = await host.sendToGrant<{ data?: unknown; mime?: unknown; frame?: string; throttled?: boolean; visibilityState?: string }>(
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
  host.touch(grant);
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
    output: `Screenshot of page ${grant.id} (${scope}${frameTag}, ${mime}, about ${kb} KB).` + throttlingNoteFor(result),
    attachments: [{ type: "image", mime, data }],
  };
}

export async function consoleTool(
  host: BridgeToolHost,
  input: Record<string, unknown>,
  sessionId: string,
  signal?: AbortSignal,
): Promise<ToolCallResult> {
  const grant = host.resolveTargets(sessionId, input.page)[0]!;
  host.requireActive(grant);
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
    host.requireExtensionFor(grant, [1, 5], "console level filtering");
    params.level = levels;
  }
  const result = await host.sendToGrant<{ entries?: unknown }>(grant, "page.console", params, signal);
  host.touch(grant);
  return { output: formatConsoleMessages(grant.id, result, levels) };
}

export async function networkTool(
  host: BridgeToolHost,
  input: Record<string, unknown>,
  sessionId: string,
  signal?: AbortSignal,
): Promise<ToolCallResult> {
  const grant = host.resolveTargets(sessionId, input.page)[0]!;
  host.requireActive(grant);
  if (input.seq !== undefined) {
    if (typeof input.seq !== "number" || !Number.isInteger(input.seq) || input.seq < 1) {
      throw new BrowserError("seq must be the positive #number of a request from browser_network", "bad_seq", 400);
    }
    host.requireExtensionFor(grant, [1, 3], "network request detail");
    const maxChars = intIn(input.max_chars, 20_000, 100, 100_000);
    const detail = await host.sendToGrant<Record<string, unknown>>(
      grant,
      "page.network.request",
      { seq: input.seq, max_chars: maxChars },
      signal,
    );
    host.touch(grant);
    return { output: formatNetworkRequestOutput(grant, detail, maxChars) };
  }
  const params = {
    limit: intIn(input.limit, 30, 1, 100),
    failed_only: input.failed_only === true,
  };
  const result = await host.sendToGrant<{ entries?: unknown; preAttach?: unknown }>(grant, "page.network", params, signal);
  host.touch(grant);
  return { output: formatNetworkSummary(grant.id, result) };
}

export async function downloadsTool(
  host: BridgeToolHost,
  input: Record<string, unknown>,
  sessionId: string,
  signal?: AbortSignal,
): Promise<ToolCallResult> {
  const grant = host.resolveTargets(sessionId, input.page)[0]!;
  host.requireActive(grant);
  host.requireExtensionFor(grant, [1, 6], "browser_downloads");
  if (input.id !== undefined && (typeof input.id !== "string" || !/^d_[A-Za-z0-9-]+$/.test(input.id))) {
    throw new BrowserError("id must be a d_… id from browser_downloads.", "bad_download", 400);
  }
  const result = await host.sendToGrant<{ entries?: unknown }>(
    grant,
    "page.downloads",
    { ...(typeof input.id === "string" ? { id: input.id } : {}), wait_ms: intIn(input.wait_ms, 0, 0, 30_000) },
    signal,
    45_000,
  );
  host.touch(grant);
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
