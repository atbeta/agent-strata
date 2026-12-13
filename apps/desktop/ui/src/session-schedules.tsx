import { createMemo, createSignal, For, Show } from "solid-js";
import { Dialog } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { Icon } from "@/icons";
import { cn } from "@/lib/utils";
import type { ScheduleRow } from "./api";
import { t } from "./i18n";
import { scheduleFacts, targetText, whenText } from "./schedule-format";
import { ScheduleForm } from "./schedule-form";
import type { SchedulesController } from "./use-schedules";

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
  const [form, setForm] = createSignal<{ mode: "create" | "edit"; source: ScheduleRow }>();
  const rows = createMemo(() => sessionScheduleRows(props.controller.rows(), props.sessionId()));
  const workspace = () =>
    props.controller.candidates().find((candidate) => candidate.session_id === props.sessionId())?.workspace ??
    props.workspaces()[0] ??
    "";
  const createDraft = (): ScheduleRow => ({
    id: "",
    name: "",
    prompt: "",
    created_by: props.sessionId(),
    workspace: workspace(),
    enabled: true,
    when: { kind: "daily", hour: 9, minute: 0 },
    target: { kind: "session", session_id: props.sessionId() },
    next_at: null,
  });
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
                      <Icon name="clock" class="size-3.5" />
                    </span>
                    <div class="min-w-0 flex-1">
                      <h2 class="text-sm font-semibold">{t("plugin.schedule.name")}</h2>
                      <p class="mt-0.5 text-2xs text-muted-foreground">{t("automation.sessionHint")}</p>
                    </div>
                    <Button size="xs" onClick={() => setForm({ mode: "create", source: createDraft() })}>
                      <Icon name="plus" class="size-3" />{t("schedule.panel.new")}
                    </Button>
                    <Button variant="icon" size="icon-xs" aria-label={t("schedule.panel.cancel")} onClick={close}>
                      <Icon name="x" class="size-3.5" />
                    </Button>
                  </div>
                  <div class="min-h-0 overflow-y-auto p-3">
                    <Show
                      when={rows().length > 0}
                      fallback={
                        <EmptyState
                          icon="clock"
                          title={t("schedule.panel.empty")}
                          description={t("automation.sessionEmpty")}
                          class="py-12"
                        />
                      }
                    >
                      <div class="divide-y divide-border/70">
                        <For each={rows()}>
                          {(row) => {
                            const facts = () => scheduleFacts(row, props.sessionId());
                            return (
                              <div class="group flex items-center gap-3 px-2 py-3">
                                <Button
                                  variant="quiet"
                                  class="block h-auto min-w-0 flex-1 p-0 text-left font-normal"
                                  onClick={() => setForm({ mode: "edit", source: row })}
                                >
                                  <div class="flex items-center gap-2">
                                    <span class={cn("truncate text-sm font-medium", !row.enabled && "text-muted-foreground")}>{row.name}</span>
                                    <Show when={!row.enabled}>
                                      <span class="rounded-full bg-secondary px-1.5 py-0.5 text-2xs text-faint-foreground">{t("schedule.panel.paused")}</span>
                                    </Show>
                                  </div>
                                  <p class="mt-1 line-clamp-1 text-xs text-muted-foreground">{row.prompt}</p>
                                  <p class="mt-1.5 text-2xs text-faint-foreground">
                                    {whenText(row.when)} · {targetText(row, props.sessionId())} · {facts().next || t("schedule.panel.noUpcoming")}
                                  </p>
                                </Button>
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
