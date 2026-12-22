import { explain } from "./errors";
import { createEffect, createMemo, createResource, createSignal, For, onCleanup, Show } from "solid-js";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { EmptyState } from "@/components/ui/empty-state";
import { MiniTabs } from "@/components/ui/mini-tabs";
import { Switch } from "@/components/ui/switch";
import { TextFieldInput } from "@/components/ui/text-field";
import { Icon } from "@/icons";
import { cn } from "@/lib/utils";
import { deleteSchedule, realWorkspace, runSchedule, scheduleCandidates, toggleSchedule, type ScheduleRow } from "./api";
import { t } from "./i18n";
import { ScheduleWorkspacePicker } from "./schedule-workspace-picker";
import { dateTimeText, runStatusText, runStatusTipText, runStatusTone, runTimeText, scheduleFacts, whenText } from "./schedule-format";
import { Tip } from "./tip";
import { ScheduleRowAction, ScheduleTarget } from "./schedule-row";
import { latestScheduleRuns } from "./schedule-summary";
import { ScheduleForm } from "./schedule-form";
import type { SchedulesController } from "./use-schedules";

type StatusFilter = "all" | "active" | "paused" | "attention";
type FormState = { mode: "create" | "edit"; source?: ScheduleRow; key: string };

export function AutomationsView(props: {
  controller: SchedulesController;
  workspaces: () => string[];
  selectedId?: () => string | undefined;
  createSession?: () => string | undefined;
}) {
  const [query, setQuery] = createSignal("");
  const [status, setStatus] = createSignal<StatusFilter>("all");
  const [workspace, setWorkspace] = createSignal("");
  const [form, setForm] = createSignal<FormState>();
  const [busy, setBusy] = createSignal(false);
  const [actionError, setActionError] = createSignal<string>();
  const [pendingRemove, setPendingRemove] = createSignal<ScheduleRow>();
  const [expandedRunsFor, setExpandedRunsFor] = createSignal<string>();

  const attentionIds = createMemo(() => new Set(props.controller.attention().map((row) => row.id)));
  const isAttention = (row: ScheduleRow) => attentionIds().has(row.id);
  const latestBySchedule = createMemo(() => latestScheduleRuns(props.controller.runs()));
  const filtered = createMemo(() => {
    const q = query().trim().toLocaleLowerCase();
    return props.controller
      .rows()
      .filter((row) => {
        if (workspace() && row.workspace !== workspace()) return false;
        if (status() === "active" && !row.enabled) return false;
        if (status() === "paused" && row.enabled) return false;
        if (status() === "attention" && !isAttention(row)) return false;
        if (!q) return true;
        return `${row.name}\n${row.prompt}\n${row.target_title ?? ""}`.toLocaleLowerCase().includes(q);
      })
      .sort((a, b) => {
        if (a.enabled !== b.enabled) return a.enabled ? -1 : 1;
        const aNext = a.next_at ? Date.parse(a.next_at) : Number.POSITIVE_INFINITY;
        const bNext = b.next_at ? Date.parse(b.next_at) : Number.POSITIVE_INFINITY;
        return aNext - bNext || a.name.localeCompare(b.name);
      });
  });
  const selected = createMemo(() => {
    const id = props.selectedId?.();
    if (id) return props.controller.rows().find((row) => row.id === id);
    return filtered()[0];
  });
  const selectedRuns = createMemo(() =>
    selected()
      ? props.controller.runs().filter((run) => run.schedule_id === selected()!.id)
      : [],
  );
  const runsExpanded = () => expandedRunsFor() === selected()?.id;
  const visibleRuns = () => runsExpanded() ? selectedRuns() : selectedRuns().slice(0, 5);
  const workspaceOptions = createMemo(() => {
    const values = new Set(props.workspaces());
    for (const row of props.controller.rows()) if (row.workspace) values.add(row.workspace);
    return [...values].sort();
  });
  const select = (id?: string) => {
    location.hash = id ? `/automations/${encodeURIComponent(id)}` : "/automations";
  };
  const act = async (work: () => Promise<void>) => {
    setBusy(true);
    setActionError(undefined);
    try {
      await work();
      props.controller.reload();
    } catch (cause) {
      setActionError(explain(cause, "error.scheduleAction"));
    } finally {
      setBusy(false);
    }
  };
  const edit = (row: ScheduleRow) => setForm({ mode: "edit", source: row, key: `edit-${row.id}` });
  const duplicate = (row: ScheduleRow) =>
    setForm({
      mode: "create",
      source: { ...row, name: t("automation.copyName", { name: row.name }) },
      key: `copy-${row.id}`,
    });
  // The create response can precede session.created (v1) or a real
  // workspace (v2). Retry only this handoff while its route is current.
  let disposed = false;
  onCleanup(() => { disposed = true; });
  const [handoff] = createResource(
    () => props.createSession?.(),
    async (session) => {
      for (const delay of [0, 150, 400, 800, 1_600]) {
        if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
        if (disposed || props.createSession?.() !== session) return;
        const match = (await scheduleCandidates({ session })).find((item) => item.session_id === session);
        if (realWorkspace(match?.workspace)) return match;
      }
      return undefined;
    },
  );
  createEffect(() => {
    const sessionId = props.createSession?.();
    if (!sessionId || props.controller.loadState() !== "ready" || handoff.loading) return;
    const candidate = handoff.error ? undefined : handoff();
    if (!candidate?.workspace || candidate.session_id !== sessionId) {
      setActionError(t("automation.err.sessionUnavailable"));
      location.hash = "/automations";
      return;
    }
    const title = candidate.title?.trim() || t("schedule.panel.target.thisSession");
    setForm({
      mode: "create",
      key: `session-${sessionId}`,
      source: {
        id: "",
        name: t("automation.sessionTaskName", { title }),
        prompt: "",
        created_by: sessionId,
        workspace: candidate.workspace,
        target_title: title,
        enabled: true,
        when: { kind: "daily", hour: 9, minute: 0 },
        target: { kind: "session", session_id: sessionId },
        next_at: null,
      },
    });
    location.hash = "/automations";
  });

  return (
    <div class="mx-auto w-full max-w-6xl px-6 py-6">
      <Show
        when={form()}
        keyed
        fallback={
          <>
            <div class="flex flex-wrap items-center gap-3">
              <div class="min-w-0 flex-1">
                <p class="text-xs text-muted-foreground">
                  {props.controller.loadState() === "ready" && t("automation.summary", {
                    total: props.controller.rows().length,
                    active: props.controller.rows().filter((row) => row.enabled).length,
                    attention: props.controller.attention().length,
                  })}
                </p>
              </div>
              <Button size="sm" class="gap-1" disabled={props.controller.loadState() === "loading" || handoff.loading} onClick={() => setForm({ mode: "create", key: "new" })}>
                <Icon name="plus" class="size-4" />
                {t("automation.new")}
              </Button>
            </div>

            <Show when={actionError() ?? props.controller.error()}>
              <div role="alert" class="mt-4 rounded-md bg-destructive/10 px-3 py-2 text-xs text-destructive">
                {actionError() ?? props.controller.error()}
                <Show when={props.controller.error()}>
                  <Button class="ml-2" size="xs" variant="outline" onClick={() => props.controller.reload()}>
                    {t("session.retry")}
                  </Button>
                </Show>
              </div>
            </Show>

            <div class="mt-4 flex flex-wrap items-center gap-2 rounded-lg border border-border/60 bg-card/60 p-2">
              <TextFieldInput
                type="search"
                size="sm"
                class="w-56 placeholder:text-faint-foreground"
                value={query()}
                placeholder={t("automation.search")}
                aria-label={t("automation.search")}
                onInput={(event) => setQuery(event.currentTarget.value)}
              />
              <MiniTabs
                value={status()}
                options={[
                  { id: "all", label: t("automation.status.all") },
                  { id: "active", label: t("automation.status.active") },
                  { id: "paused", label: t("automation.status.paused") },
                  { id: "attention", label: t("automation.status.attention") },
                ]}
                onChange={(value) => setStatus(value as StatusFilter)}
              />
              <ScheduleWorkspacePicker
                filter
                value={workspace()}
                workspaces={workspaceOptions()}
                onChange={setWorkspace}
              />
            </div>

            <Show
              when={props.controller.loadState() !== "loading"}
              fallback={<p role="status" class="mt-8 text-sm text-muted-foreground">{t("schedule.panel.loading")}</p>}
            >
              <Show
                when={props.controller.rows().length > 0}
                fallback={props.controller.error() ? null : (
                  <EmptyState
                    icon="clock"
                    class="py-20"
                    title={t("automation.empty")}
                    description={t("automation.emptyHint")}
                    action={
                      <Button size="sm" class="gap-1" onClick={() => setForm({ mode: "create", key: "empty" })}>
                        <Icon name="plus" class="size-4" />
                        {t("automation.new")}
                      </Button>
                    }
                  />
                )}
              >
                <div class="mt-4 grid items-start gap-5 xl:grid-cols-[minmax(0,1fr)_360px]">
                  <Card class="min-w-0 divide-y divide-border/70 overflow-hidden">
                    <For each={filtered()}>
                      {(row) => {
                        const facts = createMemo(() => scheduleFacts(row, "", props.controller.now()));
                        const latest = createMemo(() => latestBySchedule().get(row.id));
                        const lastText = () => latest()?.execution_status ? runStatusText(latest()!) : facts().last;
                        const lastTone = () => latest()?.execution_status ? runStatusTone(latest()!) : facts().tone;
                        return (
                          <div class={cn(
                            "min-w-0 px-4 py-3.5 transition-colors hover:bg-accent/30",
                            selected()?.id === row.id && "bg-accent/45",
                          )}>
                            <div class="flex items-start gap-3">
                              <div class="relative min-w-0 flex-1">
                                <ScheduleRowAction
                                  class="min-w-0"
                                  onClick={() => select(row.id)}
                                >
                                  <span class={cn("truncate text-sm font-medium", !row.enabled && "text-muted-foreground")}>
                                    {row.name}
                                  </span>
                                  <Show when={isAttention(row)}>
                                    <span class="size-1.5 shrink-0 rounded-full bg-status-error" aria-label={t("automation.status.attention")} />
                                  </Show>
                                </ScheduleRowAction>
                                <div class="mt-2 flex flex-wrap gap-x-3 gap-y-1 text-2xs text-muted-foreground">
                                  <span class="inline-flex items-center gap-1"><Icon name="clock" class="size-3" />{whenText(row.when)}</span>
                                  <ScheduleTarget row={row} icon />
                                  <Show when={row.workspace}>
                                    <span class="inline-flex min-w-0 items-center gap-1 text-faint-foreground" title={row.workspace}>
                                      <Icon name="folder" class="size-3 shrink-0" /><span class="truncate">{workspaceName(row.workspace!)}</span>
                                    </span>
                                  </Show>
                                </div>
                                <p class="mt-2 text-2xs text-faint-foreground">
                                  {facts().next || t("schedule.panel.noUpcoming")}
                                  <span> · </span>
                                  <span class={toneClass(lastTone())}>{lastText()}</span>
                                </p>
                              </div>
                              <Switch
                                checked={row.enabled}
                                disabled={busy()}
                                aria-label={row.enabled ? t("schedule.panel.pause") : t("schedule.panel.resume")}
                                onChange={() => void act(() => toggleSchedule(row.id))}
                              />
                            </div>
                          </div>
                        );
                      }}
                    </For>
                    <Show when={filtered().length === 0}>
                      <EmptyState icon="search" title={t("automation.noMatch")} class="py-12" />
                    </Show>
                  </Card>

                  <Show when={selected()}>
                    {(row) => (
                      <Card class="sticky top-0 min-w-0 overflow-hidden">
                        <div class="border-b border-border/80 bg-secondary/20 px-4 py-4">
                          <div class="flex items-center gap-2">
                            <h2 class="min-w-0 flex-1 truncate text-sm font-semibold">{row().name}</h2>
                            <span class={cn(
                              "shrink-0 rounded-full border px-2 py-0.5 text-2xs",
                              isAttention(row())
                                ? "border-destructive/20 bg-destructive/10 text-destructive"
                                : row().enabled
                                  ? "border-border bg-background/60 text-muted-foreground"
                                  : "border-border bg-secondary/50 text-faint-foreground",
                            )}>
                              {isAttention(row()) ? t("automation.status.attention") : row().enabled ? t("automation.status.active") : t("automation.status.paused")}
                            </span>
                          </div>
                          <p class="mt-2 line-clamp-3 whitespace-pre-wrap break-words text-xs leading-5 text-muted-foreground">{row().prompt}</p>
                          <div class="mt-3.5 flex flex-wrap items-center gap-1">
                            <Button size="xs" class="h-7 gap-1" disabled={busy()} onClick={() => void act(() => runSchedule(row().id))}>
                              <Icon name="play" class="-ml-1 -mr-0.5 size-5" />{t("automation.runNow")}
                            </Button>
                            <Button size="xs" variant="outline" class="h-7 gap-1" onClick={() => edit(row())}>
                              <Icon name="pencil" class="size-3.5" />{t("schedule.panel.edit")}
                            </Button>
                            <Button size="xs" variant="quiet" class="h-7 gap-1 px-1.5" onClick={() => duplicate(row())}>
                              <Icon name="fork" class="size-3.5" />{t("automation.duplicate")}
                            </Button>
                            <Button size="xs" variant="quiet" class="ml-auto h-7 gap-1 px-1.5 text-destructive" onClick={() => setPendingRemove(row())}>
                              <Icon name="trash" class="size-3.5" />{t("schedule.panel.remove")}
                            </Button>
                          </div>
                        </div>
                        <dl class="grid grid-cols-[64px_minmax(0,1fr)] gap-x-3 gap-y-2.5 border-b border-border/80 px-4 py-3.5 text-2xs">
                          <dt class="text-faint-foreground">{t("schedule.panel.sectionTiming")}</dt>
                          <dd class="text-foreground/85">{whenText(row().when)}</dd>
                          <dt class="text-faint-foreground">{t("schedule.panel.sectionTarget")}</dt>
                          <dd class="min-w-0 truncate text-foreground/85"><ScheduleTarget row={row()} /></dd>
                          <Show when={row().target.kind === "new_session" && row().model}>
                            {(m) => (
                              <>
                                <dt class="text-faint-foreground">{t("schedule.panel.model")}</dt>
                                <dd
                                  class="min-w-0 truncate font-mono text-foreground/85"
                                  title={`${m().providerID}/${m().modelID}`}
                                >
                                  {`${m().providerID}/${m().modelID}`}
                                </dd>
                              </>
                            )}
                          </Show>
                          <dt class="text-faint-foreground">{t("automation.workspace")}</dt>
                          <dd class="min-w-0 truncate font-mono text-muted-foreground" title={row().workspace}>{row().workspace || "—"}</dd>
                          <dt class="text-faint-foreground">{t("automation.next")}</dt>
                          <dd class="text-foreground/85">{row().enabled && row().next_at ? dateTimeText(Date.parse(row().next_at!)) : t("schedule.panel.noUpcoming")}</dd>
                        </dl>
                        <div class="px-4 py-3.5">
                          <div class="flex items-center gap-2">
                            <h3 class="text-xs font-medium">{t("automation.runs")}</h3>
                            <Show when={selectedRuns().length > 0}>
                              <span class="font-mono text-2xs text-faint-foreground">{selectedRuns().length}</span>
                            </Show>
                          </div>
                          <Show when={selectedRuns().length > 0} fallback={<p class="mt-3 text-2xs text-muted-foreground">{t("automation.noRuns")}</p>}>
                            <ol class={cn(
                              "mt-1 divide-y divide-border/60",
                              runsExpanded() ? "max-h-80 overflow-y-auto pr-1" : "overflow-hidden",
                            )}>
                              <For each={visibleRuns()}>
                                {(run) => {
                                  const statusLabel = () => runStatusText(run) || run.result;
                                  const statusTip = () => runStatusTipText(run);
                                  const sessionLabel = () => run.execution_status === "waiting-permission" ? t("automation.permission.handle") : t("automation.openSession");
                                  const fullTime = () => dateTimeText(Date.parse(run.ran_at));
                                  const timeText = () => runTimeText(Date.parse(run.ran_at), props.controller.now());
                                  return (
                                    <li class="py-1 first:pt-1 last:pb-1">
                                      <div class="flex min-h-6 items-center gap-2 text-2xs">
                                        <Tip label={statusTip()} disabled={statusTip() === statusLabel()}>
                                          <span
                                            tabIndex={0}
                                            class={cn(
                                              "rounded-sm font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                                              toneClass(runStatusTone(run)) ?? "text-foreground/85",
                                            )}
                                          >
                                            {statusLabel()}
                                          </span>
                                        </Tip>
                                        <Tip label={t(`automation.trigger.${run.trigger}`)}>
                                          <span role="img" aria-label={t(`automation.trigger.${run.trigger}`)} class="inline-flex text-faint-foreground">
                                            <Icon name={run.trigger === "manual" ? "play" : "clock"} class="size-3.5" />
                                          </span>
                                        </Tip>
                                        <div class="ml-auto flex shrink-0 items-center gap-1">
                                          <Tip label={fullTime()} disabled={fullTime() === timeText()}>
                                            <time dateTime={run.ran_at} class="px-1 text-faint-foreground tabular-nums">{timeText()}</time>
                                          </Tip>
                                          <Show when={run.execution_status === "permission-denied"}>
                                            <Tip label={t("automation.permission.adjust")}>
                                              <Button
                                                type="button"
                                                variant="quiet"
                                                size="icon-xs"
                                                aria-label={t("automation.permission.adjust")}
                                                onClick={() => (location.hash = "/settings/permission")}
                                              >
                                                <Icon name="sliders" class="size-3.5" />
                                              </Button>
                                            </Tip>
                                            <Tip label={t("automation.permission.retry")}>
                                              <Button
                                                type="button"
                                                variant="quiet"
                                                size="icon-xs"
                                                aria-label={t("automation.permission.retry")}
                                                disabled={busy()}
                                                onClick={() => void act(() => runSchedule(row().id))}
                                              >
                                                <Icon name="replay" class="size-3.5" />
                                              </Button>
                                            </Tip>
                                          </Show>
                                          <Show when={run.session_id}>
                                            <Tip label={sessionLabel()}>
                                              <Button
                                                type="button"
                                                variant="quiet"
                                                size="icon-xs"
                                                aria-label={sessionLabel()}
                                                onClick={() => (location.hash = `/session/${encodeURIComponent(run.session_id!)}`)}
                                              >
                                                <Icon name="message" class="size-3.5" />
                                              </Button>
                                            </Tip>
                                          </Show>
                                        </div>
                                      </div>
                                    </li>
                                  );
                                }}
                              </For>
                            </ol>
                            <Show when={selectedRuns().length > 5}>
                              <Button
                                variant="quiet"
                                size="xs"
                                class="mt-1 h-6 w-full justify-center gap-1 text-2xs text-muted-foreground"
                                onClick={() => setExpandedRunsFor(runsExpanded() ? undefined : selected()?.id)}
                              >
                                <Icon name={runsExpanded() ? "chevron" : "chevron-right"} class={cn("size-3.5", runsExpanded() && "rotate-180")} />
                                {runsExpanded() ? t("fleet.status.less") : t("fleet.status.all", { n: selectedRuns().length })}
                              </Button>
                            </Show>
                          </Show>
                        </div>
                      </Card>
                    )}
                  </Show>
                </div>
              </Show>
            </Show>
          </>
        }
      >
        {(state) => (
          <ScheduleForm
            controller={props.controller}
            workspaces={props.workspaces}
            source={state.source}
            mode={state.mode}
            onCancel={() => setForm(undefined)}
            onSaved={() => {
              setForm(undefined);
              if (state.mode === "edit" && state.source) select(state.source.id);
            }}
          />
        )}
      </Show>

      <ConfirmDialog
        open={pendingRemove() !== undefined}
        title={t("schedule.panel.removeTitle")}
        description={t("schedule.panel.removeBody", { name: pendingRemove()?.name ?? "" })}
        confirmLabel={t("schedule.panel.remove")}
        cancelLabel={t("schedule.panel.cancel")}
        pending={busy()}
        onConfirm={() => {
          const row = pendingRemove();
          if (!row) return;
          void act(() => deleteSchedule(row.id)).then(() => {
            setPendingRemove(undefined);
            if (props.selectedId?.() === row.id) select();
          });
        }}
        onCancel={() => setPendingRemove(undefined)}
      />
    </div>
  );
}

function workspaceName(path: string): string {
  return path.split(/[/\\]/).filter(Boolean).at(-1) ?? path;
}

function toneClass(tone: "neutral" | "warn" | "bad"): string | undefined {
  if (tone === "bad") return "text-status-error";
  if (tone === "warn") return "text-status-cancelled";
  return undefined;
}
