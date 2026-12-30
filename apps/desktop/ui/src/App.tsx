import { createEffect, createResource, createSignal, lazy, on, onCleanup, onMount, Show, Suspense, untrack } from "solid-js";
import {
  apiFetch,
  createWorktree,
  removeWorktree,
  realWorkspace,
  searchGlobal,
  streamUrl,
  syncBackend,
  type GlobalSearchKind,
  type GlobalSearchResponse,
} from "./api";
import { settled } from "./resource";
import { peekView } from "./view-cache";
import { FleetView } from "./fleet-view";
import { AutomationsView } from "./automations-view";
import { useSchedules } from "./use-schedules";
import { SessionDetail } from "./session-detail";
import { CompareView } from "./compare";
import { SettingsPage } from "./settings";
import { applyAppearance, readAppearance, readScheme } from "./theme";
import { applyFonts, readFonts } from "./font";
import { commandForChord, registerCommand } from "./commands";
import { CommandPalette } from "./palette";
import { SessionSwitcher } from "./switcher";
import { PageShell, TopLeftControls, WindowCaptionBar } from "./chrome";
import { applyPlatform, canCollapseSidebar, inDesktopShell, usesCustomCaption } from "./shell";
import { readSidebarOpen, writeSidebarOpen } from "./sidebar-visibility";
import { t } from "./i18n";
import { isServiceHeartbeat, isStreamingSnapshot, withEventHeartbeatUrl } from "./live";
import { noteFrame, setStreamAlive } from "./activity-clock";
import { parseHash, sameRoute, sessionBackHref, type Route } from "./routes";
import { explain } from "./errors";
import { createFreshSessions } from "./fresh-session";
import { clearPaneSessions, listLeaves, setPaneSession } from "./pane-tree";
import { paneWorkspace, updatePaneWorkspace } from "./session-chrome";
import { useSessionList } from "./use-session-list";
import { refreshPlugins } from "./plugin-registry";
import { PluginBackground } from "./plugin-background";
import { installProgressListener } from "./plugin-progress";
import { ConnectionEmpty, ConnectionNotice, useConnections } from "./use-connections";
import { watchLocalService } from "./service-watch";
import { useWorkspace } from "./use-workspace";
import { useSessionSwitcher } from "./use-switcher";
import { SessionActionAlert, Sidebar } from "./sidebar";
import { Guarded } from "./error-boundary";
import { installExternalLinkHandler } from "./external-open";
import { clearSearchTarget, requestSearchTarget, searchTarget } from "./search-target";
import { installNotifyActions } from "./notify";
import { playSound, soundForEvent } from "./sound";
import { StartupGate } from "./startup-gate";
import { useStartup } from "./use-startup";
import { ImageViewerHost } from "./image-viewer";
import { ConfirmDialog } from "./components/ui/confirm-dialog";
import { Button } from "./components/ui/button";
import { Icon } from "./icons";
import {
  exportDiagnosticBundle,
  postDiagnosticErrors,
  readDiagnosticsSummary,
  restoreBackup,
} from "./diagnostics-api";
import { flushPendingErrors, probeLocalStorage, setErrorReporter } from "./error-log";
import { confirmQuit, installQuitListener } from "./quit-confirm";
import {
  changesSessionList,
  isDevEvent,
  PULL_TICK_MS,
  pullAllowed,
  pullDue,
  type PullReason,
} from "./sync-events";
import { createDebouncer } from "./debounce";
import { folderConnection } from "./folder-connection";

const DevErrorBadge = import.meta.env.DEV ? lazy(() => import("./dev-error-badge")) : () => null;

export function App() {
  const [route, setRoute] = createSignal<Route>(parseHash(), { equals: sameRoute });
  /**
   * Off a session that is going away, in this frame. The address alone moves
   * the screen only on the next `hashchange`, and a frame painted in between
   * shows the session with its confirm dialog already gone — a flash of the
   * thing just deleted before the overview replaces it.
   */
  const leaveToOverview = () => {
    location.hash = "/";
    setRoute(parseHash());
  };
  const [clock, setClock] = createSignal(Date.now());
  const [customBackground, setCustomBackground] = createSignal(false);
  /**
   * The route settings was entered from. Settings has no session of its own,
   * so a way back has to name one — and it is the route the reader actually
   * left, not the last session they ever looked at. Entering settings from the
   * fleet page therefore offers no session link: there is no session they were
   * just reading to return to.
   */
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
  /** A finished sync is the one moment the overview's usage buckets move. */
  const [usageKey, setUsageKey] = createSignal(1);
  /**
   * Set while a sync runs, so the workspace list is taken once when it ends.
   * It lives here rather than in the mount below because the wrap-up that
   * consumes it can happen without an event: a tick the stream lost is
   * cleared by asking the service, and that path ends the sync too.
   */
  let wsStale = false;
  /** A click on the footer's dot that launch or a running sync is holding. */
  const [manualHeld, setManualHeld] = createSignal(false);
  // The local service can stop answering while the window is open — it was
  // killed, it crashed, or it was stuck behind the store's write lock. The
  // watch is what notices and puts it back.
  watchLocalService();
  const conns = useConnections({
    currentDir: () => ws.lastDir() ?? undefined,
    onChanged: () => list.refetch(),
    onSyncOver: () => {
      setUsageKey((n) => n + 1);
      // Metadata events seen during the sync were deliberately not reread;
      // take the workspace list once the sync is over.
      if (wsStale) {
        wsStale = false;
        void ws.refetchWs();
      }
    },
  });
  const boot = useStartup({ conns, list, ws });
  const schedules = useSchedules(() => boot.ready(), () => route().name === "automations", clock);

  /**
   * Where an undirected "+" lands: the session being read first — the eye is
   * already on that project — then the last place a session was made, then
   * whatever the list's most recent row belongs to.
   */
  const defaultDir = () => {
    const id = activeId();
    const row = id ? list.library().find((s) => s.summary.session_id === id) : undefined;
    if (row) {
      const dir = list.sessionWorkspace(row);
      if (dir) return dir;
    }
    const last = ws.lastDir();
    if (last && !ws.hiddenDirs().has(last)) return last;
    for (const s of list.library()) {
      const dir = list.sessionWorkspace(s);
      if (dir && !ws.hiddenDirs().has(dir)) return dir;
    }
    return undefined;
  };

  /**
   * The overview's project rows aim the sidebar at a group rather than
   * navigate: there is no per-project page, and folding is the only focus the
   * list has. Cleared by the sidebar once consumed so the same project can be
   * pointed at twice.
   */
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
  const focusProject = (dir: string) => {
    ws.setProjectHidden(dir, false);
    if (list.lens().groupBy !== "project") list.setGroupBy("project");
    setSidebarOpen(true);
    setFocusDir(dir);
  };

  const [paletteOpen, setPaletteOpen] = createSignal(false);
  // A historical hit can be open without being on the sidebar's page.
  // Never label the most recently used directory as the current project.
  const searchDirectory = () => {
    const id = activeId();
    if (!paletteOpen() || !id) return undefined;
    const row = list.library().find((s) => s.summary.session_id === id);
    return realWorkspace(peekView(id)?.view.workspace) ?? (row && list.sessionWorkspace(row));
  };
  const [query, setQuery] = createSignal("");
  const [searchKind, setSearchKind] = createSignal<GlobalSearchKind>("all");
  const [searchWorkspace, setSearchWorkspace] = createSignal("");
  const [searchArchived, setSearchArchived] = createSignal(false);
  const [remoteQuery, setRemoteQuery] = createSignal<{
    q: string;
    kind: GlobalSearchKind;
    workspace?: string;
    archived: boolean;
    limit: number;
    offset: number;
  }>();
  const [searchWaiting, setSearchWaiting] = createSignal(false);
  const searchDebounce = createDebouncer(180);
  let searchAbort: AbortController | undefined;
  onCleanup(() => searchAbort?.abort());
  const sameSearch = (
    current: { q: string; kind: GlobalSearchKind; workspace?: string; archived: boolean } | undefined,
    q: string,
    kind: GlobalSearchKind,
    workspace: string,
    archived: boolean,
  ) =>
    current !== undefined &&
    current.q === q &&
    current.kind === kind &&
    (current.workspace ?? "") === workspace &&
    current.archived === archived;
  createEffect(() => {
    const open = paletteOpen();
    const q = query().trim();
    const kind = searchKind();
    const workspace = searchWorkspace();
    const archived = searchArchived();
    searchDebounce.cancel();
    if (!q) {
      searchAbort?.abort();
      searchAbort = undefined;
      setSearchWaiting(false);
      setRemoteQuery(undefined);
      return;
    }
    // Keep previously fetched results intact while closed, without scheduling
    // new requests (e.g. when a project shortcut restores the prior scope on close).
    if (!open) {
      setSearchWaiting(false);
      return;
    }
    if (sameSearch(untrack(remoteQuery), q, kind, workspace, archived)) {
      setSearchWaiting(false);
      return;
    }
    setSearchWaiting(true);
    searchDebounce.schedule(() => {
      setRemoteQuery({ q, kind, workspace: workspace || undefined, archived, limit: 20, offset: 0 });
      setSearchWaiting(false);
    });
  });
  const [results, { refetch: refetchSearch }] = createResource<GlobalSearchResponse, {
    q: string;
    kind: GlobalSearchKind;
    workspace?: string;
    archived: boolean;
    limit: number;
    offset: number;
  }>(remoteQuery, async (request, info) => {
    searchAbort?.abort();
    const controller = new AbortController();
    searchAbort = controller;
    const page = await searchGlobal(request.q, request, controller.signal);
    if (request.offset > 0 && info.value) {
      // Active sessions can move across an offset boundary between page reads.
      const sessions = new Map(info.value.sessions.map((row) => [row.summary.session_id, row]));
      for (const row of page.sessions) sessions.set(row.summary.session_id, row);
      return { ...page, sessions: [...sessions.values()] };
    }
    return page;
  });
  /**
   * The session a usage comparison starts from. Choosing the other one opens
   * the compare page directly. There is no list mode: that one took over every
   * row click, sent the reader home, and hid the way out in the connection strip.
   */
  const [compareWith, setCompareWith] = createSignal<string | undefined>();
  // Choosing is a moment, not a mode that follows the reader into the next page.
  createEffect(on(route, () => setCompareWith(undefined)));

  /**
   * Whether the left column is on screen.
   *
   * The switch that folds it away sits in the window's top-left corner and
   * not in the column: a button that folds the sidebar cannot live inside
   * the thing it folds. macOS keeps its traffic lights over that corner, so
   * there the column stays and only the palette moves up.
   */
  const [sidebarOpen, setSidebarOpen] = createSignal(
    canCollapseSidebar() ? readSidebarOpen() : true,
  );
  const [sidebarEntering, setSidebarEntering] = createSignal(false);
  const toggleSidebar = () => {
    const next = !sidebarOpen();
    writeSidebarOpen(next);
    setSidebarEntering(next);
    setSidebarOpen(next);
  };
  const openPalette = () => setPaletteOpen(true);
  // A project shortcut borrows the palette for one visit. Preserve the scope
  // of the user's regular global searches, including on Escape and shortcuts.
  let previousScope: string | undefined;
  const searchProject = (dir: string) => {
    previousScope = searchWorkspace();
    setSearchWorkspace(dir);
    openPalette();
  };
  const chooseSearchWorkspace = (dir: string) => {
    // An explicit scope pick (picker or history entry) supersedes any temporary
    // project shortcut scope so closing the palette does not overwrite it.
    previousScope = undefined;
    setSearchWorkspace(dir);
  };
  createEffect(on(paletteOpen, (open) => {
    if (!open && previousScope !== undefined) {
      setSearchWorkspace(previousScope);
      previousScope = undefined;
    }
  }));

  /**
   * Sessions this window made and never heard a word from. One is reaped as
   * it is left — a route change away, or the pane holding it closing — and
   * any still standing are swept once the list is real at launch.
   */
  const fresh = createFreshSessions({
    rows: () => list.library(),
    onScreen: (id) => {
      const r = route();
      if (r.name === "session" && r.id === id) return true;
      if (r.name === "compare" && (r.a === id || r.b === id)) return true;
      if (compareWith() === id) return true;
      // The pane workspace only renders inside a session route; a leaf holding
      // the id anywhere else is memory, not something on screen.
      if (r.name !== "session") return false;
      return listLeaves(paneWorkspace().root).some((leaf) => leaf.sessionId === id);
    },
    archived: (id) => list.archived().some((r) => r.summary.session_id === id),
    removeWorktree: (dir) => removeWorktree(dir),
    lastDir: () => ws.lastDir(),
    rememberDir: (dir) => ws.rememberDir(dir),
  });

  /** Reap a watched session, then drop it from any pane leaf still holding it. */
  const pruneFresh = async (id: string) => {
    if ((await fresh.prune(id)) !== "deleted") return;
    for (const leaf of listLeaves(paneWorkspace().root)) {
      if (leaf.sessionId === id) {
        updatePaneWorkspace((w) => setPaneSession(w, leaf.id, null));
      }
    }
  };

  // Leaving a fresh session without a word is what the watch is for.
  createEffect(
    on(route, (_next, prev) => {
      if (prev?.name !== "session") return;
      const left = prev.id;
      queueMicrotask(() => void pruneFresh(left).catch(() => {}));
    }),
  );

  // A pane close or a re-picked leaf vacates a session with no route change.
  let paneLeafSessions = new Set<string>();
  createEffect(
    on(paneWorkspace, (workspace) => {
      const next = new Set(
        listLeaves(workspace.root).flatMap((leaf) => (leaf.sessionId ? [leaf.sessionId] : [])),
      );
      for (const id of paneLeafSessions) {
        if (!next.has(id)) void pruneFresh(id).catch(() => {});
      }
      paneLeafSessions = next;
    }),
  );

  // Sessions a closed window left behind: reap them once the list is real.
  let freshSwept = false;
  createEffect(() => {
    if (freshSwept || !boot.ready() || !settled(list.data)) return;
    freshSwept = true;
    for (const id of fresh.ids()) void pruneFresh(id).catch(() => {});
  });

  // Drop deleted tombstones out of saved pane leaves so a split never keeps
  // mounting a gone session or recycles it into a future preset layout.
  createEffect(() => {
    const rows = settled(list.data)?.sessions;
    if (!rows?.length) return;
    const gone = new Set<string>();
    for (const row of rows) {
      if (row.deleted) gone.add(row.summary.session_id);
    }
    if (gone.size > 0) updatePaneWorkspace((ws) => clearPaneSessions(ws, gone));
  });

  let chordHeld = false;
  const switcher = useSessionSwitcher({
    sessions: () => list.sessions(),
    activeId,
    exists: (id) => list.library().some((s) => s.summary.session_id === id),
    chordHeld: () => chordHeld,
  });

  /** Set when the shell has paused a quit for the reader to answer. The
   *  signal is the dedupe as well: a second Cmd+Q while the question is up
   *  sets the same true again, and nothing doubles. */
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

  onMount(() => {
    setErrorReporter(postDiagnosticErrors);
    onCleanup(() => setErrorReporter(undefined));
    probeLocalStorage();
    const onHash = () => setRoute(parseHash());
    window.addEventListener("hashchange", onHash);
    // The shell emits when a quit needs the reader's yes; outside the desktop
    // shell this installs nothing and the dialog never opens.
    let stopQuitListener: (() => void) | undefined;
    void installQuitListener(() => setQuitAsked(true)).then((stop) => {
      stopQuitListener = stop;
    });
    // Before anything else: a link clicked in the first frame must not be the
    // one that empties the window.
    const removeLinkHandler = installExternalLinkHandler();
    void installNotifyActions();
    applyPlatform();
    applyAppearance(readAppearance());
    applyFonts(readFonts());
    const scheme = window.matchMedia("(prefers-color-scheme: light)");
    const onScheme = () => {
      if (readScheme() !== "system") return;
      applyAppearance(readAppearance());
    };
    scheme.addEventListener("change", onScheme);
    const clockTimer = setInterval(() => setClock(Date.now()), 30_000);
    // The stream's address carries the token the service expects, and an
    // EventSource cannot carry a header — so the address is only known once
    // the shell has handed the token over.
    let es: EventSource | undefined;
    let esClosed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    /** Set when a turn ends; the overview's usage buckets are read again with the list. */
    let usageStale = false;
    let connectionsStale = false;
    /** The pull in flight. A second one would only queue another crawl behind it. */
    let pulling: Promise<{ imported: number }> | undefined;
    const pull = (reason: PullReason) => {
      const manual = reason === "manual";
      if (pulling) {
        // The reader asked while a quiet pull was already out: answer with that one.
        if (manual) {
          conns.startManualSync();
          void pulling.then(
            (r) => conns.settleManualSync({ phase: "done", imported: r.imported }),
            () => conns.settleManualSync({ phase: "failed" }),
          );
        }
        return;
      }
      // During launch the gate owns the wait and the service is already
      // connecting; a full project/session read would only add work to the
      // sync it is waiting for. A running sync rereads on its finish, so a
      // poll landing in the middle would only compete with it. A click is
      // held, not dropped: it spins now and runs once the way is clear.
      if (!pullAllowed({ ready: boot.ready(), syncing: conns.syncTicks().size > 0, hidden: document.hidden, manual })) {
        if (manual) {
          conns.startManualSync();
          setManualHeld(true);
        }
        return;
      }
      const last = conns.lastPullAt();
      const sinceLast = last === undefined ? undefined : Date.now() - last;
      if (!pullDue({ reason, connected: conns.connected(), sinceLast })) return;
      if (manual) conns.startManualSync();
      const job = syncBackend();
      pulling = job;
      void job
        .then(
          (r) => {
            // Any pull that landed restarts the pace, the reader's own
            // included: a click is not followed by a timer pull a moment
            // later. One that failed does not, so the next tick tries again
            // rather than five minutes on.
            conns.setLastPullAt(Date.now());
            if (manual) conns.settleManualSync({ phase: "done", imported: r.imported });
          },
          () => {
            if (manual) conns.settleManualSync({ phase: "failed" });
          },
        )
        .finally(() => {
          pulling = undefined;
          list.refetch();
          conns.refetchConns();
          void ws.refetchWs();
        });
    };
    conns.bindSyncNow(() => pull("manual"));
    createEffect(() => {
      if (!manualHeld() || !boot.ready() || conns.syncTicks().size > 0) return;
      setManualHeld(false);
      untrack(() => pull("manual"));
    });
    pull("timer");
    // The plugin registry is loaded once here and refreshed by the stream:
    // the transcript asks it which renderer a tool row gets, and the rail asks
    // it which panels to offer. A failed read is not fatal — both fall back.
    void refreshPlugins();
    const uninstallProgress = installProgressListener();
    const syncTimer = setInterval(() => pull("timer"), PULL_TICK_MS);
    const onFocus = () => pull("return");
    window.addEventListener("focus", onFocus);
    // A hidden window is not a window. `pull` asks every backend for its whole
    // project list and rereads all four resources, and none of it reaches an
    // eye until the window comes back — which is when it runs again anyway.
    const onVisibility = () => {
      if (document.visibilityState === "visible") pull("return");
    };
    document.addEventListener("visibilitychange", onVisibility);
    const errorSoundAt = new Map<string, number>();
    const announceSound = (evt: { type?: string; session_id?: string; data?: unknown }) => {
      // A sync replays history, and old errors should stay quiet. A waiting
      // permission is never replayed: it is only sent when an ask starts
      // blocking, so it still sounds in the middle of a sync.
      if (evt.type !== "permission.waiting" && conns.syncTicks().size > 0) return;
      const kind = soundForEvent(evt);
      if (!kind) return;
      if (kind === "error" && evt.session_id) {
        const now = Date.now();
        if (now - (errorSoundAt.get(evt.session_id) ?? 0) < 2_000) return;
        errorSoundAt.set(evt.session_id, now);
      }
      playSound(kind);
    };
    /** One frame of the stream, parsed once and shared by everything below. */
    type StreamFrame = {
      type?: string;
      session_id?: string;
      connection_id?: string;
      done?: number;
      total?: number;
      data?: unknown;
    };
    const onStreamMessage = (m: MessageEvent) => {
      // One parse per frame. The clock that names a silence has to see every
      // frame — including the partials this handler hands straight on below —
      // and so does the snapshot test and every branch under it. Parsing the
      // same string once for each of them is what put three extra parses on
      // the one path a streaming reply runs at frame rate.
      let evt: StreamFrame | undefined;
      try {
        evt = JSON.parse(m.data) as StreamFrame;
      } catch {
        // a heartbeat, or a frame split across chunks
      }
      noteFrame(evt);
      // JSON wire heartbeat: noteFrame already advanced the wire clock above;
      // it has no session_id so session clocks are untouched, and it never
      // triggers list refetches, sounds or sync bookkeeping.
      if (isServiceHeartbeat(evt?.type)) return;
      if (isStreamingSnapshot(evt)) return;
      const type = evt?.type;
      // The project list costs a round trip to every backend, and only a
      // session appearing, moving or going away can change it.
      try {
        if (evt) {
          // Sync ticks update the progress strip and nothing else; the session.*
          // events a sync produces already drive the refetch.
          if (evt.type?.startsWith("sync.")) {
            conns.onSyncEvent(evt);
            // A refetch already queued by the last event would land in the
            // middle of this sync; the finish does the reread instead. The
            // finish clears its own queued copy so the reread happens once.
            if (evt.type === "sync.started" || evt.type === "sync.finished") clearTimeout(timer);
            return;
          }
          announceSound(evt);
          if (
            evt.type === "session.started" ||
            evt.type === "session.updated" ||
            evt.type === "session.deleted" ||
            evt.type === "session.rebuilt"
          ) wsStale = true;
          // A finished turn is when the usage buckets move. They were read
          // again after every sync, and a sync is no longer every few seconds.
          if (
            evt.type === "session.ended" ||
            (evt.type === "session.status" && (evt.data as { state?: string } | undefined)?.state === "idle")
          ) {
            usageStale = true;
          }
          // A session that is gone cannot stay on screen: the transcript behind
          // it no longer exists, whether this window deleted it or another did.
          if (evt.type === "session.deleted" && evt.session_id) {
            fresh.unmark(evt.session_id);
            updatePaneWorkspace((ws) => clearPaneSessions(ws, new Set([evt.session_id!])));
            if (compareWith() === evt.session_id) setCompareWith(undefined);
            const r = route();
            if (
              (r.name === "session" && r.id === evt.session_id) ||
              (r.name === "compare" && (r.a === evt.session_id || r.b === evt.session_id))
            ) {
              leaveToOverview();
            }
          }
        }
      } catch {
        // a frame this handler could not act on is still a frame the clock saw
      }
      // A sync emits a transcript event per imported message. Re-projecting
      // the whole list for each one is what made the overview's token total
      // climb message by message and put "刚刚" on rows whose real time had
      // not been imported yet. Only a structural event gets through; the
      // finish does one full reread for everything else.
      // A dev server's output is not session activity. It carries a
      // `session_id` because that session owns the process, and it arrives on
      // the same stream, so keying on the id alone made every line of output
      // look like the session moved. Worse than a wasted fetch: this debounce is
      // reset by each event, and a server writing steadily keeps resetting it,
      // so the list never refreshes at all and every row sits at whatever state
      // it had when the server started.
      if (isDevEvent(type)) return;
      if (type === "permission.waiting") return;
      if (type === "tool.progress") {
        // Live-only: a tool row may want it, the session list never does. The
        // frame is already parsed, so the one consumer that wants it is handed
        // the object rather than a second parse of the same string.
        window.dispatchEvent(new CustomEvent("strata-stream-event", { detail: evt }));
        return;
      }
      if (type === "plugins.changed") {
        void refreshPlugins();
        return;
      }
      if (type === "housekeeping.corrupt") {
        setDbCorrupt(true);
        void checkDbHealth();
        return;
      }
      const behindSync = conns.syncTicks().size > 0;
      if (behindSync && !changesSessionList(type)) return;
      if (type !== "session.deleted") connectionsStale = true;
      clearTimeout(timer);
      timer = setTimeout(
        () => {
          // Only structural changes can alter archive membership or titles.
          list.refetch({ activityOnly: !wsStale });
          if (connectionsStale) {
            connectionsStale = false;
            conns.refetchConns();
          }
          if (wsStale) {
            wsStale = false;
            void ws.refetchWs();
          }
          if (usageStale) {
            usageStale = false;
            setUsageKey((n) => n + 1);
          }
        },
        behindSync ? 900 : 200,
      );
    };
    void streamUrl("/stream").then((url) => {
      if (esClosed) return;
      es = new EventSource(withEventHeartbeatUrl(url));
      es.onmessage = onStreamMessage;
      let opened = false;
      // A socket that breaks in the middle of a sync never delivers
      // sync.finished, and the tick it left behind holds the list still for
      // good. The browser reconnects on its own; ask the service who is
      // still syncing at once rather than waiting for the next poll.
      es.onerror = () => {
        // The one proof this window gets that the wire is down: the service's
        // heartbeat is an SSE comment and never reaches `onmessage`.
        setStreamAlive(false);
        void conns.reconcileTicks();
      };
      es.onopen = () => {
        setStreamAlive(true);
        void conns.reconcileTicks();
        // Catch up with any `plugins.changed` broadcast before the stream
        // opened (initial boot while plugins were starting, or a reconnect
        // after a service restart).
        void refreshPlugins();
        // Whatever the stream said while it was down never arrived, and the
        // pull that used to cover for it is minutes away now.
        if (opened) {
          list.refetch();
          conns.refetchConns();
          void ws.refetchWs();
          setUsageKey((n) => n + 1);
        }
        opened = true;
      };
    });
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing) return;
      // The gate owns the window until launch is over; a shortcut that only
      // changes state behind it would land on an empty app after the gate.
      if (!boot.ready()) return;
      if (switcher.switchOpen() && e.key === "Escape") {
        switcher.setSwitchOpen(false);
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      if (paletteOpen() && e.key === "Escape") {
        setPaletteOpen(false);
        e.preventDefault();
        return;
      }
      const cmd = commandForChord(e);
      if (cmd) {
        e.preventDefault();
        e.stopPropagation();
        if (cmd.id !== "app.palette") setPaletteOpen(false);
        if (cmd.id !== "app.nextSession" && cmd.id !== "app.prevSession") switcher.setSwitchOpen(false);
        chordHeld = true;
        cmd.run();
        chordHeld = false;
        return;
      }
      if (e.key !== "Escape") return;
      if (ws.dirOpen()) {
        ws.setDirOpen(false);
        e.preventDefault();
      }
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key !== "Control" && e.key !== "Meta") return;
      switcher.commitSwitch();
    };
    // Capture, so a focused terminal or the composer menu does not take Tab first.
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("keyup", onKeyUp, true);
    // The shell leaves file drops to the page, and a page that does not take one
    // navigates the whole window to the file.
    const onFileDrag = (e: DragEvent) => {
      if (e.defaultPrevented || !e.dataTransfer?.types.includes("Files")) return;
      e.preventDefault();
      if (e.type === "dragover") e.dataTransfer.dropEffect = "none";
    };
    window.addEventListener("dragover", onFileDrag);
    window.addEventListener("drop", onFileDrag);
    /**
     * The webview's own menu is a browser's — back, reload, inspect — and
     * none of it means anything here, so it is suppressed everywhere. Editable
     * text keeps it: the system edit menu there (cut, copy, paste, select all)
     * is real functionality the web cannot faithfully re-create. Surfaces
     * with actual row actions own a ContextMenu trigger instead, which opens
     * before this bubbling handler runs.
     */
    const onContextMenu = (e: MouseEvent) => {
      const el = e.target as HTMLElement | null;
      if (el?.closest?.("input, textarea, select, [contenteditable='true'], [data-native-contextmenu]"))
        return;
      e.preventDefault();
    };
    window.addEventListener("contextmenu", onContextMenu);
    onCleanup(() => {
      removeLinkHandler();
      scheme.removeEventListener("change", onScheme);
      window.removeEventListener("hashchange", onHash);
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("keyup", onKeyUp, true);
      window.removeEventListener("dragover", onFileDrag);
      window.removeEventListener("drop", onFileDrag);
      window.removeEventListener("contextmenu", onContextMenu);
      clearInterval(clockTimer);
      clearInterval(syncTimer);
      uninstallProgress();
      stopQuitListener?.();
      clearTimeout(timer);
      conns.clearSyncGrace();
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisibility);
      esClosed = true;
      es?.close();
    });
  });

  const connectionFor = (dir: string | undefined, local = false) =>
    folderConnection({
      dir,
      rows: list.library(),
      workspaceOf: list.sessionWorkspace,
      connections: settled(conns.conns)?.connections ?? [],
      preferred: conns.newSessionConnection(),
      local,
    });

  const newSession = async (
    dir?: string,
    worktreeOf?: string,
    connection?: string,
  ): Promise<string | undefined> => {
    list.setActionErr("");
    const directory = dir ?? defaultDir();
    const target = connection ? { id: connection } : connectionFor(directory);
    if (target.offline) {
      list.setActionErr(t("sidebar.newSession.offline", { name: target.offline }));
      return undefined;
    }
    try {
      const res = await apiFetch("/sessions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ directory, connection_id: target.id }),
      });
      const body = (await res.json()) as { id?: string; error?: string };
      if (body.id) {
        // Watched until it has content: leaving it empty reaps it.
        fresh.mark(body.id, { dir: directory, worktreeOf });
        if (directory) ws.setProjectHidden(directory, false);
        ws.rememberDir(directory);
        setFocusSession(body.id);
        list.refetch();
        location.hash = `/session/${encodeURIComponent(body.id)}`;
        return body.id;
      }
      conns.setConnErr(t("error.createSession"));
      location.hash = "/settings/backends";
    } catch (e) {
      // Reached from `void newSession()`, so a rejection here had nowhere to
      // go: the click did nothing, said nothing, and looked broken. A service
      // that is not answering is the usual reason, and it deserves to be seen.
      list.setActionErr(explain(e, "error.createSession"));
    }
    return undefined;
  };

  /**
   * A session in a fresh worktree of the project's repository.
   *
   * The worktree is only a directory to everything past this point: the
   * session is created the ordinary way, in the directory git just made. If
   * that creation fails, the checkout it was made for goes back — a worktree
   * no session points at is a leftover only the sidebar's remove can find.
   */
  const [worktreeJob, setWorktreeJob] = createSignal<{
    dir: string;
    stage: "worktree" | "session";
  }>();
  const newWorktreeSession = async (dir?: string) => {
    if (worktreeJob()) return;
    list.setActionErr("");
    const base = dir ?? defaultDir();
    if (!base) {
      list.setActionErr(t("worktree.noDir"));
      return;
    }
    const target = connectionFor(base, true);
    if (target.offline) {
      list.setActionErr(t("sidebar.newSession.offline", { name: target.offline }));
      return;
    }
    const connection = target.id;
    if (!connection) {
      list.setActionErr(t("worktree.needsLocal"));
      return;
    }
    setWorktreeJob({ dir: base, stage: "worktree" });
    try {
      const wt = await createWorktree(base);
      setWorktreeJob({ dir: base, stage: "session" });
      const id = await newSession(wt.directory, base, connection);
      if (!id) await removeWorktree(wt.directory, true).catch(() => {});
      else void ws.refetchWs();
    } catch (e) {
      list.setActionErr(explain(e, "error.worktreeCreate"));
    } finally {
      setWorktreeJob(undefined);
    }
  };

  const requestNewSession = (dir?: string, worktree?: boolean) => {
    const phase = conns.phase();
    if (phase !== "connected") {
      // Opening the form while a backend is still being dialed asks the reader
      // to connect something the app has not finished connecting.
      if (phase === "idle" || phase === "failed" || phase === "missing" || phase === "unreachable") {
        location.hash = "/settings/backends";
      }
      return;
    }
    if (worktree) void newWorktreeSession(dir);
    else void newSession(dir);
  };

  const openSession = (id: string) => {
    const row = list.library().find((s) => s.summary.session_id === id);
    ws.rememberDir(row ? list.sessionWorkspace(row) : undefined);
    location.hash = `/session/${encodeURIComponent(id)}`;
  };

  /** The overview is a place, not a moment before the first click. */
  const openFleet = () => {
    setCompareWith(undefined);
    location.hash = "/";
  };
  const openAutomation = (id?: string) => {
    location.hash = id ? `/automations/${encodeURIComponent(id)}` : "/automations";
  };

  const openUsageCompare = (otherId: string) => {
    const anchor = compareWith();
    setCompareWith(undefined);
    if (!anchor || anchor === otherId) return;
    location.hash = `/compare/${encodeURIComponent(anchor)}/${encodeURIComponent(otherId)}`;
  };

  onCleanup(
    registerCommand({
      id: "app.palette",
      title: () => t("palette.title"),
      chord: { key: "p", shift: true },
      listed: false,
      run: () => setPaletteOpen((open) => !open),
    }),
  );
  onCleanup(
    registerCommand({
      id: "app.newSession",
      title: () => t("action.newSession"),
      icon: "plus",
      run: requestNewSession,
    }),
  );
  onCleanup(
    registerCommand({
      id: "app.search",
      // One panel. `Ctrl K` used to open a search that found sessions and
      // transcript but no commands, and `Ctrl Shift P` one that found commands
      // and sessions but no transcript — so half the time you opened the wrong
      // one, and the other half you did not know the other existed. Both
      // chords now open the same list, which answers to all three.
      title: () => t("palette.title"),
      icon: "search",
      chord: { key: "k" },
      run: () => setPaletteOpen((open) => !open),
    }),
  );
  onCleanup(
    registerCommand({
      id: "app.sidebar",
      title: () => t("sidebar.toggle"),
      icon: "panel-left",
      // macOS keeps the traffic lights over that corner, so the column stays
      // there and the command has nothing to do.
      enabled: () => canCollapseSidebar(),
      run: () => toggleSidebar(),
    }),
  );
  onCleanup(
    registerCommand({
      id: "app.fleet",
      title: () => t("fleet.nav"),
      icon: "overview",
      run: () => openFleet(),
    }),
  );
  onCleanup(
    registerCommand({
      id: "app.settings",
      title: () => t("settings.title"),
      icon: "gear",
      run: () => {
        location.hash = "/settings";
      },
    }),
  );
  onCleanup(
    registerCommand({
      id: "app.permission",
      title: () => t("settings.permission.title"),
      icon: "shield",
      // Straight to the section, so the keyboard path lands where the eye
      // does rather than on the first tab with the rules one step away.
      run: () => {
        location.hash = "/settings/permission";
      },
    }),
  );
  onCleanup(
    registerCommand({
      id: "app.nextSession",
      title: () => t("switcher.next"),
      icon: "arrow-right",
      chord: { key: "Tab", repeat: true },
      enabled: () => list.sessions().length >= 2,
      run: () => switcher.moveSession(1),
    }),
  );
  onCleanup(
    registerCommand({
      id: "app.prevSession",
      title: () => t("switcher.prev"),
      icon: "arrow-left",
      chord: { key: "Tab", shift: true, repeat: true },
      enabled: () => list.sessions().length >= 2,
      run: () => switcher.moveSession(-1),
    }),
  );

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
          <Show
            when={boot.visible()}
            fallback={<div class="min-h-0 flex-1 bg-background" />}
          >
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
        {/* Its own guard: the list is the part that used to freeze, and a
            failure in it should cost the list, not the transcript beside it.
            Reset rebuilds the column — which is also the only cure for a
            binding that has already stopped being notified. */}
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
            onPickCompare={openUsageCompare}
            activeId={activeId}
            clock={clock}
            onOpenSession={openSession}
            onNewSession={requestNewSession}
            worktreeJob={worktreeJob}
            onOpenFleet={openFleet}
            focusDir={focusDir}
            clearFocusDir={() => setFocusDir(undefined)}
            focusSession={focusSession}
            clearFocusSession={() => setFocusSession(undefined)}
            entering={sidebarEntering()}
          />
        </Guarded>
      </Show>
      {/* The folded column leaves a strip behind, so the switch that unfolds it
          is still on screen. Windows does not need one: its caption strip
          spans the whole window and carries the switch already. */}
      <Show when={!sidebarOpen() && !usesCustomCaption()}>
        <div class="flex w-10 shrink-0 flex-col items-center gap-1 border-r border-border bg-sidebar pt-2">
          {/* The strip is one button wide and the corner carries two. Side by
              side they are 58px of buttons in a 40px strip, and the second one
              falls off the edge — so they stack here. Same two switches the
              caption bar puts side by side, in a column with room for one. */}
          <TopLeftControls
            class="flex-col"
            sidebarOpen={sidebarOpen()}
            onToggleSidebar={toggleSidebar}
            onOpenPalette={openPalette}
          />
        </div>
      </Show>

      <main class="@container/main relative min-w-0 flex-1">
        <Guarded scope="main" page={route().name} resetOn={route}>
        <Show when={route().name === "fleet"}>
          <PageShell title={t("fleet.nav")}>
            <Show
              when={conns.phase() === "connected"}
              fallback={
                // Local history is still a page. Only a window with nothing
                // stored gets the full-page state, because there that state is
                // the whole answer; everywhere else it is one row above the
                // usage, the sessions and the processes that are all readable
                // without a backend.
                <Show
                  when={Boolean(settled(list.data)) && list.sessions().length > 0}
                  fallback={
                    <div class="flex h-full items-center justify-center">
                      <ConnectionEmpty conns={conns} />
                    </div>
                  }
                >
                  <FleetView
                    sessions={list.sessions()}
                    schedules={schedules.rows()}
                    runs={schedules.runs()}
                    now={clock()}
                    refreshKey={usageKey()}
                    live={false}
                    notice={<ConnectionNotice conns={conns} />}
                    onOpen={openSession}
                    onOpenAutomation={openAutomation}
                    onOpenProject={focusProject}
                  />
                </Show>
              }
            >
              <FleetView
                onNewSession={() => requestNewSession()}
                loadingSessions={list.data.loading}
                sessionsFailed={Boolean(list.data.error)}
                retrySessions={() => void list.refetch()}
                sessions={list.sessions()}
                schedules={schedules.rows()}
                runs={schedules.runs()}
                now={clock()}
                refreshKey={usageKey()}
                onOpen={openSession}
                onOpenAutomation={openAutomation}
                onOpenProject={focusProject}
              />
            </Show>
          </PageShell>
        </Show>
        <Show when={route().name === "automations"}>
          <PageShell title={t("automation.nav")}>
            <AutomationsView
              controller={schedules}
              workspaces={ws.projectDirs}
              selectedId={() => {
                const current = route();
                return current.name === "automations" ? current.id : undefined;
              }}
              createSession={() => {
                const current = route();
                return current.name === "automations" && current.create ? current.session : undefined;
              }}
            />
          </PageShell>
        </Show>
        <Show when={route().name === "session"}>
          <SessionDetail
            id={(route() as { id: string }).id}
            sessions={(settled(list.data)?.sessions ?? []).filter((s) => !s.deleted)}
            connections={settled(conns.conns)?.connections ?? []}
            schedules={schedules}
            scheduleWorkspaces={ws.projectDirs}
            onNewSession={requestNewSession}
          />
        </Show>
        <Show when={route().name === "compare" ? (route() as { name: "compare"; a: string; b: string }) : undefined}>
          {(r) => {
            const known = () => list.library().some((s) => s.summary.session_id === r().a);
            return (
              <PageShell
                title={t("nav.compare")}
                back={
                  known()
                    ? {
                        href: `/session/${encodeURIComponent(r().a)}`,
                        label: t("nav.backToSession"),
                      }
                    : { href: "/", label: t("nav.backToFleet") }
                }
              >
                <CompareView a={r().a} b={r().b} sessions={list.sessions()} />
              </PageShell>
            );
          }}
        </Show>
        <Show when={route().name === "settings"}>
          <PageShell
            title={t("settings.title")}
            back={(() => {
              // Only a session the reader just left is a way back; a deleted
              // one leaves the link out rather than opening an empty transcript.
              const from = settingsFrom();
              if (from?.name !== "session") return undefined;
              const href = sessionBackHref(from.id, (id) =>
                list.library().some((s) => s.summary.session_id === id),
              );
              return href ? { href, label: t("nav.backToSession") } : undefined;
            })()}
          >
            <SettingsPage
              section={(route() as { section?: string }).section}
              plugin={(route() as { plugin?: string }).plugin}
              skill={(route() as { skill?: string }).skill}
              conns={conns}
            />
          </PageShell>
        </Show>
        </Guarded>
      </main>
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
        onLoadMore={() => {
          const current = remoteQuery();
          if (current && !results.loading) setRemoteQuery({ ...current, offset: current.offset + current.limit });
        }}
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
      {/* Outside the boot gate: a quit attempted on the startup screen is
          still a quit, and a question that waits for boot.ready would never
          reach the reader of a stuck launch. */}
      <ConfirmDialog
        open={quitAsked()}
        title={t("quit.confirm.title")}
        description={t("quit.confirm.body")}
        confirmLabel={t("quit.confirm.confirm")}
        cancelLabel={t("confirm.cancel")}
        onConfirm={() => {
          // Close the question before the shell starts reaping. The reap used
          // to run on the thread that paints this window, so the dialog sat
          // frozen from the click until the processes were gone.
          setQuitAsked(false);
          void confirmQuit();
        }}
        onCancel={() => setQuitAsked(false)}
      />
      </div>
    </div>
  );
}
