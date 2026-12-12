import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { batch, createRoot, createSignal, type Accessor } from "solid-js";
import { useRunStatus } from "./use-run-status";
import { noteFrame, resetActivityClock } from "./activity-clock";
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

/** A turn the agent is still writing prose into. */
const writing = viewOf({
  turns: [
    {
      turn_id: "t1",
      assistant: [{ content: [{ type: "text", text: "hello" }], partial: true }],
      tool_calls: [],
    },
  ],
});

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

afterEach(() => {
  vi.useRealTimers();
});

test("a reply being written does not redraw the line", () => {
  saveRunStatusMode("always");
  const p = pane({ view: writing, working: "t1" });
  const first = p.status();
  expect(first?.phase.kind).toBe("streaming");
  // A streaming reply: a frame every few tens of milliseconds, and a view that
  // moves with it. None of that changes the three words on the line.
  for (let i = 0; i < 20; i += 1) {
    noteFrame({ session_id: "a", type: "turn.assistant" });
    p.setView({ ...writing, turns: [{ ...writing.turns[0]! }] });
  }
  expect(p.status()).toBe(first);
  p.dispose();
});

test("a view swapping under a live run does not restart the silence", () => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  saveRunStatusMode("silent");
  const p = pane();
  // Nothing has arrived for half a minute: the silence is past the threshold.
  vi.setSystemTime(NOW + 30_000);
  vi.advanceTimersByTime(1_000);
  expect(p.status()?.phase.kind).toBe("no-response");
  // A refresh swaps the view under the run, and the next one is still in
  // flight. Neither may put the run's start back to "just now": the silence
  // has been thirty seconds long and it still is.
  p.setView(viewOf());
  p.setLoading(true);
  vi.advanceTimersByTime(1_000);
  p.setLoading(false);
  p.setView(viewOf());
  vi.advanceTimersByTime(1_000);
  expect(p.status()?.phase.kind).toBe("no-response");
  p.dispose();
});

test("what the run has put on screen decides which silence it is", () => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  saveRunStatusMode("silent");
  // A prompt that has not been answered: nothing of the agent's is on screen,
  // so there is no output for "no new output" to be true of.
  const unanswered = pane({ view: viewOf({ turns: [{ turn_id: "t1", user: [{ type: "text", text: "hi" }], assistant: [], tool_calls: [] }] }) });
  // The same session once the agent has written something.
  const answered = pane({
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
  expect(unanswered.status()?.phase.kind).toBe("no-response");
  expect(answered.status()?.phase.kind).toBe("stalled");
  unanswered.dispose();
  answered.dispose();
});

test("the last finished turn is not output of the run that just started", () => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  saveRunStatusMode("silent");
  const finished = {
    turn_id: "done",
    user: [{ type: "text", text: "earlier" }],
    assistant: [{ content: [{ type: "text", text: "earlier answer" }] }],
    tool_calls: [],
  };
  const previousOnly = pane({
    view: viewOf({ turns: [finished], settled_turn_id: "done" } as Partial<SessionView>),
  });
  const newTurn = pane({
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
  expect(previousOnly.status()?.phase.kind).toBe("no-response");
  expect(previousOnly.status()?.phase.label).toBe("run.phase.awaiting");
  expect(newTurn.status()?.phase.kind).toBe("stalled");
  previousOnly.dispose();
  newTurn.dispose();
});

test("a view still in flight cannot end a run, and a new run inherits nothing", () => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  saveRunStatusMode("silent");
  const p = pane();
  // Thirty seconds of nothing: the silence is past the threshold, and the run's
  // start is the only clock behind that.
  vi.setSystemTime(NOW + 30_000);
  vi.advanceTimersByTime(1_000);
  expect(p.status()?.phase.kind).toBe("no-response");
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
  expect(p.status()?.phase.kind).toBe("no-response");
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
  saveRunStatusMode("silent");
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
  saveRunStatusMode("silent");
  // A resource keeps the previous session until the next fetch resolves, and
  // the route changes first. A line drawn from that view would be a statement
  // about the wrong conversation.
  const p = pane({ view: viewOf({ session_id: "b", busy: true }) });
  expect(p.status()).toBeUndefined();
  p.dispose();
});
