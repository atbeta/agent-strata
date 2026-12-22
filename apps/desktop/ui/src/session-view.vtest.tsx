import { expect, test, vi } from "vitest";
import { createRoot, createSignal } from "solid-js";
import { emptySessionView, type Turn } from "@agent-strata/projector";
import type { SessionView, ViewTail } from "./api";
import { useSessionView } from "./session-view";
import { filesKeyOf, peekView, rememberView } from "./view-cache";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const turn = (id: string, text: string): Turn =>
  ({
    turn_id: id,
    user: [{ type: "text", text: `u-${id}` }],
    assistant: [{ msg_id: `m-${id}`, content: [{ type: "text", text }] }],
    tool_calls: [],
  }) as Turn;

const cachedView = (id: string, texts: string[], busy: boolean) => {
  const view = emptySessionView(id, "opencode");
  view.busy = busy;
  view.turns = texts.map((text, i) => turn(`${id}-t${i}`, text));
  return view;
};

const tailOf = (view: ReturnType<typeof cachedView>): ViewTail => ({
  ...view,
  turn_offset: 0,
  prev_turn_id: null,
  files_key: filesKeyOf(view),
  files_changed: view.files_changed,
});

const assistantTextAt = (view: SessionView | undefined, index: number) =>
  (view?.turns[index]?.assistant[0] as { content?: Array<{ text?: string }> } | undefined)?.content?.[0]?.text;

async function waitFor(check: () => boolean, timeout = 1000) {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeout) throw new Error("timed out waiting for the view refresh");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test("an empty session does not mount in the importing state", () => {
  vi.stubGlobal("fetch", async () => Response.json({ turns: [] }));
  const dispose = createRoot((dispose) => {
    const view = useSessionView(
      { id: "opencode:ses_empty" },
      { replayPos: () => null, generating: () => false },
    );
    expect(view.importing()).toBe(false);
    return dispose;
  });
  dispose();
  vi.unstubAllGlobals();
});

test("a warm switch does not wait behind the previous session's tail", async () => {
  const staleA = cachedView("A", ["a0", "a1", "a2"], true);
  const staleB = cachedView("B", ["b0", "b1", "b2"], true);
  rememberView("A", staleA, filesKeyOf(staleA));
  rememberView("B", staleB, filesKeyOf(staleB));
  const tailA = deferred<ViewTail>();
  const tailB = deferred<ViewTail>();
  const requests: string[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const url = String(input);
    requests.push(url);
    const body = url.includes("/sessions/A/view")
      ? tailA.promise
      : url.includes("/sessions/B/view")
        ? tailB.promise
        : Promise.resolve({} as ViewTail);
    return Response.json(await body);
  });
  const [id, setId] = createSignal("A");
  let view!: ReturnType<typeof useSessionView>;
  const dispose = createRoot((dispose) => {
    view = useSessionView(
      {
        get id() {
          return id();
        },
      },
      { replayPos: () => null, generating: () => false },
    );
    return dispose;
  });

  try {
    await waitFor(() => requests.some((url) => url.includes("/sessions/A/view")));
    setId("B");
    view.resetView("B");
    // B's check must go out while A's tail is still unanswered.
    await waitFor(() => requests.some((url) => url.includes("/sessions/B/view")));
    tailB.resolve(tailOf(cachedView("B", ["b0", "b1-new", "b2-new"], false)));
    await waitFor(() => view.displayed()?.busy === false);
    expect(view.displayed()?.session_id).toBe("B");
    expect(view.displayed()?.turns.map((t) => t.turn_id)).toEqual(["B-t0", "B-t1", "B-t2"]);

    // The old session's late answer must not touch the one now on screen.
    tailA.resolve(tailOf(cachedView("A", ["a0", "a1-new", "a2-new"], false)));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(view.displayed()?.session_id).toBe("B");
    expect(view.displayed()?.busy).toBe(false);
    expect(peekView("B")?.view.turns.map((t) => t.turn_id)).toEqual(["B-t0", "B-t1", "B-t2"]);
  } finally {
    dispose();
    vi.unstubAllGlobals();
  }
});

test("an earlier visit's late tail cannot overwrite the session after switching back", async () => {
  const staleA = cachedView("A", ["a0", "a1", "a2"], true);
  const staleB = cachedView("B", ["b0", "b1", "b2"], true);
  rememberView("A", staleA, filesKeyOf(staleA));
  rememberView("B", staleB, filesKeyOf(staleB));
  const tails: Record<"A" | "B", Array<{ promise: Promise<ViewTail>; resolve: (value: ViewTail) => void }>> = {
    A: [],
    B: [],
  };
  vi.stubGlobal("fetch", (input: RequestInfo | URL) => {
    const url = String(input);
    const who = url.includes("/sessions/A/view") ? "A" : url.includes("/sessions/B/view") ? "B" : undefined;
    if (!who) return Promise.resolve(Response.json({}));
    const pending = deferred<ViewTail>();
    tails[who].push(pending);
    return pending.promise.then((body) => Response.json(body));
  });
  const [id, setId] = createSignal("A");
  let view!: ReturnType<typeof useSessionView>;
  const dispose = createRoot((dispose) => {
    view = useSessionView(
      {
        get id() {
          return id();
        },
      },
      { replayPos: () => null, generating: () => false },
    );
    return dispose;
  });

  try {
    await waitFor(() => tails.A.length === 1);
    setId("B");
    view.resetView("B");
    await waitFor(() => tails.B.length === 1);
    tails.B[0]!.resolve(tailOf(cachedView("B", ["b0", "b1-new", "b2-new"], false)));
    await waitFor(() => view.displayed()?.session_id === "B" && view.displayed()?.busy === false);

    setId("A");
    view.resetView("A");
    await waitFor(() => tails.A.length === 2);
    tails.A[1]!.resolve(tailOf(cachedView("A", ["a0", "a1-newest", "a2-newest"], false)));
    await waitFor(() => view.displayed()?.session_id === "A" && assistantTextAt(view.displayed(), 1) === "a1-newest");

    // The first visit's answer finally lands. The epoch and the loader's
    // ownership both see it belongs to a refresh that is no longer current.
    tails.A[0]!.resolve(tailOf(cachedView("A", ["a0", "a1-old", "a2-old"], true)));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(view.displayed()?.session_id).toBe("A");
    expect(view.displayed()?.busy).toBe(false);
    expect(assistantTextAt(view.displayed(), 1)).toBe("a1-newest");
    expect(peekView("A")?.view.busy).toBe(false);
  } finally {
    dispose();
    vi.unstubAllGlobals();
  }
});
