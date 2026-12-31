// The browser bridge: pairing, page ownership, and the tool-facing side of
// the Chrome connection.
//
// Everything here is local to the Strata service. The Chrome extension is a
// separate, explicitly paired program; this module coordinates grant ownership
// (bridge-grants.ts), the paired WebSocket transport (bridge-ws.ts), and the
// agent-facing tool handlers (tools/*).

import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";
import type {
  PluginUpgradeContext,
  PluginUpgradeResult,
  ToolCallResult,
} from "@agent-strata/plugin-sdk";
import {
  dropGrant,
  grantForTab,
  grantOpenedPage,
  handleBridgeRoute,
  persistResume,
  pushState,
  releaseGrant,
  sweepGrants,
} from "./bridge-grants";
import type { BridgeState } from "./bridge-state";
import {
  ACTING_TOOLS,
  BATCH_PLAN,
  BATCH_TOOLS,
  BrowserError,
  DEFAULT_GRANT_IDLE_MS,
  DEFAULT_REQUEST_TIMEOUT_MS,
  EXPECT_FAILED,
  EXPECT_TOOLS,
  HISTORY_LIMIT,
  MAX_SCREENSHOT_BASE64,
  OPENED_TAB_TTL_MS,
  PROTECTED_TOOLS,
  WRITE_TOOLS,
  expectationIn,
  failureResultFor,
  intIn,
  isLoopbackHostHeader,
  isLoopbackPeer,
  isRetryableError,
  normalizeTabs,
  parseProtectedOrigins,
  responseLineFor,
  tryCloseSocket,
  type BatchInput,
  type BatchStep,
  type BrowserBridgeOptions,
  type BrowserGrant,
  type BrowserToolResult,
  type Connection,
  type Expectation,
  type OpenedPage,
} from "./bridge-types";
import { askConnection, handleBridgeUpgrade } from "./bridge-ws";
import { normalizeBrowserToolInput, validateBrowserToolInput } from "./input-check";
import { BATCH_TOOL_NAMES } from "./manifest";
import {
  PAIRING_CODE_TTL_MS,
  errorMessage,
  isObject,
  originOf,
  parseElementRef,
  textIn,
} from "./protocol";
import { PairingStore } from "./store";
import { dispatchBrowserTool, type BridgeToolHost } from "./tools/index";

export {
  BrowserError,
  MAX_SCREENSHOT_BASE64,
  isLoopbackHostHeader,
  isLoopbackPeer,
  normalizeTabs,
  type BrowserBridgeOptions,
  type BrowserGrant,
};

export class BrowserBridge {
  readonly store: PairingStore;
  private readonly state: BridgeState;
  private readonly approvalContext = new AsyncLocalStorage<{ token: string; tool: string }>();
  private readonly toolHost: BridgeToolHost;

  constructor(options: BrowserBridgeOptions) {
    this.store = new PairingStore(options.dataDir);
    // A corrupt file is a visible failure on enable, not a silent reset.
    this.store.load();

    this.state = {
      store: this.store,
      options,
      now: options.now ?? (() => Date.now()),
      timeoutMs: options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
      idleMs: options.idleMs ?? DEFAULT_GRANT_IDLE_MS,
      pairingTtlMs: options.pairingTtlMs ?? PAIRING_CODE_TTL_MS,
      protectedOrigins: parseProtectedOrigins(options.protectedOrigins),
      bySocket: new Map(),
      byClient: new Map(),
      pending: new Map(),
      grants: new Map(),
      excludedTabs: new Map(),
      browserSessions: new Map(),
      activePage: new Map(),
      tabsByClient: new Map(),
      lastActor: new Map(),
      openedTabs: new Map(),
      histories: new Map(),
      pairing: undefined,
      sequence: 0,
      historySequence: 0,
    };

    this.toolHost = {
      dataDir: options.dataDir,
      logger: options.logger,
      timeoutMs: this.state.timeoutMs,
      store: this.store,
      byClient: this.state.byClient,
      grants: this.state.grants,
      activePage: this.state.activePage,
      histories: this.state.histories,
      now: () => this.state.now(),
      allGrants: () => this.allGrants(),
      resolveTargets: (sessionId, page) => this.resolveTargets(sessionId, page),
      requireActive: (grant) => this.requireActive(grant),
      requireExtensionFor: (grant, minimum, what) => this.requireExtensionFor(grant, minimum, what),
      connFor: (grant) => this.connFor(grant),
      pickConnection: () => this.pickConnection(),
      ask: (conn, method, params, opts) => askConnection(this.state, conn, method, params, opts),
      sendToGrant: (grant, method, params, signal, timeoutMs) =>
        this.sendToGrant(grant, method, params, signal, timeoutMs),
      touch: (grant) => this.touch(grant),
      frameIn: (input, grant) => this.frameIn(input, grant),
      refIn: (value, grant) => this.refIn(value, grant),
      targetIn: (input, required, grant, allowText) => this.targetIn(input, required, grant, allowText),
      grantOpenedPage: (clientId, tabId, result, fallbackUrl, sessionId) =>
        grantOpenedPage(this.state, clientId, tabId, result, fallbackUrl, sessionId),
      adoptTool: (id, sessionId, signal) => this.adoptTool(id, sessionId, signal),
      dropGrant: (grant) => dropGrant(this.state, grant),
      releaseGrant: (grant) => releaseGrant(this.state, grant),
      pushState: (clientId) => pushState(this.state, clientId),
      batchSteps: (raw, sessionId) => this.batchSteps(raw, sessionId),
      issueApproval: (grant, tool) => this.issueApproval(grant, tool),
      callTool: (tool, input, sessionId, signal) => this.callTool(tool, input, sessionId, signal),
      checkExpectation: (grant, expected, frame, responseAfter, signal) =>
        this.checkExpectation(grant, expected, frame, responseAfter, signal),
    };
  }

  handleRoute(req: Request, subpath: string): Promise<Response | undefined> {
    return handleBridgeRoute(this.state, req, subpath);
  }

  sweep(now = this.state.now()): void {
    sweepGrants(this.state, now);
  }

  upgrade(
    req: Request,
    subpath: string,
    context?: PluginUpgradeContext,
  ): Promise<PluginUpgradeResult | Response | undefined> {
    return handleBridgeUpgrade(this.state, req, subpath, context);
  }

  shutdown(): void {
    try {
      persistResume(this.state);
    } catch (error) {
      this.state.options.logger?.warn("could not save the browser grant list", errorMessage(error));
    }
    for (const [id, pending] of [...this.state.pending.entries()]) {
      this.state.pending.delete(id);
      clearTimeout(pending.timer);
      if (pending.signal && pending.onAbort) pending.signal.removeEventListener("abort", pending.onAbort);
      pending.reject(new BrowserError("The browser plugin was stopped.", "shutdown", 503));
    }
    for (const conn of this.state.bySocket.values()) {
      if (conn.hello) clearTimeout(conn.hello);
      tryCloseSocket(conn.ws, 1001, "browser plugin stopped");
    }
    this.state.byClient.clear();
    this.state.bySocket.clear();
    this.state.tabsByClient.clear();
    this.state.grants.clear();
    this.state.excludedTabs.clear();
    this.state.openedTabs.clear();
    this.state.lastActor.clear();
    this.state.histories.clear();
    this.state.browserSessions.clear();
    this.state.pairing = undefined;
  }

  sessionEnded(sessionId: string): void {
    this.state.activePage.delete(sessionId);
    this.state.histories.delete(sessionId);
    for (const [id, opened] of this.state.openedTabs) {
      if (opened.sessionId === sessionId) this.state.openedTabs.delete(id);
    }
  }

  approvalFor(tool: string, input: Record<string, unknown>, sessionId: string): "ask" | undefined {
    if (tool === "paste_secret") return "ask";
    if (!PROTECTED_TOOLS.has(tool) || this.state.protectedOrigins.size === 0) return undefined;
    try {
      const grant = this.resolveTargets(sessionId, input.page)[0]!;
      const framed = typeof input.frame === "string" || (typeof input.ref === "string" && input.ref.includes(":"));
      return this.state.protectedOrigins.has(grant.origin) || (framed && this.state.protectedOrigins.size > 0)
        ? "ask"
        : undefined;
    } catch {
      return undefined;
    }
  }

  async approved(
    tool: string,
    input: Record<string, unknown>,
    sessionId: string,
  ): Promise<Record<string, unknown> | undefined> {
    if (this.approvalFor(tool, input, sessionId) !== "ask") return undefined;
    const grant = this.resolveTargets(sessionId, input.page)[0]!;
    this.requireActive(grant);
    const token = await this.issueApproval(grant, tool);
    return { __browserApproval: token };
  }

  nestedToolCalls(tool: string, input: Record<string, unknown>, sessionId: string): BatchStep[] | undefined {
    if (tool !== "batch") return undefined;
    return this.batchSteps(input, sessionId);
  }

  async callTool(
    tool: string,
    input: Record<string, unknown>,
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<ToolCallResult> {
    const token = typeof input.__browserApproval === "string" ? input.__browserApproval : "";
    return this.approvalContext.run({ token, tool }, async () => {
      const started = this.state.now();
      let result: ToolCallResult;
      let failure: BrowserError | undefined;
      try {
        if (this.approvalFor(tool, input, sessionId) === "ask" && !token) {
          throw new BrowserError("This action needs fresh reader approval.", "confirmation_required", 403);
        }
        result = await this.runTool(tool, input, sessionId, signal);
      } catch (error) {
        failure =
          error instanceof BrowserError
            ? error
            : new BrowserError(`browser tool failed: ${errorMessage(error)}`, "browser_error", 500, WRITE_TOOLS.has(tool));
        result = failureResultFor(tool, failure);
      }
      const verificationFailed = (result as BrowserToolResult)[EXPECT_FAILED] === true;
      if (tool !== "history") this.recordHistory(tool, input, sessionId, started, result, failure, verificationFailed);
      const note = await this.openedTabsNote(sessionId).catch(() => "");
      return note ? { ...result, output: result.output + note } : result;
    });
  }

  private async runTool(
    tool: string,
    input: Record<string, unknown>,
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<ToolCallResult> {
    this.sweep();
    const blocked = this.state.options.sessionBlocked?.(sessionId);
    if (blocked) throw new BrowserError(blocked, "session_not_allowed", 403);
    const inputErr = validateBrowserToolInput(tool, input);
    if (inputErr) throw new BrowserError(inputErr, "bad_request", 400);
    if (ACTING_TOOLS.has(tool)) {
      const target = this.resolveTargets(sessionId, input.page)[0];
      if (target) this.state.lastActor.set(target.id, sessionId);
    }
    const expected = input.expect === undefined ? undefined : expectationIn(input.expect);
    if (expected && !EXPECT_TOOLS.has(tool)) {
      throw new BrowserError(`expect is not supported for ${tool}.`, "bad_expect", 400);
    }
    let grant: BrowserGrant | undefined;
    let responseAfter = 0;
    if (expected) {
      grant = this.resolveTargets(sessionId, input.page)[0]!;
      this.requireActive(grant);
      this.requireExtensionFor(grant, [1, 6], "action expectations");
      if (expected.response) responseAfter = await this.networkBaseline(grant, signal);
    }
    const result = await dispatchBrowserTool(this.toolHost, tool, input, sessionId, signal);
    if (!expected || !grant) return result;
    if (result.isError) return { ...result, output: `${result.output}\nExpectation was not checked because the action failed.` };
    const checked = await this.checkExpectation(grant, expected, this.frameIn(input, grant), responseAfter, signal);
    if (checked.isError) {
      const failed: BrowserToolResult = {
        output:
          `${result.output}\n${checked.output}\n` +
          "The action ran, but its expectation failed. Do not retry the action automatically; inspect the page and browser_history before deciding.",
        isError: true,
        [EXPECT_FAILED]: true,
      };
      return failed;
    }
    return { output: `${result.output}\n${checked.output}` };
  }

  private async issueApproval(grant: BrowserGrant, tool: string): Promise<string> {
    this.requireExtensionFor(grant, [1, 6], "protected actions and clipboard-secret paste");
    const token = `ba_${randomBytes(24).toString("base64url")}`;
    await this.sendToGrant(grant, "page.approve", { approval: token, approvalTool: tool }, undefined, 5000);
    return token;
  }

  private batchSteps(raw: Record<string, unknown>, sessionId: string): BatchStep[] {
    const input = raw as BatchInput;
    if (input[BATCH_PLAN]) return input[BATCH_PLAN];
    if (!Array.isArray(input.steps) || input.steps.length < 1 || input.steps.length > 12) {
      throw new BrowserError(
        `steps must contain 1–12 items: [{ tool, input }]. Allowed tools: ${BATCH_TOOL_NAMES.join(", ")}.`,
        "bad_batch",
        400,
      );
    }
    const plan: BatchStep[] = input.steps.map((rawStep, index) => {
      if (!isObject(rawStep) || typeof rawStep.tool !== "string" || !BATCH_TOOLS.has(rawStep.tool)) {
        throw new BrowserError(
          `Step ${index + 1} has a tool outside the batch whitelist. Allowed tools: ${BATCH_TOOL_NAMES.join(", ")}.`,
          "bad_batch",
          400,
        );
      }
      if (rawStep.input !== undefined && !isObject(rawStep.input)) {
        throw new BrowserError(`Step ${index + 1} input must be an object.`, "bad_batch", 400);
      }
      const stepInput: Record<string, unknown> = normalizeBrowserToolInput(
        rawStep.tool,
        { ...(isObject(rawStep.input) ? rawStep.input : {}) },
      );
      if (input.page !== undefined) {
        if (stepInput.page !== undefined && stepInput.page !== input.page) {
          throw new BrowserError("Every batch step must use the batch's page.", "bad_batch", 400);
        }
        stepInput.page = input.page;
      } else if (stepInput.page === undefined) {
        const current = this.state.activePage.get(sessionId);
        if (current) stepInput.page = current;
      }
      return { tool: rawStep.tool, input: stepInput };
    });
    Object.defineProperty(input, BATCH_PLAN, { value: plan, enumerable: false });
    return plan;
  }

  private async openedTabsNote(sessionId: string): Promise<string> {
    const news = [...this.state.openedTabs].filter(([, opened]) => opened.sessionId === sessionId && !opened.told);
    if (news.length === 0) return "";
    if (this.store.accessMode() === "shared") {
      const deadline = Date.now() + 1000;
      while (Date.now() < deadline && news.some(([, opened]) => !grantForTab(this.state, opened.clientId, opened.tabId))) {
        await Bun.sleep(50);
      }
    }
    const lines: string[] = [];
    for (const [id, opened] of news) {
      if (!this.state.openedTabs.has(id)) continue;
      opened.told = true;
      const grant = grantForTab(this.state, opened.clientId, opened.tabId);
      if (grant) {
        lines.push(`Page ${opened.openerId} opened a new tab: page ${grant.id} (${grant.url}). Pass page: "${grant.id}" to work with it.`);
        continue;
      }
      const listed = this.state.tabsByClient.get(opened.clientId)?.get(opened.tabId)?.url;
      const site = originOf(listed ?? "") ?? originOf(opened.url);
      lines.push(
        `Page ${opened.openerId} opened a new tab${site ? ` at ${site}` : ""}. It is not under Agent's control; if the task needs it, take it over with browser_open {"tab": "${id}"}.`,
      );
    }
    return lines.map((line) => `\n${line}`).join("");
  }

  private async adoptTool(id: unknown, sessionId: string, signal?: AbortSignal): Promise<ToolCallResult> {
    const opened = typeof id === "string" ? this.state.openedTabs.get(id) : undefined;
    if (!opened || opened.sessionId !== sessionId || this.state.now() - opened.at > OPENED_TAB_TTL_MS) {
      throw new BrowserError(
        "No such new tab. tab takes the id a result reported after this session's own action opened a tab; it expires after 10 minutes or when the tab closes.",
        "no_such_tab",
        404,
      );
    }
    const conn = this.state.byClient.get(opened.clientId);
    if (!conn?.welcomed) throw new BrowserError("Chrome is not connected.", "not_connected", 503);
    const held = grantForTab(this.state, opened.clientId, opened.tabId);
    if (held && held.createdBy !== "shared") {
      this.state.activePage.set(sessionId, held.id);
      return { output: `The new tab is already page ${held.id} (${held.url}). It is now this session's current page.` };
    }
    const result = await askConnection<OpenedPage>(this.state, conn, "page.adopt", { tabId: opened.tabId }, { signal });
    if (!this.state.openedTabs.has(String(id))) throw new BrowserError("The new tab is no longer available.", "no_such_tab", 404);
    const grant = grantOpenedPage(this.state, opened.clientId, opened.tabId, result, opened.url, sessionId);
    this.state.openedTabs.delete(String(id));
    return {
      output:
        `Took over the new tab as page ${grant.id} (${grant.title || "untitled"}): ${grant.url}. It is now this session's current page and browser_close can close it.` +
        (grant.errorPage ? " Chrome shows its error page there." : "") +
        "\nIts requests and console are recorded from now on; reload it to record its first load.",
    };
  }

  private connFor(grant: BrowserGrant): Connection {
    const conn = this.state.byClient.get(grant.clientId);
    if (!conn || !conn.welcomed) {
      throw new BrowserError(
        "Chrome is not connected. Open Chrome with the Agent Handoff extension, or check Settings → Plugins → Browser.",
        "not_connected",
        503,
      );
    }
    return conn;
  }

  private pickConnection(): Connection {
    const conns = [...this.state.byClient.values()].filter((conn) => conn.welcomed);
    if (conns.length === 0) {
      throw new BrowserError(
        "Chrome is not connected. Open Chrome with the Agent Handoff extension, or check Settings → Plugins → Browser.",
        "not_connected",
        503,
      );
    }
    return conns[0]!;
  }

  private sendToGrant<T>(
    grant: BrowserGrant,
    method: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
    timeoutMs?: number,
  ): Promise<T> {
    const approval = this.approvalContext.getStore();
    return askConnection<T>(
      this.state,
      this.connFor(grant),
      method,
      {
        tabId: grant.tabId,
        ...params,
        ...(approval?.token && approval.tool !== "batch" ? { approval: approval.token, approvalTool: approval.tool } : {}),
      },
      { signal, timeoutMs },
    );
  }

  private touch(grant: BrowserGrant): void {
    grant.lastUsedAt = this.state.now();
  }

  private recordHistory(
    tool: string,
    input: Record<string, unknown>,
    sessionId: string,
    started: number,
    result: ToolCallResult,
    failure?: BrowserError,
    verificationFailed = false,
  ): void {
    const entries = this.state.histories.get(sessionId) ?? [];
    const rawPage = typeof input.page === "string" && input.page !== "all" ? input.page : this.state.activePage.get(sessionId);
    entries.push({
      seq: ++this.state.historySequence,
      at: started,
      tool,
      ...(rawPage ? { page: textIn(rawPage, "", 100) } : {}),
      durationMs: Math.max(0, this.state.now() - started),
      outcome: failure?.outcome ?? (verificationFailed ? "unverified" : result.isError ? "failed" : "completed"),
      ...(failure
        ? { code: failure.code.toLowerCase(), retryable: isRetryableError(tool, failure) }
        : verificationFailed
          ? { code: "expectation_failed", retryable: false }
          : result.isError
            ? { code: "tool_failed" }
            : {}),
    });
    this.state.histories.set(sessionId, entries.slice(-HISTORY_LIMIT));
  }

  private allGrants(): BrowserGrant[] {
    return [...this.state.grants.values()];
  }

  private resolveTargets(sessionId: string, page: unknown): BrowserGrant[] {
    const all = this.allGrants();
    if (page === "all") return all;
    if (typeof page === "string" && page.length > 0) {
      const found = all.find((grant) => grant.id === page);
      if (!found) throw new BrowserError(`No page ${page} is authorized. browser_tabs lists the shared pages.`, "no_such_page", 404);
      this.state.activePage.set(sessionId, found.id);
      return [found];
    }
    const currentId = this.state.activePage.get(sessionId);
    const current = currentId ? all.find((grant) => grant.id === currentId) : undefined;
    if (current) return [current];
    if (all.length === 1) {
      this.state.activePage.set(sessionId, all[0]!.id);
      return [all[0]!];
    }
    if (all.length === 0) {
      throw new BrowserError(
        "No Chrome page is authorized yet. The reader hands one over with the Agent Handoff extension (Chrome right-click → “Hand to Agent”, or the settings page).",
        "no_page",
        404,
      );
    }
    throw new BrowserError(
      `No current page for this session. Call browser_tabs, then pass page (for example "${all[0]!.id}").`,
      "page_required",
      400,
    );
  }

  private requireActive(grant: BrowserGrant): void {
    if (grant.status !== "active") {
      throw new BrowserError(
        grant.reason || "The page is paused; ask the reader to confirm it in Settings → Plugins → Browser.",
        grant.status === "blocked" ? "blocked" : "paused",
        409,
      );
    }
  }

  private frameIn(input: Record<string, unknown>, grant: BrowserGrant): { frame?: string } {
    if (input.frame === undefined || input.frame === "") return {};
    if (typeof input.frame !== "string" || !input.frame.trim() || input.frame.length > 500) {
      throw new BrowserError("frame must be a non-empty frame alias (e.g. f1), frameId, name, or URL substring.", "bad_frame", 400);
    }
    this.requireExtensionFor(grant, [1, 4], "frame targeting");
    return { frame: input.frame.trim() };
  }

  private refIn(value: unknown, grant?: BrowserGrant): string {
    const parsed = parseElementRef(value);
    if (!parsed) {
      throw new BrowserError(
        "ref must be an element reference from browser_snapshot_page, such as e3 or f2:e12.",
        "bad_ref",
        400,
      );
    }
    if (parsed.frameAlias && grant) {
      this.requireExtensionFor(grant, [1, 4], "frame-scoped element refs");
    }
    return parsed.ref;
  }

  private targetIn(
    input: Record<string, unknown>,
    required: boolean,
    grant?: BrowserGrant,
    allowText = false,
  ): { params: Record<string, unknown>; label: string } {
    const params: Record<string, unknown> = {};
    if (input.timeout_ms !== undefined) params.timeout_ms = intIn(input.timeout_ms, 5000, 0, 30_000);
    const hasRef = input.ref !== undefined;
    const hasSelector = typeof input.selector === "string" && input.selector.trim().length > 0;
    const hasText = allowText && typeof input.text === "string" && input.text.trim().length > 0;
    const count = Number(hasRef) + Number(hasSelector) + Number(hasText);
    if (count > 1) {
      throw new BrowserError(
        allowText ? "Give only one of ref, selector, or text." : "Give ref or selector, not both.",
        "bad_target",
        400,
      );
    }
    if (hasRef) {
      params.ref = this.refIn(input.ref, grant);
      return { params, label: String(params.ref) };
    }
    if (hasSelector) {
      const sel = String(input.selector);
      if (sel.length > 1000) throw new BrowserError("selector is too long", "bad_target", 400);
      params.selector = sel;
      return { params, label: sel };
    }
    if (hasText) {
      if (grant) this.requireExtensionFor(grant, [1, 4], "visible-text targeting");
      const text = String(input.text).trim();
      if (text.length > 500) throw new BrowserError("text is too long", "bad_target", 400);
      params.text = text;
      if (input.exact === true) params.exact = true;
      return { params, label: `text=${JSON.stringify(text)}` };
    }
    if (required) {
      throw new BrowserError(
        (allowText
          ? "Give ref (from browser_snapshot_page), a CSS selector, or visible text."
          : "Give ref (from browser_snapshot_page) or a CSS selector.") +
          " If you already passed a target key, check its spelling and nesting — undeclared parameter names are stripped by agent runtimes before reaching the tool.",
        "bad_target",
        400,
      );
    }
    return { params, label: "" };
  }

  private requireExtensionFor(grant: BrowserGrant, minimum: [number, number, number?], what: string): void {
    const conn = this.connFor(grant);
    const match = /^(\d+)\.(\d+)(?:\.(\d+))?/.exec(conn.extensionVersion ?? "");
    const major = match ? Number(match[1]) : -1;
    const minor = match ? Number(match[2]) : -1;
    const patch = match ? Number(match[3] ?? 0) : -1;
    const minPatch = minimum[2] ?? 0;
    const ok =
      major > minimum[0] ||
      (major === minimum[0] &&
        (minor > minimum[1] || (minor === minimum[1] && patch >= minPatch)));
    if (ok) return;
    const need = minPatch > 0 ? `v${minimum[0]}.${minimum[1]}.${minPatch}` : `v${minimum[0]}.${minimum[1]}`;
    throw new BrowserError(
      `${what} needs the current Agent Handoff extension (${need} or newer). Reload it in chrome://extensions (the desktop app writes the current build there on start), then try again.`,
      "extension_outdated",
      409,
    );
  }

  private async networkBaseline(grant: BrowserGrant, signal?: AbortSignal): Promise<number> {
    const result = await this.sendToGrant<{ entries?: unknown }>(grant, "page.network", { limit: 1 }, signal);
    const entries = Array.isArray(result?.entries) ? result.entries : [];
    const last = entries.length > 0 && isObject(entries.at(-1)) ? entries.at(-1)! : {};
    return typeof last.seq === "number" && Number.isInteger(last.seq) ? last.seq : 0;
  }

  private async checkExpectation(
    grant: BrowserGrant,
    expected: Expectation,
    frame: { frame?: string },
    responseAfter: number | "last_action",
    signal?: AbortSignal,
  ): Promise<ToolCallResult> {
    const checks: Promise<{ ok: boolean; text: string }>[] = [];
    if (expected.response) {
      const condition = expected.response;
      checks.push(
        this.sendToGrant<{ met?: boolean; waitedMs?: number; entry?: unknown }>(
          grant,
          "page.wait_response",
          {
            ...condition,
            ...(responseAfter === "last_action" ? { since_action: true } : { after: responseAfter }),
            timeout_ms: expected.timeoutMs,
          },
          signal,
          45_000,
        ).then((result) => ({
          ok: result?.met === true,
          text: result?.met
            ? `Response: ${responseLineFor(result.entry)}`
            : `Response not matched ${responseAfter === "last_action" ? "since the last action" : `after #${responseAfter}`}: ${JSON.stringify(condition)}`,
        })),
      );
    }
    if (Object.keys(expected.wait).length > 0) {
      checks.push(
        this.sendToGrant<{ met?: boolean; waitedMs?: number }>(
          grant,
          "page.wait",
          { ...frame, ...expected.wait, timeout_ms: expected.timeoutMs },
          signal,
          45_000,
        ).then((result) => ({
          ok: result?.met === true,
          text: result?.met
            ? `Page conditions met: ${JSON.stringify(expected.wait)}`
            : `Page conditions not met: ${JSON.stringify(expected.wait)}`,
        })),
      );
    }
    const results = await Promise.all(checks);
    this.touch(grant);
    return {
      output: results.map((result) => `${result.ok ? "PASS" : "FAIL"} ${result.text}`).join("\n"),
      ...(results.every((result) => result.ok) ? {} : { isError: true }),
    };
  }
}
