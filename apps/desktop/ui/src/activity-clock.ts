import { createSignal } from "solid-js";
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
 * The maps are plain and a version signal sits on top, rather than signals
 * holding the maps. Events arrive in bursts — a streaming reply is a frame
 * every few tens of milliseconds — and rebuilding a map per frame to keep a
 * signal honest is work no reader asked for. A reader subscribes by reading
 * `version()` inside its own memo; a writer bumps it from an event handler,
 * never from inside an effect, so no reader can invalidate itself.
 */

export interface SeenEvent {
  at: number;
  type: string;
}

/** Beyond this the map is pruned; nothing reads a session this old. */
const MAX_SESSIONS = 400;
/** A session nobody has written to for this long is forgotten. */
const FORGET_AFTER_MS = 30 * 60_000;

const events = new Map<string, SeenEvent>();
const runStarts = new Map<string, number>();
let frameAt: number | undefined;
let alive: boolean | undefined;

const [version, setVersion] = createSignal(0);

/**
 * Forget what no reader can still be asking about.
 *
 * A window left open for days sees thousands of sessions; an unbounded map is
 * a leak with a slow fuse. Old entries go first, and if everything is recent
 * the newest `MAX_SESSIONS` are kept — the reader is looking at a recent
 * session, so a recent one is the one worth remembering.
 */
function prune(now: number): void {
  if (events.size <= MAX_SESSIONS && runStarts.size <= MAX_SESSIONS) return;
  const cutoff = now - FORGET_AFTER_MS;
  for (const [id, seen] of events) if (seen.at < cutoff) events.delete(id);
  for (const [id, at] of runStarts) if (at < cutoff) runStarts.delete(id);
  for (const map of [events, runStarts] as const) {
    while (map.size > MAX_SESSIONS) {
      let oldestId: string | undefined;
      let oldestAt = Infinity;
      for (const [id, value] of map) {
        const at = typeof value === "number" ? value : value.at;
        if (at < oldestAt) {
          oldestAt = at;
          oldestId = id;
        }
      }
      if (oldestId === undefined) break;
      map.delete(oldestId);
    }
  }
}

/**
 * Note one backend event for the session that owns it.
 *
 * Two kinds are deliberately not session activity, and both are already
 * decided elsewhere in the app: a dev server's output carries a `session_id`
 * because the session owns the process, and a sync's ticks describe an import
 * rather than a conversation. Counting either would let a build running in the
 * background keep a stalled session looking alive.
 */
export function noteStreamEvent(
  evt: { session_id?: string; type?: string },
  now: number = Date.now(),
): void {
  const id = evt.session_id;
  const type = evt.type;
  if (!id || !type) return;
  if (isDevEvent(type) || type.startsWith("sync.")) return;
  // A clock that steps backwards must not make silence look shorter than it was.
  const prev = events.get(id);
  const at = Math.max(now, prev?.at ?? 0);
  events.set(id, { at, type });
  prune(at);
  setVersion((v) => v + 1);
}

/** Any frame at all on the stream: proof the wire is delivering. */
export function noteStreamFrame(now: number = Date.now()): void {
  frameAt = Math.max(frameAt ?? 0, now);
  setVersion((v) => v + 1);
}

/**
 * Note one raw frame, for a caller that has not parsed it yet.
 *
 * The stream handler filters some frames out before it looks at them — a
 * partial message is handed straight to the transcript and returns — and those
 * are the liveliest frames there are. Reading the clock from inside that
 * handler would have made a streaming reply look like silence, so the clock
 * gets the raw frame and does its own parsing.
 */
export function noteStreamRaw(raw: string, now: number = Date.now()): void {
  try {
    const evt = JSON.parse(raw) as { session_id?: string; type?: string };
    noteStreamEvent(evt, now);
  } catch {
    // A heartbeat or a frame split across chunks: no session to attribute it to.
  }
}

/** The stream opened, or reported an error. `undefined` stays unknown until one. */
export function setStreamAlive(next: boolean): void {
  if (alive === next) return;
  alive = next;
  setVersion((v) => v + 1);
}

/**
 * Mark the moment a run was first observed, once.
 *
 * A prompt that goes out and comes back with nothing at all is the wait this
 * exists for: there is no event to count from, so without this the app would
 * have no clock and would have to stay silent about the longest silence of all.
 * It is set only when absent, so a re-render cannot restart the wait.
 */
export function noteRunStart(sessionId: string, now: number = Date.now()): void {
  if (runStarts.has(sessionId)) return;
  runStarts.set(sessionId, now);
  prune(now);
  setVersion((v) => v + 1);
}

export function clearRunStart(sessionId: string): void {
  if (!runStarts.delete(sessionId)) return;
  setVersion((v) => v + 1);
}

export function lastEventOf(sessionId: string): SeenEvent | undefined {
  version();
  return events.get(sessionId);
}

export function runStartOf(sessionId: string): number | undefined {
  version();
  return runStarts.get(sessionId);
}

export function lastFrameAt(): number | undefined {
  version();
  return frameAt;
}

export function streamAlive(): boolean | undefined {
  version();
  return alive;
}

/** Drop everything. Tests, and nothing else. */
export function resetActivityClock(): void {
  events.clear();
  runStarts.clear();
  frameAt = undefined;
  alive = undefined;
  setVersion((v) => v + 1);
}
