import { explain } from "./errors";
import { createEffect, createMemo, createResource, createSignal, ErrorBoundary, For, on, onCleanup, Show } from "solid-js";
import {
  readVcsDiff,
  realWorkspace,
  type SessionView,
  type VcsInfo,
} from "./api";
import { BackgroundPanel } from "./background-panel";
import { PluginPanel, isPluginPanelTab, panelForTab, pluginPanelTabs } from "./plugin-panel";
import { pluginsLoaded, pluginsReadFailed } from "./plugin-registry";
import type { DevProcesses } from "./dev-processes";
import { t } from "./i18n";
import { FileBrowser } from "./files";
import { ReviewPane } from "./review";
import { settled } from "./resource";
import { clampRailWidth, railWidthLimit, readRailWidth, writeRailWidth, RAIL_DEFAULT, RAIL_MIN } from "./rail-width";
import { inDesktopShell } from "./shell";
import type { SidePanelTab } from "./right-pane";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { EmptyState } from "@/components/ui/empty-state";
import { Icon, type Name } from "./icons";
import { MiniTabs, type MiniTab } from "@/components/ui/mini-tabs";
import { partitionRailTabs, type RailTabItem } from "./rail-tabs";
import { ChangeScopeMenu, type ChangeScope } from "./diff";
import { SessionChangesPanel } from "./session-changes-panel";
import { Tip } from "./tip";

/** Slack for a font that measures wider than `estimateRailTabWidth` assumes. */
const TAB_SAFETY_PX = 8;
/** The live dot needs about 18px (6px dot + its gaps) where the estimate gives 14. */
const TAB_RUNNING_SHORTFALL_PX = 4;

export function SessionRail(props: {
  sessionId: () => string;
  /** the settled view; the rail only renders once the transcript exists */
  view: () => SessionView;
  opencode: () => boolean;
  /** whether the reader asked for the rail */
  open: () => boolean;
  tab: () => SidePanelTab;
  onSelectTab: (tab: SidePanelTab) => void;
  onClose: () => void;
  /** scroll the transcript to a turn index, -1 leaves it alone */
  onJumpToTurn: (turnIndex: number) => void;
  /** drop a review comment into the composer draft */
  onCite: (note: string) => void;
  /** a transcript path the reader clicked — focus it in the files tab */
  pathFocus?: () => { path: string; n: number } | undefined;
  /** the session's background commands, shared with the composer's pill */
  dev: DevProcesses;
  /** live repo state, read once by the parent for its branch chip */
  vcs: () => VcsInfo | undefined;
}) {
  const [openFile, setOpenFile] = createSignal<string | null>(null);
  const [pickedSource, setPickedSource] = createSignal<ChangeScope | null>(null);
  const defaultBranch = () => props.vcs()?.default_branch ?? undefined;
  const hasGit = () => Boolean(props.opencode() && props.vcs()?.branch);
  /**
   * Default to live working-tree git diff whenever the session sits in a git
   * repo, falling back to session tool-edit records outside git or on non-OpenCode
   * backends. An explicit pick from the scope menu sticks until changed.
   */
  const effectiveSource = (): ChangeScope => {
    if (!props.opencode()) return "session";
    const picked = pickedSource();
    if (picked === "branch" && !defaultBranch()) return "git";
    if (picked !== null) return picked;
    return hasGit() ? "git" : "session";
  };
  const [reviewLayout, setReviewLayout] = createSignal<"unified" | "split">("unified");
  const [diffWrap, setDiffWrap] = createSignal(false);
  const toggleLayout = () => setReviewLayout((v) => (v === "split" ? "unified" : "split"));
  const toggleWrap = () => setDiffWrap((v) => !v);
  const [localPathFocus, setLocalPathFocus] = createSignal<{ path: string; n: number }>();
  const effectivePathFocus = () => {
    const ext = props.pathFocus?.();
    const loc = localPathFocus();
    if (!ext) return loc;
    if (!loc) return ext;
    return loc.n >= ext.n ? loc : ext;
  };
  const openInFiles = (path: string) => {
    setLocalPathFocus({ path, n: Date.now() });
    props.onSelectTab("files");
  };
  const renderScopeMenu = () =>
    props.opencode() ? (
      <ChangeScopeMenu
        value={effectiveSource()}
        defaultBranch={defaultBranch()}
        onChange={setPickedSource}
      />
    ) : undefined;

  /**
   * The rail's width belongs to the reader, not to the panel.
   *
   * Only the reader moves it — the drag edge below, or the arrow keys. The
   * available column clamps the visible width without replacing the saved one.
   */
  let observer: ResizeObserver | undefined;
  let container: HTMLElement | undefined;
  let railEl: HTMLElement | undefined;
  const [availableWidth, setAvailableWidth] = createSignal(window.innerWidth);
  const [preferredWidth, setPreferredWidth] = createSignal(readRailWidth(window.innerWidth));
  const railWidth = createMemo(() => clampRailWidth(preferredWidth(), availableWidth()));
  const measure = () => setAvailableWidth(container?.clientWidth || window.innerWidth);
  const bindRail = (el: HTMLElement) => {
    railEl = el;
    queueMicrotask(() => {
      if (railEl !== el) return;
      container = el.parentElement ?? undefined;
      if (!container) return;
      measure();
      observer?.disconnect();
      observer = new ResizeObserver(measure);
      observer.observe(container);
    });
  };
  window.addEventListener("resize", measure);
  onCleanup(() => {
    observer?.disconnect();
    window.removeEventListener("resize", measure);
  });
  const resizeRail = (px: number, remember: boolean) => {
    setPreferredWidth(px);
    if (remember) writeRailWidth(railWidth());
  };
  const startRailDrag = (e: PointerEvent & { currentTarget: HTMLDivElement }) => {
    e.preventDefault();
    const handle = e.currentTarget;
    const from = e.clientX;
    const was = railWidth();
    handle.setPointerCapture(e.pointerId);
    const move = (ev: PointerEvent) => resizeRail(was + (from - ev.clientX), false);
    const done = () => {
      handle.removeEventListener("pointermove", move);
      handle.removeEventListener("pointerup", done);
      handle.removeEventListener("pointercancel", done);
      writeRailWidth(railWidth());
    };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", done);
    handle.addEventListener("pointercancel", done);
  };

  /** Only repo sources need a backend read; session changes live in the view. */
  const reviewKey = () => {
    // The rail mounts as soon as the session shows, open or not, and the whole
    // working-tree diff is a read the reader never asked for while the panel is
    // closed. `false` keeps the resource idle; opening the panel is what starts it.
    if (!props.open()) return false as const;
    const source = effectiveSource();
    if (!props.opencode() || source === "session") return false as const;
    return { id: props.sessionId(), source };
  };
  const [reviewDiff, { refetch: refetchReview }] = createResource(reviewKey, (key) => readVcsDiff(key.id, key.source));

  const effectiveTab = (): SidePanelTab => {
    if (!props.opencode()) return "changes";
    const chosen = props.tab();
    if (
      chosen.startsWith("plugin:") &&
      !isPluginPanelTab(chosen) &&
      (pluginsLoaded() || pluginsReadFailed())
    ) {
      return "changes";
    }
    return chosen;
  };

  const changeCount = () =>
    !props.opencode() || effectiveSource() === "session"
      ? props.view().files_changed.length
      : (settled(reviewDiff) ?? []).filter((file) => file.file).length;
  const files = () => props.view().files_changed;
  const emptyNote = () =>
    effectiveSource() === "branch"
      ? t("review.empty.branch", { branch: defaultBranch() ?? "HEAD" })
      : t("review.empty.git");

  const allTabs = createMemo<RailTabItem[]>(() => [
    { id: "changes", label: t("panel.changes"), icon: "branch", group: "builtin", count: changeCount() },
    { id: "files", label: t("panel.files"), icon: "files", group: "builtin" },
    { id: "background", label: t("panel.background"), icon: "activity", group: "builtin", running: props.dev.count() },
    ...pluginPanelTabs().map((tab) => ({
      id: tab.id,
      label: tab.label,
      icon: (tab.panel.icon ?? "plug") as Name,
      group: "plugin" as const,
    })),
  ]);
  /**
   * The width estimate is a guess, so the bar partitions against a slightly
   * narrower rail: a running tab's dot needs about 18px where the formula
   * allows 14, and a font that runs wider than the estimate would otherwise
   * clip the last tab's count with no margin left to absorb it.
   */
  const tabBudget = createMemo(
    () => railWidth() - TAB_SAFETY_PX - TAB_RUNNING_SHORTFALL_PX * allTabs().filter((item) => (item.running ?? 0) > 0).length,
  );
  const partitioned = createMemo(() => partitionRailTabs(allTabs(), effectiveTab(), tabBudget()));
  const visibleOptions = createMemo<MiniTab[]>(() =>
    partitioned().visible.map((item) => ({
      id: item.id,
      label: item.label,
      icon: item.icon,
      count: item.running ?? item.count,
      live: (item.running ?? 0) > 0,
      // A tab the bar had to clip is still readable on hover.
      title: item.label,
    })),
  );
  const overflowBuiltin = createMemo(() => partitioned().overflow.filter((item) => item.group === "builtin"));
  const overflowPlugins = createMemo(() => partitioned().overflow.filter((item) => item.group === "plugin"));
  const overflowHasRunning = () => partitioned().overflow.some((item) => (item.running ?? 0) > 0);
  const currentTitle = () => allTabs().find((item) => item.id === effectiveTab())?.label ?? t("panel.changes");
  const selectPanel = (id: string) => {
    props.onSelectTab(id);
  };
  createEffect(on(props.sessionId, () => {
    setOpenFile(null);
  }));

  // The exit animation needs the aside to outlive the close: `present` holds
  // the mount for the fade while the chrome state already answers as closed.
  const [present, setPresent] = createSignal(props.open());
  const [leaving, setLeaving] = createSignal(false);
  let exitTimer: ReturnType<typeof setTimeout> | undefined;
  createEffect(() => {
    if (props.open()) {
      if (exitTimer !== undefined) clearTimeout(exitTimer);
      exitTimer = undefined;
      setLeaving(false);
      setPresent(true);
    } else if (present()) {
      if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
        setPresent(false);
        return;
      }
      setLeaving(true);
      exitTimer = setTimeout(() => {
        exitTimer = undefined;
        setPresent(false);
        setLeaving(false);
      }, 130);
    }
  });
  onCleanup(() => {
    if (exitTimer !== undefined) clearTimeout(exitTimer);
  });

  const renderOverflowItem = (item: RailTabItem) => (
    <DropdownMenuItem onSelect={() => selectPanel(item.id)}>
      <Icon name={item.icon} class="size-3.5 shrink-0 text-muted-foreground" />
      <span class="min-w-0 flex-1 truncate">{item.label}</span>
      <Show when={(item.running ?? 0) > 0}>
        <span class="flex shrink-0 items-center gap-1 text-2xs text-muted-foreground tabular-nums">
          <span class="size-1.5 rounded-full bg-status-active" aria-hidden="true" />
          {item.running}
        </span>
      </Show>
      <Show when={(item.count ?? 0) > 0 && !(item.running ?? 0)}>
        <span class="shrink-0 text-2xs text-muted-foreground tabular-nums">{item.count}</span>
      </Show>
      <Show when={effectiveTab() === item.id}>
        <Icon name="check" class="size-3.5 shrink-0" />
      </Show>
    </DropdownMenuItem>
  );

  return (
    <Show when={present()}>
      <aside
        ref={bindRail}
        class={`relative flex shrink-0 flex-col border-l border-border bg-background ${leaving() ? "rail-out" : "rail-in"}`}
        style={{ width: `${railWidth()}px` }}
      >
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label={t("rail.resize")}
          aria-valuemin={RAIL_MIN}
          aria-valuemax={railWidthLimit(availableWidth())}
          aria-valuenow={railWidth()}
          tabindex={0}
          class="absolute inset-y-0 -left-1 z-10 w-2 cursor-col-resize outline-none focus-visible:bg-ring/40"
          onPointerDown={startRailDrag}
          onDblClick={() => resizeRail(RAIL_DEFAULT, true)}
          onKeyDown={(e) => {
            const step = e.shiftKey ? 48 : 16;
            if (e.key === "ArrowLeft") resizeRail(railWidth() + step, true);
            else if (e.key === "ArrowRight") resizeRail(railWidth() - step, true);
            else return;
            e.preventDefault();
          }}
        />
        <div
          class="flex h-9 shrink-0 items-center gap-0.5 border-b border-border/50 pl-1 pr-1.5 select-none"
          data-tauri-drag-region={inDesktopShell() ? "" : undefined}
        >
          <Show
            when={props.opencode()}
            fallback={
              <div class="flex min-w-0 flex-1 items-center gap-1.5 px-2">
                <Icon name="branch" class="size-3.5 shrink-0 text-muted-foreground" />
                <span class="min-w-0 truncate text-xs font-medium">{t("panel.changes")}</span>
                <Show when={changeCount() > 0}>
                  <span class="shrink-0 text-2xs font-normal text-muted-foreground tabular-nums">{changeCount()}</span>
                </Show>
              </div>
            }
          >
            <MiniTabs
              kind="tabs"
              variant="bar"
              label={t("panel.switch")}
              panelId="session-rail-panel"
              value={effectiveTab()}
              onChange={selectPanel}
              options={visibleOptions()}
              class="min-w-0 flex-1 overflow-hidden"
            />
            <Show when={partitioned().overflow.length > 0}>
              <DropdownMenu placement="bottom-end">
                <DropdownMenuTrigger
                  variant="icon"
                  size="icon-sm"
                  class="relative shrink-0"
                  aria-label={t("panel.more")}
                >
                  <Icon name="more" class="size-4" />
                  <Show when={overflowHasRunning()}>
                    <span
                      class="pointer-events-none absolute right-1 top-1 size-1.5 rounded-full bg-status-active"
                      aria-hidden="true"
                    />
                  </Show>
                </DropdownMenuTrigger>
                <DropdownMenuContent class="min-w-44">
                  <For each={overflowBuiltin()}>{renderOverflowItem}</For>
                  <Show when={overflowBuiltin().length > 0 && overflowPlugins().length > 0}>
                    <DropdownMenuSeparator />
                  </Show>
                  <For each={overflowPlugins()}>{renderOverflowItem}</For>
                </DropdownMenuContent>
              </DropdownMenu>
            </Show>
          </Show>
          <Tip label={t("panel.hide")}>
            <Button
              type="button"
              size="icon-sm"
              variant="icon"
              class="shrink-0"
              aria-label={t("panel.hide")}
              onClick={props.onClose}
            >
              <Icon name="x" />
            </Button>
          </Tip>
        </div>
        <div
          id="session-rail-panel"
          role={props.opencode() ? "tabpanel" : "region"}
          aria-label={currentTitle()}
          class="flex min-h-0 flex-1 flex-col"
        >
          <Show when={props.sessionId()} keyed>
            <Show when={effectiveTab() === "files"}>
              <FileBrowser
                sessionId={props.sessionId()}
                workspace={() => realWorkspace(props.view().workspace)}
                focus={effectivePathFocus}
              />
            </Show>
            <Show when={effectiveTab().startsWith("plugin:") && !pluginsLoaded() && !pluginsReadFailed()}>
              <EmptyState icon="plug" class="flex-1" title={t("panel.plugin.waiting")} />
            </Show>
            <ErrorBoundary
              fallback={(err, reset) => (
                <EmptyState
                  icon="alert"
                  tone="danger"
                  class="flex-1"
                  title={t("panel.plugin.crashed")}
                  description={explain(err, "error.plugin")}
                  action={<Button variant="outline" size="sm" onClick={reset}>{t("panel.plugin.retry")}</Button>}
                />
              )}
            >
              <Show when={panelForTab(effectiveTab())}>
                {(panel) => (
                  <PluginPanel panel={panel()} sessionId={props.sessionId} />
                )}
              </Show>
            </ErrorBoundary>
            <Show when={effectiveTab() === "background"}>
              <BackgroundPanel
                processes={props.dev.processes}
                onStop={props.dev.stop}
                onRestart={props.dev.restart}
                onDelete={props.dev.forget}
                onRetry={() => void props.dev.refetch()}
              />
            </Show>
            <Show when={effectiveTab() === "changes"}>
              <div class="flex min-h-0 flex-1 flex-col">
                <Show when={props.opencode() && effectiveSource() !== "session"}>
                  <div class="flex min-h-0 min-w-0 flex-1 flex-col">
                    <Show
                      when={!reviewDiff.loading && !reviewDiff.error && (settled(reviewDiff) ?? []).some((file) => file.file)}
                      fallback={
                        <>
                          <div class="flex shrink-0 items-center gap-1.5 border-b border-border/50 bg-muted/15 px-2 py-1">
                            <div class="min-w-0 flex-1">{renderScopeMenu()}</div>
                            <Tip label={t("review.refresh")}>
                              <Button
                                type="button"
                                variant="icon"
                                size="icon-2xs"
                                class="shrink-0"
                                aria-label={t("review.refresh")}
                                disabled={reviewDiff.loading}
                                onClick={() => void refetchReview()}
                              >
                                <Icon
                                  name="refresh"
                                  class={`size-3 ${reviewDiff.loading ? "animate-spin" : ""}`}
                                />
                              </Button>
                            </Tip>
                          </div>
                          <Show
                            when={reviewDiff.error}
                            fallback={
                              <EmptyState
                                icon="branch"
                                class="flex-1"
                                title={reviewDiff.loading ? t("review.loading") : emptyNote()}
                              />
                            }
                          >
                            <EmptyState
                              icon="alert"
                              tone="danger"
                              class="flex-1"
                              title={explain(reviewDiff.error, "review.failed")}
                              action={<Button variant="outline" size="sm" onClick={() => void refetchReview()}>{t("panel.plugin.retry")}</Button>}
                            />
                          </Show>
                        </>
                      }
                    >
                      <ReviewPane
                        files={settled(reviewDiff) ?? []}
                        layout={reviewLayout()}
                        onToggleLayout={toggleLayout}
                        wrap={diffWrap()}
                        onToggleWrap={toggleWrap}
                        workspace={realWorkspace(props.view().workspace)}
                        scope={renderScopeMenu()}
                        onRefresh={() => void refetchReview()}
                        refreshing={reviewDiff.loading}
                        onOpenInFiles={openInFiles}
                        onComment={props.onCite}
                      />
                    </Show>
                  </div>
                </Show>
                <Show when={!props.opencode() || effectiveSource() === "session"}>
                  <SessionChangesPanel
                    files={files}
                    openFile={openFile}
                    onOpenFile={setOpenFile}
                    onJumpToTurn={props.onJumpToTurn}
                    onCite={props.onCite}
                    onOpenInFiles={props.opencode() ? openInFiles : undefined}
                    scope={renderScopeMenu()}
                    workspace={realWorkspace(props.view().workspace)}
                    wrap={diffWrap()}
                    onToggleWrap={toggleWrap}
                  />
                </Show>
              </div>
            </Show>
          </Show>
        </div>
      </aside>
    </Show>
  );
}
