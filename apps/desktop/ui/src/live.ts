import type { ContentBlock, SessionView, Turn, ViewTail } from "./api";

export interface StreamingSnapshot {
  turn_id: string;
  msg_id?: string;
  content: ContentBlock[];
}

/**
 * How long "the prompt is on its way" may stand on its own.
 *
 * It covers one round trip: the POST lands, the backend marks the session busy,
 * the projection says so and the view behind it re-fetches. Generous enough for
 * a long session where that view is the slowest thing on screen, and short
 * enough that a session nobody is in is not still holding the composer.
 *
 * It has to be a deadline. Every earlier version made this a flag with four
 * exits, of which the ordinary one — the backend's own idle — depends on the
 * backend saying so. When it did not, the flag outlived the run and the
 * composer kept a second, independent reason to believe the session was busy
 * that no event and no re-fetch could ever clear. Two latches OR-ed together,
 * each with its own incomplete exit, is why this took four passes to land: a
 * fix to one arm left the other standing.
 */
export const SEND_GRACE_MS = 15_000;

/**
 * Whether the composer should offer Stop.
 *
 * `busy` is the fact: the projection's own read of the session, and the one
 * thing here that changes for reasons other than the reader. Everything else is
 * a bounded handover window covering the gap before that fact catches up — a
 * partial message does not count, because partials outlive the run, and neither
 * does a handover that has run out of time.
 */
export function runInProgress(input: { handover?: number; busy?: boolean; now?: number }): boolean {
  if (input.busy === true) return true;
  if (input.handover === undefined) return false;
  return (input.now ?? Date.now()) - input.handover < SEND_GRACE_MS;
}

/**
 * Whether the agent is still writing into this turn.
 *
 * The backend closes an assistant message when the model stops streaming,
 * before the tools that message asked for run. A message that is not closed
 * is therefore the one signal that says "the agent is mid-answer", and it is
 * the signal the TUI's QUEUED badge is built on.
 */
export function turnStreaming(turn: Turn): boolean {
  return turn.assistant.some((entry) => entry.partial === true);
}

/**
 * What a turn's live message is writing right now: prose, a thought, or
 * nothing yet.
 *
 * `turnStreaming` says the agent is mid-answer; this says what kind, because
 * the two are different waits for the reader. Prose is visible, a thought is a
 * collapsed row with a preview, and a message that has started but written
 * neither is still the wait for the first token. The run status line names all
 * three, and only the last one is silence.
 */
export function liveKind(turn: Turn): "text" | "thinking" | undefined {
  let thinking = false;
  for (const entry of turn.assistant) {
    if (entry.partial !== true) continue;
    for (const block of entry.content) {
      if (block.type === "text" && block.text.trim() !== "") return "text";
      if (block.type === "thinking" && block.text.trim() !== "") thinking = true;
    }
  }
  return thinking ? "thinking" : undefined;
}

/** A user message the agent has not opened: no reply and no call yet. */
function waitingTurn(turn: Turn): boolean {
  return (turn.user?.length ?? 0) > 0 && turn.assistant.length === 0 && turn.tool_calls.length === 0;
}

/**
 * What the run marks in the transcript.
 *
 * `settledTurnId` is where the last finished run ended. Calls still open at or
 * before it are orphans of that run and cannot make a later message look
 * answered; work after it is the run now. Everything after that work that is
 * only a user message is queued: the agent has been told about it and has not
 * reached it yet.
 *
 * `busy` covers the gap where the session is still running and no turn is
 * streaming. A follow-up sent there is in the inbox, the same as one sent
 * over a partial. The transcript has to mark it queued, so withdraw takes
 * that one message back and leaves the run going.
 *
 * Only a backend with an inbox of its own holds one, so the caller passes
 * `busy` for those alone. Anywhere else a message sent into a busy session is
 * not waiting where this app can reach it, and revert stays the only way back.
 */
export function turnMarks(
  turns: Turn[],
  settledTurnId?: string,
  busy?: boolean,
): { working?: string; queued: Set<string> } {
  let settledAt = -1;
  if (settledTurnId !== undefined) {
    settledAt = turns.findIndex((turn) => turn.turn_id === settledTurnId);
  }
  let workingAt = -1;
  for (let i = turns.length - 1; i >= 0 && i >= settledAt; i -= 1) {
    const turn = turns[i]!;
    // The settled turn's own pending calls are orphans of the run that ended
    // there, but a partial in it is not: partials are dropped when the run
    // settles, so one still streaming is fresh work in the same turn.
    const active = i === settledAt ? turnStreaming(turn) : turnStreaming(turn) || turn.tool_calls.some((call) => call.status === "pending");
    if (active) {
      workingAt = i;
      break;
    }
  }
  const queued = new Set<string>();
  const queueAfter = (index: number) => {
    for (const turn of turns.slice(index + 1)) {
      if (waitingTurn(turn)) queued.add(turn.turn_id);
    }
  };
  if (workingAt >= 0) {
    queueAfter(workingAt);
    return { working: turns[workingAt]!.turn_id, queued };
  }
  if (busy) {
    let answeredAt = -1;
    for (let i = turns.length - 1; i >= 0 && i >= settledAt; i -= 1) {
      const turn = turns[i]!;
      if (turn.assistant.length > 0 || turn.tool_calls.length > 0) {
        answeredAt = i;
        break;
      }
    }
    if (answeredAt >= 0) {
      queueAfter(answeredAt);
    } else {
      // The run is opening its first message. That one stays the current
      // prompt; every user message behind it is still waiting.
      let opening = true;
      for (const turn of turns.slice(Math.max(settledAt, -1) + 1)) {
        if (!waitingTurn(turn)) continue;
        if (opening) {
          opening = false;
          continue;
        }
        queued.add(turn.turn_id);
      }
    }
  }
  return { queued };
}

/** Lay a message still being written over its turn when only queued messages follow; finished and older turns are left alone. */
export function applyStreamingSnapshot(view: SessionView, snap: StreamingSnapshot): SessionView {
  if (!snap.msg_id) return view;
  const ti = view.turns.findIndex((t) => t.turn_id === snap.turn_id);
  if (ti < 0) return view;
  const onlyQueuedBehind = view.turns
    .slice(ti + 1)
    .every((turn) => turn.assistant.length === 0 && turn.tool_calls.length === 0);
  if (ti !== view.turns.length - 1 && !onlyQueuedBehind) return view;
  const entry = { content: snap.content, msg_id: snap.msg_id, partial: true };
  const turn = view.turns[ti]!;
  const ai = turn.assistant.findIndex((a) => a.msg_id === snap.msg_id);
  if (ai >= 0 && turn.assistant[ai]!.partial !== true) return view;
  const assistant =
    ai >= 0 ? turn.assistant.map((a, i) => (i === ai ? { ...a, ...entry } : a)) : [...turn.assistant, entry];
  const turns = view.turns.slice();
  turns[ti] = { ...turn, assistant };
  return { ...view, turns };
}

/** Lay a view's last turns over the one the reader holds; undefined when the two no longer line up. */
export function mergeViewTail(view: SessionView, tail: ViewTail): SessionView | undefined {
  if (view.session_id !== tail.session_id) return undefined;
  const { turn_offset, prev_turn_id, files_key: _key, files_changed, ...rest } = tail;
  if (turn_offset > view.turns.length) return undefined;
  if ((view.turns[turn_offset - 1]?.turn_id ?? null) !== prev_turn_id) return undefined;
  return {
    ...rest,
    turns: view.turns.slice(0, turn_offset).concat(tail.turns),
    files_changed: files_changed ?? view.files_changed,
  };
}

/**
 * Whether a frame is a message still being written.
 *
 * It takes the frame the stream handler has already parsed. That handler used
 * to parse the same string once for the clock, once here and once for itself,
 * on the one path a streaming reply runs at frame rate — so the clock's cost
 * was not the clock's own. A frame nothing could parse is `undefined`, which is
 * not a snapshot.
 */
export function isStreamingSnapshot(evt: { type?: string; data?: unknown } | undefined): boolean {
  return evt?.type === "turn.assistant" && (evt.data as { partial?: unknown } | undefined)?.partial === true;
}

/** Opt the global EventSource into JSON heartbeats so JS can observe wire liveness. */
export function withEventHeartbeatUrl(raw: string): string {
  const u = new URL(raw, "http://localhost");
  u.searchParams.set("heartbeat", "event");
  return raw.startsWith("http://") || raw.startsWith("https://") ? u.toString() : `${u.pathname}${u.search}`;
}

/** Wire heartbeat frame: proves the stream is delivering, never session progress. */
export function isServiceHeartbeat(type: string | undefined): boolean {
  return type === "service.heartbeat";
}
