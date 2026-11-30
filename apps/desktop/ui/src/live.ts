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
 * The turn the agent is working on right now.
 *
 * Two things count, and together they cover both halves of a run: a message
 * still being written, and a call that has not come back. The second is
 * needed because the backend closes the message before the call runs, so a
 * turn can be working without anything partial left in it.
 */
export function workingTurnId(turns: Turn[]): string | undefined {
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    const turn = turns[i]!;
    if (turnStreaming(turn)) return turn.turn_id;
    if (turn.tool_calls.some((call) => call.status === "pending")) return turn.turn_id;
  }
  return undefined;
}

/**
 * The turns the agent has been told about and has not reached yet.
 *
 * This is the TUI's QUEUED badge, read the same way. A message sent while the
 * agent is writing is not held back by the client: it goes into the session,
 * and the agent picks it up at the next loop boundary. So it is in the
 * transcript before it is answered, and the badge says so.
 *
 * A message sent into an idle session is not queued — nothing was in flight
 * in front of it — and neither is one the agent has already started on.
 */
export function queuedTurnIds(turns: Turn[]): Set<string> {
  const out = new Set<string>();
  let flight: string | undefined;
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    if (turnStreaming(turns[i]!)) {
      flight = turns[i]!.turn_id;
      break;
    }
  }
  if (flight === undefined) return out;
  const at = turns.findIndex((turn) => turn.turn_id === flight);
  for (const turn of turns.slice(at + 1)) {
    if ((turn.user?.length ?? 0) > 0 && turn.assistant.length === 0 && turn.tool_calls.length === 0) {
      out.add(turn.turn_id);
    }
  }
  return out;
}

/** Lay a message still being written over the latest known turn; finished and older turns are left alone. */
export function applyStreamingSnapshot(view: SessionView, snap: StreamingSnapshot): SessionView {
  if (!snap.msg_id) return view;
  const ti = view.turns.findIndex((t) => t.turn_id === snap.turn_id);
  if (ti < 0 || ti !== view.turns.length - 1) return view;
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

export function isStreamingSnapshotMessage(raw: string): boolean {
  try {
    const e = JSON.parse(raw) as { type?: unknown; data?: { partial?: unknown } };
    return e.type === "turn.assistant" && e.data?.partial === true;
  } catch {
    return false;
  }
}
