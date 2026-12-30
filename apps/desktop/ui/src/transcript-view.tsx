/**
 * The transcript itself, shared by the focused pane and every peer pane.
 *
 * Both panes used to build this whole column for themselves — the scroller,
 * the windowed list, the prompt rail, the way back to the latest turn — and
 * they did not build it the same way, which is how a reader's place got lost
 * between them. There is one of each here now.
 *
 * Everything that decides where the reader stands is rebuilt for each
 * (pane, session): a fresh row layout and a fresh scroll owner. Nothing about
 * the scroll position survives a switch — a session opened in a pane carries
 * no scroll state over from the one it replaces, which is the failure where a
 * pane that had been scrolled up opened the next conversation at its head.
 * What does survive is the remembered reading for that pair, and the row
 * heights already measured there.
 */
import { createEffect, createMemo, createSignal, onCleanup, Show, untrack, type JSX } from "solid-js";
import type { ContentBlock, SearchHit, Turn } from "./api";
import { clearSearchTarget, locateHit, searchTarget, searchTerms } from "./search-target";
import { revealHit } from "./search-reveal";
import { Virtual, type MissedHeight } from "./virtual";
import { warmMarkdown } from "./md";
import { readThinkingOpen } from "./thinking";
import { createRowLayout } from "./row-layout";
import { createScrollOwner } from "./scroll-owner";
import {
  ROW_ESTIMATE,
  ROW_GAP,
  layoutKey,
  readDisclosure,
  readRowHeights,
  recallReading,
  rememberReading,
  turnMode,
  writeRowHeight,
} from "./transcript-layout";
import { scrollCoalescer } from "./scroll-frame";
import { createWheelSmoother, type WheelSmoother } from "./smooth-wheel";
import { DisclosureContext } from "./disclosure";
import { ContentSashes, LoadingTranscript } from "./content-sashes";
import { PromptNavigator } from "./prompt-navigator";
import { promptAt, promptEntries, type PromptEntry } from "./prompt-outline";
import { contentW } from "./session-chrome";
import { Tip } from "./tip";
import { PendingDots } from "./pending-dots";
import { Button } from "@/components/ui/button";
import { Icon } from "./icons";
import { t } from "./i18n";
import { createIds } from "./turn-ids";
import { estimateSegmentHeight, turnSegments, type TurnPart, type TurnSegment } from "./turn-segments";
import { explain, fadeSignal } from "./errors";
import { recordError } from "./error-log";
import { PathActions, resolveTarget, revealResolved, type PathApi } from "./path-link";

export interface TranscriptApi {
  jumpToHit: (hit: SearchHit, query: string) => void;
  jumpTo: (turnId: string, align?: "start" | "center") => void;
  jumpToIndex: (index: number, align?: "start" | "center") => void;
  toLatest: () => void;
}

/**
 * A path that could not be opened, and where to say so.
 *
 * The position is measured from the column, not the window, so the notice
 * follows the transcript it belongs to. `centered` is the fallback for a
 * failure with no anchor to point at.
 */
type PathNotice = { text: string; x: number; y: number; centered: boolean };

/**
 * How long a failed path stays on screen.
 *
 * Shorter than the general action line: the notice answers one click, and
 * the reader is still looking at the path they clicked. Long enough to read a
 * sentence, short enough that it is not there when they look again.
 */
const NOTICE_MS = 4_000;

/** One missed-height record a minute is enough to know the safety net fired. */
const MISSED_HEIGHT_LOG_MS = 60_000;

export function TranscriptView(props: {
  paneId: string;
  sessionId: string;
  turns: readonly Turn[];
  /** A resolved trace snapshot ends at the selected event. */
  replay?: boolean;
  /** false → <LoadingTranscript /> */
  ready: boolean;
  /** Shown when ready and turns.length === 0. */
  empty: JSX.Element;
  /** Outline allowed — it still needs >= 2 prompts. */
  nav: boolean;
  /** "Back to latest" button allowed (default true). */
  latest?: boolean;
  generating: boolean;
  /** The wrapper's layout classes, which differ between the two panes. */
  class?: string;
  /** Whether this turn is the session's live working turn. Used once, when
   *  the turn's layout mode is first latched; after that the latch answers. */
  turnLive?: (turn: Turn) => boolean;
  /** Whether a child session still needs the reader; keeps its activity run open. */
  childAttention?: (sessionId: string) => boolean;
  /** One turn segment; the <div data-turn-id data-row-id> wrapper is added here. */
  renderTurn: (turn: () => Turn, part: () => TurnPart) => JSX.Element;
  /** Receives the imperative handle once, and again on each remount. */
  api?: (a: TranscriptApi) => void;
  /**
   * Scroll gesture and whether the reader is on the tail. The session uses
   * this to hold transcript writes until the gesture ends.
   */
  onScrollGate?: (gate: { gesturing: boolean; following: boolean }) => void;
  /** The session's workspace — anchors relative paths in the transcript. */
  workspace?: () => string | undefined;
  /** Open a workspace-relative path in the session's right rail. Without this
   *  there is nothing to open into, and paths stay plain text. */
  onOpenPath?: (rel: string) => void;
}): JSX.Element {
  /**
   * What a path in this transcript can do. Nothing to open into without
   * onOpenPath — a peer pane gets no rail — so there is no context at all and
   * the paths stay text rather than dead links.
   */
  const [pathErr, setPathErr] = fadeSignal<PathNotice | undefined>(undefined, NOTICE_MS);
  let column: HTMLDivElement | undefined;

  /**
   * Whether the reader is scrolling right now.
   *
   * The scroll owner knows — it is the thing that times the gesture — but it
   * lives inside the transcript, and the path actions sit above it. This
   * mirrors it, so "not while the reader scrolls" is one question with one
   * answer.
   */
  const [gesturing, setGesturing] = createSignal(false);
  /**
   * Work that waits for the reader to stop scrolling.
   *
   * The listeners stay on the list: every gesture that ends sends them
   * through again, because a path that was off screen a moment ago may be on
   * screen now.
   */
  const waiting: (() => void)[] = [];

  /**
   * Where a failed path lands.
   *
   * The notice follows the click: a reader who clicked a path wants to know
   * about *that* path, and a line at the bottom of a column they have
   * scrolled away from answers a question they are no longer looking at.
   */
  const notice = (text: string, anchor?: HTMLElement) => {
    const base = column?.getBoundingClientRect();
    const at = anchor?.getBoundingClientRect();
    if (!base || !at) {
      setPathErr({ text, x: 0, y: 0, centered: true });
      return;
    }
    // Kept inside the column: a notice that hangs off the edge is a notice
    // the reader cannot read.
    const x = Math.min(
      Math.max(at.left + at.width / 2 - base.left, 90),
      Math.max(base.width - 90, 90),
    );
    const y = Math.max(at.top - base.top, 24);
    setPathErr({ text, x, y, centered: false });
  };

  const pathApi: PathApi | undefined = props.onOpenPath
    ? {
        open: (raw, anchor) => {
          const target = resolveTarget(raw, props.workspace?.());
          if (target.rel !== undefined) {
            props.onOpenPath!(target.rel);
            return;
          }
          if (target.abs !== undefined) {
            void revealResolved(raw, props.workspace?.()).catch((e) => notice(explain(e, "error.path"), anchor));
            return;
          }
          notice(t("path.missing"), anchor);
        },
        revealable: (raw) => resolveTarget(raw, props.workspace?.()).abs !== undefined,
        reveal: (raw) => {
          void revealResolved(raw, props.workspace?.()).catch((e) => notice(explain(e, "error.path")));
        },
        workspace: () => props.workspace?.(),
        // A path is only asked about when the reader is not moving the
        // column: a row that mounts mid-scroll is not worth a round-trip, and
        // the answer would land while the row is off screen.
        blocked: () => gesturing(),
        onReady: (fn) => {
          waiting.push(fn);
        },
      }
    : undefined;

  const paneKey = () => layoutKey(props.paneId, props.sessionId);
  return (
    <div
      class={`transcript-view relative flex flex-1 flex-col ${props.class ?? ""}`}
      style={{ "--reading-width": `${contentW()}px` }}
      ref={(el) => (column = el)}
    >
      {/* Each replay starts at its own tail, even after scrolling up or
          selecting another event in the same turn. Keep its partial row
          heights and reading out of the live pane's cache. */}
      <Show when={props.replay ? props.turns : paneKey()} keyed>
        {(columnKey) => {
          const replay = typeof columnKey !== "string";
          const key = replay ? paneKey() : columnKey;
          // A replay is a still column even while the live session behind it
          // continues. Keep its mode latch out of the live transcript's key:
          // grouped there must never make the live working turn regroup.
          const modeKey = replay ? `${key}:replay` : key;
          const modeOf = (turn: Turn) =>
            turnMode(modeKey, turn.turn_id, () =>
              untrack(() =>
                props.turnLive?.(turn) === true || turn.assistant.some((m) => m.partial)
                  ? "plain"
                  : "grouped",
              ),
            );
          const entries = createMemo<PromptEntry[]>((prev) => promptEntries(props.turns, prev));
          const showNav = () => props.nav && entries().length >= 2;
          // Rows are turn segments: a turn of hundreds of messages is mounted
          // as many small rows instead of one it takes hundreds of ms to build.
          const segments = createMemo<TurnSegment[]>((prev) =>
            turnSegments(props.turns, prev, modeOf, props.childAttention),
          );
          const ids = createIds(segments, (s) => s.id);
          const layout = createRowLayout({
            ids,
            estimate: ROW_ESTIMATE,
            estimates: () => estimates(),
            gap: ROW_GAP,
            // A turn's later segments continue the row above them; the turn
            // gap is between turns, not every SEGMENT_MESSAGES messages.
            joined: (i) => (segments()[i + 1]?.part ?? 0) > 0,
            ...(!replay && {
              seed: readRowHeights(key),
              onHeight: (id, height) => writeRowHeight(key, id, height),
            }),
          });
          /**
           * How tall each row is expected to be, for the rows not yet measured.
           *
           * The same map while the numbers hold: a new one rebuilds the prefix
           * sum and re-runs the owner's write. A measured row is left out — its
           * estimate is never read, and the row a reply streams into is measured
           * from its first frame and grows on every tick.
           */
          const estimates = createMemo<ReadonlyMap<string, number>>((prev) => {
            let same = prev !== undefined;
            let count = 0;
            for (const seg of segments()) {
              if (layout.isMeasured(seg.id)) continue;
              count += 1;
              if (same && prev!.get(seg.id) !== estimateSegmentHeight(seg)) same = false;
            }
            if (same && prev!.size === count) return prev!;
            const next = new Map<string, number>();
            for (const seg of segments()) {
              if (!layout.isMeasured(seg.id)) next.set(seg.id, estimateSegmentHeight(seg));
            }
            return next;
          });
          /**
           * The markdown a segment will draw, parsed ahead of it. A reply
           * still being written is skipped — it mounts on screen and is new on
           * every token — and a thought only when thoughts open by default.
           * User prompts are plain text and never read the markdown cache.
           */
          const warmSegment = (seg: TurnSegment) => {
            const thoughts = readThinkingOpen();
            const text = (blocks: readonly ContentBlock[] | undefined) => {
              for (const b of blocks ?? []) {
                if (b.type === "text" || (thoughts && b.type === "thinking")) warmMarkdown(b.text);
              }
            };
            for (let i = seg.msgFrom; i < seg.msgTo; i++) {
              const m = seg.turn.assistant[i];
              if (m && !m.partial) text(m.content);
            }
          };
          let scroller: HTMLDivElement | undefined;
          let host: HTMLDivElement | undefined;
          // A notch of a discrete mouse wheel lands eased instead of in one
          // hard jump; trackpad pans, jumps and drags never reach it (see the
          // module). One per scroller, so peer panes each ease their own.
          let wheel: WheelSmoother | undefined;
          const owner = createScrollOwner({
            scroller: () => scroller,
            host: () => host,
            layout,
            ...(replay ? { initial: { pinned: true }, remember: () => {} } : {
              initial: recallReading(key) ?? { pinned: true },
              remember: (reading) => rememberReading(key, reading),
            }),
            // An owner write during an ease is a correction under the reader,
            // not input: stand aside until the notch has been spent.
            suspended: () => wheel?.active() ?? false,
            // The correction that keeps the reader's row where it is goes
            // through the ease: a write of the owner's own would be read as a
            // foreign scroll and stop the notch, and the content would move
            // under the reader until it was spent.
            correct: (delta) => wheel?.nudge(delta),
          });
          const onScroll = scrollCoalescer(owner.onScroll);
          onCleanup(() => wheel?.dispose());
          createEffect(() => {
            const g = owner.gesturing();
            // The path actions live above the transcript and ask whether the
            // reader is moving the column; the owner is the only thing that
            // knows.
            setGesturing(g);
            props.onScrollGate?.({
              gesturing: g,
              following: owner.following(),
            });
            // The gesture ended: whatever was waiting for the reader to stop
            // can run now — and whatever was waiting for the reader to reach
            // a path can look again.
            if (!g) {
              for (const fn of waiting) fn();
            }
          });
          // Memoized so the rail's ticks compare a stable id: computing it
          // per read ran the outline lookup once per tick per frame. With the
          // memo, a scroll that never crosses a prompt boundary changes
          // nothing.
          const activeId = createMemo(() => {
            if (owner.following()) return entries().at(-1)?.turnId;
            // The owner's index is a row index now; the outline counts turns.
            const turnIndex = segments()[owner.activeIndex()]?.turnIndex ?? 0;
            return promptAt(entries(), turnIndex)?.turnId;
          });
          // Only feather the top once content actually extends past the top edge,
          // so a short conversation keeps its first turn completely crisp.
          const topFade = createMemo(() => {
            if (!props.ready || props.turns.length === 0) return false;
            if (owner.following()) return layout.end() > owner.viewport() + 2;
            return owner.top() > 2;
          });

          let cancelReveal: (() => void) | undefined;
          onCleanup(() => cancelReveal?.());
          const handle: TranscriptApi = {
            jumpToHit: (hit, query) => {
              cancelReveal?.();
              const terms = searchTerms(hit, query);
              const location = locateHit(props.turns, hit, terms);
              const missing = () => notice(t("session.search.unavailable"));
              if (!location || !scroller) return missing();
              wheel?.cancel();
              cancelReveal = revealHit(scroller, owner, location, terms, missing);
            },
            jumpTo: (turnId, align) => {
              wheel?.cancel();
              owner.jumpTo(turnId, align);
            },
            jumpToIndex: (index, align) => {
              const id = props.turns[Math.round(index)]?.turn_id;
              if (id) {
                wheel?.cancel();
                owner.jumpTo(id, align);
              }
            },
            toLatest: () => {
              wheel?.cancel();
              owner.toLatest();
            },
          };
          createEffect(() => {
            // Focus hands this list to search without mounting a new one. The
            // list may have been born while another pane was the route.
            const register = props.api;
            if (register) register(handle);
          });

          // A cold open can show a tail preview first. Only the focused pane
          // with the complete live transcript can consume a global request.
          createEffect(() => {
            const target = searchTarget();
            if (!target || target.sessionId !== props.sessionId || !props.api || replay || !props.ready || !props.nav) return;
            clearSearchTarget();
            untrack(() => handle.jumpToHit(target.hit, target.query));
          });

          // The repair already happened by the time this fires; the record is
          // for knowing how often the observer missed, not for fixing the row.
          let missedHeightLoggedAt: number | undefined;
          const logMissedHeight = (m: MissedHeight) => {
            const at = Date.now();
            if (missedHeightLoggedAt !== undefined && at - missedHeightLoggedAt < MISSED_HEIGHT_LOG_MS) return;
            missedHeightLoggedAt = at;
            untrack(() => {
              recordError({
                kind: "error",
                error: "transcript row height changed without a ResizeObserver report",
                where: `sessionId=${props.sessionId} rowId=${m.id} laid=${m.laid} real=${m.real} via=${m.via} sinceReport=${m.sinceReport ?? "never"} following=${owner.following()} generating=${props.generating} gesturing=${gesturing()} document.visibilityState=${document.visibilityState}`,
              });
            });
          };

          return (
            <DisclosureContext.Provider value={readDisclosure(key)}>
              <PathActions.Provider value={pathApi}>
              <ContentSashes />
              <div
                ref={(el) => {
                  scroller = el;
                  wheel?.dispose();
                  wheel = createWheelSmoother(el);
                }}
                // overflow-anchor: Chromium's scroll anchoring is a second
                // owner — it moves scrollTop on its own when the content's
                // height changes, and the owner would absorb that as a reader
                // scroll and unpin them. The owner does the compensating now.
                // The mask is as tall as the content's bottom padding (`py-4`),
                // so at the tail nothing but padding fades; the dock below is a
                // sibling, and a gradient painted on it has nothing under it.
                class="min-h-0 flex-1 overflow-x-hidden overflow-y-auto [overflow-anchor:none]"
                data-transcript-scroller=""
                data-with-outline={showNav() ? "" : undefined}
                onScroll={onScroll}
              >
                <div
                  class={`reading-column mx-auto w-full py-4${
                    props.turns.length === 0 ? " flex min-h-full flex-col" : ""
                  }`}
                  style={{ "--reading-width": `${contentW()}px` }}
                >
                  <Show when={props.ready} fallback={<LoadingTranscript />}>
                    <Show when={props.turns.length > 0} fallback={props.empty}>
                      {/* The wrapper marks where the list starts inside the
                          scroller's content — the owner's `origin`. */}
                      <div ref={(el) => (host = el)}>
                        <Virtual
                          items={segments()}
                          id={(seg) => seg.id}
                          layout={layout}
                          commit={(heights) => {
                            // Absorb against the layout the reader is looking
                            // at *before* it changes — otherwise the write's
                            // clamp reads as a scroll when the owner applies.
                            owner.absorb();
                            layout.commit(heights);
                          }}
                          top={() => {
                            // Following means the tail, including the frames
                            // before the owner has measured the viewport or
                            // written the position — a window built on the
                            // scroller's 0 paints the head on the way there.
                            if (owner.following()) {
                              return Math.max(0, layout.end() - Math.max(0, owner.viewport()));
                            }
                            // origin is the value this scroll pass already measured.
                            return owner.top() - owner.origin();
                          }}
                          viewport={owner.viewport}
                          warm={warmSegment}
                          missed={logMissedHeight}
                        >
                          {(seg) => (
                            <div data-turn-id={seg().turn.turn_id} data-row-id={seg().id}>
                              {/* Untracked for the reason `Virtual` gives: a turn
                                  built inside an expression that reads the
                                  segment is torn down and built again whenever
                                  the segment changes — every snapshot, for the
                                  turn a reply is streaming into. */}
                              {untrack(() => props.renderTurn(() => seg().turn, () => seg()))}
                            </div>
                          )}
                        </Virtual>
                      </div>
                    </Show>
                  </Show>
                </div>
              </div>
              {/* Top and bottom edges fade instead of cutting a line in half.
                  Both are overlays, never a mask on the scroller: masking the
                  scroller re-composited it on every streamed frame (bench flow
                  D, running-tail maxGap 15 → 61ms in WebKit). */}
              <div
                aria-hidden="true"
                class={`pointer-events-none absolute inset-x-0 top-0 h-7 bg-gradient-to-b from-background via-background/75 to-transparent transition-opacity duration-150 ${
                  topFade() ? "opacity-100" : "opacity-0"
                }`}
              />
              <div
                aria-hidden="true"
                class="pointer-events-none absolute inset-x-0 bottom-0 h-10 bg-gradient-to-t from-background via-background/85 to-transparent"
              />

              <Show when={showNav()}>
                <PromptNavigator
                  entries={entries()}
                  activeId={activeId()}
                  onSelect={(turnId) => {
                    wheel?.cancel();
                    owner.jumpTo(turnId, "start");
                  }}
                />
              </Show>

              <Show
                when={
                  props.ready &&
                  props.latest !== false &&
                  !owner.following() &&
                  props.turns.length > 0
                }
              >
                <Tip label={t("nav.latest")} class="jump-to-latest absolute left-1/2 z-20 -translate-x-1/2">
                  <Button
                    type="button"
                    variant="secondary"
                    size="icon"
                    aria-label={t("nav.latest")}
                    aria-description={props.generating ? t("status.running") : undefined}
                    class="group/latest surface-popover size-8 rounded-full border border-input bg-popover text-foreground/85 hover:border-foreground/25 hover:bg-popover hover:text-foreground"
                    onClick={() => {
                      wheel?.cancel();
                      owner.toLatest();
                    }}
                  >
                    <Show when={props.generating}>
                      <PendingDots class="gap-0.5 group-hover/latest:hidden group-focus-visible/latest:hidden" />
                    </Show>
                    <Icon
                      name="arrow-down"
                      class={props.generating
                        ? "hidden size-4 group-hover/latest:block group-focus-visible/latest:block"
                        : "size-4"}
                    />
                  </Button>
                </Tip>
              </Show>

              {/* A path that resolved to nothing reachable gets a fading word
                  where the click happened, not at the foot of a column the
                  reader may have scrolled away from. */}
              <Show when={pathErr()}>
                {(e) => (
                  <p
                    class="surface-popover absolute z-30 -translate-x-1/2 rounded-md bg-popover px-3 py-1.5 text-xs text-destructive"
                    classList={{ "-translate-y-full": !e().centered }}
                    style={{
                      left: e().centered ? "50%" : `${e().x}px`,
                      top: e().centered ? "auto" : `${e().y}px`,
                      bottom: e().centered ? "4rem" : "auto",
                    }}
                  >
                    {e().text}
                  </p>
                )}
              </Show>
              </PathActions.Provider>
            </DisclosureContext.Provider>
          );
        }}
      </Show>
    </div>
  );
}
