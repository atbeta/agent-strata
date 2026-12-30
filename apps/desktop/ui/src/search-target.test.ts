import { describe, expect, test } from "bun:test";
import type { GlobalSearchHit, Turn } from "./api";
import { clearSearchTarget, locateHit, requestSearchTarget, searchTarget, searchTerms } from "./search-target";

const hit: GlobalSearchHit = {
  event_id: "event-8", seq: 8, message_id: "m7", ts: "", type: "turn.assistant",
  turn_id: "turn", call_id: null, snippet: "a \u0001needle\u0002",
};
const turn: Turn = {
  turn_id: "turn",
  assistant: Array.from({ length: 13 }, (_, i) => ({
    msg_id: "m" + i, seq: i + 1, content: [{ type: "thinking", text: "needle" }],
  })),
  tool_calls: [
    { call_id: "one", msg_id: "m7", tool: "read", input: {}, status: "ok" },
    { call_id: "two", msg_id: "m7", tool: "read", input: {}, status: "ok" },
    { call_id: "loose", tool: "shell", input: {}, status: "ok" },
  ],
};

describe("a transcript hit handed to a session", () => {
  test("a newer request replaces the earlier event and can be consumed once", () => {
    requestSearchTarget("opencode:a", "first", hit);
    requestSearchTarget("opencode:b", "second", { ...hit, event_id: "new" });
    expect(searchTarget()).toMatchObject({ sessionId: "opencode:b", query: "second", hit: { event_id: "new" } });
    clearSearchTarget();
    expect(searchTarget()).toBeUndefined();
  });

  test("a later message can replace an earlier snapshot without changing its destination", () => {
    const terms = searchTerms(hit, "two words");
    expect(locateHit([turn], { ...hit, seq: 1 }, terms)).toMatchObject({
      rowId: "turn#1", index: 7, thought: "m7:0",
    });
    expect(locateHit([turn], { ...hit, message_id: null }, terms)).toMatchObject({ index: 7 });
    expect(locateHit([turn], { ...hit, message_id: "gone" }, terms)).toBeUndefined();
    expect(locateHit([], hit, terms)).toBeUndefined();
  });

  test("tool output without a turn follows the call into its group or the final segment", () => {
    const output = { ...hit, type: "tool.result", turn_id: null, message_id: null };
    expect(locateHit([turn], { ...output, call_id: "two" }, [])).toMatchObject({
      rowId: "turn#1", run: "one", call: "two", output: true,
    });
    expect(locateHit([turn], { ...output, call_id: "loose" }, [])?.rowId).toBe("turn#2");
  });

  test("locates an unattributed tool call placed ahead of a later message", () => {
    const earlier = "msg_27614e67e0016N2wRI0CymPylr";
    const finalMsg = "msg_276151ff6001z6VHuejGGFs5Gc";
    const t: Turn = {
      turn_id: "t-order",
      assistant: [{ msg_id: finalMsg, seq: 2, content: [{ type: "text", text: "done" }] }],
      tool_calls: [{ call_id: "c-early", msg_id: earlier, tool: "bash", input: {}, status: "ok" }],
    };
    const out: GlobalSearchHit = {
      event_id: "e2",
      seq: 3,
      message_id: null,
      ts: "",
      type: "tool.result",
      turn_id: "t-order",
      call_id: "c-early",
      snippet: "ok",
    };
    expect(locateHit([t], out, [])).toEqual({
      rowId: "t-order",
      kind: "tool",
      run: "c-early",
      call: "c-early",
      output: true,
    });
  });

  test("prefers visible text and full-query matches over partial thinking matches", () => {
    const mixed: Turn = {
      turn_id: "t-mixed",
      assistant: [
        {
          msg_id: "m0",
          seq: 2,
          content: [
            { type: "thinking", text: "checking foo first" },
            { type: "text", text: "here is foo bar in the answer" },
          ],
        },
      ],
      tool_calls: [],
    };
    const msgHit: GlobalSearchHit = {
      event_id: "e1",
      seq: 2,
      message_id: "m0",
      ts: "",
      type: "turn.assistant",
      turn_id: "t-mixed",
      call_id: null,
      snippet: "here is \u0001foo\u0002 \u0001bar\u0002",
    };
    const located = locateHit([mixed], msgHit, searchTerms(msgHit, "foo bar"));
    expect(located).toEqual({ rowId: "t-mixed", kind: "assistant", index: 0, thought: undefined });
  });
});
