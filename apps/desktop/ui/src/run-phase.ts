import type { SessionRetry } from "./api";
import type { MessageKey } from "./locales/zh";

/**
 * What the agent is doing while nothing on screen moves.
 *
 * A session that has stopped writing is the one thing this app cannot draw
 * from its own transcript: the rows are all settled, the composer offers Stop,
 * and the only mark on screen says 「思考中」 — a word that is a guess. Half
 * the time the model has not started thinking at all: the prompt is still on
 * its way, the provider is queueing, the backend is retrying, or the stream
 * this window reads from is down. Those are different waits with different
 * remedies, and the app already holds the facts for every one of them.
 *
 * So this module names the wait. It is a pure function of what the view and
 * the event stream already say, which is what keeps it honest: nothing here
 * infers, summarises or predicts. Every phase is a fact someone else reported,
 * and the one phase that exists because we know nothing — `stalled` — says
 * exactly that, in the only unit that is true of it: how long it has been.
 *
 * The rule the whole file is built around: **a clock may only count what the
 * app can prove.** `quietMs` is measured from the last thing that actually
 * happened (a backend event for this session, or the moment this run was
 * observed to start), never from a guess about what the model is doing inside
 * its own head. A live thought still shows no duration for the same reason —
 * see `transcript.tsx`.
 */

/** The waits this app can tell apart. */
export type RunPhaseKind =
  | "idle"
  | "offline"
  | "needs-input"
  | "retry"
  | "compacting"
  | "stalled"
  | "no-response"
  | "tool"
  | "streaming"
  | "thinking"
  | "awaiting";

/** The palette a phase draws with — the four the rest of the app already uses. */
export type RunTone = "live" | "muted" | "pending" | "danger";

export interface RunPhaseInput {
  /** the projection's own word, or the composer's handover while it catches up */
  busy?: boolean;
  retry?: SessionRetry;
  compacting?: boolean;
  /** a permission or a question is waiting on the reader */
  needsInput?: boolean;
  /** a partial message carries prose */
  liveText?: boolean;
  /** a partial message carries a thought and no prose yet */
  liveThinking?: boolean;
  /** the tool whose call is running right now, when one is */
  runningTool?: string;
  /**
   * This run has already put something on screen: prose, a thought or a tool
   * call in the turn it is working on.
   *
   * It only chooses between two sentences the app can stand behind. A run that
   * has produced nothing keeps saying it is waiting for a response. A run that
   * produced something and then went quiet says it is still waiting: the same
   * fact, marked as a continuation. Neither sentence says what the model is
   * doing inside the silence — the app cannot see that, and a status line that
   * guesses it is worse than one that stays vague.
   */
  produced?: boolean;
  /** messages the agent has been told about and has not reached */
  queued?: number;
  now: number;
  /** the last backend event for this session, and what it was */
  lastEventAt?: number;
  lastEventType?: string;
  /** the last frame of any kind on the stream — a heartbeat proves the wire */
  lastFrameAt?: number;
  /** false once the stream has reported an error; undefined while unknown */
  streamAlive?: boolean;
  /** when this run was first observed to be a run */
  runStartedAt?: number;
  /** how long silence has to be before it is named; see `STALL_AFTER_MS` */
  stallAfterMs?: number;
}

export interface RunPhase {
  kind: RunPhaseKind;
  label: MessageKey;
  /** filled into the label's `{n}` / `{tool}` slots */
  vars?: Record<string, string | number>;
  tone: RunTone;
  /** worth a line in 「仅静默时」: something is waiting and nothing shows it */
  quiet: boolean;
  /** worth a line in 「总是」 */
  loud: boolean;
  /** ms since anything last happened; undefined when nothing can prove it */
  quietMs?: number;
}

/** Silence long enough to be worth naming. */
export const STALL_AFTER_MS = 20_000;
/** Silence long enough to be worth a colour the reader has to look at. */
export const STALL_DANGER_MS = 90_000;
/**
 * How long after the stream's last frame an error still reads as a reconnect.
 *
 * `onerror` is the only proof this window gets that the wire is down, and the
 * browser fires it for every blip it is about to repair by itself: a laptop
 * waking, a service restarting, a socket dropped and reopened. The gap between
 * the two is a second or two, and a red line naming a broken connection inside
 * it is wrong — the transcript is still there and the backend is still
 * running. A frame this recently means the wire was delivering moments ago, so
 * the error is being repaired; an error with nothing since is a connection
 * that has really been down for that long, and saying so is the whole point of
 * the phase.
 */
export const RECONNECT_GRACE_MS = 3_000;
/**
 * Under this the figure is noise: it changes every second and says nothing a
 * glance would not. A stall is always past it — the threshold is never lower.
 */
export const QUIET_FIGURE_MS = 5_000;

/** A backend clock small enough to be a fixture, not an instant. */
const REAL_INSTANT_MS = 1_000_000_000_000;

function phase(
  kind: RunPhaseKind,
  label: MessageKey,
  tone: RunTone,
  quiet: boolean,
  loud: boolean,
  extra?: { vars?: Record<string, string | number>; quietMs?: number },
): RunPhase {
  return {
    kind,
    label,
    tone,
    quiet,
    loud,
    ...(extra?.vars ? { vars: extra.vars } : {}),
    ...(extra?.quietMs !== undefined ? { quietMs: extra.quietMs } : {}),
  };
}

/**
 * How long the retry's next attempt is away, when the backend said when.
 *
 * `next` is a backend clock, and a backend clock can be anything: a fixture's
 * seconds, a server that disagrees about the epoch. Only a real instant earns
 * a countdown — the same cut `transcript-format.ts` makes before it reports a
 * thought's duration.
 */
function retryIn(retry: SessionRetry | undefined, now: number): number | undefined {
  const next = retry?.next;
  if (typeof next !== "number" || !Number.isFinite(next) || next < REAL_INSTANT_MS) return undefined;
  return Math.max(0, next - now);
}

/**
 * The one line, from the facts the view and the stream already hold.
 *
 * The order is the whole design. Each step answers a question the one before
 * it cannot:
 *
 *   - not busy: nothing is waiting, so there is nothing to say;
 *   - the stream is down: whatever the backend is doing, this window is not
 *     being told, and every other answer would be a guess drawn from a frozen
 *     view. An error the browser is still repairing is not that — see
 *     `RECONNECT_GRACE_MS`;
 *   - waiting on a person: a permission that has sat for two minutes is not a
 *     stall, and calling it one blames the backend for the reader's pause;
 *   - retrying / compacting: the backend named what it is doing, and it outranks
 *     the silence that follows from it;
 *   - stalled / no response: nothing at all has arrived for longer than the
 *     threshold — the honest answer when the app knows nothing else. Which of
 *     the two depends on whether this run has put anything on screen yet: a
 *     run that never produced a word keeps saying it is waiting for a response.
 *     One that already did says it is still waiting. The kind, not the label,
 *     is what stops it pulsing and starts the colour;
 *   - a tool, prose or a thought in flight: work that is visibly happening,
 *     which the transcript already draws and only 「总是」 repeats;
 *   - awaiting: busy, and nothing has started yet.
 */
export function runPhase(input: RunPhaseInput): RunPhase {
  const now = input.now;
  const stallAfter = input.stallAfterMs ?? STALL_AFTER_MS;
  const lastActivity = Math.max(input.lastEventAt ?? 0, input.runStartedAt ?? 0);
  const quietMs = lastActivity > 0 ? Math.max(0, now - lastActivity) : undefined;
  const figure = quietMs !== undefined && quietMs >= QUIET_FIGURE_MS ? quietMs : undefined;

  if (input.busy !== true) return phase("idle", "run.phase.idle", "muted", false, false);

  // An error with a frame behind it is a reconnect: the wire was delivering a
  // moment ago, and the browser is already trying again. Only an error with
  // nothing since — or with no frame at all, which is a stream that never
  // delivered — is a connection this window can call broken.
  const frameAgo = input.lastFrameAt !== undefined ? Math.max(0, now - input.lastFrameAt) : undefined;
  if (input.streamAlive === false && (frameAgo === undefined || frameAgo >= RECONNECT_GRACE_MS)) {
    return phase("offline", "run.phase.offline", "danger", true, true, { quietMs: figure });
  }

  if (input.needsInput === true) {
    return phase("needs-input", "run.phase.needsInput", "pending", false, true, { quietMs: figure });
  }

  if (input.retry) {
    const attempt = input.retry.attempt;
    return phase("retry", attempt >= 1 ? "run.phase.retry" : "run.phase.retrying", "pending", true, true, {
      vars: attempt >= 1 ? { n: attempt } : undefined,
      quietMs: figure,
    });
  }

  if (input.compacting === true) {
    return phase("compacting", "run.phase.compacting", "live", true, true, { quietMs: figure });
  }

  // The phases that exist because the app knows nothing. They need a clock it
  // can stand behind: a cold open of a running session has neither an event nor
  // a run start, and claiming a stall there would be inventing one.
  if (quietMs !== undefined && quietMs >= stallAfter) {
    const tone = quietMs >= STALL_DANGER_MS ? "danger" : "pending";
    // Nothing has been put on screen in this run, so it keeps the words it
    // already had. The app can prove that it is waiting, and for how long, and
    // nothing at all about what the model is doing inside that wait, and says
    // the rest with the clock, the icon and the colour. A run that already
    // produced something says it is still waiting — the same fact, as a
    // continuation. A sentence about the model's own state would be a guess:
    // the view can lag, a queued message can be the one unanswered, and the
    // wait may be the backend's rather than the model's. Vague and true beats
    // specific and wrong.
    if (input.produced !== true) {
      return phase("no-response", "run.phase.awaiting", tone, true, true, { quietMs });
    }
    return phase("stalled", "run.phase.stalled", tone, true, true, { quietMs });
  }

  if (input.runningTool) {
    return phase("tool", "run.phase.tool", "live", false, true, {
      vars: { tool: input.runningTool },
      quietMs: figure,
    });
  }
  if (input.liveText === true) return phase("streaming", "run.phase.streaming", "live", false, true, { quietMs: figure });
  if (input.liveThinking === true) return phase("thinking", "run.phase.thinking", "live", false, true, { quietMs: figure });

  return phase("awaiting", "run.phase.awaiting", "muted", true, true, { quietMs: figure });
}

/**
 * The same facts, laid out for someone debugging.
 *
 * The line says the phase; this says the evidence behind it, so a reader who
 * wants to know *why* the app believes what it believes can read the raw
 * numbers instead of trusting the word. Nothing here is a conclusion — every
 * field is a value the app received, including the ones that are missing.
 */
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
  stallAfterMs: number;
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
    stallAfterMs: input.stallAfterMs ?? STALL_AFTER_MS,
  };
}

/**
 * Whether a phase earns a line in the mode the reader chose.
 *
 * 「仅静默时」 is the default because a mark on every phase reads as noise: a
 * transcript that says 「正在输出」 beside the prose it is already writing has
 * said nothing. The silence is what needs naming, so silence is what the
 * default names.
 */
export function phaseShows(p: RunPhase, mode: "off" | "silent" | "always"): boolean {
  if (mode === "off") return false;
  if (p.kind === "idle") return false;
  return mode === "always" ? p.loud : p.quiet;
}

/**
 * What the line draws: the word, and the evidence behind it.
 *
 * `facts` is read only by the popover, so the numbers behind a line nobody has
 * opened are never computed — and because the line itself can stay the same
 * object from one frame to the next, a pane watching a streaming reply redraws
 * nothing while the text it would draw is unchanged.
 */
export interface RunStatus {
  phase: RunPhase;
  /** the evidence, computed when it is asked for */
  facts: () => RunFacts;
}
