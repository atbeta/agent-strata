import { Show } from "solid-js";
import { Button } from "@/components/ui/button";
import { t } from "./i18n";
import { cn } from "@/lib/utils";
import { contentW } from "./session-chrome";
import { fmtElapsed } from "./transcript-format";
import { Tip } from "./tip";
import { QUIET_NOTICE_MS, type RunStatus, type RunTone } from "./run-phase";

/**
 * A quiet borderless status line placed absolutely inside the dock's 24px top
 * padding band, aligned on the exact same `.reading-column` geometry as the
 * cards and chips below. It contributes zero flex height, sits over empty dock
 * padding (never over scrolling rows), and stays mounted for the whole run so
 * `clientHeight` never flickers and tail-following is never interrupted.
 */

const TONE: Record<RunTone, string> = {
  live: "text-muted-foreground",
  muted: "text-muted-foreground",
  pending: "text-event-permission",
  danger: "text-status-error",
};

const DOT: Record<RunTone, string> = {
  live: "bg-status-active",
  muted: "bg-muted-foreground/60",
  pending: "bg-event-permission",
  danger: "bg-status-error",
};

function figure(ms: number | undefined): string | undefined {
  if (ms === undefined || !Number.isFinite(ms)) return undefined;
  const now = Date.now();
  return fmtElapsed(new Date(now - Math.max(0, ms)).toISOString(), now);
}

export function RunStatusBar(props: {
  status: () => RunStatus | undefined;
  onJumpToInput?: () => void;
}) {
  const phase = () => props.status()?.phase;
  const facts = () => props.status()?.facts();
  const label = () => {
    const p = phase();
    if (!p) return "";
    if (p.kind === "offline" || p.kind === "needs-input" || p.kind === "retry") {
      return t(p.label, p.vars);
    }
    return t("run.bar.running");
  };
  const quietMinutes = () => {
    const p = phase();
    if (!p || p.kind === "offline" || p.tone === "pending" || p.quietMs === undefined) return undefined;
    if (p.quietMs < QUIET_NOTICE_MS) return undefined;
    return Math.max(1, Math.floor(p.quietMs / 60_000));
  };
  const linkReconnecting = () => {
    const p = phase();
    return Boolean(p && p.kind !== "offline" && p.kind !== "needs-input" && facts()?.streamAlive === false);
  };
  const noteText = () => {
    const p = phase();
    if (!p || p.kind === "offline" || p.kind === "needs-input") return undefined;
    if (linkReconnecting()) return t("run.bar.reconnecting");
    const minutes = quietMinutes();
    return minutes !== undefined ? t("run.bar.quietMinutes", { n: minutes }) : undefined;
  };
  const timerText = () => {
    const p = phase();
    if (!p) return undefined;
    const run = figure(p.runMs);
    if (run !== undefined) return run;
    if (quietMinutes() !== undefined) return undefined;
    const quiet = figure(p.quietMs);
    return quiet !== undefined ? t("run.bar.quietFor", { time: quiet }) : undefined;
  };
  const dotClass = () => (linkReconnecting() ? "bg-event-permission" : DOT[phase()!.tone]);

  const tipContent = () => {
    const p = phase();
    if (!p) return null;
    const f = facts();
    const heartbeat = f?.lastFrameAgoMs !== undefined ? figure(f.lastFrameAgoMs) : undefined;
    const linkValue =
      p.kind === "offline"
        ? t("run.bar.linkDown")
        : heartbeat !== undefined
          ? t("run.bar.heartbeatAgo", { ago: heartbeat })
          : t("run.bar.notYet");
    return (
      <dl class="space-y-1">
        <div class="flex items-baseline justify-between gap-4">
          <dt class="text-muted-foreground">{t("run.bar.tipStage")}</dt>
          <dd class="text-foreground">{t(p.label, p.vars)}</dd>
        </div>
        <Show when={figure(p.runMs)}>
          {(run) => (
            <div class="flex items-baseline justify-between gap-4">
              <dt class="text-muted-foreground">{t("run.bar.tipRunTime")}</dt>
              <dd class="font-mono tabular-nums text-foreground">{run()}</dd>
            </div>
          )}
        </Show>
        <div class="flex items-baseline justify-between gap-4">
          <dt class="text-muted-foreground">{t("run.bar.tipLink")}</dt>
          <dd class="font-mono tabular-nums text-foreground">{linkValue}</dd>
        </div>
      </dl>
    );
  };

  return (
    <Show when={phase()}>
      <div class="pointer-events-none absolute inset-x-0 top-0 z-10" data-run-status-bar>
        <div class="reading-column mx-auto flex h-6 w-full items-center" style={{ "--reading-width": `${contentW()}px` }}>
          <div
            class="pointer-events-auto inline-flex max-w-full items-center gap-1.5 text-2xs leading-4 text-muted-foreground"
            data-run-status-pill
          >
            <span class="sr-only" role="status">
              {label()}
            </span>
            <Show
              when={phase()?.kind === "needs-input" && props.onJumpToInput}
              fallback={
                <Tip label={label()} content={tipContent} class="min-w-0">
                  <span class="inline-flex min-w-0 items-center gap-1.5 truncate">
                    <span class={cn("size-1.5 shrink-0 rounded-full", dotClass())} />
                    <span class={cn("truncate", TONE[phase()!.tone])}>{label()}</span>
                    <Show when={timerText()}>
                      {(text) => <span class="shrink-0 font-mono tabular-nums text-muted-foreground/80">{text()}</span>}
                    </Show>
                  </span>
                </Tip>
              }
            >
              <Tip label={label()} content={tipContent} class="min-w-0">
                <Button
                  type="button"
                  variant="quiet"
                  size="xs"
                  class="group h-auto max-w-full justify-start gap-1.5 px-0 py-0 text-2xs font-normal hover:bg-transparent"
                  onClick={() => props.onJumpToInput?.()}
                >
                  <span class="size-1.5 shrink-0 rounded-full bg-event-permission" />
                  <span class="truncate text-event-permission">{label()}</span>
                  <span class="shrink-0 text-muted-foreground group-hover:text-foreground group-hover:underline">
                    {t("run.bar.jumpShort")}
                  </span>
                </Button>
              </Tip>
            </Show>
            <Show when={noteText()}>
              {(text) => (
                <>
                  <span class="shrink-0 text-muted-foreground/40">·</span>
                  <span class={cn("shrink-0", linkReconnecting() ? "text-event-permission" : "text-muted-foreground/80")}>
                    {text()}
                  </span>
                </>
              )}
            </Show>
          </div>
        </div>
      </div>
    </Show>
  );
}
