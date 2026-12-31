import { statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve as resolvePath } from "node:path";
import type { Logger, PluginSocket, ToolCallResult } from "@agent-strata/plugin-sdk";
import { BATCH_TOOL_NAMES } from "./manifest";
import { isHttpUrl, isObject, redactUrl, textIn, type GrantStatus, type TabInfo } from "./protocol";

/** A refusal a caller can show to a person (HTTP route or tool result). */
export class BrowserError extends Error {
  readonly actionSent: boolean;
  readonly outcome: "not_sent" | "unknown";

  constructor(
    message: string,
    readonly code = "browser_error",
    readonly status = 400,
    actionSent = false,
  ) {
    super(message);
    this.name = "BrowserError";
    this.actionSent = actionSent;
    this.outcome = actionSent ? "unknown" : "not_sent";
  }
}

export interface BrowserGrant {
  /** Opaque handle the agent sees. Chrome's tab id never leaves the bridge. */
  id: string;
  clientId: string;
  tabId: number;
  origin: string;
  url: string;
  title: string;
  createdBy: "user" | "agent" | "shared";
  createdAt: number;
  lastUsedAt: number;
  status: GrantStatus;
  reason?: string;
  /** The tab shows Chrome's error page for `url` (failed load or empty HTTP error). */
  errorPage?: boolean;
  /** Raw Chrome detach reason when status is "blocked"; distinguishes user cancel/DevTools from error-page detach. */
  detachCode?: string;
}

export interface BrowserBridgeOptions {
  dataDir: string;
  now?: () => number;
  logger?: Logger;
  /**
   * Why this session may not hold a local Chrome page, or undefined when it
   * may. The service refuses remote backends and web-mode use here.
   */
  sessionBlocked?: (sessionId: string) => string | undefined;
  requestTimeoutMs?: number;
  idleMs?: number;
  pairingTtlMs?: number;
  protectedOrigins?: string;
}

export interface Connection {
  ws: PluginSocket;
  extensionId: string;
  openedAt: number;
  welcomed: boolean;
  clientId?: string;
  credentialId?: string;
  extensionVersion?: string;
  browserSessionId?: string;
  /** Check restored explicit grants against the first tab list after hello. */
  reconcileGrants?: boolean;
  hello?: ReturnType<typeof setTimeout>;
}

export interface Pending {
  conn: Connection;
  method: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  signal?: AbortSignal;
  onAbort?: () => void;
}

export interface SnapshotElement {
  ref?: unknown;
  role?: unknown;
  tag?: unknown;
  name?: unknown;
  context?: unknown;
  type?: unknown;
  accept?: unknown;
  multiple?: unknown;
  hidden?: unknown;
  disabled?: unknown;
  checked?: unknown;
  locator?: unknown;
  css?: unknown;
}

/** What the extension answers after opening or adopting a tab. */
export interface OpenedPage {
  tabId?: number;
  url?: string;
  title?: string;
  status?: number;
  errorText?: string;
  errorPage?: boolean;
}

export interface OpenedTab {
  clientId: string;
  tabId: number;
  sessionId: string;
  /** The page that opened it. */
  openerId: string;
  url: string;
  at: number;
  /** The session has been told. */
  told: boolean;
}

export interface HistoryEntry {
  seq: number;
  at: number;
  tool: string;
  page?: string;
  durationMs: number;
  outcome: "completed" | "failed" | "unverified" | "not_sent" | "unknown";
  code?: string;
  retryable?: boolean;
}

export interface ResponseCondition {
  url: string;
  method?: string;
  status?: number;
  frame?: string;
}

export interface Expectation {
  response?: ResponseCondition;
  wait: Record<string, unknown>;
  timeoutMs: number;
}

export interface BatchStep {
  tool: string;
  input: Record<string, unknown>;
}

export const BATCH_PLAN = Symbol("browser.batch.plan");
export type BatchInput = Record<string, unknown> & { [BATCH_PLAN]?: BatchStep[] };
export const EXPECT_FAILED = Symbol("browser.expect.failed");
export type BrowserToolResult = ToolCallResult & { [EXPECT_FAILED]?: boolean };

export const DEFAULT_REQUEST_TIMEOUT_MS = 45_000;
/** A batch fill waits per field; the extension answers within 50 s and the tool itself is cut at 60 s. */
export const BATCH_REQUEST_TIMEOUT_MS = 55_000;
/** Grants last until the reader stops or releases them; no idle timeout. */
export const DEFAULT_GRANT_IDLE_MS = 0;
/** The most base64 a screenshot may carry back over the bridge. */
export const MAX_SCREENSHOT_BASE64 = 4 * 1024 * 1024;
/** browser_evaluate_script's answer is cut here; read_text pages instead. */
export const MAX_EVAL_OUTPUT = 50_000;
/** A trace or PDF larger than this is cut off rather than filling the disk. */
export const MAX_ARTIFACT_BYTES = 200 * 1024 * 1024;
/** Saved traces and PDFs kept in the plugin's data directory. */
export const KEEP_ARTIFACTS = 30;
/** How long a session may still take over a tab its action opened. */
export const OPENED_TAB_TTL_MS = 10 * 60_000;
export const HISTORY_LIMIT = 50;

/** Tools whose action can make a page open another tab. */
export const ACTING_TOOLS = new Set([
  "click_element",
  "drag_element",
  "drop_files",
  "evaluate_script",
  "fill_element",
  "fill_form_fields",
  "insert_html",
  "press_key",
  "set_files",
]);

export const WRITE_TOOLS = new Set([
  ...ACTING_TOOLS,
  "activate",
  "batch",
  "close",
  "emulate",
  "handoff",
  "navigate_page",
  "open",
  "paste_secret",
  "release",
  "resize",
  "route",
  "scroll_page",
  "unroute",
]);

export const EXPECT_TOOLS = new Set(["click_element", "fill_element", "press_key", "navigate_page", "drag_element"]);
export const BATCH_TOOLS = new Set<string>(BATCH_TOOL_NAMES);
export const PROTECTED_TOOLS = new Set(
  [...WRITE_TOOLS].filter((tool) => !["batch", "handoff", "open", "paste_secret", "release"].includes(tool)),
);

export const ACTION_NOT_SENT_CODES = new Set([
  "ACCEPT_MISMATCH",
  "AMBIGUOUS_FRAME",
  "ATTACH_FAILED",
  "BAD_FRAME",
  "BAD_HTML",
  "BAD_KEY",
  "BAD_REF",
  "BAD_REQUEST",
  "BAD_ROOT",
  "BAD_TARGET",
  "BAD_URL",
  "CLIPBOARD_EMPTY",
  "CLIPBOARD_READ",
  "CLIPBOARD_TOO_LARGE",
  "CONFIRMATION_REQUIRED",
  "PROTECTED_CONFIRM",
  "FRAME_CONTEXT_MISSING",
  "FRAME_OFFSET_FAILED",
  "INCOGNITO",
  "NO_GRANT",
  "NO_HISTORY",
  "NO_ROUTE",
  "NO_SUCH_FRAME",
  "NOT_ATTACHED",
  "NOT_FOUND",
  "NOT_HTTP",
  "NOT_MULTIPLE",
  "NOT_OPENED",
  "NOT_READY",
  "NOT_TRACING",
  "PAUSED",
  "STALE_REF",
  "STOPPED",
  "TRACING",
  "UNKNOWN_METHOD",
]);

/** Best-effort JSON send over a plugin WebSocket; ignores already-closed sockets. */
export function trySendFrame(ws: PluginSocket, payload: unknown): void {
  try {
    ws.send(JSON.stringify(payload));
  } catch {
    // Socket may already be closing or closed; disconnect handling reconciles state.
  }
}

/** Best-effort close on a plugin WebSocket; ignores already-closed sockets. */
export function tryCloseSocket(ws: PluginSocket, code: number, reason: string): void {
  try {
    ws.close(code, reason);
  } catch {
    // Socket is already closed.
  }
}

export function intIn(value: unknown, fallback: number, min: number, max: number): number {
  const number = typeof value === "number" && Number.isFinite(value) ? Math.floor(value) : fallback;
  return Math.min(max, Math.max(min, number));
}

/** Download filenames arrive as full local paths; keep the reader's home folder out of tool output. */
export function redactLocalPath(raw: string): string {
  if (!raw) return "";
  const value = raw.replace(/\\/g, "/");
  const home = homedir().replace(/\\/g, "/").replace(/\/+$/, "");
  if (home && (value === home || value.startsWith(`${home}/`))) {
    const rest = value === home ? "" : value.slice(home.length + 1);
    return rest ? `~/${rest}` : "~";
  }
  return value.replace(
    /^(?:\/home\/[^/]+|\/Users\/[^/]+|[A-Za-z]:\/Users\/[^/]+)(?=\/|$)/,
    "~",
  );
}

export function isLoopbackHostHeader(host: string): boolean {
  if (!host) return false;
  try {
    const name = new URL(`http://${host}`).hostname.toLowerCase();
    return name === "localhost" || name === "::1" || name === "[::1]" || name.startsWith("127.");
  } catch {
    return false;
  }
}

export function isLoopbackPeer(peer: string | undefined): boolean {
  if (!peer) return false;
  const address = peer.trim().toLowerCase();
  if (address === "::1" || address === "localhost") return true;
  if (address.startsWith("127.")) return true;
  if (address === "::ffff:7f00:1" || address === "0:0:0:0:0:ffff:7f00:1") return true;
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(address);
  return !!mapped && mapped[1]!.startsWith("127.");
}

export function editingCommandForChord(chord: string): string | undefined {
  const parts = chord
    .split("+")
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean);
  if (parts.length < 2) return undefined;
  const key = parts[parts.length - 1]!;
  let ctrl = false;
  let meta = false;
  let shift = false;
  let alt = false;
  for (const mod of parts.slice(0, -1)) {
    if (mod === "ctrl" || mod === "control") ctrl = true;
    else if (mod === "meta" || mod === "cmd" || mod === "command") meta = true;
    else if (mod === "shift") shift = true;
    else if (mod === "alt" || mod === "option") alt = true;
    else return undefined;
  }
  if (alt || ctrl === meta) return undefined;
  if (key === "z") return shift ? "redo" : "undo";
  if (shift) return undefined;
  if (key === "a") return "selectAll";
  if (key === "c") return "copy";
  if (key === "x") return "cut";
  if (key === "v") return "paste";
  if (key === "y") return "redo";
  return undefined;
}

export function batchStepProblem(tool: string, input: Record<string, unknown>): string | undefined {
  const hasTarget =
    typeof input.ref !== "undefined" ||
    (typeof input.selector === "string" && input.selector.trim().length > 0) ||
    (typeof input.text === "string" && input.text.trim().length > 0);
  const hasRefOrSelector =
    (typeof input.ref === "string" && input.ref.trim().length > 0) ||
    (typeof input.selector === "string" && input.selector.trim().length > 0);
  switch (tool) {
    case "click_element":
      return hasTarget || isObject(input.position) ? undefined : "needs a target (selector, ref, text, or position)";
    case "hover_element":
      return hasTarget ? undefined : "needs a target (selector, ref, or text)";
    case "fill_element":
      if (Array.isArray(input.fields) && input.fields.length > 0) return undefined;
      return hasRefOrSelector && typeof input.text === "string"
        ? undefined
        : "needs either fields, or a selector/ref together with text";
    case "insert_html":
      return hasRefOrSelector && typeof input.html === "string" ? undefined : "needs a selector/ref and html";
    case "press_key":
      return (typeof input.key === "string" && input.key.trim().length > 0) ||
        (typeof input.text === "string" && input.text.length > 0)
        ? undefined
        : "needs key or text";
    default:
      return undefined;
  }
}

export function parseProtectedOrigins(raw: string | undefined): Set<string> {
  const out = new Set<string>();
  for (const item of (raw ?? "").split(/[\n,]/).map((value) => value.trim()).filter(Boolean).slice(0, 100)) {
    try {
      const url = new URL(item);
      if (!isHttpUrl(item) || url.origin !== item.replace(/\/$/, "") || (url.pathname !== "/" && url.pathname !== "")) {
        throw new Error("origin");
      }
      out.add(url.origin);
    } catch {
      throw new Error(`protectedOrigins entries must be exact http(s) origins such as https://example.com: ${item}`);
    }
  }
  return out;
}

export function normalizeTabs(raw: unknown): TabInfo[] {
  if (!Array.isArray(raw)) return [];
  const tabs: TabInfo[] = [];
  for (const item of raw.slice(0, 500)) {
    if (!isObject(item)) continue;
    if (typeof item.tabId !== "number" || !Number.isInteger(item.tabId) || item.tabId <= 0) continue;
    if (typeof item.url !== "string" || !isHttpUrl(item.url)) continue;
    tabs.push({
      tabId: item.tabId,
      title: textIn(item.title, "", 500),
      url: item.url,
      ...(typeof item.windowId === "number" ? { windowId: item.windowId } : {}),
    });
  }
  return tabs;
}

export async function readJson(req: Request): Promise<Record<string, unknown>> {
  const body = await req.json().catch(() => null);
  if (!isObject(body)) throw new BrowserError("expected a JSON object", "bad_json", 400);
  return body;
}

export function isRetryableError(tool: string, error: BrowserError): boolean {
  if (WRITE_TOOLS.has(tool)) return !error.actionSent && error.code === "not_connected";
  return ["not_connected", "timeout", "not_attached", "page_error"].includes(error.code.toLowerCase());
}

export function failureHintFor(tool: string, error: BrowserError, retryable: boolean): string {
  const code = error.code.toLowerCase();
  if (code === "stale_ref") return "Take a fresh browser_snapshot_page and use its new ref.";
  if (code === "extension_outdated") return "Reload the extension in chrome://extensions, then retry.";
  if (["confirmation_required", "protected_confirmation"].includes(code)) {
    return "Ask for fresh reader approval; do not retry until it is granted.";
  }
  if (["stopped", "paused", "blocked", "no_grant"].includes(code)) {
    return "Ask the reader to grant or resume the page; do not repeat the action.";
  }
  if (WRITE_TOOLS.has(tool) && error.actionSent) {
    return "Do not retry automatically. Inspect browser_history, page state and network first; the action may already have run.";
  }
  if (retryable) return "Restore the connection or page attachment, then retry once.";
  if (code.startsWith("bad_")) return "Correct the arguments before calling the tool again.";
  return "Use browser_history, then inspect the current snapshot or network state before deciding the next step.";
}

export function failureResultFor(tool: string, error: BrowserError): ToolCallResult {
  const retryable = isRetryableError(tool, error);
  const failure = {
    code: error.code.toLowerCase(),
    action: tool,
    actionSent: error.actionSent,
    outcome: error.outcome,
    retryable,
    message: error.message,
    hint: failureHintFor(tool, error, retryable),
  };
  return { output: `${error.message}\nFailure: ${JSON.stringify(failure)}`, isError: true };
}

export function summaryLineFor(grant: BrowserGrant): string {
  return `${grant.id} · ${grant.title || "(untitled)"} · ${grant.url} · ${grant.status}${grant.errorPage ? " · Chrome error page" : ""}`;
}

export function pauseNoteFor(grant: BrowserGrant): string {
  if (grant.status === "paused" || grant.status === "blocked") {
    return `\n${grant.reason ?? "The page is now paused."}`;
  }
  return "";
}

export function validVisibility(raw: unknown): "visible" | "hidden" | undefined {
  return raw === "visible" || raw === "hidden" ? raw : undefined;
}

export function throttlingNoteFor(value: unknown): string {
  if (!isObject(value)) return "";
  const vis = validVisibility(value.visibilityState);
  const tabActive = value.tabActive !== false && value.visibilityState !== "background";
  if (value.throttled !== true && vis !== "hidden" && tabActive) return "";
  if (vis === "hidden") {
    return `\nNote: this tab is hidden (document.visibilityState=hidden); Chrome throttles rAF/timers/animations. Call browser_activate before visual or animation assertions.`;
  }
  const visDetail = vis ? `document.visibilityState=${vis}, focus-emulated` : "background tab, focus-emulated";
  return `\nNote: tab not focused (${visDetail}); rAF may still run normally, but call browser_activate if animations or visual updates appear throttled.`;
}

export function resolveUploadPaths(raw: unknown): string[] {
  if (!Array.isArray(raw)) throw new BrowserError("paths must be an array of local file paths.", "bad_files", 400);
  if (raw.length > 50) throw new BrowserError("at most 50 files can be attached at once.", "bad_files", 400);
  const home = homedir();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || !item.trim()) {
      throw new BrowserError("every entry in paths must be a non-empty file path string.", "bad_files", 400);
    }
    const trimmed = item.trim();
    const expanded =
      trimmed === "~"
        ? home
        : trimmed.startsWith("~/") || trimmed.startsWith("~\\")
          ? join(home, trimmed.slice(2))
          : trimmed;
    const abs = resolvePath(expanded);
    let stat: ReturnType<typeof statSync>;
    try {
      stat = statSync(abs);
    } catch {
      throw new BrowserError(`File not found: ${abs}`, "file_not_found", 400);
    }
    if (!stat.isFile()) {
      throw new BrowserError(`Not a regular file: ${abs}`, "not_a_file", 400);
    }
    out.push(abs);
  }
  return out;
}

export function responseConditionIn(raw: unknown): ResponseCondition {
  if (!isObject(raw)) throw new BrowserError("response must be an object with a url glob.", "bad_response", 400);
  if (typeof raw.url !== "string" || !raw.url.trim() || raw.url.length > 2000) {
    throw new BrowserError("response.url must be a non-empty full-URL glob of at most 2000 characters.", "bad_response", 400);
  }
  if (raw.method !== undefined && (typeof raw.method !== "string" || !/^[A-Za-z]{1,20}$/.test(raw.method))) {
    throw new BrowserError("response.method must be an HTTP method name.", "bad_response", 400);
  }
  if (
    raw.status !== undefined &&
    (typeof raw.status !== "number" || !Number.isInteger(raw.status) || raw.status < 100 || raw.status > 599)
  ) {
    throw new BrowserError("response.status must be an integer from 100 to 599.", "bad_response", 400);
  }
  if (raw.frame !== undefined && (typeof raw.frame !== "string" || !raw.frame.trim() || raw.frame.length > 500)) {
    throw new BrowserError("response.frame must be a frame alias from browser_list_frames.", "bad_response", 400);
  }
  return {
    url: raw.url,
    ...(typeof raw.method === "string" ? { method: raw.method.toUpperCase() } : {}),
    ...(typeof raw.status === "number" ? { status: raw.status } : {}),
    ...(typeof raw.frame === "string" ? { frame: raw.frame.trim() } : {}),
  };
}

export function expectationIn(raw: unknown): Expectation {
  if (!isObject(raw)) throw new BrowserError("expect must be an object.", "bad_expect", 400);
  const expected: Expectation = { wait: {}, timeoutMs: intIn(raw.timeout_ms, 5000, 50, 30_000) };
  for (const key of ["text", "text_gone", "selector", "url_contains"] as const) {
    if (raw[key] === undefined) continue;
    if (typeof raw[key] !== "string" || !raw[key]) {
      throw new BrowserError(`${key} must be a non-empty string.`, "bad_expect", 400);
    }
    expected.wait[key] = raw[key];
  }
  if (raw.state !== undefined) {
    if (!["attached", "detached", "visible", "hidden"].includes(String(raw.state))) {
      throw new BrowserError("state must be attached, detached, visible or hidden.", "bad_expect", 400);
    }
    if (typeof raw.selector !== "string") {
      throw new BrowserError("state requires selector.", "bad_expect", 400);
    }
    expected.wait.state = raw.state;
  }
  if (raw.response !== undefined) expected.response = responseConditionIn(raw.response);
  if (!expected.response && Object.keys(expected.wait).length === 0) {
    throw new BrowserError("Give at least one page or response condition.", "bad_expect", 400);
  }
  return expected;
}

export function responseLineFor(raw: unknown): string {
  const entry = isObject(raw) ? raw : {};
  const seq = typeof entry.seq === "number" ? `#${entry.seq} ` : "";
  const method = textIn(entry.method, "GET", 20);
  const url = redactUrl(textIn(entry.url, "", 2000));
  const status =
    typeof entry.status === "number"
      ? `HTTP ${entry.status}`
      : typeof entry.failed === "string"
        ? `failed: ${textIn(entry.failed, "", 300)}`
        : "pending";
  const duration = typeof entry.durationMs === "number" ? ` · ${Math.round(entry.durationMs)} ms` : "";
  const frame = typeof entry.frame === "string" && entry.frame !== "f0" ? ` · ${entry.frame}` : "";
  return `${seq}${method} ${url} → ${status}${duration}${frame}`;
}

export function positionIn(raw: unknown): { x: number; y: number } | undefined {
  if (raw === undefined) return undefined;
  if (!isObject(raw) || typeof raw.x !== "number" || typeof raw.y !== "number" || !Number.isFinite(raw.x) || !Number.isFinite(raw.y)) {
    throw new BrowserError("position must be { x: number, y: number }", "bad_position", 400);
  }
  return { x: raw.x, y: raw.y };
}

export function modifiersIn(raw: unknown): string[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    throw new BrowserError("modifiers must be an array of alt, control, meta, shift", "bad_modifiers", 400);
  }
  const allowed = new Set(["alt", "control", "meta", "shift"]);
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || !allowed.has(item)) {
      throw new BrowserError("modifiers must be alt, control, meta or shift", "bad_modifiers", 400);
    }
    if (!out.includes(item)) out.push(item);
  }
  return out;
}

export function dialogIn(input: Record<string, unknown>): { dialog?: { action: "accept" | "dismiss"; prompt_text?: string } } {
  if (input.dialog === undefined) return {};
  if (!isObject(input.dialog)) throw new BrowserError("dialog must be an object", "bad_dialog", 400);
  const action =
    input.dialog.action === "accept" || input.dialog.action === "dismiss" ? input.dialog.action : undefined;
  if (!action) throw new BrowserError('dialog.action must be "accept" or "dismiss"', "bad_dialog", 400);
  if (input.dialog.prompt_text !== undefined && typeof input.dialog.prompt_text !== "string") {
    throw new BrowserError("dialog.prompt_text must be a string", "bad_dialog", 400);
  }
  if (typeof input.dialog.prompt_text === "string" && input.dialog.prompt_text.length > 10_000) {
    throw new BrowserError("dialog.prompt_text is too long", "bad_dialog", 400);
  }
  const promptText = typeof input.dialog.prompt_text === "string" ? input.dialog.prompt_text : undefined;
  if (promptText !== undefined && action !== "accept") {
    throw new BrowserError("prompt_text needs dialog.action accept", "bad_dialog", 400);
  }
  return { dialog: { action, ...(promptText !== undefined ? { prompt_text: promptText } : {}) } };
}

export function dialogLineFor(result: unknown): string {
  if (!isObject(result) || !isObject(result.dialog)) return "";
  const dialog = result.dialog;
  const type = textIn(dialog.type, "dialog", 30);
  const message = textIn(dialog.message, "", 500);
  const accepted = dialog.accepted === true;
  const prompt = typeof dialog.prompt_text === "string" ? ` with ${JSON.stringify(dialog.prompt_text.slice(0, 200))}` : "";
  return `\nJavaScript ${type}${message ? ` ${JSON.stringify(message)}` : ""}: ${accepted ? "accepted" : "dismissed"}${prompt}.`;
}

export function stringRecord(value: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, raw] of Object.entries(value).slice(0, 50)) {
    if (!/^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,100}$/.test(name)) throw new BrowserError(`bad header name ${name}`, "bad_route", 400);
    if (typeof raw !== "string" || raw.length > 8000 || /[\r\n]/.test(raw)) throw new BrowserError(`bad value for header ${name}`, "bad_route", 400);
    out[name] = raw;
  }
  return out;
}

export function routeLinesFor(raw: unknown): string {
  const routes = Array.isArray(raw) ? raw.filter(isObject) : [];
  if (routes.length === 0) return "No routes are active on this page.";
  const lines = routes.map((route) => {
    const status = typeof route.status === "number" ? ` ${route.status}` : "";
    const times = typeof route.times === "number" ? `, ${route.times} time(s)` : "";
    const method = typeof route.method === "string" && route.method ? `${textIn(route.method, "", 32)} ` : "";
    return `- ${textIn(route.id, "?", 10)}: ${method}${textIn(route.url, "", 300)} → ${textIn(route.action, "?", 10)}${status} (hits ${Number(route.hits) || 0}${times})`;
  });
  return `Active routes (newest wins):\n${lines.join("\n")}`;
}

export function headerLinesFor(title: string, headers: unknown): string[] {
  if (!isObject(headers)) return [];
  const entries = Object.entries(headers)
    .filter(([name, value]) => typeof name === "string" && typeof value === "string")
    .sort(([a], [b]) => a.localeCompare(b));
  if (entries.length === 0) return [];
  const lines = [`${title} (${entries.length}):`];
  const shown = entries.slice(0, 40);
  for (const [name, value] of shown) {
    lines.push(`  ${textIn(name, "?", 200)}: ${textIn(String(value), "", 1000).replace(/\r?\n/g, " ")}`);
  }
  if (entries.length > shown.length) lines.push(`  … ${entries.length - shown.length} more`);
  return lines;
}

export function formatSnapshotOutput(grant: BrowserGrant, value: unknown, root?: string, filter: string[] = []): string {
  if (!isObject(value)) throw new BrowserError("Chrome returned an empty snapshot", "bad_snapshot", 502);
  const doc = typeof value.doc === "string" ? value.doc : "?";
  const url = typeof value.url === "string" ? value.url : grant.url;
  const title = typeof value.title === "string" ? value.title : grant.title;
  const frameTag = typeof value.frame === "string" && value.frame && value.frame !== "f0" ? ` [frame ${value.frame}]` : "";
  const elements = Array.isArray(value.elements) ? (value.elements as SnapshotElement[]) : [];
  const shown = elements.length;
  const legacyTruncated = typeof value.truncated === "number" ? Math.max(0, Math.floor(value.truncated)) : 0;
  const pagingResponse = typeof value.offset === "number";
  const offset = pagingResponse ? Math.max(0, Math.floor(value.offset as number)) : 0;
  const total = typeof value.total === "number" ? Math.max(0, Math.floor(value.total)) : undefined;
  const remaining = typeof value.remaining === "number" ? Math.max(0, Math.floor(value.remaining)) : undefined;
  const moreFlag = value.more === true;
  const more =
    moreFlag ||
    (total !== undefined ? offset + shown < total : remaining !== undefined ? remaining > 0 : legacyTruncated > 0);
  const rootTag = root ? ` in ${JSON.stringify(root)}` : "";
  const filterText = filter.join(" | ");
  const filterTag = filter.length > 0 ? ` matching ${JSON.stringify(filterText)}` : "";
  const lines = [`Page ${grant.id}${frameTag}: ${title || "(untitled)"}`, `URL: ${url}`, `Document: ${doc}`];
  if (grant.errorPage) lines.push("Chrome is showing its own error page for this URL; browser_navigate_page can go elsewhere, back or reload.");
  if (typeof value.dialog === "string" && value.dialog) {
    lines.push(`A page dialog was dismissed with Cancel: ${value.dialog.slice(0, 500)}`);
  }
  if (shown === 0) {
    if (offset > 0) {
      lines.push(
        `No interactive elements at offset ${offset}${filter.length > 0 ? ` matching ${JSON.stringify(filterText)}` : ""}${total !== undefined ? ` (${total} in total)` : ""}.`,
      );
    } else if (filter.length > 0) {
      lines.push(`No interactive elements matched filter ${JSON.stringify(filterText)}.`);
    } else {
      lines.push("No interactive elements were found.");
    }
  } else {
    const span = offset > 0 ? `${offset + 1}–${offset + shown}` : `${shown}`;
    let count: string;
    if (total !== undefined) {
      count =
        total === shown && offset === 0
          ? `${shown} shown`
          : offset > 0
            ? `${span} of ${total}`
            : `${shown} shown of ${total}`;
    } else if (remaining !== undefined && remaining > 0) {
      count = offset > 0 ? `${span}, ${remaining} more` : `${shown} shown, ${remaining} more`;
    } else if (!pagingResponse && legacyTruncated > 0) {
      count = `${shown} shown, ${legacyTruncated} more`;
    } else if (more) {
      count = offset > 0 ? `${span}, more available` : `${shown} shown, more available`;
    } else {
      count = offset > 0 ? span : `${shown} shown`;
    }
    lines.push(`Interactive elements${rootTag}${filterTag} (${count}):`);
    for (const element of elements) {
      const ref = textIn(element.ref, "?", 20);
      const role = textIn(element.role, "element", 40);
      const name = textIn(element.name, "", 240).replace(/\s+/g, " ");
      const context = textIn(element.context, "", 80).replace(/\s+/g, " ");
      const bits = [`[${ref}] ${role}`];
      if (name) bits.push(JSON.stringify(name));
      if (context) bits.push(`ctx=${JSON.stringify(context)}`);
      if (typeof element.type === "string" && element.type) bits.push(`type=${element.type}`);
      if (typeof element.accept === "string" && element.accept) bits.push(`accept=${JSON.stringify(element.accept)}`);
      if (element.multiple === true) bits.push("multiple");
      if (element.hidden === true) bits.push("hidden");
      if (element.disabled === true) bits.push("disabled");
      if (element.checked === true) bits.push("checked");
      if (typeof element.css === "string" && element.css) bits.push(`css=${textIn(element.css, "", 200)}`);
      if (typeof element.locator === "string" && element.locator) bits.push(`→ page.${textIn(element.locator, "", 400)}`);
      lines.push(bits.join(" "));
    }
  }
  if (typeof value.tree === "string" && value.tree.trim()) {
    lines.push("", "Accessibility tree:", value.tree);
  }
  if (more) {
    if (pagingResponse && shown > 0) {
      const nextOffset = offset + shown;
      const rootArg = root ? `, root=${JSON.stringify(root)}` : "";
      const filterArg =
        filter.length > 0 ? `, filter=${JSON.stringify(filter.length === 1 ? filter[0]! : filter)}` : "";
      lines.push(
        `More elements: call browser_snapshot_page with offset=${nextOffset}${rootArg}${filterArg} (same page/frame) to list the next page; controls not listed can still be targeted with selector or visible text.`,
      );
    } else if (legacyTruncated > 0) {
      lines.push("More elements exist; controls not listed can still be targeted with selector or visible text.");
    }
  }
  return lines.join("\n") + throttlingNoteFor(value);
}

export function formatNetworkRequestOutput(grant: BrowserGrant, value: unknown, maxChars: number): string {
  if (!isObject(value)) throw new BrowserError("Chrome returned no network detail", "bad_network", 502);
  const seq = typeof value.seq === "number" ? value.seq : 0;
  const method = textIn(value.method, "GET", 10);
  const url = textIn(value.url, "", 2000);
  const status =
    typeof value.status === "number"
      ? String(value.status)
      : typeof value.failed === "string"
        ? `failed: ${value.failed}`
        : "pending";
  const statusText = typeof value.statusText === "string" && value.statusText ? ` ${value.statusText}` : "";
  const duration = typeof value.durationMs === "number" ? ` · ${Math.round(value.durationMs)} ms` : "";
  const type = typeof value.type === "string" ? ` [${value.type}]` : "";
  const mime = typeof value.mimeType === "string" && value.mimeType ? ` · ${value.mimeType}` : "";
  const frameTag = typeof value.frame === "string" && value.frame && value.frame !== "f0" ? ` [frame ${value.frame}]` : "";
  const lines = [`Page ${grant.id}${frameTag}: request #${seq}`, `${method} ${url} → ${status}${statusText}${duration}${type}${mime}`];
  lines.push(...headerLinesFor("Request headers", value.requestHeaders));
  if (typeof value.requestBody === "string") {
    const body = textIn(value.requestBody, "", maxChars);
    const truncated = value.requestBodyTruncated === true;
    if (body.length === 0) lines.push("Request body: empty");
    else {
      lines.push(`Request body (${value.requestBody.length} chars${truncated ? ", truncated" : ""}):`, body);
    }
  } else if (value.requestBodyUnavailable === true) {
    lines.push("Request body: unavailable (Chrome no longer holds it)");
  }
  lines.push(...headerLinesFor("Response headers", value.responseHeaders));
  if (typeof value.responseBody === "string") {
    const body = textIn(value.responseBody, "", maxChars);
    const total = typeof value.responseBodyTotalChars === "number" ? value.responseBodyTotalChars : body.length;
    if (body.length === 0) lines.push("Response body: empty");
    else {
      const truncated = value.responseBodyTruncated === true;
      lines.push(`Response body (${total} chars${truncated ? `, showing first ${body.length}` : ""}):`, body);
    }
  } else if (value.responseBodyEncoding === "base64") {
    const bytes = typeof value.responseBodyBytes === "number" ? `, ${value.responseBodyBytes} bytes` : "";
    lines.push(`Response body: binary${bytes} (not shown)`);
  } else if (typeof value.responseBodyError === "string" && value.responseBodyError) {
    lines.push(`Response body: unavailable (${textIn(value.responseBodyError, "", 300)})`);
  }
  return lines.join("\n");
}
