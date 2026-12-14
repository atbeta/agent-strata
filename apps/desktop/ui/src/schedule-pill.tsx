import { Show } from "solid-js";
import { Button } from "@/components/ui/button";
import { Icon } from "@/icons";
import { tn } from "./i18n";
import { Tip } from "./tip";

export interface ScheduleSummary {
  count: () => number;
  names: () => string[];
  next: () => string;
  open: () => void;
  active?: () => boolean;
}

export function SchedulePill(props: ScheduleSummary) {
  return (
    <Show when={props.count() > 0}>
      <Tip label={props.names().join("\n")}>
        <Button
          type="button"
          variant="outline"
          size="xs"
          class={`h-6 gap-1.5 rounded-full px-2.5 text-2xs font-normal ${
            props.active?.()
              ? "border-input bg-secondary text-foreground"
              : "border-border bg-secondary/60 text-muted-foreground hover:bg-secondary hover:text-foreground"
          }`}
          aria-label={tn("composer.schedules", props.count())}
          onClick={() => props.open()}
        >
          <Icon name="clock" class="size-3.5" />
          <span>{tn("composer.schedules", props.count())}</span>
          <Show when={props.next()}>
            <span class="max-w-36 truncate text-faint-foreground">· {props.next()}</span>
          </Show>
        </Button>
      </Tip>
    </Show>
  );
}
