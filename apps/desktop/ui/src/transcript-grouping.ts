import type { ContentBlock, ToolCallView, Turn } from "./api";
import { attributionOf } from "./turn-attribution";

export type AssistantMessageData = Turn["assistant"][number];

export type MessageRow = {
  kind: "message";
  id: string;
  message: AssistantMessageData;
  index: number;
};

export type ToolsRow = {
  kind: "tools";
  id: string;
  calls: ToolCallView[];
};

export type ThinkingEntry = {
  type: "thinking";
  message: AssistantMessageData;
  msgIndex: number;
  blockIndex: number;
  block: Extract<ContentBlock, { type: "thinking" }>;
};

export type CallEntry = {
  type: "call";
  call: ToolCallView;
};

export type ActivityEntry = ThinkingEntry | CallEntry;

export type ActivityRow = {
  kind: "activity";
  id: string;
  /** First quiet assistant message absorbed by this row. */
  firstIndex: number;
  /** Every assistant message index this row stands for, including empty carriers. */
  messageIndexes: number[];
  entries: ActivityEntry[];
  /** The calls in `entries`, without the thinking blocks interleaved with them. */
  calls: ToolCallView[];
  /**
   * The first call of each per-message run inside the activity. Search still
   * names a run by the message that made it, even though the reader sees one
   * folded run across those messages.
   */
  runKeys: string[];
};

export type GroupedRow = MessageRow | ToolsRow | ActivityRow;

/**
 * Whether an assistant message is only activity noise between prose rows.
 *
 * A quiet message may carry thoughts, blank text transport artifacts, and the
 * tool calls attributed to it — nothing else. Visible prose, an attachment or
 * file reference, a subtask statement, an error, structured output, or a
 * compaction summary all make it a real message row again. Even a completely
 * empty tool-call carrier is quiet: it renders no message row of its own.
 */
export function quietMessage(message: AssistantMessageData): boolean {
  if (message.error !== undefined || message.structured !== undefined || message.summary === true) return false;
  return message.content.every((block) =>
    block.type === "thinking" || (block.type === "text" && block.text.trim() === ""),
  );
}

function runKey(calls: readonly ToolCallView[]): string {
  return `run:${calls[0]?.call_id ?? "empty"}`;
}

/**
 * The turn's reading order with contiguous quiet steps merged per segment.
 *
 * Prose-carrying messages keep their own rows and hard-stop a sequence: a
 * folded run never reaches across something the reader was meant to read. The
 * slice bounds are hard stops too, because the virtual list measures each
 * segment as one row. Loose calls keep their old end-of-turn position; when
 * that position is already inside a trailing quiet run they join it, and
 * otherwise they remain the tools row they were before grouping.
 */
export function groupedFlow(turn: Turn, msgFrom = 0, msgTo = turn.assistant.length): GroupedRow[] {
  const msgs = turn.assistant;
  const to = Math.min(msgTo, msgs.length);
  const { beforeMessage, byMessage, loose } = attributionOf(turn);
  const rows: GroupedRow[] = [];
  let activity:
    | {
        firstIndex: number;
        messageIndexes: number[];
        entries: ActivityEntry[];
        calls: ToolCallView[];
        runKeys: string[];
      }
    | undefined;

  const flush = () => {
    if (!activity) return;
    if (activity.entries.length > 0) {
      rows.push({
        kind: "activity",
        id: `act:${activity.firstIndex}`,
        firstIndex: activity.firstIndex,
        messageIndexes: activity.messageIndexes,
        entries: activity.entries,
        calls: activity.calls,
        runKeys: activity.runKeys,
      });
    }
    activity = undefined;
  };
  const appendCalls = (calls: readonly ToolCallView[]) => {
    if (!activity || calls.length === 0) return;
    const first = calls[0]!.call_id;
    if (!activity.runKeys.includes(first)) activity.runKeys.push(first);
    for (const call of calls) {
      activity.entries.push({ type: "call", call });
      activity.calls.push(call);
    }
  };

  for (let i = msgFrom; i < to; i++) {
    const message = msgs[i]!;
    const before = beforeMessage.get(i) ?? [];
    const mine = byMessage.get(i) ?? [];
    if (quietMessage(message)) {
      activity ??= { firstIndex: i, messageIndexes: [], entries: [], calls: [], runKeys: [] };
      if (before.length) appendCalls(before);
      activity.messageIndexes.push(i);
      message.content.forEach((block, blockIndex) => {
        if (block.type !== "thinking" || block.text.trim() === "") return;
        activity!.entries.push({ type: "thinking", message, msgIndex: i, blockIndex, block });
      });
      appendCalls(mine);
      continue;
    }
    if (before.length) {
      if (activity) appendCalls(before);
      else rows.push({ kind: "tools", id: runKey(before), calls: before });
    }
    flush();
    rows.push({ kind: "message", id: `m${i}`, message, index: i });
    if (mine.length) rows.push({ kind: "tools", id: runKey(mine), calls: mine });
  }
  if (to === msgs.length && loose.length) {
    if (activity) appendCalls(loose);
    else rows.push({ kind: "tools", id: runKey(loose), calls: loose });
  }
  flush();
  return rows;
}
