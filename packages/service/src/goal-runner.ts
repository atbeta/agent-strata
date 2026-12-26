import type { SessionView } from "@agent-strata/projector";
import type { EventInput } from "@agent-strata/schema";
import type { Store } from "@agent-strata/store";
import type { BackendDriver } from "./driver";
import {
  abortFailure,
  goalBlockedByReply,
  goalContinuation,
  goalEvent,
  goalFailureFatal,
  goalFailureReason,
  goalMetByReply,
  hasUnansweredMessage,
  lastAssistantReply,
  nextPlanStep,
  runFailure,
  sessionAwaiting,
  shouldContinueGoal,
} from "./goal";

/** Waits before each retry of a transient goal failure. */
const GOAL_RETRY_DELAYS_MS = [5_000, 15_000, 30_000];

interface GoalRetry {
  failures: number;
  reason: string;
  /** The last failure is already counted; ignore duplicate idles until a new run starts. */
  awaitingNewRun: boolean;
  timer?: ReturnType<typeof setTimeout>;
}

interface InFlightHold {
  count: number;
  /** This hold stopped a waiting retry timer that should be restored if it fails. */
  heldTimer: boolean;
  /** An idle (or rejected kick) arrived while this hold suppressed continuation. */
  missedIdle: boolean;
}

export class GoalRunner {
  private readonly goalKicked = new Set<string>();
  private readonly retries = new Map<string, GoalRetry>();
  /** In-flight reader sends (prompt, command, shell) holding retries and continuations. */
  private readonly sends = new Map<string, InFlightHold>();
  /** In-flight aborts holding retries and continuations until the backend answers. */
  private readonly aborts = new Map<string, InFlightHold>();
  /** Structured fields from the latest session.error before a turn.assistant replaces it. */
  private readonly lastError = new Map<string, { statusCode?: number; name?: string }>();
  private readonly retryDelaysMs: readonly number[];
  private stopped = false;

  constructor(
    private readonly deps: {
      store: Store;
      sessionView(sessionId: string): SessionView;
      driverFor(sessionId: string): BackendDriver | undefined;
      directoryOf(sessionId: string): string | undefined;
      hasPending(sessionId: string): boolean;
      retryDelaysMs?: readonly number[];
    },
  ) {
    this.retryDelaysMs = deps.retryDelaysMs ?? GOAL_RETRY_DELAYS_MS;
  }

  handleEvent(event: EventInput): void {
    if (event.type === "session.status" && event.data.state !== "idle") {
      // The projector drops session_error for any active work, and the
      // structured fields kept for the next failure have to go with it: a
      // stale 401 must never make a later transient failure look fatal. The
      // counted failure is superseded the same way, so a later idle may count
      // a new one instead of parking on the old.
      this.lastError.delete(event.session_id);
      const retry = this.retries.get(event.session_id);
      if (retry) retry.awaitingNewRun = false;
    }
    // Only a run that actually started proves a kicked continuation landed and
    // supersedes what an in-flight hold suppressed. `retry` and `compacting`
    // can arrive between a kick and the busy it waits for: clearing there
    // would send a second continuation, and would drop the idle a refused
    // abort or send still has to replay.
    if (event.type === "session.status" && event.data.state === "busy") {
      this.goalKicked.delete(event.session_id);
      const send = this.sends.get(event.session_id);
      if (send) {
        send.heldTimer = false;
        send.missedIdle = false;
      }
      const abort = this.aborts.get(event.session_id);
      if (abort) abort.missedIdle = false;
    }
    // A session error proves the kicked run reached the backend; without this
    // a second idle would still be suppressed by the first continuation.
    if (event.type === "session.error") {
      this.goalKicked.delete(event.session_id);
      const err = event.data.error;
      if (err && (err.statusCode !== undefined || err.name)) {
        this.lastError.set(event.session_id, {
          ...(err.statusCode !== undefined ? { statusCode: err.statusCode } : {}),
          ...(err.name ? { name: err.name } : {}),
        });
      } else {
        this.lastError.delete(event.session_id);
      }
    }
    if (event.type === "turn.user") {
      this.lastError.delete(event.session_id);
    }
    if (event.type === "turn.assistant" && !event.data.error) {
      this.lastError.delete(event.session_id);
    }
    if (event.type === "session.status" && event.data.state === "idle") {
      this.consider(event.session_id, true);
    }
    if (event.type === "permission.resolved" || event.type === "question.resolved") {
      this.consider(event.session_id);
    }
  }

  private isAborting(sessionId: string): boolean {
    return (this.aborts.get(sessionId)?.count ?? 0) > 0;
  }

  private isSending(sessionId: string): boolean {
    return (this.sends.get(sessionId)?.count ?? 0) > 0;
  }

  pause(sessionId: string): void {
    const stoppedTimer = this.stopRetryTimer(sessionId);
    const existing = this.aborts.get(sessionId);
    this.aborts.set(sessionId, {
      count: (existing?.count ?? 0) + 1,
      heldTimer: (existing?.heldTimer ?? false) || stoppedTimer,
      missedIdle: existing?.missedIdle ?? false,
    });
  }

  unpause(sessionId: string): void {
    const state = this.aborts.get(sessionId);
    if (!state) return;
    state.count -= 1;
    if (state.count > 0) return;
    this.aborts.delete(sessionId);
    // A reader send still in flight owns the next step; hand over any held retry.
    const send = this.sends.get(sessionId);
    if (send && send.count > 0) {
      if (state.heldTimer) send.heldTimer = true;
      if (state.missedIdle) send.missedIdle = true;
      return;
    }
    this.releaseHold(sessionId, state);
  }

  /** Make an abort visible without making it an explicit pause. */
  interrupt(sessionId: string): void {
    const state = this.aborts.get(sessionId);
    if (!state || state.count <= 0) return;
    state.count -= 1;
    if (state.count <= 0) this.aborts.delete(sessionId);
    let view: SessionView;
    try {
      view = this.deps.sessionView(sessionId);
    } catch {
      return;
    }
    if (!view.goal || view.goal_met || view.goal_paused || view.goal_blocked) return;
    this.deps.store.append([
      goalEvent(sessionId, { text: view.goal, paused: true, interrupted: true }, view),
    ]);
  }

  /**
   * Let the reader's own message through. The answer is whether a persistent
   * interrupted hold was lifted, so a refused send can put exactly that back.
   */
  allow(sessionId: string): boolean {
    const abort = this.aborts.get(sessionId);
    const heldFromAbort = abort?.heldTimer === true;
    const missedFromAbort = abort?.missedIdle === true;
    this.aborts.delete(sessionId);
    // The reader's message is the next turn. A waiting retry must not land
    // beside it and become the last thing the agent answers.
    const stoppedTimer = this.stopRetryTimer(sessionId);
    const existing = this.sends.get(sessionId);
    this.sends.set(sessionId, {
      count: (existing?.count ?? 0) + 1,
      heldTimer: (existing?.heldTimer ?? false) || stoppedTimer || heldFromAbort,
      missedIdle: (existing?.missedIdle ?? false) || missedFromAbort,
    });
    let view: SessionView;
    try {
      view = this.deps.sessionView(sessionId);
    } catch {
      return false;
    }
    if (!view.goal || !view.goal_paused || !view.goal_interrupted) return false;
    this.deps.store.append([goalEvent(sessionId, { text: view.goal }, view)]);
    return true;
  }

  reset(sessionId: string): void {
    this.goalKicked.delete(sessionId);
    this.aborts.delete(sessionId);
    this.sends.delete(sessionId);
    this.clearRetry(sessionId);
  }

  stop(): void {
    this.stopped = true;
    for (const sessionId of [...this.retries.keys()]) this.clearRetry(sessionId);
    this.aborts.clear();
    this.sends.clear();
    this.goalKicked.clear();
    this.lastError.clear();
  }

  restart(sessionId: string): void {
    this.reset(sessionId);
    this.consider(sessionId);
  }

  private block(sessionId: string, goal: string, failure: string, view: SessionView): void {
    this.clearRetry(sessionId);
    this.deps.store.append([
      goalEvent(sessionId, { text: goal, blocked: true, reason: goalFailureReason(failure) }, view),
    ]);
  }

  private clearRetry(sessionId: string): void {
    const retry = this.retries.get(sessionId);
    if (retry?.timer) clearTimeout(retry.timer);
    this.retries.delete(sessionId);
    this.lastError.delete(sessionId);
  }

  /** Stop a waiting retry timer without forgetting how many failures it already counted. */
  private stopRetryTimer(sessionId: string): boolean {
    const retry = this.retries.get(sessionId);
    if (!retry?.timer) return false;
    clearTimeout(retry.timer);
    retry.timer = undefined;
    return true;
  }

  /** The reader send that held the retry was accepted, so a later failure must not restart it. */
  noteSendAccepted(sessionId: string): void {
    const state = this.sends.get(sessionId);
    if (!state) return;
    state.count -= 1;
    // The flags belong to the hold, not to one send. A send still in flight can
    // be refused, and that refusal has to replay what this acceptance would
    // otherwise erase; the last send out is the one that decides.
    if (state.count <= 0) this.sends.delete(sessionId);
  }

  /** Release a failed reader send and restore any retry or idle it held. */
  resumeRetry(sessionId: string): void {
    const state = this.sends.get(sessionId);
    if (!state) return;
    state.count -= 1;
    if (state.count > 0) return;
    this.sends.delete(sessionId);
    const abort = this.aborts.get(sessionId);
    if (abort && abort.count > 0) {
      if (state.heldTimer) abort.heldTimer = true;
      if (state.missedIdle) abort.missedIdle = true;
      return;
    }
    this.releaseHold(sessionId, state);
  }

  /** Recover a held retry or an idle suppressed by an abort/send that was refused. */
  private releaseHold(sessionId: string, hold: InFlightHold): void {
    if (this.stopped) return;
    const retry = this.retries.get(sessionId);
    if (hold.missedIdle && !(hold.heldTimer && retry?.awaitingNewRun)) {
      this.consider(sessionId, true);
      this.settleRetry(sessionId);
      return;
    }
    if (!retry || retry.timer) return;
    this.settleRetry(sessionId);
  }

  /**
   * A released hold is the last thing that will look at this session, so a
   * retry left parked here stops the goal for good. Arm it again while the
   * goal still wants one; a goal that stopped keeps the old count and waits
   * for its own next step.
   */
  private settleRetry(sessionId: string): void {
    const retry = this.retries.get(sessionId);
    if (!retry || retry.timer) return;
    if (this.retryStillWanted(sessionId)) this.armRetry(sessionId, retry);
    else this.dropRetryIfStopped(sessionId);
  }

  private goalStopped(view: SessionView | undefined): boolean {
    return (
      !view?.goal ||
      view.goal_met === true ||
      view.goal_paused === true ||
      view.goal_blocked === true ||
      view.deleted === true ||
      view.archived === true ||
      view.status !== "active"
    );
  }

  /** Forget the count only when the goal itself can no longer continue. */
  private dropRetryIfStopped(sessionId: string): void {
    let view: SessionView;
    try {
      view = this.deps.sessionView(sessionId);
    } catch {
      return;
    }
    if (this.goalStopped(view)) this.clearRetry(sessionId);
  }

  /** A retry should wake again only while the goal is still allowed to continue. */
  private retryStillWanted(sessionId: string): boolean {
    if (
      this.stopped ||
      this.isAborting(sessionId) ||
      this.isSending(sessionId) ||
      this.goalKicked.has(sessionId)
    ) {
      return false;
    }
    let view: SessionView;
    try {
      view = this.deps.sessionView(sessionId);
    } catch {
      return true;
    }
    if (this.goalStopped(view)) return false;
    if (view.busy || hasUnansweredMessage(view) || sessionAwaiting(view) || this.deps.hasPending(sessionId)) return false;
    return true;
  }

  private armRetry(sessionId: string, retry: GoalRetry): void {
    if (this.stopped) return;
    const delay = this.retryDelaysMs[Math.max(0, retry.failures - 1)] ?? 0;
    const timer = setTimeout(() => {
      if (this.stopped) return;
      const current = this.retries.get(sessionId);
      if (!current) return;
      current.timer = undefined;
      this.consider(sessionId, false, current.reason);
      const again = this.retries.get(sessionId);
      if (again && !again.timer && this.retryStillWanted(sessionId)) {
        this.armRetry(sessionId, again);
      } else if (again && !again.timer) {
        // A pause, a finished goal, or the reader's own turn owns the next step.
        // Busy and an unanswered message are left held: their idle decides.
        this.dropRetryIfStopped(sessionId);
      }
    }, delay);
    timer.unref?.();
    retry.timer = timer;
    this.retries.set(sessionId, retry);
  }

  /**
   * A transient failure waits and tries the goal again. The count survives
   * until a run finishes without failing, so one bad minute does not stop
   * an unattended goal, and a failure that keeps coming back still does.
   */
  private retryLater(
    sessionId: string,
    goal: string,
    reason: string,
    view: SessionView,
    fromKick = false,
  ): void {
    const current = this.retries.get(sessionId);
    // The same stalled run can be reported again with a different message or
    // after a hold cleared its timer. Count it once until a new run starts.
    if (!fromKick && current?.awaitingNewRun) return;
    if (current?.timer) {
      clearTimeout(current.timer);
      current.timer = undefined;
    }
    const failures = (current?.failures ?? 0) + 1;
    if (failures > this.retryDelaysMs.length) {
      this.block(sessionId, goal, reason, view);
      return;
    }
    this.armRetry(sessionId, { failures, reason, awaitingNewRun: true });
  }

  consider(sessionId: string, atIdle = false, retryReason?: string): void {
    if (this.stopped) return;
    let view: SessionView;
    try {
      view = this.deps.sessionView(sessionId);
    } catch {
      return;
    }
    const pending = sessionAwaiting(view) || this.deps.hasPending(sessionId);
    const goal = view.goal;
    const reply = lastAssistantReply(view.turns);
    if (
      goal &&
      goalMetByReply({
        goal,
        met: view.goal_met,
        goalSeq: view.goal_seq,
        goalAfterMsg: view.goal_after_msg,
        reply,
      })
    ) {
      this.clearRetry(sessionId);
      this.deps.store.append([goalEvent(sessionId, { text: goal, met: true }, view)]);
      return;
    }
    const blockedReport =
      goal &&
      goalBlockedByReply({
        goal,
        blocked: view.goal_blocked,
        goalSeq: view.goal_seq,
        goalAfterMsg: view.goal_after_msg,
        reply,
      });
    if (goal && blockedReport) {
      this.clearRetry(sessionId);
      this.deps.store.append([
        goalEvent(
          sessionId,
          { text: goal, blocked: true, ...(blockedReport.reason ? { reason: blockedReport.reason } : {}) },
          view,
        ),
      ]);
      return;
    }
    // An in-flight abort or reader send suppresses this idle until the backend
    // answers. Record it before touching retry state so a refused request can
    // replay the idle (whether clean or failed) without stranding the goal.
    if (atIdle && (this.isAborting(sessionId) || this.isSending(sessionId))) {
      const abort = this.aborts.get(sessionId);
      if (abort && abort.count > 0) abort.missedIdle = true;
      const send = this.sends.get(sessionId);
      if (send && send.count > 0) send.missedIdle = true;
      return;
    }
    const continuationAllowed = shouldContinueGoal({
      goal,
      busy: view.busy,
      status: view.status,
      deleted: view.deleted,
      archived: view.archived,
      pending,
      paused: this.isAborting(sessionId) || this.isSending(sessionId),
      kicked: this.goalKicked.has(sessionId),
      met: view.goal_met,
      held: view.goal_paused,
      blocked: view.goal_blocked,
      // The reader spoke and the agent has not answered yet. A continuation
      // on top of that would become the last message, and the agent answers
      // the last message — the reader's would never be answered.
      unanswered: hasUnansweredMessage(view),
    });
    const failure = atIdle ? runFailure(view) : undefined;
    // A run that finished cleanly spends no more of the retry budget, even
    // when a pending ask or the reader's own message holds the next step.
    if (atIdle && !view.busy && !failure) this.clearRetry(sessionId);
    // Only an otherwise-eligible run can be declared failed by an idle: a
    // failure that lands next to a pending ask or an unanswered reader message
    // must not write a hold the session is not entitled to act on.
    if (goal && failure && continuationAllowed && retryReason === undefined) {
      const detail = {
        statusCode: failure.statusCode ?? this.lastError.get(sessionId)?.statusCode,
        name: failure.name ?? this.lastError.get(sessionId)?.name,
      };
      this.lastError.delete(sessionId);
      if (failure.aborted) {
        this.clearRetry(sessionId);
        this.deps.store.append([goalEvent(sessionId, { text: goal, paused: true, interrupted: true }, view)]);
      } else if (goalFailureFatal(failure.reason, detail)) {
        this.block(sessionId, goal, failure.reason, view);
      } else {
        this.retryLater(sessionId, goal, failure.reason, view);
      }
      return;
    }
    if (!continuationAllowed) {
      return;
    }
    const conn = this.deps.driverFor(sessionId);
    const native = conn?.nativeId(sessionId);
    if (!conn || !native || !conn.capabilities.prompt || !view.goal) return;
    const continued = goalContinuation(view.goal, nextPlanStep(view.plan));
    const text = retryReason
      ? `${continued}\n\nThe previous step failed: ${goalFailureReason(retryReason)}. Inspect the current state and continue. Do not repeat work that already finished.`
      : continued;
    const kickedSeq = view.goal_seq;
    this.goalKicked.add(sessionId);
    void conn.prompt(native, [{ type: "text", text }], {
      directory: this.deps.directoryOf(sessionId),
    }).catch((error) => {
      this.goalKicked.delete(sessionId);
      if (this.stopped) return;
      console.error("goal continuation failed:", error);
      // If an abort or reader send is in flight, let it decide the next step;
      // a refusal will replay this idle instead of racing the in-flight call.
      if (this.isAborting(sessionId) || this.isSending(sessionId)) {
        const abort = this.aborts.get(sessionId);
        if (abort && abort.count > 0) abort.missedIdle = true;
        const send = this.sends.get(sessionId);
        if (send && send.count > 0) send.missedIdle = true;
        return;
      }
      let now: SessionView;
      try {
        now = this.deps.sessionView(sessionId);
      } catch {
        return;
      }
      if (now.goal_seq !== kickedSeq) return;
      const nowPending = sessionAwaiting(now) || this.deps.hasPending(sessionId);
      const allowed = shouldContinueGoal({
        goal: now.goal,
        busy: now.busy,
        status: now.status,
        deleted: now.deleted,
        archived: now.archived,
        pending: nowPending,
        paused: false,
        kicked: this.goalKicked.has(sessionId),
        met: now.goal_met,
        held: now.goal_paused,
        blocked: now.goal_blocked,
        unanswered: hasUnansweredMessage(now),
      });
      if (!allowed || !now.goal) return;
      const reason = error instanceof Error ? error.message : String(error);
      if (abortFailure(reason)) {
        this.clearRetry(sessionId);
        this.deps.store.append([goalEvent(sessionId, { text: now.goal, paused: true, interrupted: true }, now)]);
      } else if (goalFailureFatal(reason)) {
        this.block(sessionId, now.goal, reason, now);
      } else {
        this.retryLater(sessionId, now.goal, reason, now, true);
      }
    });
  }
}
