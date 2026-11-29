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

/**
 * The real turns, plus the one in flight — until the backend's own turn arrives.
 * A new id matters as much as a new row: reverting and resending can remove one
 * real turn and add its replacement without changing the count.
 */
export function withEcho(turns: readonly Turn[], echo: PendingEcho | undefined): Turn[] {
  if (!echo) return [...turns];
  const last = turns.at(-1)?.turn_id;
  if (turns.length > echo.base || (echo.baseTurnId !== undefined && last !== undefined && last !== echo.baseTurnId)) {
    return [...turns];
  }
  return [...turns, echoTurn(echo.text)];
}

export type AcceptedPromptVerdict = "pending" | "landed" | "unconfirmed";

/**
 * What an accepted prompt looks like once its wait is over.
 *
 * `pending` — still running, or there was nothing to track. Leave it alone.
 * `landed` — a real turn took the echo's place. Drop the stored copy.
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
