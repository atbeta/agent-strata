import { Show } from "solid-js";
import { Button } from "@/components/ui/button";
import { Icon } from "@/icons";
import { tn, t } from "./i18n";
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
    <Tip label={props.count() > 0 ? props.names().join("\n") : t("automation.new")}>
      <Button
        type="button"
        variant="outline"
        size="xs"
        class={`h-6 gap-1.5 rounded-full px-2.5 text-2xs font-normal ${
          props.active?.()
            ? "border-input bg-secondary text-foreground"
            : "border-border bg-secondary/60 text-muted-foreground hover:bg-secondary hover:text-foreground"
        }`}
        aria-label={props.count() > 0 ? tn("composer.schedules", props.count()) : t("automation.new")}
        onClick={() => props.open()}
      >
        <Icon name="clock" class="size-3.5" />
        <span>{props.count() > 0 ? tn("composer.schedules", props.count()) : t("plugin.schedule.name")}</span>
        <Show when={props.count() > 0 && props.next()}>
          <span class="max-w-36 truncate text-faint-foreground">· {props.next()}</span>
        </Show>
        <Show when={props.count() === 0}>
          <Icon name="plus" class="size-3" />
        </Show>
      </Button>
    </Tip>
  );
}
