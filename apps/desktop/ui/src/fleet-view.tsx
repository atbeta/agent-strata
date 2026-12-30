import { createMemo, createResource, createSignal, For, Match, Show, Switch, type JSX } from "solid-js";
import {
  fetchDailyUsage,
  fmtUsd,
  realWorkspace,
  type DailyUsageRow,
  type ScheduleRow,
  type ScheduleRun,
  type SessionRow,
} from "./api";
import { sessionStatus } from "./session-status";
import { iconOnlyMarkVisible, SessionStatusMark } from "@/components/ui/session-status";
import { ShellMark } from "./shell-mark";
import {
  cacheEfficiency,
  fleetModels,
  fleetPeriodTrend,
  fleetProjects,
  fleetRecent,
  fleetStatus,
  fleetTotals,
  fmtShare,
  isHomeWorkspace,
  overviewProjectName,
  overviewTimeText,
  PERIODS,
  relTime,
  sessionPeriodTotals,
  shareOf,
  shortWorkspacePath,
  tokenTotal,
  type FleetTotals,
  type Period,
  type TokenKey,
  type TrendPoint,
} from "./fleet";
import { compactNum, num, t, tn } from "./i18n";
import { modelIdLabel } from "./provider-visibility";
import { FleetDevSection } from "./fleet-dev";
import { displayTitle } from "./session-title";
import { dateTimeText, runResultText, runStatusText, scheduleFacts } from "./schedule-format";
import { ScheduleRowAction, ScheduleTarget } from "./schedule-row";
import { attentionScheduleRows, latestScheduleRun, upcomingScheduleRows } from "./schedule-summary";
import { Icon } from "./icons";
import { Tip } from "./tip";
import { RowButton } from "@/components/ui/row-button";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { MiniTabs } from "@/components/ui/mini-tabs";
import { Card } from "@/components/ui/card";
import { PageSectionHeader } from "@/components/ui/section-header";
import { handleRovingKey } from "./roving-key";
import { cn } from "@/lib/utils";

/**
 * Chart marks, not status.
 *
 * The `--chart-*` slots exist so a bar can be a bar. `status-active` green and
 * `status-cancelled` amber are the same hues, but a reader who has seen them in
 * the sidebar reads them as a running session and a cancelled one — so a spend
 * column in those colours would report a status this page never observed.
 */
const TOKEN_TONE: Record<TokenKey, string> = {
  input: "bg-chart-1",
  cacheRead: "bg-chart-3",
  cacheWrite: "bg-chart-4",
  output: "bg-chart-2",
  reasoning: "bg-chart-5",
};

/** `satisfies` rather than an annotation: the labels have to stay literal, or
 *  `t()` widens them to `string` and the key check stops being a check. */
const TOKEN_LABEL = {
  input: "fleet.tokens.input",
  cacheRead: "fleet.tokens.cacheRead",
  cacheWrite: "fleet.tokens.cacheWrite",
  output: "fleet.tokens.output",
  reasoning: "fleet.tokens.reasoning",
} as const satisfies Record<TokenKey, string>;

/** The order a breakdown reads in: prompt in, cache served, model wrote back. */
const TOKEN_ORDER: TokenKey[] = ["input", "cacheRead", "cacheWrite", "output", "reasoning"];

const TREND_DAYS = 14;
const STATUS_SHOWN = 5;
/* Both lists draw two-line rows now, so equal counts land both cards on the
   same bottom edge. */
const RECENT_SHOWN = 10;
const RANK_SHOWN = 10;
const PERIOD_OPTIONS = PERIODS.map((id) => ({ id }));

/**
 * The landing pane.
 *
 * The sidebar is already the list of sessions, so this does not repeat "pick
 * one" as its only job. It answers what the list cannot: whether anything is
 * waiting on a person, what the current scope has cost, and which directories
 * and models the spend sits in.
 *
 * Status leads because it is the only thing on the page that asks for an
 * action. Usage comes second, and its windows are what actually happened
 * inside them — the day's usage buckets, never a session's lifetime
 * re-labelled as "today". While the first buckets are in flight the figures
 * say "—" rather than guess; a refresh after a sync keeps the last set until
 * the new one lands, and the lists fall back to what the session rows alone
 * can say.
 */
export function FleetView(props: {
  onNewSession?: () => void;
  loadingSessions?: boolean;
  sessionsFailed?: boolean;
  retrySessions?: () => void;
  sessions: SessionRow[];
  schedules: ScheduleRow[];
  runs?: ScheduleRun[];
  now: number;
  /** Changes after a sync: the usage buckets are stale even when the rows are not. */
  refreshKey?: number;
  /**
   * False while no backend is attached. `busy` and `needs_input` are the last
   * tick the store holds, and with nothing to run, a session cannot be either —
   * so the status card would report a stale tick as a live one. Everything else
   * on this page is local and stays.
   */
  live?: boolean;
  /** A row above the cards, for a page-level fact that is not a card of its own. */
  notice?: JSX.Element;
  onOpen: (id: string) => void;
  onOpenAutomation: (id?: string) => void;
  onOpenProject: (directory: string) => void;
}) {
  const [period, setPeriod] = createSignal<Period>("total");
  const [rank, setRank] = createSignal<"projects" | "models">("projects");
  const [allRecent, setAllRecent] = createSignal(false);
  const [allRank, setAllRank] = createSignal(false);
  const [lastBuckets, setLastBuckets] = createSignal<DailyUsageRow[]>();
  // The service buckets by the caller's zone, so the UI's day keys agree
  // with the service's day keys by construction.
  const [daily, { refetch: refetchDaily }] = createResource(
    () => props.refreshKey ?? 1,
    async () => {
      const rows = await fetchDailyUsage(Intl.DateTimeFormat().resolvedOptions().timeZone);
      setLastBuckets(rows);
      return rows;
    },
  );
  // Resource reads throw after a failed refresh; the explicit last-success
  // snapshot keeps known usage visible without turning the failure into zeroes.
  const buckets = () => lastBuckets();

  const totalsFor = (key: Period) =>
    buckets() ? fleetTotals(props.sessions, buckets()!, key, props.now) : undefined;

  const totals = () => totalsFor(period());
  const status = () => fleetStatus(props.sessions);
  const recent = () => fleetRecent(props.sessions, buckets() ?? [], period(), props.now);
  const perSession = () => sessionPeriodTotals(props.sessions, buckets() ?? [], period(), props.now);
  const projects = () => fleetProjects(props.sessions, buckets() ?? [], period(), props.now);
  const models = () => fleetModels(props.sessions, buckets() ?? [], period(), props.now);
  const trend = () =>
    buckets()
      ? fleetPeriodTrend(props.sessions, buckets()!, period(), props.now)
      : { points: [], weekly: false };

  const attentionSchedules = createMemo(() => attentionScheduleRows(props.schedules, props.runs ?? []));
  const upcomingSchedules = createMemo(() => {
    // Deduplicate before each group applies its own display limit.
    const seen = new Set(attentionSchedules().map((row) => row.id));
    return upcomingScheduleRows(props.schedules.filter((row) => !seen.has(row.id)));
  });

  const shownRecent = () => (allRecent() ? recent() : recent().slice(0, RECENT_SHOWN));
  /** Both breakdown tabs share one cap: a ranking past the head stops ranking. */
  const shownProjects = () => (allRank() ? projects() : projects().slice(0, RANK_SHOWN));
  const shownModels = () => (allRank() ? models() : models().slice(0, RANK_SHOWN));
  const rankCount = () => (rank() === "projects" ? projects().length : models().length);

  // The share bar divides one measure against itself, so it has to be the same
  // measure the row shows: tokens, not the dollar figure that now sits below it.
  const projectTokens = () => projects().reduce((sum, p) => sum + p.tokens, 0);
  const projectWhole = () =>
    projectTokens() > 0 ? projectTokens() : projects().reduce((sum, p) => sum + p.sessions, 0);
  const modelWhole = () => models().reduce((sum, m) => sum + m.tokens, 0);

  return (
    <div class="flex h-full min-h-0 flex-col overflow-hidden">
      <div class="min-h-0 flex-1 overflow-y-auto">
        <div class="mx-auto flex w-full max-w-6xl flex-col gap-7 px-6 py-6">
          {props.notice}
          <Show when={props.sessions.length === 0}>
            <Card>
              <Switch>
                <Match when={props.loadingSessions}>
                  <EmptyState icon="loading" title={t("startup.sessions")} class="py-8" />
                </Match>
                <Match when={props.sessionsFailed}>
                  <EmptyState
                    icon="alert"
                    tone="danger"
                    title={t("error.sessionList")}
                    class="py-8"
                    action={
                      <Button size="sm" variant="outline" onClick={() => props.retrySessions?.()}>
                        {t("session.retry")}
                      </Button>
                    }
                  />
                </Match>
                <Match when={!props.sessionsFailed && !props.loadingSessions}>
                  <EmptyState
                    icon="list"
                    title={t("fleet.overview.empty")}
                    description={props.onNewSession && t("fleet.overview.startHint")}
                    class="py-8"
                    action={props.onNewSession && (
                      <Button size="sm" onClick={() => props.onNewSession?.()}>{t("action.newSession")}</Button>
                    )}
                  />
                </Match>
              </Switch>
            </Card>
          </Show>
          <Show
            when={
              (props.live !== false && status().waiting.length + status().running.length > 0) ||
              attentionSchedules().length > 0
            }
          >
            <StatusCard
              waiting={props.live === false ? [] : status().waiting}
              running={props.live === false ? [] : status().running}
              attention={attentionSchedules()}
              runs={props.runs ?? []}
              now={props.now}
              onOpen={props.onOpen}
              onOpenAutomation={props.onOpenAutomation}
            />
          </Show>

          {/* What is about to run on the reader's behalf. Quiet by
              construction: a healthy schedule is information, not a call to
              act, so the card is a plain list and stays away while there is
              nothing armed. */}
          <Show when={upcomingSchedules().length > 0}>
            <Card as="section" class="divide-y divide-border overflow-hidden">
              <ScheduleGroup
                label={t("fleet.schedules.upcoming")}
                rows={upcomingSchedules()}
                now={props.now}
                line={(row, facts) => facts.next}
                onOpen={props.onOpenAutomation}
              />
            </Card>
          </Show>

          {/* What every session left running. It answers "what is on this
              machine", which the per-session panel cannot: the reader does not
              yet know which conversation owns the port. */}
          <FleetDevSection
            sessions={props.sessions}
            refreshKey={props.refreshKey}
            onOpenSession={props.onOpen}
          />

          <section>
            <div class="flex flex-wrap items-center justify-between gap-3">
              <PageSectionHeader label={t("fleet.usage")} />
              <PeriodSwitch value={period()} onChange={setPeriod} />
            </div>
            <div class="mt-2.5 flex flex-col gap-3">
              <Show when={daily.error && buckets()}>
                <Card class="flex items-center justify-between gap-3 px-3 py-2 text-xs text-muted-foreground" role="status">
                  <span>{t("fleet.usage.stale")}</span>
                  <Button variant="quiet" size="xs" onClick={() => void refetchDaily()}>
                    {t("session.retry")}
                  </Button>
                </Card>
              </Show>
              <Show
                when={!daily.error || buckets()}
                fallback={
                  <Card>
                    <EmptyState
                      icon="alert"
                      tone="danger"
                      title={t("fleet.usage.failed")}
                      class="py-8"
                      action={
                        <Button variant="outline" size="sm" onClick={() => void refetchDaily()}>
                          {t("session.retry")}
                        </Button>
                      }
                    />
                  </Card>
                }
              >
                <UsageCard
                  totals={totals()}
                  points={trend().points}
                  weekly={trend().weekly}
                  period={period()}
                />
              </Show>
            </div>
          </section>

          <Show when={props.sessions.length > 0}>
            <div class="grid grid-cols-1 items-start gap-4 pb-2 @min-[768px]/main:grid-cols-[minmax(0,1fr)_minmax(16rem,20rem)]">
              <section class="min-w-0">
                <div class="flex items-center justify-between gap-3">
                  <PageSectionHeader label={t("fleet.overview.recent")} count={recent().length} />
                  <Show when={recent().length > RECENT_SHOWN}>
                    <Button
                      variant="quiet"
                      size="xs"
                      class="h-6 px-1.5 text-2xs font-normal"
                      aria-expanded={allRecent()}
                      onClick={() => setAllRecent((value) => !value)}
                    >
                      {allRecent()
                        ? t("fleet.recent.less")
                        : t("fleet.recent.all", { n: num(recent().length) })}
                    </Button>
                  </Show>
                </div>
                <Card class="mt-2.5 overflow-hidden">
                  <Show
                    when={recent().length > 0}
                    fallback={<p class="px-4 py-6 text-2xs text-muted-foreground">{t("fleet.overview.emptyPeriod")}</p>}
                  >
                    <ul class="divide-y divide-border">
                      <For each={shownRecent()}>
                        {(s) => {
                          const used = () => perSession().get(s.summary.session_id);
                          const modelId = () => modelIdPart(used()?.model ?? null);
                          const mark = () => {
                            const status = sessionStatus(s);
                            return iconOnlyMarkVisible(status) ? status : undefined;
                          };
                          return (
                            <li>
                              <RowButton
                                class="rounded-none px-4 py-2.5"
                                onClick={() => props.onOpen(s.summary.session_id)}
                              >
                                <span class="min-w-0 flex-1">
                                  <span class="flex min-w-0 items-center gap-1.5">
                                    <span class="min-w-0 truncate text-sm text-foreground">
                                      {displayTitle(s.title ?? s.summary.title) ?? t("common.untitled")}
                                    </span>
                                    <Show when={mark()}>{(st) => <SessionStatusMark status={st()} iconOnly />}</Show>
                                    <Show when={s.shell}>
                                      {(shell) => <ShellMark command={shell().command} detail={shell().detail} />}
                                    </Show>
                                  </span>
                                  <span class="mt-0.5 block truncate text-2xs text-muted-foreground">
                                    {projectLabel(s)}
                                    <Show when={modelId()}>
                                      <span class="text-faint-foreground">{" · "}</span>
                                      <span>{modelIdLabel(modelId()!)}</span>
                                    </Show>
                                  </span>
                                </span>
                                <span class="flex shrink-0 flex-col items-end text-right">
                                  <Show when={(used()?.tokens ?? 0) > 0}>
                                    <Tip label={num(used()!.tokens)}>
                                      <span
                                        class="block text-2xs font-medium tabular-nums text-foreground/80"
                                        title={`${t("fleet.overview.estCost")} ${fmtUsd(used()!.cost)}`}
                                      >
                                        {compactNum(used()!.tokens)}
                                      </span>
                                    </Tip>
                                  </Show>
                                  <Tip label={dateTimeText(Date.parse(s.summary.last_ts))}>
                                    <span class="mt-0.5 block text-2xs tabular-nums text-faint-foreground">
                                      {overviewTimeText(s.summary.last_ts, props.now)}
                                    </span>
                                  </Tip>
                                </span>
                              </RowButton>
                            </li>
                          );
                        }}
                      </For>
                    </ul>
                  </Show>
                </Card>
              </section>

              <section class="min-w-0">
                <div class="flex items-center justify-between gap-2">
                  <div class="flex min-w-0 items-baseline gap-3">
                    <PageSectionHeader label={t("fleet.rank")} />
                    <Show when={rankCount() > RANK_SHOWN}>
                      <Button
                        variant="quiet"
                        size="xs"
                        class="h-6 px-1 text-2xs font-normal"
                        aria-expanded={allRank()}
                        onClick={() => setAllRank((value) => !value)}
                      >
                        {allRank()
                          ? t("fleet.rank.less")
                          : t("fleet.rank.all", { n: num(rankCount()) })}
                      </Button>
                    </Show>
                  </div>
                  <MiniTabs
                    kind="radio"
                    label={t("fleet.rank")}
                    value={rank()}
                    onChange={(id) => setRank(id as "projects" | "models")}
                    options={[
                      { id: "projects", label: t("fleet.rank.projects") },
                      { id: "models", label: t("fleet.rank.models") },
                    ]}
                  />
                </div>
                <Card class="mt-2.5 overflow-hidden">
                  <Show
                    when={rank() === "projects"}
                    fallback={
                      <Show
                        when={models().length > 0}
                        fallback={<p class="px-4 py-6 text-2xs text-muted-foreground">{t("fleet.overview.emptyPeriod")}</p>}
                      >
                        <ul class="divide-y divide-border">
                          <For each={shownModels()}>
                            {(m) => (
                              <li class="relative overflow-hidden">
                                <ShareFill part={m.tokens} whole={modelWhole()} />
                                <div class="relative px-4 py-2.5">
                                  <ModelBody model={m} whole={modelWhole()} />
                                </div>
                              </li>
                            )}
                          </For>
                        </ul>
                      </Show>
                    }
                  >
                    <Show
                      when={projects().length > 0}
                      fallback={<p class="px-4 py-6 text-2xs text-muted-foreground">{t("fleet.overview.emptyPeriod")}</p>}
                    >
                      <ul class="divide-y divide-border">
                        <For each={shownProjects()}>
                          {(p) => (
                            <li>
                              <ProjectRow
                                project={p}
                                part={projectTokens() > 0 ? p.tokens : p.sessions}
                                whole={projectWhole()}
                                onOpen={p.workspace ? () => props.onOpenProject(p.workspace!) : undefined}
                              />
                            </li>
                          )}
                        </For>
                      </ul>
                    </Show>
                  </Show>
                </Card>
              </section>
            </div>
          </Show>
        </div>
      </div>
    </div>
  );
}

function projectLabel(s: SessionRow): string {
  const ws = realWorkspace(s.workspace ?? s.summary.workspace);
  return ws ? overviewProjectName(ws) : t("sidebar.project.none");
}

/** `providerID/modelID` → the modelID half; anything without a slash is all ID. */
function modelIdPart(model: string | null): string | null {
  if (!model) return null;
  const i = model.indexOf("/");
  return i < 0 ? model : model.slice(i + 1);
}

/** `providerID/modelID` → the providerID half, or null when there is none. */
function providerIdPart(model: string | null): string | null {
  if (!model) return null;
  const i = model.indexOf("/");
  return i < 0 ? null : model.slice(0, i);
}

/**
 * The sessions that are waiting on somebody or still working, at the top of
 * the page — the one thing here that asks for an action earns the first slot.
 * Waiting outranks running because a session stopped at a permission prompt
 * is going nowhere until a person answers it.
 *
 * Nothing waiting renders no card. That ordinary case is a line on the page
 * title, not a banner, and not in the green that means a session is running.
 */
function StatusCard(props: {
  waiting: SessionRow[];
  running: SessionRow[];
  attention: ScheduleRow[];
  runs: ScheduleRun[];
  now: number;
  onOpen: (id: string) => void;
  onOpenAutomation: (id?: string) => void;
}) {
  return (
    <Card as="section" class="divide-y divide-border overflow-hidden">
        <StatusGroup
          label={t("fleet.status.waiting")}
          rows={props.waiting}
          now={props.now}
          accent
          onOpen={props.onOpen}
        />
        {/* A schedule that did not run clean is the same kind of news as a
            session waiting on a person: it happened while nobody was
            watching, and nowhere else in the app says it. */}
        <ScheduleGroup
          label={t("fleet.status.schedules")}
          rows={props.attention}
          now={props.now}
          accent
          line={(row, facts) => {
            const run = latestScheduleRun(props.runs, row.id);
            const permission = run?.execution_status && runStatusText(run);
            if (!row.enabled || !facts.next) return permission || facts.last;
            return (
              <>
                {permission || runResultText(row.last_result)}
                <span class="text-muted-foreground"> · {facts.next}</span>
              </>
            );
          }}
          onOpen={props.onOpenAutomation}
        />
        <StatusGroup label={t("fleet.status.running")} rows={props.running} now={props.now} onOpen={props.onOpen} />
    </Card>
  );
}

function ScheduleGroup(props: {
  label: string;
  rows: ScheduleRow[];
  now: number;
  accent?: boolean;
  line: (row: ScheduleRow, facts: ReturnType<typeof scheduleFacts>) => JSX.Element;
  onOpen: (id?: string) => void;
}) {
  const [expanded, setExpanded] = createSignal(false);
  const shown = () => (expanded() ? props.rows : props.rows.slice(0, STATUS_SHOWN));
  return (
    <Show when={props.rows.length > 0}>
      <div>
        <div
          class={cn(
            "px-4 pb-1 pt-2.5 text-2xs font-medium",
            props.accent ? "text-event-permission" : "text-muted-foreground",
          )}
        >
          {props.label}
          <span class="ml-1.5 tabular-nums text-faint-foreground">{props.rows.length}</span>
        </div>
        <ul>
          <For each={shown()}>
            {(row) => {
              const facts = () => scheduleFacts(row, "", props.now);
              const lastRun = () => props.accent && row.last_run_at && dateTimeText(Date.parse(row.last_run_at));
              return (
                <li
                  class="relative flex flex-wrap items-center gap-x-2 gap-y-1 px-4 py-2 transition-colors hover:bg-secondary/70"
                  title={lastRun() ? `${t("schedule.panel.lastRun")} · ${lastRun()}` : undefined}
                >
                  <ScheduleRowAction
                    class="min-w-28 flex-1 focus-visible:after:ring-inset"
                    onClick={() => props.onOpen(row.id)}
                  >
                    <span class="flex h-4 w-4 shrink-0 items-center justify-center text-muted-foreground">
                      <Icon name="clock" class="h-3.5 w-3.5" />
                    </span>
                    <span class="min-w-0 flex-1 truncate text-sm text-foreground">{row.name}</span>
                  </ScheduleRowAction>
                  <Show when={row.target_title}>
                    <span class="min-w-0 max-w-40 truncate text-right text-2xs text-muted-foreground">
                      <ScheduleTarget row={row} />
                    </span>
                  </Show>
                  <span
                    class={cn(
                      "ml-auto text-right text-2xs tabular-nums",
                      props.accent ? "text-event-permission" : "text-muted-foreground",
                    )}
                  >
                    {props.line(row, facts())}
                  </span>
                </li>
              );
            }}
          </For>
        </ul>
        <Show when={props.rows.length > STATUS_SHOWN}>
          <div class="px-4 pb-2 pt-1">
            <Button
              variant="quiet"
              size="xs"
              class="w-full"
              aria-expanded={expanded()}
              onClick={() => setExpanded((value) => !value)}
            >
              {expanded() ? t("fleet.status.less") : t("fleet.status.all", { n: num(props.rows.length) })}
            </Button>
          </div>
        </Show>
      </div>
    </Show>
  );
}

function StatusGroup(props: {
  label: string;
  rows: SessionRow[];
  now: number;
  accent?: boolean;
  onOpen: (id: string) => void;
}) {
  const [expanded, setExpanded] = createSignal(false);
  const shown = () => (expanded() ? props.rows : props.rows.slice(0, STATUS_SHOWN));
  return (
    <Show when={props.rows.length > 0}>
      <div>
        <div
          class={cn(
            "px-4 pb-1 pt-2.5 text-2xs font-medium",
            props.accent ? "text-event-permission" : "text-muted-foreground",
          )}
        >
          {props.label}
          <span class="ml-1.5 tabular-nums text-faint-foreground">{props.rows.length}</span>
        </div>
        <ul>
          <For each={shown()}>
            {(s) => (
              <li>
                <RowButton
                  class="rounded-none px-4 py-2"
                  onClick={() => props.onOpen(s.summary.session_id)}
                >
                  <SessionStatusMark status={sessionStatus(s)} iconOnly class="w-3.5 justify-center" />
                  <span class="flex min-w-0 flex-1 items-center gap-1.5">
                    <span class="min-w-0 truncate text-sm text-foreground">
                      {displayTitle(s.title ?? s.summary.title) ?? t("common.untitled")}
                    </span>
                    <Show when={s.shell}>
                      {(shell) => <ShellMark command={shell().command} detail={shell().detail} />}
                    </Show>
                  </span>
                  <span class="min-w-0 max-w-40 shrink-0 truncate text-right text-2xs text-muted-foreground">
                    {projectLabel(s)}
                  </span>
                  <span class="shrink-0 text-2xs tabular-nums text-faint-foreground">
                    {relTime(s.summary.last_ts, props.now)}
                  </span>
                </RowButton>
              </li>
            )}
          </For>
        </ul>
        <Show when={props.rows.length > STATUS_SHOWN}>
          <div class="px-4 pb-2 pt-1">
            <Button
              variant="quiet"
              size="xs"
              class="w-full"
              aria-expanded={expanded()}
              onClick={() => setExpanded((value) => !value)}
            >
              {expanded() ? t("fleet.status.less") : t("fleet.status.all", { n: num(props.rows.length) })}
            </Button>
          </div>
        </Show>
      </div>
    </Show>
  );
}

function PeriodSwitch(props: { value: Period; onChange: (p: Period) => void }) {
  const buttons = new Map<Period, HTMLButtonElement>();
  return (
    <div
      class="period-switch flex items-center gap-0.5 rounded-lg border border-border/70 bg-secondary/40 p-0.5"
      role="radiogroup"
      aria-label={t("fleet.usage")}
    >
      <For each={PERIODS}>
        {(key) => (
          <Button
            ref={(el) => buttons.set(key, el)}
            type="button"
            variant="quiet"
            size="xs"
            role="radio"
            aria-checked={props.value === key}
            tabIndex={props.value === key ? 0 : -1}
            class={cn(
              "period-option h-auto rounded-md px-2.5 py-1 text-2xs font-medium",
              props.value === key ? "bg-card text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground",
            )}
            onClick={() => props.onChange(key)}
            onKeyDown={(event) =>
              handleRovingKey(
                event,
                PERIODS.indexOf(key),
                PERIOD_OPTIONS,
                (id) => props.onChange(id as Period),
                PERIODS.map((p) => buttons.get(p)),
              )
            }
          >
            {t(`fleet.period.${key}` as "fleet.period.total")}
          </Button>
        )}
      </For>
    </div>
  );
}

/**
 * One hero figure for the selected window, three secondary metrics beside it,
 * and the trend plus composition below. The dollar figure is a list-price
 * estimate: a window whose buckets report zero cost shows "—" rather than
 * claiming the work was free.
 */
function UsageCard(props: {
  totals: FleetTotals | undefined;
  points: TrendPoint[];
  weekly: boolean;
  period: Period;
}) {
  const parts = () =>
    TOKEN_ORDER.map((key) => ({ key, tokens: props.totals?.[key] ?? 0 })).filter((p) => p.tokens > 0);
  const whole = () => tokenTotal(props.totals!);
  const metric = (label: string, value: () => JSX.Element) => (
    <div class="min-w-0">
      <div class="text-2xs text-muted-foreground">{label}</div>
      <div class="mt-1 truncate text-lg font-medium tabular-nums text-foreground">
        {props.totals ? value() : "—"}
      </div>
    </div>
  );
  return (
    <Card as="section" class="usage-hero-card overflow-hidden">
      <div class="flex flex-wrap items-center justify-between gap-x-8 gap-y-4 px-5 pt-4 pb-4">
        <div class="min-w-[12rem] shrink-0">
          <div class="text-xs font-medium text-muted-foreground">
            {t(`fleet.period.${props.period}` as "fleet.period.total")}
          </div>
          <div class="mt-1 flex items-baseline gap-1.5 tabular-nums">
            <span class="text-3xl font-semibold tracking-tight text-foreground">
              {props.totals ? compactNum(whole()) : "—"}
            </span>
            <span class="text-xs text-muted-foreground">{t("fleet.unit.tokens")}</span>
          </div>
          <div class="mt-1.5 flex flex-wrap items-center gap-x-2 text-2xs text-muted-foreground">
            <span>{props.totals ? tn("fleet.overview.tileSessions", props.totals.sessions) : "—"}</span>
            <span class="text-faint-foreground">·</span>
            <Tip
              label={
                props.totals && props.totals.cost > 0
                  ? `${t("fleet.overview.estCost")} ${fmtUsd(props.totals.cost)}`
                  : t("fleet.overview.costUnpriced")
              }
            >
              <span
                class={cn(
                  "tabular-nums",
                  props.totals && props.totals.cost > 0 ? "font-mono text-foreground/85" : "text-muted-foreground",
                )}
              >
                {props.totals && props.totals.cost > 0 ? fmtUsd(props.totals.cost) : "—"}
              </span>
            </Tip>
          </div>
        </div>
        <div class="grid min-w-0 flex-1 basis-[24rem] grid-cols-3 gap-4">
          {metric(t("fleet.overview.cacheHit"), () => fmtShare(cacheEfficiency(props.totals!) * 100))}
          {metric(t("fleet.overview.tools"), () => (
            <Show when={props.totals!.toolErrors > 0} fallback={num(props.totals!.tools)}>
              <Tip label={t("info.tool_calls.failed", { n: num(props.totals!.toolErrors) })}>
                <span>{num(props.totals!.tools)}</span>
              </Tip>
            </Show>
          ))}
          <Show when={!props.totals || props.totals.usageSessions > 0}>
            {metric(t("fleet.overview.toolsPerSession"), () =>
              (props.totals!.tools / props.totals!.usageSessions).toFixed(1),
            )}
          </Show>
        </div>
      </div>
      <div class="grid border-t border-border/80 @min-[768px]/main:grid-cols-[minmax(0,1fr)_248px]">
        <TrendChart points={props.points} weekly={props.weekly} period={props.period} />
        <div class="border-border px-4 py-3.5 @max-[768px]/main:border-t @min-[768px]/main:border-l">
          <span class="text-xs font-medium text-muted-foreground">{t("fleet.overview.mix")}</span>
          <Tip
            label={
              props.totals
                ? parts()
                    .map((p) => `${t(TOKEN_LABEL[p.key])} ${num(p.tokens)}`)
                    .join(" · ")
                : ""
            }
            content={
              props.totals && parts().length > 0
                ? () => <MixTip parts={parts()} whole={tokenTotal(props.totals!)} />
                : undefined
            }
            class="mt-2.5 block w-full"
          >
            <span class="flex h-2 w-full overflow-hidden rounded-full bg-foreground/10">
              <For each={parts()}>
                {(p) => (
                  <span
                    class={cn("block h-full", TOKEN_TONE[p.key])}
                    style={{ width: `${(p.tokens / tokenTotal(props.totals!)) * 100}%` }}
                  />
                )}
              </For>
            </span>
          </Tip>
          <Show when={parts().length > 0}>
            <div class="mt-3 flex flex-col gap-1.5">
              <For each={parts()}>
                {(p) => (
                  <Tip label={`${t(TOKEN_LABEL[p.key])} · ${num(p.tokens)}`} class="block">
                    <div class="flex items-center gap-2 text-2xs">
                      <span class={cn("size-1.5 shrink-0 rounded-full", TOKEN_TONE[p.key])} />
                      <span class="min-w-0 flex-1 truncate text-muted-foreground">{t(TOKEN_LABEL[p.key])}</span>
                      <span class="shrink-0 tabular-nums text-foreground/85">
                        {fmtShare(shareOf(p.tokens, whole()))}
                      </span>
                    </div>
                  </Tip>
                )}
              </For>
            </div>
          </Show>
        </div>
      </div>
    </Card>
  );
}

/** The mix row's hover: what the thin bar is made of, spelled out. */
function MixTip(props: { parts: { key: TokenKey; tokens: number }[]; whole: number }) {
  return (
    <div class="w-44">
      <div class="flex flex-col gap-1">
        <For each={props.parts}>
          {(p) => (
            <div class="flex items-baseline gap-1.5">
              <span class={cn("size-1.5 shrink-0 rounded-full", TOKEN_TONE[p.key])} />
              <span class="min-w-0 flex-1 truncate text-2xs text-muted-foreground">
                {t(TOKEN_LABEL[p.key])}
              </span>
              <span class="text-2xs tabular-nums text-foreground">{num(p.tokens)}</span>
              <span class="w-10 shrink-0 text-right text-2xs tabular-nums text-faint-foreground">
                {fmtShare(shareOf(p.tokens, props.whole))}
              </span>
            </div>
          )}
        </For>
      </div>
    </div>
  );
}

function TrendChart(props: { points: TrendPoint[]; weekly: boolean; period: Period }) {
  const max = () => Math.max(...props.points.map((p) => p.tokens), 0);
  const height = (p: TrendPoint) => {
    const top = max();
    if (!(p.tokens > 0) || !(top > 0)) return "0%";
    return `${Math.max(2.5, (p.tokens / top) * 100)}%`;
  };
  const rangeLabel = () => {
    if (props.period === "today") return t("fleet.overview.lastDays", { n: String(TREND_DAYS) });
    if (props.period === "week") return t("fleet.overview.lastDays", { n: "7" });
    if (props.period === "month") return t("fleet.period.month");
    return props.weekly
      ? `${t("fleet.period.total")} · ${t("fleet.overview.byWeek")}`
      : t("fleet.period.total");
  };
  const today = () => props.points.at(-1);
  return (
    <div class="flex h-full min-w-0 flex-col px-5 py-3.5">
      <div class="flex flex-wrap items-baseline gap-x-2 gap-y-1 text-2xs tabular-nums text-muted-foreground">
        <span>{t("fleet.overview.trend")}</span>
        <span class="text-faint-foreground">·</span>
        <span>{rangeLabel()}</span>
        <Show when={max() > 0}>
          <span class="ml-auto">{t("fleet.overview.peak", { n: compactNum(max()) })}</span>
        </Show>
      </div>
      <div class="trend-baseline relative mt-3 min-h-24 flex-1 border-b border-border/80">
        <Show when={max() > 0}>
          <span
            aria-hidden="true"
            class="pointer-events-none absolute inset-x-0 top-1/2 border-t border-dashed border-border/60"
          />
        </Show>
        <Show when={props.points.length && max() === 0}>
          <span class="absolute inset-0 grid place-items-center text-2xs text-muted-foreground">
            {t("fleet.overview.noTokens")}
          </span>
        </Show>
        <div class="absolute inset-0 flex items-stretch gap-1">
          <For each={props.points}>
            {(p) => {
              const dayText = p.endLabel ? `${p.label} – ${p.endLabel}` : p.label;
              const label = `${dayText} · ${num(p.tokens)} · ${tn("fleet.overview.sessionCount", p.sessions)}`;
              return (
                <Tip
                  label={label}
                  content={() => <TrendTip point={p} />}
                  class="trend-column flex h-full min-w-0 flex-1 flex-col justify-end"
                >
                  <span
                    tabIndex={0}
                    role="img"
                    aria-label={label}
                    class="trend-bar-hit flex h-full w-full flex-col items-center justify-end rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                  >
                    <Show when={p.tokens > 0}>
                      <span
                        class="trend-bar-fill relative block w-full max-w-8 rounded-t-[3px] transition-[filter,background-color,background-image] duration-150"
                        style={{ height: height(p) }}
                      />
                    </Show>
                  </span>
                </Tip>
              );
            }}
          </For>
        </div>
      </div>
      <div class="mt-2 flex gap-1" aria-hidden="true">
        <For each={props.points}>
          {(p, i) => (
            <span
              class={cn(
                "flex min-w-0 flex-1 justify-center whitespace-nowrap text-2xs leading-none tabular-nums first:justify-start last:justify-end",
                p === today() ? "font-medium text-foreground" : "text-muted-foreground",
              )}
            >
              {labelled(i(), props.points.length) ? (props.weekly && p.endLabel && i() === props.points.length - 1 ? p.endLabel : p.label) : ""}
            </span>
          )}
        </For>
      </div>
    </div>
  );
}

/** Always label the first and last column while keeping safe breathing room. */
export function labelled(index: number, total: number): boolean {
  if (total <= 8 || index === 0 || index === total - 1) return true;
  const step = Math.max(3, Math.ceil((total - 1) / 8));
  const minLastGap = Math.max(2, Math.ceil(step * 0.65));
  return index % step === 0 && index <= total - 1 - minLastGap;
}

/** The numbers a bar stands for, spelled out instead of squinted at. */
function TrendTip(props: { point: TrendPoint }) {
  const parts = () =>
    TOKEN_ORDER.map((key) => ({ key, tokens: props.point.parts[key] })).filter((p) => p.tokens > 0);
  return (
    <div class="w-44">
      <div class="flex items-baseline justify-between gap-3">
        <span class="text-xs font-medium text-foreground">
          {props.point.endLabel ? `${props.point.label} – ${props.point.endLabel}` : props.point.label}
        </span>
        <span class="text-2xs tabular-nums text-muted-foreground">{num(props.point.tokens)}</span>
      </div>
      <div class="mt-1.5 flex flex-col gap-1">
        <For each={parts()}>
          {(p) => (
            <div class="flex items-baseline gap-1.5">
              <span class={cn("size-1.5 shrink-0 rounded-full", TOKEN_TONE[p.key])} />
              <span class="min-w-0 flex-1 truncate text-2xs text-muted-foreground">
                {t(TOKEN_LABEL[p.key])}
              </span>
              <span class="text-2xs tabular-nums text-foreground">{num(p.tokens)}</span>
            </div>
          )}
        </For>
        <div class="mt-0.5 flex items-baseline justify-between gap-3 border-t border-border pt-1">
          <span class="text-2xs text-muted-foreground">{t("fleet.overview.estCost")}</span>
          <span class="font-mono text-2xs tabular-nums text-foreground">{fmtUsd(props.point.cost)}</span>
        </div>
        <div class="flex items-baseline justify-between gap-3">
          <span class="text-2xs text-muted-foreground">{t("fleet.overview.sessions")}</span>
          <span class="text-2xs tabular-nums text-foreground">{num(props.point.sessions)}</span>
        </div>
      </div>
    </div>
  );
}

function ShareFill(props: { part: number; whole: number }) {
  return (
    <span
      aria-hidden="true"
      class="rank-share-fill pointer-events-none absolute inset-y-0 left-0"
      style={{ width: `${shareOf(props.part, props.whole)}%` }}
    />
  );
}

function ProjectRow(props: {
  project: { workspace?: string; sessions: number; cost: number; tokens: number };
  part: number;
  whole: number;
  onOpen?: () => void;
}) {
  return (
    <Show
      when={props.onOpen}
      fallback={
        <div class="relative overflow-hidden px-4 py-2.5">
          <ShareFill part={props.part} whole={props.whole} />
          <div class="relative flex">
            <ProjectBody project={props.project} part={props.part} whole={props.whole} />
          </div>
        </div>
      }
    >
      <RowButton class="relative overflow-hidden rounded-none px-4 py-2.5" onClick={() => props.onOpen?.()}>
        <ShareFill part={props.part} whole={props.whole} />
        <ProjectBody project={props.project} part={props.part} whole={props.whole} />
      </RowButton>
    </Show>
  );
}

function ProjectBody(props: {
  project: { workspace?: string; sessions: number; cost: number; tokens: number };
  part: number;
  whole: number;
}) {
  return (
    <span class="relative flex min-w-0 flex-1 flex-col">
      <span class="flex items-baseline gap-2">
        <span class="min-w-0 flex-1 truncate text-sm text-foreground">
          {props.project.workspace ? overviewProjectName(props.project.workspace) : t("sidebar.project.none")}
        </span>
        <span class="w-12 shrink-0 text-right text-2xs font-medium tabular-nums text-foreground/80">
          {fmtShare(shareOf(props.part, props.whole))}
        </span>
        <span
          class="w-16 shrink-0 text-right text-2xs tabular-nums text-muted-foreground"
          title={`${t("fleet.overview.estCost")} ${fmtUsd(props.project.cost)}`}
        >
          {compactNum(props.project.tokens)}
        </span>
      </span>
      <span class="mt-0.5 flex items-baseline gap-2">
        <span
          class="min-w-0 flex-1 truncate font-mono text-2xs text-muted-foreground"
          title={props.project.workspace ?? ""}
        >
          {props.project.workspace
            ? isHomeWorkspace(props.project.workspace)
              ? props.project.workspace
              : shortWorkspacePath(props.project.workspace)
            : ""}
        </span>
        <span class="w-[4.5rem] shrink-0 text-right text-2xs text-faint-foreground">
          {tn("sidebar.sessionCount", props.project.sessions)}
        </span>
      </span>
    </span>
  );
}

/** A model's share of the window. Not a row button: there is nowhere a model
 *  opens to, so a click target here would promise a page that does not exist. */
function ModelBody(props: {
  model: { model: string | null; tokens: number; cost: number; sessions: number };
  whole: number;
}) {
  return (
    <span class="relative flex min-w-0 flex-col">
      <span class="flex items-baseline gap-2">
        <span class="min-w-0 flex-1 truncate text-sm text-foreground">
          {modelIdPart(props.model.model)
            ? modelIdLabel(modelIdPart(props.model.model)!)
            : t("fleet.model.unknown")}
        </span>
        <span class="w-12 shrink-0 text-right text-2xs font-medium tabular-nums text-foreground/80">
          {fmtShare(shareOf(props.model.tokens, props.whole))}
        </span>
        <span
          class="w-16 shrink-0 text-right text-2xs tabular-nums text-muted-foreground"
          title={`${t("fleet.overview.estCost")} ${fmtUsd(props.model.cost)}`}
        >
          {compactNum(props.model.tokens)}
        </span>
      </span>
      <span class="mt-0.5 flex items-baseline gap-2">
        <span class="min-w-0 flex-1 truncate text-2xs text-muted-foreground">
          {providerIdPart(props.model.model) ?? ""}
        </span>
        <span class="w-[4.5rem] shrink-0 text-right text-2xs text-faint-foreground">
          {tn("sidebar.sessionCount", props.model.sessions)}
        </span>
      </span>
    </span>
  );
}
