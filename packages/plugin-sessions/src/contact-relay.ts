// Peer session contact validation, anti-loop hop/rate guardrails, and delivery.
//
// Tier 1 scope: same workspace + same backend connection + idle root
// non-autonomous sessions. Non-created targets always require fresh user
// approval via `toolApproval`.

import { randomUUID } from "node:crypto";
import { isAbsolute, normalize, parse, sep } from "node:path";
import type { PluginContext, ToolCallRequest, ToolCallResult } from "@agent-strata/plugin-sdk";
import type { SessionView } from "@agent-strata/projector";
import type { ContactDelivery, ContactsFile } from "./contacts";
import type { DeliveryState, Link, LinksFile } from "./links";
import { newMessageId } from "./message-id";
import type { RelayHost, SessionsControl } from "./relay";
import { MAX_TEXT, relayedText } from "./relay";

/** Maximum unbroken relay hops without a fresh human turn in between. */
export const MAX_RELAY_HOPS = 2;
/** Maximum non-failed peer sends allowed between one unordered session pair within `PAIR_WINDOW_MS`. */
export const PAIR_RATE_LIMIT = 6;
/** Sliding window for per-pair peer contact rate limiting (10 minutes). */
export const PAIR_WINDOW_MS = 10 * 60_000;
const OPERATION_TIMEOUT_MS = 30_000;

export type ContactScope = "created" | "workspace";

export type PeerSendPlan =
  | { kind: "owned_link"; link: Link }
  | { kind: "replay"; result: ToolCallResult }
  | { kind: "reject"; result: ToolCallResult }
  | {
      kind: "peer";
      source: string;
      target: string;
      connectionId: string;
      workspace: string;
      message: string;
      hop: number;
      chain: string[];
      targetView: SessionView;
    };

const json = (value: unknown): ToolCallResult => ({ output: JSON.stringify(value, null, 2) });

function fail(error: string, message: string, extra: Record<string, unknown> = {}): ToolCallResult {
  return { output: JSON.stringify({ error, message, ...extra }, null, 2), isError: true };
}

function indeterminate(error: unknown): boolean {
  for (let at: unknown = error, depth = 0; at instanceof Error && depth < 5; at = at.cause, depth++) {
    if (at.name === "TimeoutError" || at.name === "AbortError") return true;
  }
  return false;
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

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

function absoluteDirectory(value: string): string | undefined {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 4096 || !isAbsolute(trimmed)) return undefined;
  const root = parse(trimmed).root;
  let out = normalize(trimmed);
  while (out.length > root.length && out.endsWith(sep)) out = out.slice(0, -1);
  return out;
}

export function sameWorkspaceDir(a: string | undefined, b: string | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  const key = (value: string): string => {
    const normalized = absoluteDirectory(value) ?? value;
    return process.platform === "win32" ? normalized.toLowerCase() : normalized;
  };
  return key(a) === key(b);
}

function publicState(state: DeliveryState): Exclude<DeliveryState, "sending"> {
  return state === "sending" ? "unknown" : state;
}

export interface PeerContactDeps {
  host: RelayHost;
  links: LinksFile;
  contacts: ContactsFile;
  ctx: () => PluginContext;
  sending: Set<string>;
  viewOf: (sessionId: string, link?: Link) => SessionView | undefined;
  waitingOn: (sessionId: string, view: SessionView) => ("permission" | "question" | "tool_approval")[];
  landed: (target: string, messageId: string) => boolean;
  onChanged: (...sessionIds: string[]) => void;
  now?: () => number;
}

export class PeerContactRelay {
  private readonly now: () => number;

  constructor(private readonly deps: PeerContactDeps) {
    this.now = deps.now ?? (() => Date.now());
  }

  /**
   * Compute the relay hop depth and chain for a send originating from `source`.
   *
   * If `source`'s latest turn was itself injected by a relayed message (either
   * from `contacts.json` or `links.json`), inherit that chain and increment
   * `hop`. Otherwise a human wrote the latest turn, resetting the chain to
   * `hop = 1`.
   */
  private relayLineage(source: string, sourceView: SessionView | undefined): { hop: number; chain: string[] } {
    const latestTurnId = sourceView?.turns.at(-1)?.turn_id;
    if (!latestTurnId) return { hop: 1, chain: [source] };

    const contactHit = this.deps.contacts.byTargetMessage(source, latestTurnId);
    if (contactHit) {
      return { hop: contactHit.hop + 1, chain: [...contactHit.chain, source] };
    }
    const createdLink = this.deps.links.byTarget(source);
    if (createdLink?.state === "created") {
      const linkHit = createdLink.deliveries.find((d) => d.message_id === latestTurnId);
      if (linkHit) {
        return { hop: 2, chain: [createdLink.source, source] };
      }
    }
    return { hop: 1, chain: [source] };
  }

  /**
   * Validate a `sessions_send` request without mutating state.
   *
   * Shared by both `toolApproval` (to avoid popping an approval card for calls
   * that are doomed to fail) and `send` (re-checked right before dispatch to
   * close TOCTOU windows while waiting for user approval).
   */
  evaluate(
    req: { sessionId: string; input: Record<string, unknown>; callId?: string },
    contactScope: ContactScope,
  ): PeerSendPlan {
    const control = this.deps.host.control;
    if (!control) {
      return { kind: "reject", result: fail("unsupported", "This build cannot send to sessions from a tool.") };
    }
    const source = req.sessionId;
    const raw = typeof req.input.session_id === "string" ? req.input.session_id.trim() : "";
    if (!raw) return { kind: "reject", result: fail("invalid", "session_id is required.") };
    const message = textInput(req.input.message);
    if (message === undefined) return { kind: "reject", result: fail("invalid", "message is required.") };
    if (message.length > MAX_TEXT) {
      return {
        kind: "reject",
        result: fail("too_long", `message is ${message.length} characters; the limit is ${MAX_TEXT}.`),
      };
    }
    const target = this.deps.ctx().resolveSession(raw);

    if (req.callId) {
      const priorLink = this.deps.links.byCall(source, req.callId);
      if (priorLink?.delivery?.tool === "send" && priorLink.link.target) {
        return {
          kind: "replay",
          result: json({
            session_id: priorLink.link.target,
            delivery: publicState(priorLink.delivery.state),
            message_id: priorLink.delivery.message_id,
            repeated: true,
          }),
        };
      }
      const priorContact = this.deps.contacts.byCall(source, req.callId);
      if (priorContact) {
        return {
          kind: "replay",
          result: json({
            session_id: priorContact.target,
            delivery: publicState(priorContact.state),
            message_id: priorContact.message_id,
            repeated: true,
          }),
        };
      }
    }

    const link = this.deps.links.byTarget(target);
    if (link && link.source === source && link.state === "created" && target !== source) {
      return { kind: "owned_link", link };
    }

    if (contactScope !== "workspace") {
      return { kind: "reject", result: fail("not_found", `No session ${raw} that this session created.`) };
    }

    if (target === source) {
      return { kind: "reject", result: fail("invalid", "A session cannot send a message to itself.") };
    }

    // Caller guards: root, non-autonomous, valid workspace and online connection.
    const sourceView = this.deps.viewOf(source, this.deps.links.byTarget(source));
    if (sourceView?.parent_session_id) {
      return {
        kind: "reject",
        result: fail("not_root", "Only a top-level session can do this; a subagent session cannot."),
      };
    }
    if (this.deps.host.isAutonomousSession?.(source)) {
      return {
        kind: "reject",
        result: fail(
          "autonomous",
          "This session is running unattended (a goal or a schedule); only a session the reader is using can do this.",
        ),
      };
    }

    const callerWorkspace = this.deps.host.workspaceOf(source);
    if (!usable(callerWorkspace)) {
      return { kind: "reject", result: fail("no_workspace", "This session has no workspace; peer contact requires a workspace.") };
    }
    const callerConn = control.connectionOf(source);
    if (!callerConn || !control.connectionOnline(callerConn)) {
      return { kind: "reject", result: fail("no_connection", "This session's backend is not connected.") };
    }
    if (!control.canPrompt(callerConn)) {
      return { kind: "reject", result: fail("cannot_prompt", "This session's backend cannot send prompts.") };
    }

    // Target guards: must exist, same workspace (invisible outside!), same connection, root, active, idle, non-autonomous.
    const notFound = fail("not_found", `No reachable session ${raw} in this workspace.`);
    const targetView = this.deps.viewOf(target, link);
    if (!targetView || !usable(targetView.workspace) || !sameWorkspaceDir(targetView.workspace, callerWorkspace)) {
      return { kind: "reject", result: notFound };
    }
    if (targetView.parent_session_id) {
      return {
        kind: "reject",
        result: fail("not_root", `Session ${target} is a subagent session and cannot be messaged directly.`, {
          session_id: target,
        }),
      };
    }
    if (targetView.archived || targetView.deleted) {
      return {
        kind: "reject",
        result: fail("archived", `Session ${target} is archived or deleted; nothing was sent.`, { session_id: target }),
      };
    }
    if (this.deps.host.isAutonomousSession?.(target)) {
      return {
        kind: "reject",
        result: fail(
          "autonomous_target",
          `Session ${target} is running unattended (a goal or a schedule) and cannot receive peer messages.`,
          { session_id: target },
        ),
      };
    }

    const targetConn = control.connectionOf(target);
    if (!targetConn) {
      return {
        kind: "reject",
        result: fail("disconnected", `Session ${target}'s backend is not connected.`, { session_id: target }),
      };
    }
    if (targetConn !== callerConn) {
      return {
        kind: "reject",
        result: fail(
          "different_connection",
          `Session ${target} belongs to another backend connection; peer contact is limited to the same connection.`,
          { session_id: target },
        ),
      };
    }
    if (!control.connectionOnline(targetConn)) {
      return {
        kind: "reject",
        result: fail("disconnected", `Session ${target}'s backend is not connected.`, { session_id: target }),
      };
    }

    const waiting = this.deps.waitingOn(target, targetView);
    if (targetView.busy || this.deps.sending.has(target)) {
      return {
        kind: "reject",
        result: fail("busy", `Session ${target} is running a turn; send again once it is idle.`, {
          session_id: target,
          state: { activity: targetView.compacting ? "compacting" : targetView.retry ? "retrying" : "running" },
        }),
      };
    }
    if (waiting.includes("permission") || waiting.includes("tool_approval")) {
      return {
        kind: "reject",
        result: fail("awaiting_permission", `Session ${target} is waiting for the reader to approve something.`, {
          session_id: target,
          state: { waiting },
        }),
      };
    }
    if (waiting.includes("question")) {
      return {
        kind: "reject",
        result: fail("awaiting_answer", `Session ${target} is waiting for the reader to answer a question.`, {
          session_id: target,
          state: { waiting },
        }),
      };
    }

    // Anti-loop & per-pair rate-limit guardrails.
    const { hop, chain } = this.relayLineage(source, sourceView);
    if (hop > MAX_RELAY_HOPS) {
      return {
        kind: "reject",
        result: fail(
          "hop_limit",
          `This relay chain has reached the maximum depth (${MAX_RELAY_HOPS} hops) without a new user message; stop relaying and report to the reader.`,
          { session_id: target, hop, max_hops: MAX_RELAY_HOPS },
        ),
      };
    }
    const recent = this.deps.contacts.recentPairCount(source, target, PAIR_WINDOW_MS, this.now());
    if (recent >= PAIR_RATE_LIMIT) {
      return {
        kind: "reject",
        result: fail(
          "rate_limited",
          `Too many peer messages between these two sessions (${recent} in the last 10 minutes; limit is ${PAIR_RATE_LIMIT}). Wait or ask the reader.`,
          { session_id: target, limit: PAIR_RATE_LIMIT },
        ),
      };
    }

    return {
      kind: "peer",
      source,
      target,
      connectionId: targetConn,
      workspace: targetView.workspace,
      message,
      hop,
      chain,
      targetView,
    };
  }

  /**
   * Decide whether `sessions_send` needs forced fresh approval.
   * Fail-closed: unexpected errors return `"ask"` rather than throwing 500.
   */
  approvalFor(
    req: { sessionId: string; input: Record<string, unknown>; callId?: string },
    contactScope: ContactScope,
  ): "ask" | undefined {
    try {
      const plan = this.evaluate(req, contactScope);
      return plan.kind === "peer" ? "ask" : undefined;
    } catch {
      return "ask";
    }
  }

  /** Execute a validated peer send, recording the durable entry before dispatch. */
  async executePeerSend(
    req: ToolCallRequest,
    plan: Extract<PeerSendPlan, { kind: "peer" }>,
    control: SessionsControl,
  ): Promise<ToolCallResult> {
    const { source, target, connectionId, workspace, message, hop, chain } = plan;
    this.deps.sending.add(target);
    try {
      const recordId = randomUUID();
      const messageId = newMessageId();
      const record: ContactDelivery = {
        id: recordId,
        source,
        target,
        connection_id: connectionId,
        workspace,
        message_id: messageId,
        ...(req.callId ? { call_id: req.callId } : {}),
        hop,
        chain,
        state: "sending",
        at: new Date(this.now()).toISOString(),
      };
      try {
        this.deps.contacts.mutate((deliveries) => {
          deliveries.push(record);
        });
      } catch (error) {
        return fail("send_failed", `Could not record the send, so it was not sent: ${messageOf(error)}`, {
          session_id: target,
          delivery: "failed",
        });
      }

      const signal = AbortSignal.any([req.signal, AbortSignal.timeout(OPERATION_TIMEOUT_MS)]);
      let state: "submitted" | "failed" | "unknown" = "submitted";
      let error: string | undefined;
      try {
        await bounded(
          control.prompt(target, relayedText(source, message), {
            signal,
            messageId,
            connectionId,
            directory: workspace,
          }),
          signal,
        );
      } catch (e) {
        error = messageOf(e);
        if (this.deps.landed(target, messageId)) state = "submitted";
        else state = signal.aborted || indeterminate(e) ? "unknown" : "failed";
      }

      try {
        this.deps.contacts.mutate((deliveries) => {
          const entry = deliveries.find((row) => row.id === recordId);
          if (!entry) return;
          entry.state = state;
          if (error) entry.error = error;
        });
      } catch (e) {
        this.deps.ctx().logger.error(`could not record peer delivery ${messageId} as ${state}`, messageOf(e));
      }

      if (state === "submitted" || state === "unknown") {
        this.deps.onChanged(source, target);
      }

      if (state === "failed") {
        return fail("send_failed", `The message was not accepted: ${error ?? "unknown error"}`, {
          session_id: target,
          delivery: "failed",
          message_id: messageId,
        });
      }
      if (state === "unknown") {
        return fail(
          "send_unknown",
          "The message may or may not have arrived; sessions_status shows whether it landed. It will not be resent automatically.",
          { session_id: target, delivery: "unknown", message_id: messageId },
        );
      }
      return json({ session_id: target, delivery: state, message_id: messageId, hop });
    } finally {
      this.deps.sending.delete(target);
    }
  }
}
