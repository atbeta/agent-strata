import type { Turn } from "./api";

/**
 * A prompt the reader has sent, shown before the backend has echoed it back.
 *
 * Pressing Enter cleared the composer and then nothing happened for a round
 * trip: POST, the agent's own SDK, its event stream, back over SSE, and a
 * second request to read the tail. The reader had typed a sentence, hit Enter,
 * and watched an empty column — which reads as a hang, not as a message on its
 * way. The turn exists locally from that instant; the real one replaces it.
 *
 * The echo is not a guess at what the backend will store. It carries only the
 * text the composer actually held, and it disappears the moment the store's
 * turn count passes the baseline recorded when it went out, so there is never
 * a window with the message twice.
 */

/** A turn id no backend can mint, so the echo can never collide with a real one. */
export const ECHO_TURN_ID = "__pending__";

export interface PendingEcho {
  /** How many real turns existed when this went out. */
  base: number;
  /** The last real turn at that moment; a revert can replace it without growing the count. */
  baseTurnId?: string;
  /** The draft as it was sent. Attachments are not echoed — see below. */
  text: string;
}

export function echoTurn(text: string): Turn {
  return {
    turn_id: ECHO_TURN_ID,
    // A send can carry only a file and no prose; the backend still makes a
    // turn, so the echo has to exist to be replaced by it.
    user: text ? [{ type: "text", text }] : undefined,
    assistant: [],
    tool_calls: [],
  };
}

/** A turn that carries the reader's own message. An assistant-only row is not one. */
function isUserTurn(turn: Turn): boolean {
  return (turn.user?.length ?? 0) > 0;
}

/**
 * The real turns, plus the one in flight — until the reader's own turn arrives.
 *
 * A new user-turn id matters as much as a new row: reverting and resending can
 * remove one real turn and add its replacement without changing the count.
 * An assistant or tool row that lands beside it does not: the sentence is
 * still the one the reader sent, and dropping it here is how that sentence
 * disappeared while a different turn moved the tail.
 */
export function withEcho(turns: readonly Turn[], echo: PendingEcho | undefined): Turn[] {
  if (!echo) return [...turns];
  const last = turns.at(-1);
  const grew = turns.length > echo.base;
  const tailMoved = echo.baseTurnId !== undefined && last?.turn_id !== undefined && last.turn_id !== echo.baseTurnId;
  if (!grew && !tailMoved) return [...turns, echoTurn(echo.text)];
  // Growth only retires the echo when the new rows include a user turn and
  // the rows that were already there are still the prefix. A revert rewrites
  // that prefix; the tail check below is what notices it.
  if (grew) {
    const prefixHeld =
      echo.base === 0 || echo.baseTurnId === undefined || turns[echo.base - 1]?.turn_id === echo.baseTurnId;
    if (prefixHeld && !turns.slice(echo.base).some(isUserTurn)) return [...turns, echoTurn(echo.text)];
  }
  if (tailMoved && last && !isUserTurn(last) && turns.some((turn) => turn.turn_id === echo.baseTurnId)) {
    return [...turns, echoTurn(echo.text)];
  }
  return [...turns];
}

export type AcceptedPromptVerdict = "pending" | "landed" | "unconfirmed";

/**
 * What an accepted prompt looks like once its wait is over.
 *
 * `pending` — still running, or there was nothing to track. Leave it alone.
 * `landed` — a user turn took the echo's place. Drop the stored copy.
 * `unconfirmed` — idle, and the sentence never became a turn. Keep it on
 * screen and say so. Putting it back in the draft would invite a second send.
 */
export function acceptedPromptVerdict(input: {
  busy: boolean;
  turns: readonly Turn[];
  echo: PendingEcho | undefined;
}): AcceptedPromptVerdict {
  if (!input.echo) return "pending";
  if (withEcho(input.turns, input.echo).at(-1)?.turn_id !== ECHO_TURN_ID) return "landed";
  if (input.busy) return "pending";
  return "unconfirmed";
}
