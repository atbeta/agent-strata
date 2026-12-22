import { describe, expect, test } from "bun:test";
import type { SessionView, ViewTail } from "./api";
import { createCachedViewRefresh } from "./cached-view-refresh";
import type { CachedView } from "./view-cache";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const view = (id: string, turns: string[], busy: boolean): SessionView => ({
  session_id: id,
  backend: "opencode",
  status: "active",
  busy,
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

const tailOf = (v: SessionView, turnOffset = 0): ViewTail => {
  const { files_changed, ...rest } = v;
  return {
    ...rest,
    turns: v.turns.slice(turnOffset),
    turn_offset: turnOffset,
    prev_turn_id: turnOffset > 0 ? v.turns[turnOffset - 1]!.turn_id : null,
    files_key: "2:1",
    files_changed,
  };
};

function store(initial?: Record<string, CachedView>) {
  const slots = new Map(Object.entries(initial ?? {}));
  const calls: string[] = [];
  return {
    slots,
    calls,
    lookup: (id: string) => slots.get(id),
    update: (id: string, expected: SessionView, next: SessionView, filesKey?: string) => {
      const current = slots.get(id);
      if (!current || current.view !== expected) return false;
      slots.set(id, { view: next, filesKey: filesKey ?? current.filesKey });
      calls.push(`update:${id}`);
      return true;
    },
    forget: (id: string, expected?: SessionView) => {
      const current = slots.get(id);
      if (!current || (expected && current.view !== expected)) return false;
      slots.delete(id);
      calls.push(`forget:${id}`);
      return true;
    },
  };
}

describe("background cached-view refresh", () => {
  test("a finished session's cached view is brought forward from its tail", async () => {
    const base = view("B", ["B-t0", "B-t1", "B-t2"], true);
    const s = store({ B: { view: base, filesKey: "1:0" } });
    const tail = tailOf(view("B", ["B-t0", "B-t1-new", "B-t2-new"], false));
    const seen: Array<[string, number, string | undefined]> = [];
    const refresh = createCachedViewRefresh({
      readTail: async (id, turns, filesKey) => {
        seen.push([id, turns, filesKey]);
        return tail;
      },
      lookup: s.lookup,
      update: s.update,
      forget: s.forget,
    });

    await refresh("B");

    expect(seen).toEqual([["B", 3, "1:0"]]);
    expect(s.slots.get("B")?.view.busy).toBe(false);
    expect(s.slots.get("B")?.view.turns[1]?.turn_id).toBe("B-t1-new");
    expect(s.slots.get("B")?.filesKey).toBe("2:1");
  });

  test("a cache entry replaced while its tail is in flight is left alone", async () => {
    const base = view("B", ["B-t0", "B-t1", "B-t2"], true);
    const s = store({ B: { view: base, filesKey: "1:0" } });
    const pending = deferred<ViewTail>();
    const refresh = createCachedViewRefresh({
      readTail: () => pending.promise,
      lookup: s.lookup,
      update: s.update,
      forget: s.forget,
    });
    const running = refresh("B");
    const newer = view("B", ["B-t0", "B-t1", "B-t2-new"], false);
    s.slots.set("B", { view: newer, filesKey: "3:0" });
    pending.resolve(tailOf(view("B", ["B-t0-new", "B-t1-new", "B-t2-new"], false)));

    await running;

    expect(s.slots.get("B")?.view).toBe(newer);
    expect(s.slots.get("B")?.filesKey).toBe("3:0");
    expect(s.calls).toEqual([]);
  });

  test("a files key changed in place while its tail is in flight is left alone", async () => {
    const base = view("B", ["B-t0", "B-t1", "B-t2"], true);
    const s = store({ B: { view: base, filesKey: "1:0" } });
    const pending = deferred<ViewTail>();
    const refresh = createCachedViewRefresh({
      readTail: () => pending.promise,
      lookup: s.lookup,
      update: s.update,
      forget: s.forget,
    });
    const running = refresh("B");
    s.slots.set("B", { view: base, filesKey: "9:9" });
    pending.resolve(tailOf(view("B", ["B-t0", "B-t1-new", "B-t2-new"], false)));

    await running;

    expect(s.slots.get("B")?.view).toBe(base);
    expect(s.slots.get("B")?.filesKey).toBe("9:9");
    expect(s.calls).toEqual([]);
  });

  test("a cached view too far behind to merge is dropped rather than painted stale", async () => {
    const base = view("B", ["B-t0", "B-t1", "B-t2"], true);
    const s = store({ B: { view: base, filesKey: "1:0" } });
    const staleTail: ViewTail = {
      ...tailOf(view("B", ["B-t0", "B-t1", "B-t2"], false)),
      turn_offset: 4,
      prev_turn_id: "older-turn",
    };
    const refresh = createCachedViewRefresh({
      readTail: async () => staleTail,
      lookup: s.lookup,
      update: s.update,
      forget: s.forget,
    });

    await refresh("B");

    expect(s.slots.has("B")).toBe(false);
    expect(s.calls).toEqual(["forget:B"]);
  });

  test("a session with no cached view does not read the service", async () => {
    const s = store();
    let reads = 0;
    const refresh = createCachedViewRefresh({
      readTail: async () => {
        reads += 1;
        return tailOf(view("B", ["B-t0"], false));
      },
      lookup: s.lookup,
      update: s.update,
      forget: s.forget,
    });

    await refresh("B");

    expect(reads).toBe(0);
  });
});
