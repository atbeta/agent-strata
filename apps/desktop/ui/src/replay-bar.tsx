import { Show } from "solid-js";
import { Icon } from "./icons";
import { t } from "./i18n";
import { contentW } from "./session-chrome";
import { Tip } from "./tip";
import { displayTitle, tracePosition } from "./trace-display";
import type { TraceBlock } from "./trace-model";
import { Button } from "@/components/ui/button";

/**
 * Anchors the bottom of the transcript while the reader is inspecting a
 * historical replay snapshot. Keeps the composer's visual footprint and
 * reading width so the column does not collapse when the composer steps aside,
 * reports where in the session the snapshot sits, and offers a single step
 * back to the live transcript without closing the trace strip.
 */
export function ReplayBar(props: {
  block: TraceBlock | null;
  hasDraft: boolean;
  liveRunning: boolean;
  canStepPrev: boolean;
  canStepNext: boolean;
  onStepPrev: () => void;
  onStepNext: () => void;
  onReturnLive: () => void;
}) {
  const position = () => (props.block ? tracePosition(props.block) : "");
  const title = () => (props.block ? displayTitle(props.block) : "");
  const isTool = () => props.block?.lane === "tool";

  return (
    <div
      class="session-dock shrink-0 bg-gradient-to-t from-background from-70% pb-5 pt-6"
      data-replay-bar=""
    >
      <div
        class="reading-column mx-auto w-full"
        style={{ "--reading-width": `${contentW()}px` }}
      >
        <div
          role="status"
          aria-live="polite"
          class="surface-composer flex items-center gap-3 rounded-2xl bg-card px-4 py-2.5"
        >
          <span
            class="flex size-7 shrink-0 items-center justify-center rounded-full bg-secondary/80 text-muted-foreground"
            aria-hidden="true"
          >
            <Icon name="replay" class="size-3.5" />
          </span>

          <div class="min-w-0 flex-1">
            <div class="flex min-w-0 items-baseline gap-1.5 text-sm">
              <span class="shrink-0 font-medium text-foreground">{t("trace.replaying")}</span>
              <Show when={position()}>
                <span class="shrink-0 text-faint-foreground" aria-hidden="true">·</span>
                <span class="shrink-0 font-mono text-xs tabular-nums text-muted-foreground">
                  {position()}
                </span>
              </Show>
              <Show when={title()}>
                <span class="shrink-0 text-faint-foreground" aria-hidden="true">·</span>
                <span
                  class={`min-w-0 truncate text-xs text-muted-foreground ${
                    isTool() ? "font-mono" : ""
                  }`}
                >
                  {title()}
                </span>
              </Show>
            </div>
            <Show when={props.liveRunning || props.hasDraft}>
              <div class="mt-0.5 flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-2xs text-faint-foreground">
                <Show when={props.liveRunning}>
                  <span class="inline-flex items-center gap-1.5 text-muted-foreground">
                    <span
                      class="size-1.5 rounded-full bg-status-active motion-safe:animate-pulse"
                      aria-hidden="true"
                    />
                    {t("trace.bar.sessionRunning")}
                  </span>
                </Show>
                <Show when={props.hasDraft}>
                  <span>{t("trace.bar.draftKept")}</span>
                </Show>
              </div>
            </Show>
          </div>

          <div class="flex shrink-0 items-center gap-1.5">
            <Show when={props.canStepPrev || props.canStepNext}>
              <div class="flex items-center gap-0.5">
                <Tip label={t("trace.bar.prev")}>
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="icon"
                    disabled={!props.canStepPrev}
                    aria-label={t("trace.bar.prev")}
                    onClick={props.onStepPrev}
                  >
                    <Icon name="chevron" class="size-3.5 rotate-90" />
                  </Button>
                </Tip>
                <Tip label={t("trace.bar.next")}>
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="icon"
                    disabled={!props.canStepNext}
                    aria-label={t("trace.bar.next")}
                    onClick={props.onStepNext}
                  >
                    <Icon name="chevron" class="size-3.5 -rotate-90" />
                  </Button>
                </Tip>
              </div>
            </Show>
            <Tip label={t("trace.bar.escHint")}>
              <Button
                type="button"
                size="sm"
                variant="secondary"
                class="h-7 gap-1.5 rounded-xl px-3 text-xs font-medium"
                onClick={props.onReturnLive}
              >
                <span>{t("trace.bar.return")}</span>
                <kbd class="hidden rounded border border-border/80 bg-background/70 px-1 py-px font-mono text-[10px] leading-none text-muted-foreground @min-[480px]/session:inline">
                  Esc
                </kbd>
              </Button>
            </Tip>
          </div>
        </div>
      </div>
    </div>
  );
}
