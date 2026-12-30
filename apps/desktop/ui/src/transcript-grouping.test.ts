import { describe, expect, test } from "bun:test";
import type { ContentBlock, ToolCallView, Turn } from "./api";
import { groupedFlow, quietMessage, type ActivityRow } from "./transcript-grouping";

type AssistantMessage = Turn["assistant"][number];

const message = (
  id: string,
  content: ContentBlock[],
  extra: Partial<AssistantMessage> = {},
): AssistantMessage => ({ msg_id: id, content, ...extra }) as AssistantMessage;

const thinking = (text: string): ContentBlock => ({ type: "thinking", text });
const text = (value: string): ContentBlock => ({ type: "text", text: value });

const call = (id: string, msgId?: string, tool = "bash"): ToolCallView => ({
  call_id: id,
  tool,
  input: tool === "bash" ? { command: id } : {},
  status: "ok",
  ...(msgId === undefined ? {} : { msg_id: msgId }),
});

const turn = (assistant: AssistantMessage[], tool_calls: ToolCallView[]): Turn => ({
  turn_id: "turn",
  assistant,
  tool_calls,
});

const activities = (rows: ReturnType<typeof groupedFlow>): ActivityRow[] =>
  rows.filter((row): row is ActivityRow => row.kind === "activity");

describe("quiet assistant messages", () => {
  test("thinking, blank text, and empty tool-call carriers are quiet", () => {
    expect(quietMessage(message("m", [thinking("a thought")]))).toBe(true);
    expect(quietMessage(message("m", [thinking("")]))).toBe(true);
    expect(quietMessage(message("m", [text(" \n\t ")]))).toBe(true);
    expect(quietMessage(message("m", [], { stop_reason: "tool-calls" }))).toBe(true);
  });

  test("visible content and terminal metadata break quietness", () => {
    expect(quietMessage(message("m", [text("answer")]))).toBe(false);
    expect(quietMessage(message("m", [thinking("secret"), text("answer")]))).toBe(false);
    expect(quietMessage(message("m", [{ type: "file_ref", path: "src/a.ts" }]))).toBe(false);
    expect(quietMessage(message("m", [{ type: "image", mime: "image/png", data: "AA==" }]))).toBe(false);
    expect(quietMessage(message("m", [{ type: "subtask", prompt: "inspect" }]))).toBe(false);
    expect(quietMessage(message("m", [thinking("secret")], { error: "failed" }))).toBe(false);
    expect(quietMessage(message("m", [thinking("secret")], { structured: { ok: true } }))).toBe(false);
    expect(quietMessage(message("m", [thinking("secret")], { summary: true }))).toBe(false);
  });
});

describe("grouped quiet-step flow", () => {
  test("merges a maximal quiet sequence in message order and breaks at prose", () => {
    const t = turn(
      [
        message("m0", [text(" "), thinking("first"), thinking("")]),
        message("m1", [thinking("second")]),
        message("m2", [text("the answer")]),
        message("m3", [thinking("third")]),
      ],
      [call("c0", "m0"), call("c1", "m1"), call("c2", "m2"), call("c3", "m3")],
    );
    const rows = groupedFlow(t, 0, t.assistant.length);
    expect(rows.map((row) => [row.kind, row.id])).toEqual([
      ["activity", "act:0"],
      ["message", "m2"],
      ["tools", "run:c2"],
      ["activity", "act:3"],
    ]);
    const first = activities(rows)[0]!;
    expect(first.firstIndex).toBe(0);
    expect(first.messageIndexes).toEqual([0, 1]);
    expect(first.entries.map((entry) => entry.type)).toEqual(["thinking", "call", "thinking", "call"]);
    expect(first.entries.map((entry) => entry.type === "thinking" ? entry.block.text : entry.call.call_id)).toEqual([
      "first",
      "c0",
      "second",
      "c1",
    ]);
    expect(first.calls.map((c) => c.call_id)).toEqual(["c0", "c1"]);
    expect(first.runKeys).toEqual(["c0", "c1"]);
    expect(activities(rows)[1]!.entries.map((entry) => entry.type)).toEqual(["thinking", "call"]);
  });

  test("blank thoughts are dropped while empty no-op messages are absorbed", () => {
    const t = turn(
      [
        message("m0", [], { stop_reason: "tool-calls" }),
        message("m1", [thinking(""), thinking("kept"), text("  ")]),
        message("m2", [text("answer")]),
      ],
      [call("c0", "m0")],
    );
    const rows = groupedFlow(t, 0, t.assistant.length);
    const run = activities(rows)[0]!;
    expect(run.id).toBe("act:0");
    expect(run.messageIndexes).toEqual([0, 1]);
    expect(run.entries.map((entry) => entry.type)).toEqual(["call", "thinking"]);
    expect(rows.some((row) => row.id === "m0")).toBe(false);
  });

  test("an empty quiet message on its own leaves no activity row", () => {
    const t = turn(
      [message("m0", [], { stop_reason: "tool-calls" }), message("m1", [text("answer")])],
      [],
    );
    expect(groupedFlow(t, 0, 2).map((row) => [row.kind, row.id])).toEqual([["message", "m1"]]);
  });

  test("runs never cross a segment boundary", () => {
    const msgs = Array.from({ length: 8 }, (_, i) => message(`m${i}`, [thinking(`t${i}`)]));
    const calls = msgs.map((m, i) => call(`c${i}`, m.msg_id));
    const t = turn(msgs, calls);
    expect(groupedFlow(t, 0, 6).map((row) => [row.id, row.kind])).toEqual([["act:0", "activity"]]);
    expect(groupedFlow(t, 6, 8).map((row) => [row.id, row.kind])).toEqual([["act:6", "activity"]]);
    expect(activities(groupedFlow(t, 0, 6))[0]!.entries.length).toBe(12);
    expect(activities(groupedFlow(t, 6, 8))[0]!.entries.length).toBe(4);
  });

  test("loose calls join a trailing quiet run only in the turn's last part", () => {
    const t = turn(
      [message("m0", [thinking("tail")])],
      [call("c0", "m0"), call("loose")],
    );
    const whole = activities(groupedFlow(t, 0, 1))[0]!;
    expect(whole.entries.map((entry) => entry.type === "call" ? entry.call.call_id : entry.type)).toEqual([
      "thinking",
      "c0",
      "loose",
    ]);
    expect(whole.runKeys).toEqual(["c0", "loose"]);
    // A slice that is not the end of the turn must not borrow the end-of-turn loose calls.
    const prefixTurn = turn(
      [message("m0", [thinking("tail")]), message("m1", [text("answer")])],
      [call("c0", "m0"), call("loose")],
    );
    const prefix = activities(groupedFlow(prefixTurn, 0, 1))[0]!;
    expect(prefix.calls.map((c) => c.call_id)).toEqual(["c0"]);
  });

  test("loose calls without a trailing quiet run keep their ordinary tools row", () => {
    const t = turn([message("m0", [text("answer")])], [call("loose")]);
    expect(groupedFlow(t, 0, 1).map((row) => [row.kind, row.id])).toEqual([
      ["message", "m0"],
      ["tools", "run:loose"],
    ]);
  });

  test("a run can be thoughts alone", () => {
    const t = turn(
      [message("m0", [thinking("one")]), message("m1", [thinking("two")])],
      [],
    );
    const run = activities(groupedFlow(t, 0, 2))[0]!;
    expect(run.calls).toEqual([]);
    expect(run.runKeys).toEqual([]);
    expect(run.entries.map((entry) => entry.type)).toEqual(["thinking", "thinking"]);
  });

  test("earlier unattributed tool calls render ahead of the final prose reply", () => {
    const earlier = "msg_27614e67e0016N2wRI0CymPylr";
    const finalMsg = "msg_276151ff6001z6VHuejGGFs5Gc";
    const t = turn(
      [message(finalMsg, [text("final answer")])],
      [call("c-early", earlier)],
    );
    expect(groupedFlow(t, 0, 1).map((row) => [row.kind, row.id])).toEqual([
      ["tools", "run:c-early"],
      ["message", "m0"],
    ]);
  });
});
