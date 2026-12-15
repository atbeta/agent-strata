import { For } from "solid-js";
import { Button } from "@/components/ui/button";
import { handleRovingKey } from "@/roving-key";
import type { ResolvedScheme, Shape } from "./theme";

export function ShapePicker(props: {
  label: string;
  value: Shape;
  scheme: ResolvedScheme;
  options: { id: Shape; label: string }[];
  onChange: (id: Shape) => void;
}) {
  const selectedIndex = () => Math.max(0, props.options.findIndex((option) => option.id === props.value));
  const items: HTMLButtonElement[] = [];
  return (
    <div class="grid w-full grid-cols-4 gap-1.5" role="radiogroup" aria-label={props.label}>
      <For each={props.options}>
        {(option, index) => (
          <Button
            ref={(el: HTMLButtonElement) => (items[index()] = el)}
            type="button"
            variant="quiet"
            role="radio"
            aria-checked={props.value === option.id}
            tabIndex={selectedIndex() === index() ? 0 : -1}
            class={`h-auto min-w-0 flex-col items-stretch gap-1 rounded-lg border p-1 text-2xs font-normal ${
              props.value === option.id
                ? "border-input bg-secondary text-foreground"
                : "border-border text-muted-foreground hover:bg-secondary/60 hover:text-foreground"
            }`}
            onClick={() => props.onChange(option.id)}
            onKeyDown={(event) => handleRovingKey(event, index(), props.options, (id) => props.onChange(id as Shape), items)}
          >
            <span
              class="shape-preview pointer-events-none block h-12 overflow-hidden rounded-md border border-border/60 bg-background p-1.5"
              data-shape={option.id}
              data-scheme={props.scheme}
              aria-hidden="true"
            >
              <span class="surface-card relative block h-full rounded-md border border-border bg-card">
                <span class="absolute left-1 top-1 block h-1 w-3 rounded-full bg-muted-foreground/30" />
                <span class="surface-action absolute right-1 top-1 block size-2.5 rounded-sm bg-primary" />
                <span class="surface-popover absolute bottom-1 left-1 block h-3 w-7 rounded-sm border border-border bg-popover" />
              </span>
            </span>
            <span class="block truncate px-0.5 pb-0.5 text-center">{option.label}</span>
          </Button>
        )}
      </For>
    </div>
  );
}
