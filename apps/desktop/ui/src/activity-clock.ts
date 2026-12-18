import { createSignal, untrack, type Accessor } from "solid-js";
import { isDevEvent } from "./sync-events";

/**
 * When this window last heard from the backend, per session.
 *
 * The transcript is a record: it says what happened, and a session that has
 * stopped moving looks exactly like one that is thinking. What tells them apart
 * is time — how long since anything arrived. Nothing in the app kept that, so a
 * stalled run and a slow one drew the same pixels, and a reader who noticed
 * could only guess.
 *
 * Three facts live here, and each one is a thing that was actually received:
 *
 *   - the last event **for a session**, and what it was. A session's own clock;
 *     another session's traffic says nothing about this one.
 *   - the last frame **of any kind** on the stream. Frames for other sessions
 *     prove the wire is alive, which is what separates "the backend is silent"
 *     from "this window is deaf" — the distinction the status line has to make
 *     before it accuses the backend of anything.
 *   - whether the stream has reported an error. This is the only proof of a
 *     dead connection the app gets: the service's heartbeat is an SSE comment,
 *     which never reaches `onmessage`, so silence alone can never mean the
 *     wire is down. `undefined` is "not known yet", and stays that way until
 *     the stream says something.
 *
 * Three things here are shaped by what this costs on the generation path, where
 * a streaming reply is a frame every few tens of milliseconds:
 *
 *   - **Each session's clock is its own signal.** A pane's status line reads
 *     one session, so one session's frames must not invalidate it — otherwise
 *     every open pane recomputes its line at the frame rate of the busiest one.
 *   - **A clock publishes at most once a second.** The value a reader gets is
 *     always the exact one; only the invalidation is coarse. The status line
 *     draws a figure in whole seconds and measures silence against a threshold
 *     of ten seconds or more, so a second of latency in *noticing* an event
 *     costs nothing a reader can see — and it takes the whole per-frame cost
 *     off a pane that is watching the session being written to.
 *   - **The frame clock is coarse for the same reason.** It is evidence about
 *     the wire rather than about a session, so it cannot be per-session; a
 *     signal bumped per frame would invalidate every pane's line on every
 *     frame, including frames for sessions no pane is showing.
 *
 * Writers run in the stream's event handler, never inside an effect, and read
 * their own signals untracked: a store the reader is subscribed to is a store
 * the reader can invalidate itself with.
 */

export interface SeenEvent {
  at: number;
  type: string;
}

/** Beyond this the map is pruned; nothing reads a session this old. */
const MAX_SESSIONS = 400;
/** A session nobody has written to for this long is forgotten. */
const FORGET_AFTER_MS = 30 * 60_000;

interface Store {
  /** the newest event, exactly; writers read it without subscribing */
  last: SeenEvent | undefined;
  /** the second `last` was last published in; -1 until the first event */
  bucket: number;
  /** what a reader subscribes to: republished at most once a second */
  read: Accessor<SeenEvent | undefined>;
  write: (seen: SeenEvent, bucket: number) => void;
}

const stores = new Map<string, Store>();

let frameAt: number | undefined;
/** Bumped only when the second changes; see the note on cost above. */
const [frameBucket, setFrameBucket] = createSignal(0);
const [alive, setAlive] = createSignal<boolean | undefined>(undefined);

/**
 * The store for a session, created on first read as well as on first write.
 *
 * Reading has to create it: a pane that asks for a session's clock before any
 * event has arrived must be subscribed to the store the first event will write
 * to, or it would never hear about that event.
 */
function storeOf(sessionId: string): Store {
  const held = stores.get(sessionId);
  if (held) return held;
  const [read, setRead] = createSignal<SeenEvent | undefined>(undefined);
  const store: Store = {
    last: undefined,
    bucket: -1,
    read,
    write: (seen, bucket) => {
      store.last = seen;
      if (bucket === store.bucket) return;
      store.bucket = bucket;
      setRead(seen);
    },
  };
  stores.set(sessionId, store);
  return store;
}

/**
 * Forget what no reader can still be asking about.
 *
 * A window left open for days sees thousands of sessions; an unbounded map is
 * a leak with a slow fuse. Old entries go first, and if everything is recent
 * the newest `MAX_SESSIONS` are kept — the reader is looking at a recent
 * session, so a recent one is the one worth remembering. A dropped store takes
 * its signal with it: a reader still subscribed to it stops hearing about that
 * session until something else recomputes it, which for the status line is the
 * next tick of a run in progress.
 */
function prune(now: number): void {
  const cutoff = now - FORGET_AFTER_MS;
  if (stores.size > MAX_SESSIONS) {
    for (const [id, store] of stores) {
      if (store.last && store.last.at < cutoff) stores.delete(id);
    }
    while (stores.size > MAX_SESSIONS) {
      let oldestId: string | undefined;
      let oldestAt = Infinity;
      for (const [id, store] of stores) {
        const at = store.last?.at ?? 0;
        if (at < oldestAt) {
          oldestAt = at;
          oldestId = id;
        }
      }
      if (oldestId === undefined) break;
      stores.delete(oldestId);
    }
  }
  if (runStarts.size > MAX_SESSIONS) {
    for (const [id, at] of runStarts) {
      if (at < cutoff) runStarts.delete(id);
    }
    while (runStarts.size > MAX_SESSIONS) {
      let oldestId: string | undefined;
      let oldestAt = Infinity;
      for (const [id, at] of runStarts) {
        if (at < oldestAt) {
          oldestAt = at;
          oldestId = id;
        }
      }
      if (oldestId === undefined) break;
      runStarts.delete(oldestId);
    }
  }
}

/**
 * Note one frame, already parsed or not.
 *
 * The stream handler parses each frame once and hands the result here, so this
 * is the only writer on the generation path and it adds no parsing of its own.
 * A frame with no session, an unparsable frame and a heartbeat all still count
 * as proof that the wire is delivering.
 *
 * Two kinds are deliberately not session activity, and both are already decided
 * elsewhere in the app: a dev server's output carries a `session_id` because the
 * session owns the process, and a sync's ticks describe an import rather than a
 * conversation. Counting either would let a build running in the background
 * keep a stalled session looking alive.
 */
export function noteFrame(
  evt: { session_id?: string; type?: string; data?: unknown } | undefined,
  now: number = Date.now(),
): void {
  const bucket = Math.floor(now / 1000);
  frameAt = Math.max(frameAt ?? 0, now);
  const id = evt?.session_id;
  const type = evt?.type;
  if (id && type && !isDevEvent(type) && !type.startsWith("sync.")) {
    const store = storeOf(id);
    // A clock that steps backwards must not make silence look shorter than it was.
    store.write({ at: Math.max(now, store.last?.at ?? 0), type }, bucket);
    // A run that finishes while the reader is on another session must drop its
    // remembered start so a later run in that session never inherits the old clock.
    const state =
      typeof evt?.data === "object" && evt.data !== null
        ? (evt.data as { state?: unknown }).state
        : undefined;
    if (
      type === "session.ended" ||
      type === "session.error" ||
      (type === "session.status" && state === "idle")
    ) {
      runStarts.delete(id);
    }
  }
  if (bucket !== untrack(frameBucket)) setFrameBucket(bucket);
  prune(now);
}

/** The stream opened, or reported an error. `undefined` stays unknown until one. */
export function setStreamAlive(next: boolean): void {
  if (untrack(alive) === next) return;
  setAlive(next);
}

/**
 * When a run started, as a fact of the session rather than of one pane.
 *
 * A prompt going out is not an event on the stream, so a run that says
 * nothing at all has no event to count its silence from — and that is the
 * longest silence there is. The clock is written only by a pane that watched
 * the session go from idle to busy: a pane arriving while a run is already
 * going did not see it start, and stamping "now" there both invents a fresh
 * wait and — because the silence counts from the newest proof of life —
 * covers the stream's own older, honest clock. That is what a reader saw
 * reset every time they left a session and came back.
 *
 * Plain and unreactive on purpose: the only reader recomputes on its
 * per-second tick, and nothing else may depend on it.
 */
const runStarts = new Map<string, number>();

export function noteRunStart(sessionId: string, at: number = Date.now()): void {
  runStarts.set(sessionId, at);
}

export function runStartOf(sessionId: string): number | undefined {
  return runStarts.get(sessionId);
}

export function clearRunStart(sessionId: string): void {
  runStarts.delete(sessionId);
}

/**
 * The newest event for a session: exact, and subscribed to coarsely.
 *
 * The read subscribes to the store's signal so the reader hears about the next
 * event; the value returned is the store's own, so a reader that asks between
 * two publications still gets the truth rather than the last published copy.
 */
export function lastEventOf(sessionId: string): SeenEvent | undefined {
  const store = storeOf(sessionId);
  store.read();
  return store.last;
}

export function lastFrameAt(): number | undefined {
  frameBucket();
  return frameAt;
}

export function streamAlive(): boolean | undefined {
  return alive();
}

/** Drop everything. Tests, and nothing else. */
export function resetActivityClock(): void {
  stores.clear();
  runStarts.clear();
  frameAt = undefined;
  setFrameBucket(0);
  setAlive(undefined);
}
