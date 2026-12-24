import type { SessionView } from "@agent-strata/projector";
import type { EventInput } from "@agent-strata/schema";
import type { Store } from "@agent-strata/store";
import type { BackendDriver } from "./driver";
import {
  goalBlockedByReply,
  goalContinuation,
  goalEvent,
  goalFailureReason,
  goalMetByReply,
  hasUnansweredMessage,
  lastAssistantReply,
  nextPlanStep,
  runFailure,
  sessionAwaiting,
  shouldContinueGoal,
} from "./goal";

export class GoalRunner {
  private readonly goalKicked = new Set<string>();
  private readonly goalPaused = new Set<string>();

  constructor(
    private readonly deps: {
      store: Store;
      sessionView(sessionId: string): SessionView;
      driverFor(sessionId: string): BackendDriver | undefined;
      directoryOf(sessionId: string): string | undefined;
      hasPending(sessionId: string): boolean;
    },
  ) {}

  handleEvent(event: EventInput): void {
    if (event.type === "session.status" && event.data.state === "busy") {
      this.goalKicked.delete(event.session_id);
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
  }

  unpause(sessionId: string): void {
    this.goalPaused.delete(sessionId);
  }

  /** Make an abort visible without making it an explicit pause. */
  interrupt(sessionId: string): void {
    if (!this.goalPaused.has(sessionId)) return;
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
  }

  restart(sessionId: string): void {
    this.reset(sessionId);
    this.consider(sessionId);
  }

  private block(sessionId: string, goal: string, failure: string, view: SessionView): void {
    this.deps.store.append([
      goalEvent(sessionId, { text: goal, blocked: true, reason: goalFailureReason(failure) }, view),
    ]);
  }

  consider(sessionId: string, atIdle = false): void {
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
    // Only an otherwise-eligible run can be declared failed by an idle: a
    // failure that lands next to a pending ask or an unanswered reader message
    // must not write a hold the session is not entitled to act on.
    if (goal && failure && continuationAllowed) {
      if (failure.aborted) {
        this.deps.store.append([goalEvent(sessionId, { text: goal, paused: true, interrupted: true }, view)]);
      } else {
        this.block(sessionId, goal, failure.reason, view);
      }
      return;
    }
    if (!continuationAllowed) {
      return;
    }
    const conn = this.deps.driverFor(sessionId);
    const native = conn?.nativeId(sessionId);
    if (!conn || !native || !conn.capabilities.prompt || !view.goal) return;
    const text = goalContinuation(view.goal, nextPlanStep(view.plan));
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
      this.block(sessionId, now.goal, error instanceof Error ? error.message : String(error), now);
    });
  }
}
