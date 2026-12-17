import { createMemo, createSignal, For, Show } from "solid-js";
import { Dialog } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { Icon } from "@/icons";
import { cn } from "@/lib/utils";
import type { ScheduleRow } from "./api";
import { t } from "./i18n";
import { scheduleFacts, whenText } from "./schedule-format";
import { ScheduleRowAction, ScheduleTarget } from "./schedule-row";
import { ScheduleForm } from "./schedule-form";
import type { SchedulesController } from "./use-schedules";

export function openNewSchedule(sessionId: string) {
  location.hash = `/automations?create=1&session=${encodeURIComponent(sessionId)}`;
}

export function sessionScheduleRows(rows: readonly ScheduleRow[], sessionId: string): ScheduleRow[] {
  return rows.filter((row) =>
    row.created_by === sessionId ||
    (row.target.kind === "session" && row.target.session_id === sessionId),
  );
}

export function SessionSchedules(props: {
  sessionId: () => string;
  controller: SchedulesController;
  workspaces: () => string[];
  open: () => boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const [form, setForm] = createSignal<{ mode: "edit"; source: ScheduleRow }>();
  const rows = createMemo(() => sessionScheduleRows(props.controller.rows(), props.sessionId()));
  const close = () => {
    setForm(undefined);
    props.onOpenChange(false);
  };

  return (
    <Dialog
      open={props.open()}
      label={t("plugin.schedule.name")}
      onClose={() => {
        setForm(undefined);
        props.onOpenChange(false);
      }}
      class="w-[42rem]"
    >
            <div
              data-schedule-list
              class="flex min-h-0 flex-col"
              style={{ display: form() ? "none" : "flex" }}
            >
                  <div class="flex h-14 shrink-0 items-center gap-2 border-b border-border px-4">
                    <span class="grid size-7 place-items-center rounded-md bg-secondary text-muted-foreground">
                      <Icon name="clock" class="size-4" />
                    </span>
                    <div class="min-w-0 flex-1">
                      <h2 class="text-sm font-semibold">{t("plugin.schedule.name")}</h2>
                      <p class="mt-0.5 text-2xs text-muted-foreground">{t("automation.sessionHint")}</p>
                    </div>
                    <Button size="xs" class="gap-1" onClick={() => {
                      openNewSchedule(props.sessionId());
                      close();
                    }}>
                      <Icon name="plus" class="size-4" />{t("schedule.panel.new")}
                    </Button>
                    <Button variant="icon" size="icon-xs" aria-label={t("action.dismiss")} onClick={close}>
                      <Icon name="x" class="size-3.5" />
                    </Button>
                  </div>
                  <div class="min-h-0 overflow-y-auto p-3">
                    <Show when={props.controller.error()}>
                      <div role="alert" class="mb-2 flex items-center justify-between gap-2 text-xs text-destructive">
                        {props.controller.error()}
                        <Button size="xs" variant="outline" onClick={() => props.controller.reload()}>
                          {t("session.retry")}
                        </Button>
                      </div>
                    </Show>
                    <Show
                      when={rows().length > 0}
                      fallback={props.controller.error() ? null : props.controller.loadState() === "loading" ? (
                        <EmptyState icon="loading" title={t("schedule.panel.loading")} />
                      ) : (
                        <EmptyState
                          icon="clock"
                          title={t("schedule.panel.empty")}
                          description={t("automation.sessionEmpty")}
                          class="py-12"
                        />
                      )}
                    >
                      <div class="divide-y divide-border/70">
                        <For each={rows()}>
                          {(row) => {
                            const facts = () => scheduleFacts(row, props.sessionId(), props.controller.now());
                            return (
                              <div class="group flex items-center gap-3 px-2 py-3">
                                <div class="relative min-w-0 flex-1">
                                  <ScheduleRowAction
                                    class="block w-full"
                                    onClick={() => setForm({ mode: "edit", source: row })}
                                  >
                                    <span class="flex items-center gap-2">
                                      <span class={cn("truncate text-sm font-medium", !row.enabled && "text-muted-foreground")}>{row.name}</span>
                                      <Show when={!row.enabled}>
                                        <span class="rounded-full bg-secondary px-1.5 py-0.5 text-2xs text-faint-foreground">{t("schedule.panel.paused")}</span>
                                      </Show>
                                    </span>
                                    <span class="mt-1 line-clamp-1 text-xs text-muted-foreground">{row.prompt}</span>
                                  </ScheduleRowAction>
                                  <p class="mt-1.5 truncate text-2xs text-faint-foreground">
                                    {whenText(row.when)}{" · "}
                                    <ScheduleTarget row={row} currentSessionId={props.sessionId()} onNavigate={close} />
                                    {" · "}{facts().next || t("schedule.panel.noUpcoming")}
                                  </p>
                                </div>
                                <Button
                                  variant="icon"
                                  size="icon-xs"
                                  aria-label={t("automation.openDetail")}
                                  onClick={() => {
                                    location.hash = `/automations/${encodeURIComponent(row.id)}`;
                                    close();
                                  }}
                                >
                                  <Icon name="chevron-right" class="size-3.5" />
                                </Button>
                              </div>
                            );
                          }}
                        </For>
                      </div>
                    </Show>
                  </div>
            </div>
            <Show when={form()}>
              {(state) => (
                <div class="min-h-0 overflow-y-auto p-3">
                  <ScheduleForm
                    controller={props.controller}
                    workspaces={props.workspaces}
                    source={state().source}
                    mode={state().mode}
                    onCancel={() => setForm(undefined)}
                    onSaved={() => setForm(undefined)}
                  />
                </div>
              )}
            </Show>
    </Dialog>
  );
}
