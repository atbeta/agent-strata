/**
 * The only code that writes the transcript scroller's scroll position.
 *
 * One owner per transcript: it holds the reading (pinned to the tail, or a row
 * plus how far the viewport's top edge is into it), and one effect writes the
 * position that reading calls for, recomputed absolutely from the current
 * prefix sum. A row above the viewport growing shifts the anchor row's offset,
 * the effect runs in the same task, and the position it writes lands the row
 * exactly where it was — before paint, with nothing accumulated across frames.
 *
 * User scrolls come in through `onScroll` (coalesced by the caller) or are
 * absorbed inside the effect when they arrived between a write and the
 * handler's frame. The reading is remembered on every change, so whatever the
 * reader was looking at survives the transcript unmounting. The signal itself
 * moves only when the pin or the anchored turn changes — a pixel of offset
 * would re-run the writer and measure the column again.
 */
import { createEffect, createSignal, onCleanup } from "solid-js";
import { JUMP_GAP, TAIL_TOLERANCE } from "./virtual-tail";
import type { RowLayout } from "./row-layout";

/** How long after the last user scroll a gesture still counts as in progress. */
export const SCROLL_HOLD_MS = 150;

export type Reading =
  | { pinned: true }
  | { pinned: false; turnId: string; offset: number };

/**
 * Whether a reading change has to notify. Pixel offsets stay off the signal:
 * the outline and the follow button only move when the pin or the turn changes.
 */
export function readingNotifies(prev: Reading, next: Reading): boolean {
  if (prev.pinned !== next.pinned) return true;
  if (next.pinned) return false;
  return prev.pinned === false && prev.turnId !== next.turnId;
}

/**
 * The reading for a scroll position. Pinned covers the tail, including the
 * overscroll a bounce produces and the frame where the extent is still moving.
 * Otherwise the row containing the viewport's top edge is the memory, and
 * `offset` is how far into that row the edge sits — `scrollTop - (origin +
 * offsets[i])`, negative when the row's top is below the viewport top.
 */
export function readingAt(i: {
  scrollTop: number;
  clientHeight: number;
  scrollHeight: number;
  origin: number;
  offsets: Float64Array;
  ids: readonly string[];
  tolerance?: number;
  /**
   * Whether reaching the end may re-pin the reader.
   *
   * False while they are moving up. Row heights are learned: as a row above the
   * viewport is measured, the content gets shorter, and the same pixel offset
   * ends up at the bottom of a smaller extent. Read against that new extent,
   * an upward scroll looked exactly like arriving at the tail — the owner wrote
   * the tail position and the reader was thrown back down mid-gesture. A reader
   * who is scrolling up is not asking to follow.
   */
  allowTail?: boolean;
}): Reading {
  const tolerance = i.tolerance ?? TAIL_TOLERANCE;
  const count = i.ids.length;
  if ((i.allowTail ?? true) && (count <= 0 || i.scrollTop + i.clientHeight >= i.scrollHeight - tolerance)) {
    return { pinned: true };
  }
  const y = Math.max(0, i.scrollTop - i.origin);
  const o = i.offsets;
  let lo = 0;
  let hi = o.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (o[mid + 1]! <= y) lo = mid + 1;
    else hi = mid;
  }
  if (lo >= count) lo = count - 1;
  const turnId = i.ids[lo];
  if (!turnId) return { pinned: true };
  return { pinned: false, turnId, offset: i.scrollTop - (i.origin + o[lo]!) };
}

/**
 * The position to write. Pinned is the end of the content, not a remembered
 * pixel — the tail moves as measurements land. An anchored row that is absent
 * (a tail preview of three turns while the remembered row is turn 40) has no
 * position to write, so the reading stays pending until the row appears. A
 * scroller that has not been laid out reports a height of 0, and "the tail"
 * against it is the whole extent.
 */
export function targetScrollTop(i: {
  reading: Reading;
  origin: number;
  offsets: Float64Array;
  indexOf: (id: string) => number;
  scrollHeight: number;
  clientHeight: number;
}): number | undefined {
  if (i.clientHeight <= 0) return undefined;
  if (i.reading.pinned) return Math.max(0, i.scrollHeight - i.clientHeight);
  const idx = i.indexOf(i.reading.turnId);
  if (idx < 0) return undefined;
  return i.origin + i.offsets[idx]! + i.reading.offset;
}

/**
 * A browser clamp, not a reader scroll: the content shrank under a written
 * position, so scrollTop fell to the end of what is left. The position is at
 * the very bottom *and* below the last write — a reader's own move up never
 * satisfies both.
 */
export function isClamp(i: {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  lastWritten: number | undefined;
}): boolean {
  return (
    i.lastWritten !== undefined &&
    i.lastWritten > i.scrollTop + 1 &&
    i.scrollTop >= i.scrollHeight - i.clientHeight - 1
  );
}

/**
 * What the owner does with a position it wants the scroller at.
 *
 * The owner is the only writer, with one exception. While a wheel ease owns
 * the position, a write of the owner's own would be read as a foreign scroll
 * and stop the ease — so the distance is handed over instead, and the ease
 * spends it like any other part of the notch. Writing nothing would leave the
 * content moving under the reader until the notch was spent, which is the jump
 * a row above the viewport being measured makes.
 */
export function correctionFor(input: {
  /** Where the owner wants the scroller to be. */
  target: number;
  /** Where the scroller is. */
  at: number;
  /** True while something else owns the position. */
  suspended: boolean;
}): { kind: "write"; to: number } | { kind: "hand"; delta: number } | { kind: "none" } {
  const delta = input.target - input.at;
  if (Math.abs(delta) < 1) return { kind: "none" };
  return input.suspended ? { kind: "hand", delta } : { kind: "write", to: input.target };
}

export interface ScrollOwner {
  reading: () => Reading;
  following: () => boolean; // reading().pinned
  /**
   * Scroll offset the list windows on, in scroller coordinates. Set
   * synchronously whenever the owner writes, and from each (coalesced) scroll
   * event.
   */
  top: () => number;
  /** Where the list host starts in the scroller's content (the column's padding).
   * The last value measured by a scroll or apply pass — readers do not measure again. */
  origin: () => number;
  /** True from a user scroll until SCROLL_HOLD_MS after the last one. */
  gesturing: () => boolean;
  /** Scroller clientHeight, from a ResizeObserver on the scroller. */
  viewport: () => number;
  /** Prompt the outline highlights: last index when following, else the anchored row's. */
  activeIndex: () => number;
  /**
   * Take the reader's position now, against `seen`, before the list's layout
   * changes under it. Called by the commit path before `layout.commit` so a
   * height commit cannot be mistaken for input by the apply pass after it.
   */
  absorb: () => void;
  jumpTo: (turnId: string, align?: "start" | "center") => void;
  /** An explicit destination within a mounted row, measured from its top. */
  jumpToOffset: (rowId: string, offset: number) => void;
  toLatest: () => void;
  onScroll: (el: HTMLElement) => void; // wired through scrollCoalescer (scroll-frame.ts)
}

export function createScrollOwner(opts: {
  scroller: () => HTMLElement | undefined;
  /** The list host element (for origin). */
  host: () => HTMLElement | undefined;
  layout: RowLayout;
  initial: Reading;
  remember: (r: Reading) => void;
  /**
   * True while a wheel ease owns the position. The apply effect then leaves
   * the scroller alone: its write would be a correction under a reader who is
   * already moving, and the wheel would read it as a foreign scroll and stop.
   * The reading catches up through onScroll, and the next effect after the
   * ease resumes the usual corrections.
   */
  suspended?: () => boolean;
  /**
   * Move the position by a distance, while something else owns it.
   *
   * The owner cannot write the position itself while an ease is running, so
   * the correction that keeps the reader's row where it is has nowhere to go —
   * and the content moves under the reader instead, which is the jump a row
   * above the viewport being measured makes. The distance is handed over
   * instead, and the ease spends it like any other part of the notch.
   */
  correct?: (delta: number) => void;
}): ScrollOwner {
  const [reading, setReading] = createSignal<Reading>(opts.initial);
  const [top, setTop] = createSignal(0);
  const [viewport, setViewport] = createSignal(0);
  const [tailCheck, recheckTail] = createSignal(undefined, { equals: false });
  const [gesturing, setGesturing] = createSignal(false);
  /** Latest reading, including pixel offsets the signal deliberately does not publish. */
  let live: Reading = opts.initial;
  let settleTimer: ReturnType<typeof setTimeout> | undefined;
  /** The position this owner last wrote — or last absorbed — and the layout it was taken against. */
  let lastWritten: number | undefined;
  let seen: { offsets: Float64Array; ids: readonly string[] } | undefined;
  let lastOrigin = 0;
  /** Set by absorb(): the apply pass that follows skips its own absorb — the
   * reading was already taken against the layout that just changed. */
  let fresh = false;

  const measureOrigin = (st?: number): number => {
    const el = opts.scroller();
    const host = opts.host();
    if (!el || !host) return lastOrigin;
    lastOrigin =
      host.getBoundingClientRect().top - el.getBoundingClientRect().top +
      (st ?? el.scrollTop);
    return lastOrigin;
  };

  /**
   * The direction of the reader's own last move, in pixels.
   *
   * Only a downward move may end at the tail. See `readingAt`: learning a row's
   * height shortens the content, so an upward scroll can coincide with the
   * bottom of the new extent and be mistaken for "follow the tail".
   */
  let movingUp = false;

  const readPosition = (
    p: { st: number; sh: number; ch: number; orig: number },
    s: { offsets: Float64Array; ids: readonly string[] },
  ) => {
    return readingAt({
      scrollTop: p.st,
      clientHeight: p.ch,
      scrollHeight: p.sh,
      origin: p.orig,
      offsets: s.offsets,
      ids: s.ids,
      // Only a downward move may arrive at the tail.
      //
      // This used to read `!movingUp || live.pinned`, and the second term made
      // the direction test worthless: a reader at the tail is pinned, so the
      // gate reopened for exactly the move it was meant to close. One notch up
      // travels ~47px, still inside TAIL_TOLERANCE's 96px, so the reader was
      // re-read as "following the tail" and the apply effect wrote the bottom
      // back under them — every notch, forever, which reads as the view
      // refusing to move up and then dropping.
      //
      // Nothing calls this without movement: every call site only reaches here
      // after establishing that scrollTop differs from the last write by at
      // least a pixel, so there is no "did not move, should stay pinned" case
      // left for the old fallback to serve.
      allowTail: !movingUp,
    });
  };

  const same = (a: Reading, b: Reading): boolean =>
    a.pinned === b.pinned &&
    (a.pinned || (b.pinned === false && a.turnId === b.turnId && a.offset === b.offset));

  /** Record a reading change and hand it to whoever remembers it for this transcript. */
  const place = (r: Reading, explicit = false) => {
    live = r;
    const prev = reading();
    if (!explicit && !readingNotifies(prev, r)) {
      if (!same(prev, r)) opts.remember(r);
      return;
    }
    if (!explicit && same(prev, r)) return;
    setReading(r);
    opts.remember(r);
  };

  const markGesture = () => {
    if (!gesturing()) setGesturing(true);
    if (settleTimer) clearTimeout(settleTimer);
    settleTimer = setTimeout(() => setGesturing(false), SCROLL_HOLD_MS);
  };

  /** The scroller's own height as a signal, so following the tail re-pins when it grows. */
  createEffect(() => {
    const el = opts.scroller();
    if (!el) return;
    const ro = new ResizeObserver(() => setViewport(el.clientHeight));
    ro.observe(el);
    setViewport(el.clientHeight);
    onCleanup(() => ro.disconnect());
  });

  /**
   * The one writer. A plain effect, so it runs after the render effects that
   * update row `top` styles and the host height — writing earlier measures a
   * position the browser has not laid out yet.
   */
  createEffect(() => {
    const offsets = opts.layout.offsets();
    const ids = opts.layout.ids();
    viewport();
    reading();
    const el = opts.scroller();
    if (!el || !el.isConnected) return;

    // One read set per commit. Every layout read after the first hits a
    // clean layout; read them piecemeal and each one forces a layout of
    // its own while the DOM is still dirty.
    const p = {
      st: el.scrollTop,
      sh: el.scrollHeight,
      ch: el.clientHeight,
      orig: 0,
    };
    p.orig = measureOrigin(p.st);

    // Absorb a user scroll that landed since the last write and has not yet
    // been coalesced through onScroll — judged against `seen`, the layout the
    // reader was actually looking at, not the new offsets. First pass aside
    // (the DOM position at mount is layout state, not input), a gap of a pixel
    // or more is the reader's own move and becomes the new reading — unless it
    // is a clamp, the browser pulling scrollTop back after the content shrank
    // under it, which is not input either.
    if (fresh) {
      fresh = false;
    } else if (lastWritten !== undefined && Math.abs(p.st - lastWritten) >= 1) {
      if (!isClamp({
        scrollTop: p.st,
        scrollHeight: p.sh,
        clientHeight: p.ch,
        lastWritten,
      })) {
        // The direction the reader moved, taken against the position this
        // owner last put on screen. A height commit that shrinks the column
        // must not let an upward gesture read as the tail.
        movingUp = p.st < lastWritten;
        const s = seen ?? { offsets, ids };
        place(readPosition(p, s));
      }
    }

    // `live` carries the pixel offset. The signal above is only the pin and
    // the turn, so a height change during a scroll anchors to where the
    // reader actually is.
    const target = targetScrollTop({
      reading: live,
      origin: p.orig,
      offsets,
      indexOf: (id) => opts.layout.indexOf(id),
      scrollHeight: p.sh,
      clientHeight: p.ch,
    });
    if (target !== undefined) {
      const move = correctionFor({
        target,
        at: p.st,
        suspended: opts.suspended?.() ?? false,
      });
      if (move.kind === "write") {
        el.scrollTop = move.to;
        // Read back post-clamp: the browser may not have the extent the layout
        // claims yet, and lastWritten tracks what is actually on screen.
        p.st = el.scrollTop;
      } else if (move.kind === "hand") {
        // The ease owns the position: hand the distance over rather than
        // writing. A write of the owner's own would read as a foreign scroll
        // and stop the ease, and until the notch was spent the content would
        // move under the reader instead of staying where they left it.
        opts.correct?.(move.delta);
        p.st = el.scrollTop;
      }
    }
    lastWritten = p.st;
    setTop(p.st);
    seen = { offsets, ids };

    // During a jump after reflow, WebKit can report the old scrollHeight
    // inside ResizeObserver even after the virtual list has grown. Recheck
    // only that mismatch. The normal writer still honours intervening input.
    if (live.pinned && p.ch > 0 && p.sh + 1 < p.orig + offsets[ids.length]!) {
      tailCheck();
      const frame = requestAnimationFrame(() => {
        if (el.scrollHeight !== p.sh) recheckTail(undefined);
      });
      onCleanup(() => cancelAnimationFrame(frame));
    }
  });

  onCleanup(() => {
    if (settleTimer) clearTimeout(settleTimer);
    const el = opts.scroller();
    if (!el?.isConnected) return;
    // A scroll right before a switch would be lost: absorb once more against
    // the layout the reader last saw, and remember what they were on.
    if (lastWritten !== undefined && Math.abs(el.scrollTop - lastWritten) >= 1) {
      const s = seen ?? { offsets: opts.layout.offsets(), ids: opts.layout.ids() };
      const p = { st: el.scrollTop, sh: el.scrollHeight, ch: el.clientHeight, orig: 0 };
      p.orig = measureOrigin(p.st);
      opts.remember(readPosition(p, s));
    }
  });

  return {
    reading,
    following: () => reading().pinned,
    top,
    origin: () => lastOrigin,
    gesturing,
    viewport,
    activeIndex: () => {
      const r = reading();
      if (r.pinned) return Math.max(0, opts.layout.ids().length - 1);
      return opts.layout.indexOf(r.turnId);
    },
    // A second search hit in the same row needs a write even when the
    // ordinary scroll signal deliberately ignores pixel-only changes.
    jumpToOffset: (rowId, offset) => place({ pinned: false, turnId: rowId, offset }, true),
    jumpTo: (turnId, align = "center") => {
      // A jump is the reader leaving the tail — the reading drops the pin, and
      // the apply effect lands it and re-lands it as measurements arrive, so
      // there is no settle loop.
      if (align === "start") {
        place({ pinned: false, turnId, offset: -JUMP_GAP });
        return;
      }
      const i = opts.layout.indexOf(turnId);
      const h = i >= 0 ? opts.layout.heightOf(i) : 0;
      place({ pinned: false, turnId, offset: -Math.max(0, (viewport() - h) / 2) });
    },
    toLatest: () => {
      place({ pinned: true });
    },
    absorb: () => {
      const el = opts.scroller();
      if (!el || !el.isConnected) return;
      const r = reading();
      // The DOM still shows `seen` — the layout the reader was last left at —
      // so a position read now is the true, unclamped one. With nothing
      // written yet, only an anchored reading is worth refreshing; a pinned
      // one is the tail wherever the DOM sits.
      const p = {
        st: el.scrollTop,
        sh: el.scrollHeight,
        ch: el.clientHeight,
        orig: 0,
      };
      p.orig = measureOrigin(p.st);
      const moved =
        lastWritten !== undefined
          ? Math.abs(p.st - lastWritten) >= 1
          : !r.pinned && p.ch > 0;
      if (moved) {
        const s = seen ?? { offsets: opts.layout.offsets(), ids: opts.layout.ids() };
        place(readPosition(p, s));
      }
      lastWritten = p.st;
      fresh = true;
    },
    onScroll: (el) => {
      // The owner's own write echoes back as a scroll event; it is not input.
      const st = el.scrollTop;
      if (lastWritten !== undefined && Math.abs(st - lastWritten) < 1) return;
      // Nor is the clamp's event, which arrives a frame after the write it
      // undid.
      const p = { st, sh: el.scrollHeight, ch: el.clientHeight, orig: 0 };
      if (isClamp({
        scrollTop: p.st,
        scrollHeight: p.sh,
        clientHeight: p.ch,
        lastWritten,
      })) return;
      // Which way the reader moved. `lastWritten` is the position this owner
      // last put on screen, so the difference is their own movement. The
      // direction matters only for the tail: an upward gesture must never be
      // re-read as "follow the tail" because the content shrank under it.
      if (lastWritten !== undefined) movingUp = st < lastWritten;
      p.orig = measureOrigin(p.st);
      const offsets = opts.layout.offsets();
      const ids = opts.layout.ids();
      place(readPosition(p, { offsets, ids }));
      lastWritten = p.st;
      setTop(p.st);
      seen = { offsets, ids };
      markGesture();
    },
  };
}
