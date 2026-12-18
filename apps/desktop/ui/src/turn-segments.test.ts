import { describe, expect, test } from "bun:test";
import type { Turn } from "./api";
import { ACTIVITY_ROW, MESSAGE_CHARS, SEGMENT_MESSAGES, TOOL_ROW, TURN_BASE, estimateSegmentHeight, turnSegments } from "./turn-segments";

const S = SEGMENT_MESSAGES;

const turn = (id: string, messages: number): Turn =>
  ({
    turn_id: id,
    assistant: Array.from({ length: messages }, (_, i) => ({
      content: [{ type: "text", text: `m${i}` }],
    })),
    tool_calls: [],
  }) as Turn;

describe("turn segments", () => {
  test("a turn of a segment or less is one row named after the turn", () => {
    for (const n of [0, 1, SEGMENT_MESSAGES]) {
      const segs = turnSegments([turn("t1", n)]);
      expect(segs.length).toBe(1);
      expect(segs[0]).toMatchObject({ id: "t1", part: 0, last: true, msgFrom: 0, msgTo: n, turnIndex: 0 });
    }
  });

  test("a longer turn splits into fixed-size rows", () => {
    const segs = turnSegments([turn("t1", 2 * S + 1)]);
    expect(segs.map((s) => [s.id, s.msgFrom, s.msgTo, s.last])).toEqual([
      ["t1", 0, S, false],
      ["t1#1", S, 2 * S, false],
      ["t1#2", 2 * S, 2 * S + 1, true],
    ]);
  });

  test("turnIndex is the turn's position, not the row's", () => {
    const segs = turnSegments([turn("t1", 1), turn("t2", 2 * S + 1), turn("t3", 1)]);
    expect(segs.map((s) => [s.id, s.turnIndex])).toEqual([
      ["t1", 0],
      ["t2", 1],
      ["t2#1", 1],
      ["t2#2", 1],
      ["t3", 2],
    ]);
  });

  test("an unchanged turn keeps its segment objects", () => {
    const t = turn("t1", 2 * S + 1);
    const first = turnSegments([t]);
    const second = turnSegments([t], first);
    expect(second[0]).toBe(first[0]);
    expect(second[1]).toBe(first[1]);
    expect(second[2]).toBe(first[2]);
  });

  test("a changed turn object gets fresh segments", () => {
    const first = turnSegments([turn("t1", 1)]);
    const second = turnSegments([turn("t1", 1)], first);
    expect(second[0]).not.toBe(first[0]);
  });

  test("a different mode never reuses the estimate-carrying segment object", () => {
    const t = turn("t1", 1);
    const plain = turnSegments([t], undefined, () => "plain");
    const grouped = turnSegments([t], plain, () => "grouped");
    expect(plain[0]!.mode).toBe("plain");
    expect(grouped[0]!.mode).toBe("grouped");
    expect(grouped[0]).not.toBe(plain[0]);
    const again = turnSegments([t], grouped, () => "grouped");
    expect(again[0]).toBe(grouped[0]);
  });

  test("a live turn crossing a boundary adds a row and unlasts the previous last", () => {
    const t = turn("t1", S);
    const first = turnSegments([t]);
    expect(first.at(-1)!.last).toBe(true);
    const grown = { ...t, assistant: [...t.assistant, { content: [{ type: "text" as const, text: `m${S}` }] }] };
    const second = turnSegments([grown], first);
    expect(second.length).toBe(2);
    expect(second[0]).toMatchObject({ id: "t1", last: false, msgTo: S });
    expect(second[0]).not.toBe(first[0]);
    expect(second[1]).toMatchObject({ id: "t1#1", last: true, msgFrom: S, msgTo: S + 1 });
  });
});

describe("how tall a row is expected to be", () => {
  const text = (n: number) => [{ type: "text" as const, text: "x".repeat(n) }];

  test("a turn's own block is counted once, on its first segment", () => {
    // The user message and the turn's padding live on the first segment only.
    // A continuation is messages alone, so it must not carry them again.
    const t = { turn_id: "t1", assistant: [{ content: text(100) }], tool_calls: [] } as unknown as Turn;
    const segs = turnSegments([{ ...t, assistant: Array.from({ length: 2 * S }, () => ({ content: text(100) })) } as unknown as Turn]);
    const first = estimateSegmentHeight(segs[0]!);
    const second = estimateSegmentHeight(segs[1]!);
    expect(first).toBe(TURN_BASE + S * 100 * MESSAGE_CHARS);
    expect(second).toBe(S * 100 * MESSAGE_CHARS);
    expect(first - second).toBe(TURN_BASE);
  });

  test("a tool call adds its own row", () => {
    const t = {
      turn_id: "t1",
      assistant: [{ msg_id: "m0", content: text(100) }],
      tool_calls: [{ call_id: "c0", tool: "bash", input: {}, status: "ok", msg_id: "m0" }],
    } as unknown as Turn;
    const seg = turnSegments([t])[0]!;
    expect(estimateSegmentHeight(seg)).toBe(TURN_BASE + 100 * MESSAGE_CHARS + TOOL_ROW);
  });

  test("rows are not all one size", () => {
    const short = { turn_id: "t1", assistant: [{ content: text(200) }], tool_calls: [] } as unknown as Turn;
    const long = {
      turn_id: "t2",
      assistant: Array.from({ length: S }, () => ({ content: text(800) })),
      tool_calls: [],
    } as unknown as Turn;
    const a = estimateSegmentHeight(turnSegments([short])[0]!);
    const b = estimateSegmentHeight(turnSegments([long])[0]!);
    expect(b).toBeGreaterThan(a * 4);
  });

  test("a foldable quiet activity run estimates as one header row", () => {
    const assistant = Array.from({ length: 4 }, (_, i) => ({
      msg_id: `m${i}`,
      content: [{ type: "thinking" as const, text: "x".repeat(1_000) }],
    }));
    const t = {
      turn_id: "t1",
      assistant,
      tool_calls: assistant.map((m, i) => ({
        call_id: `c${i}`,
        tool: "bash",
        input: {},
        status: "ok",
        msg_id: m.msg_id,
      })),
    } as unknown as Turn;
    const grouped = turnSegments([t], undefined, () => "grouped")[0]!;
    const plain = turnSegments([t], undefined, () => "plain")[0]!;
    expect(estimateSegmentHeight(grouped)).toBe(TURN_BASE + ACTIVITY_ROW);
    expect(estimateSegmentHeight(plain)).toBe(TURN_BASE + 4 * 1_000 * MESSAGE_CHARS + 4 * TOOL_ROW);
  });

  test("a failed activity run estimates expanded, not as one header row", () => {
    const assistant = Array.from({ length: 4 }, (_, i) => ({
      msg_id: `m${i}`,
      content: [{ type: "thinking" as const, text: "x".repeat(1_000) }],
    }));
    const t = {
      turn_id: "t1",
      assistant,
      tool_calls: assistant.map((m, i) => ({
        call_id: `c${i}`,
        tool: "bash",
        input: {},
        status: i === 2 ? ("error" as const) : ("ok" as const),
        msg_id: m.msg_id,
      })),
    } as unknown as Turn;
    const grouped = turnSegments([t], undefined, () => "grouped")[0]!;
    expect(estimateSegmentHeight(grouped)).toBe(
      TURN_BASE + 4 * 1_000 * MESSAGE_CHARS + 4 * TOOL_ROW,
    );
  });

  test("a run whose child needs attention estimates expanded while the resolver says so", () => {
    const assistant = Array.from({ length: 4 }, (_, i) => ({
      msg_id: `m${i}`,
      content: [{ type: "thinking" as const, text: "x".repeat(1_000) }],
    }));
    const t = {
      turn_id: "t1",
      assistant,
      tool_calls: assistant.map((m, i) => ({
        call_id: `c${i}`,
        tool: i === 1 ? "task" : "bash",
        input: {},
        status: "ok" as const,
        msg_id: m.msg_id,
        ...(i === 1 ? { child_session_id: "child-1" } : {}),
      })),
    } as unknown as Turn;
    const groups = (attention: boolean) =>
      turnSegments([t], undefined, () => "grouped", (id) => attention && id === "child-1");
    expect(estimateSegmentHeight(groups(true)[0]!)).toBe(
      TURN_BASE + 4 * 1_000 * MESSAGE_CHARS + 4 * TOOL_ROW,
    );
    expect(estimateSegmentHeight(groups(false)[0]!)).toBe(TURN_BASE + ACTIVITY_ROW);
  });

  test("a small activity run estimates one compact row per entry", () => {
    const t = {
      turn_id: "t1",
      assistant: [{ msg_id: "m0", content: [{ type: "thinking" as const, text: "x".repeat(500) }] }],
      tool_calls: [{ call_id: "c0", tool: "bash", input: {}, status: "ok", msg_id: "m0" }],
    } as unknown as Turn;
    const seg = turnSegments([t], undefined, () => "grouped")[0]!;
    expect(estimateSegmentHeight(seg)).toBe(TURN_BASE + 2 * ACTIVITY_ROW);
  });

  test("grouped prose and its own tools keep the ungrouped shape of their estimate", () => {
    const t = {
      turn_id: "t1",
      assistant: [
        { msg_id: "m0", content: [{ type: "thinking" as const, text: "quiet" }] },
        { msg_id: "m1", content: text(100) },
      ],
      tool_calls: [
        { call_id: "c0", tool: "bash", input: {}, status: "ok", msg_id: "m0" },
        { call_id: "c1", tool: "bash", input: {}, status: "ok", msg_id: "m1" },
      ],
    } as unknown as Turn;
    const seg = turnSegments([t], undefined, () => "grouped")[0]!;
    expect(estimateSegmentHeight(seg)).toBe(
      TURN_BASE + 2 * ACTIVITY_ROW + 100 * MESSAGE_CHARS + TOOL_ROW,
    );
  });

  test("grouped estimates stop at segment boundaries", () => {
    const assistant = Array.from({ length: 8 }, (_, i) => ({
      msg_id: `m${i}`,
      content: [{ type: "thinking" as const, text: "quiet" }],
    }));
    const t = {
      turn_id: "t1",
      assistant,
      tool_calls: assistant.map((m, i) => ({
        call_id: `c${i}`,
        tool: "bash",
        input: {},
        status: "ok",
        msg_id: m.msg_id,
      })),
    } as unknown as Turn;
    const segs = turnSegments([t], undefined, () => "grouped");
    expect(segs.length).toBe(2);
    expect(estimateSegmentHeight(segs[0]!)).toBe(TURN_BASE + ACTIVITY_ROW);
    expect(estimateSegmentHeight(segs[1]!)).toBe(ACTIVITY_ROW);
  });
});
