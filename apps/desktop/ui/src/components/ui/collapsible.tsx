import { createEffect, createSignal, on, onCleanup, Show, type JSX } from "solid-js";
import { cn } from "@/lib/utils";

/**
 * Inspect whether CSS transitions are active on `el`.
 *
 * Returns 0 in reduced-motion mode or headless DOM environments (like jsdom)
 * where stylesheets do not compute transition durations, so collapse/expand
 * settles synchronously without hanging timers.
 */
function transitionDurationMs(el: HTMLElement | undefined): number {
  if (!el || typeof window === "undefined") return 0;
  if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return 0;
  const raw = getComputedStyle(el).transitionDuration;
  if (!raw) return 0;
  let maxMs = 0;
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    const num = Number.parseFloat(trimmed);
    if (!Number.isFinite(num) || num <= 0) continue;
    const ms = trimmed.endsWith("ms") ? num : num * 1000;
    if (ms > maxMs) maxMs = ms;
  }
  // Ignore the 0.01ms reduced-motion floor defined in theme.css.
  return maxMs > 1 ? maxMs : 0;
}

/**
 * Smooth vertical disclosure driven by CSS `grid-template-rows: 0fr -> 1fr`.
 *
 * - Closed disclosures stay unmounted (zero DOM cost for folded sidebar groups).
 * - Already-open disclosures render settled on initial mount with no entrance motion.
 * - Closing holds the mount with `inert` until `grid-template-rows` finishes
 *   collapsing, then unmounts cleanly.
 * - Once settled open, inner overflow opens to `visible` so focus rings and
 *   shadows on edge items are never clipped.
 */
export function Collapsible(props: {
  open: boolean;
  id?: string;
  class?: string;
  innerClass?: string;
  children: JSX.Element;
}) {
  const initiallyOpen = props.open;
  const [present, setPresent] = createSignal(initiallyOpen);
  const [expanded, setExpanded] = createSignal(initiallyOpen);
  const [settled, setSettled] = createSignal(initiallyOpen);

  let wrapperEl: HTMLDivElement | undefined;
  let rafId: number | undefined;
  let timerId: ReturnType<typeof setTimeout> | undefined;

  const cancelPending = () => {
    if (rafId !== undefined) {
      cancelAnimationFrame(rafId);
      rafId = undefined;
    }
    if (timerId !== undefined) {
      clearTimeout(timerId);
      timerId = undefined;
    }
  };

  const unmount = () => {
    setSettled(false);
    setExpanded(false);
    setPresent(false);
    wrapperEl = undefined;
  };

  createEffect(
    on(
      () => props.open,
      (isOpen) => {
        cancelPending();
        if (isOpen) {
          if (present()) {
            // Re-opening mid-close: reverse smoothly from current mid-flight height.
            setSettled(false);
            setExpanded(true);
            const duration = transitionDurationMs(wrapperEl);
            if (duration === 0) {
              setSettled(true);
            } else {
              timerId = setTimeout(() => {
                timerId = undefined;
                if (props.open && expanded()) setSettled(true);
              }, duration + 60);
            }
            return;
          }
          setExpanded(false);
          setSettled(false);
          setPresent(true);
          const duration = transitionDurationMs(wrapperEl);
          if (duration === 0) {
            setExpanded(true);
            setSettled(true);
            return;
          }
          // Commit the `0fr` start frame before flipping to `1fr`.
          wrapperEl?.getBoundingClientRect();
          rafId = requestAnimationFrame(() => {
            rafId = undefined;
            if (!props.open) return;
            setExpanded(true);
            const openMs = Math.max(duration, transitionDurationMs(wrapperEl));
            timerId = setTimeout(() => {
              timerId = undefined;
              if (props.open && expanded()) setSettled(true);
            }, openMs + 60);
          });
        } else {
          if (!present()) return;
          // Closed before the opening frame even started: unmount right away.
          if (!expanded()) {
            unmount();
            return;
          }
          const duration = transitionDurationMs(wrapperEl);
          if (duration === 0) {
            unmount();
            return;
          }
          setSettled(false);
          setExpanded(false);
          timerId = setTimeout(() => {
            timerId = undefined;
            if (!props.open) unmount();
          }, duration + 60);
        }
      },
      { defer: true },
    ),
  );

  onCleanup(cancelPending);

  const onTransitionEnd = (event: TransitionEvent) => {
    if (event.target !== wrapperEl) return;
    if (event.propertyName !== "grid-template-rows") return;
    cancelPending();
    if (props.open) setSettled(true);
    else unmount();
  };

  return (
    <Show when={present()}>
      <div
        ref={(el) => {
          wrapperEl = el;
        }}
        id={props.id}
        class={cn("collapse-grid", props.class)}
        data-open={expanded() ? "" : undefined}
        data-settled={settled() ? "" : undefined}
        inert={!props.open}
        onTransitionEnd={onTransitionEnd}
      >
        <div class={cn("collapse-inner", props.innerClass)}>{props.children}</div>
      </div>
    </Show>
  );
}
