// sessions_create / sessions_send / sessions_status — acting on sessions.
//
// A session the reader is using may start another one beside it, in the same
// workspace on the same connection (or in another workspace when the plugin's
// scope covers every workspace), hand it a task, and later look in on it or
// add to it. Workspace peer contact is opt-in and uses the same connection.
// Both paths require an idle target. Creation is recorded in
// links.json, never as a parent — the created session is an ordinary root the
// reader can open and talk to.
//
// Every answer is JSON in `output`, errors included, so the calling agent can
// act on a code instead of parsing a sentence.

import { randomUUID } from "node:crypto";
import { isAbsolute, normalize, parse, sep } from "node:path";
import type { PluginContext, ToolCallRequest, ToolCallResult } from "@agent-strata/plugin-sdk";
import type { SessionView } from "@agent-strata/projector";
import { PeerContactRelay, type ContactScope, type PeerSendPlan } from "./contact-relay";
import type { ContactsFile } from "./contacts";
import type { Delivery, DeliveryState, Link, LinksFile } from "./links";
import { newMessageId } from "./message-id";

/** How many unarchived sessions one session may have created. */
export const MAX_OPEN_CREATED = 8;
/** The longest prompt or message one call may carry. */
export const MAX_TEXT = 20_000;
/** How many sessions one sessions_status call may ask about. */
export const MAX_STATUS = 20;
/** One create or one prompt may not hold the tool call longer than this. */
const OPERATION_TIMEOUT_MS = 30_000;
const MAX_TITLE = 200;

/** The acting surface the host injects; the same paths a user's own send takes. */
export interface SessionsControl {
  connectionOf(sessionId: string): string | undefined;
  connectionOnline(connectionId: string): boolean;
  canPrompt(connectionId: string): boolean;
  create(
    opts: { connectionId: string; title?: string; directory: string },
    signal?: AbortSignal,
  ): Promise<{ sessionId: string }>;
  prompt(
    sessionId: string,
    text: string,
    opts: { signal?: AbortSignal; messageId: string; connectionId: string; directory: string },
  ): Promise<void>;
  /** Archive or restore a session this plugin created (backend must support manage). */
  archive?(sessionId: string, archived: boolean): Promise<void>;
}

export interface RelayHost {
  view(sessionId: string): SessionView;
  workspaceOf(sessionId: string): string | undefined;
  control?: SessionsControl;
  isAutonomousSession?(sessionId: string): boolean;
  pendingToolAsk?(sessionId: string, view: SessionView): { request_id: string; tool: string } | undefined;
}

/** The prefix the created session reads its sender from; the UI strips it. */
export function relayedText(source: string, body: string): string {
  return `[from session: ${source}]\n\n${body}`;
}

const json = (value: unknown): ToolCallResult => ({ output: JSON.stringify(value, null, 2) });

function fail(error: string, message: string, extra: Record<string, unknown> = {}): ToolCallResult {
  return { output: JSON.stringify({ error, message, ...extra }, null, 2), isError: true };
}

/**
 * Whether a failed send may still have landed.
 *
 * A timeout or an abort means no answer came back, not that the backend said
 * no. The OpenCode driver keeps that cause on the error it throws.
 */
function indeterminate(error: unknown): boolean {
  for (let at: unknown = error, depth = 0; at instanceof Error && depth < 5; at = at.cause, depth++) {
    if (at.name === "TimeoutError" || at.name === "AbortError") return true;
  }
  return false;
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Reject when the signal fires, even if the work ignores it. */
function bounded<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

const textInput = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim().length > 0 ? value : undefined;

const usable = (workspace: string | undefined): workspace is string =>
  workspace !== undefined && workspace !== "unknown" && workspace !== "no workspace";

/** An absolute directory as a stable key: normalized, no trailing separator. */
function absoluteDirectory(value: string): string | undefined {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 4096 || !isAbsolute(trimmed)) return undefined;
  const root = parse(trimmed).root;
  let out = normalize(trimmed);
  while (out.length > root.length && out.endsWith(sep)) out = out.slice(0, -1);
  return out;
}

function sameDirectory(a: string | undefined, b: string | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  const key = (value: string): string => {
    const normalized = absoluteDirectory(value) ?? value;
    return process.platform === "win32" ? normalized.toLowerCase() : normalized;
  };
  return key(a) === key(b);
}

type SendRequest = Pick<ToolCallRequest, "sessionId" | "input" | "callId">;
type SendPlan =
  | ToolCallResult
  | { kind: "owned"; link: Link; target: string; message: string; chain?: string[] }
  | Extract<PeerSendPlan, { kind: "peer" }>;

export class SessionRelay {
  /** One create at a time per creating session, in this process. */
  private readonly creating = new Set<string>();
  /** One send at a time per target, so two calls cannot both pass the busy check. */
  private readonly sending = new Set<string>();
  private readonly peer?: PeerContactRelay;

  constructor(
    private readonly host: RelayHost,
    private readonly links: LinksFile,
    private readonly ctx: () => PluginContext,
    private readonly contacts?: ContactsFile,
    now?: () => number,
  ) {
    if (contacts) {
      this.peer = new PeerContactRelay({
        host,
        links,
        contacts,
        ctx,
        sending: this.sending,
        viewOf: (sessionId, link) => this.viewOf(sessionId, link),
        waitingOn: (sessionId, view) => this.waitingOn(sessionId, view),
        landed: (target, messageId) => this.landed(target, messageId) !== undefined,
        onChanged: (...sessionIds) => this.changed(...sessionIds),
        now,
      });
    }
  }

  /** Settle what the last run left in flight; once, at initialize. */
  recover(): void {
    const landed = (target: string, messageId: string) => this.landed(target, messageId) !== undefined;
    this.links.recover(landed);
    this.contacts?.recover(landed);
  }

  /**
   * The target's view, or an empty one when the plugin made it and nobody
   * has written to it yet.
   *
   * A session with no events is unknown to the store, and after a restart
   * the service no longer remembers creating it. The record is then the only
   * thing that says it exists, and where.
   */
  viewOf(sessionId: string, link?: Link): SessionView | undefined {
    try {
      return this.host.view(sessionId);
    } catch {
      if (!link || link.target !== sessionId || link.state !== "created") return undefined;
      return {
        session_id: sessionId,
        backend: sessionId.split(":")[0] ?? "unknown",
        workspace: link.workspace,
        title: link.title,
        status: "active",
        busy: false,
        turns: [],
        orphans: [],
        pending_permissions: [],
        pending_questions: [],
        files_changed: [],
        totals: {
          input: 0,
          output: 0,
          reasoning: 0,
          cache_read: 0,
          cache_write: 0,
          cost_usd: 0,
          tool_calls: 0,
          tool_errors: 0,
          permissions_denied: 0,
        },
      };
    }
  }

  private landed(target: string, messageId: string): SessionView["turns"][number] | undefined {
    try {
      return this.host.view(target).turns.find((turn) => turn.turn_id === messageId);
    } catch {
      return undefined;
    }
  }

  /**
   * Tell both sides the relation moved. The plugin's own stream is for any
   * reader of this plugin; the service stream is the one every open session
   * view already holds, so the desktop needs no extra connection per pane.
   */
  private changed(...sessionIds: string[]): void {
    for (const session_id of sessionIds) {
      this.ctx().emit({ type: "links.changed", data: { session_id } });
      this.ctx().emit({ type: "stream", data: { type: "sessions.links.changed", session_id } });
    }
  }

  /** The rules every write shares: a root session the reader is using, not one this plugin made. */
  private callerRefusal(source: string): ToolCallResult | undefined {
    let parent: string | undefined;
    try {
      parent = this.host.view(source).parent_session_id;
    } catch {
      // a caller with no events yet has no recorded parent either
    }
    if (parent) {
      return fail("not_root", "Only a top-level session can do this; a subagent session cannot.");
    }
    if (this.host.isAutonomousSession?.(source)) {
      return fail(
        "autonomous",
        "This session is running unattended (a goal or a schedule); only a session the reader is using can do this.",
      );
    }
    if (this.links.byTarget(source)?.state === "created") {
      return fail("recursive", "This session was created by sessions_create and cannot manage other sessions.");
    }
    return undefined;
  }

  // -------------------------------------------------------------------------
  // sessions_create
  // -------------------------------------------------------------------------

  async create(req: ToolCallRequest, globalScope = false): Promise<ToolCallResult> {
    const control = this.host.control;
    if (!control) return fail("unsupported", "This build cannot create sessions from a tool.");
    const source = req.sessionId;
    const title = textInput(req.input.title)?.trim().slice(0, MAX_TITLE);
    const prompt = textInput(req.input.prompt);
    if (prompt !== undefined && prompt.length > MAX_TEXT) {
      return fail("too_long", `prompt is ${prompt.length} characters; the limit is ${MAX_TEXT}.`);
    }

    if (req.callId) {
      const prior = this.links.byCall(source, req.callId);
      if (prior && prior.link.call_id === req.callId) return this.createResult(prior.link, true);
    }

    const callerWorkspace = this.host.workspaceOf(source);
    if (req.input.workspace !== undefined && typeof req.input.workspace !== "string") {
      return fail("invalid", "workspace must be an absolute directory path.");
    }
    let requested: string | undefined;
    if (typeof req.input.workspace === "string") {
      requested = absoluteDirectory(req.input.workspace);
      if (requested === undefined) return fail("invalid", "workspace must be an absolute directory path.");
    }
    if (requested !== undefined && !globalScope) {
      const own = usable(callerWorkspace) ? callerWorkspace : undefined;
      if (own === undefined) return fail("no_workspace", "This session has no workspace to create a session in.");
      if (!sameDirectory(requested, own)) {
        return fail(
          "out_of_scope",
          `Creating a session in another workspace needs the sessions plugin's scope set to every workspace; this session is limited to ${own}.`,
        );
      }
    }
    if (requested === undefined && !usable(callerWorkspace)) {
      return fail(
        "no_workspace",
        globalScope
          ? "This session has no workspace; pass workspace (an absolute directory path) to choose where the new session starts."
          : "This session has no workspace to create a session in.",
      );
    }
    const workspace =
      requested === undefined
        ? (callerWorkspace as string)
        : sameDirectory(requested, callerWorkspace)
          ? (callerWorkspace as string)
          : requested;
    const connectionId = control.connectionOf(source);
    if (!connectionId || !control.connectionOnline(connectionId)) {
      return fail("no_connection", "This session's backend is not connected; nothing was created.");
    }
    if (!control.canPrompt(connectionId)) {
      return fail("cannot_create", "This session's backend cannot create sessions.");
    }
    const refused = this.callerRefusal(source);
    if (refused) return refused;
    if (this.creating.has(source)) {
      return fail("limit", "Another sessions_create from this session is still running; wait for it to finish.");
    }
    const open = this.links.bySource(source).filter((link) => {
      if (link.state === "creating") return true;
      if (link.state !== "created" || !link.target) return false;
      const view = this.viewOf(link.target, link);
      return view !== undefined && view.archived !== true && view.deleted !== true;
    });
    if (open.length >= MAX_OPEN_CREATED) {
      return fail(
        "limit",
        `This session has already created ${open.length} sessions that are not archived; the limit is ${MAX_OPEN_CREATED}.`,
      );
    }

    this.creating.add(source);
    try {
      return await this.runCreate(req, control, { source, workspace, connectionId, title, prompt });
    } finally {
      this.creating.delete(source);
    }
  }

  private async runCreate(
    req: ToolCallRequest,
    control: SessionsControl,
    plan: { source: string; workspace: string; connectionId: string; title?: string; prompt?: string },
  ): Promise<ToolCallResult> {
    const { source, workspace, connectionId, title, prompt } = plan;
    const relay = prompt ? this.peer?.nextRelay(source) : undefined;
    if (relay && "output" in relay) return relay;
    const id = randomUUID();
    try {
      this.links.mutate((links) => {
        links.push({
          id,
          source,
          connection_id: connectionId,
          workspace,
          ...(title ? { title } : {}),
          ...(req.callId ? { call_id: req.callId } : {}),
          state: "creating",
          created_at: new Date().toISOString(),
          deliveries: [],
        });
      });
    } catch (error) {
      return fail("create_failed", `Could not record the new session before creating it: ${messageOf(error)}`);
    }

    const signal = AbortSignal.any([req.signal, AbortSignal.timeout(OPERATION_TIMEOUT_MS)]);
    let target: string;
    try {
      target = (await bounded(control.create({ connectionId, title, directory: workspace }, signal), signal)).sessionId;
    } catch (error) {
      const unknown = signal.aborted;
      const why = unknown ? "the backend did not answer before the call was stopped" : messageOf(error);
      this.settleLink(id, unknown ? "create_unknown" : "create_failed", why);
      return unknown
        ? fail(
            "create_unknown",
            "The backend may or may not have created the session. Nothing will be retried; check the sidebar before trying again.",
          )
        : fail("create_failed", `The backend did not create the session: ${why}`);
    }

    try {
      this.links.mutate((links) => {
        const link = links.find((row) => row.id === id);
        if (!link) throw new Error("record disappeared");
        link.target = target;
        link.state = "created";
      });
    } catch (error) {
      return fail(
        "relation_failed",
        `Session ${target} was created, but recording that this session created it failed (${messageOf(error)}). Nothing was sent to it; the reader can open it from the sidebar.`,
        { session_id: target },
      );
    }
    this.changed(source, target);

    const note = "It runs on its own. Use sessions_status to see how it is doing and sessions_read to read its results.";
    if (prompt === undefined) {
      return json({ session_id: target, workspace, created: true, delivery: "not_requested", note });
    }
    if (req.signal.aborted) {
      this.recordDelivery(id, { message_id: newMessageId(), tool: "create", state: "cancelled", call_id: req.callId });
      return json({ session_id: target, workspace, created: true, delivery: "cancelled", note });
    }
    const sent = await this.deliver(req, control, id, prompt, "create", relay?.chain);
    return json({
      session_id: target,
      workspace,
      created: true,
      delivery: sent.state,
      message_id: sent.messageId,
      ...(sent.error ? { delivery_error: sent.error } : {}),
      note:
        sent.state === "failed"
          ? "The session exists but did not take the task. sessions_send can try again."
          : sent.state === "unknown"
            ? "The task may or may not have reached it; sessions_status shows whether it landed. It will not be resent automatically."
            : note,
    });
  }

  /** What a repeated call with the same call id answers: the first call's outcome. */
  private createResult(link: Link, repeated: boolean): ToolCallResult {
    if (link.state === "created" && link.target) {
      const delivery = link.deliveries.find((d) => d.tool === "create");
      return json({
        session_id: link.target,
        workspace: link.workspace,
        created: true,
        delivery: delivery ? publicState(delivery.state) : "not_requested",
        ...(delivery ? { message_id: delivery.message_id } : {}),
        ...(repeated ? { repeated: true } : {}),
      });
    }
    if (link.state === "create_failed") return fail("create_failed", link.error ?? "The backend did not create the session.");
    return fail("create_unknown", "The first attempt's outcome is unknown; check the sidebar before trying again.");
  }

  private settleLink(id: string, state: Link["state"], error?: string): void {
    try {
      this.links.mutate((links) => {
        const link = links.find((row) => row.id === id);
        if (!link) return;
        link.state = state;
        if (error) link.error = error;
      });
    } catch (e) {
      this.ctx().logger.error(`could not record link ${id} as ${state}`, messageOf(e));
    }
  }

  private recordDelivery(
    linkId: string,
    delivery: Omit<Delivery, "at">,
  ): void {
    this.links.mutate((links) => {
      const link = links.find((row) => row.id === linkId);
      if (!link) throw new Error("record disappeared");
      const at = link.deliveries.find((d) => d.message_id === delivery.message_id);
      if (at) {
        at.state = delivery.state;
        if (delivery.error) at.error = delivery.error;
        return;
      }
      link.deliveries.push({ ...delivery, at: new Date().toISOString() });
    });
  }

  /**
   * Send one message to a created session and say what became of it.
   *
   * The id is written down before the prompt goes out, so a send whose answer
   * never came is checked against the target's turns — and never sent again.
   */
  private async deliver(
    req: ToolCallRequest,
    control: SessionsControl,
    linkId: string,
    body: string,
    tool: "create" | "send",
    chain?: string[],
  ): Promise<{ state: "submitted" | "failed" | "unknown"; messageId: string; error?: string }> {
    const link = this.links.all().find((row) => row.id === linkId);
    if (!link?.target) return { state: "failed", messageId: "", error: "the record of this session is gone" };
    const target = link.target;
    const messageId = newMessageId();
    try {
      this.recordDelivery(linkId, {
        message_id: messageId, tool, state: "sending", call_id: req.callId,
        ...(chain && chain.length > 1 ? { chain } : {}),
      });
    } catch (error) {
      return { state: "failed", messageId, error: `could not record the send, so it was not sent: ${messageOf(error)}` };
    }
    const signal = AbortSignal.any([req.signal, AbortSignal.timeout(OPERATION_TIMEOUT_MS)]);
    let state: "submitted" | "failed" | "unknown" = "submitted";
    let error: string | undefined;
    try {
      await bounded(
        control.prompt(target, relayedText(link.source, body), {
          signal,
          messageId,
          connectionId: link.connection_id,
          directory: link.workspace,
        }),
        signal,
      );
    } catch (e) {
      error = messageOf(e);
      if (this.landed(target, messageId)) state = "submitted";
      else state = signal.aborted || indeterminate(e) ? "unknown" : "failed";
    }
    try {
      this.recordDelivery(linkId, { message_id: messageId, tool, state, ...(error ? { error } : {}) });
    } catch (e) {
      this.ctx().logger.error(`could not record delivery ${messageId} as ${state}`, messageOf(e));
    }
    return { state, messageId, ...(error && state !== "submitted" ? { error } : {}) };
  }

  // -------------------------------------------------------------------------
  // sessions_send
  // -------------------------------------------------------------------------

  preflightSend(req: SendRequest, scopeWorkspace: string | undefined, contactScope: ContactScope): ToolCallResult | undefined {
    const plan = this.planSend(req, scopeWorkspace, contactScope);
    return "output" in plan ? plan : undefined;
  }

  private planSend(req: SendRequest, scopeWorkspace: string | undefined, contactScope: ContactScope): SendPlan {
    const control = this.host.control;
    if (!control) return fail("unsupported", "This build cannot send to sessions from a tool.");
    const source = req.sessionId;
    const raw = typeof req.input.session_id === "string" ? req.input.session_id.trim() : "";
    if (!raw) return fail("invalid", "session_id is required.");
    const message = textInput(req.input.message);
    if (message === undefined) return fail("invalid", "message is required.");
    if (message.length > MAX_TEXT) {
      return fail("too_long", `message is ${message.length} characters; the limit is ${MAX_TEXT}.`);
    }
    const target = this.ctx().resolveSession(raw);

    if (req.callId) {
      const prior = this.links.byCall(source, req.callId);
      const owned = prior?.delivery?.tool === "send" && prior.link.target
        ? { target: prior.link.target, ...prior.delivery }
        : undefined;
      const replay = owned ?? this.contacts?.byCall(source, req.callId);
      if (replay) {
        return json({
          session_id: replay.target,
          delivery: publicState(replay.state),
          message_id: replay.message_id,
          repeated: true,
        });
      }
    }

    const notFound = fail("not_found", `No session ${raw} that this session created.`);
    const link = this.links.byTarget(target);
    if (!link || link.source !== source || link.state !== "created" || target === source) {
      if (contactScope !== "workspace" || !this.peer) return notFound;
      const plan = this.peer.evaluate(source, target, raw, message, control);
      return plan.kind === "reject" ? plan.result : plan;
    }
    if (scopeWorkspace !== undefined && !sameDirectory(link.workspace, scopeWorkspace)) return notFound;
    const refused = this.callerRefusal(source);
    if (refused) return refused;

    const view = this.viewOf(target, link);
    if (!view) return notFound;
    if (view.archived || view.deleted) {
      return fail("archived", `Session ${target} is archived or deleted; nothing was sent.`, { session_id: target });
    }
    const owner = control.connectionOf(target);
    if (
      (usable(view.workspace) && !sameDirectory(view.workspace, link.workspace)) ||
      (owner !== undefined && owner !== link.connection_id)
    ) {
      return fail("moved", `Session ${target} is no longer in the workspace or on the connection it was created on.`, {
        session_id: target,
      });
    }
    if (!control.connectionOnline(link.connection_id)) {
      return fail("disconnected", `Session ${target}'s backend is not connected.`, { session_id: target });
    }
    const waiting = this.waitingOn(target, view);
    if (view.busy || this.sending.has(target)) {
      return fail("busy", `Session ${target} is running a turn; send again once it is idle.`, {
        session_id: target,
        state: this.stateOf(view),
      });
    }
    if (waiting.includes("permission") || waiting.includes("tool_approval")) {
      return fail("awaiting_permission", `Session ${target} is waiting for the reader to approve something.`, {
        session_id: target,
        state: { waiting },
      });
    }
    if (waiting.includes("question")) {
      return fail("awaiting_answer", `Session ${target} is waiting for the reader to answer a question.`, {
        session_id: target,
        state: { waiting },
      });
    }

    const relay = this.peer?.nextRelay(source, target);
    if (relay && "output" in relay) return relay;
    return { kind: "owned", link, target, message, chain: relay?.chain };
  }

  async send(
    req: ToolCallRequest,
    scopeWorkspace?: string,
    contactScope: ContactScope = "created",
  ): Promise<ToolCallResult> {
    // Always validate again: a target may have started work while the reader was deciding.
    const plan = this.planSend(req, scopeWorkspace, contactScope);
    if ("output" in plan) return plan;
    const control = this.host.control!;
    if (plan.kind === "peer") return this.peer!.executePeerSend(req, plan, control);
    const { link, target, message } = plan;
    this.sending.add(target);
    try {
      const sent = await this.deliver(req, control, link.id, message, "send", plan.chain);
      if (sent.state === "failed") {
        return fail("send_failed", `The message was not accepted: ${sent.error ?? "unknown error"}`, {
          session_id: target,
          delivery: "failed",
          message_id: sent.messageId,
        });
      }
      if (sent.state === "unknown") {
        return fail(
          "send_unknown",
          "The message may or may not have arrived; sessions_status shows whether it landed. It will not be resent automatically.",
          { session_id: target, delivery: "unknown", message_id: sent.messageId },
        );
      }
      return json({ session_id: target, delivery: sent.state, message_id: sent.messageId });
    } finally {
      this.sending.delete(target);
    }
  }

  // -------------------------------------------------------------------------
  // sessions_archive
  // -------------------------------------------------------------------------

  async archive(req: ToolCallRequest, scopeWorkspace?: string): Promise<ToolCallResult> {
    const control = this.host.control;
    const archive = control?.archive;
    if (!control || typeof archive !== "function") {
      return fail("unsupported", "This build cannot archive sessions from a tool.");
    }
    if (req.input.archived !== undefined && typeof req.input.archived !== "boolean") {
      return fail("invalid", "archived must be true or false.");
    }
    const archived = req.input.archived !== false;
    const raw = typeof req.input.session_id === "string" ? req.input.session_id.trim() : "";
    if (!raw) return fail("invalid", "session_id is required.");
    const source = req.sessionId;
    const target = this.ctx().resolveSession(raw);
    const notFound = fail("not_found", `No session ${raw} that this session created.`);
    const link = this.links.byTarget(target);
    if (!link || link.source !== source || link.state !== "created" || target === source) return notFound;
    if (scopeWorkspace !== undefined && !sameDirectory(link.workspace, scopeWorkspace)) return notFound;
    const refused = this.callerRefusal(source);
    if (refused) return refused;
    const view = this.viewOf(target, link);
    if (!view) return notFound;
    if (view.deleted) return fail("deleted", `Session ${target} is deleted.`, { session_id: target });
    if (view.archived === archived) return json({ session_id: target, archived, changed: false });
    const owner = control.connectionOf(target);
    if (
      (usable(view.workspace) && !sameDirectory(view.workspace, link.workspace)) ||
      (owner !== undefined && owner !== link.connection_id)
    ) {
      return fail("moved", `Session ${target} is no longer in the workspace or on the connection it was created on.`, {
        session_id: target,
      });
    }
    if (!control.connectionOnline(link.connection_id)) {
      return fail("disconnected", `Session ${target}'s backend is not connected.`, { session_id: target });
    }
    const signal = AbortSignal.any([req.signal, AbortSignal.timeout(OPERATION_TIMEOUT_MS)]);
    try {
      await bounded(archive(target, archived), signal);
    } catch (error) {
      if (signal.aborted) {
        return fail(
          "archive_unknown",
          "The backend did not answer before the call was stopped; the session may or may not be archived. Check sessions_status.",
          { session_id: target },
        );
      }
      return fail("archive_failed", `The backend refused to archive the session: ${messageOf(error)}`, {
        session_id: target,
      });
    }
    this.changed(source, target);
    return json({ session_id: target, archived, changed: true });
  }

  private waitingOn(sessionId: string, view: SessionView): ("permission" | "question" | "tool_approval")[] {
    const out: ("permission" | "question" | "tool_approval")[] = [];
    if (view.pending_permissions.some((p) => p.decision === undefined)) out.push("permission");
    if (view.pending_questions.length > 0) out.push("question");
    if (this.host.pendingToolAsk?.(sessionId, view)) out.push("tool_approval");
    return out;
  }

  private stateOf(view: SessionView): { activity: string } {
    return { activity: activityOf(view) };
  }

  // -------------------------------------------------------------------------
  // sessions_status
  // -------------------------------------------------------------------------

  status(req: ToolCallRequest, workspace: string | undefined): ToolCallResult {
    const ids = Array.isArray(req.input.session_ids)
      ? req.input.session_ids.filter((id): id is string => typeof id === "string" && id.trim().length > 0)
      : [];
    if (ids.length === 0) return fail("invalid", "session_ids needs at least one session id.");
    if (ids.length > MAX_STATUS) return fail("invalid", `session_ids takes at most ${MAX_STATUS} ids.`);
    const control = this.host.control;
    const sessions = ids.map((raw) => {
      const id = this.ctx().resolveSession(raw.trim());
      const link = this.links.byTarget(id);
      const view = this.viewOf(id, link);
      if (!view || (workspace !== undefined && view.workspace !== workspace)) {
        return { session_id: raw, error: "not_found" };
      }
      const mine = link?.source === req.sessionId && link.state === "created";
      const connectionId = control?.connectionOf(id) ?? link?.connection_id;
      const last = mine ? link.deliveries.at(-1) : this.contacts?.latestBetween(req.sessionId, id);
      const lastTurn = last ? this.landedIn(view, last.message_id) : undefined;
      return {
        session_id: id,
        title: view.title ?? null,
        created_by_you: mine,
        connection: !control || !connectionId ? "unknown" : control.connectionOnline(connectionId) ? "connected" : "disconnected",
        activity: activityOf(view),
        ...(view.archived ? { archived: true } : {}),
        ...(view.deleted ? { deleted: true } : {}),
        waiting: this.waitingOn(id, view),
        error: view.session_error?.message ?? (view.status === "error" ? "the session ended with an error" : null),
        ...(last
          ? {
              last_delivery: {
                message_id: last.message_id,
                delivery: publicState(last.state),
                // Older ACP turns had independently generated ids and cannot be matched.
                landed: lastTurn ? true : view.backend === "acp" ? null : false,
                replied: lastTurn ? lastTurn.replied : null,
              },
            }
          : {}),
      };
    });
    return json({
      sessions,
      note: "idle only means nothing is running right now; read the turn with sessions_read to see whether the task is done.",
    });
  }

  private landedIn(view: SessionView, messageId: string): { replied: boolean } | undefined {
    const index = view.turns.findIndex((turn) => turn.turn_id === messageId);
    if (index < 0) return undefined;
    const turn = view.turns[index]!;
    const running = view.busy && index === view.turns.length - 1;
    const answered = turn.assistant.some((entry) => !entry.partial && entry.content.length > 0);
    return { replied: answered && !running };
  }

  // -------------------------------------------------------------------------
  // what the list and the desktop read
  // -------------------------------------------------------------------------

  /** Sessions this one created, newest first. */
  created(source: string): Link[] {
    return this.links
      .bySource(source)
      .filter((link) => link.state === "created" && link.target)
      .sort((a, b) => b.created_at.localeCompare(a.created_at));
  }

  /**
   * The `links` resource: who this session created and who created it.
   *
   * Relations only. Titles and states move on their own, and the desktop
   * already follows them for every session; a resource that repeated them
   * would be stale the moment the target started running.
   */
  resource(sessionId: string): {
    created: { session_id: string; title?: string }[];
    created_by?: { session_id: string };
    contacted?: { session_id: string }[];
    contacted_by?: { session_id: string }[];
  } {
    const parent = this.links.byTarget(sessionId);
    const created = this.created(sessionId).map((link) => ({
      session_id: link.target!,
      ...(link.title ? { title: link.title } : {}),
    }));
    const createdIds = new Set(created.map((item) => item.session_id));
    const parentId = parent?.state === "created" ? parent.source : undefined;
    const peers = this.contacts?.peersOf(sessionId);
    const contacted = (peers?.contacted ?? [])
      .filter((id) => !createdIds.has(id) && id !== parentId)
      .map((session_id) => ({ session_id }));
    const contactedBy = (peers?.contacted_by ?? [])
      .filter((id) => !createdIds.has(id) && id !== parentId)
      .map((session_id) => ({ session_id }));
    return {
      created,
      ...(parentId ? { created_by: { session_id: parentId } } : {}),
      ...(contacted.length > 0 ? { contacted } : {}),
      ...(contactedBy.length > 0 ? { contacted_by: contactedBy } : {}),
    };
  }
}

function activityOf(view: SessionView): "running" | "idle" | "retrying" | "compacting" {
  if (view.compacting) return "compacting";
  if (view.retry) return "retrying";
  if (view.busy) return "running";
  return "idle";
}

/** A send still marked in flight reads as unknown to anyone but the sender. */
function publicState(state: DeliveryState): Exclude<DeliveryState, "sending"> {
  return state === "sending" ? "unknown" : state;
}
