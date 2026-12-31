import { createEffect, createSignal, lazy, on, Show, Suspense } from "solid-js";
import { AppMainContent } from "./app-main-content";
import { TopLeftControls, WindowCaptionBar } from "./chrome";
import { Button } from "./components/ui/button";
import { ConfirmDialog } from "./components/ui/confirm-dialog";
import { exportDiagnosticBundle, readDiagnosticsSummary, restoreBackup } from "./diagnostics-api";
import { Guarded } from "./error-boundary";
import { flushPendingErrors } from "./error-log";
import { explain } from "./errors";
import { t } from "./i18n";
import { Icon } from "./icons";
import { ImageViewerHost } from "./image-viewer";
import { CommandPalette } from "./palette";
import { clearPaneSessions } from "./pane-tree";
import { PluginBackground } from "./plugin-background";
import { confirmQuit } from "./quit-confirm";
import { settled } from "./resource";
import { parseHash, sameRoute, type Route } from "./routes";
import { clearSearchTarget, requestSearchTarget, searchTarget } from "./search-target";
import { watchLocalService } from "./service-watch";
import { updatePaneWorkspace } from "./session-chrome";
import { canCollapseSidebar, inDesktopShell, usesCustomCaption } from "./shell";
import { SessionActionAlert, Sidebar } from "./sidebar";
import { readSidebarOpen, writeSidebarOpen } from "./sidebar-visibility";
import { StartupGate } from "./startup-gate";
import { SessionSwitcher } from "./switcher";
import { registerAppCommands } from "./use-app-commands";
import { useAppShortcuts } from "./use-app-shortcuts";
import { useAppStream } from "./use-app-stream";
import { useConnections } from "./use-connections";
import { useGlobalSearch } from "./use-global-search";
import { useSchedules } from "./use-schedules";
import { useSessionLifecycle } from "./use-session-lifecycle";
import { useSessionList } from "./use-session-list";
import { useStartup } from "./use-startup";
import { useSessionSwitcher } from "./use-switcher";
import { useWorkspace } from "./use-workspace";

const DevErrorBadge = import.meta.env.DEV ? lazy(() => import("./dev-error-badge")) : () => null;

export function App() {
  const [route, setRoute] = createSignal<Route>(parseHash(), { equals: sameRoute });
  const leaveToOverview = () => {
    location.hash = "/";
    setRoute(parseHash());
  };
  const [clock, setClock] = createSignal(Date.now());
  const [customBackground, setCustomBackground] = createSignal(false);
  const [settingsFrom, setSettingsFrom] = createSignal<Route | undefined>();

  createEffect(
    on(route, (next, prev) => {
      if (next.name !== "session" || next.id !== searchTarget()?.sessionId) clearSearchTarget();
      if (next.name === "settings" && prev?.name !== "settings") setSettingsFrom(prev);
      else if (next.name !== "settings") setSettingsFrom(undefined);
    }),
  );

  const activeId = () => {
    const r = route();
    return r.name === "session" ? r.id : undefined;
  };

  const ws = useWorkspace();
  const list = useSessionList({
    extraDirs: () => ws.projectDirs(),
    freshDirs: ws.freshDirs,
    projectPins: ws.projectPins,
    hiddenDirs: ws.hiddenDirs,
    dirSessions: () => ws.dirSessions(),
    dirLastTs: () => ws.dirLastTs(),
    dormantDirs: () => ws.dormantDirs(),
    keepDir: () => ws.lastDir() ?? undefined,
    isWorktree: (dir) => ws.worktreeOf(dir) !== undefined,
    clock,
    activeId,
    leave: leaveToOverview,
  });

  const [usageKey, setUsageKey] = createSignal(1);
  let wsStale = false;
  watchLocalService();
  const conns = useConnections({
    currentDir: () => ws.lastDir() ?? undefined,
    onChanged: () => list.refetch(),
    onSyncOver: () => {
      setUsageKey((n) => n + 1);
      if (wsStale) {
        wsStale = false;
        void ws.refetchWs();
      }
    },
  });
  const boot = useStartup({ conns, list, ws });
  const schedules = useSchedules(() => boot.ready(), () => route().name === "automations", clock);

  const [focusDir, setFocusDir] = createSignal<string | undefined>(undefined);
  const [focusSession, setFocusSession] = createSignal<string | undefined>(undefined);
  createEffect(
    on(route, (next) => {
      const pending = focusSession();
      if (pending && (next.name !== "session" || next.id !== pending)) {
        setFocusSession(undefined);
      }
    }),
  );

  const [sidebarOpen, setSidebarOpen] = createSignal(canCollapseSidebar() ? readSidebarOpen() : true);
  const [sidebarEntering, setSidebarEntering] = createSignal(false);
  const toggleSidebar = () => {
    const next = !sidebarOpen();
    writeSidebarOpen(next);
    setSidebarEntering(next);
    setSidebarOpen(next);
  };

  const focusProject = (dir: string) => {
    ws.setProjectHidden(dir, false);
    if (list.lens().groupBy !== "project") list.setGroupBy("project");
    setSidebarOpen(true);
    setFocusDir(dir);
  };

  const {
    paletteOpen,
    setPaletteOpen,
    openPalette,
    query,
    setQuery,
    searchKind,
    setSearchKind,
    searchWorkspace,
    searchArchived,
    setSearchArchived,
    remoteQuery,
    searchWaiting,
    results,
    refetchSearch,
    searchDirectory,
    searchProject,
    chooseSearchWorkspace,
    loadMore,
  } = useGlobalSearch({
    activeId,
    library: () => list.library(),
    sessionWorkspace: list.sessionWorkspace,
  });

  const [compareWith, setCompareWith] = createSignal<string | undefined>();
  createEffect(on(route, () => setCompareWith(undefined)));

  const lifecycle = useSessionLifecycle({
    route,
    activeId,
    ready: () => boot.ready(),
    list,
    ws,
    conns,
    compareWith,
    setCompareWith,
    setFocusSession,
  });

  let chordHeld = false;
  const switcher = useSessionSwitcher({
    sessions: () => list.sessions(),
    activeId,
    exists: (id) => list.library().some((s) => s.summary.session_id === id),
    chordHeld: () => chordHeld,
  });

  const [quitAsked, setQuitAsked] = createSignal(false);
  const [dbCorrupt, setDbCorrupt] = createSignal(false);
  const [schemaNewer, setSchemaNewer] = createSignal(false);
  const [latestBackup, setLatestBackup] = createSignal<string | undefined>();
  const [corruptRestoreOpen, setCorruptRestoreOpen] = createSignal(false);
  const [corruptRestoring, setCorruptRestoring] = createSignal(false);
  const [corruptRestoreErr, setCorruptRestoreErr] = createSignal("");

  const checkDbHealth = async () => {
    try {
      const summary = await readDiagnosticsSummary();
      setDbCorrupt(summary.db_corrupt);
      setSchemaNewer(summary.schema?.newerThanSupported === true);
      setLatestBackup(summary.backups[0]?.name);
    } catch {
      // ignore if service is restarting
    }
  };

  createEffect(() => {
    if (!boot.ready()) return;
    void flushPendingErrors();
    void checkDbHealth();
  });

  useAppStream({
    ready: () => boot.ready(),
    conns,
    list,
    ws,
    setUsageKey,
    markWsStale: () => {
      wsStale = true;
    },
    consumeWsStale: () => {
      const stale = wsStale;
      wsStale = false;
      return stale;
    },
    onSessionDeleted: (sessionId) => {
      lifecycle.fresh.unmark(sessionId);
      updatePaneWorkspace((w) => clearPaneSessions(w, new Set([sessionId])));
      if (compareWith() === sessionId) setCompareWith(undefined);
      const r = route();
      if (
        (r.name === "session" && r.id === sessionId) ||
        (r.name === "compare" && (r.a === sessionId || r.b === sessionId))
      ) {
        leaveToOverview();
      }
    },
    onDbCorrupt: () => {
      setDbCorrupt(true);
      void checkDbHealth();
    },
  });

  useAppShortcuts({
    ready: () => boot.ready(),
    paletteOpen,
    setPaletteOpen,
    setRoute,
    setClock,
    setQuitAsked,
    ws,
    switcher,
    setChordHeld: (held) => {
      chordHeld = held;
    },
  });

  registerAppCommands({
    setPaletteOpen,
    requestNewSession: lifecycle.requestNewSession,
    toggleSidebar,
    openFleet: lifecycle.openFleet,
    sessionCount: () => list.sessions().length,
    moveSession: (delta) => switcher.moveSession(delta),
  });

  return (
    <div
      class="relative isolate h-full min-h-0 bg-background"
      data-custom-background={customBackground() ? "true" : undefined}
    >
      <PluginBackground onActive={setCustomBackground} />
      <div class="relative z-10 flex h-full min-h-0 flex-col">
        <WindowCaptionBar
          sidebarOpen={sidebarOpen()}
          onToggleSidebar={toggleSidebar}
          onOpenPalette={openPalette}
        />
        <Show
          when={boot.ready()}
          fallback={
            <Show when={boot.visible()} fallback={<div class="min-h-0 flex-1 bg-background" />}>
              <StartupGate
                stage={boot.stage()}
                retrying={boot.retrying()}
                serviceFault={boot.serviceFault}
                attempts={conns.attempts()}
                slow={boot.slow()}
                canEnter={boot.canEnter()}
                onEnter={boot.enter}
                onRetry={boot.retry}
                onSettings={() => {
                  boot.enter();
                  location.hash = "/settings/backends";
                }}
                onLogin={() => {
                  boot.enter();
                  location.hash = "/settings/backends";
                }}
              />
            </Show>
          }
        >
          <>
            <Show when={dbCorrupt()}>
              <div
                role="alert"
                class="flex shrink-0 items-center justify-between gap-3 border-b border-destructive/30 bg-destructive/10 px-4 py-2 text-xs text-destructive"
              >
                <span class="flex min-w-0 items-center gap-2">
                  <Icon name="alert" class="size-3.5 shrink-0" />
                  <span class="truncate">{t("diagnostics.corrupt.banner")}</span>
                </span>
                <Show
                  when={inDesktopShell() && latestBackup()}
                  fallback={
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      class="shrink-0 border-destructive/40 text-destructive hover:bg-destructive/10"
                      onClick={() => void exportDiagnosticBundle().catch(() => {})}
                    >
                      {t("diagnostics.corrupt.export")}
                    </Button>
                  }
                >
                  <Button
                    type="button"
                    size="xs"
                    variant="destructive"
                    class="shrink-0"
                    onClick={() => setCorruptRestoreOpen(true)}
                  >
                    {t("diagnostics.corrupt.restore")}
                  </Button>
                </Show>
              </div>
            </Show>
            <Show when={schemaNewer()}>
              <div
                role="status"
                class="flex shrink-0 items-center gap-2 border-b border-border bg-muted px-4 py-2 text-xs text-foreground"
              >
                <Icon name="alert" class="size-3.5 shrink-0" />
                <span>{t("diagnostics.schemaNewer.banner")}</span>
              </div>
            </Show>
            <div class="flex min-h-0 flex-1">
              <Show when={sidebarOpen()} fallback={<SessionActionAlert list={list} floating />}>
                <Guarded scope="sidebar">
                  <Sidebar
                    list={list}
                    ws={ws}
                    conns={conns}
                    sidebarOpen={sidebarOpen()}
                    onToggleSidebar={toggleSidebar}
                    onOpenPalette={openPalette}
                    onSearchProject={searchProject}
                    fleetActive={route().name === "fleet"}
                    automationActive={route().name === "automations"}
                    automationAttention={schedules.attention().length}
                    onOpenAutomations={() => (location.hash = "/automations")}
                    compareWith={compareWith()}
                    onCompare={setCompareWith}
                    onCloseCompare={() => setCompareWith(undefined)}
                    onPickCompare={lifecycle.openUsageCompare}
                    activeId={activeId}
                    clock={clock}
                    onOpenSession={lifecycle.openSession}
                    onNewSession={lifecycle.requestNewSession}
                    worktreeJob={lifecycle.worktreeJob}
                    onOpenFleet={lifecycle.openFleet}
                    focusDir={focusDir}
                    clearFocusDir={() => setFocusDir(undefined)}
                    focusSession={focusSession}
                    clearFocusSession={() => setFocusSession(undefined)}
                    entering={sidebarEntering()}
                  />
                </Guarded>
              </Show>
              <Show when={!sidebarOpen() && !usesCustomCaption()}>
                <div class="flex w-10 shrink-0 flex-col items-center gap-1 border-r border-border bg-sidebar pt-2">
                  <TopLeftControls
                    class="flex-col"
                    sidebarOpen={sidebarOpen()}
                    onToggleSidebar={toggleSidebar}
                    onOpenPalette={openPalette}
                  />
                </div>
              </Show>
              <AppMainContent
                route={route}
                settingsFrom={settingsFrom}
                conns={conns}
                list={list}
                ws={ws}
                schedules={schedules}
                clock={clock}
                usageKey={usageKey}
                onOpenSession={lifecycle.openSession}
                onOpenAutomation={lifecycle.openAutomation}
                onOpenProject={focusProject}
                onNewSession={lifecycle.requestNewSession}
              />
            </div>
            <CommandPalette
              open={paletteOpen()}
              query={query()}
              onQuery={setQuery}
              kind={searchKind()}
              onKind={setSearchKind}
              workspace={searchWorkspace()}
              workspaces={ws.projectDirs()}
              currentWorkspace={searchDirectory()}
              onWorkspace={chooseSearchWorkspace}
              archived={searchArchived()}
              onArchived={setSearchArchived}
              results={settled(results)}
              searching={results.loading}
              loadingMore={results.loading && Boolean(remoteQuery()?.offset)}
              searchWaiting={searchWaiting()}
              searchFailed={results.error !== undefined}
              onRetrySearch={refetchSearch}
              onLoadMore={loadMore}
              onOpenSession={(id) => {
                location.hash = `/session/${encodeURIComponent(id)}`;
              }}
              onOpenHit={(id, text, hit) => {
                requestSearchTarget(id, text.trim(), hit);
                location.hash = `/session/${encodeURIComponent(id)}`;
              }}
              onClose={() => {
                setPaletteOpen(false);
              }}
            />
            <SessionSwitcher
              open={switcher.switchOpen()}
              rows={switcher.switchIds().map((id) => ({
                id,
                title: switcher.switchSource().find((row) => row.id === id)?.title ?? t("common.untitled"),
              }))}
              at={switcher.switchAt()}
              currentId={activeId()}
              onChoose={switcher.chooseSwitch}
              onCancel={() => switcher.setSwitchOpen(false)}
            />
            <ImageViewerHost />
            <ConfirmDialog
              open={corruptRestoreOpen()}
              title={t("settings.data.restoreTitle")}
              description={t("settings.data.restoreBody")}
              confirmLabel={t("settings.data.restoreConfirm")}
              cancelLabel={t("confirm.cancel")}
              pending={corruptRestoring()}
              confirmDisabled={!latestBackup()}
              onConfirm={() => {
                const name = latestBackup();
                if (!name) return;
                setCorruptRestoring(true);
                setCorruptRestoreErr("");
                void restoreBackup(name)
                  .then(() => {
                    setCorruptRestoreOpen(false);
                    location.reload();
                  })
                  .catch((e) => {
                    setCorruptRestoring(false);
                    setCorruptRestoreErr(explain(e, "error.maintenance"));
                  });
              }}
              onCancel={() => {
                setCorruptRestoreErr("");
                setCorruptRestoreOpen(false);
              }}
            >
              <Show when={corruptRestoreErr()}>
                <p role="alert" class="mt-2 text-xs text-destructive">
                  {corruptRestoreErr()}
                </p>
              </Show>
            </ConfirmDialog>
            <Show when={import.meta.env.DEV}>
              <Suspense>
                <DevErrorBadge />
              </Suspense>
            </Show>
          </>
        </Show>
        <ConfirmDialog
          open={quitAsked()}
          title={t("quit.confirm.title")}
          description={t("quit.confirm.body")}
          confirmLabel={t("quit.confirm.confirm")}
          cancelLabel={t("confirm.cancel")}
          onConfirm={() => {
            setQuitAsked(false);
            void confirmQuit();
          }}
          onCancel={() => setQuitAsked(false)}
        />
      </div>
    </div>
  );
}
