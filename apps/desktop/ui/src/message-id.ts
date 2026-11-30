/**
 * The id a message carries from the composer to the backend.
 *
 * OpenCode mints one per message and sends it with the prompt, and the
 * backend keeps it as the message id: a message that arrives twice under one
 * id is one message, not two. The backend's own schema asks for the id to
 * start with `msg`, which is what this keeps to.
 *
 * It is minted when the reader presses Enter, not when the request goes out.
 * A send that is tried again — the queue kept it because the request failed —
 * then carries the same id and lands once.
 */
export function newMessageId(now: number = Date.now()): string {
  const stamp = now.toString(36).padStart(9, "0");
  const rand = globalThis.crypto?.randomUUID?.().replace(/-/g, "").slice(0, 12);
  return `msg_${stamp}${rand ?? Math.random().toString(36).slice(2, 14)}`;
}

/**
 * Whether the session already holds this message.
 *
 * The turn a message becomes is named after it, so a turn carrying this id is
 * this message and not another one that reads the same.
 */
export function alreadyLanded(
  view: { turns: { turn_id: string }[] } | undefined,
  messageId: string | undefined,
): boolean {
  if (!view || !messageId) return false;
  return view.turns.some((turn) => turn.turn_id === messageId);
}
