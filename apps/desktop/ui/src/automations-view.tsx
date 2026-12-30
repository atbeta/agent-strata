import { explain } from "./errors";
import { createEffect, createMemo, createResource, createSignal, For, onCleanup, Show } from "solid-js";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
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
  const [runningId, setRunningId] = createSignal<string>();
  const [actionError, setActionError] = createSignal<string>();
  const [pendingRemove, setPendingRemove] = createSignal<ScheduleRow>();
  const [expandedRunsFor, setExpandedRunsFor] = createSignal<string>();

  const attentionIds = createMemo(() => new Set(props.controller.attention().map((row) => row.id)));
  const isAttention = (row: ScheduleRow) => attentionIds().has(row.id);
  const latestBySchedule = createMemo(() => latestScheduleRuns(props.controller.runs()));
  const counts = createMemo(() => {
    const rows = props.controller.rows();
    let active = 0;
    let paused = 0;
    for (const row of rows) {
      if (row.enabled) active += 1;
      else paused += 1;
    }
    return {
      total: rows.length,
      active,
      paused,
      attention: props.controller.attention().length,
    };
  });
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
  const runNow = async (id: string) => {
    setRunningId(id);
    const startedAt = Date.now();
    try {
      await act(() => runSchedule(id));
      const remaining = Math.max(0, 400 - (Date.now() - startedAt));
      if (remaining > 0) await new Promise((resolve) => setTimeout(resolve, remaining));
    } finally {
      if (!disposed) setRunningId((cur) => (cur === id ? undefined : cur));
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

  const globalEmpty = () =>
    props.controller.loadState() === "ready" &&
    !props.controller.error() &&
    props.controller.rows().length === 0 &&
    status() === "all" &&
    query().trim() === "" &&
    workspace() === "";

  return (
    <div class="mx-auto w-full max-w-6xl px-6 py-5">
      <Show
        when={form()}
        keyed
        fallback={
          <>
            <Show when={!globalEmpty()}>
              <div class="flex flex-wrap items-center gap-2">
              <MiniTabs
                value={status()}
                options={[
                  {
                    id: "all",
                    label: t("automation.status.all"),
                    count: props.controller.loadState() === "ready" && counts().total > 0 ? counts().total : undefined,
                  },
                  {
                    id: "active",
                    label: t("automation.status.active"),
                    count: props.controller.loadState() === "ready" && counts().active > 0 ? counts().active : undefined,
                    live: counts().active > 0,
                  },
                  {
                    id: "paused",
                    label: t("automation.status.paused"),
                    count: props.controller.loadState() === "ready" && counts().paused > 0 ? counts().paused : undefined,
                  },
                  {
                    id: "attention",
                    label: t("automation.status.attention"),
                    count: props.controller.loadState() === "ready" && counts().attention > 0 ? counts().attention : undefined,
                  },
                ]}
                onChange={(value) => setStatus(value as StatusFilter)}
              />
              <div class="ml-auto flex flex-wrap items-center gap-2">
                <div class="relative">
                  <Icon
                    name="search"
                    class="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-faint-foreground"
                  />
                  <TextFieldInput
                    type="search"
                    size="sm"
                    class="w-52 pl-8 placeholder:text-faint-foreground"
                    value={query()}
                    placeholder={t("automation.search")}
                    aria-label={t("automation.search")}
                    onInput={(event) => setQuery(event.currentTarget.value)}
                  />
                </div>
                <ScheduleWorkspacePicker
                  filter
                  value={workspace()}
                  workspaces={workspaceOptions()}
                  onChange={setWorkspace}
                />
                <Button
                  size="sm"
                  class="gap-1.5"
                  disabled={props.controller.loadState() === "loading" || handoff.loading}
                  onClick={() => setForm({ mode: "create", key: "new" })}
                >
                  <Icon name="plus" class="size-3.5" />
                  {t("automation.new")}
                </Button>
              </div>
            </div>
            </Show>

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
                      <Button size="sm" class="gap-1.5" onClick={() => setForm({ mode: "create", key: "empty" })}>
                        <Icon name="plus" class="size-3.5" />
                        {t("automation.new")}
                      </Button>
                    }
                  />
                )}
              >
                <div class="mt-4 grid items-start gap-5 xl:grid-cols-[minmax(0,1fr)_360px]">
                  <Card class="min-w-0 divide-y divide-border/60 overflow-hidden">
                    <For each={filtered()}>
                      {(row) => {
                        const facts = createMemo(() => scheduleFacts(row, "", props.controller.now()));
                        const latest = createMemo(() => latestBySchedule().get(row.id));
                        const lastText = () => latest()?.execution_status ? runStatusText(latest()!) : facts().last;
                        const lastTone = () => latest()?.execution_status ? runStatusTone(latest()!) : facts().tone;
                        const isSelected = () => selected()?.id === row.id;
                        return (
                          <div
                            class={cn(
                              "min-w-0 px-4 py-3.5 transition-colors hover:bg-accent/15",
                              isSelected() && "bg-accent/35",
                            )}
                          >
                            <div class="flex items-start gap-3">
                              <div class="relative min-w-0 flex-1">
                                <ScheduleRowAction
                                  class="min-w-0"
                                  onClick={() => select(row.id)}
                                >
                                  <span
                                    aria-hidden="true"
                                    class={cn(
                                      "size-1.5 shrink-0 rounded-full",
                                      isAttention(row)
                                        ? "bg-status-error"
                                        : row.enabled
                                          ? "bg-status-active"
                                          : "border border-muted-foreground/50",
                                    )}
                                  />
                                  {/* The dot is the only place a row says it needs
                                      attention, and it is decorative to a reader:
                                      name the state in words for anyone who cannot
                                      see the colour. */}
                                  <Show when={isAttention(row)}>
                                    <span class="sr-only">{t("automation.status.attention")}</span>
                                  </Show>
                                  <span class={cn("truncate text-sm font-medium text-foreground", !row.enabled && "text-muted-foreground")}>
                                    {row.name}
                                  </span>
                                </ScheduleRowAction>
                                <Show when={row.prompt.trim()}>
                                  <p class="mt-1 truncate pl-3.5 text-xs text-muted-foreground">
                                    {row.prompt}
                                  </p>
                                </Show>
                                <div class="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 pl-3.5 text-2xs text-faint-foreground">
                                  <span class="inline-flex items-center gap-1 text-muted-foreground">
                                    <Icon name="clock" class="size-3 shrink-0 text-faint-foreground" />
                                    {whenText(row.when)}
                                  </span>
                                  <ScheduleTarget row={row} icon muted />
                                  <Show when={row.workspace}>
                                    <span class="inline-flex min-w-0 items-center gap-1" title={row.workspace}>
                                      <Icon name="folder" class="size-3 shrink-0" />
                                      <span class="truncate">{workspaceName(row.workspace!)}</span>
                                    </span>
                                  </Show>
                                  <span class="ml-auto inline-flex items-center gap-1.5 tabular-nums">
                                    <span>{facts().next || t("schedule.panel.noUpcoming")}</span>
                                    <span aria-hidden="true">·</span>
                                    <span class={toneClass(lastTone())}>{lastText()}</span>
                                  </span>
                                </div>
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
                      <Card class="sticky top-0 min-w-0 divide-y divide-border/60 overflow-hidden">
                        <div class="px-4 py-4">
                          <div class="flex items-center gap-2">
                            <h2 class="min-w-0 flex-1 truncate text-sm font-semibold text-foreground">{row().name}</h2>
                            <span
                              class={cn(
                                "inline-flex shrink-0 items-center gap-1.5 rounded-full px-2 py-0.5 text-2xs font-medium",
                                isAttention(row())
                                  ? "bg-destructive/10 text-destructive"
                                  : row().enabled
                                    ? "bg-status-active/10 text-status-active"
                                    : "bg-secondary/70 text-muted-foreground",
                              )}
                            >
                              <span
                                aria-hidden="true"
                                class={cn(
                                  "size-1.5 rounded-full",
                                  isAttention(row())
                                    ? "bg-status-error"
                                    : row().enabled
                                      ? "bg-status-active"
                                      : "border border-muted-foreground/60",
                                )}
                              />
                              {isAttention(row()) ? t("automation.status.attention") : row().enabled ? t("automation.status.active") : t("automation.status.paused")}
                            </span>
                          </div>
                          <Show when={row().prompt.trim()}>
                            <p class="mt-3 line-clamp-4 whitespace-pre-wrap break-words rounded-md bg-secondary/40 px-3 py-2 text-xs leading-5 text-foreground/85">
                              {row().prompt}
                            </p>
                          </Show>
                          <div class="mt-3 flex items-center gap-1.5">
                            <Button
                              size="xs"
                              variant="outline"
                              class="h-7 gap-1.5 px-2.5"
                              aria-busy={runningId() === row().id}
                              disabled={busy() || runningId() === row().id}
                              onClick={() => void runNow(row().id)}
                            >
                              <Icon
                                name={runningId() === row().id ? "refresh" : "play"}
                                class={cn("size-3", runningId() === row().id && "motion-safe:animate-spin")}
                              />
                              {runningId() === row().id ? t("automation.running") : t("automation.runNow")}
                            </Button>
                            <Button size="xs" variant="outline" class="h-7 gap-1.5 px-2.5" onClick={() => edit(row())}>
                              <Icon name="pencil" class="size-3" />
                              {t("schedule.panel.edit")}
                            </Button>
                            <DropdownMenu placement="bottom-end">
                              <DropdownMenuTrigger
                                variant="icon"
                                size="icon-xs"
                                class="ml-auto text-muted-foreground hover:text-foreground"
                                aria-label={t("automation.more")}
                              >
                                <Icon name="more" class="size-3.5" />
                              </DropdownMenuTrigger>
                              <DropdownMenuContent class="min-w-40">
                                <DropdownMenuItem onSelect={() => duplicate(row())}>
                                  <Icon name="copy" class="size-3.5 text-muted-foreground" />
                                  {t("automation.duplicate")}
                                </DropdownMenuItem>
                                <DropdownMenuSeparator />
                                <DropdownMenuItem class="text-destructive" onSelect={() => setPendingRemove(row())}>
                                  <Icon name="trash" class="size-3.5" />
                                  {t("schedule.panel.remove")}
                                </DropdownMenuItem>
                              </DropdownMenuContent>
                            </DropdownMenu>
                          </div>
                        </div>
                        <dl class="grid grid-cols-[64px_minmax(0,1fr)] gap-x-3 gap-y-2 px-4 py-3.5 text-2xs">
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
                          <dd class="tabular-nums text-foreground/85">{row().enabled && row().next_at ? dateTimeText(Date.parse(row().next_at!)) : t("schedule.panel.noUpcoming")}</dd>
                        </dl>
                        <div class="px-4 py-3.5">
                          <div class="flex items-center gap-2">
                            <h3 class="text-xs font-medium text-foreground">{t("automation.runs")}</h3>
                            <Show when={selectedRuns().length > 0}>
                              <span class="text-2xs tabular-nums text-faint-foreground">{selectedRuns().length}</span>
                            </Show>
                          </div>
                          <Show when={selectedRuns().length > 0} fallback={<p class="mt-3 text-2xs text-muted-foreground">{t("automation.noRuns")}</p>}>
                            <ol class={cn(
                              "mt-1.5 divide-y divide-border/50",
                              runsExpanded() ? "max-h-80 overflow-y-auto pr-1" : "overflow-hidden",
                            )}>
                              <For each={visibleRuns()}>
                                {(run) => {
                                  const statusLabel = () => runStatusText(run) || run.result;
                                  const statusTip = () => runStatusTipText(run);
                                  const tone = () => runStatusTone(run);
                                  /**
                                   * `runResultTone` folds every result it does not
                                   * recognise into "neutral", so a neutral tone
                                   * alone may not claim the success colour: only a
                                   * run that actually says `ok` wears it. Anything
                                   * else reads as no colour, which is what the
                                   * text beside it already does.
                                   */
                                  const dotTone = () =>
                                    tone() === "bad"
                                      ? "bg-status-error"
                                      : tone() === "warn"
                                        ? "bg-status-cancelled"
                                        : run.result === "ok"
                                          ? "bg-status-active/80"
                                          : "border border-muted-foreground/50";
                                  const sessionLabel = () => run.execution_status === "waiting-permission" ? t("automation.permission.handle") : t("automation.openSession");
                                  const fullTime = () => dateTimeText(Date.parse(run.ran_at));
                                  const timeText = () => runTimeText(Date.parse(run.ran_at), props.controller.now());
                                  return (
                                    <li class="group/run py-1.5 first:pt-1 last:pb-1">
                                      <div class="flex min-h-6 items-center gap-2 text-2xs">
                                        <span
                                          aria-hidden="true"
                                          class={cn("size-1.5 shrink-0 rounded-full", dotTone())}
                                        />
                                        <Tip label={statusTip()} disabled={statusTip() === statusLabel()}>
                                          <span
                                            tabIndex={0}
                                            class={cn(
                                              "truncate rounded-sm font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                                              toneClass(tone()) ?? "text-foreground/85",
                                            )}
                                          >
                                            {statusLabel()}
                                          </span>
                                        </Tip>
                                        <div class="ml-auto flex shrink-0 items-center gap-1.5">
                                          <Tip label={t(`automation.trigger.${run.trigger}`)}>
                                            <span
                                              role="img"
                                              aria-label={t(`automation.trigger.${run.trigger}`)}
                                              class="inline-flex w-3.5 items-center justify-center text-faint-foreground/75"
                                            >
                                              <Icon name={run.trigger === "manual" ? "circle-play" : "clock"} class="size-3" />
                                            </span>
                                          </Tip>
                                          <Tip label={fullTime()} disabled={fullTime() === timeText()}>
                                            <time dateTime={run.ran_at} class="text-faint-foreground tabular-nums">{timeText()}</time>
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
                                                onClick={() => void runNow(row().id)}
                                              >
                                                <Icon name="refresh" class="size-3.5" />
                                              </Button>
                                            </Tip>
                                          </Show>
                                          <Show when={run.session_id}>
                                            <Tip label={sessionLabel()}>
                                              <Button
                                                type="button"
                                                variant="quiet"
                                                size="icon-xs"
                                                class="text-faint-foreground/55 transition-colors group-hover/run:text-muted-foreground hover:text-foreground"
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
                                class="mt-1.5 h-6 w-full justify-center gap-1 text-2xs text-faint-foreground hover:text-foreground"
                                onClick={() => setExpandedRunsFor(runsExpanded() ? undefined : selected()?.id)}
                              >
                                <Icon name="chevron" class={cn("size-3 transition-transform", runsExpanded() && "rotate-180")} />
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
