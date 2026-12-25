import type { SessionView } from "@agent-strata/projector";
import { makeEvent, type EventInput } from "@agent-strata/schema";

/** The only reply that means the goal is finished. Anything else keeps going. */
export const GOAL_MET = "GOAL MET";

/** The last-line marker that means the goal cannot continue without the reader. */
export const GOAL_BLOCKED = "GOAL BLOCKED";

/** The plan entry a continuation should do next: the one in progress, else the first still pending. */
export function nextPlanStep(
  plan: readonly { content: string; status: string }[] | undefined,
): string | undefined {
  if (!plan) return undefined;
  const hit = plan.find((entry) => entry.status === "in_progress") ?? plan.find((entry) => entry.status === "pending");
  const text = hit?.content.trim();
  if (!text) return undefined;
  return text.length > 200 ? `${text.slice(0, 199)}…` : text;
}

/** What the service sends when a session with a goal goes idle. */
export function goalContinuation(goal: string, next?: string): string {
  const lines = [
    "The session has a goal. Continue working toward it. Take the next concrete step.",
    "",
    "Goal:",
    goal,
  ];
  if (next) lines.push("", "Next plan item:", next);
  lines.push(
    "",
    "This is an unattended run. Do not ask the user questions: choose reasonable assumptions, note them in your reply, and keep going. A question you do ask sits unanswered for minutes and is then auto-answered with \"use your best judgment\", so asking only wastes time.",
    "",
    "If you are truly blocked on something only the user can provide or decide — credentials, a destructive or irreversible choice — end your turn with the following as the last line, replacing the bracketed part with what you need and why:",
    `${GOAL_BLOCKED}: <what you need>`,
    "",
    "If the goal is already met, reply with exactly this line and nothing else:",
    GOAL_MET,
  );
  return lines.join("\n");
}

export function goalIsMet(text: string): boolean {
  return lastLine(text) === GOAL_MET;
}

function lastLine(text: string): string | undefined {
  return text
    .trim()
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .at(-1);
}

/**
 * The blocked report in a reply, when its last line is the marker.
 *
 * The marker alone still means blocked; the reason after the colon is what
 * the reader needs to unstick it, so the continuation prompt demands one.
 */
export function goalBlockedReason(text: string): { reason?: string } | undefined {
  const line = lastLine(text);
  if (!line) return undefined;
  if (line === GOAL_BLOCKED) return {};
  if (!line.startsWith(`${GOAL_BLOCKED}:`) && !line.startsWith(`${GOAL_BLOCKED} `)) return undefined;
  const reason = line.slice(GOAL_BLOCKED.length).replace(/^[: ]+\s*/, "").trim();
  return reason ? { reason } : {};
}

export function sessionAwaiting(
  view: Pick<SessionView, "pending_permissions" | "pending_questions" | "turns" | "orphans">,
): boolean {
  if (view.pending_questions.length > 0) return true;
  if (view.pending_permissions.some((p) => p.decision === undefined)) return true;
  const calls = [...view.turns.flatMap((turn) => turn.tool_calls), ...view.orphans];
  return calls.some(
    (call) => call.status === "pending" && call.permission !== undefined && call.permission.decision === undefined,
  );
}

/** The latest finished assistant text, skipping a message still being written. */
export function lastAssistantReply(
  turns: SessionView["turns"],
): { text: string; key: string; seq?: number } | undefined {
  for (let i = turns.length - 1; i >= 0; i--) {
    const turn = turns[i]!;
    const assistants = turn.assistant;
    for (let j = assistants.length - 1; j >= 0; j--) {
      const message = assistants[j]!;
      if (message.partial) continue;
      const text = message.content
        .filter((block) => block.type === "text")
        .map((block) => block.text)
        .join("\n")
        .trim();
      if (text) {
        const key =
          message.msg_id !== undefined
            ? `id:${message.msg_id}`
            : JSON.stringify([turn.turn_id, text]);
        return {
          text,
          key,
          ...(message.seq !== undefined ? { seq: message.seq } : {}),
        };
      }
    }
  }
  return undefined;
}

/**
 * Whether a reply can speak for the current goal. It must come after the goal
 * event; when the goal also recorded the reply that was current then, the same
 * fingerprint is still that old reply even if a rebuild gave it a new seq (and
 * even when the reply carries no message id).
 */
function freshGoalReply(input: {
  goalSeq?: number;
  goalAfterMsg?: string;
  reply?: { seq?: number; key?: string };
}): boolean {
  if (!input.reply) return false;
  if (input.goalSeq !== undefined) {
    if (input.reply.seq === undefined || input.reply.seq <= input.goalSeq) return false;
  }
  if (input.goalAfterMsg && input.reply.key === input.goalAfterMsg) return false;
  return true;
}

/**
 * A GOAL MET reply completes the goal only when it was written after the goal
 * was saved. An older reply belongs to the previous run; saving again must
 * not complete the new goal immediately.
 */
export function goalMetByReply(input: {
  goal?: string;
  met?: boolean;
  goalSeq?: number;
  goalAfterMsg?: string;
  reply?: { text: string; seq?: number; key?: string };
}): boolean {
  if (!input.goal || input.met || !goalIsMet(input.reply?.text ?? "")) return false;
  return freshGoalReply(input);
}

/**
 * A GOAL BLOCKED reply blocks the goal only when it was written after the goal
 * was saved — the same guard as {@link goalMetByReply}, because an older
 * report belongs to the previous run.
 */
export function goalBlockedByReply(input: {
  goal?: string;
  blocked?: boolean;
  goalSeq?: number;
  goalAfterMsg?: string;
  reply?: { text: string; seq?: number; key?: string };
}): { reason?: string } | undefined {
  if (!input.goal || input.blocked || !input.reply) return undefined;
  const hit = goalBlockedReason(input.reply.text);
  if (!hit) return undefined;
  return freshGoalReply(input) ? hit : undefined;
}

/** One goal write, stamped with the reply it must not accept as new work. */
export function goalEvent(
  sessionId: string,
  data: {
    text: string;
    met?: boolean;
    paused?: boolean;
    interrupted?: boolean;
    blocked?: boolean;
    reason?: string;
  },
  view?: Pick<SessionView, "turns">,
): EventInput {
  const after = view ? lastAssistantReply(view.turns)?.key : undefined;
  return makeEvent({
    session_id: sessionId,
    source: { backend: "desktop" },
    type: "session.goal",
    data: { ...data, ...(after ? { after_msg: after } : {}) },
  }) as EventInput;
}

/**
 * The failure an idle run ended with, from whichever record survived last.
 *
 * A mapper-closed abort emits `turn.assistant` with `stop_reason: "stopped"`
 * and no `error`, followed by `session.error { error: null }` (which clears
 * `session_error`); idle-path closes use `"interrupted"` instead and are not
 * an abort signal.
 */
export function runFailure(
  view: Pick<SessionView, "session_error" | "turns">,
): { reason: string; aborted: boolean; statusCode?: number; name?: string } | undefined {
  if (view.session_error) {
    const message = view.session_error.message;
    return {
      reason: message,
      aborted: abortFailure(message),
      ...(view.session_error.statusCode !== undefined ? { statusCode: view.session_error.statusCode } : {}),
      ...(view.session_error.name ? { name: view.session_error.name } : {}),
    };
  }
  const last = view.turns.at(-1)?.assistant.at(-1);
  if (last?.error) return { reason: last.error, aborted: abortFailure(last.error) };
  if (last?.stop_reason === "stopped") return { reason: "Aborted", aborted: true };
  return undefined;
}

/** The wording opencode uses for a deliberate stop, trailing dot included. */
export function abortFailure(text: string): boolean {
  const one = text.trim().toLowerCase();
  return one === "aborted" || one === "the operation was aborted" || one === "the operation was aborted.";
}

/**
 * A failure another attempt will not fix. Everything else is treated as
 * transient: the goal retries a few times before it stops.
 */
export function goalFailureFatal(
  reason: string,
  detail: { statusCode?: number; name?: string } = {},
): boolean {
  if (detail.statusCode === 401 || detail.statusCode === 403) return true;
  if (detail.name === "ProviderAuthError") return true;
  const text = reason.toLowerCase();
  return (
    /\b401\b|\b403\b/.test(text) ||
    /unauthorized|forbidden|invalid api key|invalid_api_key|authentication failed|not logged in|no api key/.test(text) ||
    /model not found|unknown model|no model|model does not exist/.test(text) ||
    /context overflow|context length|context_length|maximum context|too many tokens/.test(text)
  );
}

/** Failure text is a status the reader scans, not a stack trace. */
export function goalFailureReason(text: string): string {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length > 500 ? `${one.slice(0, 499)}…` : one;
}

/**
 * Whether a session runs unattended: nobody is expected to answer its
 * questions in time.
 *
 * An active goal makes its own rounds autonomous. A turn a schedule sent is
 * unattended — whether the schedule spawned the session or fired into one
 * the reader already had. Its prompt is the engine's own `[scheduled:` text,
 * so the transcript itself is the provenance record and a restart or a
 * rename does not lose it. Once the reader types again the latest turn is
 * theirs, and so are its questions; a met, paused, or blocked goal is back
 * in their hands the same way.
 */
export function sessionAutonomous(
  view: Pick<SessionView, "goal" | "goal_met" | "goal_paused" | "goal_blocked" | "turns">,
): boolean {
  if (view.goal && !view.goal_met && !view.goal_paused && !view.goal_blocked) return true;
  for (let i = view.turns.length - 1; i >= 0; i--) {
    const text = view.turns[i]!.user
      ?.filter((block) => block.type === "text")
      .map((block) => block.text)
      .join("\n");
    if (text) return text.startsWith("[scheduled:");
  }
  return false;
}

/**
 * Whether the reader has said something the agent has not answered yet.
 *
 * A message sent while the agent was working is in the session but not yet
 * answered. The goal's continuation must not go out on top of it: the
 * continuation would be the last message in the session, and the agent
 * answers the last message — the reader's would be read as context and never
 * answered.
 */
export function hasUnansweredMessage(view: Pick<SessionView, "turns">): boolean {
  const last = view.turns.at(-1);
  if (!last) return false;
  return (last.user?.length ?? 0) > 0 && last.assistant.length === 0 && last.tool_calls.length === 0;
}

/**
 * Whether an idle session should be handed another step.
 *
 * `kicked` means a continuation was already sent and the run has not shown
 * itself as busy yet, so a second idle must not send another one.
 * `paused` means the user aborted, which would otherwise look like an ordinary
 * idle and immediately undo the abort.
 * `held` means the reader paused the goal itself. That one is stored on the
 * goal, and a later message does not lift it.
 */
export function shouldContinueGoal(input: {
  goal?: string;
  busy: boolean;
  status: SessionView["status"];
  deleted?: boolean;
  archived?: boolean;
  pending: boolean;
  paused: boolean;
  kicked: boolean;
  /** Recorded on the goal itself, so a later message does not start the loop again. */
  met?: boolean;
  /** Recorded on the goal itself. Resume is a separate write. */
  held?: boolean;
  /** Recorded on the goal itself; the model asked for the reader, so the loop stops. */
  blocked?: boolean;
  /** The reader has said something the agent has not answered yet. */
  unanswered?: boolean;
}): boolean {
  if (!input.goal || input.met || input.held || input.blocked) return false;
  if (input.busy || input.paused || input.kicked || input.pending) return false;
  if (input.unanswered) return false;
  if (input.deleted || input.archived) return false;
  if (input.status !== "active") return false;
  return true;
}
