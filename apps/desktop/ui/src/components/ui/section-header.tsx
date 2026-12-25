import { Show, type JSX } from "solid-js";
import { cn } from "@/lib/utils";
import { Icon, type Name } from "@/icons";

export function PageSectionHeader(props: { label: string; count?: number; class?: string }) {
  return (
    <h2 class={cn("text-xs font-medium tracking-[0.01em] text-muted-foreground", props.class)}>
      {props.label}
      <Show when={props.count !== undefined}>
        <span class="ml-1.5 tabular-nums text-faint-foreground">{props.count}</span>
      </Show>
    </h2>
  );
}

/**
 * A sidebar group header: a label, how many rows it holds, and an optional
 * right-aligned hint (a path, in mono).
 *
 * Two shapes, one element. A group in the list is a row the same height as
 * the sessions under it, open or folded, so opening one does not change the
 * list's beat. A lane above the list stays a small label instead.
 *
 * `onToggle` makes the whole row a collapse control with a chevron; without
 * it the header stays inert text.
 */
export function SectionHeader(props: {
  label: string;
  count?: number;
  hint?: string;
  /** Long-form hover text; falls back to the hint. */
  title?: string;
  open?: boolean;
  onToggle?: () => void;
  /** `onToggle` normally draws a chevron. A group with a leading icon keeps
      that arrow quiet instead: the icon is the row at rest, and the arrow
      replaces it under the pointer. */
  chevron?: boolean;
  /** A glyph before the label — a folder for project groups. When the row
      folds, the fold arrow replaces this glyph under the pointer. */
  icon?: Name;
  /** Announce the pinned state without adding another icon beside the count. */
  pinnedLabel?: string;
  /** An inline control at the row's right edge — a group-level action that is
      not part of the fold toggle (a "+" to start a session in this project). */
  action?: JSX.Element;
  /**
   * A lane above the list, not one of a run of groups. It keeps the label
   * shape when folded, and says it folds with a chevron that appears beside
   * the label on hover rather than a permanent one in front of it: a folded
   * lane drawn as a row reads as a fourth nav item stacked on the section
   * label below, and a leading glyph pushes its label out of line with that
   * section's.
   */
  lane?: boolean;
  class?: string;
}) {
  /** A folder or branch glyph is the row's quiet face; the fold arrow is the
      face it shows under the pointer. Both live in the same fixed square, so
      the label never moves when one replaces the other. */
  const foldsOnIcon = () =>
    props.onToggle !== undefined && !props.lane && props.chevron === false && props.icon !== undefined;
  const inner = () => (
    <>
      <Show when={props.icon}>
        {(name) => (
          <span
            data-pinned={props.pinnedLabel ? "" : undefined}
            class={cn(
              "relative flex size-3.5 shrink-0 items-center justify-center",
              props.pinnedLabel ? "text-primary" : "text-muted-foreground",
            )}
          >
            <Icon
              name={name()}
              class={cn(
                "size-3.5",
                props.pinnedLabel && name() === "folder" && "fill-primary/18",
                foldsOnIcon() &&
                  "sidebar-folder-icon transition-opacity group-hover/hdr:opacity-0 group-focus-visible/hdr:opacity-0",
              )}
            />
            <Show when={foldsOnIcon()}>
              <Icon
                name="chevron"
                class={cn(
                  "sidebar-folder-chevron absolute inset-0 size-3.5 text-muted-foreground opacity-0 transition-[opacity,transform] group-hover/hdr:opacity-100 group-focus-visible/hdr:opacity-100",
                  !props.open && "-rotate-90",
                )}
              />
            </Show>
          </span>
        )}
      </Show>
      <span
        class={cn(
          "min-w-0 truncate text-xs",
          props.icon && !props.lane ? "font-semibold text-foreground" : "font-medium text-muted-foreground",
        )}
      >
        {props.label}
      </span>
      <Show when={props.count !== undefined}>
        <span class="shrink-0 font-mono text-2xs text-faint-foreground tabular-nums">
          {props.count}
        </span>
      </Show>
      <Show when={props.pinnedLabel}>
        {(label) => <span class="sr-only">{label()}</span>}
      </Show>
      <Show when={props.hint}>
        {/* Truncates from the start: a path's distinguishing end is its tail,
            and the end is what a narrow rail used to cut off. The bdi keeps
            the string's own direction — without it the rtl box reorders the
            neutral ~ and / to the wrong end. */}
        <span dir="rtl" class="min-w-0 flex-1 truncate text-right font-mono text-2xs text-faint-foreground">
          <bdi dir="ltr">{props.hint}</bdi>
        </span>
      </Show>
    </>
  );
  return (
    <h2
      data-section-hdr={props.onToggle && !props.lane ? "" : undefined}
      class={cn(
        "flex gap-1.5 px-2",
        props.onToggle && !props.lane
          ? "h-[var(--list-row-height)] items-center rounded-md transition-colors hover:bg-secondary/70 focus-within:bg-secondary/70"
          : "items-baseline pt-2.5 pb-1",
        props.class,
      )}
      title={props.title ?? props.hint}
    >
      <Show when={props.onToggle !== undefined} fallback={inner()}>
        <button
          type="button"
          class={cn(
            "group/hdr flex min-w-0 flex-1 items-center gap-2 text-left",
            props.lane ? "h-6" : "h-full",
          )}
          aria-expanded={props.open}
          onClick={() => props.onToggle!()}
        >
          <Show when={props.chevron !== false && !props.lane}>
            <span class="flex size-3.5 shrink-0 items-center justify-center">
              <Icon
                name="chevron"
                class={cn(
                  "size-3 shrink-0 text-faint-foreground transition-transform group-hover/hdr:text-muted-foreground",
                  props.open === false && "-rotate-90",
                )}
              />
            </span>
          </Show>
          {inner()}
          <Show when={props.chevron !== false && props.lane}>
            {/* The lane is a label at rest, so the chevron waits for the
                pointer instead of sitting in front of the label — it still
                takes its space, so nothing jumps when it appears. */}
            <Icon
              name="chevron"
              class={cn(
                "sidebar-lane-chevron size-3 shrink-0 text-faint-foreground opacity-0 transition-[opacity,transform] group-hover/hdr:opacity-100 group-focus-visible/hdr:opacity-100",
                props.open === false && "-rotate-90",
              )}
            />
          </Show>
        </button>
      </Show>
      <Show when={props.action}>{(a) => a()}</Show>
    </h2>
  );
}
