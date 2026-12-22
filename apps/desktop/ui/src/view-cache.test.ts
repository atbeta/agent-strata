import { describe, expect, test } from "bun:test";
import type { SessionView, ViewTail } from "./api";
import { createViewCache, filesKeyOf, outlineIsPartial, tailMatches, viewFromTail } from "./view-cache";

const view = (turns: string[]): SessionView => ({
  session_id: "s",
  backend: "opencode",
  status: "active",
  busy: false,
  orphans: [],
  pending_questions: [],
  turns: turns.map((turn_id) => ({
    turn_id,
    user: [{ type: "text", text: turn_id }],
    assistant: [],
    tool_calls: [],
  })),
  pending_permissions: [],
  files_changed: [],
  totals: {
    input: 0,
    output: 0,
    cost_usd: 0,
    tool_calls: 0,
    cache_read: 0,
    cache_write: 0,
    reasoning: 0,
    tool_errors: 0,
    permissions_denied: 0,
  },
});

const tailOf = (v: SessionView, n = 1): ViewTail => {
  const offset = Math.max(0, v.turns.length - n);
  const { files_changed, ...rest } = v;
  return {
    ...rest,
    turns: v.turns.slice(offset),
    turn_offset: offset,
    prev_turn_id: offset > 0 ? v.turns[offset - 1]!.turn_id : null,
    files_key: filesKeyOf(v),
    files_changed,
  };
};

describe("reader view cache", () => {
  test("keeps the newest full views and hands back the same object", () => {
    const cache = createViewCache(2);
    const first = view(["a"]);
    const second = view(["b"]);
    const third = view(["c"]);
    cache.remember("1", first, "0:0");
    cache.remember("2", second);
    cache.remember("3", third);
    expect(cache.peek("1")).toBeUndefined();
    expect(cache.peek("2")?.view).toBe(second);
    expect(cache.peek("3")?.view).toBe(third);
    cache.remember("2", second);
    cache.remember("4", view(["d"]));
    expect(cache.peek("3")).toBeUndefined();
    expect(cache.peek("2")?.filesKey).toBeUndefined();
  });

  test("a view pinned by a pane on screen is not evicted to make room", () => {
    const cache = createViewCache(1, 1);
    const shown = view(["a", "b"]);
    cache.pin("shown", true);
    cache.remember("shown", shown);
    cache.remember("other", view(["c"]));
    expect(cache.peek("shown")?.view).toBe(shown);
    cache.pin("shown", false);
    cache.remember("other", view(["c"]));
    expect(cache.peek("shown")).toBeUndefined();
  });

  test("a later remember keeps the files key it already had", () => {
    const cache = createViewCache(2);
    const held = view(["a"]);
    cache.remember("1", held, "1:2");
    cache.remember("1", held);
    expect(cache.peek("1")).toEqual({ view: held, filesKey: "1:2" });
  });

  test("a lookup does not count as a visit, and an update waits for the view it read", () => {
    const cache = createViewCache(2);
    const first = view(["a"]);
    const second = view(["b"]);
    const newer = view(["c"]);
    cache.remember("1", first, "1:0");
    cache.remember("2", second, "2:0");

    expect(cache.lookup("1")).toEqual({ view: first, filesKey: "1:0" });
    cache.remember("3", newer);
    expect(cache.lookup("1")).toBeUndefined();

    cache.remember("2", second, "2:0");
    expect(cache.update("2", first, newer, "2:1")).toBe(false);
    expect(cache.update("2", second, newer, "2:1")).toBe(true);
    expect(cache.lookup("2")).toEqual({ view: newer, filesKey: "2:1" });
  });

  test("a pinned entry cannot be forgotten, and a stale expected view cannot drop a newer one", () => {
    const cache = createViewCache(2);
    const held = view(["a"]);
    const moved = view(["b"]);
    cache.pin("1", true);
    cache.remember("1", held);
    cache.remember("2", held);

    expect(cache.forget("1", held)).toBe(false);
    expect(cache.lookup("1")?.view).toBe(held);

    cache.remember("2", moved);
    expect(cache.forget("2", held)).toBe(false);
    expect(cache.lookup("2")?.view).toBe(moved);
    expect(cache.forget("2", moved)).toBe(true);
    expect(cache.lookup("2")).toBeUndefined();
  });

  test("a tail is a preview, not a full transcript", () => {
    const preview = viewFromTail(tailOf(view(["a", "b"]), 1));
    expect(preview.turns.map((t) => t.turn_id)).toEqual(["b"]);
    expect("turn_offset" in preview).toBe(false);
    expect(preview.files_changed).toEqual([]);
  });

  test("the last few turns are not the prompt rail, and a short session is", () => {
    const preview = viewFromTail(tailOf(view(["a", "b", "c", "d"]), 3));
    expect(preview.turns.map((t) => t.turn_id)).toEqual(["b", "c", "d"]);
    expect(outlineIsPartial(preview)).toBe(true);
    // A streaming update copies the view. The copy is still the same short tail.
    expect(outlineIsPartial({ ...preview, busy: true })).toBe(true);
    expect(outlineIsPartial(viewFromTail(tailOf(view(["a", "b"]), 3)))).toBe(false);
    expect(outlineIsPartial(view(["a", "b", "c", "d"]))).toBe(false);
  });

  test("an unchanged tail matches and a moved one does not", () => {
    const held = view(["a", "b"]);
    expect(tailMatches(held, tailOf(held))).toBe(true);
    const edited = structuredClone(held);
    edited.turns[1]!.user = [{ type: "text", text: "changed" }];
    expect(tailMatches(held, tailOf(edited))).toBe(false);
    const longer = view(["a", "b", "c"]);
    expect(tailMatches(held, tailOf(longer))).toBe(false);
    const met = structuredClone(held);
    met.goal = "ship it";
    met.goal_met = true;
    expect(tailMatches(held, tailOf(met))).toBe(false);
    const heldGoal = structuredClone(held);
    heldGoal.goal = "ship it";
    const paused = structuredClone(heldGoal);
    paused.goal_paused = true;
    expect(tailMatches(heldGoal, tailOf(paused))).toBe(false);
  });
});
