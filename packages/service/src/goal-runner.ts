import type { SessionView } from "@agent-strata/projector";
import type { EventInput } from "@agent-strata/schema";
import type { Store } from "@agent-strata/store";
import type { BackendDriver } from "./driver";
import {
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
  /** The turn and message this count already covers, so a repeated idle is not a new failure. */
  key?: string;
  /** A new run started after this failure was counted. */
  sawBusy?: boolean;
  timer?: ReturnType<typeof setTimeout>;
}

export class GoalRunner {
  private readonly goalKicked = new Set<string>();
  private readonly goalPaused = new Set<string>();
  private readonly retries = new Map<string, GoalRetry>();
  /** Sessions whose waiting retry was held for a reader send that has not finished. */
  private readonly retryHeld = new Set<string>();
  /** Retries held because an abort asked the backend to stop. */
  private readonly retryPaused = new Set<string>();
  /** Aborts that stopped a retry timer, as opposed to overlapping a retry that already fired. */
  private readonly retryTimerHeld = new Set<string>();
  private readonly retryDelaysMs: readonly number[];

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
    if (event.type === "session.status" && event.data.state === "busy") {
      this.goalKicked.delete(event.session_id);
      this.retryHeld.delete(event.session_id);
      const retry = this.retries.get(event.session_id);
      if (retry) retry.sawBusy = true;
    }
    // A session error proves the kicked run reached the backend; without this
    // a second idle would still be suppressed by the first continuation.
    if (event.type === "session.error") {
      this.goalKicked.delete(event.session_id);
    }
    if (event.type === "session.status" && event.data.state === "idle") {
      this.consider(event.session_id, true);
    }
    if (event.type === "permission.resolved" || event.type === "question.resolved") {
      this.consider(event.session_id);
    }
  }

  pause(sessionId: string): void {
    this.goalPaused.add(sessionId);
    if (this.holdRetry(sessionId)) {
      this.retryPaused.add(sessionId);
      this.retryTimerHeld.add(sessionId);
      return;
    }
    // The retry already fired. An idle that lands while this abort is in
    // flight is ignored, so a refused abort has to look at that idle again.
    if (this.retries.has(sessionId)) this.retryPaused.add(sessionId);
  }

  unpause(sessionId: string): void {
    this.goalPaused.delete(sessionId);
    const timerHeld = this.retryTimerHeld.delete(sessionId);
    if (!this.retryPaused.delete(sessionId)) return;
    // A reader send that is still in flight owns the hold until it succeeds or fails.
    if (this.retryHeld.has(sessionId)) return;
    const retry = this.retries.get(sessionId);
    if (!retry || retry.timer) return;
    if (!timerHeld && this.sessionIdle(sessionId)) {
      // The abort covered an idle the runner ignored. Count that failure now.
      this.consider(sessionId, true);
      const again = this.retries.get(sessionId);
      if (again && !again.timer && this.retryStillWanted(sessionId)) this.armRetry(sessionId, again);
      else if (again && !again.timer) this.dropRetryIfStopped(sessionId);
      return;
    }
    if (!this.retryStillWanted(sessionId)) {
      this.dropRetryIfStopped(sessionId);
      return;
    }
    this.armRetry(sessionId, retry);
  }

  private sessionIdle(sessionId: string): boolean {
    try {
      return !this.deps.sessionView(sessionId).busy;
    } catch {
      return false;
    }
  }

  /** Make an abort visible without making it an explicit pause. */
  interrupt(sessionId: string): void {
    if (!this.goalPaused.has(sessionId)) return;
    // The abort finished. These flags only describe an abort that is still outstanding.
    this.retryPaused.delete(sessionId);
    this.retryTimerHeld.delete(sessionId);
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
    this.goalPaused.delete(sessionId);
    // The reader's message is the next turn. A waiting retry must not land
    // beside it and become the last thing the agent answers.
    if (this.holdRetry(sessionId)) this.retryHeld.add(sessionId);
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
    this.goalPaused.delete(sessionId);
    this.goalKicked.delete(sessionId);
    this.retryHeld.delete(sessionId);
    this.retryPaused.delete(sessionId);
    this.retryTimerHeld.delete(sessionId);
    this.clearRetry(sessionId);
  }

  stop(): void {
    for (const sessionId of [...this.retries.keys()]) this.clearRetry(sessionId);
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
    this.retryHeld.delete(sessionId);
    this.retryPaused.delete(sessionId);
    this.retryTimerHeld.delete(sessionId);
  }

  /** Stop a waiting retry without forgetting how many failures it already counted. */
  private holdRetry(sessionId: string): boolean {
    const retry = this.retries.get(sessionId);
    if (!retry) return false;
    if (retry.timer) {
      clearTimeout(retry.timer);
      retry.timer = undefined;
      return true;
    }
    // The timer already fired. Only an overlapping hold still owns this retry.
    return this.retryHeld.has(sessionId) || this.retryPaused.has(sessionId);
  }

  /** The reader send that held the retry was accepted, so a later failure must not restart it. */
  noteSendAccepted(sessionId: string): void {
    this.retryHeld.delete(sessionId);
  }

  /** Put back the retry this failed send held, and only while that send is still the latest. */
  resumeRetry(sessionId: string): void {
    if (!this.retryHeld.delete(sessionId)) return;
    const retry = this.retries.get(sessionId);
    if (!retry || retry.timer || this.goalPaused.has(sessionId)) return;
    if (!this.retryStillWanted(sessionId)) {
      this.dropRetryIfStopped(sessionId);
      return;
    }
    this.armRetry(sessionId, retry);
  }

  /** Forget the count only when the goal itself can no longer continue. */
  private dropRetryIfStopped(sessionId: string): void {
    let view: SessionView;
    try {
      view = this.deps.sessionView(sessionId);
    } catch {
      return;
    }
    if (!view.goal || view.goal_met || view.goal_paused || view.goal_blocked || view.deleted || view.archived) {
      this.clearRetry(sessionId);
    }
  }

  /** A retry should wake again only while the goal is still allowed to continue. */
  private retryStillWanted(sessionId: string): boolean {
    if (this.goalPaused.has(sessionId) || this.goalKicked.has(sessionId)) return false;
    let view: SessionView;
    try {
      view = this.deps.sessionView(sessionId);
    } catch {
      return true;
    }
    if (!view.goal || view.goal_met || view.goal_paused || view.goal_blocked) return false;
    if (view.deleted || view.archived || view.status !== "active") return false;
    if (view.busy || hasUnansweredMessage(view) || sessionAwaiting(view) || this.deps.hasPending(sessionId)) return false;
    return true;
  }

  private armRetry(sessionId: string, retry: GoalRetry): void {
    const delay = this.retryDelaysMs[Math.max(0, retry.failures - 1)] ?? 0;
    const timer = setTimeout(() => {
      const current = this.retries.get(sessionId);
      if (!current) return;
      current.timer = undefined;
      this.consider(sessionId, false, current.reason);
      const again = this.retries.get(sessionId);
      if (again && !again.timer && this.retryStillWanted(sessionId)) {
        this.armRetry(sessionId, again);
      } else if (again && !again.timer && !this.retryStillWanted(sessionId)) {
        // A pause, a finished goal, or the reader's own turn owns the next step.
        // Busy and an unanswered message are left held: their idle decides.
        let view: SessionView | undefined;
        try {
          view = this.deps.sessionView(sessionId);
        } catch {
          view = undefined;
        }
        if (!view?.goal || view.goal_met || view.goal_paused || view.goal_blocked || view.deleted || view.archived) {
          this.clearRetry(sessionId);
        }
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
  private retryLater(sessionId: string, goal: string, reason: string, view: SessionView): void {
    const current = this.retries.get(sessionId);
    const key = `${view.turns.at(-1)?.turn_id ?? ""}:${reason}`;
    // The same stalled run can be reported again with a different message.
    // Count it once until a new run has actually started.
    if (current?.timer && !current.sawBusy) return;
    if (current?.timer) {
      clearTimeout(current.timer);
      current.timer = undefined;
    }
    const failures = (current?.failures ?? 0) + 1;
    if (failures > this.retryDelaysMs.length) {
      this.block(sessionId, goal, reason, view);
      return;
    }
    this.armRetry(sessionId, { failures, reason, key });
  }

  consider(sessionId: string, atIdle = false, retryReason?: string): void {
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
    const continuationAllowed = shouldContinueGoal({
      goal,
      busy: view.busy,
      status: view.status,
      deleted: view.deleted,
      archived: view.archived,
      pending,
      paused: this.goalPaused.has(sessionId),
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
    if (atIdle && !failure) this.clearRetry(sessionId);
    // Only an otherwise-eligible run can be declared failed by an idle: a
    // failure that lands next to a pending ask or an unanswered reader message
    // must not write a hold the session is not entitled to act on.
    if (goal && failure && continuationAllowed && retryReason === undefined) {
      if (failure.aborted) {
        this.clearRetry(sessionId);
        this.deps.store.append([goalEvent(sessionId, { text: goal, paused: true, interrupted: true }, view)]);
      } else if (goalFailureFatal(failure.reason, failure)) {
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
      console.error("goal continuation failed:", error);
      let now: SessionView;
      try {
        now = this.deps.sessionView(sessionId);
      } catch {
        return;
      }
      if (!now.goal || now.goal_met || now.goal_paused || now.goal_blocked || now.goal_seq !== kickedSeq) return;
      const reason = error instanceof Error ? error.message : String(error);
      if (goalFailureFatal(reason)) this.block(sessionId, now.goal, reason, now);
      else this.retryLater(sessionId, now.goal, reason, now);
    });
  }
}
