import { dayKey, periodKeys } from "./fleet";
import { date, t } from "./i18n";

/**
 * The lens on the project section: what the reader is looking at, and how the
 * list under it is cut up.
 *
 * A lens is window-side, like a pin: it says what this window shows, not what
 * the backend holds. So it lives in storage here rather than on the service,
 * and it survives a restart — a reader who keeps the list down to the projects
 * they work in wants that on the next open. Resetting a lens leaves project
 * folds and manually hidden directories alone.
 */

/** How the list under the header is cut up. */
export type GroupBy = "project" | "day";

/** Which sessions a group shows. */
export type StatusLens = "all" | "busy" | "waiting" | "idle";

/** How far back to look. */
export type PeriodLens = "all" | "today" | "week" | "month";

/**
 * How much of the library the sidebar loads.
 *
 * `recent` is the opening window; `all` asks for the wide page. Older
 * sessions stay reachable from the project that holds them either way.
 */
export type ScopeLens = "recent" | "all";

export type ProjectLens = {
  /** the text the reader typed — a project's name or path has to contain it */
  query: string;
  /** leave out the projects that hold no session */
  hideEmpty: boolean;
  /** by the place a session lives, or by the day it last ran */
  groupBy: GroupBy;
  /** the opening window, or the wide page of recent sessions */
  scope: ScopeLens;
  /** which sessions come through */
  status: StatusLens;
  /** how far back to look */
  period: PeriodLens;
  /** the backend a session came from; "" is every backend */
  type: string;
};

export const LENS_KEY = "strata.projectLens.v2";

/**
 * The first lens had a query and an empty switch and nothing else. Its reader
 * keeps them; the categories that came later are set to their defaults.
 */
const LEGACY_LENS_KEY = "strata.projectLens.v1";

export const NO_LENS: ProjectLens = {
  query: "",
  hideEmpty: false,
  groupBy: "project",
  scope: "recent",
  status: "all",
  period: "all",
  type: "",
};

function statusOf(value: unknown): StatusLens {
  return value === "busy" || value === "waiting" || value === "idle" ? value : "all";
}

function periodOf(value: unknown): PeriodLens {
  return value === "today" || value === "week" || value === "month" ? value : "all";
}

function scopeOf(value: unknown): ScopeLens {
  return value === "all" ? "all" : "recent";
}

/**
 * A stored lens, read defensively.
 *
 * One unreadable field does not throw the rest of the lens away: a reader who
 * asked for today's sessions should still get them after a version bump
 * garbles the field next to it. A record that is not a lens at all is no lens.
 */
function parseLens(raw: string | null): ProjectLens | null {
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const rec = parsed as Record<string, unknown>;
  return {
    query: typeof rec.query === "string" ? rec.query : "",
    hideEmpty: rec.hideEmpty === true,
    groupBy: rec.groupBy === "day" ? "day" : "project",
    scope: scopeOf(rec.scope),
    status: statusOf(rec.status),
    period: periodOf(rec.period),
    type: typeof rec.type === "string" ? rec.type : "",
  };
}

export function readLens(storage?: Pick<Storage, "getItem">): ProjectLens {
  try {
    const store = storage ?? localStorage;
    const current = parseLens(store.getItem(LENS_KEY));
    if (current) return current;
    const legacy = parseLens(store.getItem(LEGACY_LENS_KEY));
    return legacy ?? NO_LENS;
  } catch {
    return NO_LENS;
  }
}

/** Keep linked checkouts out of the ordinary project sections without losing their management rows. */
export function partitionWorktreeGroups<T extends { dir?: string }>(
  groups: readonly T[],
  isWorktree: (dir: string | undefined) => boolean,
): { projects: T[]; worktrees: T[] } {
  const projects: T[] = [];
  const worktrees: T[] = [];
  for (const group of groups) (isWorktree(group.dir) ? worktrees : projects).push(group);
  return { projects, worktrees };
}

export function writeLens(lens: ProjectLens, storage?: Pick<Storage, "setItem">): void {
  try {
    (storage ?? localStorage).setItem(LENS_KEY, JSON.stringify(lens));
  } catch {
    // Private mode can refuse storage; the lens simply does not persist.
  }
}

/** A session, as the lens looks at it. */
export type LensSession = {
  title?: string | null;
  backend: string;
  lastTs: string;
  busy?: boolean;
  needsInput?: boolean;
};

/** A project, as the lens looks at it. */
export type LensProject = {
  /** the name on the group header */
  label: string;
  /** the whole path — it carries the name and the parents around it */
  path: string;
  /** how many sessions it holds */
  count: number;
};

/**
 * Does this session answer the lens?
 *
 * The name is a query over what the reader can see: a project's name, its
 * path, or the session's own title. A project named by the query keeps every
 * session in it — the reader asked for that project, not for one of its rows.
 */
export function sessionVisible(
  lens: ProjectLens,
  session: LensSession,
  project: { label: string; path: string },
  now: number,
): boolean {
  if (lens.type && session.backend !== lens.type) return false;

  if (lens.status === "busy" && !(session.busy && !session.needsInput)) return false;
  if (lens.status === "waiting" && !session.needsInput) return false;
  if (lens.status === "idle" && (session.busy || session.needsInput)) return false;

  if (lens.period !== "all") {
    const ts = new Date(session.lastTs).getTime();
    if (!Number.isFinite(ts)) return false;
    if (!periodKeys(lens.period, now)(dayKey(ts))) return false;
  }

  const q = lens.query.trim().toLowerCase();
  if (!q) return true;
  if ((session.title ?? "").toLowerCase().includes(q)) return true;
  return project.label.toLowerCase().includes(q) || project.path.toLowerCase().includes(q);
}

/**
 * How many sessions a directory still has when this page shows none of them.
 *
 * The page is the newest roots, so a directory whose sessions are all older
 * arrives with nothing under it. That is not an empty place — an empty place
 * never held a session. `counted` is the store's tally of the roots the
 * sidebar would show. A directory that already has rows on the page keeps
 * those and does not wear the tally: the page is what it is showing.
 */
export function heldSessions(loaded: number, counted: number | undefined): number | undefined {
  if (loaded > 0) return undefined;
  if (counted === undefined || counted <= 0) return undefined;
  return counted;
}

/**
 * A directory whose sessions are all off this page stays folded until opened.
 *
 * Opening it is what fetches them. Until then an expanded header would be a
 * blank gap under a count, which reads as the empty place this is not.
 */
export function offPageClosed(held: number | undefined, rows: number, revealed: boolean): boolean {
  return (held ?? 0) > 0 && rows === 0 && !revealed;
}

/**
 * Does this group survive the lens?
 *
 * A group with rows left is in. A group with none left is out: an empty
 * header under a list is noise, whatever emptied it. A project that never
 * held a session is a place work can start, so the unfiltered list keeps it
 * unless the reader asks for the empty ones to go, and the place they are
 * standing in stays either way. A directory that held sessions the page did
 * not reach is neither: it stays, folded, until those sessions are fetched.
 *
 * A status, a period, or a backend is a search for sessions. A project that
 * never held one cannot answer it, so it leaves with the rest. One whose
 * sessions are off the page cannot answer it either.
 *
 * A managed group is a thing of its own — a linked checkout, with the button
 * that removes it — and not a session. Hiding empty places does not take it
 * away, and the query is the reader's own words about a place, so it still
 * applies. A search for sessions does take it away: with every row filtered
 * out, its header is an empty header like any other, and a status filter that
 * finds no session in a checkout is not answered by the checkout existing.
 */
export function groupVisible(
  lens: ProjectLens,
  group: { rows: number; total: number; path: string; held?: number },
  keep?: string,
  managed?: boolean,
): boolean {
  if (group.rows > 0) return true;
  const q = lens.query.trim().toLowerCase();
  const searching = lens.status !== "all" || lens.period !== "all" || lens.type !== "";
  if (managed === true) {
    // The place the reader is standing in stays, as it does everywhere else.
    if (searching && !(keep && group.path === keep)) return false;
    return !q || group.path.toLowerCase().includes(q);
  }
  if (group.total > 0) return false;
  if (keep && group.path === keep) return true;
  // Off the page, not absent. A search for sessions cannot answer it — the
  // rows are not here — but hiding empty places does not apply, and the
  // reader's own words about the path still do.
  if ((group.held ?? 0) > 0) {
    if (searching) return false;
    return !q || group.path.toLowerCase().includes(q);
  }
  if (lens.hideEmpty) return false;
  if (searching) return false;
  if (!q) return true;
  return group.path.toLowerCase().includes(q);
}

/**
 * How many lens settings are away from the default view.
 *
 * Hiding an empty project, and grouping by day instead of by project, arrange
 * the list the reader keeps. They are not news: a chip that stays lit because
 * empty directories are hidden stops meaning anything. The button wears this
 * count for a search, a status, a period, a backend, or the wider scope — the
 * settings that change which sessions are on the list, so a reader can see
 * the wide view is on and reset it.
 */
export function lensCount(lens: ProjectLens): number {
  let n = 0;
  if (lens.query.trim().length > 0) n += 1;
  if (lens.scope !== NO_LENS.scope) n += 1;
  if (lens.status !== NO_LENS.status) n += 1;
  if (lens.period !== NO_LENS.period) n += 1;
  if (lens.type !== NO_LENS.type) n += 1;
  return n;
}

/** Whether the lens is away from the default view. */
export function lensActive(lens: ProjectLens): boolean {
  return lensCount(lens) > 0;
}

/**
 * Whether opening a directory has to change what the list is showing.
 *
 * A directory is a place, and the date view has no places in it: it cuts the
 * list by when each session last ran, so a folder the reader just picked has
 * nowhere to appear — no group to live in, and no per-project "+" to start work
 * from. Adding it there looked like the button did nothing.
 *
 * So a directory opened from the date view brings the list back to projects.
 * The reader asked to open a place; showing them places is the answer.
 */
export function needsProjectView(lens: ProjectLens): boolean {
  return lens.groupBy === "day";
}

/**
 * The backends the list actually holds.
 *
 * The type menu offers what is there and nothing else: a reader who has only
 * ever run OpenCode is not shown a choice they cannot take.
 */
export function lensTypes(backends: Iterable<string>): string[] {
  const out = new Set<string>();
  for (const b of backends) if (b) out.add(b);
  return [...out].sort();
}

/**
 * The name on a day group: today, yesterday, or the date.
 *
 * The two days a reader says out loud get said out loud; the rest are dates,
 * because "10/11" is what a reader looks for when they are hunting for
 * something that happened a while ago.
 */
export function dayLabel(day: string, now: number): string {
  if (day === dayKey(now)) return t("time.today");
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  if (day === dayKey(yesterday.getTime())) return t("time.yesterday");
  return date(new Date(`${day}T00:00:00`).getTime());
}
