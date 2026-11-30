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
const BASE62 = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";
const CLOCK_MASK = 0x1_0000_0000_0000;
let lastTimestamp = 0;
let counter = 0;

function randomBase62(length: number): string {
  const bytes = new Uint8Array(length);
  globalThis.crypto.getRandomValues(bytes);
  let out = "";
  for (const byte of bytes) out += BASE62[byte % BASE62.length];
  return out;
}

export function newMessageId(now: number = Date.now()): string {
  if (now !== lastTimestamp) {
    lastTimestamp = now;
    counter = 0;
  } else {
    counter += 1;
  }
  const stamp = ((now * 0x1000 + counter) % CLOCK_MASK).toString(16).padStart(12, "0");
  return `msg_${stamp}${randomBase62(14)}`;
}

/**
 * The id a retry may reuse.
 *
 * Only the exact send that failed may carry it again: same words and same
 * attachment urls, in the same order. Anything edited is a different message
 * and gets a new id.
 */
export function retryMessageId(
  retryOf: { messageId: string; text: string; attachments: string[] } | undefined,
  out: { text: string; attachments: { url: string }[] },
): string | undefined {
  if (!retryOf || out.text !== retryOf.text) return undefined;
  if (out.attachments.length !== retryOf.attachments.length) return undefined;
  return out.attachments.every((attachment, i) => attachment.url === retryOf.attachments[i])
    ? retryOf.messageId
    : undefined;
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
