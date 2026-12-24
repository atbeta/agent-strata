import { createEffect, createMemo, createSignal, onCleanup, onMount, type Accessor } from "solid-js";
import type { SessionView } from "./api";
import { liveKind } from "./live";
import { clearRunStart, lastEventOf, lastFrameAt, noteRunStart, runStartOf, streamAlive } from "./activity-clock";
import { phaseShows, runFacts, runPhase, type RunPhase, type RunPhaseInput, type RunStatus } from "./run-phase";
import { readRunStatusPref, RUN_STATUS_EVENT } from "./run-status-pref";

/**
 * What the fixed activity bar above the composer draws for one pane's session.
 *
 * Inputs are facts already on the page: projection busy/retry/compacting,
 * pending permissions/questions, the working turn's pending tool and partial
 * text, and the shared activity clock. A 500ms tick runs only while a run is in
 * progress, and statuses with an unchanged rendered key reuse the same object
 * so streaming frames do not redraw the bar at frame rate.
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
  /** Authoritative pending asks from /permissions + /questions; view.pending_permissions can lag or stay empty. */
  asks?: Accessor<{ count: number; auth: boolean }>;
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
  // Memoized so streaming `view` or `asks` object churn while a run stays
  // active does not re-run the effect below and keep clearing/resetting the
  // interval before it can tick.
  const runActive = createMemo(
    () => live() && (deps.generating() || own()?.busy === true || (deps.asks?.().count ?? 0) > 0),
  );
  createEffect(() => {
    if (!runActive()) return;
    setTick(Date.now());
    const id = setInterval(() => setTick(Date.now()), 500);
    onCleanup(() => clearInterval(id));
  });

  /** Which modes the reader chose. See `run-status-pref.ts`. */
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
    const ask = deps.asks?.();
    return {
      busy: generating || v?.busy === true || (ask?.count ?? 0) > 0,
      ...(v?.retry ? { retry: v.retry } : {}),
      compacting: v?.compacting === true,
      needsInput: ask ? ask.count > 0 : (v?.pending_permissions.length ?? 0) > 0 || (v?.pending_questions.length ?? 0) > 0,
      pendingAuth: ask ? ask.auth : (v?.pending_permissions.length ?? 0) > 0,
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
      p.quietMs === undefined ? "" : String(Math.floor(p.quietMs / 1000)),
      p.runMs === undefined ? "" : String(Math.floor(p.runMs / 1000)),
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
