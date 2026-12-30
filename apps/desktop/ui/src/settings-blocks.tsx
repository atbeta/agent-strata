import { createEffect, For, onCleanup, Show, type JSX } from "solid-js";
import { cn } from "@/lib/utils";
import { handleRovingKey } from "@/roving-key";

/**
 * The three shapes every settings section is built from. They live here rather
 * than inside settings.tsx because the provider and permission sections sit in the
 * same page and have to agree with it — a section heading that is one size in
 * one place and another size in the next reads as two apps in one window.
 */

/** The trigger for a picker dropdown: a quiet field that shows the choice. */
export const pickerTrigger =
  "h-[var(--control-sm)] w-full justify-between gap-3 border border-border/80 bg-background/40 px-2.5 text-sm hover:bg-secondary/50";

/** The name of a group of settings, quieter than any row inside it. */
export function Group(props: {
  label?: string;
  /** Inline count shown quietly beside the label, rather than stranded at the far right edge. */
  count?: number;
  /** One quiet line under the label — what the group is for. */
  hint?: string;
  /** The right end of the label line — a small action button. */
  aside?: JSX.Element;
  children: JSX.Element;
}) {
  return (
    <section class="mt-6">
      <Show when={props.label || props.aside}>
        <div class="flex items-center justify-between gap-3">
          <Show when={props.label} fallback={<span />}>
            <div class="flex items-baseline gap-2">
              <h2 class="text-xs font-medium text-foreground">{props.label}</h2>
              <Show when={props.count !== undefined}>
                <span class="text-2xs tabular-nums text-muted-foreground">{props.count}</span>
              </Show>
            </div>
          </Show>
          {props.aside}
        </div>
      </Show>
      <Show when={props.hint}>
        <p class="mt-1.5 text-2xs leading-5 text-muted-foreground">
          {props.hint}
        </p>
      </Show>
      <div class="mt-2.5">{props.children}</div>
    </section>
  );
}

/**
 * The bordered surface a group's Rows sit in. It pads horizontally and rules
 * a hairline between children; a card that holds list rows instead of Rows
 * passes `class="px-0"` and lets its rows pad themselves.
 */
export function Card(props: { children: JSX.Element; class?: string }) {
  return (
    <div
      class={cn(
        "divide-y divide-border/55 surface-card rounded-lg border border-border/65 bg-card px-4",
        props.class,
      )}
    >
      {props.children}
    </div>
  );
}

/**
 * One setting and its control. Wide rows put the control in a fixed column so
 * every row ends at the same x; narrow rows stack instead of crushing the label.
 * The column is `w-72` everywhere — wide enough for the widest chip set on the
 * page, so `controlClass` exists for the rare row that must exceed it, not for
 * rows that would rather hug their control: a page of right-aligned controls
 * stops at one shared edge or the alignment was decoration.
 */
export function Row(props: {
  label: string;
  /** Quiet inline metadata shown beside the label (size, timestamp, version). */
  meta?: string;
  hint?: string;
  /** Extra line under the hint — the result or error belonging to this row. */
  note?: JSX.Element;
  /** Control column width. A row whose control is wider than one chip-column
   *  needs more room or the chips wrap and leave an orphan on their own line. */
  controlClass?: string;
  children: JSX.Element;
}) {
  /**
   * A label with nothing under it is one line beside a control that is usually
   * taller — a segmented control is border, padding and a button. Top-aligning
   * the two left the label riding high, which is what a single word like
   * "主题" made obvious. A hint or a note is a block of text of its own, and
   * those still start at the top so the control lines up with the first line.
   */
  const single = () => props.hint === undefined && props.note === undefined;
  return (
    <div
      class={cn(
        "flex flex-col gap-3 py-[var(--settings-row-y)] @min-[560px]/main:flex-row @min-[560px]/main:justify-between @min-[560px]/main:gap-6",
        single() ? "@min-[560px]/main:items-center" : "@min-[560px]/main:items-start",
      )}
    >
      <div class="min-w-0">
        <div class="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
          <span class="text-sm font-normal text-foreground">{props.label}</span>
          <Show when={props.meta}>
            <span class="text-2xs tabular-nums text-muted-foreground">{props.meta}</span>
          </Show>
        </div>
        <Show when={props.hint}>
          <div class="mt-0.5 text-2xs leading-4 text-muted-foreground">{props.hint}</div>
        </Show>
        {props.note}
      </div>
      <div class={cn("flex max-w-full shrink-0 justify-end", props.controlClass ?? "w-72", "@max-[560px]/main:w-full @max-[560px]/main:justify-start")}>
        {props.children}
      </div>
    </div>
  );
}

/**
 * One choice among a few, as a single control. A row of cards gives a setting
 * that changes one value the visual weight of a decision that changes the app.
 */
export function Segmented(props: {
  label: string;
  value: string;
  options: { id: string; label: string }[];
  onChange: (id: string) => void;
}) {
  const selectedIndex = () => props.options.findIndex((option) => option.id === props.value);
  const items: HTMLButtonElement[] = [];
  let indicator!: HTMLSpanElement;
  // The positioned scroll container is also the offset parent, so scrolling
  // never needs to move the indicator separately from the labels.
  const align = () => {
    const item = items[selectedIndex()];
    indicator.hidden = !item?.offsetWidth;
    if (indicator.hidden || !item) return;
    indicator.style.transform = `translateX(${item.offsetLeft}px)`;
    indicator.style.width = `${item.offsetWidth}px`;
  };
  createEffect(align);
  createEffect(() => {
    if (typeof ResizeObserver === "undefined") return;
    const resize = new ResizeObserver(align);
    for (const item of items.slice(0, props.options.length)) resize.observe(item);
    onCleanup(() => resize.disconnect());
  });
  return (
    <div
      class="segments relative inline-flex max-w-full overflow-x-auto rounded-md border border-border p-0.5"
      role="radiogroup"
      aria-label={props.label}
    >
      <span ref={indicator} hidden aria-hidden="true" class="segment-indicator pointer-events-none absolute inset-y-0.5 left-0 bg-secondary" />
      {props.options.map((option, index) => (
        <button
          ref={(el) => (items[index] = el)}
          type="button"
          role="radio"
          aria-checked={props.value === option.id}
          tabIndex={Math.max(0, selectedIndex()) === index ? 0 : -1}
          class={`relative flex shrink-0 items-center whitespace-nowrap px-2.5 py-[var(--list-row-y)] text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring ${
            props.value === option.id
              ? "bg-secondary text-foreground"
              : "text-muted-foreground hover:bg-secondary/60 hover:text-foreground"
          }`}
          onClick={() => props.onChange(option.id)}
          onKeyDown={(event) => handleRovingKey(event, index, props.options, props.onChange, items)}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

/** A compact choice chip, for the sets too many to sit inside one control. */
export function pill(on: boolean): string {
  // One look for one-pick controls: the fill says selected, no ring — the
  // same surface Segmented uses, so a pill set and a segmented row read as
  // the same control drawn two ways.
  return `rounded-md border px-2.5 py-1 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
    on
      ? "border-transparent bg-secondary text-foreground"
      : "border-border text-muted-foreground hover:bg-secondary/60 hover:text-foreground"
  }`;
}

/**
 * The pill idiom as a whole — one choice among several, as separate chips
 * rather than one bordered container.
 *
 * `Segmented` covers the two- and three-option case; this covers the wider sets
 * (six font sizes, four leading presets) that would not fit inside one
 * control. It exists because each group was assembling the same radiogroup
 * wiring by hand, so the one row whose options overflowed the control column
 * and wrapped onto a second line was fixed by widening that single row — the
 * next wide set would have wrapped the same way. `wrap` stays on deliberately:
 * a set too wide for its column folds instead of spilling past the edge.
 */
export function PillGroup(props: {
  label: string;
  value: string;
  options: { id: string; label: string }[];
  onChange: (id: string) => void;
}) {
  const selectedIndex = () => Math.max(0, props.options.findIndex((option) => option.id === props.value));
  const items: HTMLButtonElement[] = [];
  return (
    <div
      class="flex flex-wrap justify-end gap-1.5"
      role="radiogroup"
      aria-label={props.label}
    >
      <For each={props.options}>
        {(option, index) => (
          <button
            ref={(el) => (items[index()] = el)}
            type="button"
            role="radio"
            aria-checked={props.value === option.id}
            tabIndex={selectedIndex() === index() ? 0 : -1}
            class={pill(props.value === option.id)}
            onClick={() => props.onChange(option.id)}
            onKeyDown={(event) => handleRovingKey(event, index(), props.options, props.onChange, items)}
          >
            {option.label}
          </button>
        )}
      </For>
    </div>
  );
}
