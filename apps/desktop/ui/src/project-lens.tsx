import { createEffect, createSignal, For, onCleanup, Show } from "solid-js";
import { t } from "./i18n";
import { Icon } from "./icons";
import { Tip } from "./tip";
import { cn } from "./lib/utils";
import { backendLabel } from "./api";
import { projectName } from "./fleet";
import type { WorkspaceCtl } from "./use-workspace";
import type { GroupBy, PeriodLens, ScopeLens, StatusLens } from "./project-view";
import type { SessionListCtl } from "./use-session-list";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { TextField, TextFieldInput } from "@/components/ui/text-field";

/** One choice in a category. */
type Option = { id: string; label: string };

const STATUS_LABEL: Record<StatusLens, string> = {
  all: "sidebar.project.filter.all",
  busy: "sidebar.project.filter.status.busy",
  waiting: "sidebar.project.filter.status.waiting",
  idle: "sidebar.project.filter.status.idle",
};

const PERIOD_LABEL: Record<PeriodLens, string> = {
  all: "sidebar.project.filter.all",
  today: "sidebar.project.filter.period.today",
  week: "sidebar.project.filter.period.week",
  month: "sidebar.project.filter.period.month",
};

const SCOPE_LABEL: Record<ScopeLens, string> = {
  recent: "sidebar.project.filter.scope.recent",
  all: "sidebar.project.filter.scope.all",
};

/**
 * A category row: what it is on the left, what it is set to on the right, and
 * the values behind the arrow.
 *
 * The value is on the row because a reader who opens this menu wants to know
 * what is set without opening anything — the row is the answer, the submenu is
 * how the answer is changed.
 */
function LensRow(props: {
  label: string;
  value: string;
  current: string;
  options: Option[];
  onSelect: (id: string) => void;
}) {
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger class="gap-2">
        <span class="flex-1 truncate">{props.label}</span>
        <span class="truncate text-2xs text-muted-foreground">{props.value}</span>
        <Icon name="chevron-right" class="size-3 shrink-0 text-faint-foreground" />
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent class="w-[172px]">
        <For each={props.options}>
          {(option) => (
            <DropdownMenuItem
              // The menu stays open: a reader who came to set the time is
              // often setting the status too, and reopening the menu for each
              // one turns two settings into four clicks.
              closeOnSelect={false}
              onSelect={() => props.onSelect(option.id)}
            >
              <span class="flex-1 truncate">{option.label}</span>
              <Show when={option.id === props.current}>
                <Icon name="check" class="size-3.5 text-foreground" />
              </Show>
            </DropdownMenuItem>
          )}
        </For>
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}

/**
 * The lens on the project section, and the button that says it is on.
 *
 * The button sits on the "项目" line, beside the one that opens a directory,
 * and it opens to the right rather than down: a lens that covers the list it
 * narrows is a lens the reader cannot watch working.
 *
 * The menu is a set of categories rather than a set of checkboxes — the same
 * shape a mixer has. Each row names one axis the list can be cut along and
 * says what it is set to; the values live one step deeper, so a reader who
 * only wants to see that the time is set to "today" reads it off the row
 * without hunting for it.
 */
export function ProjectLensMenu(props: { list: SessionListCtl; ws: WorkspaceCtl }) {
  const lens = () => props.list.lens();
  const [draftQuery, setDraftQuery] = createSignal(lens().query);
  let queryTimer: ReturnType<typeof setTimeout> | undefined;
  createEffect(() => {
    const external = lens().query;
    if (external !== draftQuery() && !queryTimer) setDraftQuery(external);
  });
  onCleanup(() => clearTimeout(queryTimer));
  const onQueryInput = (value: string) => {
    setDraftQuery(value);
    clearTimeout(queryTimer);
    queryTimer = setTimeout(() => {
      queryTimer = undefined;
      props.list.setQuery(value);
    }, 150);
  };

  const groupOptions = (): Option[] => [
    { id: "project", label: t("sidebar.project.filter.byProject") },
    { id: "day", label: t("sidebar.project.filter.byDay") },
  ];

  const typeOptions = (): Option[] => [
    { id: "", label: t("sidebar.project.filter.all") },
    ...props.list.types().map((backend) => ({ id: backend, label: backendLabel(backend) })),
  ];

  const statusOptions = (): Option[] => [
    { id: "all", label: t("sidebar.project.filter.all") },
    { id: "busy", label: t("sidebar.project.filter.status.busy") },
    { id: "waiting", label: t("sidebar.project.filter.status.waiting") },
    { id: "idle", label: t("sidebar.project.filter.status.idle") },
  ];

  const periodOptions = (): Option[] => [
    { id: "all", label: t("sidebar.project.filter.all") },
    { id: "today", label: t("sidebar.project.filter.period.today") },
    { id: "week", label: t("sidebar.project.filter.period.week") },
    { id: "month", label: t("sidebar.project.filter.period.month") },
  ];

  const scopeOptions = (): Option[] => [
    { id: "recent", label: t("sidebar.project.filter.scope.recent") },
    { id: "all", label: t("sidebar.project.filter.scope.all") },
  ];

  const emptyOptions = (): Option[] => [
    { id: "show", label: t("sidebar.project.filter.show") },
    { id: "hide", label: t("sidebar.project.filter.hide") },
  ];

  const on = () => props.list.lensActive();

  return (
    <DropdownMenu placement="right-start" gutter={8}>
      <Tip label={on() ? t("sidebar.project.filter.on") : t("sidebar.project.filter")}>
        <DropdownMenuTrigger
          variant="icon"
          size="icon-2xs"
          class={cn(
            "text-faint-foreground hover:bg-accent",
            // A search, a status, a period or a backend takes sessions off
            // the list, and the button has to keep saying so after the menu
            // closes. Hiding empty projects and the way the list is grouped
            // are how the reader keeps the sidebar; they stay written on
            // their own rows and do not light this chip.
            on() && "w-auto grid-flow-col gap-0.5 bg-primary/15 px-1 text-primary hover:bg-primary/20 hover:text-primary",
          )}
          aria-label={t("sidebar.project.filter")}
          aria-pressed={on()}
        >
          <Show when={on()}>
            <span class="min-w-2 text-center text-2xs font-medium tabular-nums leading-none">
              {props.list.lensCount()}
            </span>
          </Show>
          <Icon name="sliders" class="size-3.5" />
        </DropdownMenuTrigger>
      </Tip>
      <DropdownMenuContent class="w-[228px]">
        <form
          class="px-2 py-1.5"
          onSubmit={(e) => e.preventDefault()}
          onPointerDown={(e) => e.stopPropagation()}
        >
          <TextField>
            <TextFieldInput
              size="xs"
              type="search"
              value={draftQuery()}
              onInput={(e) => onQueryInput(e.currentTarget.value)}
              class="bg-background"
              placeholder={t("sidebar.project.filter.placeholder")}
              aria-label={t("sidebar.project.filter.label")}
              onKeyDown={(e) => e.stopPropagation()}
            />
          </TextField>
        </form>
        <DropdownMenuSeparator />
        <LensRow
          label={t("sidebar.project.filter.groupBy")}
          value={
            lens().groupBy === "day"
              ? t("sidebar.project.filter.byDay")
              : t("sidebar.project.filter.byProject")
          }
          current={lens().groupBy}
          options={groupOptions()}
          onSelect={(id) => props.list.setGroupBy(id as GroupBy)}
        />
        <LensRow
          label={t("sidebar.project.filter.type")}
          value={lens().type ? backendLabel(lens().type) : t("sidebar.project.filter.all")}
          current={lens().type}
          options={typeOptions()}
          onSelect={(id) => props.list.setType(id)}
        />
        <LensRow
          label={t("sidebar.project.filter.status")}
          value={t(STATUS_LABEL[lens().status] as Parameters<typeof t>[0])}
          current={lens().status}
          options={statusOptions()}
          onSelect={(id) => props.list.setStatus(id as StatusLens)}
        />
        <LensRow
          label={t("sidebar.project.filter.period")}
          value={t(PERIOD_LABEL[lens().period] as Parameters<typeof t>[0])}
          current={lens().period}
          options={periodOptions()}
          onSelect={(id) => props.list.setPeriod(id as PeriodLens)}
        />
        <LensRow
          label={t("sidebar.project.filter.scope")}
          value={t(SCOPE_LABEL[lens().scope] as Parameters<typeof t>[0])}
          current={lens().scope}
          options={scopeOptions()}
          onSelect={(id) => props.list.setScope(id as ScopeLens)}
        />
        <LensRow
          label={t("sidebar.project.filter.emptyProjects")}
          value={lens().hideEmpty ? t("sidebar.project.filter.hide") : t("sidebar.project.filter.show")}
          current={lens().hideEmpty ? "hide" : "show"}
          options={emptyOptions()}
          onSelect={(id) => props.list.setHideEmpty(id === "hide")}
        />
        <Show when={props.ws.hiddenDirs().size > 0}>
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>
              <span class="flex-1 truncate">{t("sidebar.project.hidden")}</span>
              <span class="text-2xs tabular-nums text-muted-foreground">{props.ws.hiddenDirs().size}</span>
              <Icon name="chevron-right" class="size-3 text-faint-foreground" />
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent class="max-h-[60vh] w-72 max-w-[85vw] overflow-y-auto">
              <For each={[...props.ws.hiddenDirs()]}>
                {(dir) => (
                  <DropdownMenuItem title={dir} onSelect={() => props.ws.setProjectHidden(dir, false)}>
                    <span class="min-w-0 flex-1">
                      <span class="block truncate">{projectName(dir)}</span>
                      <span dir="rtl" class="block truncate text-left text-2xs text-muted-foreground">
                        <bdi dir="ltr">{dir}</bdi>
                      </span>
                    </span>
                    <span class="shrink-0 text-xs text-muted-foreground">{t("sidebar.project.restore")}</span>
                  </DropdownMenuItem>
                )}
              </For>
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        </Show>
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={() => props.list.clearLens()}>
          {t("sidebar.project.filter.reset")}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
