import { readViewTail, type SessionView, type ViewTail } from "./api";
import { mergeViewTail } from "./live";
import {
  forgetView,
  lookupView,
  tailMatches,
  TAIL_TURNS,
  updateView,
  type CachedView,
} from "./view-cache";

/**
 * Bring a cached view up to date without a reader opening it.
 *
 * A session that finished while another one was on screen has moved since its
 * cache entry was painted. Checking its tail as the finish is noticed means
 * the next switch starts from fresh turns instead of drawing the old busy
 * snapshot until the switch's own tail request answers. It only touches an
 * entry that is still the exact one checked; a switch or another refresh that
 * got there first wins. An entry too far behind to merge is dropped rather
 * than left to paint stale — the next open loads its tail preview instead.
 */
export function createCachedViewRefresh(deps: {
  readTail: (sessionId: string, turns: number, filesKey?: string) => Promise<ViewTail>;
  lookup: (id: string) => CachedView | undefined;
  update: (id: string, expected: SessionView, view: SessionView, filesKey?: string) => boolean;
  forget: (id: string, expected?: SessionView) => boolean;
}) {
  const inflight = new Map<string, Promise<void>>();

  return (id: string): Promise<void> => {
    const existing = inflight.get(id);
    if (existing) return existing;
    const hit = deps.lookup(id);
    if (!hit) return Promise.resolve();
    const base = hit.view;
    const task = (async () => {
      try {
        const tail = await deps.readTail(id, TAIL_TURNS, hit.filesKey);
        if (tail.session_id !== id) return;
        const current = deps.lookup(id);
        if (!current || current.view !== base || current.filesKey !== hit.filesKey) return;
        if (tailMatches(base, tail)) {
          deps.update(id, base, base, tail.files_key);
          return;
        }
        const merged = mergeViewTail(base, tail);
        if (!merged) {
          deps.forget(id, base);
          return;
        }
        deps.update(id, base, merged, tail.files_key);
      } catch {
        // A failed background check leaves the cache for the switch's refresh.
      }
    })().finally(() => inflight.delete(id));
    inflight.set(id, task);
    return task;
  };
}

export const refreshCachedView = createCachedViewRefresh({
  readTail: readViewTail,
  lookup: lookupView,
  update: updateView,
  forget: forgetView,
});
