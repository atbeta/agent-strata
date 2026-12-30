import { createEffect, createMemo, createSignal, For, Match, Show, Switch } from "solid-js";
import {
  actionable,
  actionableIndexAt,
  buildPanelHits,
  displaySnippetParts,
  type PanelHit,
} from "./command-panel-hits";
import { commandGroup, commandList, formatChord } from "./commands";
import { realWorkspace, type GlobalSearchHit, type GlobalSearchKind, type GlobalSearchResponse, type GlobalSearchSession } from "./api";
import { Icon } from "./icons";
import { shortStamp, t, tn } from "./i18n";
import { RowButton } from "@/components/ui/row-button";
import { CommandDialog } from "@/components/ui/command-dialog";
import { TextFieldInput } from "@/components/ui/text-field";
import { Button } from "@/components/ui/button";
import { SearchWorkspacePicker } from "./search-workspace-picker";
import { projectName } from "./fleet";
import { displayTitle } from "./session-title";
import { cn } from "@/lib/utils";
import {
  clearSearchHistory,
  readSearchHistory,
  rememberSearch,
  type SearchHistoryEntry,
} from "./search-history";

const GROUP_LABEL: Record<string, () => string> = {
  app: () => t("palette.group.app"),
  session: () => t("palette.group.session"),
  pane: () => t("palette.group.pane"),
  sessions: () => t("palette.group.sessions"),
  recent: () => t("search.history.recent"),
  command: () => t("palette.group.command"),
};

const SEARCH_KINDS: { id: GlobalSearchKind; label: () => string }[] = [
  { id: "all", label: () => t("search.filter.all") },
  { id: "title", label: () => t("search.filter.title") },
  { id: "message", label: () => t("search.filter.message") },
  { id: "tool", label: () => t("search.filter.tool") },
];

function CommandRow(props: { row: Extract<PanelHit, { kind: "command" }> }) {
  return (
    <>
      <Icon name={props.row.cmd.icon ?? "spark"} class="size-3.5 shrink-0 text-muted-foreground" />
      <span class="min-w-0 flex-1 truncate">{props.row.cmd.title()}</span>
      <Show when={props.row.cmd.chord}>
        {(chord) => (
          <kbd class="shrink-0 rounded-sm border border-border bg-background/40 px-1.5 font-sans text-2xs leading-[18px] text-muted-foreground">
            {formatChord(chord())}
          </kbd>
        )}
      </Show>
    </>
  );
}

function HistoryRow(props: { entry: SearchHistoryEntry }) {
  const scope = () => props.entry.workspace
    ? projectName(props.entry.workspace)
    : SEARCH_KINDS.find((kind) => kind.id === props.entry.kind)?.label() ?? "";
  return (
    <>
      <Icon name="clock" class="size-3.5 shrink-0 text-muted-foreground" />
      <span class="min-w-0 flex-1 truncate">{props.entry.query}</span>
      <span class="max-w-[40%] shrink-0 truncate text-2xs text-muted-foreground" title={props.entry.workspace || scope()}>
        {scope()}{props.entry.archived ? ` · ${t("search.archived")}` : ""}
      </span>
    </>
  );
}

function SearchResultCard(props: {
  result: GlobalSearchSession;
  selected: boolean;
  expanded: boolean;
  onSelect: () => void;
  onOpenSession: () => void;
  onOpenHit: (hit: GlobalSearchHit) => void;
  onToggle: () => void;
}) {
  const result = () => props.result;
  const workspace = () => realWorkspace(result().summary.workspace);
  const shown = () => props.expanded ? result().hits : result().hits.slice(0, 2);
  const remaining = () => Math.max(0, result().hits.length - 2);
  return (
    <article
      data-at={props.selected ? "true" : "false"}
      class={cn(
        "mb-1 rounded-lg border px-3 py-2 transition-colors last:mb-0",
        props.selected ? "border-border/50 bg-accent/35" : "border-transparent hover:bg-secondary/30",
      )}
      onMouseMove={props.onSelect}
    >
      <div class="flex items-center gap-2">
        <Icon name="message" class="size-3.5 shrink-0 text-muted-foreground" />
        <Button
          type="button"
          variant="quiet"
          size="xs"
          class="h-auto min-w-0 flex-1 justify-start px-0 py-0 text-xs font-medium hover:text-primary"
          onClick={props.onOpenSession}
        >
          <span class="min-w-0 truncate">{displayTitle(result().summary.title) ?? t("common.untitled")}</span>
        </Button>
        <span class="shrink-0 rounded-md bg-secondary/60 px-1.5 py-0.5 text-2xs leading-4 text-muted-foreground tabular-nums">
          {tn("search.matches", result().match_count)}
        </span>
      </div>
      <div class="mt-0.5 flex items-center gap-1.5 pl-6 text-2xs text-muted-foreground/80">
        <Show when={workspace()}>
          {(path) => <span class="max-w-48 truncate font-mono" title={path()} translate="no">{projectName(path())}</span>}
        </Show>
        <Show when={workspace() && result().summary.last_ts}><span>·</span></Show>
        <Show when={result().summary.last_ts}>
          {(ts) => <span class="shrink-0" title={ts()}>{shortStamp(ts())}</span>}
        </Show>
        <Show when={result().archived}><span>· {t("search.archived")}</span></Show>
      </div>
      <Show when={shown().length}>
        <div class="mt-1 space-y-0 pl-6">
          <For each={shown()}>
            {(hit) => (
              <Button
                type="button"
                variant="quiet"
                size="xs"
                class="block h-auto w-full justify-start whitespace-normal rounded-md px-1.5 py-1 text-left text-xs font-normal leading-5 text-foreground/75 hover:bg-background/45 hover:text-foreground"
                onClick={() => props.onOpenHit(hit)}
              >
                <span class="line-clamp-2 [overflow-wrap:anywhere]">
                  <For each={displaySnippetParts(hit.snippet)}>
                    {(part) => part.match
                      ? <mark class="rounded-sm bg-primary/10 px-0.5 font-medium text-foreground">{part.text}</mark>
                      : part.text}
                  </For>
                </span>
              </Button>
            )}
          </For>
        </div>
      </Show>
      <Show when={result().hits.length > 2 || result().hits_truncated}>
        <div class="pl-6">
          <Show when={result().hits.length > 2}>
            <Button type="button" variant="quiet" size="xs" class="mt-0 h-auto px-1.5 py-0.5 text-2xs font-normal" onClick={props.onToggle}>
              <Icon name="chevron-right" class={cn("size-3", props.expanded && "rotate-90")} />
              {props.expanded ? t("search.showFewer") : tn("search.moreMatches", remaining())}
            </Button>
          </Show>
          <Show when={props.expanded && result().hits_truncated}>
            <p class="px-1.5 pb-1 text-2xs text-muted-foreground">
              {t("search.truncated", { n: result().hits.length })}
            </p>
          </Show>
        </div>
      </Show>
    </article>
  );
}

export function CommandPalette(props: {
  open: boolean;
  onClose: () => void;
  query: string;
  onQuery: (query: string) => void;
  kind: GlobalSearchKind;
  onKind: (kind: GlobalSearchKind) => void;
  workspace: string;
  workspaces: readonly string[];
  currentWorkspace?: string;
  onWorkspace: (workspace: string) => void;
  archived: boolean;
  onArchived: (archived: boolean) => void;
  results?: GlobalSearchResponse;
  searching?: boolean;
  loadingMore?: boolean;
  searchWaiting?: boolean;
  searchFailed: boolean;
  onRetrySearch: () => void;
  onLoadMore: () => void;
  onOpenSession: (id: string) => void;
  onOpenHit?: (sessionId: string, query: string, hit: GlobalSearchHit) => void;
}) {
  const [at, setAt] = createSignal(0);
  const [expanded, setExpanded] = createSignal<Set<string>>(new Set());
  const [recent, setRecent] = createSignal<SearchHistoryEntry[]>(readSearchHistory());
  let input: HTMLInputElement | undefined;
  let list: HTMLDivElement | undefined;
  let savedScroll = 0;

  const resetView = () => {
    setAt(0);
    setExpanded(new Set<string>());
    savedScroll = 0;
    if (list) list.scrollTop = 0;
  };

  const query = () => props.query;
  const showFilters = () =>
    query().trim().length > 0 || props.kind !== "all" || props.workspace !== "" || props.archived;
  const searching = () => (props.searching && !props.loadingMore) || props.searchWaiting;
  const searchFailed = () => props.searchFailed && !searching();
  const hits = createMemo(() =>
    buildPanelHits({
      query: query(),
      commands: !query().trim() || (props.kind === "all" && !props.workspace && !props.archived) ? commandList() : [],
      results: searching() ? undefined : props.results?.sessions,
      history: recent(),
      more: !searching() && !searchFailed() && props.results?.more,
      label: (g) => GROUP_LABEL[g]?.() ?? g,
      commandGroupLabel: (id) => commandGroupLabel(id),
    }),
  );

  const remember = () => {
    const q = query().trim();
    if (!q) return;
    setRecent(rememberSearch({
      query: q,
      kind: props.kind,
      workspace: props.workspace,
      archived: props.archived,
    }));
  };
  const openSession = (id: string) => {
    remember();
    props.onClose();
    props.onOpenSession(id);
  };
  const openHit = (id: string, hit: GlobalSearchHit) => {
    const q = query();
    remember();
    props.onClose();
    props.onOpenHit?.(id, q, hit);
  };
  const choose = (row: PanelHit | undefined) => {
    if (!row || row.kind === "heading") return;
    if (row.kind === "command") {
      props.onClose();
      row.cmd.run();
    } else if (row.kind === "history") {
      props.onQuery(row.entry.query);
      props.onKind(row.entry.kind);
      props.onWorkspace(row.entry.workspace);
      props.onArchived(row.entry.archived);
      resetView();
    } else if (row.kind === "result") {
      const firstHit = !row.result.title_match ? row.result.hits[0] : undefined;
      if (firstHit && props.onOpenHit) openHit(row.result.summary.session_id, firstHit);
      else openSession(row.result.summary.session_id);
    } else props.onLoadMore();
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.isComposing) return;
    const all = actionable(hits());
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setAt((i) => (all.length === 0 ? 0 : (i + 1) % all.length));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setAt((i) => (all.length === 0 ? 0 : (i - 1 + all.length) % all.length));
    } else if (e.key === "Enter") {
      e.preventDefault();
      choose(all[at()]);
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      props.onClose();
    }
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    queueMicrotask(() => list?.querySelector(`[data-at="true"]`)?.scrollIntoView({ block: "nearest" }));
  };

  createEffect(() => {
    if (!props.open) return;
    queueMicrotask(() => {
      input?.focus();
      requestAnimationFrame(() => {
        if (list) list.scrollTop = savedScroll;
      });
    });
  });

  return (
    <CommandDialog open={props.open} label={t("palette.title")} onClose={props.onClose} class="w-[46rem]">
      <div class="flex items-center gap-2 border-b border-border px-3.5">
        <Icon name="search" class="size-4 shrink-0 text-muted-foreground" />
        <TextFieldInput
          ref={input}
          bare
          type="search"
          class="h-11 px-3"
          placeholder={t("palette.placeholder")}
          aria-label={t("palette.title")}
          value={query()}
          onInput={(e) => {
            props.onQuery(e.currentTarget.value);
            resetView();
          }}
          onKeyDown={onKeyDown}
        />
        <SearchWorkspacePicker
          value={props.workspace}
          workspaces={props.workspaces}
          currentWorkspace={props.currentWorkspace}
          onChange={(workspace) => {
            props.onWorkspace(workspace);
            resetView();
          }}
        />
        <Button type="button" variant="quiet" size="xs" class="h-5 shrink-0 border border-border px-1.5"
          aria-label={t("action.dismiss")} onClick={props.onClose}>
          Esc
        </Button>
      </div>
      <Show when={showFilters()}>
        <div class="flex items-center gap-1 border-b border-border/70 px-3.5 py-1.5">
          <div role="tablist" aria-label={t("palette.title")} class="flex min-w-0 items-center gap-0.5 rounded-lg bg-secondary/45 p-0.5">
            <For each={SEARCH_KINDS}>
              {(kind) => (
                <Button
                  type="button"
                  variant="quiet"
                  size="xs"
                  role="tab"
                  aria-selected={props.kind === kind.id}
                  class={cn(
                    "h-auto rounded-md px-2.5 py-1",
                    props.kind === kind.id
                      ? "bg-background text-foreground shadow-xs"
                      : "text-muted-foreground hover:bg-background/45 hover:text-foreground",
                  )}
                  onClick={() => {
                    props.onKind(kind.id);
                    resetView();
                  }}
                >
                  {kind.label()}
                </Button>
              )}
            </For>
          </div>
          <Button
            type="button"
            variant="quiet"
            size="xs"
            role="checkbox"
            aria-checked={props.archived}
            class="ml-auto h-auto shrink-0 gap-1.5 px-1 py-1 text-2xs font-normal"
            onClick={() => {
              props.onArchived(!props.archived);
              resetView();
            }}
          >
            <span class={cn(
              "flex size-3.5 items-center justify-center rounded-xs border",
              props.archived ? "border-primary bg-primary text-primary-foreground" : "border-input",
            )}>
              <Show when={props.archived}><Icon name="check" class="size-3" /></Show>
            </span>
            {t("search.includeArchived")}
          </Button>
        </div>
      </Show>
      <div
        ref={list}
        data-search-results
        class="max-h-[min(30rem,60vh)] min-h-24 overflow-y-auto overscroll-contain p-1.5"
        onScroll={(event) => { savedScroll = event.currentTarget.scrollTop; }}
      >
        <Show
          when={hits().length > 0}
          fallback={
            <div role="status" class="flex flex-col items-center gap-2 px-2 py-8 text-center text-sm text-muted-foreground">
              <p>
                {searchFailed()
                  ? t("search.failed")
                  : searching()
                    ? t("search.searching")
                    : props.results?.partial
                      ? t("search.partial")
                      : props.results?.syncing
                        ? t("search.syncing")
                        : t("palette.empty")}
              </p>
              <Show when={searchFailed()}>
                <Button type="button" variant="outline" size="sm" onClick={props.onRetrySearch}>
                  {t("search.retry")}
                </Button>
              </Show>
            </div>
          }
        >
          <Show when={searching() || searchFailed() || props.results?.partial || props.results?.syncing}>
            <div role="status" class="flex min-h-7 items-center gap-2 border-b border-border/60 px-2 py-0.5 text-2xs text-muted-foreground">
              <span class="flex-1">
                {searchFailed()
                  ? t("search.failed")
                  : searching()
                    ? t("search.searching")
                    : props.results?.partial
                      ? t("search.partial")
                      : t("search.syncing")}
              </span>
              <Show when={searchFailed()}>
                <Button type="button" variant="quiet" size="xs" onClick={props.onRetrySearch}>
                  {t("search.retry")}
                </Button>
              </Show>
            </div>
          </Show>
          <For each={hits()}>
            {(row, i) => (
              <Switch>
                <Match when={row.kind === "heading" && row}>
                  {(h) => (
                    <div class={cn("flex items-center px-2 pb-1 text-2xs font-medium text-muted-foreground", i() === 0 ? "pt-1.5" : "pt-3")}>
                      <span class="min-w-0 flex-1 truncate">{h().label}</span>
                      <Show when={h().key === "recent"}>
                        <Button
                          type="button"
                          variant="quiet"
                          size="xs"
                          class="h-auto px-1 py-0 text-2xs font-normal"
                          onClick={() => {
                            clearSearchHistory();
                            setRecent([]);
                          }}
                        >
                          {t("search.history.clear")}
                        </Button>
                      </Show>
                    </div>
                  )}
                </Match>
                <Match when={row.kind === "history" && row}>
                  {(r) => (
                    <RowButton
                      active={actionableIndexAt(hits(), i()) === at()}
                      class={actionableIndexAt(hits(), i()) === at() ? "bg-accent text-foreground" : "text-foreground/90"}
                      onMouseEnter={() => setAt(actionableIndexAt(hits(), i()))}
                      onClick={() => choose(r())}
                    >
                      <HistoryRow entry={r().entry} />
                    </RowButton>
                  )}
                </Match>
                <Match when={row.kind === "command" && row}>
                  {(r) => (
                    <RowButton
                      active={actionableIndexAt(hits(), i()) === at()}
                      class={actionableIndexAt(hits(), i()) === at() ? "bg-accent text-foreground" : "text-foreground/90"}
                      onMouseEnter={() => setAt(actionableIndexAt(hits(), i()))}
                      onClick={() => choose(r())}
                    >
                      <CommandRow row={r()} />
                    </RowButton>
                  )}
                </Match>
                <Match when={row.kind === "result" && row}>
                  {(r) => (
                    <SearchResultCard
                      result={r().result}
                      selected={actionableIndexAt(hits(), i()) === at()}
                      expanded={expanded().has(r().result.summary.session_id)}
                      onSelect={() => setAt(actionableIndexAt(hits(), i()))}
                      onOpenSession={() => openSession(r().result.summary.session_id)}
                      onOpenHit={(hit) => openHit(r().result.summary.session_id, hit)}
                      onToggle={() => {
                        const id = r().result.summary.session_id;
                        setExpanded((current) => {
                          const next = new Set(current);
                          if (next.has(id)) next.delete(id);
                          else next.add(id);
                          return next;
                        });
                      }}
                    />
                  )}
                </Match>
                <Match when={row.kind === "more"}>
                  <RowButton
                    active={actionableIndexAt(hits(), i()) === at()}
                    class="justify-center text-muted-foreground"
                    onMouseEnter={() => setAt(actionableIndexAt(hits(), i()))}
                    disabled={props.loadingMore}
                    onClick={props.onLoadMore}
                  >
                    {props.loadingMore ? t("search.searching") : t("search.loadMore")}
                  </RowButton>
                </Match>
              </Switch>
            )}
          </For>
        </Show>
      </div>
      <Show when={hits().length}>
        <div class="flex items-center justify-end gap-4 border-t border-border px-3.5 py-2 text-2xs text-muted-foreground">
          <span class="inline-flex items-center gap-1.5">
            <span class="inline-flex items-center gap-0.5">
              <kbd class="inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-sm border border-border bg-background/40 px-1 font-sans text-2xs leading-none text-foreground/80">
                ↑
              </kbd>
              <kbd class="inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-sm border border-border bg-background/40 px-1 font-sans text-2xs leading-none text-foreground/80">
                ↓
              </kbd>
            </span>
            {t("palette.navigate")}
          </span>
          <span class="inline-flex items-center gap-1.5">
            <kbd class="inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-sm border border-border bg-background/40 px-1 font-sans text-2xs leading-none text-foreground/80">
              ↵
            </kbd>
            {t("palette.choose")}
          </span>
        </div>
      </Show>
    </CommandDialog>
  );
}

function commandGroupLabel(id: string): string {
  return (commandGroup({ id, title: () => "", run: () => {} }) as string | undefined) ?? "command";
}
