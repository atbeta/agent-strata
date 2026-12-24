import type { SessionRetry } from "./api";
import type { MessageKey } from "./locales/zh";
import type { RunStatusMode } from "./run-status-pref";

/**
 * What the fixed activity bar above the composer says while a session runs.
 *
 * Two invariants keep it from blaming healthy work:
 * - silence never changes a phase's tone to warning or error; a long bash build
 *   stays "Running bash", and a long think stays thinking / working;
 * - only facts the app can prove get an alert tone: the event stream is really
 *   down past its reconnect grace, or the backend reported a retry, or a person
 *   is being waited on for authorization / an answer.
 */

export type RunPhaseKind =
  | "idle"
  | "offline"
  | "needs-input"
  | "retry"
  | "compacting"
  | "tool"
  | "streaming"
  | "thinking"
  | "working"
  | "awaiting";

export type RunTone = "live" | "muted" | "pending" | "danger";

export interface RunPhaseInput {
  busy?: boolean;
  retry?: SessionRetry;
  compacting?: boolean;
  needsInput?: boolean;
  /** True when a permission card is pending; false/omitted when only questions are pending. */
  pendingAuth?: boolean;
  liveText?: boolean;
  liveThinking?: boolean;
  runningTool?: string;
  produced?: boolean;
  queued?: number;
  now: number;
  lastEventAt?: number;
  lastEventType?: string;
  /** Last JSON frame on the wire, including service.heartbeat frames. */
  lastFrameAt?: number;
  streamAlive?: boolean;
  runStartedAt?: number;
}

export interface RunPhase {
  kind: RunPhaseKind;
  label: MessageKey;
  vars?: Record<string, string | number>;
  tone: RunTone;
  /** ms since the last session progress event (or run start); drives the quiet side note. */
  quietMs?: number;
  /** ms since this run was first observed to start; drives the pill's monotonic run timer. */
  runMs?: number;
}

/** Fixed, not user-configurable: quiet longer than this only adds a calm side note, never a colour change. */
export const QUIET_NOTICE_MS = 3 * 60_000;
/** Under this the per-second figure is noise. */
export const QUIET_FIGURE_MS = 1_000;
/** Grace window where an SSE error with a recent frame still reads as a reconnect in flight. */
export const RECONNECT_GRACE_MS = 3_000;

function phase(
  kind: RunPhaseKind,
  label: MessageKey,
  tone: RunTone,
  extra?: { vars?: Record<string, string | number>; quietMs?: number; runMs?: number },
): RunPhase {
  return {
    kind,
    label,
    tone,
    ...(extra?.vars ? { vars: extra.vars } : {}),
    ...(extra?.quietMs !== undefined ? { quietMs: extra.quietMs } : {}),
    ...(extra?.runMs !== undefined ? { runMs: extra.runMs } : {}),
  };
}

function retryIn(retry: SessionRetry | undefined, now: number): number | undefined {
  const next = retry?.next;
  if (typeof next !== "number" || !Number.isFinite(next) || next < 1_000_000_000_000) return undefined;
  return Math.max(0, next - now);
}

export function runPhase(input: RunPhaseInput): RunPhase {
  const now = input.now;
  const lastActivity = Math.max(input.lastEventAt ?? 0, input.runStartedAt ?? 0);
  const quietMs = lastActivity > 0 ? Math.max(0, now - lastActivity) : undefined;
  const runMs = input.runStartedAt !== undefined && input.runStartedAt > 0
    ? Math.max(0, now - input.runStartedAt)
    : undefined;
  const runFigure = runMs !== undefined && runMs >= QUIET_FIGURE_MS ? runMs : undefined;
  const qFigure = quietMs !== undefined && quietMs >= QUIET_FIGURE_MS ? quietMs : undefined;

  if (input.busy !== true) return phase("idle", "run.phase.idle", "muted");

  const frameAgo = input.lastFrameAt !== undefined ? Math.max(0, now - input.lastFrameAt) : undefined;
  if (input.streamAlive === false && (frameAgo === undefined || frameAgo >= RECONNECT_GRACE_MS)) {
    return phase("offline", "run.phase.offline", "danger", { ...(qFigure !== undefined ? { quietMs: qFigure } : {}), ...(runFigure !== undefined ? { runMs: runFigure } : {}) });
  }
  if (input.needsInput === true) {
    return phase("needs-input", input.pendingAuth ? "run.phase.needsAuth" : "run.phase.needsReply", "pending", {
      ...(qFigure !== undefined ? { quietMs: qFigure } : {}),
      ...(runFigure !== undefined ? { runMs: runFigure } : {}),
    });
  }
  if (input.retry) {
    const attempt = input.retry.attempt;
    return phase("retry", attempt >= 1 ? "run.phase.retry" : "run.phase.retrying", "pending", {
      ...(attempt >= 1 ? { vars: { n: attempt } } : {}),
      ...(qFigure !== undefined ? { quietMs: qFigure } : {}),
      ...(runFigure !== undefined ? { runMs: runFigure } : {}),
    });
  }
  if (input.compacting === true) {
    return phase("compacting", "run.phase.compacting", "live", { ...(qFigure !== undefined ? { quietMs: qFigure } : {}), ...(runFigure !== undefined ? { runMs: runFigure } : {}) });
  }
  if (input.runningTool) {
    return phase("tool", "run.phase.tool", "live", {
      vars: { tool: input.runningTool },
      ...(qFigure !== undefined ? { quietMs: qFigure } : {}),
      ...(runFigure !== undefined ? { runMs: runFigure } : {}),
    });
  }
  if (input.liveText === true) {
    return phase("streaming", "run.phase.streaming", "live", { ...(qFigure !== undefined ? { quietMs: qFigure } : {}), ...(runFigure !== undefined ? { runMs: runFigure } : {}) });
  }
  if (input.liveThinking === true) {
    return phase("thinking", "run.phase.thinking", "live", { ...(qFigure !== undefined ? { quietMs: qFigure } : {}), ...(runFigure !== undefined ? { runMs: runFigure } : {}) });
  }
  if (input.produced === true) {
    return phase("working", "run.bar.running", "live", { ...(qFigure !== undefined ? { quietMs: qFigure } : {}), ...(runFigure !== undefined ? { runMs: runFigure } : {}) });
  }
  return phase("awaiting", "run.phase.awaiting", "muted", { ...(qFigure !== undefined ? { quietMs: qFigure } : {}), ...(runFigure !== undefined ? { runMs: runFigure } : {}) });
}

export interface RunFacts {
  lastEventType?: string;
  lastEventAgoMs?: number;
  lastFrameAgoMs?: number;
  streamAlive?: boolean;
  busy: boolean;
  attempt?: number;
  retryInMs?: number;
  retryMessage?: string;
  compacting: boolean;
  needsInput: boolean;
  runningTool?: string;
  queued: number;
  waitedMs?: number;
}

export function runFacts(input: RunPhaseInput): RunFacts {
  const now = input.now;
  const ago = (at: number | undefined): number | undefined =>
    at !== undefined && Number.isFinite(at) ? Math.max(0, now - at) : undefined;
  const retry = input.retry;
  const inMs = retryIn(retry, now);
  return {
    ...(input.lastEventType !== undefined ? { lastEventType: input.lastEventType } : {}),
    ...(ago(input.lastEventAt) !== undefined ? { lastEventAgoMs: ago(input.lastEventAt) } : {}),
    ...(ago(input.lastFrameAt) !== undefined ? { lastFrameAgoMs: ago(input.lastFrameAt) } : {}),
    ...(input.streamAlive !== undefined ? { streamAlive: input.streamAlive } : {}),
    busy: input.busy === true,
    ...(retry && retry.attempt >= 1 ? { attempt: retry.attempt } : {}),
    ...(inMs !== undefined ? { retryInMs: inMs } : {}),
    ...(retry?.message ? { retryMessage: retry.message } : {}),
    compacting: input.compacting === true,
    needsInput: input.needsInput === true,
    ...(input.runningTool !== undefined ? { runningTool: input.runningTool } : {}),
    queued: input.queued ?? 0,
    ...(ago(input.runStartedAt) !== undefined ? { waitedMs: ago(input.runStartedAt) } : {}),
  };
}

export function phaseShows(p: RunPhase, mode: RunStatusMode): boolean {
  if (mode === "off" || p.kind === "idle") return false;
  // "always" stays steady for the whole run so it never flickers on/off between
  // thinking and tool frames. Default "alerts" limits to interruptions the
  // reader needs to act on or know about: alerts, pending input, and silence
  // past QUIET_NOTICE_MS. Absolute placement in zero flex space means appearing
  // never changes transcript height or tail-following.
  if (mode === "always") return true;
  if (p.kind === "offline" || p.kind === "retry" || p.kind === "needs-input") return true;
  return p.quietMs !== undefined && p.quietMs >= QUIET_NOTICE_MS;
}

export interface RunStatus {
  phase: RunPhase;
  facts: () => RunFacts;
}
