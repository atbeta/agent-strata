import { createEffect, createMemo, createSignal, onCleanup, onMount, type Accessor } from "solid-js";
import type { SessionView } from "./api";
import { liveKind } from "./live";
import {
  clearRunStart,
  lastEventOf,
  lastFrameAt,
  noteRunStart,
  runStartOf,
  streamAlive,
} from "./activity-clock";
import { phaseShows, runFacts, runPhase, type RunPhaseInput, type RunStatus } from "./run-phase";
import { readRunStatusPref, RUN_STATUS_EVENT } from "./run-status-pref";

/**
 * What the agent is doing while nothing moves, for whichever pane is showing
 * the session.
 *
 * It is a hook rather than a memo in the focused pane because every pane can
 * be watching a session that has stopped moving — a 2×2 grid has four of them
 * — and each one holds its own view. Only the clock is shared: the event
 * stream belongs to the window, so "when did anything last arrive" is a fact
 * about the session and not about the pane reading it.
 *
 * Every input is a fact already on the page: the projection's own `busy`,
 * `retry` and `compacting`, the working turn's pending call and partial
 * message, and what the stream last delivered. The tick is the only thing
 * added, and it exists because a silence cannot be read off a transcript that
 * is not changing — a memo recomputes when its inputs change, so one reading
 * `Date.now()` would sit on a stale instant for the whole silence it exists to
 * report. It runs only while a run is in progress.
 */
export function useRunStatus(deps: {
  id: Accessor<string>;
  /** the pane's own settled view; undefined while it is still loading */
  view: Accessor<SessionView | undefined>;
  /** whether this window believes a run is in progress, handover included */
  generating: Accessor<boolean>;
  marks: Accessor<{ working?: string; queued: Set<string> }>;
}): Accessor<RunStatus | undefined> {
  const [tick, setTick] = createSignal(Date.now());
  const runActive = () => deps.generating() || deps.view()?.busy === true;
  createEffect(() => {
    if (!runActive()) return;
    const id = setInterval(() => setTick(Date.now()), 1_000);
    onCleanup(() => clearInterval(id));
  });

  /** How much of this the reader asked to be told. See `run-status-pref.ts`. */
  const [pref, setPref] = createSignal(readRunStatusPref());
  onMount(() => {
    const onPref = () => setPref(readRunStatusPref());
    window.addEventListener(RUN_STATUS_EVENT, onPref);
    onCleanup(() => window.removeEventListener(RUN_STATUS_EVENT, onPref));
  });

  /**
   * Mark the moment a run was first seen, once.
   *
   * A prompt going out is not an event on the stream, so a session that takes
   * it and says nothing at all would have no clock to count from — and that is
   * the longest silence there is. Without this the line would have to stay
   * quiet in exactly the case it was built for.
   */
  createEffect(() => {
    const id = deps.id();
    if (deps.generating()) noteRunStart(id);
    else clearRunStart(id);
    onCleanup(() => clearRunStart(id));
  });

  /** The working turn's own rows, so the per-second memo never walks the transcript. */
  const workingTurn = createMemo(() => {
    const id = deps.marks().working;
    if (id === undefined) return undefined;
    return deps.view()?.turns.find((turn) => turn.turn_id === id);
  });

  return createMemo<RunStatus | undefined>(() => {
    const p = pref();
    if (p.mode === "off") return undefined;
    const v = deps.view();
    if (!v) return undefined;
    const id = deps.id();
    const generating = deps.generating();
    const turn = workingTurn();
    const live = turn ? liveKind(turn) : undefined;
    // A pending call only reads as running while this window believes the run
    // is live; otherwise it is unfinished work, exactly as the tool row says.
    const pending =
      generating && turn ? turn.tool_calls.find((call) => call.status === "pending") : undefined;
    const seen = lastEventOf(id);
    const frame = lastFrameAt();
    const alive = streamAlive();
    const started = runStartOf(id);
    const input: RunPhaseInput = {
      busy: generating || v.busy === true,
      ...(v.retry ? { retry: v.retry } : {}),
      compacting: v.compacting === true,
      needsInput: v.pending_permissions.length > 0 || v.pending_questions.length > 0,
      liveText: live === "text",
      liveThinking: live === "thinking",
      ...(pending ? { runningTool: pending.tool } : {}),
      queued: deps.marks().queued.size,
      now: tick(),
      ...(seen ? { lastEventAt: seen.at, lastEventType: seen.type } : {}),
      ...(frame !== undefined ? { lastFrameAt: frame } : {}),
      ...(alive !== undefined ? { streamAlive: alive } : {}),
      ...(started !== undefined ? { runStartedAt: started } : {}),
      stallAfterMs: p.stallAfterMs,
    };
    const phase = runPhase(input);
    if (!phaseShows(phase, p.mode)) return undefined;
    return { phase, facts: runFacts(input) };
  });
}
