import type { ArchiveSummaryPage } from "@agent-strata/api";
import { createEffect, createMemo, createResource, createSignal, untrack } from "solid-js";
import {
  getJson,
  getJsonWhenUp,
  realWorkspace,
  type SessionRow,
  type SessionsResponse,
} from "./api";
import { settled } from "./resource";
import { holdRows, sameValue } from "./session-rows";
import { projectName, dayKey } from "./fleet";
import { readPins, togglePin, writePins } from "./pins";
import {
  dayLabel,
  groupVisible,
  heldSessions,
  lensActive,
  lensCount,
  lensTypes,
  NO_LENS,
  readLens,
  sessionVisible,
  writeLens,
  type GroupBy,
  type LensSession,
  type PeriodLens,
  type ProjectLens,
  type ScopeLens,
  type StatusLens,
} from "./project-view";
import { t } from "./i18n";
import { explain, fadeSignal } from "./errors";
import { displayTitle } from "./session-title";
import { compareProjectEntries, compareProjectRows, rememberBusySince } from "./session-order";
import { windowTitle } from "./permission-card";
import { inDesktopShell } from "./shell";
import {
  announceFinished,
  announceNeedsInput,
  finishedSessions,
  readNotify,
  rememberBusy,
  rememberWaiting,
  waitingSessions,
} from "./notify";
import { playSound } from "./sound";
import { recordError } from "./error-log";
import { refreshCachedView } from "./cached-view-refresh";

/** The opening window: the most recently active roots, across the library. */
const RECENT_SESSIONS_LIMIT = 200;
/** The wide page: the most recent roots the server will return at once. */
const ALL_SESSIONS_LIMIT = 2000;
/** The archived band is its own read; this is the same ceiling as the wide page. */
const ARCHIVED_SESSIONS_LIMIT = 2000;

export type ArchiveRow = Pick<SessionRow, "summary" | "archived" | "deleted" | "parent" | "title" | "workspace">;
interface LoadedArchive {
  sessions: ArchiveRow[];
  nextOffset?: number;
}

export type SidebarGroup = {
  key: string;
  label: string;
  hint?: string;
  title?: string;
  rows: SessionRow[];
  /** Every session the group holds, before the lens hides any: the sidebar
      reads it to tell a place with nothing in it from one whose rows are just
      filtered out. */
  total: number;
  /** Visible roots that live here but are not on the loaded page. */
  held?: number;
  /** Visible roots the workspace tally reports for this directory. */
  count?: number;
  /** Visible roots of this directory the list currently holds, pinned lane included. */
  loaded?: number;
  /** A real project directory — only project groups carry one. It is what a
      group-level "+" aims a new session at, and what marks the group as
      worth showing even while it holds no rows. */
  dir?: string;
  /** Kept above ordinary projects by a window-side preference. */
  pinned?: boolean;
};

/**
 * Hints for projects that share a basename: the shortest path tail that tells
 * them apart, not the parent path wholesale.
 *
 * Two relay-core checkouts under ~/Projects/relaycraft and ~/relaycraft have
 * parents named the same thing, so "the parent" disambiguated nothing, and a
 * narrow rail then truncated the one part that did. Each duplicate walks up
 * its own path until its tail is unique among its rivals; the home directory
 * reads as `~`. Shown only for duplicates — a unique label would repeat what
 * the row already says.
 */
export function uniqueSuffixes(paths: readonly string[]): Map<string, string> {
  const parentSegs = (path: string): string[] => {
    const segs = path
      .replace(/[/\\]+$/, "")
      .split(/[/\\]+/)
      .filter(Boolean);
    // The project's own basename stays off the hint: the row carries it, the
    // hint says where that row lives.
    segs.pop();
    return segs[0] === "Users" && segs.length >= 2 ? ["~", ...segs.slice(2)] : segs;
  };

  const parts = paths.map(parentSegs);
  const longest = Math.max(0, ...parts.map((segs) => segs.length));
  const suffix = (segs: string[], k: number) =>
    k === 0 ? "" : segs.slice(Math.max(0, segs.length - k)).join("/");

  // One k for the whole family, so hints of siblings read at the same depth.
  let k = 0;
  while (k < longest) {
    k += 1;
    const tails = parts.map((segs) => suffix(segs, k));
    if (new Set(tails).size === tails.length) break;
  }

  const hints = new Map<string, string>();
  paths.forEach((path, i) => {
    hints.set(path, suffix(parts[i], k) || "/");
  });
  return hints;
}

/**
 * The sidebar's session data: the /sessions resource, its workspace-scoped and
 * grouped views, pins and the project lens, the row actions, and the two
 * ambient effects that read the list — finish notifications and the window
 * title's waiting count.
 */
export function useSessionList(opts: {
  /** Project directories with no sessions yet — they still get a group. */
  extraDirs: () => string[];
  /** Directories this window opened by hand, oldest first; empty ones lead the
      projects so a freshly pointed-at folder is visible at once. */
  freshDirs?: () => readonly string[];
  /** Complete workspace paths kept above ordinary projects by this window. */
  projectPins?: () => readonly string[];
  /** Manual exclusions from the sidebar, independent of the empty-project filter. */
  hiddenDirs?: () => ReadonlySet<string>;
  /**
   * Visible roots per directory, from the workspace list.
   *
   * A directory the page did not reach still has this count, which is what
   * keeps it from being drawn as a place that never held a session.
   */
  dirSessions?: () => ReadonlyMap<string, number>;
  /**
   * Latest visible root timestamp per directory, from the workspace list.
   *
   * Lets off-page directories sit in their true recency position before their
   * rows are fetched, so expanding a lower directory never jumps it past
   * unloaded siblings.
   */
  dirLastTs?: () => ReadonlyMap<string, string>;
  /** Directories whose roots are all archived or deleted — not places to list. */
  dormantDirs?: () => ReadonlySet<string>;
  /** The project the reader is standing in — a lens never takes it away. */
  keepDir?: () => string | undefined;
  /**
   * A linked checkout. Its header carries the button that removes it, so it
   * is a thing of its own and not a session — a filter that searches for
   * sessions leaves it alone.
   */
  isWorktree?: (dir: string | undefined) => boolean;
  clock: () => number;
  activeId: () => string | undefined;
  /** Off the session on screen, to the overview; the window moves the screen with the address. */
  leave?: () => void;
}) {
  const leave = opts.leave ?? (() => (location.hash = "/"));
  // The first read waits for the service to come up; every refetch after is an
  // ordinary request, so a momentary hiccup reports as an error instead of
  // spinning forever.
  let opened = false;
  /**
   * The lens on the project section.
   *
   * It answers "which projects am I looking at, and how": it keeps the
   * project structure and narrows what is inside it — by name, by backend,
   * by status, by age, by the scope of the page, and by the way the list is
   * cut up.
   */
  const [lens, setLensRaw] = createSignal<ProjectLens>(readLens());
  const setLens = (next: ProjectLens) => {
    setLensRaw(next);
    writeLens(next);
  };
  const patchLens = (part: Partial<ProjectLens>) => setLens({ ...lens(), ...part });
  const setQuery = (query: string) => patchLens({ query });
  const setHideEmpty = (hideEmpty: boolean) => patchLens({ hideEmpty });
  const setGroupBy = (groupBy: GroupBy) => patchLens({ groupBy });
  const setScope = (scope: ScopeLens) => patchLens({ scope });
  const setStatus = (status: StatusLens) => patchLens({ status });
  const setPeriod = (period: PeriodLens) => patchLens({ period });
  const setType = (type: string) => patchLens({ type });
  const clearLens = () => setLens(NO_LENS);
  /** The page size the current scope asks the server for. */
  const pageLimit = () => (lens().scope === "all" ? ALL_SESSIONS_LIMIT : RECENT_SESSIONS_LIMIT);
  const [pageRead, setPageRead] = createSignal<number>();
  const [data, { refetch: refetchPage, mutate }] = createResource(pageLimit, (n) => {
    // `roots=1`: the sidebar renders roots only, so the limit has to count
    // roots. Paging unfiltered and dropping children in the client meant a
    // page could arrive filled with subagent sessions and render as an empty
    // list — which is exactly what a full import produced once the replayed
    // events all shared the import's clock.
    const path = `/sessions?limit=${n}&roots=1`;
    const load = opened
      ? getJson<SessionsResponse>(path)
      : getJsonWhenUp<SessionsResponse>(path);
    opened = true;
    return load.then((res) => {
      setPageRead(n);
      return res;
    });
  });

  // Read the archive independently of the working page. Loading more
  // appends a page. A structural refresh rechecks the whole visible range
  // because a restore or deletion can shift the page boundaries.
  let archivedOpened = false;
  const [archivedData, { refetch: refetchArchived, mutate: mutateArchived }] = createResource<LoadedArchive, "more">(
    async (_, { value, refetching }) => {
      const append = refetching === "more" ? value : undefined;
      const rows = new Map((append?.sessions ?? []).map((row) => [row.summary.session_id, row]));
      let offset = append?.nextOffset ?? 0;
      const target = value?.sessions.length ?? 0;
      do {
        const path = `/sessions?limit=${ARCHIVED_SESSIONS_LIMIT}&roots=1&archived=1&summary=1&offset=${offset}`;
        const load = archivedOpened ? getJson<ArchiveSummaryPage>(path) : getJsonWhenUp<ArchiveSummaryPage>(path);
        archivedOpened = true;
        const page = await load;
        for (const row of page.sessions) rows.set(row.summary.session_id, row);
        if (page.nextOffset === undefined || page.nextOffset <= offset) return { sessions: [...rows.values()] };
        offset = page.nextOffset;
      } while (!append && offset < target);
      return { sessions: [...rows.values()], nextOffset: offset };
    },
  );
  const archiveHasMore = () => settled(archivedData)?.nextOffset !== undefined;
  const loadMoreArchived = () => {
    if (!archivedData.loading && archiveHasMore()) void refetchArchived("more");
  };
  const refetch = (options?: { activityOnly?: boolean }) => {
    void refetchPage();
    if (!options?.activityOnly) void refetchArchived();
  };

  /** The wide request reached the server's ceiling and there are still more. */
  const scopeCapped = () =>
    lens().scope === "all" &&
    pageRead() === pageLimit() &&
    settled(data)?.more === true;

  /**
   * Directories the reader opened whose sessions were off the page.
   *
   * Their rows live beside the page: a later refetch of the newest roots does
   * not include them, and without this copy the group would fold back to a
   * count. The pull runs when a directory is opened, and again after the
   * reader archives or deletes — not on the list's own poll, which during a
   * stream refires several times a second and would re-fetch every opened
   * directory each time.
   */
  const [loadedDirs, setLoadedDirs] = createSignal<readonly string[]>([]);
  const [loadingDirs, setLoadingDirs] = createSignal<readonly string[]>([]);
  const [heldRows, setHeldRows] = createSignal<SessionRow[]>([]);
  const inFlightDirs = new Map<string, Promise<void>>();
  /**
   * Read one directory's roots and replace its slice of the held rows.
   *
   * Per directory rather than one combined pull, so two projects opening at
   * once settle independently: one failure cannot discard its sibling's rows,
   * and a background refresh that fails keeps the rows already shown.
   */
  const fetchHeld = (dir: string): Promise<boolean> =>
    getJson<SessionsResponse>(
      `/sessions?limit=${ALL_SESSIONS_LIMIT}&roots=1&workspace=${encodeURIComponent(dir)}`,
    ).then(
      (res) => {
        const rows = res.sessions.filter((s) => !s.parent && !s.archived && !s.deleted);
        setHeldRows((prev) =>
          holdRows(
            [...prev.filter((row) => (sessionWorkspace(row) ?? "") !== dir), ...rows],
            prev,
            (s) => s.summary.session_id,
            sameValue,
          ),
        );
        return true;
      },
      () => false,
    );
  const pullHeld = (): Promise<void> =>
    Promise.all(loadedDirs().map((dir) => fetchHeld(dir))).then(() => {});
  const loadDirectory = (dir: string): Promise<void> => {
    if (!dir || loadedDirs().includes(dir)) return Promise.resolve();
    const existing = inFlightDirs.get(dir);
    if (existing) return existing;
    setLoadingDirs((cur) => (cur.includes(dir) ? cur : [...cur, dir]));
    const task = fetchHeld(dir)
      .then((ok) => {
        if (ok) {
          setLoadedDirs((cur) => (cur.includes(dir) ? cur : [...cur, dir]));
          return;
        }
        // The directory the reader asked for failed: keep its button available
        // and drop any partial slice, so the next click reads again.
        setHeldRows((prev) => prev.filter((row) => (sessionWorkspace(row) ?? "") !== dir));
      })
      .finally(() => {
        inFlightDirs.delete(dir);
        setLoadingDirs((cur) => cur.filter((entry) => entry !== dir));
      });
    inFlightDirs.set(dir, task);
    return task;
  };
  const dirLoaded = (dir: string | undefined) => dir !== undefined && loadedDirs().includes(dir);
  const dirLoading = (dir: string | undefined) => dir !== undefined && loadingDirs().includes(dir);

  const waiting = () =>
    (settled(data)?.sessions ?? []).filter((s) => s.needs_input && !s.archived && !s.deleted).length;
  createEffect(() => {
    const title = windowTitle(waiting());
    document.title = title;
    if (!inDesktopShell()) return;
    void import("@tauri-apps/api/window").then(({ getCurrentWindow }) => getCurrentWindow().setTitle(title));
  });

  const sessionWorkspace = (s: SessionRow) => realWorkspace(s.workspace ?? s.summary.workspace);

  /**
   * The same list, row for row, whenever the answer came back the same.
   *
   * `data` refetches on a timer, on focus and after every event, and `<For>`
   * compares its items by reference — so fresh rows rebuilt the whole sidebar
   * several times a minute, taking a half-typed rename and a delete waiting on
   * its second click with them.
   */
  const library = createMemo((prev: SessionRow[] | undefined) =>
    holdRows(
      (settled(data)?.sessions ?? []).filter((s) => !s.parent && !s.archived && !s.deleted),
      prev,
      (s) => s.summary.session_id,
      sameValue,
    ),
  );

  const sessions = () => library();
  const busySince = new Map<string, string>();

  /** Archived roots from their own read, held the same way: the sidebar shows them in their own fold. */
  const archived = createMemo((prev: ArchiveRow[] | undefined) =>
    holdRows(
      (settled(archivedData)?.sessions ?? []).filter((s) => !s.parent && s.archived === true && !s.deleted),
      prev,
      (s) => s.summary.session_id,
      sameValue,
    ),
  );

  const busySeen = new Map<string, boolean>();
  const waitingSeen = new Map<string, boolean>();
  let noticesReady = false;
  /**
   * What the list has to say about finished turns and questions.
   *
   * Split out of the effect only so the effect can answer for it: this runs in
   * the batch a refetch opens, ahead of every sidebar row, and a throw in here
   * used to discard that whole queue — the bindings behind it never ran again,
   * which is the frozen list. Nothing a notice does is worth that.
   */
  const notices = () => {
    // A parent carries its subagent's wait; notifying the child as well would
    // announce the same approval twice under a title the sidebar hides.
    const next = (settled(data)?.sessions ?? [])
      .filter((s) => !s.parent && !s.archived && !s.deleted)
      .map((s) => ({
        id: s.summary.session_id,
        title: displayTitle(s.title || s.summary.title) ?? t("session.untitled"),
        busy: s.busy === true,
        needsInput: s.needs_input === true,
        failed: s.session_error !== undefined || s.status === "error",
      }));
    if (!noticesReady) {
      rememberBusy(busySeen, next);
      rememberWaiting(waitingSeen, next);
      noticesReady = true;
      return;
    }
    try {
      const doneOn = readNotify("done");
      const questionOn = readNotify("question");
      const waiting = waitingSessions(waitingSeen, next);
      const waitingIds = new Set(waiting.map((row) => row.id));
      const finished = finishedSessions(busySeen, next);
      const active = untrack(() => opts.activeId());
      for (const row of finished) {
        // The session moved while the reader was elsewhere. Refresh its cached
        // view now so switching back does not paint the old busy snapshot
        // while the switch's own tail check is still on the wire.
        if (row.id !== active) void refreshCachedView(row.id);
        // A turn that stops on a question is waiting, not finished. Announcing
        // both would put two notices on the same pause.
        if (waitingIds.has(row.id) || row.needsInput === true) continue;
        if (!row.failed) playSound("agent");
        if (doneOn) announceFinished(row.title, row.id);
      }
      if (questionOn) {
        for (const row of waiting) announceNeedsInput(row.title, row.id);
      }
    } finally {
      // Remembered even when an announce threw: `busySeen` is what stops the
      // next refetch from announcing the same finished turns again, and a
      // throw here would otherwise repeat every poll until it stopped. The
      // price is that a row behind the thrower is not announced at all — one
      // missed notice beats a notice storm on every refetch.
      rememberBusy(busySeen, next);
      rememberWaiting(waitingSeen, next);
    }
  };
  createEffect(() => {
    try {
      notices();
    } catch (err) {
      // Recorded, not rethrown: the effect finishes, so it stays subscribed
      // and the next refetch tries again instead of leaving the list dead.
      recordError({ kind: "error", error: err, where: "session-list:notices" });
    }
  });

  /**
   * Sessions the reader keeps on top.
   *
   * A pin is window-side state — it says this window cares about this
   * session, which is a property of the person looking, not of the session,
   * so it persists in storage rather than on the backend.
   */
  const [pins, setPins] = createSignal(readPins());
  const togglePinned = (id: string) => {
    const next = togglePin(pins(), id);
    setPins(next);
    writePins(next);
  };

  // A session pinned separately has its own place above the project list.
  // Keep the full library available to search, the overview and notifications.
  const hiddenProject = (dir: string | undefined) =>
    !!dir && opts.hiddenDirs?.().has(dir) === true && !opts.isWorktree?.(dir);
  const sidebarSessions = createMemo(() => {
    const rows = sessions();
    if (!opts.hiddenDirs?.().size) return rows;
    const pinned = new Set(pins());
    return rows.filter((row) => pinned.has(row.summary.session_id) || !hiddenProject(sessionWorkspace(row)));
  });

  /** The backends the list holds — what the type menu offers. */
  const types = () => lensTypes(sidebarSessions().map((s) => s.summary.backend));

  /** A session, as the lens looks at it. */
  const lensSession = (s: SessionRow): LensSession => ({
    title: s.title ?? s.summary.title,
    backend: s.summary.backend,
    lastTs: s.summary.last_ts,
    busy: s.busy === true,
    needsInput: s.needs_input === true,
  });

  /**
   * The groups under the header, cut up the way the reader asked.
   *
   * Two ways to cut the same sessions up: by the place they live, or by the
   * day they last ran. The first keeps the project's own shape — a "+" can
   * aim a new session at it. The second keeps the shape of a diary, and has
   * no place to aim at, because a day is not a directory.
   */
  const buildGroups = (): SidebarGroup[] => {
    const page = sessions();
    const extras = heldRows();
    const rows =
      extras.length === 0
        ? page
        : page.concat(extras.filter((row) => !page.some((have) => have.summary.session_id === row.summary.session_id)));
    rememberBusySince(busySince, rows);
    if (rows.length === 0 && opts.extraDirs().length === 0) return [];
    // What the list actually holds per directory across every lane, pinned
    // included: the workspace tally counts pinned roots too, so comparing it
    // with a project group's rows alone would claim there is always more to
    // load in a project that has a pinned session.
    const loadedByWs = new Map<string, number>();
    const loadedLastTsByWs = new Map<string, string>();
    for (const row of rows) {
      const ws = sessionWorkspace(row) ?? "";
      loadedByWs.set(ws, (loadedByWs.get(ws) ?? 0) + 1);
      const ts = row.summary.last_ts;
      if (ts) {
        const prev = loadedLastTsByWs.get(ws);
        if (!prev || ts > prev) loadedLastTsByWs.set(ws, ts);
      }
    }

    // Three lanes, each row in exactly one: pinned first, then what is waiting
    // on a person, then everything else in its usual buckets. Only waiting is
    // lifted out: it is rare and needs a hand, so it earns the move. Running is
    // the normal state and stays home, told apart by its status mark — a row
    // that left its project on every start and came back on every finish made
    // the list look like it had lost the session. Repeating a row under both
    // the lane and its project would make the list argue about where it lives.
    const pinSet = new Set(pins());
    const pinned: SessionRow[] = [];
    const loose: SessionRow[] = [];
    for (const s of rows) {
      if (pinSet.has(s.summary.session_id)) pinned.push(s);
      else if (!hiddenProject(sessionWorkspace(s))) loose.push(s);
    }
    pinned.sort((a, b) => b.summary.last_ts.localeCompare(a.summary.last_ts));

    const out: SidebarGroup[] = [];
    if (pinned.length > 0) {
      out.push({ key: "__pinned__", label: t("sidebar.group.pinned"), rows: pinned, total: pinned.length });
    }

    /**
     * A pin is the one lane above the projects.
     *
     * There used to be a second: sessions blocked on the reader were lifted out
     * into their own 需要处理 group. That duplicated the row of the same name at
     * the top of the rail, which is a filter the reader can turn off — the group
     * below it could not be turned off, and said the same thing twice. Running
     * sessions never had a lane of their own, so removing this one is what makes
     * the two statuses behave alike: the row filters, the list stays put.
     *
     * What is lost is the lift. A waiting session now sits in its project with
     * the others, marked by its status dot, until the reader presses the filter.
     * That is the trade the running sessions already make.
     */
    const now = opts.clock();
    const lensNow = lens();
    out.push(
      ...(lensNow.groupBy === "day"
        ? dayGroups(loose, lensNow, now)
        : projectGroups(loose, lensNow, now, loadedByWs, loadedLastTsByWs)),
    );
    return out;
  };

  /** The same sessions, cut up by the place they live. */
  const projectGroups = (
    rest: SessionRow[],
    lensNow: ProjectLens,
    now: number,
    loadedByWs: ReadonlyMap<string, number>,
    loadedLastTsByWs: ReadonlyMap<string, string>,
  ): SidebarGroup[] => {
    const byWs = new Map<string, SessionRow[]>();
    for (const s of rest) {
      const ws = sessionWorkspace(s) ?? "";
      const list = byWs.get(ws) ?? [];
      list.push(s);
      byWs.set(ws, list);
    }
    for (const list of byWs.values()) {
      list.sort((a, b) => compareProjectRows(a, b, busySince));
    }
    // A project with no sessions still gets a group — the service's workspace
    // list and the reader's own additions are places work can start, and a
    // "+" needs somewhere to point. One the page did not reach is not that:
    // `held` is how many roots it actually has.
    const counts = opts.dirSessions?.();
    const lastTs = opts.dirLastTs?.();
    const dormant = opts.dormantDirs?.();
    const standing = opts.keepDir?.();
    const fresh = opts.freshDirs?.() ?? [];
    const freshIndex = new Map(fresh.map((dir, i) => [dir, i]));
    const freshEmpty: [string, SessionRow[]][] = [];
    const sorted: [string, SessionRow[]][] = [...byWs.entries()];
    for (const dir of opts.extraDirs()) {
      if (!dir || byWs.has(dir) || hiddenProject(dir)) continue;
      // The place a new session is aimed at stays, even when its old roots are all archived.
      if (dormant?.has(dir) && dir !== standing) continue;
      // A directory this window just opened leads the unpinned projects (newest
      // first) while it still has no sessions, so it is visible at once instead
      // of buried at the bottom. Bookmarks from earlier windows keep their
      // ordinary place: lifting every empty bookmark would park old entries
      // above live work for the rest of the window's life.
      if (freshIndex.has(dir) && !((counts?.get(dir) ?? 0) > 0)) {
        freshEmpty.push([dir, []]);
      } else {
        sorted.push([dir, []]);
      }
    }
    const orderEntry = ([ws, list]: [string, SessionRow[]]) => ({
      dir: ws,
      first: list[0],
      lastTs: loadedLastTsByWs.get(ws) ?? (ws ? lastTs?.get(ws) : undefined),
    });
    sorted.sort((a, b) => compareProjectEntries(orderEntry(a), orderEntry(b), busySince));
    if (freshEmpty.length > 0) {
      freshEmpty.sort((a, b) => (freshIndex.get(b[0]) ?? 0) - (freshIndex.get(a[0]) ?? 0));
      sorted.unshift(...freshEmpty);
    }
    // A hint exists to tell two same-named projects apart. Counting labels
    // first means a unique project shows its name alone, and only the
    // duplicates pay for the parent path.
    const labelCounts = new Map<string, number>();
    for (const [ws] of sorted) {
      const label = ws ? projectName(ws) : "";
      if (label) labelCounts.set(label, (labelCounts.get(label) ?? 0) + 1);
    }
    const dupePaths = sorted
      .map(([ws]) => ws)
      .filter((ws): ws is string => Boolean(ws) && (labelCounts.get(projectName(ws)) ?? 0) > 1);
    const dupeHints = uniqueSuffixes(dupePaths);
    const groups = sorted.map(([ws, list]) => {
      const label = ws ? projectName(ws) : t("sidebar.project.none");
      const project = { label, path: ws };
      const rows = list.filter((s) => sessionVisible(lensNow, lensSession(s), project, now));
      return {
        key: ws || "none",
        label,
        hint: ws ? dupeHints.get(ws) : undefined,
        title: ws || undefined,
        rows,
        dir: ws || undefined,
        total: list.length,
        count: ws ? counts?.get(ws) : undefined,
        loaded: ws ? (loadedByWs.get(ws) ?? 0) : undefined,
        held: heldSessions(list.length, ws ? counts?.get(ws) : undefined),
      };
    });
    const projectPins = opts.projectPins?.() ?? [];
    const pinOrder = new Map(projectPins.map((dir, index) => [dir, index]));
    const pinRank = (group: SidebarGroup) => group.pinned ? pinOrder.get(group.dir!) ?? -1 : projectPins.length;
    return groups
      .filter((group) =>
        groupVisible(
          lensNow,
          { rows: group.rows.length, total: group.total, path: group.title ?? "", held: group.held },
          opts.keepDir?.(),
          opts.isWorktree?.(group.title),
        ),
      )
      .map((group) => ({
        ...group,
        pinned: group.dir !== undefined && !opts.isWorktree?.(group.dir) && pinOrder.has(group.dir),
      }))
      .sort((a, b) => pinRank(a) - pinRank(b));
  };

  /** The same sessions, cut up by the day they last ran. */
  const dayGroups = (rest: SessionRow[], lensNow: ProjectLens, now: number): SidebarGroup[] => {
    const byDay = new Map<string, SessionRow[]>();
    for (const s of rest) {
      const ts = new Date(s.summary.last_ts).getTime();
      if (!Number.isFinite(ts)) continue;
      const day = dayKey(ts);
      const list = byDay.get(day) ?? [];
      list.push(s);
      byDay.set(day, list);
    }
    const groups = [...byDay.entries()]
      .sort((a, b) => b[0].localeCompare(a[0]))
      .map(([day, list]) => {
        const rows = list.filter((s) => {
          const ws = sessionWorkspace(s) ?? "";
          const project = { label: ws ? projectName(ws) : t("sidebar.project.none"), path: ws };
          return sessionVisible(lensNow, lensSession(s), project, now);
        });
        return {
          key: `day:${day}`,
          label: dayLabel(day, now),
          rows,
          total: list.length,
        };
      });
    return groups
      .filter((group) =>
        groupVisible(lensNow, { rows: group.rows.length, total: group.total, path: "" }),
      );
  };

  /**
   * Same bargain one level up: the outer `<For>` compares group objects by
   * reference too, and a group rebuilt around the same rows would take its
   * children with it. Rows are already held still by `library`, so comparing
   * them by identity here is enough to know the group is unchanged.
   */
  const groups = createMemo((prev: SidebarGroup[] | undefined) =>
    holdRows(
      buildGroups(),
      prev,
      (g) => g.key,
      (a, b) =>
        a.key === b.key &&
        a.label === b.label &&
        a.hint === b.hint &&
        a.title === b.title &&
        a.pinned === b.pinned &&
        a.total === b.total &&
        a.held === b.held &&
        a.count === b.count &&
        a.loaded === b.loaded &&
        a.rows.length === b.rows.length &&
        a.rows.every((row, i) => row === b.rows[i]),
    ),
  );

  const [actionErr, setActionErr] = fadeSignal("");
  const runAction = async (id: string, fn: () => Promise<void>, away: boolean) => {
    setActionErr("");
    try {
      await fn();
      if (away && opts.activeId() === id) leave();
      refetch();
      pullHeld();
    } catch (e) {
      setActionErr(explain(e, "error.sessionUpdate"));
    }
  };

  const [deleting, setDeleting] = createSignal<ReadonlySet<string>>(new Set());
  const runDelete = async (id: string, fn: () => Promise<void>) => {
    if (deleting().has(id)) return;
    setActionErr("");
    setDeleting((current) => new Set(current).add(id));
    if (opts.activeId() === id) leave();
    try {
      await fn();
      // The stream owns the reconciling reread. Removing the row here as well
      // keeps a successful delete immediate when the stream is disconnected.
      mutate((current) =>
        current
          ? { ...current, sessions: current.sessions.filter((row) => row.summary.session_id !== id) }
          : current,
      );
      const refreshArchive = archivedData.loading || archiveHasMore();
      mutateArchived((current) =>
        current
          ? { ...current, sessions: current.sessions.filter((row) => row.summary.session_id !== id) }
          : current,
      );
      if (refreshArchive) void refetchArchived();
      pullHeld();
    } catch (e) {
      // The row was never removed optimistically, so clearing `deleting` is
      // enough to put it back into service after a refused or uncertain delete.
      setActionErr(explain(e, "error.sessionDelete"));
    } finally {
      setDeleting((current) => {
        const next = new Set(current);
        next.delete(id);
        return next;
      });
    }
  };

  return {
    data,
    refetch,
    waiting,
    sessionWorkspace,
    library,
    sessions,
    sidebarSessions,
    archived,
    archiveHasMore,
    archiveLoading: () => archivedData.loading,
    archiveFailed: () => !!archivedData.error,
    loadMoreArchived,
    pins,
    togglePinned,
    lens,
    lensActive: () => lensActive(lens()),
    lensCount: () => lensCount(lens()),
    setQuery,
    setHideEmpty,
    setGroupBy,
    setScope,
    setStatus,
    setPeriod,
    setType,
    clearLens,
    scopeCapped,
    types,
    groups,
    actionErr,
    setActionErr,
    runAction,
    runDelete,
    isDeleting: (id: string) => deleting().has(id),
    loadDirectory,
    dirLoaded,
    dirLoading,
  };
}

export type SessionListCtl = ReturnType<typeof useSessionList>;
