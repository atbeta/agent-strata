import { Show, type JSX } from "solid-js";
import { RowButton } from "@/components/ui/row-button";
import { Icon } from "@/icons";
import { cn } from "@/lib/utils";
import type { ScheduleRow } from "./api";
import { targetText } from "./schedule-format";

// Stretch the primary action across the nearest positioned row. The later,
// positioned session link remains a separate click and keyboard target.
export function ScheduleRowAction(props: {
  class: string;
  onClick: () => void;
  children: JSX.Element;
}) {
  return (
    <RowButton
      class={cn(
        "p-0 text-muted-foreground hover:bg-transparent focus-visible:ring-0",
        "after:absolute after:inset-0 after:rounded-sm focus-visible:after:ring-2 focus-visible:after:ring-ring",
        props.class,
      )}
      onClick={props.onClick}
    >
      {props.children}
    </RowButton>
  );
}

export function ScheduleTarget(props: {
  row: ScheduleRow;
  currentSessionId?: string;
  icon?: boolean;
  /** Quieter link colour for dense list cards so the row title stays the visual anchor. */
  muted?: boolean;
  onNavigate?: () => void;
}) {
  const sessionId = () => {
    const { kind, session_id } = props.row.target;
    return kind === "session" && typeof session_id === "string" && session_id !== props.currentSessionId
      ? session_id
      : undefined;
  };
  const label = () => targetText(props.row, props.currentSessionId ?? "");
  const content = () => (
    <>
      <Show when={props.icon}><Icon name="message" class="size-3 shrink-0" /></Show>
      <span class="truncate">{label()}</span>
    </>
  );
  const layout = () => props.icon ? "inline-flex min-w-0 items-center gap-1" : "";
  return (
    <Show when={sessionId()} fallback={<span class={layout()}>{content()}</span>}>
      {(id) => (
        <a
          href={`#/session/${encodeURIComponent(id())}`}
          title={label()}
          class={cn(
            layout(),
            "relative rounded-sm underline-offset-2 transition-colors hover:underline",
            props.muted
              ? "text-muted-foreground hover:text-foreground"
              : "text-primary/90 hover:text-primary",
            "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
          )}
          onClick={props.onNavigate}
        >
          {content()}
        </a>
      )}
    </Show>
  );
}
