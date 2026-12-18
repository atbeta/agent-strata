import { createEffect, createMemo, createSignal, onCleanup, onMount, type Accessor } from "solid-js";
import type { SessionView } from "./api";
import { liveKind } from "./live";
import { clearRunStart, lastEventOf, lastFrameAt, noteRunStart, runStartOf, streamAlive } from "./activity-clock";
import { phaseShows, runFacts, runPhase, type RunPhase, type RunPhaseInput, type RunStatus } from "./run-phase";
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
 *
 * Two things here are about cost on the generation path, where a streaming
 * reply is a frame every few tens of milliseconds:
 *
 *   - **The line is the same object from one frame to the next** while what it
 *     would draw is unchanged. A pane watching a reply being written recomputes
 *     this memo as its view moves, and without that the tail row would redraw
 *     at the frame rate with the same three words on it. The evidence behind
 *     the line is a function instead of a value, so a status that is reused
 *     still reports the numbers as they are now.
 *   - **Nothing here walks the transcript per frame.** The working turn is a
 *     memo of the pane's own marks, and the clocks are coarse.
 */
export function useRunStatus(deps: {
  id: Accessor<string>;
  /** the pane's own settled view; undefined while it is still loading */
  view: Accessor<SessionView | undefined>;
  /** true while this pane's view is in flight */
  loading: Accessor<boolean>;
  /** whether this window believes a run is in progress, handover included */
  generating: Accessor<boolean>;
  marks: Accessor<{ working?: string; queued: Set<string> }>;
  /**
   * False while the pane is showing a replay.
   *
   * The line is about the run happening now. A replay is a frozen transcript,
   * and the view it loads still says `busy` until the historical idle event,
   * so without this the bottom of a replay reads as waiting for a response.
   */
  enabled?: Accessor<boolean>;
}): Accessor<RunStatus | undefined> {
  const [tick, setTick] = createSignal(Date.now());
  const [pref, setPref] = createSignal(readRunStatusPref());

  /**
   * The view this pane may speak for.
   *
   * A resource keeps the previous session until the next fetch resolves and
   * the route changes before that fetch does, so a view can be a different
   * conversation from the id it is read under. Everything below — the phase,
   * the run's start, the queue — is a statement about the session the pane is
   * showing, so a view for another session is no view at all.
   */
  const own = createMemo(() => {
    const v = deps.view();
    return v && v.session_id === deps.id() ? v : undefined;
  });

  const live = () => deps.enabled?.() !== false;
  const runActive = () => live() && (deps.generating() || own()?.busy === true);
  createEffect(() => {
    if (!runActive()) return;
    const id = setInterval(() => setTick(Date.now()), 1_000);
    onCleanup(() => clearInterval(id));
  });

  /** How much of this the reader asked to be told. See `run-status-pref.ts`. */
  onMount(() => {
    const onPref = () => setPref(readRunStatusPref());
    window.addEventListener(RUN_STATUS_EVENT, onPref);
    onCleanup(() => window.removeEventListener(RUN_STATUS_EVENT, onPref));
  });

  /**
   * When this pane first saw a run, and for which session.
   *
   * A prompt going out is not an event on the stream, so a session that takes
   * it and says nothing at all would have no clock to count from — and that is
   * the longest silence there is. Without this the line would have to stay
   * quiet in exactly the case it was built for.
   *
   * It is the pane's own, and nothing clears it except the run being over. An
   * earlier version kept this in a window-wide store and cleared it from an
   * effect's cleanup, so every re-run of that effect — a view swapping under a
   * live run — put the start back to "just now" and the silence started
   * counting again from zero.
   *
   * "Over" is deliberately the same question the line itself asks, and it is
   * asked only of a view that has landed: the composer's handover can run out
   * while the projection still says the session is busy, and a view in flight
   * says nothing about either. Either one still calling it a run is enough to
   * keep the clock where it is.
   */
  /**
   * When this session's run started — written only when a pane watched the
   * session go from idle to busy.
   *
   * A prompt going out is not an event on the stream, so a session that takes
   * it and says nothing at all would have no clock to count from — and that is
   * the longest silence there is. The transition is the one moment the start
   * is a fact rather than a guess. A pane that arrives while a run is already
   * going never saw it begin: stamping "now" there invents a fresh wait on
   * every cold open, and because the silence counts from the newest proof of
   * life, that stamp covers the stream's own older, honest clock — which is
   * what a reader watched reset to zero every time they left the session and
   * came back. Arriving mid-run simply has no local clock: the last event is
   * all there is, and when there is none the line honestly has no figure.
   *
   * The store is the window's (see `activity-clock.ts`), keyed by session, so
   * a pane remounting across a session switch reads the same start instead of
   * re-observing one. "Over" is the same question the line itself asks, asked
   * only of a view that has landed: the composer's handover can run out while
   * the projection still says the session is busy, and a view in flight says
   * nothing about either.
   */
  let idleId: string | undefined;
  let watchedId: string | undefined;
  createEffect(() => {
    const id = deps.id();
    // Switching sessions consumes any idle observation: a run that begins while
    // this pane is on another session was not seen to start, so returning to
    // it must not stamp "now" as its start.
    if (id !== watchedId) {
      watchedId = id;
      idleId = undefined;
    }
    const v = own();
    if (!v || deps.loading()) return;
    const running = deps.generating() || v.busy === true;
    if (!running) {
      idleId = id;
      clearRunStart(id);
      return;
    }
    if (idleId === id && runStartOf(id) === undefined) noteRunStart(id);
    idleId = undefined;
  });

  /** The working turn's own rows, so the per-second memo never walks the transcript. */
  const workingTurn = createMemo(() => {
    const id = deps.marks().working;
    if (id === undefined) return undefined;
    return own()?.turns.find((turn) => turn.turn_id === id);
  });

  /** The facts as they are right now; the phase and the popover both read this. */
  const input = (): RunPhaseInput => {
    const id = deps.id();
    const v = own();
    const generating = deps.generating();
    const turn = workingTurn();
    const live = turn ? liveKind(turn) : undefined;
    // A pending call only reads as running while this window believes the run
    // is live; otherwise it is unfinished work, exactly as the tool row says.
    const pending =
      generating && turn ? turn.tool_calls.find((call) => call.status === "pending") : undefined;
    // Whether this run has put anything on screen. The turn it is working on is
    // the one to ask; with nothing in flight it is the newest turn, unless that
    // is only where the last finished run ended.
    const last = v?.turns.at(-1);
    const runTurn = turn ?? (last && last.turn_id !== v?.settled_turn_id ? last : undefined);
    const produced = runTurn ? runTurn.assistant.length > 0 || runTurn.tool_calls.length > 0 : false;
    const seen = lastEventOf(id);
    const frame = lastFrameAt();
    const alive = streamAlive();
    const runAt = runStartOf(id);
    return {
      busy: generating || v?.busy === true,
      ...(v?.retry ? { retry: v.retry } : {}),
      compacting: v?.compacting === true,
      needsInput: (v?.pending_permissions.length ?? 0) > 0 || (v?.pending_questions.length ?? 0) > 0,
      liveText: live === "text",
      liveThinking: live === "thinking",
      ...(pending ? { runningTool: pending.tool } : {}),
      produced,
      queued: deps.marks().queued.size,
      now: tick(),
      ...(seen ? { lastEventAt: seen.at, lastEventType: seen.type } : {}),
      ...(frame !== undefined ? { lastFrameAt: frame } : {}),
      ...(alive !== undefined ? { streamAlive: alive } : {}),
      ...(runAt !== undefined ? { runStartedAt: runAt } : {}),
      stallAfterMs: pref().stallAfterMs,
    };
  };

  /**
   * Everything the line draws, as one string.
   *
   * The figure is drawn in whole seconds, so a silence that has not reached the
   * next second is the same picture as the one before it — and a phase with no
   * figure at all is the same picture for as long as it lasts. Two statuses
   * with the same key draw the same pixels, which is what lets the memo below
   * hand back the object it already made.
   */
  const keyOf = (p: RunPhase): string =>
    [
      p.kind,
      p.label,
      p.tone,
      p.quiet ? "q" : "",
      p.loud ? "l" : "",
      p.quietMs === undefined ? "" : String(Math.floor(p.quietMs / 1000)),
      JSON.stringify(p.vars ?? null),
    ].join("|");

  let lastKey: string | undefined;
  let last: RunStatus | undefined;
  return createMemo<RunStatus | undefined>(() => {
    if (!live()) return undefined;
    const p = pref();
    if (p.mode === "off") return undefined;
    if (!own()) return undefined;
    const phase = runPhase(input());
    if (!phaseShows(phase, p.mode)) return undefined;
    const key = keyOf(phase);
    if (key === lastKey && last) return last;
    lastKey = key;
    last = { phase, facts: () => runFacts(input()) };
    return last;
  });
}
