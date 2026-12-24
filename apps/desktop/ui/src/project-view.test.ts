import { describe, expect, test } from "bun:test";
import {
  dayLabel,
  groupVisible,
  heldSessions,
  offPageClosed,
  lensActive,
  lensCount,
  needsProjectView,
  lensTypes,
  NO_LENS,
  partitionWorktreeGroups,
  readLens,
  sessionVisible,
  writeLens,
  type LensSession,
  type ProjectLens,
} from "./project-view";

const NOW = new Date("2026-10-21T12:00:00").getTime();

const session = (over: Partial<LensSession> = {}): LensSession => ({
  title: "修端口",
  backend: "opencode",
  lastTs: "2026-10-21T09:00:00.000Z",
  ...over,
});

const project = { label: "Beta", path: "D:\\Code\\Beta" };

/** A storage that only lives in memory. */
function memoryStorage(seed: Record<string, string> = {}) {
  const map = new Map(Object.entries(seed));
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, v),
    map,
  };
}

describe("the project lens", () => {
  test("with nothing set, every session is visible", () => {
    expect(sessionVisible(NO_LENS, session(), project, NOW)).toBe(true);
    expect(lensActive(NO_LENS)).toBe(false);
  });

  test("a query keeps what is named, and a project named keeps all of it", () => {
    const lens = { ...NO_LENS, query: "beta" };
    expect(sessionVisible(lens, session(), project, NOW)).toBe(true);
    expect(sessionVisible(lens, session(), { label: "relay", path: "E:\\Code\\relay" }, NOW)).toBe(false);
    // The path counts too: the name on the header is only its last segment.
    expect(sessionVisible(lens, session(), { label: "strata", path: "D:\\Code\\beta-core" }, NOW)).toBe(true);
  });

  test("a query also finds a session by its own title", () => {
    const lens = { ...NO_LENS, query: "端口" };
    expect(sessionVisible(lens, session({ title: "修端口" }), project, NOW)).toBe(true);
    expect(sessionVisible(lens, session({ title: "别的会话" }), project, NOW)).toBe(false);
  });

  test("a query is not a case-sensitive thing to type", () => {
    expect(sessionVisible({ ...NO_LENS, query: "BETA" }, session(), project, NOW)).toBe(true);
    expect(sessionVisible({ ...NO_LENS, query: "  beta  " }, session(), project, NOW)).toBe(true);
  });

  test("the status picks out the running, the waiting and the idle", () => {
    const busy = session({ busy: true });
    const waiting = session({ needsInput: true });
    const idle = session();
    expect(sessionVisible({ ...NO_LENS, status: "busy" }, busy, project, NOW)).toBe(true);
    // A session waiting for a decision is not running, however busy it was.
    expect(sessionVisible({ ...NO_LENS, status: "busy" }, waiting, project, NOW)).toBe(false);
    expect(sessionVisible({ ...NO_LENS, status: "waiting" }, waiting, project, NOW)).toBe(true);
    expect(sessionVisible({ ...NO_LENS, status: "waiting" }, busy, project, NOW)).toBe(false);
    expect(sessionVisible({ ...NO_LENS, status: "idle" }, idle, project, NOW)).toBe(true);
    expect(sessionVisible({ ...NO_LENS, status: "idle" }, busy, project, NOW)).toBe(false);
  });

  test("the period looks back from now, in the reader's own days", () => {
    const today = session({ lastTs: "2026-10-21T09:00:00.000Z" });
    const week = session({ lastTs: "2026-10-16T09:00:00.000Z" });
    const month = session({ lastTs: "2026-10-03T09:00:00.000Z" });
    const older = session({ lastTs: "2026-09-20T09:00:00.000Z" });
    const lens = (period: ProjectLens["period"]) => ({ ...NO_LENS, period });
    expect(sessionVisible(lens("today"), today, project, NOW)).toBe(true);
    expect(sessionVisible(lens("today"), week, project, NOW)).toBe(false);
    expect(sessionVisible(lens("week"), week, project, NOW)).toBe(true);
    expect(sessionVisible(lens("week"), month, project, NOW)).toBe(false);
    expect(sessionVisible(lens("month"), month, project, NOW)).toBe(true);
    expect(sessionVisible(lens("month"), older, project, NOW)).toBe(false);
  });

  test("the type keeps one backend and drops the other", () => {
    const lens = { ...NO_LENS, type: "acp" };
    expect(sessionVisible(lens, session({ backend: "acp" }), project, NOW)).toBe(true);
    expect(sessionVisible(lens, session({ backend: "opencode" }), project, NOW)).toBe(false);
  });

  test("a group with rows left is in, one without is out", () => {
    expect(groupVisible(NO_LENS, { rows: 2, total: 2, path: "D:\\Code\\Beta" })).toBe(true);
    // A group emptied by the lens is noise: an empty header under a list.
    expect(groupVisible(NO_LENS, { rows: 0, total: 3, path: "D:\\Code\\Beta" })).toBe(false);
  });

  test("a directory whose sessions are off the page stays, and a session search drops it", () => {
    const held = { rows: 0, total: 0, path: "D:\\Code\\agent-strata", held: 9 };
    expect(groupVisible(NO_LENS, held)).toBe(true);
    expect(groupVisible({ ...NO_LENS, hideEmpty: true }, held)).toBe(true);
    expect(groupVisible({ ...NO_LENS, query: "strata" }, held)).toBe(true);
    expect(groupVisible({ ...NO_LENS, query: "picfast" }, held)).toBe(false);
    expect(groupVisible({ ...NO_LENS, status: "busy" }, held)).toBe(false);
    expect(groupVisible({ ...NO_LENS, period: "week" }, held)).toBe(false);
    expect(groupVisible({ ...NO_LENS, type: "opencode" }, held)).toBe(false);
    // The place a new session is aimed at stays, the same as an empty one.
    expect(groupVisible({ ...NO_LENS, status: "busy" }, held, held.path)).toBe(true);
  });

  test("the off-page tally is only for a directory this page shows nothing of", () => {
    expect(heldSessions(0, 9)).toBe(9);
    expect(heldSessions(2, 9)).toBeUndefined();
    expect(heldSessions(0, 0)).toBeUndefined();
    expect(heldSessions(0, undefined)).toBeUndefined();
    expect(offPageClosed(9, 0, false)).toBe(true);
    expect(offPageClosed(9, 0, true)).toBe(false);
    expect(offPageClosed(9, 3, false)).toBe(false);
    expect(offPageClosed(undefined, 0, false)).toBe(false);
  });

  test("an empty project stays unless the reader asks for it to go", () => {
    const empty = { rows: 0, total: 0, path: "D:\\Code\\Beta" };
    expect(groupVisible(NO_LENS, empty)).toBe(true);
    expect(groupVisible({ ...NO_LENS, hideEmpty: true }, empty)).toBe(false);
  });

  test("a search for sessions drops a project that never held one", () => {
    const empty = { rows: 0, total: 0, path: "D:\\Code\\deer-flow" };
    expect(groupVisible({ ...NO_LENS, status: "waiting" }, empty)).toBe(false);
    expect(groupVisible({ ...NO_LENS, status: "busy" }, empty)).toBe(false);
    expect(groupVisible({ ...NO_LENS, status: "idle" }, empty)).toBe(false);
    expect(groupVisible({ ...NO_LENS, period: "week" }, empty)).toBe(false);
    expect(groupVisible({ ...NO_LENS, type: "opencode" }, empty)).toBe(false);
    // The place a new session is aimed at still has to be there to aim at.
    expect(groupVisible({ ...NO_LENS, status: "waiting" }, empty, empty.path)).toBe(true);
  });

  test("a managed group stays until the filter searches for sessions", () => {
    // A linked checkout: its header carries the button that removes it, so it
    // is a thing of its own and not a session. Hiding empty places does not
    // take it away, and neither does a query that names the place.
    const checkout = { rows: 0, total: 2, path: "C:\\state\\worktrees\\repo-1a2b3c\\ember-otter" };
    expect(groupVisible(NO_LENS, checkout, undefined, true)).toBe(true);
    expect(groupVisible({ ...NO_LENS, hideEmpty: true }, checkout, undefined, true)).toBe(true);
    // A checkout with no sessions at all is still a checkout.
    const bare = { rows: 0, total: 0, path: checkout.path };
    expect(groupVisible({ ...NO_LENS, hideEmpty: true }, bare, undefined, true)).toBe(true);
    // The reader's own words about a place still apply.
    expect(groupVisible({ ...NO_LENS, query: "ember" }, checkout, undefined, true)).toBe(true);
    expect(groupVisible({ ...NO_LENS, query: "willow" }, checkout, undefined, true)).toBe(false);
    // A status, a period or a backend is a search for sessions, and a checkout
    // with no row left under it answers it with an empty header.
    expect(groupVisible({ ...NO_LENS, status: "busy" }, checkout, undefined, true)).toBe(false);
    expect(groupVisible({ ...NO_LENS, status: "waiting" }, checkout, undefined, true)).toBe(false);
    expect(groupVisible({ ...NO_LENS, period: "week" }, checkout, undefined, true)).toBe(false);
    expect(groupVisible({ ...NO_LENS, type: "opencode" }, checkout, undefined, true)).toBe(false);
    expect(groupVisible({ ...NO_LENS, status: "busy" }, bare, undefined, true)).toBe(false);
    // The place the reader is standing in stays, as it does everywhere else.
    expect(groupVisible({ ...NO_LENS, status: "busy" }, checkout, checkout.path, true)).toBe(true);
    // An ordinary project is not managed, and the search takes it away too.
    expect(groupVisible({ ...NO_LENS, status: "busy" }, checkout)).toBe(false);
  });

  test("a name search keeps an empty project only when the path matches", () => {
    const empty = { rows: 0, total: 0, path: "D:\\Code\\deer-flow" };
    expect(groupVisible({ ...NO_LENS, query: "deer" }, empty)).toBe(true);
    expect(groupVisible({ ...NO_LENS, query: "picfast" }, empty)).toBe(false);
  });

  test("the project the reader is standing in stays", () => {
    const lens = { ...NO_LENS, hideEmpty: true };
    expect(groupVisible(lens, { rows: 0, total: 0, path: "D:\\Code\\Beta" }, "D:\\Code\\Beta")).toBe(true);
    expect(groupVisible(lens, { rows: 0, total: 0, path: "E:\\Code\\other" }, "D:\\Code\\Beta")).toBe(false);
  });

  test("a lens is only active when it is hiding sessions", () => {
    expect(lensActive({ ...NO_LENS, query: "   " })).toBe(false);
    expect(lensActive({ ...NO_LENS, query: "beta" })).toBe(true);
    expect(lensActive({ ...NO_LENS, status: "busy" })).toBe(true);
    expect(lensActive({ ...NO_LENS, period: "week" })).toBe(true);
    expect(lensActive({ ...NO_LENS, type: "acp" })).toBe(true);
    // Hiding empty projects and grouping by day arrange the list. They stay
    // set, and they do not announce themselves as a filter in force.
    expect(lensActive({ ...NO_LENS, hideEmpty: true })).toBe(false);
    expect(lensActive({ ...NO_LENS, groupBy: "day" })).toBe(false);
  });

  test("a directory opened from the date view brings the places back", () => {
    // The date view has no group for a folder and no per-project "+", so a
    // directory added there had nowhere to appear — the button read as doing
    // nothing. Opening one asks for places, so the list answers in places.
    expect(needsProjectView({ ...NO_LENS, groupBy: "day" })).toBe(true);
    expect(needsProjectView({ ...NO_LENS, groupBy: "project" })).toBe(false);
    expect(needsProjectView(NO_LENS)).toBe(false);
  });

  test("the count is one per axis that hides sessions, and a standing arrangement is not one", () => {
    expect(lensCount(NO_LENS)).toBe(0);
    expect(lensCount({ ...NO_LENS, query: "   " })).toBe(0);
    expect(lensCount({ ...NO_LENS, query: "beta", status: "busy", period: "week" })).toBe(3);
    expect(lensCount({ ...NO_LENS, hideEmpty: true, groupBy: "day" })).toBe(0);
    expect(lensCount({ ...NO_LENS, hideEmpty: true, query: "beta", groupBy: "day" })).toBe(1);
    expect(lensActive(NO_LENS)).toBe(lensCount(NO_LENS) > 0);
  });

  test("the lens survives a restart, and a broken one reads as no lens", () => {
    const storage = memoryStorage();
    writeLens({ ...NO_LENS, query: "beta", hideEmpty: true, period: "week" }, storage);
    expect(readLens(storage)).toEqual({ ...NO_LENS, query: "beta", hideEmpty: true, period: "week" });

    const broken = memoryStorage({ "strata.projectLens.v2": "{not json" });
    expect(readLens(broken)).toEqual(NO_LENS);

    const half = memoryStorage({ "strata.projectLens.v2": JSON.stringify({ query: 7 }) });
    expect(readLens(half)).toEqual(NO_LENS);
  });

  test("the range is part of the lens: wide counts as set, reset puts recent back", () => {
    expect(lensCount({ ...NO_LENS, scope: "all" })).toBe(1);
    expect(lensActive({ ...NO_LENS, scope: "all" })).toBe(true);
    const storage = memoryStorage();
    writeLens({ ...NO_LENS, scope: "all" }, storage);
    expect(readLens(storage).scope).toBe("all");
    writeLens(NO_LENS, storage);
    expect(readLens(storage).scope).toBe("recent");

    const junk = memoryStorage({
      "strata.projectLens.v2": JSON.stringify({ scope: "every" }),
    });
    expect(readLens(junk).scope).toBe("recent");
  });

  test("a lens from before the categories keeps what it had", () => {
    const storage = memoryStorage({
      "strata.projectLens.v1": JSON.stringify({ query: "beta", hideEmpty: true }),
    });
    expect(readLens(storage)).toEqual({ ...NO_LENS, query: "beta", hideEmpty: true });
  });

  test("one unreadable field does not throw the rest of the lens away", () => {
    const storage = memoryStorage({
      "strata.projectLens.v2": JSON.stringify({ query: "beta", period: "soon" }),
    });
    expect(readLens(storage)).toEqual({ ...NO_LENS, query: "beta", period: "all" });
  });

  test("the type menu offers the backends the list holds", () => {
    expect(lensTypes(["opencode", "opencode", "acp", ""])).toEqual(["acp", "opencode"]);
    expect(lensTypes([])).toEqual([]);
  });

  test("a day group says today and yesterday out loud", () => {
    expect(dayLabel("2026-10-21", NOW)).toBe("今天");
    expect(dayLabel("2026-10-20", NOW)).toBe("昨天");
    expect(dayLabel("2026-10-11", NOW)).not.toBe("今天");
  });

  test("worktrees leave the project sections without losing empty cleanup rows", () => {
    const groups = [
      { key: "repo", dir: "/repo" },
      { key: "wt", dir: "/state/worktrees/repo/ember" },
      { key: "empty", dir: "/state/worktrees/repo/empty" },
      { key: "none" },
    ];
    const split = partitionWorktreeGroups(groups, (dir) => dir?.startsWith("/state/worktrees/") === true);
    expect(split.projects.map((g) => g.key)).toEqual(["repo", "none"]);
    expect(split.worktrees.map((g) => g.key)).toEqual(["wt", "empty"]);
  });

  test("refusing storage falls back cleanly when reading or writing the lens", () => {
    const refusing = {
      getItem: (): string | null => {
        throw new Error("storage blocked");
      },
      setItem: (): void => {
        throw new Error("storage blocked");
      },
    };
    expect(readLens(refusing)).toEqual(NO_LENS);
    expect(() => writeLens({ ...NO_LENS, query: "beta" }, refusing)).not.toThrow();
  });
});
