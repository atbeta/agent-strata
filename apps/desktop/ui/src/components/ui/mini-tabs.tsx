import { For, onCleanup, Show, splitProps, type JSX } from "solid-js";
import { cn } from "@/lib/utils";
import { Icon, type Name } from "@/icons";
import { handleRovingKey } from "@/roving-key";

export type MiniTab = {
  id: string;
  label: string;
  icon?: Name;
  count?: number;
  /** Shows a live status dot beside the count (e.g. running background processes). */
  live?: boolean;
  title?: string;
};

/**
 * The compact switcher — two or three words where one of them is on, at panel
 * scale. `Segmented` in settings-blocks is the same idea at settings scale and
 * this is deliberately not a variant of it: that one is a bordered container
 * with room for a swatch, this one has no container and reads as part of the
 * bar it sits in.
 *
 * `variant="bar"` lifts the same roving tablist contract into a full-height
 * `h-9` panel header with a bottom indicator bar, replacing the stacked
 * title + pill-strip header the right rail used to carry.
 *
 * `kind` exists because the two contracts are genuinely different rather than
 * accidentally so. `tabs` reveals a panel that stays mounted, so it answers
 * `aria-selected` against a `tablist`. `radio` picks one value out of a set
 * that never shows all of it at once, so it answers `aria-checked` inside a
 * `radiogroup`. They look the same on screen; the wiring differs.
 */
export function MiniTabs(raw: {
  value: string;
  options: MiniTab[];
  onChange: (id: string) => void;
  kind?: "tabs" | "radio";
  variant?: "pill" | "bar";
  /** A radio group is named by this; tabs can also use it. */
  label?: string;
  /** The panel controlled by `kind="tabs"`. */
  panelId?: string;
  class?: string;
  children?: JSX.Element;
}) {
  const [local, rest] = splitProps(raw, [
    "value",
    "options",
    "onChange",
    "kind",
    "variant",
    "label",
    "panelId",
    "class",
    "children",
  ]);
  const kind = () => local.kind ?? "radio";
  const bar = () => local.variant === "bar";
  const selectedIndex = () => Math.max(0, local.options.findIndex((option) => option.id === local.value));
  // Keyed on the id, not the option object. Callers rebuild the array whenever
  // a neighbouring count changes — the rail does it on every transcript tick —
  // and `<For>` throws a button away when its object is a new one. The press
  // that was on it never becomes a click, and the selected chip flashes.
  const buttons = new Map<string, HTMLButtonElement>();
  const navigate = (event: KeyboardEvent, id: string) => {
    const options = local.options;
    const index = options.findIndex((option) => option.id === id);
    handleRovingKey(
      event,
      index,
      options,
      local.onChange,
      options.map((option) => buttons.get(option.id)),
    );
  };
  return (
    <div
      class={cn("flex items-center", bar() ? "h-full gap-0" : "gap-0.5", local.class)}
      role={kind() === "tabs" ? "tablist" : "radiogroup"}
      aria-label={local.label}
      {...rest}
    >
      <For each={local.options.map((option) => option.id)}>
        {(id) => {
          const option = () => local.options.find((item) => item.id === id);
          onCleanup(() => buttons.delete(id));
          return (
            <Show when={option()}>
              {(item) => {
                const active = () => local.value === id;
                return (
                  <button
                    ref={(el) => buttons.set(id, el)}
                    type="button"
                    role={kind() === "tabs" ? "tab" : "radio"}
                    id={kind() === "tabs" && local.panelId ? `${local.panelId}-tab-${id}` : undefined}
                    aria-controls={kind() === "tabs" ? local.panelId : undefined}
                    aria-selected={kind() === "tabs" ? active() : undefined}
                    aria-checked={kind() === "radio" ? active() : undefined}
                    tabIndex={selectedIndex() === local.options.findIndex((item) => item.id === id) ? 0 : -1}
                    class={
                      bar()
                        ? `relative inline-flex h-full shrink-0 items-center gap-1.5 whitespace-nowrap px-2.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring ${
                            active()
                              ? "text-foreground after:pointer-events-none after:absolute after:inset-x-2 after:bottom-0 after:h-[2px] after:rounded-full after:bg-foreground"
                              : "text-muted-foreground hover:text-foreground"
                          }`
                        : `whitespace-nowrap rounded-md px-1.5 py-0.5 text-2xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                            active()
                              ? "bg-secondary text-foreground"
                              : "text-muted-foreground hover:bg-secondary/60 hover:text-foreground"
                          }`
                    }
                    title={item().title}
                    onClick={() => local.onChange(id)}
                    onKeyDown={(e) => navigate(e, id)}
                  >
                    <Show when={item().icon}>
                      {(icon) => (
                        <Icon
                          name={icon()}
                          class={`size-3.5 shrink-0 ${active() ? "text-foreground" : "text-muted-foreground"}`}
                        />
                      )}
                    </Show>
                    <span>{item().label}</span>
                    <Show when={item().live && (item().count ?? 0) > 0}>
                      <span class="size-1.5 shrink-0 rounded-full bg-status-active" aria-hidden="true" />
                    </Show>
                    <Show when={(item().count ?? 0) > 0}>
                      <span class={bar() ? "text-2xs font-normal text-muted-foreground tabular-nums" : "text-muted-foreground"}>
                        {bar() ? item().count : ` ${item().count}`}
                      </span>
                    </Show>
                  </button>
                );
              }}
            </Show>
          );
        }}
      </For>
      {local.children}
    </div>
  );
}
