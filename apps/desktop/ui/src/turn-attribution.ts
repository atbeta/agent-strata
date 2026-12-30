import type { ToolCallView, Turn } from "./api";

/**
 * Which tool call belongs to which message of a turn, and which belongs to
 * none of them.
 *
 * A call's `msg_id` names an absolute message index inside the turn, so the
 * attribution is a property of the turn and not of a piece of it. A turn
 * mounted in segments computes this per segment, and a turn of two hundred
 * messages has seventeen of them: the whole turn was walked seventeen times
 * over for one slice of it.
 *
 * Keyed by the turn object, so it is built once and every segment of that
 * turn reads the same one. The turn object changes when the turn does, and
 * the old entry goes with it.
 */
const attributions = new WeakMap<Turn, Attribution>();

export interface Attribution {
  /** Unmatched calls proven to precede an assistant message, by that message's index. */
  beforeMessage: Map<number, ToolCallView[]>;
  /** Calls grouped under the message that made them, by message index. */
  byMessage: Map<number, ToolCallView[]>;
  /** Calls the backend never attributed to a message, or after every known message. */
  loose: ToolCallView[];
}

/** OpenCode mints fixed-width, timestamp-prefixed ascending message ids (`msg_<12 hex>...`). */
const ASCENDING_MSG_ID = /^msg_[0-9a-f]{12}/;

function isAscendingMsgId(id: string | undefined): id is string {
  return id !== undefined && ASCENDING_MSG_ID.test(id);
}

/**
 * When an assistant message began, when its timestamps allow computing it.
 *
 * OpenCode stamps a finished message with `time.completed` alongside
 * `latency_ms`, while its tool calls carry `time.start`. Subtracting latency
 * keeps a legacy call from the same message from sorting ahead of that
 * message's own preamble text.
 */
function messageStartMs(m: Turn["assistant"][number]): number | undefined {
  if (!m.ts) return undefined;
  const end = Date.parse(m.ts);
  if (!Number.isFinite(end)) return undefined;
  return m.latency_ms !== undefined && Number.isFinite(m.latency_ms) && m.latency_ms > 0
    ? end - m.latency_ms
    : end;
}

function precedesMessage(call: ToolCallView, callMs: number | undefined, message: Turn["assistant"][number], msgStartMs: number | undefined): boolean {
  if (isAscendingMsgId(call.msg_id) && isAscendingMsgId(message.msg_id)) {
    return call.msg_id < message.msg_id;
  }
  return callMs !== undefined && msgStartMs !== undefined && callMs < msgStartMs;
}

export function attributionOf(turn: Turn): Attribution {
  const hit = attributions.get(turn);
  if (hit) return hit;
  const at = new Map<string, number>();
  const msgStarts: (number | undefined)[] = turn.assistant.map((m, i) => {
    if (m.msg_id !== undefined) at.set(m.msg_id, i);
    return messageStartMs(m);
  });
  const beforeMessage = new Map<number, ToolCallView[]>();
  const byMessage = new Map<number, ToolCallView[]>();
  const loose: ToolCallView[] = [];
  for (const c of turn.tool_calls) {
    const i = c.msg_id === undefined ? undefined : at.get(c.msg_id);
    if (i !== undefined) {
      const list = byMessage.get(i);
      if (list) list.push(c);
      else byMessage.set(i, [c]);
      continue;
    }
    // An unattributed call whose id or clock proves it ran before a later
    // assistant message belongs ahead of that message, not dumped after the
    // final reply at the end of the turn.
    const rawMs = c.ts ? Date.parse(c.ts) : Number.NaN;
    const callMs = Number.isFinite(rawMs) ? rawMs : undefined;
    let beforeIndex: number | undefined;
    for (let j = 0; j < turn.assistant.length; j++) {
      if (precedesMessage(c, callMs, turn.assistant[j]!, msgStarts[j])) {
        beforeIndex = j;
        break;
      }
    }
    if (beforeIndex !== undefined) {
      const list = beforeMessage.get(beforeIndex);
      if (list) list.push(c);
      else beforeMessage.set(beforeIndex, [c]);
      continue;
    }
    loose.push(c);
  }
  const out: Attribution = { beforeMessage, byMessage, loose };
  attributions.set(turn, out);
  return out;
}
