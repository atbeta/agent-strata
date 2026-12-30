import { createMemo, createResource, createSignal } from "solid-js";
import { getJson, type WorkspaceInfo } from "./api";
import { settled } from "./resource";
import { readProjectPins, togglePin, writeProjectPins } from "./pins";
import { readStoredIds, writeStoredIds } from "./stored-ids";
import { recordError } from "./error-log";

const LAST_DIR_KEY = "strata.lastDir";
const ADDED_DIRS_KEY = "strata.projectDirs";
const HIDDEN_DIRS_KEY = "strata.hiddenProjects.v1";

export type OpenDirStatus = "added" | "exists" | "restored";
export type OpenDirResult = { dir: string; status: OpenDirStatus };

/** Strip trailing separators so `/repo/` and `/repo` resolve to the same entry. */
export function normalizeDirPath(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (trimmed === "/" || trimmed === "\\" || /^[A-Za-z]:[/\\]$/.test(trimmed)) {
    return trimmed;
  }
  return trimmed.replace(/[/\\]+$/, "");
}

function readDirs(): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(ADDED_DIRS_KEY) ?? "[]");
    if (!Array.isArray(v)) return [];
    // Entries written before `normalizeDirPath` existed may carry a trailing
    // separator. Normalising on read is the migration: `/repo/` and `/repo`
    // have to be one place, or the list grows a second group for the same
    // directory the first time the reader types the other spelling.
    const seen = new Set<string>();
    for (const entry of v) {
      if (typeof entry !== "string") continue;
      const dir = normalizeDirPath(entry);
      if (dir) seen.add(dir);
    }
    return [...seen];
  } catch {
    return [];
  }
}

function readLastDir(): string | null {
  try {
    return localStorage.getItem(LAST_DIR_KEY);
  } catch {
    return null;
  }
}

function writeStorageItem(key: string, value: string | null, where: string): void {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch (err) {
    recordError({ kind: "error", error: err, where });
  }
}

/**
 * The sidebar's project directories: what the service reports, plus the paths
 * a person opened by hand — a project is a place sessions live, so one with
 * none yet still belongs in the list — and the directory the last new session
 * aimed at, which is where the bare "+" keeps firing until pointed elsewhere.
 *
 * There is no "current workspace" to pick: the list shows every project it
 * knows and a fold does the focusing. That was the whole argument for dropping
 * the picker — two ways to say the same thing, one of them modal.
 */
export function useWorkspace() {
  const [lastDir, setLastDir] = createSignal<string | null>(readLastDir());
  const [addedDirs, setAddedDirs] = createSignal<string[]>(readDirs());
  const [projectPins, setProjectPins] = createSignal(
    readProjectPins().map(normalizeDirPath).filter(Boolean),
  );
  /**
   * Directories this window opened by hand, oldest first.
   *
   * Only these lead the project list while they are still empty. Leading with
   * every hand-opened directory instead would park an old bookmark above live
   * work for as long as the window lives, which is the opposite of what the
   * lift is for: a folder the reader just pointed at should be visible now.
   */
  const [freshDirs, setFreshDirs] = createSignal<readonly string[]>([]);
  const [hiddenDirs, setHiddenDirs] = createSignal<ReadonlySet<string>>(
    new Set(readStoredIds(HIDDEN_DIRS_KEY).map(normalizeDirPath).filter(Boolean)),
  );
  const setProjectHidden = (dir: string, hidden: boolean) => {
    if (!dir || hiddenDirs().has(dir) === hidden) return;
    const next = new Set(hiddenDirs());
    if (hidden) next.add(dir);
    else next.delete(dir);
    setHiddenDirs(next);
    writeStoredIds(HIDDEN_DIRS_KEY, [...next]);
  };
  const toggleProjectPin = (dir: string) => {
    const next = togglePin(projectPins(), dir);
    setProjectPins(next);
    writeProjectPins(next);
  };
  // The reader's own additions ride along as `dir` params: a just-added place
  // has no sessions yet, so nothing the service already knows can say what
  // kind of directory it is — and the answer decides which actions it shows.
  const [wsList, { refetch: refetchWs }] = createResource(addedDirs, (dirs) => {
    const q = dirs.map((d) => `dir=${encodeURIComponent(d)}`).join("&");
    return getJson<{ workspaces: WorkspaceInfo[] }>(`/workspaces${q ? `?${q}` : ""}`);
  });
  const [dirOpen, setDirOpen] = createSignal(false);
  const [dirDraft, setDirDraft] = createSignal("");

  const projectDirs = () => {
    const dirs = new Set<string>();
    for (const w of settled(wsList)?.workspaces ?? []) {
      if (w.directory) dirs.add(w.directory);
    }
    for (const d of addedDirs()) dirs.add(d);
    return [...dirs];
  };

  /** Visible roots per directory. Absent means the list has not counted it, which is not the same as zero. */
  const dirSessions = (): Map<string, number> => {
    const map = new Map<string, number>();
    for (const w of settled(wsList)?.workspaces ?? []) {
      if (w.directory && typeof w.sessions === "number" && w.sessions > 0) map.set(w.directory, w.sessions);
    }
    return map;
  };

  /** Latest visible root timestamp per directory, so off-page directories keep their place when expanded. */
  const dirLastTs = (): Map<string, string> => {
    const map = new Map<string, string>();
    for (const w of settled(wsList)?.workspaces ?? []) {
      if (w.directory && typeof w.last_ts === "string" && w.last_ts) map.set(w.directory, w.last_ts);
    }
    return map;
  };

  /**
   * Directories whose sessions are all archived or deleted.
   *
   * A place the reader opened by hand stays: they asked for it, and a new
   * session is how it stops being dormant.
   */
  const dormantDirs = (): Set<string> => {
    const added = new Set(addedDirs());
    const set = new Set<string>();
    for (const w of settled(wsList)?.workspaces ?? []) {
      if (w.dormant && w.directory && !added.has(w.directory)) set.add(w.directory);
    }
    return set;
  };

  /** What a directory is a worktree of — repo and branch — when it is one. */
  const worktrees = createMemo(() => {
    const map = new Map<string, NonNullable<WorkspaceInfo["worktree"]>>();
    for (const w of settled(wsList)?.workspaces ?? []) {
      if (w.worktree) map.set(w.directory, w.worktree);
    }
    return map;
  });
  const worktreeOf = (dir: string | undefined) =>
    dir === undefined ? undefined : worktrees().get(dir);

  /** The repository a directory sits inside — the answer's absence hides the
      worktree action, since a worktree needs a repo to fork. */
  const repos = createMemo(() => {
    const map = new Map<string, string>();
    for (const w of settled(wsList)?.workspaces ?? []) {
      if (w.repo) map.set(w.directory, w.repo);
    }
    return map;
  });
  const repoOf = (dir: string | undefined) =>
    dir === undefined ? undefined : repos().get(dir);

  const rememberDir = (dir: string | undefined) => {
    if (!dir) return;
    setLastDir(dir);
    writeStorageItem(LAST_DIR_KEY, dir, "workspace:rememberDir");
  };

  /**
   * Open a directory in the sidebar and tell the caller what actually happened:
   * newly added, unhidden from the hidden list, or already present.
   */
  const openDir = (raw: string, knownDirs?: ReadonlySet<string>): OpenDirResult | undefined => {
    const d = normalizeDirPath(raw);
    if (!d) return undefined;
    const wasHidden = hiddenDirs().has(d);
    const wasDormant = dormantDirs().has(d);
    const alreadyListed =
      !wasHidden && !wasDormant && (projectDirs().includes(d) || knownDirs?.has(d) === true);
    if (wasHidden) setProjectHidden(d, false);
    if (!alreadyListed && !addedDirs().includes(d)) {
      const next = [...addedDirs(), d];
      setAddedDirs(next);
      writeStorageItem(ADDED_DIRS_KEY, JSON.stringify(next), "workspace:addDir");
    }
    rememberDir(d);
    setDirOpen(false);
    setDirDraft("");
    const status: OpenDirStatus = wasHidden ? "restored" : alreadyListed ? "exists" : "added";
    // Added or unhidden by this window, so it leads the list while it is still
    // empty. A place that was already there needs no lift.
    if (status !== "exists") setFreshDirs((cur) => (cur.includes(d) ? cur : [...cur, d]));
    return { dir: d, status };
  };

  /**
   * Add a directory the list should know about.
   *
   * Returns whether it became a place to work in, so a caller that reacts to
   * that — switching which axis the list is cut by, for one — does not act on
   * an empty or unchanged path.
   */
  const addDir = (dir: string): boolean => openDir(dir) !== undefined;

  /** Whether a place is on the list only because someone opened it by hand —
      a session does not point there. Only then is "remove from list" honest:
      it takes away a bookmark, not a project. */
  const isBookmark = (dir: string) => addedDirs().includes(dir);

  /**
   * Takes a hand-opened place off the list. Local bookkeeping only — nothing
   * on disk and nothing on a backend is touched, because nothing there knows
   * this entry exists. A session arriving for the directory later brings the
   * group back on its own, which is the correct way for the list to say the
   * place is real again.
   */
  const removeDir = (dir: string) => {
    if (!isBookmark(dir)) return;
    const next = addedDirs().filter((d) => d !== dir);
    setAddedDirs(next);
    writeStorageItem(ADDED_DIRS_KEY, JSON.stringify(next), "workspace:removeDir");
    setFreshDirs((cur) => cur.filter((entry) => entry !== dir));
    // The bare "+" must not keep aiming at a place the reader just took off
    // the list; falling back to the active session's project is the honest
    // answer once the bookmark is gone.
    if (lastDir() === dir) {
      setLastDir(null);
      writeStorageItem(LAST_DIR_KEY, null, "workspace:clearLastDir");
    }
  };

  /** The desktop shell's directory chooser. Browsers can't reach the native
      dialog, so the sidebar keeps the typed-path popover as its fallback.
      Returns the directory when one was actually chosen: a cancelled picker
      resolves with nothing, and a caller that switches what the list shows has
      to know the difference. */
  const pickDir = async (knownDirs?: ReadonlySet<string>): Promise<OpenDirResult | undefined> => {
    try {
      const { open } = await import("@tauri-apps/plugin-dialog");
      const dir = await open({ directory: true });
      if (typeof dir !== "string") return undefined;
      return openDir(dir, knownDirs);
    } catch (err) {
      recordError({ kind: "error", error: err, where: "workspace:pickDir" });
      return undefined;
    }
  };

  return {
    wsList,
    refetchWs,
    lastDir,
    rememberDir,
    addedDirs,
    freshDirs,
    projectDirs,
    projectPins,
    toggleProjectPin,
    hiddenDirs,
    setProjectHidden,
    dirSessions,
    dirLastTs,
    dormantDirs,
    worktreeOf,
    repoOf,
    dirOpen,
    setDirOpen,
    dirDraft,
    setDirDraft,
    openDir,
    addDir,
    isBookmark,
    removeDir,
    pickDir,
  };
}

export type WorkspaceCtl = ReturnType<typeof useWorkspace>;
