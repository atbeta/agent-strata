import type { SessionView, ViewTail } from "./api";
import { filesKeyOf } from "@agent-strata/projector";

export { filesKeyOf };

const CAPACITY = 4;

/**
 * How much kept view the cache may hold, in turns.
 *
 * The count alone was the wrong limit: four conversations is plenty when they
 * are small and nothing when the reader is working through a set of long ones.
 * Switching back to a session that fell out of a four-slot cache rebuilt it
 * from a skeleton, which is the blank frame readers notice — the view was
 * already on screen a minute earlier.
 *
 * Counted in turns rather than bytes because that is what the cache can measure
 * without walking a multi-megabyte object on every write, and a turn is what
 * the memory cost is proportional to. 4,000 turns holds the sessions a reader
 * actually moves between while a single enormous one still evicts the rest
 * rather than growing without bound.
 */
const MAX_TURNS = 4_000;

/** turns a live refresh asks for; a durable event during a reply lands in the last one or two */
export const TAIL_TURNS = 3;

interface Slot {
  id: string;
  view: SessionView;
  filesKey?: string;
}

export interface CachedView {
  view: SessionView;
  filesKey?: string;
}

/**
 * Recent full views the reader has already settled. A tail preview is not a
 * record and must not be stored here: the next open would paint a transcript
 * that is missing its history. The service projection, including live events
 * on the tail route, stays the source this cache is checked against.
 */
export function createViewCache(capacity = CAPACITY, maxTurns = MAX_TURNS) {
  const slots: Slot[] = [];
  /** Sessions a pane is showing right now. Eviction skips them: the view is
   * already on screen, and dropping it is what made switching back load the
   * whole transcript again. */
  const pinned = new Set<string>();

  /** Turns held across every slot; the bound the capacity alone could not give. */
  const held = () => slots.reduce((n, s) => n + s.view.turns.length, 0);

  const dropOldestUnpinned = (): boolean => {
    // The newest entry is never the one dropped: a conversation the reader just
    // opened has to be here when they come back to it, even if it is the only
    // thing that fits.
    const victim = slots.findIndex((s, i) => i < slots.length - 1 && !pinned.has(s.id));
    if (victim < 0) return false;
    slots.splice(victim, 1);
    return true;
  };

  const peek = (id: string): CachedView | undefined => {
    const i = slots.findIndex((s) => s.id === id);
    if (i < 0) return undefined;
    const [slot] = slots.splice(i, 1);
    slots.push(slot!);
    return { view: slot!.view, filesKey: slot!.filesKey };
  };

  const pin = (id: string, on: boolean) => {
    if (on) pinned.add(id);
    else pinned.delete(id);
  };

  const remember = (id: string, view: SessionView, filesKey?: string) => {
    const i = slots.findIndex((s) => s.id === id);
    const prev = i >= 0 ? slots.splice(i, 1)[0] : undefined;
    slots.push({ id, view, filesKey: filesKey ?? prev?.filesKey });
    while (slots.length > 1 && (slots.length > capacity || held() > maxTurns) && dropOldestUnpinned());
    while (slots.length > capacity && dropOldestUnpinned());
  };

  /** Read without changing recency: a background check is not a visit. */
  const lookup = (id: string): CachedView | undefined => {
    const slot = slots.find((s) => s.id === id);
    return slot ? { view: slot.view, filesKey: slot.filesKey } : undefined;
  };

  /** Replace one entry in place, only if nobody has replaced its view since. */
  const update = (id: string, expected: SessionView, view: SessionView, filesKey?: string): boolean => {
    const slot = slots.find((s) => s.id === id);
    if (!slot || slot.view !== expected) return false;
    slot.view = view;
    if (filesKey !== undefined) slot.filesKey = filesKey;
    return true;
  };

  /** Drop one entry, unless a pane is showing it or it has already moved on. */
  const forget = (id: string, expected?: SessionView): boolean => {
    if (pinned.has(id)) return false;
    const i = slots.findIndex((s) => s.id === id);
    if (i < 0 || (expected && slots[i]!.view !== expected)) return false;
    slots.splice(i, 1);
    return true;
  };

  return { peek, remember, pin, lookup, update, forget };
}

const sessionViews = createViewCache();

export const peekView = (id: string) => sessionViews.peek(id);
export const lookupView = (id: string) => sessionViews.lookup(id);
export const rememberView = (id: string, view: SessionView, filesKey?: string) =>
  sessionViews.remember(id, view, filesKey);
export const updateView = (id: string, expected: SessionView, view: SessionView, filesKey?: string) =>
  sessionViews.update(id, expected, view, filesKey);
export const forgetView = (id: string, expected?: SessionView) => sessionViews.forget(id, expected);
export const pinView = (id: string, on: boolean) => sessionViews.pin(id, on);

/**
 * A tail that is only the end of a longer transcript.
 *
 * The mark lives on the object, and object spread keeps it, so a streaming
 * copy of that preview is still not an outline. A full view from the server
 * is a new object and does not carry it. `turn_offset` itself is stripped:
 * the painted view is a `SessionView`, and a leftover offset would be a lie
 * about a field the type does not have.
 */
const PARTIAL_OUTLINE = Symbol("partialOutline");

/** A tail response drawn as the whole transcript until the full view arrives. */
export function viewFromTail(tail: ViewTail): SessionView {
  const { turn_offset, prev_turn_id: _prev, files_key: _key, files_changed, ...rest } = tail;
  const view = { ...rest, files_changed: files_changed ?? [] } as SessionView & {
    [PARTIAL_OUTLINE]?: true;
  };
  if (turn_offset > 0) view[PARTIAL_OUTLINE] = true;
  return view;
}

/** True when this view is the last few turns, not the transcript the rail should draw. */
export function outlineIsPartial(view: SessionView | undefined): boolean {
  return Boolean(view && (view as SessionView & { [PARTIAL_OUTLINE]?: true })[PARTIAL_OUTLINE]);
}

/**
 * True when laying the tail over the view would not change what the reader
 * sees. The check is how a warm open avoids rebuilding rows that are already
 * on screen.
 */
export function tailMatches(view: SessionView, tail: ViewTail): boolean {
  if (view.session_id !== tail.session_id) return false;
  if (view.turns.length !== tail.turn_offset + tail.turns.length) return false;
  if ((view.turns[tail.turn_offset - 1]?.turn_id ?? null) !== tail.prev_turn_id) return false;
  if (filesKeyOf(view) !== tail.files_key) return false;
  if (view.status !== tail.status || view.busy !== tail.busy) return false;
  if (view.title !== tail.title || view.workspace !== tail.workspace) return false;
  if (view.revert_turn_id !== tail.revert_turn_id) return false;
  if ((view.parent_session_id ?? null) !== (tail.parent_session_id ?? null)) return false;
  if ((view.goal ?? null) !== (tail.goal ?? null)) return false;
  if ((view.goal_met === true) !== (tail.goal_met === true)) return false;
  if ((view.goal_paused === true) !== (tail.goal_paused === true)) return false;
  if ((view.archived === true) !== (tail.archived === true)) return false;
  if ((view.deleted === true) !== (tail.deleted === true)) return false;
  if (JSON.stringify(view.orphans ?? []) !== JSON.stringify(tail.orphans ?? [])) return false;
  if (JSON.stringify(view.totals) !== JSON.stringify(tail.totals)) return false;
  if (JSON.stringify(view.pending_permissions) !== JSON.stringify(tail.pending_permissions)) return false;
  if (JSON.stringify(view.pending_questions ?? []) !== JSON.stringify(tail.pending_questions ?? [])) return false;
  if (JSON.stringify(view.plan ?? []) !== JSON.stringify(tail.plan ?? [])) return false;
  return JSON.stringify(view.turns.slice(tail.turn_offset)) === JSON.stringify(tail.turns);
}
