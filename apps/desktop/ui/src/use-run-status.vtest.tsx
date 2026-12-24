import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { batch, createRoot, createSignal, type Accessor } from "solid-js";
import { useRunStatus } from "./use-run-status";
import { noteFrame, resetActivityClock, runStartOf } from "./activity-clock";
import { saveRunStatusMode } from "./run-status-pref";
import type { SessionView } from "./api";
import type { RunStatus } from "./run-phase";

/**
 * The two things about the status line that only exist once a pane is watching
 * a live session: the line must not redraw at the frame rate of the reply it
 * is watching, and a run's start must not be put back to "just now" by a view
 * swapping under it. Both are behaviour of the hook's own signals, so they are
 * mounted here rather than in `bun test`, where `solid-js` resolves to the SSR
 * build and nothing subscribes to anything.
 */

const NOW = 1_700_000_000_000;

function viewOf(over: Partial<SessionView> = {}): SessionView {
  return {
    session_id: "a",
    backend: "local",
    status: "active",
    busy: true,
    turns: [],
    orphans: [],
    pending_permissions: [],
    pending_questions: [],
    ...over,
  } as SessionView;
}

function pane(
  initial: { view?: SessionView; generating?: boolean; loading?: boolean; working?: string } = {},
) {
  const [view, setView] = createSignal<SessionView | undefined>(initial.view ?? viewOf());
  const [generating, setGenerating] = createSignal(initial.generating ?? true);
  const [loading, setLoading] = createSignal(initial.loading ?? false);
  const marks = () => ({ working: initial.working, queued: new Set<string>() });
  let status: Accessor<RunStatus | undefined> | undefined;
  const dispose = createRoot((d) => {
    status = useRunStatus({ id: () => "a", view, loading, generating, marks });
    return d;
  });
  return {
    status: () => status!(),
    setView,
    setGenerating,
    setLoading,
    dispose,
  };
}

beforeEach(() => {
  resetActivityClock();
  localStorage.clear();
});

/**
 * Mount a pane that watches the session stand idle and then sees the run
 * begin. The transition is the only honest start of the run's clock: a pane
 * created inside a run that is already going never saw it start, and stamping
 * "now" there is what used to reset the wait on every cold open.
 */
function paneWatchingRunStart(
  initial: { view?: SessionView; generating?: boolean; loading?: boolean; working?: string } = {},
) {
  const p = pane({ view: viewOf({ busy: false }), generating: false });
  batch(() => {
    p.setGenerating(initial.generating ?? true);
    p.setView(initial.view ?? viewOf());
  });
  if (initial.loading !== undefined) p.setLoading(initial.loading);
  return p;
}

afterEach(() => {
  vi.useRealTimers();
});

test("a status the bar keeps showing does not redraw its object on every view update", () => {
  const firstView = viewOf({ retry: { attempt: 2, message: "rate limit" } });
  const p = pane({ view: firstView });
  const first = p.status();
  expect(first?.phase.kind).toBe("retry");
  for (let i = 0; i < 20; i += 1) {
    p.setView({ ...firstView, turns: [{ ...viewOf().turns[0] }] } as SessionView);
  }
  expect(p.status()).toBe(first);
  p.dispose();
});

test("a view swapping under a live run does not restart the silence", () => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  saveRunStatusMode("always");
  const p = paneWatchingRunStart();
  // Nothing has arrived for half a minute: the silence is past the threshold.
  vi.setSystemTime(NOW + 30_000);
  vi.advanceTimersByTime(1_000);
  const beforeSwap = p.status()!.phase.quietMs!;
  expect(beforeSwap).toBeGreaterThanOrEqual(30_000);
  // A refresh swaps the view under the run, and the next one is still in
  // flight. Neither may put the run's start back to "just now": the silence
  // has been thirty seconds long and it still is.
  p.setView(viewOf());
  p.setLoading(true);
  vi.advanceTimersByTime(1_000);
  p.setLoading(false);
  p.setView(viewOf());
  vi.advanceTimersByTime(1_000);
  expect(p.status()?.phase.kind).toBe("awaiting");
  expect(p.status()?.phase.quietMs).toBeGreaterThanOrEqual(beforeSwap);
  p.dispose();
});

test("what the run has put on screen decides the calm working label", () => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  saveRunStatusMode("always");
  // A prompt that has not been answered: nothing of the agent's is on screen,
  // so the line keeps saying it is waiting for a response.
  const unanswered = paneWatchingRunStart({ view: viewOf({ turns: [{ turn_id: "t1", user: [{ type: "text", text: "hi" }], assistant: [], tool_calls: [] }] }) });
  // The same session once the agent has written something.
  const answered = paneWatchingRunStart({
    view: viewOf({
      turns: [
        {
          turn_id: "t1",
          user: [{ type: "text", text: "hi" }],
          assistant: [{ content: [{ type: "text", text: "done" }] }],
          tool_calls: [],
        },
      ],
    }),
  });
  vi.setSystemTime(NOW + 30_000);
  vi.advanceTimersByTime(1_000);
  expect(unanswered.status()?.phase.kind).toBe("awaiting");
  expect(answered.status()?.phase.kind).toBe("working");
  expect(unanswered.status()?.phase.tone).not.toBe("danger");
  expect(answered.status()?.phase.tone).not.toBe("pending");
  unanswered.dispose();
  answered.dispose();
});

test("the last finished turn is not output of the run that just started", () => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  saveRunStatusMode("always");
  const finished = {
    turn_id: "done",
    user: [{ type: "text", text: "earlier" }],
    assistant: [{ content: [{ type: "text", text: "earlier answer" }] }],
    tool_calls: [],
  };
  const previousOnly = paneWatchingRunStart({
    view: viewOf({ turns: [finished], settled_turn_id: "done" } as Partial<SessionView>),
  });
  const newTurn = paneWatchingRunStart({
    view: viewOf({
      turns: [
        finished,
        {
          turn_id: "new",
          user: [{ type: "text", text: "next" }],
          assistant: [{ content: [{ type: "text", text: "answering" }] }],
          tool_calls: [],
        },
      ],
      settled_turn_id: "done",
    } as Partial<SessionView>),
  });
  vi.setSystemTime(NOW + 30_000);
  vi.advanceTimersByTime(1_000);
  expect(previousOnly.status()?.phase.kind).toBe("awaiting");
  expect(previousOnly.status()?.phase.label).toBe("run.phase.awaiting");
  expect(newTurn.status()?.phase.kind).toBe("working");
  previousOnly.dispose();
  newTurn.dispose();
});

test("a view still in flight cannot end a run, and a new run inherits nothing", () => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  saveRunStatusMode("always");
  const p = paneWatchingRunStart();
  // Thirty seconds of nothing: the silence is past the threshold, and the run's
  // start is the only clock behind that.
  vi.setSystemTime(NOW + 30_000);
  vi.advanceTimersByTime(1_000);
  expect(p.status()?.phase.quietMs).toBeGreaterThanOrEqual(30_000);
  // A refresh is in flight, and the view it has not replaced yet is one this
  // pane can no longer call a run: the composer's handover has run out and the
  // stale view says the session is idle. A view in flight settles nothing, so
  // the clock stays where it was.
  p.setLoading(true);
  p.setGenerating(false);
  p.setView(viewOf({ busy: false }));
  vi.advanceTimersByTime(1_000);
  // The view that lands says the run is still on. Had the in-flight view been
  // allowed to end it, the start would have been marked here and the silence
  // would read as a fresh wait rather than as the half minute it is.
  batch(() => {
    p.setView(viewOf({ busy: true }));
    p.setLoading(false);
  });
  vi.advanceTimersByTime(1_000);
  expect(p.status()?.phase.quietMs).toBeGreaterThanOrEqual(31_000);
  // The run ends, and nothing calls it a run any more.
  batch(() => {
    p.setGenerating(false);
    p.setView(viewOf({ busy: false }));
  });
  vi.advanceTimersByTime(1_000);
  expect(p.status()).toBeUndefined();
  // Five minutes later a new run starts and says nothing at all. It is a fresh
  // wait — not the old run's silence, which would read as a stall on the first
  // tick and blame the backend for a run that has not had its chance yet.
  vi.setSystemTime(NOW + 5 * 60_000);
  batch(() => {
    p.setGenerating(true);
    p.setView(viewOf({ busy: true }));
  });
  vi.advanceTimersByTime(1_000);
  expect(p.status()?.phase.kind).toBe("awaiting");
  p.dispose();
});

test("a replay draws no status line", () => {
  saveRunStatusMode("always");
  const [enabled, setEnabled] = createSignal(false);
  const [view, setView] = createSignal<SessionView | undefined>(viewOf());
  const generating = () => true;
  const loading = () => false;
  const marks = () => ({ working: undefined, queued: new Set<string>() });
  let status: Accessor<RunStatus | undefined> | undefined;
  const dispose = createRoot((d) => {
    status = useRunStatus({ id: () => "a", view, loading, generating, marks, enabled });
    return d;
  });
  // The replayed view is still busy — the idle event is later than this seq —
  // and that used to put 「等待响应」 under a transcript that is not running.
  expect(status!()).toBeUndefined();
  setView(viewOf());
  expect(status!()).toBeUndefined();
  setEnabled(true);
  expect(status!()?.phase.kind).toBe("awaiting");
  dispose();
});

test("a view for another session draws nothing", () => {
  saveRunStatusMode("always");
  // A resource keeps the previous session until the next fetch resolves, and
  // the route changes first. A line drawn from that view would be a statement
  // about the wrong conversation.
  const p = pane({ view: viewOf({ session_id: "b", busy: true }) });
  expect(p.status()).toBeUndefined();
  p.dispose();
});

test("leaving the session and coming back does not restart the wait", () => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  saveRunStatusMode("always");
  // The run begins under the first pane's nose: the clock starts honestly.
  const first = paneWatchingRunStart();
  vi.setSystemTime(NOW + 25_000);
  vi.advanceTimersByTime(1_000);
  expect(first.status()?.phase.kind).toBe("awaiting");
  // The reader switches away — the pane is gone — and comes back half a
  // minute later. The new pane arrives inside a run already going: it never
  // saw the start, so it must not stamp one. The wait is the session's, and
  // it is still the same wait — past the stall threshold now, not back at
  // zero counting the seconds since the reader returned.
  first.dispose();
  vi.setSystemTime(NOW + 55_000);
  const back = pane();
  vi.advanceTimersByTime(1_000);
  expect(back.status()?.phase.kind).toBe("awaiting");
  expect(back.status()?.phase.quietMs).toBeGreaterThanOrEqual(55_000);
  back.dispose();
});

test("a cold open into a run already going has no clock of its own", () => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  saveRunStatusMode("always");
  // Nothing was ever watched going idle, nothing arrived on the stream: the
  // honest answer is a wait with no figure, not one invented at mount time.
  const p = pane();
  vi.setSystemTime(NOW + 30_000);
  vi.advanceTimersByTime(1_000);
  const phase = p.status()?.phase;
  expect(phase?.kind).toBe("awaiting");
  expect(phase?.quietMs).toBeUndefined();
  p.dispose();
});

test("an idle observation from before a session switch does not stamp a returning run", () => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  saveRunStatusMode("always");
  const [id, setId] = createSignal("a");
  const [view, setView] = createSignal<SessionView | undefined>(viewOf({ session_id: "a", busy: false }));
  const [generating, setGenerating] = createSignal(false);
  const loading = () => false;
  const marks = () => ({ queued: new Set<string>() });
  let dispose!: () => void;
  createRoot((d) => {
    useRunStatus({ id, view, loading, generating, marks });
    dispose = d;
  });
  // This pane sees A idle, then leaves for B.
  batch(() => {
    setId("b");
    setView(viewOf({ session_id: "b", busy: false }));
  });
  // A starts a new run while the pane is away; returning mid-run must not
  // invent a fresh start for it.
  vi.setSystemTime(NOW + 10_000);
  batch(() => {
    setId("a");
    setView(viewOf({ session_id: "a", busy: true }));
    setGenerating(true);
  });
  expect(runStartOf("a")).toBeUndefined();
  dispose();
});

test("a run that ends while the pane is away drops its start so a later run is not blamed for it", () => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  saveRunStatusMode("always");
  const first = paneWatchingRunStart();
  expect(runStartOf("a")).toBe(NOW);
  first.dispose();
  // The first run finishes in the background while another session is open.
  vi.setSystemTime(NOW + 10_000);
  noteFrame({ session_id: "a", type: "session.status", data: { state: "idle" } }, NOW + 10_000);
  expect(runStartOf("a")).toBeUndefined();
  // Five minutes later, a new run starts without this pane watching it begin.
  vi.setSystemTime(NOW + 5 * 60_000);
  noteFrame({ session_id: "a", type: "session.status", data: { state: "busy" } }, NOW + 5 * 60_000);
  const back = pane();
  vi.advanceTimersByTime(1_000);
  expect(back.status()?.phase.kind).toBe("awaiting");
  expect(runStartOf("a")).toBeUndefined();
  expect(back.status()?.phase.quietMs ?? 0).toBeLessThan(5_000);
  back.dispose();
});

test("default alerts mode hides routine phases, while always mode stays mounted across thinking and tool updates", () => {
  localStorage.clear();
  const [view, setView] = createSignal<SessionView | undefined>(viewOf({
    turns: [{ turn_id: "t1", assistant: [{ partial: true, content: [{ type: "thinking", text: "thinking hard" }] }], tool_calls: [] }],
  }));
  let status: Accessor<RunStatus | undefined> | undefined;
  const dispose = createRoot((d) => {
    status = useRunStatus({
      id: () => "a",
      view,
      loading: () => false,
      generating: () => true,
      marks: () => ({ working: "t1", queued: new Set<string>() }),
    });
    return d;
  });
  const read = () => status!();
  expect(read()).toBeUndefined();

  saveRunStatusMode("always");
  expect(read()?.phase.kind).toBe("thinking");
  const steady = read();
  for (let i = 0; i < 20; i += 1) {
    setView(viewOf({
      turns: [{ turn_id: "t1", assistant: [{ partial: true, content: [{ type: "thinking", text: `thinking hard ${i}` }] }], tool_calls: [] }],
    }));
  }
  expect(read()).toBe(steady);

  setView(viewOf({
    turns: [{ turn_id: "t1", assistant: [], tool_calls: [{ call_id: "c1", tool: "bash", input: {}, status: "pending" }] }],
  }));
  expect(read()?.phase.kind).toBe("tool");

  saveRunStatusMode("alerts");
  expect(read()).toBeUndefined();
  saveRunStatusMode("off");
  expect(read()).toBeUndefined();
  dispose();
});

test("authoritative asks from /permissions mark needs-input even when view.pending_permissions is empty", () => {
  saveRunStatusMode("always");
  const [asks, setAsks] = createSignal({ count: 0, auth: false });
  let status: Accessor<RunStatus | undefined> | undefined;
  const dispose = createRoot((d) => {
    status = useRunStatus({
      id: () => "a",
      view: () => viewOf({ pending_permissions: [] }),
      loading: () => false,
      generating: () => true,
      marks: () => ({ queued: new Set<string>() }),
      asks,
    });
    return d;
  });
  const read = () => status!();
  expect(read()?.phase.kind).not.toBe("needs-input");
  setAsks({ count: 1, auth: true });
  expect(read()?.phase.kind).toBe("needs-input");
  expect(read()?.phase.label).toBe("run.phase.needsAuth");
  setAsks({ count: 1, auth: false });
  expect(read()?.phase.label).toBe("run.phase.needsReply");
  setAsks({ count: 0, auth: false });
  expect(read()?.phase.kind).not.toBe("needs-input");
  dispose();
});

test("elapsed run timer keeps ticking every second even under continuous sub-second view updates", () => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  saveRunStatusMode("always");
  const [view, setView] = createSignal<SessionView | undefined>(viewOf({ busy: false }));
  const [asks, setAsks] = createSignal({ count: 0, auth: false });
  let status: Accessor<RunStatus | undefined> | undefined;
  const dispose = createRoot((d) => {
    status = useRunStatus({
      id: () => "a",
      view,
      loading: () => false,
      // Mirrors composer.generating(), which reads view().busy on every view update.
      generating: () => view()?.busy === true,
      marks: () => ({ working: "t1", queued: new Set<string>() }),
      asks,
    });
    return d;
  });

  // Transition idle -> busy so runStartedAt is recorded at NOW.
  setView(viewOf({
    busy: true,
    turns: [{ turn_id: "t1", assistant: [{ partial: true, content: [{ type: "text", text: "a" }] }], tool_calls: [] }],
  }));

  // Stream a new view object every 200ms (and refresh asks object identity) for
  // 5 seconds. Previously `runActive` was unmemoized, so every view update
  // cleared and restarted the 1s setInterval and froze the timer indefinitely.
  const seenSeconds: number[] = [];
  for (let step = 1; step <= 25; step += 1) {
    vi.advanceTimersByTime(200);
    setView(viewOf({
      busy: true,
      turns: [{ turn_id: "t1", assistant: [{ partial: true, content: [{ type: "text", text: `chunk ${step}` }] }], tool_calls: [] }],
    }));
    setAsks({ count: 0, auth: false });
    if (step % 5 === 0) {
      const ms = status!()?.phase.runMs;
      seenSeconds.push(ms === undefined ? -1 : Math.floor(ms / 1000));
    }
  }

  expect(seenSeconds).toEqual([1, 2, 3, 4, 5]);
  dispose();
});
