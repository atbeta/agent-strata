import { createEffect, createMemo, For, onCleanup, Show, createSignal } from "solid-js";
import {
  archiveSession,
  revealPath,
  removeWorktree,
  renameSession,
  type SessionRow,
  type StrataEvent,
} from "./api";
import { settled } from "./resource";
import { fleetStatus, relTime } from "./fleet";
import { t } from "./i18n";
import { displayTitle } from "./session-title";
import { Icon, type Name as IconName } from "./icons";
import { Tip } from "./tip";
import { openSessionInSplit } from "./session-chrome";
import { hostsTrafficLights, inDesktopShell, usesCustomCaption } from "./shell";
import { sessionStatus } from "./session-status";
import { explain, fadeSignal } from "./errors";
import { copyText } from "./clipboard";
import { readStoredIds, writeStoredIds } from "./stored-ids";
import { archivedDeleteWarning } from "./archived-warning";
import { deleteSession, readSessionData, type SessionData } from "./session-data-api";
import { TopLeftControls } from "./chrome";
import type { SessionListCtl, SidebarGroup } from "./use-session-list";
import { ProjectLensMenu } from "./project-lens";
import type { StatusLens } from "./project-view";
import { needsProjectView, offPageClosed, partitionWorktreeGroups } from "./project-view";
import type { ConnectionsCtl } from "./use-connections";
import { ConnectionsFooter } from "./use-connections";
import { sidebarEmptyKind } from "./connection-status";
import { everyGroupFolded, foldGroups } from "./sidebar-visibility";
import {
  clampSidebarWidth,
  readSidebarWidth,
  SIDEBAR_WIDTH_MIN,
  sidebarWidthLimit,
  writeSidebarWidth,
} from "./sidebar-width";
import type { OpenDirResult, WorkspaceCtl } from "./use-workspace";
import { createWheelSmoother, type WheelSmoother } from "./smooth-wheel";
import { SessionListItem } from "./sidebar-row";
import { ComparePick } from "./compare-pick";
import { ArchivedSection } from "./archived-section";
import { Button } from "@/components/ui/button";
import { Collapsible } from "@/components/ui/collapsible";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { RowButton } from "@/components/ui/row-button";
import { SectionHeader } from "@/components/ui/section-header";
import { EmptyState } from "@/components/ui/empty-state";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { TextField, TextFieldInput, TextFieldLabel } from "@/components/ui/text-field";
import { cn } from "./lib/utils";

/** The search field's wiring lives in App; the sidebar only draws it. */
export type SidebarSearch = {
  open: boolean;
  query: string;
  events: StrataEvent[] | undefined;
  searching: boolean;
  onOpenChange: (open: boolean) => void;
  onQuery: (q: string) => void;
  onOpenSession: (id: string) => void;
};

/**
 * A group the list does not hold. `renderGroup` draws a key `<For>` has just
 * read, and the frame between that read and the section's first run is the one
 * place the key can be missing — where the section's memo used to answer
 * `undefined` and the first read of it threw. One shared object, so a section
 * that falls back to it does not rebuild its rows around a fresh identity.
 */
const EMPTY_GROUP: SidebarGroup = { key: "", label: "", rows: [], total: 0 };
const PROJECT_FOLDS_KEY = "strata.projectFolds.v1";

/**
 * A count of the sessions that want something from the reader.
 *
 * The number comes from the whole list, not from what the list is showing: a
 * filter that happens to be on must not be able to make the answer to "is
 * anything waiting for me" read as zero. The row is that filter — it cuts the
 * list by status, and pressing it again lets the list go back to everything.
 *
 * A row with nothing behind it stays on screen and goes quiet: no number, the
 * mark in the plain grey. Once something arrives the count and the mark take
 * the status tone the fleet page uses for the same state, so "3 waiting" is
 * something seen out of the corner of an eye, not read.
 */
function StatusRow(props: {
  label: string;
  count: number;
  icon: IconName;
  /** The status colour this row speaks in when it has something to say. */
  tone: string;
  active: boolean;
  onClick: () => void;
}) {
  const live = () => props.count > 0;
  return (
    <RowButton
      class={cn(
        "h-7 items-center justify-center gap-1.5 rounded-md border px-2 text-xs",
        props.active
          ? "border-border bg-accent font-medium text-foreground hover:bg-accent"
          : live()
            ? "border-border/75 bg-secondary/45 text-foreground/90 hover:bg-secondary/75"
            : "border-border/50 bg-transparent text-muted-foreground hover:border-border/80 hover:bg-secondary/50 hover:text-foreground",
        !live() && !props.active ? "opacity-65" : "",
      )}
      aria-pressed={props.active}
      onClick={props.onClick}
    >
      <Icon
        name={props.icon}
        class={cn("size-3.5 shrink-0", live() && !props.active && props.tone)}
      />
      <span class="truncate">{props.label}</span>
      <Show when={live()}>
        <span
          class={cn(
            "shrink-0 text-2xs font-medium tabular-nums",
            props.active ? "text-foreground" : props.tone,
          )}
        >
          {props.count}
        </span>
      </Show>
    </RowButton>
  );
}

/**
 * The whole left rail: the window's own views, the project picker, the fleet
 * row, the grouped session list, and the connections
 * footer. State lives in the `list`/`ws`/`conns` hooks; this only composes
 * and wires them to rows.
 */
export function Sidebar(props: {
  list: SessionListCtl;
  ws: WorkspaceCtl;
  conns: ConnectionsCtl;
  /** The window's own switches, drawn in the corner that owns them. */
  sidebarOpen: boolean;
  onToggleSidebar: () => void;
  onOpenPalette: () => void;
  onSearchProject: (dir: string) => void;
  fleetActive: boolean;
  automationActive?: boolean;
  automationAttention?: number;
  onOpenAutomations?: () => void;
  /** Set while the usage-compare picker is open, naming the session it started from. */
  compareWith: string | undefined;
  onCompare: (id: string) => void;
  onCloseCompare: () => void;
  onPickCompare: (id: string) => void;
  activeId: () => string | undefined;
  clock: () => number;
  onOpenSession: (id: string) => void;
  onNewSession: (dir?: string, worktree?: boolean) => void;
  worktreeJob: () => { dir: string; stage: "worktree" | "session" } | undefined;
  onOpenFleet: () => void;
  /** Set briefly to aim the list at a project group — uncollapse it and
      scroll it into view, then cleared. The overview's project rows use it. */
  focusDir?: () => string | undefined;
  clearFocusDir?: () => void;
  /** Set briefly after creating a session — unfold its group and scroll the
      new row into view once it lands in the list, then cleared. */
  focusSession?: () => string | undefined;
  clearFocusSession?: () => void;
  /** Play the entrance slide when the user unfolds the sidebar (never on initial boot). */
  entering?: boolean;
}) {
  const list = () => props.list;
  /**
   * The session the reader asked to delete, and what the service says about it.
   *
   * The dialog opens on the id and title alone. Reading the facts first left the
   * window showing the bare sidebar between the menu closing and the dialog
   * fading in — a flash where the reader asked for a question, and a longer one
   * the slower the service answers. The facts arrive while it is open, and the
   * confirm button stays disabled until they do, so nothing is deleted on a
   * guess about what the delete would remove.
   */
  const [listScrolled, setListScrolled] = createSignal(false);
  const [sessionDelete, setSessionDelete] = createSignal<{ id: string; title: string; data?: SessionData }>();
  /**
   * Which delete question is the current one. A read that settles after the
   * question was cancelled, or after another question replaced it — even for
   * the same session — must neither answer nor report for that newer dialog.
   */
  let deleteAsk = 0;
  const askDeleteSession = (id: string, title: string) => {
    const ask = ++deleteAsk;
    const current = () => ask === deleteAsk && sessionDelete()?.id === id;
    setSessionDelete({ id, title });
    void readSessionData(id).then(
      (data) => {
        if (!current()) return;
        setSessionDelete((prev) => (prev?.id === id ? { ...prev, data } : prev));
      },
      (error) => {
        if (!current()) return;
        // The question cannot be answered without the facts: close it rather
        // than leave a dialog whose one button would delete blindly.
        setSessionDelete(undefined);
        list().setActionErr(explain(error, "error.sessionDelete"));
      },
    );
  };
  const cancelDeleteSession = () => {
    deleteAsk++;
    setSessionDelete(undefined);
  };
  const commitDeleteSession = () => {
    const pending = sessionDelete();
    const data = pending?.data;
    if (!pending || !data) return;
    setSessionDelete(undefined);
    void list().runDelete(pending.id, async () => {
      await deleteSession(pending.id, !data.can_delete);
    });
  };
  /** What the delete dialog says: the facts once they arrive, the wait until then. */
  const deleteDescription = () => {
    const pending = sessionDelete();
    if (!pending) return "";
    return pending.data ? archivedDeleteWarning(pending.data) : t("sidebar.session.deleteChecking");
  };

  /**
   * The counts the window's own views answer with.
   *
   * Ignore the temporary filters, but count only sessions this sidebar can show.
   */
  const counts = createMemo(() => fleetStatus(list().sidebarSessions()));
  const waitingCount = () => counts().waiting.length;
  const runningCount = () => counts().running.length;

  /** The status cut the list by; pressing the row again takes it off. */
  const toggleStatus = (status: StatusLens) => () => {
    const lens = list().lens();
    list().setStatus(lens.status === status ? "all" : status);
  };

  /**
   * Whether the rows' source colours are worth drawing: only while the list
   * holds sessions from more than one server. The local engine and records
   * from before origins were kept share the uncoloured bucket — neither draws
   * a colour, so telling them apart is not something the list can do anyway.
   * The source is the recorded origin, not the owning connection, so a sync
   * that briefly leaves a row unowned does not make the colours flicker.
   */
  const mixedSources = createMemo(() => {
    const buckets = new Set<number | undefined>();
    for (const g of list().groups()) for (const s of g.rows) buckets.add(s.source?.color);
    return buckets.size >= 2;
  });

  // Only explicit project folds persist. Lanes, days, worktrees and extra
  // pages remain local to the current mount.
  const [projectFolds, setProjectFolds] = createSignal(new Set(readStoredIds(PROJECT_FOLDS_KEY)));
  const foldProjects = (keys: string[], fold: boolean) => {
    const next = foldGroups(keys, projectFolds(), fold);
    setProjectFolds(next);
    writeStoredIds(PROJECT_FOLDS_KEY, [...next]);
  };
  const [notice, setNotice] = fadeSignal("", 3000);
  const [highlightedDir, setHighlightedDir] = fadeSignal("", 2200);
  const [justHidden, setJustHidden] = fadeSignal("", 6000);
  const copyProjectPath = async (dir: string) => {
    if (await copyText(dir)) setNotice(t("sidebar.project.copied"));
    else list().setActionErr(t("sidebar.project.copyFailed"));
  };
  const [collapsed, setCollapsed] = createSignal<Set<string>>(new Set());
  const [expanded, setExpanded] = createSignal<Set<string>>(new Set());
  /** Directories whose off-page sessions the reader has asked to see. */
  const [revealed, setRevealed] = createSignal<Set<string>>(new Set());
  /** Rows offered before a long group asks for the rest. */
  const PAGE = 10;

  let revealRaf1: number | undefined;
  let revealRaf2: number | undefined;
  let sessionRaf1: number | undefined;
  let sessionRaf2: number | undefined;
  onCleanup(() => {
    if (revealRaf1 !== undefined) cancelAnimationFrame(revealRaf1);
    if (revealRaf2 !== undefined) cancelAnimationFrame(revealRaf2);
    if (sessionRaf1 !== undefined) cancelAnimationFrame(sessionRaf1);
    if (sessionRaf2 !== undefined) cancelAnimationFrame(sessionRaf2);
  });

  const revealDirectory = (dir: string) => {
    setRevealed((s) => {
      if (s.has(dir)) return s;
      const next = new Set(s);
      next.add(dir);
      return next;
    });
    if (props.ws.worktreeOf(dir) !== undefined) setWorktreesOpen(true);
    const group = list().groups().find((g) => g.key === dir);
    if (group && (group.held ?? 0) > 0 && group.rows.length === 0) list().loadDirectory(dir);
    if (projectFolds().has(dir)) foldProjects([dir], false);
    setCollapsed((s) => foldGroups([dir], s, false));
    setHighlightedDir(dir);
    // Wait for uncollapse, view switches, or newly added rows to mount before
    // scrolling the section into view.
    if (revealRaf1 !== undefined) cancelAnimationFrame(revealRaf1);
    if (revealRaf2 !== undefined) cancelAnimationFrame(revealRaf2);
    revealRaf1 = requestAnimationFrame(() => {
      revealRaf1 = undefined;
      revealRaf2 = requestAnimationFrame(() => {
        revealRaf2 = undefined;
        const root = scroller ?? document;
        const target = [...root.querySelectorAll<HTMLElement>("[data-group]")].find(
          (el) => el.dataset.group === dir,
        );
        target?.scrollIntoView?.({ block: "center" });
      });
    });
  };

  createEffect(() => {
    const dir = props.focusDir?.();
    if (!dir) return;
    revealDirectory(dir);
    props.clearFocusDir?.();
  });

  createEffect(() => {
    const id = props.focusSession?.();
    if (!id) return;
    const group = list()
      .groups()
      .find((g) => g.rows.some((r) => r.summary.session_id === id));
    if (!group) {
      // If the session is already present in the unfiltered list, a sidebar
      // filter is hiding it; clear the stale focus request so clearing the
      // filter later does not jump unexpectedly to an old session.
      if (list().sidebarSessions().some((s) => s.summary.session_id === id)) {
        props.clearFocusSession?.();
      }
      return;
    }

    if (group.dir !== undefined && props.ws.worktreeOf(group.dir) !== undefined) {
      setWorktreesOpen(true);
    }
    setRevealed((s) => (s.has(group.key) ? s : new Set([...s, group.key])));
    if (projectFolds().has(group.key)) foldProjects([group.key], false);
    setCollapsed((s) => foldGroups([group.key], s, false));
    const idx = group.rows.findIndex((r) => r.summary.session_id === id);
    if (idx >= PAGE && !expanded().has(group.key)) {
      setExpanded((s) => new Set([...s, group.key]));
    }

    if (sessionRaf1 !== undefined) cancelAnimationFrame(sessionRaf1);
    if (sessionRaf2 !== undefined) cancelAnimationFrame(sessionRaf2);
    const locate = (attemptsLeft: number) => {
      const root = scroller ?? document;
      const row = [...root.querySelectorAll<HTMLElement>("[data-session-id]")].find(
        (el) => el.dataset.sessionId === id,
      );
      if (!row) {
        if (attemptsLeft > 0) {
          sessionRaf2 = requestAnimationFrame(() => {
            sessionRaf2 = undefined;
            locate(attemptsLeft - 1);
          });
          return;
        }
        props.clearFocusSession?.();
        return;
      }
      props.clearFocusSession?.();
      if (scroller) {
        const sRect = scroller.getBoundingClientRect();
        const rRect = row.getBoundingClientRect();
        const visible =
          sRect.height > 0 &&
          rRect.top >= sRect.top + 8 &&
          rRect.bottom <= sRect.bottom - 8;
        if (visible) return;
      }
      row.scrollIntoView?.({ block: "center" });
    };
    sessionRaf1 = requestAnimationFrame(() => {
      sessionRaf1 = undefined;
      sessionRaf2 = requestAnimationFrame(() => {
        sessionRaf2 = undefined;
        locate(3);
      });
    });
  });

  /** Pinned and waiting are lanes; projects and days are places. The label
      row and its "+" sit between them. */
  const metaGroups = () => list().groups().filter((g) => g.key.startsWith("__"));
  const sections = createMemo(() =>
    partitionWorktreeGroups(
      list().groups().filter((g) => !g.key.startsWith("__")),
      (dir) => props.ws.worktreeOf(dir) !== undefined,
    ),
  );
  const sectionGroups = () => sections().projects;
  const worktreeGroups = () => sections().worktrees;
  /** The folders the one control folds — directories, not lanes or worktrees. */
  const folderKeys = () =>
    sectionGroups()
      .filter((g) => g.dir !== undefined && !((g.held ?? 0) > 0 && g.rows.length === 0))
      .map((g) => g.key);
  const allFolded = () => everyGroupFolded(folderKeys(), projectFolds());
  const toggleAllFolds = () => {
    const fold = !allFolded();
    foldProjects(folderKeys(), fold);
  };
  const [worktreesOpen, setWorktreesOpen] = createSignal(false);
  /**
   * Sections and rows are rendered by key, not by object. `holdRows` keeps a
   * row's object only while its value is unchanged, and a running session
   * changes on every event: by object, its row — and its whole section, whose
   * rows array no longer matched — was torn down several times a second. That
   * read as flicker, and a press that went down on one node and came up on its
   * replacement never became a click, so a busy session could not be opened.
   */
  const metaKeys = () => metaGroups().map((g) => g.key);
  const sectionKeys = () => sectionGroups().map((g) => g.key);
  const worktreeKeys = () => worktreeGroups().map((g) => g.key);
  const groupsByKey = createMemo(() => new Map(list().groups().map((g) => [g.key, g])));
  /** The scrolling list, and the top group held in place while it grows. */
  let scroller: HTMLDivElement | undefined;
  let wheel: WheelSmoother | undefined;
  let scrollEndTimer: ReturnType<typeof setTimeout> | undefined;
  const markScrolling = (el: HTMLDivElement) => {
    if (!el.hasAttribute("data-scrolling")) el.setAttribute("data-scrolling", "");
    clearTimeout(scrollEndTimer);
    scrollEndTimer = setTimeout(() => {
      scrollEndTimer = undefined;
      el.removeAttribute("data-scrolling");
    }, 140);
  };
  onCleanup(() => {
    wheel?.dispose();
    clearTimeout(scrollEndTimer);
  });
  const holdPlace = (action: () => Promise<void> | void, anchorKey?: string): Promise<void> => {
    wheel?.cancel();
    const el = scroller;
    if (!el) return Promise.resolve(action()).then(() => {}, () => {});
    const groupOf = (group: HTMLElement) => group.dataset.group ?? "";
    const top = el.getBoundingClientRect().top;
    const hit = anchorKey
      ? [...el.querySelectorAll<HTMLElement>("[data-group]")].find((group) => groupOf(group) === anchorKey)
      : [...el.querySelectorAll<HTMLElement>("[data-group]")].find(
          (group) => group.getBoundingClientRect().bottom > top + 1,
        );
    const anchor = hit
      ? { key: groupOf(hit), top: hit.getBoundingClientRect().top }
      : undefined;
    const scrollTop = el.scrollTop;
    const restore = () => {
      const after =
        anchor && anchor.key !== ""
          ? [...el.querySelectorAll<HTMLElement>("[data-group]")].find(
              (group) => groupOf(group) === anchor.key,
            )
          : null;
      if (after && anchor) el.scrollTop += after.getBoundingClientRect().top - anchor.top;
      else el.scrollTop = scrollTop;
    };
    let result: Promise<void> | void;
    try {
      result = action();
    } catch (error) {
      restore();
      throw error;
    }
    if (!result || typeof (result as Promise<void>).then !== "function") {
      restore();
      return Promise.resolve();
    }
    return (result as Promise<void>)
      .catch(() => {})
      .then(
        () =>
          new Promise<void>((resolve) => {
            // Let the new rows land and lay out before reading where the
            // anchor went. A hidden window does not fire animation frames, so
            // the timer is the fallback that lets the correction still run.
            let finished = false;
            const done = () => {
              if (finished) return;
              finished = true;
              resolve();
            };
            requestAnimationFrame(done);
            setTimeout(done, 120);
          }),
      )
      .then(restore);
  };

  // Keep the exact path and Git refusal together. Only the dialog can request force.
  const [removePrompt, setRemovePrompt] = createSignal<{ dir: string; reason: "dirty" | "locked" }>();
  const [removing, setRemoving] = createSignal<string>();
  const dropWorktree = async (dir: string, force = false) => {
    if (removing()) return;
    setRemoving(dir);
    list().setActionErr("");
    try {
      const result = await removeWorktree(dir, force);
      if (result === "dirty" || result === "locked") {
        setRemovePrompt({ dir, reason: result });
      } else if (result === "busy") {
        list().setActionErr(t("worktree.inUse"));
      } else {
        props.ws.refetchWs();
        props.list.refetch();
      }
    } catch (e) {
      list().setActionErr(explain(e, "error.worktreeRemove"));
    } finally {
      setRemoving(undefined);
    }
  };

  const repoBase = (repo: string) => repo.split(/[/\\]/).filter(Boolean).at(-1) ?? repo;

  /** What the section is called: the places, or the days they are cut by. */
  const hasProjectPins = () => sectionGroups()[0]?.pinned === true;
  const firstOtherProject = createMemo(() =>
    hasProjectPins() ? sectionGroups().find((group) => !group.pinned)?.key : undefined,
  );
  const sectionLabel = () =>
    list().lens().groupBy === "day" ? t("sidebar.recent") : t("sidebar.projects");

  /**
   * A directory is a place, so opening one brings the places back into view.
   *
   * The date view cuts the list by when each session last ran: it has no group
   * for a folder and no per-project "+" to start work from, so a directory
   * added there had nowhere to appear and the button read as doing nothing.
   * Done once here rather than at each call site, so the typed path and the
   * native picker cannot drift apart.
   */
  const knownProjectDirs = () => {
    const dirs = new Set<string>();
    for (const g of list().groups()) if (g.dir) dirs.add(g.dir);
    for (const s of list().sessions()) {
      const ws = list().sessionWorkspace?.(s);
      if (ws) dirs.add(ws);
    }
    return dirs;
  };

  /**
   * A directory is a place, so opening one brings the places back into view,
   * clears any filter hiding it, scrolls to it, spotlights it, and tells the
   * reader whether it was added, restored, or already present.
   *
   * Done once here rather than at each call site, so the typed path and the
   * native picker cannot drift apart.
   */
  const afterOpeningDirectory = (result: OpenDirResult) => {
    if (needsProjectView(list().lens())) list().setGroupBy("project");
    // A directory the reader explicitly opened must actually become visible.
    if (!list().groups().some((g) => g.key === result.dir)) {
      const lens = list().lens();
      if (lens.hideEmpty) list().setHideEmpty?.(false);
      if (lens.query.trim()) list().setQuery?.("");
      if (lens.status !== "all") list().setStatus?.("all");
      if (lens.period !== "all") list().setPeriod?.("all");
      if (lens.type !== "") list().setType?.("");
    }
    revealDirectory(result.dir);
    const name = repoBase(result.dir);
    const key =
      result.status === "added"
        ? "sidebar.project.didAdd"
        : result.status === "restored"
          ? "sidebar.project.didRestore"
          : "sidebar.project.alreadyListed";
    setNotice(t(key, { name }));
  };

  const renderGroup = (key: string) => {
    // The last known shape outlives the key by the frame `<For>` takes to
    // dispose a section that just left. A key that was never in the list at
    // all gets an empty shape instead of `undefined`: `prev` is `undefined` on
    // a first run, and the first `group().rows` then threw — inside the
    // `<For>`'s own pass, which discards the rest of the update batch and
    // leaves every binding queued behind it dead for good. Nothing draws from
    // the empty shape; the `<For>` disposes the section on the same pass.
    const group = createMemo<SidebarGroup>((prev) => groupsByKey().get(key) ?? prev ?? EMPTY_GROUP);
    const [menuOpen, setMenuOpen] = createSignal(false);
    let searchRequested = false;
    const afterMenuClose = () => {
      if (!searchRequested) return;
      searchRequested = false;
      queueMicrotask(() => props.onSearchProject(key));
    };
    const byId = createMemo(() => new Map(group().rows.map((s) => [s.summary.session_id, s])));
    const rowIds = () =>
      (expanded().has(key) ? group().rows : group().rows.slice(0, PAGE)).map(
        (s) => s.summary.session_id,
      );
    // The label stays the worktree's slug — its own name; what it cannot say
    // is which repo it answers to, so the hint names that repo.
    const wt = () => props.ws.worktreeOf(group().dir);
    const project = () => group().dir !== undefined && !wt();
    const folded = () => (project() ? projectFolds() : collapsed()).has(key);
    const open = () =>
      !folded() && !offPageClosed(group().held, group().rows.length, revealed().has(key));
    const setFolded = (fold: boolean) => {
      if (project()) foldProjects([key], fold);
      else setCollapsed((s) => foldGroups([key], s, fold));
    };
    /** the hover-revealed buttons share one look: quiet until the section is hovered */
    const ghost = (extra?: string) =>
      cn(
        "sidebar-section-action size-4 shrink-0 text-faint-foreground opacity-0 transition-opacity",
        menuOpen() && "opacity-100",
        "group-hover/section:opacity-100 focus-visible:opacity-100 hover:text-foreground",
        extra,
      );
    /** Directory roots the tally still knows that the list has not loaded. */
    const olderCount = () =>
      Math.max(0, (group().count ?? 0) - (group().loaded ?? group().total));
    const dirLoading = () =>
      group().dir !== undefined && (list().dirLoading?.(group().dir) ?? false);
    const unloadedOlder = () =>
      group().dir !== undefined && !list().dirLoaded(group().dir) ? olderCount() : 0;
    const sessionFiltered = () => {
      const l = list().lens();
      if (l.status !== "all" || l.period !== "all" || l.type !== "") return true;
      const q = l.query.trim().toLowerCase();
      if (!q) return false;
      const label = group().label.toLowerCase();
      const path = (group().title ?? "").toLowerCase();
      return !label.includes(q) && !path.includes(q);
    };
    const headerCount = () => {
      if (group().dir === undefined) return group().rows.length;
      if (group().rows.length === 0) return group().held;
      return sessionFiltered() ? group().rows.length : group().rows.length + unloadedOlder();
    };
    const moreFooter = () => {
      const hidden = expanded().has(key) ? 0 : Math.max(0, group().rows.length - PAGE);
      const older = !sessionFiltered() ? unloadedOlder() : 0;
      return hidden + older > 0 ? { hidden, older } : undefined;
    };
    const highlighted = () => highlightedDir() === key;
    const removableBookmark = () =>
      !wt() &&
      group().total === 0 &&
      !group().held &&
      group().dir !== undefined &&
      props.ws.isBookmark(group().dir!);
    return (
      <section
        data-group={key}
        data-highlighted={highlighted() ? "" : undefined}
        data-open-project={group().dir !== undefined && open() && group().rows.length > 0 ? "" : undefined}
        class="group/section"
      >
        <SectionHeader
          label={group().label}
          count={headerCount()}
          class={highlighted() ? "bg-accent ring-1 ring-inset ring-ring/50" : undefined}
          hint={wt() ? repoBase(wt()!.repo) : group().hint}
          title={
            wt()
              ? t("worktree.title", {
                  repo: repoBase(wt()!.repo),
                  branch: wt()!.branch ?? "—",
                })
              : group().title
          }
          icon={
            group().dir !== undefined
              ? wt()
                ? "branch"
                : open()
                  ? "folder-open"
                  : "folder"
              : undefined
          }
          pinnedLabel={group().pinned ? t("sidebar.project.pinned") : undefined}
          chevron={group().dir === undefined}
          lane={group().key === "__pinned__"}
          open={open()}
          onToggle={() => {
            void holdPlace(() => {
              if (offPageClosed(group().held, group().rows.length, revealed().has(key))) {
                setRevealed((s) => {
                  if (s.has(key)) return s;
                  const next = new Set(s);
                  next.add(key);
                  return next;
                });
                setFolded(false);
                const dir = group().dir;
                return dir ? list().loadDirectory(dir) : undefined;
              }
              setFolded(!folded());
            }, key);
          }}
          action={
            group().dir !== undefined ? (
              <div class="flex items-center gap-1.5">
                {/* Revealed on section hover, the same for every project. A
                    rail of always-on glyphs was noise, and empty projects kept
                    theirs visible anyway — two behaviours in one list. The
                    sidebar's own new-chat entry keeps the empty case
                    discoverable. */}
                <Show when={wt()}>
                  <Tip label={t("action.removeWorktree")} disabled={Boolean(removePrompt()) || Boolean(removing())}>
                    <Button
                      variant="quiet"
                      size="icon-2xs"
                      class={ghost("hover:text-destructive")}
                      disabled={Boolean(removing())}
                      aria-label={t("action.removeWorktree")}
                      onClick={() => void dropWorktree(group().dir!)}
                    >
                      <Icon name="x" class="size-2.5" />
                    </Button>
                  </Tip>
                </Show>
                {/* A hand-opened place with no sessions is a bookmark, not a
                    project: taking it off the list lives in the project menu
                    beside every other low-frequency project action, keeping
                    every project row to the same two hover controls (`···` and `+`). */}
                <Show when={!wt()}>
                  <DropdownMenu placement="bottom-end" open={menuOpen()} onOpenChange={setMenuOpen}>
                    <DropdownMenuTrigger
                      variant="quiet"
                      size="icon-2xs"
                      class={ghost()}
                      aria-label={t("sidebar.project.actions")}
                    >
                      <Icon name="more" class="size-3.5" />
                    </DropdownMenuTrigger>
                    <DropdownMenuContent class="min-w-60" onCloseAutoFocus={afterMenuClose}>
                      <DropdownMenuItem onSelect={() => props.ws.toggleProjectPin(group().dir!)}>
                        <Icon name={group().pinned ? "unpin" : "pin"} class="size-3.5" />
                        {t(group().pinned ? "sidebar.project.unpin" : "sidebar.project.pin")}
                      </DropdownMenuItem>
                      <DropdownMenuItem onSelect={() => { searchRequested = true; }}>
                        <Icon name="search" class="size-3.5" />
                        {t("sidebar.project.search")}
                      </DropdownMenuItem>
                      <Show when={props.ws.repoOf(group().dir) !== undefined}>
                        <DropdownMenuItem
                          disabled={props.worktreeJob() !== undefined}
                          onSelect={() => props.onNewSession(group().dir, true)}
                        >
                          <Icon
                            name={props.worktreeJob()?.dir === group().dir ? "loading" : "branch"}
                            class={cn("size-3.5", props.worktreeJob()?.dir === group().dir && "animate-pulse")}
                          />
                          {t("action.newWorktreeSession")}
                        </DropdownMenuItem>
                      </Show>
                      <DropdownMenuSeparator />
                      <DropdownMenuItem onSelect={() => void copyProjectPath(key)}>
                        <Icon name="copy" class="size-3.5" />
                        {t("sidebar.project.copy")}
                      </DropdownMenuItem>
                      <Show when={inDesktopShell()}>
                        <DropdownMenuItem
                          onSelect={() => void revealPath(key).catch((err) => list().setActionErr(explain(err, "error.path")))}
                        >
                          <Icon name="folder-open" class="size-3.5" />
                          {t("sidebar.project.reveal")}
                        </DropdownMenuItem>
                      </Show>
                      <DropdownMenuSeparator />
                      <Show
                        when={removableBookmark()}
                        fallback={
                          <DropdownMenuItem onSelect={() => {
                            setJustHidden(key);
                            props.ws.setProjectHidden(key, true);
                          }}>
                            <Icon name="eye-off" class="size-3.5" />
                            {t("sidebar.project.hide")}
                          </DropdownMenuItem>
                        }
                      >
                        <DropdownMenuItem onSelect={() => props.ws.removeDir(group().dir!)}>
                          <Icon name="x" class="size-3.5" />
                          {t("sidebar.project.removeFromList")}
                        </DropdownMenuItem>
                      </Show>
                    </DropdownMenuContent>
                  </DropdownMenu>
                </Show>
                <Tip label={t("action.newSession")}>
                  <Button
                    variant="quiet"
                    size="icon-2xs"
                    class={ghost(highlighted() ? "opacity-100 text-foreground" : undefined)}
                    aria-label={t("action.newSession")}
                    onClick={() => props.onNewSession(group().dir)}
                  >
                    <Icon name="plus" class="size-3.5" />
                  </Button>
                </Tip>
              </div>
            ) : undefined
          }
        />
        <Collapsible open={open()}>
          <For each={rowIds()}>
            {(id) => {
              // A row the group does not hold has nothing to draw. `prev!`
              // used to answer `undefined` on a first run, and the first
              // `s().title` threw — inside the `<For>`'s own pass, which costs
              // the list its reconciliation and every binding queued behind it
              // its next run. Skipping the row says the true thing; the
              // `<For>` disposes it on the same pass anyway.
              const s = createMemo<SessionRow | undefined>((prev) => byId().get(id) ?? prev);
              return (
                <Show when={s()}>
                  {(row) => (
                    <SessionListItem
                      id={id}
                      title={displayTitle(row().title ?? row().summary.title) ?? t("common.untitled")}
                      active={props.activeId() === id}
                      status={sessionStatus(row())}
                      time={relTime(row().summary.last_ts, props.clock())}
                      onOpen={() => props.onOpenSession(id)}
                      onRename={(title) => list().runAction(id, () => renameSession(id, title), false)}
                      onArchive={() => list().runAction(id, () => archiveSession(id), true)}
                      onDelete={() =>
                        askDeleteSession(
                          id,
                          displayTitle(row().title ?? row().summary.title) ?? t("common.untitled"),
                        )
                      }
                      deleting={list().isDeleting(id)}
                      pinned={list().pins().includes(id)}
                      onTogglePin={() => list().togglePinned(id)}
                      onCompare={
                        list().sessions().length >= 2 ? () => props.onCompare(id) : undefined
                      }
                      onSplitOpen={() => openSessionInSplit(id, "row")}
                      source={row().source}
                      showSource={mixedSources()}
                      shell={row().shell}
                    />
                  )}
                </Show>
              );
            }}
          </For>
          <Show when={dirLoading()}>
            <div
              role="status"
              aria-live="polite"
              class="flex h-6 items-center gap-2 px-2 text-2xs text-faint-foreground"
            >
              <span class="flex size-3.5 shrink-0 items-center justify-center" aria-hidden="true">
                <Icon name="loading" class="size-3 motion-safe:animate-spin" />
              </span>
              <span class="truncate">{t("sidebar.group.loading")}</span>
            </div>
          </Show>
          <Show when={!dirLoading() ? moreFooter() : undefined}>
            {(more) => (
              <RowButton
                class="h-6 py-0 text-2xs text-faint-foreground hover:bg-secondary/50 hover:text-foreground"
                onClick={() =>
                  void holdPlace(() => {
                    const older = more().older;
                    const dir = group().dir;
                    setExpanded((s) => {
                      if (s.has(key)) return s;
                      const next = new Set(s);
                      next.add(key);
                      return next;
                    });
                    if (older > 0 && dir) return list().loadDirectory(dir);
                  }, key)
                }
              >
                <span class="flex size-3.5 shrink-0 items-center justify-center" aria-hidden="true">
                  <Icon name="more" class="size-3 opacity-75" />
                </span>
                <span class="truncate">
                  {t("sidebar.group.more", { n: more().hidden + more().older })}
                </span>
              </RowButton>
            )}
          </Show>
          <Show when={!dirLoading() && !moreFooter() && expanded().has(key) && group().rows.length > PAGE}>
            <RowButton
              class="h-6 py-0 text-2xs text-faint-foreground hover:bg-secondary/50 hover:text-foreground"
              onClick={() =>
                void holdPlace(() => {
                  setExpanded((s) => {
                    if (!s.has(key)) return s;
                    const next = new Set(s);
                    next.delete(key);
                    return next;
                  });
                }, key)
              }
            >
              <span class="flex size-3.5 shrink-0 items-center justify-center" aria-hidden="true">
                <Icon name="chevron" class="size-2.5 rotate-180 opacity-75" />
              </span>
              <span class="truncate">{t("sidebar.group.less")}</span>
            </RowButton>
          </Show>
          <Show
            when={
              !dirLoading() &&
              group().dir !== undefined &&
              list().dirLoaded(group().dir) &&
              olderCount() > 0
            }
          >
            <p class="flex items-center gap-2 px-2 py-1 text-2xs text-faint-foreground">
              <span class="size-3.5 shrink-0" aria-hidden="true" />
              <span>{t("sidebar.project.loadCapped")}</span>
            </p>
          </Show>
        </Collapsible>
      </section>
    );
  };

  let observer: ResizeObserver | undefined;
  let container: HTMLElement | undefined;
  const [availableWidth, setAvailableWidth] = createSignal(window.innerWidth);
  const [preferredWidth, setPreferredWidth] = createSignal(readSidebarWidth(window.innerWidth));
  const sidebarWidth = createMemo(() => clampSidebarWidth(preferredWidth(), availableWidth()));
  const measure = () => setAvailableWidth(container?.clientWidth || window.innerWidth);
  const bindSidebar = (el: HTMLElement) => {
    container = el.parentElement ?? undefined;
    if (!container) return;
    measure();
    observer?.disconnect();
    observer = new ResizeObserver(measure);
    observer.observe(container);
  };
  window.addEventListener("resize", measure);
  onCleanup(() => {
    observer?.disconnect();
    window.removeEventListener("resize", measure);
  });
  const resizeSidebar = (px: number, remember: boolean) => {
    setPreferredWidth(px);
    if (remember) writeSidebarWidth(sidebarWidth());
  };
  const startSidebarDrag = (e: PointerEvent & { currentTarget: HTMLDivElement }) => {
    e.preventDefault();
    const handle = e.currentTarget;
    const from = e.clientX;
    const was = sidebarWidth();
    handle.setPointerCapture(e.pointerId);
    const move = (ev: PointerEvent) => resizeSidebar(was + (ev.clientX - from), false);
    const done = () => {
      handle.removeEventListener("pointermove", move);
      handle.removeEventListener("pointerup", done);
      handle.removeEventListener("pointercancel", done);
      writeSidebarWidth(sidebarWidth());
    };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", done);
    handle.addEventListener("pointercancel", done);
  };

  return (
    <aside
      ref={bindSidebar}
      class={cn(
        "relative flex shrink-0 flex-col border-r border-border bg-sidebar",
        props.entering && "sidebar-in",
      )}
      style={{ width: `${sidebarWidth()}px` }}
    >
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label={t("sidebar.resize")}
        aria-valuemin={SIDEBAR_WIDTH_MIN}
        aria-valuemax={sidebarWidthLimit(availableWidth())}
        aria-valuenow={sidebarWidth()}
        tabindex={0}
        class="absolute inset-y-0 -right-1 z-20 w-2 cursor-col-resize outline-none focus-visible:bg-ring/40"
        onPointerDown={startSidebarDrag}
        onKeyDown={(e) => {
          const step = e.shiftKey ? 48 : 16;
          if (e.key === "ArrowLeft") resizeSidebar(sidebarWidth() - step, true);
          else if (e.key === "ArrowRight") resizeSidebar(sidebarWidth() + step, true);
          else return;
          e.preventDefault();
        }}
      />
      {/* The window's top-left corner. macOS hides its title bar and paints
          the traffic lights over the webview's top-left, so this band keeps
          their space clear and puts the window's switches beside them; on the
          shells that draw no caption of their own the band is where those
          switches live. Windows draws its own caption strip above this column
          and keeps them there. */}
      <Show when={!usesCustomCaption()}>
        <div
          class={cn(
            "flex h-9 shrink-0 items-center gap-0.5 select-none",
            hostsTrafficLights() ? "pl-[76px]" : "pl-2",
          )}
          data-tauri-drag-region={inDesktopShell() ? "" : undefined}
        >
          <TopLeftControls
            sidebarOpen={props.sidebarOpen}
            onToggleSidebar={props.onToggleSidebar}
            onOpenPalette={props.onOpenPalette}
          />
        </div>
      </Show>
      {/* The window's primary destinations and new-session entry. All rows share
          one full width so selection pills never form a jagged right edge, and
          list filters sit below the divider beside the list they cut. */}
      <nav class="flex flex-col gap-0.5 border-b border-border px-1.5 pt-2 pb-2">
        <RowButton
          class="mb-1.5 h-8 items-center gap-2 border border-border/65 bg-secondary/50 px-2 font-medium text-foreground hover:bg-secondary/85"
          onClick={() => props.onNewSession()}
        >
          <Icon name="plus" class="size-3.5 shrink-0 text-muted-foreground" />
          <span class="truncate">{t("action.newSession")}</span>
        </RowButton>
        <RowButton
          class={cn(
            "h-8 items-center gap-2 px-2",
            props.fleetActive
              ? "bg-accent text-foreground hover:bg-accent"
              : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
          )}
          aria-current={props.fleetActive ? "page" : undefined}
          onClick={() => props.onOpenFleet()}
        >
          <Icon
            name="overview"
            class={`size-3.5 shrink-0 ${props.fleetActive ? "text-foreground" : "text-faint-foreground"}`}
          />
          <span class="truncate">{t("fleet.nav")}</span>
        </RowButton>
        <RowButton
          class={cn(
            "h-8 items-center gap-2 px-2",
            props.automationActive
              ? "bg-accent text-foreground hover:bg-accent"
              : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
          )}
          aria-current={props.automationActive ? "page" : undefined}
          onClick={() => props.onOpenAutomations?.()}
        >
          <Icon
            name="clock"
            class={`size-3.5 shrink-0 ${props.automationActive ? "text-foreground" : "text-faint-foreground"}`}
          />
          <span class="truncate">{t("automation.nav")}</span>
          <Show when={(props.automationAttention ?? 0) > 0}>
            <span class="ml-auto shrink-0 text-2xs tabular-nums text-status-error">
              {props.automationAttention}
            </span>
          </Show>
        </RowButton>
      </nav>
      <div class="grid grid-cols-2 gap-1.5 px-2 pt-2 pb-0.5">
        <StatusRow
          label={t("sidebar.status.waiting")}
          count={waitingCount()}
          icon="bell"
          tone="text-event-permission"
          active={list().lens().status === "waiting"}
          onClick={toggleStatus("waiting")}
        />
        <StatusRow
          label={t("sidebar.status.running")}
          count={runningCount()}
          icon="activity"
          tone="text-status-active"
          active={list().lens().status === "busy"}
          onClick={toggleStatus("busy")}
        />
      </div>
      <Show when={props.worktreeJob()}>
        {(job) => (
          <p role="status" class="flex items-center gap-1.5 px-3 pb-1.5 text-2xs text-muted-foreground">
            <Icon name="loading" class="size-3 shrink-0 animate-pulse text-syntax-function" />
            {t(job().stage === "worktree" ? "worktree.creating" : "worktree.creatingSession")}
          </p>
        )}
      </Show>
      <Show when={removing()}>
        <p role="status" class="flex items-center gap-1.5 px-3 pb-1.5 text-2xs text-muted-foreground">
          <Icon name="loading" class="size-3 shrink-0 animate-pulse text-syntax-function" />
          {t("worktree.removing")}
        </p>
      </Show>
      <div class="relative flex min-h-0 flex-1 flex-col">
        <div
          ref={(el) => {
            scroller = el;
            wheel?.dispose();
            wheel = createWheelSmoother(el);
          }}
          data-sidebar-scroll=""
          class="min-h-0 flex-1 overflow-y-auto overscroll-contain px-1.5 pb-5 pt-1"
          onScroll={(e) => {
            const el = e.currentTarget;
            setListScrolled(el.scrollTop > 2);
            markScrolling(el);
          }}
        >
        <For each={metaKeys()}>{renderGroup}</For>
        <Show when={metaKeys().length > 0}>
          <div data-lane-divider="" aria-hidden="true" class="mx-2 mt-2 border-t border-border/70" />
        </Show>
        {/* The label of the list below, and the tools that decide what the
            list shows. They stay in sight: a control that hides until it is
            hunted for is a control the reader has to find, and a filter that
            is already on has nothing to announce. They are quiet instead —
            muted icons beside a muted label read as a caption, where a filled
            row of buttons would read as a toolbar. */}
        <div class="mb-0.5 flex items-center justify-between px-2 pb-0.5 pt-2.5">
          <span class="text-xs font-medium text-muted-foreground">{sectionLabel()}</span>
          <div class="flex items-center gap-0.5">
            {/* Fold every project, and unfold them again. A run of open
                folders, most of them empty, is the list the reader cannot
                scan; one control puts them all back to rows, and once they
                are rows it is the way out. Days are not folders, so the
                control stays off that cut of the list. */}
            <Show when={sectionGroups().some((g) => g.dir !== undefined)}>
              {/* One control for the whole run: it folds every folder, and
                  once they are all folded it is the way back — the label and
                  the arrow turn around with the list, so the reader never has
                  to hunt for a second control that only appears afterwards. */}
              <Tip
                label={
                  allFolded()
                    ? t("sidebar.project.expandAll")
                    : t("sidebar.project.collapseAll")
                }
              >
                <Button
                  variant="icon"
                  size="icon-2xs"
                  class="text-faint-foreground"
                  aria-label={
                    allFolded()
                      ? t("sidebar.project.expandAll")
                      : t("sidebar.project.collapseAll")
                  }
                  onClick={toggleAllFolds}
                >
                  <Icon name={allFolded() ? "expand-all" : "collapse-all"} class="size-3.5" />
                </Button>
              </Tip>
            </Show>
            {/* The lens on this section, and the directory that adds to it.
                Separate view controls from the add-folder action with a quiet rule. */}
            <ProjectLensMenu list={props.list} ws={props.ws} />
            <span aria-hidden="true" class="mx-0.5 h-3 w-px shrink-0 bg-border/75" />
            {/* Open a directory that has no sessions yet — the one place a
              project the list does not already know can enter it. In the
              desktop shell the button goes straight to the native picker; a
              browser tab can't reach it, so it falls back to a typed path. */}
            <Show
              when={inDesktopShell()}
              fallback={
                <DropdownMenu
                  open={props.ws.dirOpen()}
                  onOpenChange={props.ws.setDirOpen}
                  gutter={4}
                  placement="bottom-end"
                >
                  <Tip label={t("sidebar.project.openDirectory")}>
                    <DropdownMenuTrigger
                      variant="icon"
                      size="icon-2xs"
                      class="text-faint-foreground hover:bg-accent"
                      aria-label={t("sidebar.project.openDirectory")}
                    >
                      <Icon name="folder-plus" class="size-3.5" />
                    </DropdownMenuTrigger>
                  </Tip>
                  <DropdownMenuContent class="w-[276px]">
                    <form
                      class="px-2 py-1.5"
                      onSubmit={(e) => {
                        e.preventDefault();
                        // Only a directory that was actually taken changes what
                        // the list is showing; an empty draft adds nothing.
                        const result = props.ws.openDir(props.ws.dirDraft(), knownProjectDirs());
                        if (result) afterOpeningDirectory(result);
                      }}
                      onPointerDown={(e) => e.stopPropagation()}
                    >
                      <TextField>
                        <TextFieldLabel class="text-2xs font-medium text-muted-foreground">
                          {t("sidebar.project.openDirectory")}
                        </TextFieldLabel>
                        <TextFieldInput
                          size="sm"
                          mono
                          value={props.ws.dirDraft()}
                          onInput={(e) => props.ws.setDirDraft(e.currentTarget.value)}
                          class="bg-background text-2xs"
                          placeholder="/path/to/project"
                          onKeyDown={(e) => e.stopPropagation()}
                        />
                      </TextField>
                    </form>
                  </DropdownMenuContent>
                </DropdownMenu>
              }
            >
              <Tip label={t("sidebar.project.openDirectory")}>
                <Button
                  variant="icon"
                  size="icon-2xs"
                  class="text-faint-foreground"
                  onClick={() => {
                    void props.ws.pickDir(knownProjectDirs()).then((result) => {
                      // A cancelled picker resolves with nothing; switching the
                      // view for it would be the button acting on a no-op.
                      if (result) afterOpeningDirectory(result);
                    });
                  }}
                >
                  <Icon name="folder-plus" class="size-3.5" />
                </Button>
              </Tip>
            </Show>
          </div>
        </div>
        <Show
          when={sectionGroups().length + worktreeGroups().length > 0}
          fallback={
            <Show
              when={list().lensActive()}
              fallback={
                <Show when={metaGroups().length === 0}>
                  {(() => {
                    const kind = sidebarEmptyKind({
                      phase: props.conns.phase(),
                      listSettled: settled(list().data) !== undefined,
                      listError: Boolean(list().data.error),
                    });
                    if (kind === "hidden") return null;
                    const danger = kind === "listError" || kind === "failed" || kind === "unreachable";
                    const title =
                      kind === "listError"
                        ? explain(list().data.error, "error.sessionList")
                        : kind === "connecting"
                          ? t("sidebar.backend.connecting")
                          : kind === "failed"
                            ? t("sidebar.backend.failed")
                            : kind === "missing"
                              ? t("sidebar.backend.missing")
                              : kind === "unreachable"
                                ? t("error.serviceUnreachable")
                                : kind === "needBackend"
                                  ? t("sidebar.empty.needBackend")
                          : props.ws.hiddenDirs().size > 0
                            ? t("sidebar.project.hiddenEmpty")
                            : t("sidebar.empty.none");
                    return (
                      <EmptyState
                        icon={danger ? "alert" : kind === "connecting" ? "plug" : "list"}
                        tone={danger ? "danger" : "neutral"}
                        class="px-4 py-10"
                        title={title}
                        action={
                          kind === "none" && !props.fleetActive ? (
                            <Button size="sm" variant="quiet" onClick={() => props.onNewSession()}>
                              {t("action.newSession")}
                            </Button>
                          ) : undefined
                        }
                      />
                    );
                  })()}
                </Show>
              }
            >
              {/* The projects are there; the lens is what is not letting them
                  through. Saying "no sessions" here would be a lie about the
                  list, so the sentence names the lens and offers the way out.
                  With lanes above it, the sentence stays quiet — the lanes
                  are the list, and this is only a note under them. */}
              <EmptyState
                icon={metaGroups().length > 0 ? undefined : "sliders"}
                layout={metaGroups().length > 0 ? "inline" : "panel"}
                tone="neutral"
                class={metaGroups().length > 0 ? "px-2 py-3" : "px-4 py-10"}
                title={
                  list().lens().groupBy === "day"
                    ? t("sidebar.recent.empty")
                    : t("sidebar.project.filter.noMatch")
                }
                action={
                  <Button size="sm" variant="quiet" onClick={() => list().clearLens()}>
                    {t("sidebar.project.filter.reset")}
                  </Button>
                }
              />
            </Show>
          }
        >
          {/* Keep one keyed list so moving a project across the divider
              preserves its rows, including any inline editor. */}
          <For each={sectionKeys()}>
            {(key) => (
              <>
                <Show when={key === firstOtherProject()}>
                  <div
                    data-pin-divider=""
                    aria-hidden="true"
                    class="mx-2 my-1.5 border-t border-border/60"
                  />
                </Show>
                {renderGroup(key)}
              </>
            )}
          </For>
          <Show when={list().scopeCapped()}>
            <p class="px-2 pb-1 pt-2 text-2xs text-faint-foreground">
              {t("sidebar.project.scopeCapped")}
            </p>
          </Show>
          <Show when={worktreeKeys().length > 0}>
            <div class="mt-2 border-t border-border pt-1">
              <RowButton
                class="h-8 items-center gap-2 px-2 text-muted-foreground hover:bg-secondary/60 hover:text-foreground"
                aria-expanded={worktreesOpen()}
                onClick={() => setWorktreesOpen((open) => !open)}
              >
                <Icon name="branch" class="size-3.5 shrink-0" />
                <span class="min-w-0 flex-1 truncate text-left text-xs">{t("worktree.section")}</span>
                <span class="shrink-0 text-2xs tabular-nums">
                  {worktreeGroups().length}
                </span>
                <Icon
                  name="chevron"
                  class={cn("size-3 shrink-0 transition-transform", !worktreesOpen() && "-rotate-90")}
                />
              </RowButton>
              <Collapsible open={worktreesOpen()}>
                <div class="pl-1">
                  <For each={worktreeKeys()}>{renderGroup}</For>
                </div>
              </Collapsible>
            </div>
          </Show>
        </Show>
        </div>
        {/* Static gradient overlays rather than CSS mask-image on the scroller
            so WebKit never re-composites the whole sidebar list while scrolling. */}
        <div
          aria-hidden="true"
          class={cn(
            "pointer-events-none absolute inset-x-0 top-0 h-6 bg-gradient-to-b from-sidebar via-sidebar/75 to-transparent transition-opacity duration-150",
            listScrolled() ? "opacity-100" : "opacity-0",
          )}
        />
        <div
          aria-hidden="true"
          class="pointer-events-none absolute inset-x-0 bottom-0 h-6 bg-gradient-to-t from-sidebar via-sidebar/75 to-transparent"
        />
      </div>
      {/* The archive has a fixed place at the foot of the rail. Inside the
          list it sank below every project and every session the reader had,
          and the only way back to it was to scroll to the very end. A place
          you have to look for is not a place. */}
      <Show when={notice()}>
        <p role="status" class="mx-3 mb-2 text-xs text-muted-foreground">{notice()}</p>
      </Show>
      <Show when={justHidden() && props.ws.hiddenDirs().has(justHidden())}>
        <div role="status" class="mx-3 mb-2 flex items-center gap-2 text-xs text-muted-foreground">
          <span class="flex-1 truncate" title={justHidden()}>
            {t("sidebar.project.didHide", { name: repoBase(justHidden()) })}
          </span>
          <Button size="xs" variant="quiet" onClick={() => {
            props.ws.setProjectHidden(justHidden(), false);
            setJustHidden("");
          }}>
            {t("sidebar.project.undo")}
          </Button>
        </div>
      </Show>
      <SessionActionAlert list={props.list} />
      <ArchivedSection list={props.list} now={props.clock} onOpen={props.onOpenSession} />
      <ConnectionsFooter conns={props.conns} />
      <ComparePick
        anchorId={props.compareWith}
        sessions={list().sessions()}
        onClose={() => props.onCloseCompare()}
        onPick={(id) => props.onPickCompare(id)}
      />
      <ConfirmDialog
        open={removePrompt() !== undefined}
        title={t("worktree.removeTitle")}
        description={t(removePrompt()?.reason === "locked" ? "worktree.locked" : "worktree.dirty", {
          dir: removePrompt()?.dir ?? "",
        })}
        confirmLabel={t(removePrompt()?.reason === "locked" ? "worktree.force" : "worktree.discard")}
        cancelLabel={t("confirm.cancel")}
        onConfirm={() => {
          const target = removePrompt();
          setRemovePrompt(undefined);
          if (target) void dropWorktree(target.dir, true);
        }}
        onCancel={() => setRemovePrompt(undefined)}
      />
      <ConfirmDialog
        open={sessionDelete() !== undefined}
        title={t("sidebar.session.deleteTitle", { name: sessionDelete()?.title ?? "" })}
        description={deleteDescription()}
        confirmLabel={
          sessionDelete()?.data?.can_delete === false
            ? t("sidebar.archived.localConfirm")
            : t("sidebar.archived.confirm")
        }
        confirmDisabled={sessionDelete()?.data === undefined}
        cancelLabel={t("confirm.cancel")}
        onConfirm={commitDeleteSession}
        onCancel={cancelDeleteSession}
      />
    </aside>
  );
}

/** Keep session actions out of the composer, including when the rail is folded. */
export function SessionActionAlert(props: {
  list: Pick<SessionListCtl, "actionErr" | "setActionErr">;
  floating?: boolean;
}) {
  return (
    <Show when={props.list.actionErr()}>
      <div
        role="alert"
        class={cn(
          "surface-popover fade-in flex items-start gap-1.5 rounded-xl bg-popover py-2 pl-2.5 pr-1.5",
          props.floating
            ? "fixed left-14 top-20 z-40 w-80 max-w-[calc(100%-4.5rem)]"
            : "mx-1.5 mb-2 shrink-0",
        )}
      >
        <Icon name="alert" class="mt-1 size-3.5 shrink-0 text-destructive" />
        <p class="max-h-[25vh] min-w-0 flex-1 select-text overflow-y-auto overscroll-contain py-0.5 text-xs leading-5 text-foreground [overflow-wrap:anywhere]">
          {props.list.actionErr()}
        </p>
        <Button
          type="button"
          variant="icon"
          size="icon-xs"
          class="shrink-0"
          aria-label={t("action.dismiss")}
          onClick={() => props.list.setActionErr("")}
        >
          <Icon name="x" class="size-3.5" />
        </Button>
      </div>
    </Show>
  );
}
