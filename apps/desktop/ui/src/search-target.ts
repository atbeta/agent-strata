import { createSignal } from "solid-js";
import type { GlobalSearchHit, SearchHit, Turn } from "./api";
import { attributionOf } from "./turn-attribution";
import { SEGMENT_MESSAGES, segmentId } from "./turn-segments";

export interface SearchTarget {
  sessionId: string;
  query: string;
  hit: GlobalSearchHit;
}

const [target, setTarget] = createSignal<SearchTarget>();

export function searchTarget(): SearchTarget | undefined {
  return target();
}

export function requestSearchTarget(sessionId: string, query: string, hit: GlobalSearchHit): void {
  setTarget({ sessionId, query, hit });
}

export function clearSearchTarget(): void {
  setTarget(undefined);
}

export type SearchLocation = { rowId: string } & (
  | { kind: "user" }
  | { kind: "assistant"; index: number; thought?: string }
  | { kind: "tool"; run: string; call: string; output: boolean }
);

// FTS may match separate terms, rather than the literal query. Prefer the
// highlighted spelling from the snippet (including the original case/accents).
export function searchTerms(hit: SearchHit, query: string): string[] {
  const marks = hit.snippet.includes("\u0001") ? /\u0001([^\u0002]+)\u0002/g : /\[([^\]]+)\]/g;
  const terms = [query.trim(), ...Array.from(hit.snippet.matchAll(marks), (m) => m[1]!)];
  return [...new Set(terms.map((s) => s.toLowerCase()).filter(Boolean))];
}

/** Match the row ids and tool attribution used by TurnBlock, including loose calls. */
export function locateHit(turns: readonly Turn[], hit: SearchHit, terms: string[]): SearchLocation | undefined {
  const turn = hit.turn_id
    ? turns.find((t) => t.turn_id === hit.turn_id)
    : hit.call_id && turns.find((t) => t.tool_calls.some((c) => c.call_id === hit.call_id));
  if (!turn) return;
  const row = (index: number) => segmentId(turn.turn_id, Math.floor(index / SEGMENT_MESSAGES));
  if (hit.call_id) {
    const { beforeMessage, byMessage, loose } = attributionOf(turn);
    const call = hit.call_id;
    const output = hit.type === "tool.result";
    for (const [index, calls] of beforeMessage) {
      if (calls.some((c) => c.call_id === call)) {
        return { rowId: row(index), kind: "tool", run: calls[0]!.call_id, call, output };
      }
    }
    for (const [index, calls] of byMessage) {
      if (calls.some((c) => c.call_id === call)) {
        return { rowId: row(index), kind: "tool", run: calls[0]!.call_id, call, output };
      }
    }
    if (!loose.some((c) => c.call_id === call)) return;
    const rowId = row(Math.max(0, turn.assistant.length - 1));
    return { rowId, kind: "tool", run: loose[0]!.call_id, call, output };
  }
  if (hit.type === "turn.user") return { rowId: turn.turn_id, kind: "user" };
  if (hit.type !== "turn.assistant") return;
  const index = turn.assistant.findIndex((m) => hit.message_id ? m.msg_id === hit.message_id : m.seq === hit.seq);
  const message = turn.assistant[index];
  if (!message) return;
  const block = findMatchedBlock(message.content, terms);
  const thought = message.content[block]?.type === "thinking"
    ? `${message.msg_id ?? `${turn.turn_id}:m${index}`}:${block}`
    : undefined;
  return { rowId: row(index), kind: "assistant", index, thought };
}

function findMatchedBlock(content: Turn["assistant"][number]["content"], terms: string[]): number {
  for (const term of terms) {
    // Prefer visible reply text over collapsed thinking when both match the same term.
    const textIndex = content.findIndex((b) => b.type === "text" && b.text.toLowerCase().includes(term));
    if (textIndex >= 0) return textIndex;
    const thoughtIndex = content.findIndex((b) => b.type === "thinking" && b.text.toLowerCase().includes(term));
    if (thoughtIndex >= 0) return thoughtIndex;
  }
  return -1;
}
