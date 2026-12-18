// The id a relayed message carries to the backend.
//
// Minted before the send and written down first: OpenCode keeps it as the
// message id, and the turn the message becomes is named after it, so a send
// whose answer never came back can be checked afterwards instead of sent
// again. Same shape as the composer's ids (`apps/desktop/ui/src/message-id.ts`),
// which is what the backend's schema and the prompt route accept.

import { randomBytes } from "node:crypto";

const BASE62 = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";
const CLOCK_MASK = 0x1_0000_0000_0000;
let lastTimestamp = 0;
let counter = 0;

function randomBase62(length: number): string {
  let out = "";
  for (const byte of randomBytes(length)) out += BASE62[byte % BASE62.length];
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
