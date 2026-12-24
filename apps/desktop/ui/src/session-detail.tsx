import { explain } from "./errors";
import {
  createEffect,
  createMemo,
  createResource,
  createSignal,
  on,
  onCleanup,
  onMount,
  Show,
  type Accessor,
  type JSX,
} from "solid-js";
import {
  abortSession,
  getJson,
  importSession,
  readCapabilities,
  readCommands,
  readLsp,
  realWorkspace,
  readHead,
  revertSession,
  unrevertSession,
  streamUrl,
  type Connection,
  type OptionsResponse,
  type SessionView,
} from "./api";
import { userMessageText } from "./transcript-format";
import { isDevEvent } from "./sync-events";
import { t } from "./i18n";
import { serviceUnreachableDescription, serviceUnreachableTitle } from "./service-watch";
import { SessionEmpty } from "./session-empty";
import { displayTitle } from "./session-title";
import { settled } from "./resource";
import { inDesktopShell } from "./shell";
import { useDismiss } from "./dismiss";
import { TraceDrawer, TracePanel } from "./trace";
import { ReplayBar } from "./replay-bar";
import { useTraceReplay } from "./trace-replay";
import { TerminalPane } from "./terminal";
import { TurnBlock } from "./transcript";
import { TranscriptView, type TranscriptApi } from "./transcript-view";
import { turnMarks, type StreamingSnapshot } from "./live";
import { useRunStatus } from "./use-run-status";
import { RunStatusBar } from "./run-status";
import { createScrollDeferral, deferTranscriptWrite } from "./scroll-defer";
import { ChildBoard } from "./child-board";
import { LinkedSessionStrip, noteLinksChanged } from "./linked-session-strip";
import { outlineIsPartial } from "./view-cache";
import { registerCommand } from "./commands";
import { PaneStage, type SessionRowSummary } from "./pane-stage";
import { usePaneActions } from "./pane-actions";
import { paneWorkspace, panelOpen, panelTab, setPanelOpen, setPanelTab } from "./session-chrome";
import { writePanelOpen, writePanelTab, type SidePanelTab } from "./right-pane";
import { refreshPlugins, runningPlugins } from "./plugin-registry";
import { isPluginPanelTab, pluginPanelTabs } from "./plugin-panel";
import { PeerSessionTranscript } from "./peer-transcript";
import { LoadingTranscript } from "./content-sashes";
import { useSessionSearch, SearchPanel } from "./session-search";
import { searchTarget } from "./search-target";
import { useMcpTools, McpPanel, SkillsPanel } from "./session-tools";
import { skillDraft } from "./mcp-panel";
import { useSessionComposer, SessionComposer } from "./session-composer";
import { useSessionAsks } from "./session-asks";
import { useSlashCommands } from "./slash-commands";
import { useSessionVcs } from "./use-session-vcs";
import { useSessionView } from "./session-view";
import { SessionRail } from "./session-rail";
import { useDevProcesses } from "./dev-processes";
import { useTerminals } from "./use-terminals";
import { createEntranceLedger } from "./entrance";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { clearPaneBusy, publishPaneBusy } from "./pane-activity";
import { SessionHeader } from "./session-header";
import { SessionDock } from "./session-dock";
import { SessionSchedules, sessionScheduleRows } from "./session-schedules";
import { nextScheduleRow } from "./schedule-summary";
import { scheduleFacts } from "./schedule-format";
import type { SchedulesController } from "./use-schedules";

/** Keep the view reactive across warm switches. On a cold switch, Show removes
 * the old UI immediately, but a queued read of its props can still finish with
 * that mount's last view. Never pass Show's short-lived accessor downstream. */
function SessionViewGate(props: {
  when: SessionView | false | undefined;
  fallback?: JSX.Element;
  children: (view: Accessor<SessionView>) => JSX.Element;
}) {
  return (
    <Show when={props.when} fallback={props.fallback}>
      {(initial) => {
        const view = createMemo<SessionView>((last) => props.when || last, initial());
        return props.children(view);
      }}
    </Show>
  );
}

export function SessionDetail(props: {
  id: string;
  sessions: SessionRowSummary[];
  onNewSession: () => void;
  connections?: Connection[];
  schedules?: SchedulesController;
  scheduleWorkspaces?: () => string[];
}) {
  const panes = usePaneActions(props);
  // The probe degrades to undefined, never an errored resource: offline means
  // the head is unknown, which is what undefined already says before the first
  // load. A rejecting fetcher is worse than that — the first reactive read of
  // an errored resource rethrows inside the resource's own settle, and that
  // throw escapes as an unhandled rejection nobody can catch.
  const [maxSeq, { refetch: refetchSeq }] = createResource(() => props.id, (id) =>
    readHead(id).catch(() => undefined),
  );
  const {
    replayPos,
    traceOn,
    traceKey,
    traceBlocks,
    traceLoading,
    traceBlock,
    traceParent,
    traceGap,
    canStepPrev,
    canStepNext,
    toggleTrace,
    selectTrace,
    stepTrace,
    deselectTrace,
    resetTrace,
    resequenceTrace,
  } = useTraceReplay(props, maxSeq);
  const replaying = () => replayPos() !== null;
  const [terminalOn, setTerminalOn] = createSignal(false);
  const toggleTerminal = () => {
    const next = !terminalOn();
    if (next && panelOpen() && !traceBlock() && panelTab() === "plugin:terminal") {
      // Only one TerminalPane may own a session's PTY at a time; moving the
      // terminal to the bottom dock closes the rail panel so two xterm mounts
      // never fight over resize dimensions or duplicate WebSocket traffic.
      setPanelOpen(false);
      writePanelOpen(false);
    }
    setTerminalOn(next);
  };
  const {
    view,
    displayed,
    replayTurns,
    viewReady,
    importing,
    endImport,
    refreshView,
    paintSnapshot,
    retryView,
    resetView,
  } = useSessionView(props, { replayPos, generating: () => composer.generating() });

  /**
   * The sessions this one opened. The sidebar page holds roots only, so its
   * list cannot tell this session what its children are or what they are
   * waiting on: the board under the title, the tool cards' child links and
   * the prompt forwarder all read the merged rows.
   */
  const [children, { refetch: refetchChildren }] = createResource(
    () => props.id,
    (id) =>
      getJson<{ sessions: SessionRowSummary[] }>(`/sessions/${encodeURIComponent(id)}/descendants`)
        .then((r) => r.sessions)
        .catch(() => [] as SessionRowSummary[]),
  );
  const childRows = createMemo<SessionRowSummary[]>(() => settled(children) ?? []);
  const childIds = createMemo(() => new Set(childRows().map((row) => row.summary.session_id)));
  const relatedSessions = createMemo<SessionRowSummary[]>(() => {
    const rows = props.sessions;
    const extra = childRows();
    if (extra.length === 0) return rows;
    const seen = new Set(rows.map((row) => row.summary.session_id));
    const missing = extra.filter((row) => !seen.has(row.summary.session_id));
    return missing.length ? rows.concat(missing) : rows;
  });

  // The focused pane vouches for its own session too, for the same reason the
  // peers do: the header reads the freshest evidence available, and this view
  // is the freshest. Guarded on the view's own id because a resource keyed on
  // `props.id` still holds the previous session's answer for the beat before it
  // resolves, and publishing that under the new id would move the lie rather
  // than fix it.
  createEffect(() => {
    const id = props.id;
    const v = settled(view);
    publishPaneBusy(id, v?.session_id === id && v.busy === true);
    onCleanup(() => clearPaneBusy(id));
  });
  const {
    promptsFailed,
    refetchAsks,
    refetchQuestions,
    refetchAutoAccept,
    asksFrom,
    openAsks,
    openQuestions,
    respond,
    resetAsks,
    autoAcceptToggle,
  } = useSessionAsks(
    {
      get id() {
        return props.id;
      },
      get sessions() {
        return relatedSessions();
      },
    },
    view,
    (message) => composer.setSendErr(message),
  );
  const [options, { refetch: refetchOptions }] = createResource(
    () => props.id,
    (id) => getJson<OptionsResponse>(`/options?session=${encodeURIComponent(id)}`),
  );
  const [caps, { refetch: refetchCaps }] = createResource(
    () => props.id,
    (id) => readCapabilities(id).catch(() => undefined),
  );
  // Hold the previous session's capabilities while the next session's read is
  // in flight so OpenCode-only header buttons (terminal, MCP, skills) do not
  // disappear and shift the toolbar left/right on every session switch.
  const stableCaps = () => (caps.loading ? caps.latest : caps());
  const opencode = () => stableCaps()?.extension === "opencode";
  const vcs = useSessionVcs(
    () => (opencode() ? props.id : undefined),
    () => displayed()?.workspace,
  );
  // The rail's background panel and the composer's pill read the same list; the
  // pill must keep working while the rail is closed.
  const dev = useDevProcesses(() => props.id, opencode);
  const [schedulesOpen, setSchedulesOpen] = createSignal(false);
  const schedulesEnabled = () =>
    opencode() &&
    props.schedules !== undefined &&
    runningPlugins().some((plugin) => plugin.id === "schedule");
  const scheduleRows = createMemo(() =>
    props.schedules ? sessionScheduleRows(props.schedules.rows(), props.id) : [],
  );
  const scheduleNext = () => {
    const next = nextScheduleRow(scheduleRows());
    if (next) return scheduleFacts(next, props.id, props.schedules?.now()).next;
    return scheduleRows().length > 0 ? t("schedule.panel.noUpcoming") : "";
  };
  createEffect(on(() => props.id, () => setSchedulesOpen(false)));
  // A remote backend the probe found without the app's plugin, joined
  // through the sidebar row's connection claim. A disconnected backend
  // answers nothing — the transcript is history then either way, so the
  // badge simply stays off.
  const sessionRemote = () => {
    const row = relatedSessions().find((s) => s.summary.session_id === props.id);
    if (!row?.connection_id) return false;
    return (props.connections ?? []).some(
      (conn) => conn.id === row.connection_id && conn.tier === "remote" && conn.plugins === false,
    );
  };

  const terminalEnabled = () => opencode() && isPluginPanelTab("plugin:terminal");
  const terminals = useTerminals(() => props.id, terminalEnabled);
  const [lspServers] = createResource(
    () => (opencode() ? props.id : undefined),
    (id) => readLsp(id).catch(() => undefined),
  );
  const [commands, { refetch: refetchCommands }] = createResource(
    () => (caps()?.commands && opencode() ? props.id : undefined),
    (id) => readCommands(id).catch(() => undefined),
  );
  let list: TranscriptApi | undefined;

  /**
   * One panel on the right, opened only by the reader. Trace and replay step
   * out of the way while it is open, and the choice persists across sessions.
   */
  const openPanel = (tab?: SidePanelTab) => {
    deselectTrace();
    const target = tab ?? panelTab();
    if (target === "plugin:terminal") setTerminalOn(false);
    if (tab) {
      setPanelTab(tab);
      writePanelTab(tab);
    }
    setPanelOpen(true);
    writePanelOpen(true);
  };
  createEffect(() => {
    for (const panel of pluginPanelTabs()) {
      const command = {
        id: `session.pluginPanel.${panel.panel.plugin}`,
        title: () => panel.label,
        enabled: () => opencode() && isPluginPanelTab(panel.id),
        run: () => openPanel(panel.id),
      };
      onCleanup(registerCommand(command));
    }
  });
  const panelVisible = () => panelOpen() && !traceBlock();
  const closePanel = () => {
    setPanelOpen(false);
    writePanelOpen(false);
    panelTriggerEl?.focus();
  };
  const togglePanel = () => {
    // The trace drawer borrows the same edge while the panel stays open, so the
    // reader's next click still means "show me the panel", not "close nothing".
    if (panelVisible()) closePanel();
    else openPanel();
  };
  const selectTab = (tab: SidePanelTab) => {
    if (tab === "plugin:terminal" && panelVisible()) setTerminalOn(false);
    setPanelTab(tab);
    writePanelTab(tab);
  };
  const panelShowsTerminal = () => panelVisible() && panelTab() === "plugin:terminal";

  /**
   * A path clicked in the transcript asks for the files panel and a row in it.
   * The nonce lets the same file be focused twice — the rail sees a new
   * request each time, not a value that compares equal and never fires.
   */
  const [pathFocus, setPathFocus] = createSignal<{ path: string; n: number }>();
  const openPathInRail = (rel: string) => {
    openPanel("files");
    setPathFocus({ path: rel, n: Date.now() });
  };

  const { slashCommands, runBuiltin } = useSlashCommands(props, {
    view,
    caps,
    commands,
    opencode,
    composer: () => composer,
    toggleTerminal,
  });

  const composer = useSessionComposer({
    sessionId: () => props.id,
    view: () => displayed(),
    booting: () => !viewReady(),
    caps,
    commands: slashCommands,
    onBuiltin: runBuiltin,
    options: () => settled(options),
    replayPos,
    refreshView: (full) => refreshView(full),
    branch: () => vcs()?.branch ?? undefined,
    sessionActivity: () =>
      relatedSessions().map((row) => ({ id: row.summary.session_id, busy: row.busy === true })),
    // A child session is driven by its parent — nothing can be sent into it.
    // An archived one is shelved: input waits until it is restored.
    readOnly: () =>
      displayed()?.parent_session_id
        ? t("composer.childReadonly")
        : displayed()?.archived
          ? t("composer.archivedReadonly")
          : undefined,
  });

  const returnToLive = () => {
    deselectTrace();
    queueMicrotask(() => composer.focusDraft());
  };
  const liveSessionBusy = () =>
    relatedSessions().find((row) => row.summary.session_id === props.id)?.busy === true;

  const transcriptWritable = () =>
    !replaying() && displayed()?.parent_session_id === undefined && displayed()?.archived !== true;
  const openModelSettings = () => {
    location.hash = "/settings/models";
  };
  const compactAfterError = () => composer.runQuickCommand("compact");
  const continueAfterError = () => {
    // Never overwrite text the reader has not sent; the button is disabled in
    // that state too, but the click must make the same guarantee on its own.
    if (composer.draft() !== "") return;
    composer.setDraft(t("message.replyError.continue"));
    composer.send();
  };
  const continueDisabled = () => composer.draft() !== "";

  let tools: ReturnType<typeof useMcpTools>;
  const search = useSessionSearch({
    sessionId: () => props.id,
    view: () => displayed(),
    jumpToHit: (hit, query) => list?.jumpToHit(hit, query),
    onOpen: () => tools.closePanels(),
  });
  tools = useMcpTools({
    sessionId: () => props.id,
    enabled: opencode,
    onOpen: () => search.closeSearch(),
    onError: (message) => composer.setSendErr(message),
  });
  // The focused transcript consumes the hit once its own full view is ready.
  // Close any panel covering the destination, including a selected trace snapshot.
  createEffect(() => {
    const target = searchTarget();
    if (target?.sessionId !== props.id) return;
    search.closeSearch();
    tools.closePanels();
    deselectTrace();
  });

  /**
   * The anchored panels put themselves away when the press lands elsewhere.
   *
   * Each is anchored to the header and holds work in progress — a half-typed
   * query, a connect button, a skill filter — so each names its own trigger and
   * its own body: forget the trigger and the press that dismisses and the press
   * that reopens both arrive, and the button reads as stuck.
   */
  let searchPanelEl: HTMLDivElement | undefined;
  let searchTriggerEl: HTMLButtonElement | undefined;
  let mcpPanelEl: HTMLDivElement | undefined;
  let mcpTriggerEl: HTMLButtonElement | undefined;
  let skillsPanelEl: HTMLDivElement | undefined;
  let skillsTriggerEl: HTMLButtonElement | undefined;
  let moreTriggerEl: HTMLButtonElement | undefined;
  let panelTriggerEl: HTMLButtonElement | undefined;
  const visibleMcpTrigger = () =>
    mcpTriggerEl?.isConnected && mcpTriggerEl.getClientRects().length ? mcpTriggerEl : moreTriggerEl;
  const visibleSkillsTrigger = () =>
    skillsTriggerEl?.isConnected && skillsTriggerEl.getClientRects().length ? skillsTriggerEl : moreTriggerEl;
  useDismiss(search.searchOpen, search.closeSearch, () => searchPanelEl, () => searchTriggerEl);
  useDismiss(tools.mcpOpen, tools.closePanels, () => mcpPanelEl, visibleMcpTrigger);
  useDismiss(tools.skillsOpen, tools.closePanels, () => skillsPanelEl, visibleSkillsTrigger);

  /**
   * The prompt has been handed over but the agent has not produced a thing
   * yet. That gap is a round trip through the backend, and until it closes the
   * transcript is a column of nothing below the question just asked — which
   * reads as a hang rather than as work. The turn itself may not exist yet
   * either, so the answer is "is the newest turn still silent", not a fixed row.
   *
   * It reads the view, not `turns()`: this memo runs at once, and `turns` is
   * created below it. Calling it here threw before the binding existed, which
   * aborted the render and left every later click, including settings, with
   * nowhere to go.
   */
  const lastSilentTurn = createMemo(() => {
    if (!composer.generating()) return undefined;
    const turns = settled(view)?.turns;
    const last = turns?.[turns.length - 1];
    if (last && (last.assistant.length > 0 || last.tool_calls.length > 0)) return undefined;
    return last;
  });

  /**
   * Whether this backend holds a follow-up in an inbox of its own.
   *
   * Only a v2 server does. Without one, a message sent into a busy session is
   * not waiting anywhere this app can take it back from, so it is not marked
   * queued and revert stays the only way to take it back — the same as before
   * a busy session was read at all.
   */
  const inbox = createMemo(() => caps()?.inbox === true);

  /**
   * The turn the agent is working on, and the messages waiting behind it.
   *
   * A message sent while the agent is writing is not held back by the client.
   * It goes into the session and is answered at the next loop boundary, which
   * is how OpenCode takes it, so it is in the transcript before it is
   * answered. The transcript has to say so, or a message that is in but not
   * yet answered reads as lost.
   */
  const marks = createMemo(() => {
    const v = settled(view);
    return turnMarks(v?.turns ?? [], v?.settled_turn_id, inbox() && (composer.generating() || v?.busy === true));
  });
  const workingTurn = () => marks().working;
  const queuedTurns = () => marks().queued;
  const turnLive = (turn: { turn_id: string }) =>
    replayPos() === null &&
    composer.generating() &&
    (workingTurn() ?? turns().at(-1)?.turn_id) === turn.turn_id;

  /**
   * The line that says what the agent is doing while nothing moves.
   *
   * A pane can be watching a session that has stopped moving whether or not it
   * is the focused one, so the judgement lives in a hook both panes share and
   * only the clock is common to them.
   */
  const runStatus = useRunStatus({
    id: () => props.id,
    view: () => settled(view),
    loading: () => view.loading,
    generating: () => composer.generating(),
    marks,
    asks: () => ({ count: openAsks().length + openQuestions().length, auth: openAsks().length > 0 }),
    enabled: () => replayPos() === null,
  });

  let dockEl: HTMLDivElement | undefined;
  const jumpToInput = () => {
    const stack = dockEl?.querySelector<HTMLElement>("[data-session-asks]");
    if (!stack) return;
    stack.scrollTop = 0;
    stack.scrollIntoView({ block: "nearest" });
    stack.focus({ preventScroll: true });
  };

  /**
   * Whether a queued message can be taken back.
   *
   * Two things have to hold. The backend must still be holding it — only a v2
   * server has an inbox to withdraw from — and the session must be one this
   * app may write to: a child session is driven by its parent, and an archived
   * one takes no input at all.
   */
  const canWithdraw = createMemo(() => {
    const v = settled(view);
    return !replaying() && caps()?.inbox === true && !v?.parent_session_id && v?.archived !== true;
  });

  /**
   * The column the reader is looking at, and which of its turns may move in.
   *
   * Both come from one memo on purpose. The ledger advances as this runs, so
   * putting it in an effect would let the rows be built before the reader was told
   * which of them were new — and nothing would ever animate. Asking inside a memo
   * that has already settled on what to render is what makes the column agree
   * with itself.
   *
   * The ledger is keyed on the session the *view* says it is, not on `props.id`.
   * The id changes a beat before the data does, so a ledger that reset on the id
   * would take the conversation being left as the baseline for the one being
   * opened, and announce all of it as newly arrived.
   */
  const entrance = createEntranceLedger();
  /**
   * The view on screen, as the composer decorates it. `displayed` comes from
   * the view hook, created before the composer so the composer can read it
   * while it is setting up.
   */
  const shown = createMemo(() => {
    const v = displayed();
    const t = replayTurns() ?? composer.decorateTurns(v?.turns ?? []);
    return { turns: t, arriving: entrance.arriving(v?.session_id ?? "", t.map((x) => x.turn_id)) };
  });
  const turns = () => shown().turns;

  // When focus switches between panes (or sidebar sessions) without unmounting
  // `SessionDetail`, swap per-session transient state and paint any cached view
  // synchronously so other panes in the split tree stay mounted undisturbed.
  let activeSessionId = props.id;
  createEffect(() => {
    const id = props.id;
    if (id === activeSessionId) return;
    /**
     * Nothing in here may throw, and the latch moves only once the switch has
     * actually been made.
     *
     * The report was a pane that stopped following the sidebar: the selection
     * moved because it reads the route directly, while the transcript beside it
     * kept showing the previous conversation — and leaving for the overview,
     * which unmounts this component, cured it. An effect that has thrown stops
     * being notified, which fits that exactly; it was not reproduced here, so
     * treat the mechanism as the likely one rather than a proven one. The two
     * changes below are right either way.
     *
     * The latch used to be set first, so a failure also left it claiming a
     * switch that never happened. Setting it last means a failure is retried
     * the next time anything here changes instead of being remembered as done.
     */
    try {
      scrollDeferral.take();
      resetView(id);
      resetTrace();
      resetAsks();
      composer.resetFor(id);
      search.closeSearch();
      tools.closePanels();
      activeSessionId = id;
    } catch (err) {
      // The pane is now showing one session's chrome over another's content,
      // which is worse than either. Say so and let the next change retry.
      console.error(`switching to ${id} failed; the pane still shows ${activeSessionId}:`, err);
      composer.setSendErr(explain(err, "error.sessionSwitch"));
      return;
    }
    void (async () => {
      const before = await readHead(id).catch(() => undefined);
      await importSession(id).catch(() => {});
      if (props.id !== id) return;
      const after = await readHead(id).catch(() => undefined);
      endImport();
      if (after !== before) {
        resequenceTrace();
        void refreshView(true);
      }
      void refetchSeq();
    })();
  });

  let scrollGate = { gesturing: false, following: true };
  const scrollDeferral = createScrollDeferral();
  const holdingWrites = () => deferTranscriptWrite(scrollGate.gesturing, scrollGate.following);
  const flushScrollDeferral = () => {
    if (holdingWrites() || !scrollDeferral.pending()) return;
    const held = scrollDeferral.take();
    if (held.snap) paintSnapshot(held.snap);
    if (held.refresh) {
      void refreshView(held.refresh === "full");
      void refetchSeq();
    }
  };
  const onScrollGate = (gate: { gesturing: boolean; following: boolean }) => {
    scrollGate = gate;
    flushScrollDeferral();
  };

  onMount(() => {
    // Re-import in the background and only pay for a second full view when it
    // actually moved the session — the head probe is index-only, so this stays
    // cheap even when the import found nothing new.
    //
    // The transcript waits on `importing` only while the session has no turns,
    // so a hung import is a pane that never finishes loading. `importSession`
    // carries its own deadline, and this clears the flag even if the whole
    // probe throws: the local record is already on screen and is the better
    // thing to show than a spinner with no reason.
    void (async () => {
      try {
        const before = await readHead(props.id).catch(() => undefined);
        await importSession(props.id).catch(() => {});
        const after = await readHead(props.id).catch(() => undefined);
        if (after !== before) {
          resequenceTrace();
          void refreshView(true);
        }
        void refetchSeq();
      } finally {
        endImport();
      }
    })();
    const onConns = () => {
      refetchOptions();
      refetchCaps();
      refetchCommands();
    };
    window.addEventListener("strata-connections", onConns);
    const onSkills = () => {
      refetchCommands();
      void tools.reloadSkills();
    };
    window.addEventListener("strata-skills-changed", onSkills);
    const onMcp = () => {
      void tools.reloadTools();
    };
    window.addEventListener("strata-mcp-changed", onMcp);
    const onReplayEscape = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || e.isComposing || !replaying()) return;
      if (search.searchOpen() || tools.mcpOpen() || tools.skillsOpen() || schedulesOpen()) return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target instanceof HTMLInputElement ||
          target instanceof HTMLTextAreaElement ||
          target instanceof HTMLSelectElement ||
          target.isContentEditable)
      ) {
        return;
      }
      e.preventDefault();
      returnToLive();
    };
    window.addEventListener("keydown", onReplayEscape);
    const poll = setInterval(() => {
      if (replayPos() !== null) return;
      // This is the fallback for a dropped stream message, not the main path —
      // that is /stream, which already collapses a burst into one refetch.
      // Pulling the whole view on a timer meant re-downloading megabytes and
      // rebuilding tens of thousands of nodes every three seconds to discover
      // nothing had moved, and the rebuild is what the scroll stutter was:
      // ~280ms of blocked main thread, three times in any eight seconds of
      // scrolling. Ask for the head instead — a few hundred bytes, index-only —
      // and only pay for the view when the session has actually advanced.
      void readHead(props.id)
        .then((seq) => {
          if (seq === maxSeq()) return;
          if (holdingWrites()) {
            scrollDeferral.noteRefresh(false);
            return;
          }
          void refreshView();
          void refetchSeq();
        })
        .catch(() => {});
    }, 3_000);
    // The stream's address carries the token the service expects, and an
    // EventSource cannot carry a header — so the address is only known once
    // the shell has handed the token over.
    let es: EventSource | undefined;
    let esClosed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let descTimer: ReturnType<typeof setTimeout> | undefined;
    let rebuilt = false;
    const onStreamMessage = (m: MessageEvent) => {
      try {
        const evt = JSON.parse(m.data) as {
          session_id?: string;
          type: string;
          data?: { state?: string; partial?: boolean };
        };
        if (evt.session_id) {
          // Every pane shows its own transcript, including the focused one.
          // Partials for the route used to stop here, because the route's
          // transcript was a different tree. That tree is gone.
          window.dispatchEvent(new CustomEvent("strata-stream-event", { detail: evt }));
        }
        const fromRoute = evt.session_id === props.id;
        // Skip high-frequency streaming/progress/dev frames so a busy child
        // does not flood `/descendants` or starve pending ask/status refreshes.
        const ephemeral =
          isDevEvent(evt.type) ||
          evt.type === "tool.progress" ||
          (evt.type === "turn.assistant" && evt.data?.partial === true);
        if (
          evt.session_id &&
          !fromRoute &&
          !ephemeral &&
          (childIds().has(evt.session_id) ||
            evt.type === "session.started" ||
            evt.type === "session.updated" ||
            evt.type === "permission.requested" ||
            evt.type === "question.asked")
        ) {
          clearTimeout(descTimer);
          descTimer = setTimeout(() => {
            descTimer = undefined;
            void refetchChildren();
          }, 120);
        }
        // A dev server's output is not a turn. It is forwarded above, because the
        // background panel reads it from that window event, and then it stops
        // here: re-projecting the transcript for every line a server writes kept
        // a running server from ever letting the view settle.
        if (isDevEvent(evt.type)) return;
        if (evt.session_id === props.id && evt.type === "turn.assistant" && evt.data?.partial === true) {
          // An idle session keeps receiving a leftover snapshot. Painting it
          // puts the cursor back on a turn that has finished.
          const snap = evt.data as unknown as StreamingSnapshot;
          if (holdingWrites()) scrollDeferral.noteSnap(snap);
          else paintSnapshot(snap);
          return;
        }
        if (evt.session_id === props.id && evt.type === "session.status" && evt.data?.state === "idle")
          composer.clearPending();
        if (evt.type === "plugins.changed") {
          // A plugin was enabled, disabled or restarted: the tool renderers and
          // panel tabs this window draws all come from that set.
          void refreshPlugins();
          return;
        }
        if (evt.type === "sessions.links.changed") {
          noteLinksChanged();
          return;
        }
        if (evt.type === "tool.progress") {
          // Progress is live-only and belongs to a tool row, not to the
          // transcript. Session events were forwarded above; one with no
          // session still has to reach the row that is drawing it.
          if (!evt.session_id) {
            window.dispatchEvent(new CustomEvent("strata-stream-event", { detail: evt }));
          }
          return;
        }
        if (evt.type === "policy.changed") {
          refetchAutoAccept();
          return;
        }
        if (evt.type === "session.policy") {
          // Another window, or another pane of this one, moved the switch. A
          // read that is only correct because it happens not to be looking
          // somewhere else is a read that will be wrong the moment someone
          // glances at the same session twice. Handled here and then ignored
          // below: permissions are not turns, so nothing in the view moved.
          if (evt.session_id === props.id) refetchAutoAccept();
          return;
        }
        // A sound cue only. The card was already drawn from the
        // permission.requested that came before it.
        if (evt.type === "permission.waiting") return;
        if (evt.session_id === props.id || evt.type === "permission.requested" || evt.type === "question.asked") {
          if (replayPos() === null) {
            const ask = evt.type === "permission.requested" || evt.type === "question.asked";
            if (evt.session_id === props.id && evt.type === "session.rebuilt") {
              rebuilt = true;
              resequenceTrace();
            }
            // A scroll through history keeps the column still. Asks still
            // surface — those are decisions, not transcript layout.
            if (holdingWrites() && evt.session_id === props.id && !ask) {
              scrollDeferral.noteRefresh(rebuilt);
              rebuilt = false;
              clearTimeout(timer);
              timer = setTimeout(() => {
                refetchAsks();
                refetchQuestions();
                refetchSeq();
              }, 80);
              return;
            }
            if (holdingWrites() && ask) {
              clearTimeout(timer);
              timer = setTimeout(() => {
                refetchAsks();
                refetchQuestions();
                refetchSeq();
              }, 80);
              return;
            }
            clearTimeout(timer);
            timer = setTimeout(() => {
              // The gesture can start during this wait. Applying the view then
              // is the hitch the hold is there to avoid.
              if (holdingWrites()) {
                scrollDeferral.noteRefresh(rebuilt);
                rebuilt = false;
                refetchAsks();
                refetchQuestions();
                refetchSeq();
                return;
              }
              void refreshView(rebuilt);
              rebuilt = false;
              refetchAsks();
              refetchQuestions();
              refetchSeq();
            }, 80);
          }
        }
      } catch {
        // service.connected and heartbeats
      }
    };
    void streamUrl("/stream").then((url) => {
      if (esClosed) return;
      es = new EventSource(url);
      es.onmessage = onStreamMessage;
    });
    onCleanup(() => {
      clearInterval(poll);
      clearTimeout(timer);
      clearTimeout(descTimer);
      esClosed = true;
      es?.close();
      window.removeEventListener("strata-connections", onConns);
      window.removeEventListener("strata-skills-changed", onSkills);
      window.removeEventListener("strata-mcp-changed", onMcp);
      window.removeEventListener("keydown", onReplayEscape);
    });
  });

  const childOf = (id: string) => {
    const row = relatedSessions().find((s) => s.summary.session_id === id);
    if (!row) return undefined;
    return { title: row.title ?? "", status: row.status, busy: row.busy };
  };
  const openChild = (id: string) => {
    location.hash = `/session/${encodeURIComponent(id)}`;
  };
  const childAttention = (id: string) => {
    const child = childOf(id);
    return child?.busy === true || child?.status === "error";
  };

  const revertTurn = (turnId: string) => {
    if (!transcriptWritable()) return;
    const v = settled(view);
    const turns = v?.turns ?? [];
    // A message still waiting in the inbox comes back by itself. Revert would
    // stop the run and put the sentence in the composer, which also drops
    // every message queued behind the one the reader pointed at.
    if (
      canWithdraw() &&
      turnMarks(turns, v?.settled_turn_id, composer.generating() || v?.busy === true).queued.has(turnId)
    ) {
      composer.cancelQueuedTurn(turnId);
      return;
    }
    const turn = turns.find((item) => item.turn_id === turnId);
    const text = turn?.user ? userMessageText(turn.user) : "";
    void (async () => {
      // A busy session refuses the stage. Stop it first, the same way /undo does,
      // then hand the withdrawn prompt back so the reader can send it again.
      if (composer.generating()) await abortSession(props.id);
      await revertSession(props.id, turnId);
      if (text.trim()) {
        composer.setDraft(text);
        queueMicrotask(() => composer.autogrow());
      }
    })().catch((err) => composer.setSendErr(explain(err, "error.revert")));
  };

  // Ctrl+F stays "find in what I am reading". Windowing the transcript took the
  // browser's own find away, so the shortcut goes to the session index.
  for (const command of [
    {
      id: "session.find",
      title: () => t("session.search.label"),
      chord: { key: "f" },
      run: () => {
        if (search.searchOpen()) search.focusInput();
        else search.openSearch();
      },
    },
    {
      id: "session.terminal",
      title: () => (terminalOn() ? t("terminal.hide") : t("terminal.show")),
      chord: { key: "`" },
      enabled: terminalEnabled,
      run: toggleTerminal,
    },
    {
      id: "session.panel",
      title: () => (panelOpen() ? t("panel.hide") : t("panel.show")),
      run: () => togglePanel(),
    },
    {
      id: "pane.splitRight",
      title: () => t("pane.split.right"),
      run: () => panes.split(paneWorkspace().focusedPaneId, "row"),
    },
    {
      id: "pane.splitDown",
      title: () => t("pane.split.down"),
      run: () => panes.split(paneWorkspace().focusedPaneId, "col"),
    },
    {
      id: "pane.grid4",
      title: () => t("pane.mode.grid4"),
      run: () => panes.selectPreset("grid-4"),
    },
    {
      id: "pane.single",
      title: () => t("pane.mode.single"),
      run: () => panes.selectPreset("single"),
    },
  ]) {
    onCleanup(registerCommand(command));
  }

  const listedTitle = () => {
    const row = relatedSessions().find((s) => s.summary.session_id === props.id);
    return displayTitle(row?.title ?? row?.summary.title) ?? t("session.untitled");
  };

  return (
    <div class="flex h-full min-h-0">
      <div class="@container/session relative flex min-w-0 flex-1 flex-col">
        <SessionViewGate
          when={displayed()}
          fallback={
            <div class="flex h-full min-h-0 flex-col">
              <Show
                when={view.error}
                fallback={
                  <>
                    {/* One row, the same 36px the loaded header occupies. This
                        used to stack an empty DragBar under a second title row,
                        so opening a cold session pushed everything below down
                        by a header height and snapped it back on arrival. */}
                    <div
                      class="flex h-9 shrink-0 items-center border-b border-border px-4 select-none"
                      data-tauri-drag-region={inDesktopShell() ? "" : undefined}
                    >
                      <h1 class="min-w-0 flex-1 truncate text-sm font-medium">{listedTitle()}</h1>
                    </div>
                    <LoadingTranscript />
                  </>
                }
              >
                <div class="flex flex-1 items-center justify-center">
                  <EmptyState
                    icon="alert"
                    tone="danger"
                    title={serviceUnreachableTitle()}
                    description={serviceUnreachableDescription()}
                    action={
                      <Button
                        size="sm"
                        onClick={retryView}
                      >
                        {t("session.retry")}
                      </Button>
                    }
                  />
                </div>
              </Show>
            </div>
          }
        >
          {(v) => (
            <>
              <SessionHeader
                view={v()}
                remote={sessionRemote()}
                sessions={relatedSessions()}
                branch={vcs()?.branch ?? undefined}
                opencode={opencode()}
                search={search}
                tools={tools}
                terminalAvailable={terminalEnabled()}
                terminalOn={terminalOn()}
                onToggleTerminal={toggleTerminal}
                traceOn={traceOn()}
                onToggleTrace={toggleTrace}
                panelVisible={panelVisible()}
                onTogglePanel={togglePanel}
                workspace={paneWorkspace()}
                onPreset={panes.selectPreset}
                onSplit={(dir) => panes.split(paneWorkspace().focusedPaneId, dir)}
                onToggleZoom={() => panes.toggleZoom(paneWorkspace().focusedPaneId)}
                onError={composer.setSendErr}
                bindSearchTrigger={(el) => (searchTriggerEl = el)}
                bindMcpTrigger={(el) => (mcpTriggerEl = el)}
                bindSkillsTrigger={(el) => (skillsTriggerEl = el)}
                bindMoreTrigger={(el) => (moreTriggerEl = el)}
                bindPanelTrigger={(el) => (panelTriggerEl = el)}
              />

              <ChildBoard parentId={props.id} sessions={relatedSessions()} />
              <LinkedSessionStrip sessionId={props.id} sessions={relatedSessions()} />

              <Show when={search.searchOpen()}>
                <SearchPanel search={search} bindPanel={(el) => (searchPanelEl = el)} />
              </Show>

              <Show when={tools.mcpOpen()}>
                <McpPanel
                  tools={tools}
                  lsp={lspServers}
                  bindPanel={(el) => (mcpPanelEl = el)}
                />
              </Show>

              <Show when={tools.skillsOpen()}>
                <SkillsPanel
                  tools={tools}
                  bindPanel={(el) => (skillsPanelEl = el)}
                  onSkill={(name) => {
                    tools.closePanels();
                    if (replaying()) deselectTrace();
                    composer.setDraft((d) => skillDraft(d, name));
                    queueMicrotask(() => composer.focusDraft());
                  }}
                />
              </Show>

              <Show when={traceOn()}>
                <TracePanel
                  blocks={traceBlocks()}
                  loading={traceLoading()}
                  selected={traceKey()}
                  onSelect={selectTrace}
                  onClearSelection={deselectTrace}
                />
              </Show>

              {/* `min-h-0` alone lets the dock take everything. The transcript
                  is the thing the reader came for, so it gets a floor: a dock
                  that grows past this much pushes the dock's own scrollbox
                  rather than collapsing the conversation to a strip. It is also
                  what stops the entry jump — the column arrives at full height
                  and is then squeezed when the pending questions land, and the
                  reader sees their transcript compress rather than the dock
                  expand into room that was already there. */}
              <PaneStage
                workspace={paneWorkspace()}
                sessions={relatedSessions()}
                onFocusPane={panes.focus}
                onSelectPaneSession={panes.selectSession}
                onSplitPane={panes.split}
                onClosePane={panes.close}
                onToggleZoom={panes.toggleZoom}
                onResizeSplit={panes.resize}
                renderTranscript={(sessionId, paneId) => (
                  <PeerSessionTranscript
                    sessionId={sessionId}
                    paneId={paneId}
                    sessions={relatedSessions()}
                    active={paneWorkspace().focusedPaneId === paneId && sessionId === props.id}
                    replayTurns={replayTurns}
                    decorateTurns={composer.decorateTurns}
                    onEdit={transcriptWritable() ? composer.editTurn : undefined}
                    onRevert={transcriptWritable() && caps()?.revert ? revertTurn : undefined}
                    onEditQueued={canWithdraw() ? composer.editQueuedTurn : undefined}
                    onCancelQueued={canWithdraw() ? composer.cancelQueuedTurn : undefined}
                    onOpenModelSettings={transcriptWritable() ? openModelSettings : undefined}
                    onCompact={
                      transcriptWritable() && composer.hasBuiltin("compact") ? compactAfterError : undefined
                    }
                    onContinue={transcriptWritable() ? continueAfterError : undefined}
                    continueDisabled={continueDisabled}
                    inbox={inbox()}
                    onOpenPath={(rel) => {
                      if (paneWorkspace().focusedPaneId !== paneId || props.id !== sessionId) {
                        panes.focus(paneId, sessionId);
                        setTimeout(() => openPathInRail(rel), 0);
                        return;
                      }
                      openPathInRail(rel);
                    }}
                    registerApi={(api) => {
                      list = api;
                    }}
                    onFocus={() => panes.focus(paneId, sessionId)}
                    onOpenChild={openChild}
                  />
                )}
                renderFocusedTranscript={() => (
                  <TranscriptView
                    paneId={paneWorkspace().focusedPaneId}
                    sessionId={displayed()?.session_id ?? props.id}
                    turns={turns()}
                    replay={replayTurns() !== undefined}
                    onScrollGate={onScrollGate}
                    workspace={() => realWorkspace(displayed()?.workspace)}
                    onOpenPath={openPathInRail}
                    ready={viewReady() && !(importing() && turns().length === 0)}
                    nav={viewReady() && replayPos() === null && !outlineIsPartial(displayed())}
                    latest={replayPos() === null}
                    generating={composer.generating()}
                    class={paneWorkspace().mode === "multiplex" ? "min-h-0" : "min-h-[30vh]"}
                    empty={
                      <Show
                        when={!lastSilentTurn()}
                        fallback={
                          <div class="flex justify-center">
                            <EmptyState
                              icon="brain"
                              title={t("run.bar.running")}
                              class="py-10"
                            />
                          </div>
                        }
                      >
                        {/* Centres optically rather than dead-centre: the
                            composer sits at the bottom, so the middle of what is
                            left reads higher than the middle of the column. */}
                        <div class="flex flex-1 items-center justify-center pb-[10vh]">
                          <SessionEmpty
                            workspace={v().workspace}
                            branch={vcs()?.branch}
                            hints={{
                              mention: opencode(),
                              command: Array.isArray(slashCommands()),
                            }}
                            onPick={(text) => {
                              composer.setDraft(text);
                              composer.focusDraft();
                            }}
                          />
                        </div>
                      </Show>
                    }
                    turnLive={turnLive}
                    childAttention={childAttention}
                    renderTurn={(turn, part) => (
                      <TurnBlock
                        turn={turn()}
                        part={part()}
                        entering={() => shown().arriving.has(turn().turn_id)}
                        live={() => turnLive(turn())}
                        tailTurn={() => turn().turn_id === turns().at(-1)?.turn_id}
                        ended={() => displayed()?.status !== "active"}
                        queued={() => queuedTurns().has(turn().turn_id)}
                        childOf={childOf}
                        onOpenChild={openChild}
                        onEdit={transcriptWritable() ? composer.editTurn : undefined}
                        onRevert={transcriptWritable() && caps()?.revert ? revertTurn : undefined}
                        onEditQueued={canWithdraw() ? composer.editQueuedTurn : undefined}
                        onCancelQueued={canWithdraw() ? composer.cancelQueuedTurn : undefined}
                        onOpenModelSettings={transcriptWritable() ? openModelSettings : undefined}
                        onCompact={
                          transcriptWritable() && composer.hasBuiltin("compact") ? compactAfterError : undefined
                        }
                        onContinue={transcriptWritable() ? continueAfterError : undefined}
                        continueDisabled={continueDisabled}
                      />
                    )}
                    api={(a) => {
                      list = a;
                    }}
                  />
                )}
              />

              <div class="relative shrink-0">
                <Show
                  when={!replaying()}
                  fallback={
                    <ReplayBar
                      block={traceBlock()}
                      hasDraft={composer.draft().trim().length > 0 || composer.attachments().length > 0}
                      liveRunning={liveSessionBusy()}
                      canStepPrev={canStepPrev()}
                      canStepNext={canStepNext()}
                      onStepPrev={() => stepTrace(-1)}
                      onStepNext={() => stepTrace(1)}
                      onReturnLive={returnToLive}
                    />
                  }
                >
                  <SessionDock
                    ref={(el) => (dockEl = el)}
                    promptsFailed={promptsFailed()}
                    onRetryPrompts={() => {
                      void refetchQuestions();
                      void refetchAsks();
                    }}
                    asks={openAsks()}
                    questions={openQuestions()}
                    from={asksFrom}
                    onRespond={(id, decision, scope) => void respond(id, decision, scope)}
                    onQuestionDone={() => {
                      refetchQuestions();
                      void refreshView();
                    }}
                    reverted={Boolean(v().revert_turn_id)}
                    onRestore={() =>
                      void unrevertSession(props.id).catch((err) =>
                        composer.setSendErr(explain(err, "error.restore")),
                      )
                    }
                    disconnected={caps()?.connected === false}
                  >
                    <SessionComposer
                      c={composer}
                      sessionId={() => props.id}
                      plan={v().plan}
                      title={v().title}
                      permission={autoAcceptToggle}
                      goal={v().goal}
                      goalMet={v().goal_met}
                      goalPaused={v().goal_paused}
                      goalBlocked={v().goal_blocked}
                      goalBlockedReason={v().goal_blocked_reason}
                      readOnly={() =>
                        v().parent_session_id
                          ? t("composer.childReadonly")
                          : v().archived
                            ? t("composer.archivedReadonly")
                            : undefined
                      }
                      background={
                        opencode()
                          ? {
                              count: dev.count,
                              commands: dev.commands,
                              open: () => openPanel("background"),
                              active: () =>
                                panelOpen() && !traceBlock() && panelTab() === "background",
                            }
                          : undefined
                      }
                      schedules={
                        schedulesEnabled()
                          ? {
                              count: () => scheduleRows().length,
                              names: () => scheduleRows().map((row) => row.name),
                              next: scheduleNext,
                              open: () => setSchedulesOpen(true),
                              active: schedulesOpen,
                            }
                          : undefined
                      }
                      onOpenMcp={opencode() ? tools.toggleMcpPanel : undefined}
                      onOpenSkills={opencode() && tools.skillsAvailable() ? tools.toggleSkillsPanel : undefined}
                      terminals={
                        terminalEnabled()
                          ? {
                              count: terminals.count,
                              details: terminals.details,
                              open: () => openPanel("plugin:terminal"),
                              active: () =>
                                panelOpen() && !traceBlock() && panelTab() === "plugin:terminal",
                            }
                          : undefined
                      }
                    />
                  </SessionDock>
                </Show>
                <Show when={replayPos() === null}>
                  <RunStatusBar status={runStatus} onJumpToInput={jumpToInput} />
                </Show>
              </div>
            </>
          )}
        </SessionViewGate>
        <Show when={terminalOn() && terminalEnabled() && !panelShowsTerminal()}>
          <TerminalPane sessionId={props.id} onEmpty={() => setTerminalOn(false)} />
        </Show>
      </div>

      <Show when={traceBlock()}>
        {(block) => (
          <TraceDrawer
            block={block()}
            parent={traceParent()}
            gapMs={traceGap()}
            onOpenChild={openChild}
            onClose={deselectTrace}
          />
        )}
      </Show>
      <SessionViewGate when={!traceBlock() && displayed()}>
        {(v) => (
          <SessionRail
            sessionId={() => props.id}
            view={v}
            opencode={opencode}
            open={panelOpen}
            tab={panelTab}
            onSelectTab={selectTab}
            onClose={closePanel}
            pathFocus={pathFocus}
            onJumpToTurn={(i) => {
              if (i >= 0) list?.jumpToIndex(i);
            }}
            onCite={composer.citeLine}
            dev={dev}
            vcs={vcs}
          />
        )}
      </SessionViewGate>
      <Show when={props.schedules}>
        {(controller) => (
          <SessionSchedules
            sessionId={() => props.id}
            controller={controller()}
            workspaces={props.scheduleWorkspaces ?? (() => [])}
            open={schedulesOpen}
            onOpenChange={setSchedulesOpen}
          />
        )}
      </Show>
    </div>
  );
}
