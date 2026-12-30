import { afterEach, beforeAll, expect, test, vi } from "vitest";
import { createSignal } from "solid-js";
import { render } from "solid-js/web";
import { Sidebar } from "./sidebar";
import * as api from "./api";
import * as clipboard from "./clipboard";
import * as sessionDataApi from "./session-data-api";
import type { SessionData } from "./session-data-api";
import { t } from "./i18n";
import { NO_LENS } from "./project-view";
import type { SessionRow } from "./api";
import type { SessionListCtl, SidebarGroup } from "./use-session-list";
import type { WorkspaceCtl } from "./use-workspace";
import type { ConnectionsCtl } from "./use-connections";

/**
 * The list as the reader meets it: rows in a project group, a route that moves
 * the selection, and a group whose rows change under a live `<For>`. The
 * selection is the part that used to stop moving — a binding that has thrown
 * is never notified again, and the row keeps the highlight it had.
 */

let dispose: (() => void) | undefined;

beforeAll(() => {
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  HTMLElement.prototype.setPointerCapture ??= () => {};
});

afterEach(() => {
  dispose?.();
  dispose = undefined;
  vi.restoreAllMocks();
  localStorage.clear();
  document.body.innerHTML = "";
});

function session(id: string, title: string): SessionRow {
  return {
    summary: {
      session_id: id,
      backend: "opencode",
      workspace: "/tmp/proj",
      title,
      started_at: "2026-12-10T00:00:00.000Z",
      last_ts: "2026-12-10T00:00:00.000Z",
      last_seq: 1,
    },
    status: "active",
    totals: { input: 0, output: 0, cost_usd: 0, tool_calls: 0, cache_read: 0, cache_write: 0 },
  };
}

function mountSidebar(
  initial: SessionRow[],
  over: {
    count?: () => number | undefined;
    loaded?: () => boolean;
    loading?: () => boolean;
    lens?: () => typeof NO_LENS;
    onLoadDir?: (dir: string) => void;
    loadDirectory?: (dir: string) => Promise<void>;
    onPin?: (dir: string) => void;
    onSearchProject?: (dir: string) => void;
    onHidden?: (dir: string, hidden: boolean) => void;
    hiddenDirs?: () => ReadonlySet<string>;
    groups?: () => SidebarGroup[];
    onNewSession?: (dir?: string, worktree?: boolean) => void;
    onActionErr?: (message: string) => void;
    onDelete?: (id: string) => void;
    openDir?: (dir: string, knownDirs?: ReadonlySet<string>) => { dir: string; status: "added" | "exists" | "restored" } | undefined;
    isBookmark?: (dir: string) => boolean;
    onRemoveDir?: (dir: string) => void;
    repoOf?: string;
    worktree?: boolean;
    focusSession?: () => string | undefined;
    clearFocusSession?: () => void;
  } = {},
) {
  const [rows, setRows] = createSignal(initial);
  const [active, setActive] = createSignal<string | undefined>(undefined);
  const [dirOpen, setDirOpen] = createSignal(false);
  const [dirDraft, setDirDraft] = createSignal("");
  const opened: string[] = [];
  const groups = (): SidebarGroup[] => [
    {
      key: "/tmp/proj",
      label: "proj",
      title: "/tmp/proj",
      dir: "/tmp/proj",
      rows: rows(),
      total: rows().length,
      ...(over.count ? { count: over.count() } : {}),
    },
  ];
  const data = Object.assign(() => ({ sessions: rows(), more: false }), { error: undefined });
  const list = {
    data,
    sessions: () => rows(),
    sidebarSessions: () => rows(),
    types: () => [],
    archived: () => [],
    archiveHasMore: () => false,
    archiveFailed: () => false,
    groups: over.groups ?? groups,
    pins: () => [],
    lens: over.lens ?? (() => NO_LENS),
    lensActive: () => false,
    actionErr: () => "",
    setActionErr: (message: string) => over.onActionErr?.(message),
    scopeCapped: () => false,
    dirLoaded: () => over.loaded?.() ?? false,
    dirLoading: () => over.loading?.() ?? false,
    isDeleting: () => false,
    runAction: async () => {},
    runDelete: async (id: string, fn: () => Promise<void>) => {
      over.onDelete?.(id);
      await fn();
    },
    loadDirectory: (dir: string) => {
      over.onLoadDir?.(dir);
      return over.loadDirectory?.(dir) ?? Promise.resolve();
    },
    togglePinned: () => {},
    refetch: () => {},
  } as unknown as SessionListCtl;
  const ws = {
    worktreeOf: () => over.worktree ? { repo: "/tmp/repo", branch: "test" } : undefined,
    refetchWs: vi.fn(),
    repoOf: () => over.repoOf,
    toggleProjectPin: (dir: string) => over.onPin?.(dir),
    hiddenDirs: over.hiddenDirs ?? (() => new Set<string>()),
    setProjectHidden: over.onHidden,
    isBookmark: (dir: string) => over.isBookmark?.(dir) ?? false,
    removeDir: (dir: string) => over.onRemoveDir?.(dir),
    dirOpen,
    setDirOpen,
    dirDraft,
    setDirDraft,
    openDir: (raw: string, known?: ReadonlySet<string>) => over.openDir?.(raw, known),
  } as unknown as WorkspaceCtl;
  const connectionData = Object.assign(
    () => ({ connections: [], attempts: [] }),
    { error: undefined },
  );
  const conns = {
    conns: connectionData,
    phase: () => "idle",
    connected: () => false,
    connErr: () => "",
    syncShown: () => false,
    syncTicks: () => new Map(),
  } as unknown as ConnectionsCtl;

  const host = document.createElement("div");
  document.body.appendChild(host);
  dispose = render(
    () => (
      <Sidebar
        list={list}
        ws={ws}
        conns={conns}
        sidebarOpen={true}
        onToggleSidebar={() => {}}
        onOpenPalette={() => {}}
        onSearchProject={over.onSearchProject ?? (() => {})}
        fleetActive={false}
        compareWith={undefined}
        onCompare={() => {}}
        onCloseCompare={() => {}}
        onPickCompare={() => {}}
        activeId={active}
        clock={() => 0}
        onOpenSession={(id) => opened.push(id)}
        onNewSession={over.onNewSession ?? (() => {})}
        worktreeJob={() => undefined}
        onOpenFleet={() => {}}
        focusDir={() => undefined}
        clearFocusDir={() => {}}
        focusSession={over.focusSession}
        clearFocusSession={over.clearFocusSession}
      />
    ),
    host,
  );
  const rowEl = (title: string) =>
    [...host.querySelectorAll<HTMLElement>('[role="button"]')].find((el) =>
      el.textContent?.includes(title),
    );
  const highlighted = () => host.querySelector<HTMLElement>('[role="button"][aria-current="true"]');
  return { host, setActive, setRows, opened, rowEl, highlighted };
}

function enter(element: HTMLElement, key = "Enter") {
  element.focus();
  element.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
}

async function chooseItem(label: string, key = "Enter") {
  const item = await vi.waitFor(() => {
    const found = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
      .find((el) => el.textContent?.includes(label));
    expect(found).toBeDefined();
    return found!;
  });
  enter(item, key);
}

async function finishMenuExit() {
  const closing = await vi.waitFor(() => {
    const menu = document.querySelector<HTMLElement>(".menu-pop[data-closed]");
    expect(menu).not.toBeNull();
    return menu!;
  });
  // jsdom does not run the CSS exit animation that releases Kobalte's focus scope.
  const end = new Event("animationend");
  Object.defineProperty(end, "animationName", { value: getComputedStyle(closing).animationName });
  closing.dispatchEvent(end);
}

test("only project folds survive remounts and expand-all clears them", async () => {
  const row = session("ses_a", "alpha");
  const groups = () => [
    { key: "__pinned__", label: "pins", rows: [session("ses_b", "beta")], total: 1 },
    { key: "/tmp/proj", dir: "/tmp/proj", label: "proj", rows: [row], total: 1 },
  ];
  const first = mountSidebar([row], { groups });
  first.host.querySelectorAll<HTMLButtonElement>("section[data-group] h2 button:first-child")
    .forEach((button) => { if (button.hasAttribute("aria-expanded")) button.click(); });
  expect(first.rowEl("alpha")).toBeUndefined();
  expect(first.rowEl("beta")).toBeUndefined();
  dispose!();
  const second = mountSidebar([row], { groups });
  expect(second.rowEl("alpha")).toBeUndefined();
  expect(second.rowEl("beta")).toBeTruthy();
  second.host.querySelector<HTMLButtonElement>('[aria-label="展开全部文件夹"]')!.click();
  dispose!();
  expect(mountSidebar([row], { groups }).rowEl("alpha")).toBeTruthy();
});

test("project actions copy and search the full path", async () => {
  const copy = vi.spyOn(clipboard, "copyText").mockResolvedValue(true);
  const search = vi.fn();
  const row = session("ses_a", "alpha");
  const { host } = mountSidebar([row], { onSearchProject: search });
  const trigger = host.querySelector<HTMLButtonElement>('[aria-label="项目操作"]')!;
  enter(trigger);
  await chooseItem("复制项目路径");
  await vi.waitFor(() => expect(copy).toHaveBeenCalledWith("/tmp/proj"));
  enter(trigger);
  await chooseItem("在项目中搜索");
  await finishMenuExit();
  await vi.waitFor(() => expect(search).toHaveBeenCalledWith("/tmp/proj"));
});

test("hiding and undoing a project keeps its sessions intact", async () => {
  const [hidden, setHidden] = createSignal(new Set<string>());
  const row = session("ses_a", "alpha");
  const { host, rowEl } = mountSidebar([row], {
    groups: () => hidden().size ? [] : [
      { key: "/tmp/proj", dir: "/tmp/proj", label: "proj", rows: [row], total: 1 },
    ],
    hiddenDirs: hidden,
    onHidden: (dir, value) => setHidden(new Set(value ? [dir] : [])),
  });
  enter(host.querySelector<HTMLButtonElement>('[aria-label="项目操作"]')!);
  await chooseItem("隐藏项目");
  await vi.waitFor(() => expect(rowEl("alpha")).toBeUndefined());
  expect(hidden().has("/tmp/proj")).toBe(true);
  const undo = [...host.querySelectorAll<HTMLButtonElement>('[role="status"] button')]
    .find((button) => button.textContent === t("sidebar.project.undo"))!;
  undo.click();
  expect(hidden().size).toBe(0);
  await vi.waitFor(() => expect(rowEl("alpha")).toBeTruthy());
});

test("the filter menu restores an exact hidden path even when no projects remain", async () => {
  const restore = vi.fn();
  const { host } = mountSidebar([], {
    groups: () => [],
    hiddenDirs: () => new Set(["/a/proj", "/b/proj"]),
    onHidden: restore,
  });
  enter(host.querySelector<HTMLButtonElement>('[aria-label="筛选项目"]')!);
  await chooseItem("已隐藏项目", "ArrowRight");
  await chooseItem("/b/proj");
  await vi.waitFor(() => expect(restore).toHaveBeenCalledWith("/b/proj", false));
});

test("the highlighted row follows the session on screen", async () => {
  const { host, setActive, highlighted } = mountSidebar([
    session("ses_a", "alpha"),
    session("ses_b", "beta"),
  ]);
  await vi.waitFor(() => expect(host.textContent).toContain("alpha"));
  expect(highlighted()).toBeNull();

  setActive("ses_a");
  await vi.waitFor(() => expect(highlighted()?.textContent).toContain("alpha"));
  expect(highlighted()?.querySelector(".truncate")?.classList.contains("font-medium")).toBe(true);

  // The move is the whole point: the row that was selected gives the mark up,
  // and the one the route names takes it.
  setActive("ses_b");
  await vi.waitFor(() => expect(highlighted()?.textContent).toContain("beta"));
  expect(host.querySelector('[data-group] [role="button"] .truncate')?.classList.contains("font-medium")).toBe(false);
  expect(host.querySelectorAll('[aria-current="true"]')).toHaveLength(1);

  setActive(undefined);
  await vi.waitFor(() => expect(highlighted()).toBeNull());
});

test("a project only separates from its neighbour while it has visible sessions", () => {
  const { host, setRows } = mountSidebar([session("ses_a", "alpha")]);
  const group = host.querySelector<HTMLElement>("[data-group]")!;
  const header = group.querySelector<HTMLButtonElement>("h2 button")!;
  expect(group.hasAttribute("data-open-project")).toBe(true);
  header.click();
  expect(group.hasAttribute("data-open-project")).toBe(false);
  header.click();
  expect(group.hasAttribute("data-open-project")).toBe(true);
  setRows([]);
  expect(group.hasAttribute("data-open-project")).toBe(false);
});

test("status changes keep a single icon beside the title and the time at the end", () => {
  const row = session("ses_a", "alpha");
  const { rowEl, setRows } = mountSidebar([row]);
  const el = rowEl("alpha")!;
  const time = el.querySelector(".tabular-nums")!;
  const mark = el.firstElementChild!;
  for (const [state, label, glyph] of [
    [{ needs_input: true }, "session.status.needsInput", "M10.268 21"],
    [{ status: "error" }, "session.status.failed", 'y1="8"'],
    [{ retry: { attempt: 1, message: "wait" } }, "session.status.retrying", "M3 12a9"],
    [{ compacting: true }, "session.status.compacting", "m15 5-3 3-3-3"],
  ] as const) {
    setRows([{ ...row, ...state }]);
    expect(mark.querySelectorAll("svg")).toHaveLength(1);
    expect(mark.querySelector("svg")?.innerHTML).toContain(glyph);
    expect(mark.querySelector(".sr-only")?.textContent).toBe(t(label));
    expect(mark.querySelector(".rounded-sm")).toBeNull();
    expect(el.querySelector(".tabular-nums")).toBe(time);
    expect(time.textContent).toBe(t("time.now"));
  }
  setRows([row]);
  expect(mark.querySelector("svg")).toBeNull();
});

test("a press on a row opens that session", async () => {
  const { opened, rowEl } = mountSidebar([session("ses_a", "alpha"), session("ses_b", "beta")]);
  await vi.waitFor(() => expect(rowEl("beta")).toBeTruthy());
  rowEl("beta")!.click();
  expect(opened).toEqual(["ses_b"]);
});

test("a group with only hidden rows expands them from its one footer button", async () => {
  const rows = Array.from({ length: 12 }, (_, i) => session(`ses_${i}`, `alpha ${i}`));
  const groups = () => [{ key: "/tmp/proj", dir: "/tmp/proj", label: "proj", rows, total: rows.length }];
  const calls: string[] = [];
  const { host, rowEl } = mountSidebar(rows, { groups, onLoadDir: (dir) => calls.push(dir) });
  const label = t("sidebar.group.more", { n: 2 });
  await vi.waitFor(() => expect(host.textContent).toContain(label));
  expect(rowEl("alpha 11")).toBeUndefined();
  [...host.querySelectorAll<HTMLElement>("button")].find((el) => el.textContent?.includes(label))!.click();
  await vi.waitFor(() => expect(rowEl("alpha 11")).toBeTruthy());
  expect(calls).toEqual([]);
  expect(host.textContent).not.toContain(label);
  const less = t("sidebar.group.less");
  await vi.waitFor(() => expect(host.textContent).toContain(less));
  [...host.querySelectorAll<HTMLElement>("button")].find((el) => el.textContent?.includes(less))!.click();
  await vi.waitFor(() => expect(rowEl("alpha 11")).toBeUndefined());
  expect(host.textContent).toContain(label);
});

test("a project header counts unloaded older sessions when unfiltered and matches only visible rows when filtered", async () => {
  const [loaded, setLoaded] = createSignal(false);
  const [loading, setLoading] = createSignal(false);
  const { host, setRows } = mountSidebar([session("ses_a", "alpha")], {
    count: () => 4,
    loaded,
    loading,
  });
  const header = () => host.querySelector('section[data-group="/tmp/proj"] h2')!;
  await vi.waitFor(() => expect(header().textContent).toContain("4"));
  expect(host.textContent).toContain(t("sidebar.group.more", { n: 3 }));

  // While the directory request is in flight, show loading and never flash the 2000-cap notice.
  setLoading(true);
  await vi.waitFor(() => expect(host.textContent).toContain(t("sidebar.group.loading")));
  expect(host.textContent).not.toContain(t("sidebar.group.more", { n: 3 }));
  expect(host.textContent).not.toContain(t("sidebar.project.loadCapped"));

  setRows([
    session("ses_a", "alpha"),
    session("ses_b", "beta"),
    session("ses_c", "gamma"),
    session("ses_d", "delta"),
  ]);
  setLoaded(true);
  setLoading(false);
  await vi.waitFor(() => expect(host.textContent).not.toContain(t("sidebar.group.loading")));
  expect(header().textContent).toContain("4");
  expect(host.textContent).not.toContain(t("sidebar.project.loadCapped"));
});

test("a session filter keeps the header count on matched rows and hides unloaded older counts", async () => {
  const { host } = mountSidebar([session("ses_a", "alpha")], {
    count: () => 4,
    lens: () => ({ ...NO_LENS, status: "busy" }),
  });
  const header = () => host.querySelector('section[data-group="/tmp/proj"] h2')!;
  await vi.waitFor(() => expect(header().textContent).toContain("1"));
  expect(header().textContent).not.toContain("4");
  expect(host.textContent).not.toContain(t("sidebar.group.more", { n: 3 }));
});

test("opening an already listed directory spotlights it and reports that it is already in the list", async () => {
  const { host } = mountSidebar([session("ses_a", "alpha")], {
    openDir: (raw) => ({ dir: raw.trim(), status: "exists" }),
  });
  await vi.waitFor(() => expect(host.querySelector('section[data-group="/tmp/proj"]')).toBeTruthy());

  // Open the typed-path popover (browser fallback in jsdom) and submit an existing directory.
  const trigger = host.querySelector<HTMLButtonElement>(`[aria-label="${t("sidebar.project.openDirectory")}"]`)!;
  trigger.focus();
  trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  await vi.waitFor(() => expect(document.querySelector('input[placeholder="/path/to/project"]')).toBeTruthy());
  const input = document.querySelector<HTMLInputElement>('input[placeholder="/path/to/project"]')!;
  input.value = "/tmp/proj";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));

  await vi.waitFor(() =>
    expect(host.textContent).toContain(t("sidebar.project.alreadyListed", { name: "proj" })),
  );
  const section = host.querySelector<HTMLElement>('section[data-group="/tmp/proj"]')!;
  expect(section.hasAttribute("data-highlighted")).toBe(true);
  const plus = section.querySelector<HTMLButtonElement>(`[aria-label="${t("action.newSession")}"]`)!;
  expect(plus.className).toContain("opacity-100");
});

test("empty bookmarked directories keep the two-button header and put remove-from-list inside the project menu", async () => {
  const removed: string[] = [];
  const { host } = mountSidebar([], {
    isBookmark: (dir) => dir === "/tmp/proj",
    onRemoveDir: (dir) => removed.push(dir),
  });
  await vi.waitFor(() => expect(host.querySelector('section[data-group="/tmp/proj"]')).toBeTruthy());

  // No stray inline "×" button next to `···` and `+`.
  expect(host.querySelector(`[aria-label="${t("sidebar.project.removeFromList")}"]`)).toBeNull();

  const trigger = host.querySelector<HTMLButtonElement>(
    `section[data-group="/tmp/proj"] [aria-label="${t("sidebar.project.actions")}"]`,
  )!;
  trigger.focus();
  trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));

  await vi.waitFor(() =>
    expect(
      [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) =>
        el.textContent?.includes(t("sidebar.project.removeFromList")),
      ),
    ).toBeTruthy(),
  );
  const removeItem = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) =>
    el.textContent?.includes(t("sidebar.project.removeFromList")),
  )!;
  removeItem.focus();
  removeItem.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  await vi.waitFor(() => expect(removed).toEqual(["/tmp/proj"]));
});

test("a project with only older sessions loads them from the same footer button", async () => {
  const [loaded, setLoaded] = createSignal(false);
  const calls: string[] = [];
  const { host } = mountSidebar([session("ses_a", "alpha")], {
    count: () => 3,
    loaded,
    onLoadDir: (dir) => {
      calls.push(dir);
      setLoaded(true);
    },
  });
  const label = t("sidebar.group.more", { n: 2 });
  await vi.waitFor(() => expect(host.textContent).toContain(label));
  [...host.querySelectorAll<HTMLElement>("button")]
    .find((el) => el.textContent?.includes(label))!
    .click();
  expect(calls).toEqual(["/tmp/proj"]);
  await vi.waitFor(() => expect(host.textContent).not.toContain(label));
});

test("hidden and older sessions share one count, one expansion and one directory load", async () => {
  const rows = Array.from({ length: 12 }, (_, i) => session(`ses_${i}`, `alpha ${i}`));
  const groups = () => [{ key: "/tmp/proj", dir: "/tmp/proj", label: "proj", rows, total: rows.length, count: 14 }];
  const [loaded, setLoaded] = createSignal(false);
  const calls: string[] = [];
  const { host, rowEl } = mountSidebar(rows, {
    groups,
    loaded,
    onLoadDir: (dir) => {
      calls.push(dir);
      setLoaded(true);
    },
  });
  const label = t("sidebar.group.more", { n: 4 });
  await vi.waitFor(() => expect(host.textContent).toContain(label));
  [...host.querySelectorAll<HTMLElement>("button")].find((el) => el.textContent?.includes(label))!.click();
  expect(calls).toEqual(["/tmp/proj"]);
  await vi.waitFor(() => expect(rowEl("alpha 11")).toBeTruthy());
  expect(calls).toHaveLength(1);
  await vi.waitFor(() => expect(host.textContent).not.toContain(t("sidebar.group.more", { n: 4 })));
});

test("a failed directory load leaves the expanded group and brings the older count back", async () => {
  const rows = Array.from({ length: 12 }, (_, i) => session(`ses_${i}`, `alpha ${i}`));
  const groups = () => [{ key: "/tmp/proj", dir: "/tmp/proj", label: "proj", rows, total: rows.length, count: 14 }];
  const { host, rowEl } = mountSidebar(rows, {
    groups,
    loaded: () => false,
    loadDirectory: () => Promise.reject(new Error("offline")),
  });
  const both = t("sidebar.group.more", { n: 4 });
  const older = t("sidebar.group.more", { n: 2 });
  await vi.waitFor(() => expect(host.textContent).toContain(both));
  [...host.querySelectorAll<HTMLElement>("button")].find((el) => el.textContent?.includes(both))!.click();
  await vi.waitFor(() => expect(rowEl("alpha 11")).toBeTruthy());
  await vi.waitFor(() => expect(host.textContent).toContain(older));
  expect(host.textContent).not.toContain(both);
});

test("a row the group drops leaves the list, and the rest keep drawing", async () => {
  const { host, setRows, setActive, highlighted } = mountSidebar([
    session("ses_a", "alpha"),
    session("ses_b", "beta"),
  ]);
  setActive("ses_b");
  await vi.waitFor(() => expect(highlighted()?.textContent).toContain("beta"));

  setRows([session("ses_a", "alpha")]);
  await vi.waitFor(() => expect(host.textContent).not.toContain("beta"));
  expect(host.textContent).toContain("alpha");
  // Nothing is selected any more, and the row that stayed still answers.
  expect(highlighted()).toBeNull();
  setActive("ses_a");
  await vi.waitFor(() => expect(highlighted()?.textContent).toContain("alpha"));
});

test("the project menu owns pinning and the advanced worktree action", async () => {
  const onPin = vi.fn();
  const onNewSession = vi.fn();
  const { host } = mountSidebar([session("ses_a", "alpha")], {
    onPin,
    onNewSession,
    repoOf: "/tmp/proj",
  });
  await vi.waitFor(() => expect(host.textContent).toContain("alpha"));
  expect(host.querySelector('[aria-label="在新工作树中创建会话"]')).toBeNull();

  const trigger = host.querySelector<HTMLButtonElement>('[aria-label="项目操作"]')!;
  const plus = host.querySelector<HTMLButtonElement>('section[data-group="/tmp/proj"] [aria-label="新建会话"]')!;
  expect(plus.className).toContain("opacity-0");
  const openMenu = () => {
    trigger.focus();
    trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  };
  openMenu();
  await vi.waitFor(() => expect(document.body.textContent).toContain("置顶项目"));
  expect(plus.className).toContain("opacity-100");
  expect(host.querySelector('section[data-group="/tmp/proj"] > h2 > div.flex.items-center')?.className).toContain("gap-1.5");
  expect(document.body.textContent).not.toContain("独立分支和目录");
  const pin = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) => el.textContent === "置顶项目")!;
  pin.focus();
  pin.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  await vi.waitFor(() => expect(onPin).toHaveBeenCalledWith("/tmp/proj"));

  openMenu();
  await vi.waitFor(() => expect(document.body.textContent).toContain("在新工作树中创建会话"));
  const worktree = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) => el.textContent?.includes("在新工作树中创建会话"))!;
  worktree.focus();
  worktree.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  await vi.waitFor(() => expect(onNewSession).toHaveBeenCalledWith("/tmp/proj", true));
});

test("pinning preserves the row and announces its state without adding an icon", async () => {
  const [pinned, setPinned] = createSignal(false);
  const row = session("ses_a", "alpha");
  const project = { key: "/tmp/proj", dir: "/tmp/proj", label: "proj", rows: [row], total: 1 };
  const other = { key: "/tmp/other", dir: "/tmp/other", label: "other", rows: [], total: 0 };
  const { host, rowEl } = mountSidebar([row], {
    groups: () => pinned() ? [{ ...project, pinned: true }, other] : [other, project],
    onPin: () => setPinned((prev) => !prev),
  });
  const section = host.querySelector<HTMLElement>('[data-group="/tmp/proj"]')!;
  const header = section.querySelector<HTMLButtonElement>("h2 button")!;
  const trigger = section.querySelector<HTMLButtonElement>('[aria-label="项目操作"]')!;
  const original = rowEl("alpha")!;
  const iconCount = header.querySelectorAll("svg").length;
  const toggle = async (label: string) => {
    trigger.focus();
    trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    const item = await vi.waitFor(() => {
      const found = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) => el.textContent === label);
      expect(found).toBeDefined();
      return found!;
    });
    item.focus();
    item.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(trigger.getAttribute("aria-expanded")).not.toBe("true"));
  };

  expect(host.querySelector("[data-pin-divider]")).toBeNull();
  await toggle("置顶项目");
  expect(host.querySelector("[data-group]")).toBe(section);
  expect(rowEl("alpha")).toBe(original);
  expect(section.previousElementSibling?.textContent).toContain("项目");
  expect(section.previousElementSibling?.textContent).not.toContain("置顶项目");
  expect(section.nextElementSibling?.hasAttribute("data-pin-divider")).toBe(true);
  expect(header.querySelectorAll("svg")).toHaveLength(iconCount);
  expect(header.querySelector("[data-pinned]")?.className).toContain("text-primary");
  expect(header.querySelector(".sr-only")?.textContent).toBe("已置顶");
  header.click();
  expect(header.getAttribute("aria-expanded")).toBe("false");
  expect(header.querySelectorAll("svg")).toHaveLength(iconCount);
  expect(header.querySelector("[data-pinned] svg")?.getAttribute("class")).toContain("fill-primary/18");
  expect(header.querySelector(".sr-only")?.textContent).toBe("已置顶");

  await toggle("取消置顶项目");
  expect(host.querySelector("[data-group]")?.getAttribute("data-group")).toBe("/tmp/other");
  expect(header.isConnected).toBe(true);
  expect(header.getAttribute("aria-expanded")).toBe("false");
  expect(header.querySelector("[data-pinned]")).toBeNull();
  expect(header.textContent).not.toContain("已置顶");
  expect(host.querySelector("[data-pin-divider]")).toBeNull();
});

test.each(["locked", "dirty"] as const)("only explicit confirmation forces a %s worktree removal", async (reason) => {
  const remove = vi.spyOn(api, "removeWorktree").mockResolvedValueOnce(reason).mockResolvedValueOnce(reason)
    .mockResolvedValue("ok");
  const { host } = mountSidebar([session("a", "Alpha")], { worktree: true });
  // jsdom has no animationend for the dialog exit.
  host.appendChild(document.createElement("style")).textContent = "[role=dialog] { animation-name: none }";
  const button = (root: ParentNode, text: string) =>
    [...root.querySelectorAll("button")].find((b) => b.textContent?.includes(text))!;
  button(host, t("worktree.section")).click();
  const request = () => host.querySelector<HTMLButtonElement>(`[aria-label="${t("action.removeWorktree")}"]`)!.click();
  const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
  request();
  await vi.waitFor(() => expect(dialog()?.textContent).toContain(t(`worktree.${reason}`, { dir: "/tmp/proj" })));
  await vi.waitFor(() => expect(document.activeElement).toBe(button(dialog()!, t("confirm.cancel"))));
  button(dialog()!, t("confirm.cancel")).click();
  await vi.waitFor(() => expect(dialog()).toBeNull());
  expect(remove.mock.calls).toEqual([["/tmp/proj", false]]);
  request();
  await vi.waitFor(() => expect(dialog()).toBeTruthy());
  button(dialog()!, t(reason === "locked" ? "worktree.force" : "worktree.discard")).click();
  await vi.waitFor(() => expect(dialog()).toBeNull());
  expect(remove.mock.calls).toEqual([["/tmp/proj", false], ["/tmp/proj", false], ["/tmp/proj", true]]);
});

/**
 * The delete question belongs on screen the moment the menu item is chosen.
 * Reading the facts first left the window showing the bare sidebar for as long
 * as the service took to answer — a flash where the reader had asked a
 * question, and a longer one the slower the answer came.
 */
function facts(can_delete: boolean): SessionData {
  return {
    session_id: "ses_a",
    title: "alpha",
    workspace: "/tmp/proj",
    last_ts: null,
    rebuildable: 12,
    local: 0,
    rebuildable_bytes: 2048,
    local_bytes: 0,
    backend: true,
    can_delete,
  };
}

/** jsdom runs no CSS animation, so solid-presence would wait for an animationend that never comes. */
function noExitAnimation() {
  document.body.appendChild(document.createElement("style")).textContent =
    "[role=menu],[role=dialog] { animation-name: none }";
}

/** Right-click a row and choose 删除, the gesture the reader reported. */
async function askDelete(row: HTMLElement) {
  row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
  await chooseItem(t("sidebar.session.delete"));
}

const deleteDialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
const dialogButton = (root: ParentNode, text: string) =>
  [...root.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.includes(text))!;

test("the delete question opens at once and only confirms once the facts arrive", async () => {
  noExitAnimation();
  let answer: (data: SessionData) => void = () => {};
  const read = vi.spyOn(sessionDataApi, "readSessionData")
    .mockImplementation(() => new Promise<SessionData>((resolve) => { answer = resolve; }));
  const del = vi.spyOn(sessionDataApi, "deleteSession")
    .mockResolvedValue({ ok: true, backend: true, deleted: 12, local: 0 });
  const started: string[] = [];
  const { rowEl } = mountSidebar([session("ses_a", "alpha")], { onDelete: (id) => started.push(id) });

  await askDelete(rowEl("alpha")!);

  // The question is on screen while the service is still answering.
  const open = await vi.waitFor(() => {
    expect(deleteDialog()).not.toBeNull();
    return deleteDialog()!;
  });
  expect(read).toHaveBeenCalledWith("ses_a");
  expect(open.textContent).toContain(t("sidebar.session.deleteTitle", { name: "alpha" }));
  expect(open.textContent).toContain(t("sidebar.session.deleteChecking"));
  const confirm = () => dialogButton(open, t("sidebar.archived.confirm"));
  expect(confirm().disabled).toBe(true);

  // A press before the facts cannot delete on a guess about what it removes.
  confirm().click();
  expect(del).not.toHaveBeenCalled();
  expect(started).toEqual([]);

  answer(facts(true));
  await vi.waitFor(() => expect(open.textContent).toContain(t("sidebar.archived.warning.noLocal")));
  expect(open.textContent).not.toContain(t("sidebar.session.deleteChecking"));
  expect(confirm().disabled).toBe(false);
  confirm().click();
  await vi.waitFor(() => expect(del).toHaveBeenCalledWith("ses_a", false));
  expect(started).toEqual(["ses_a"]);
});

test("a failed read closes the question and says so instead of deleting blind", async () => {
  noExitAnimation();
  let fail: (error: Error) => void = () => {};
  const read = vi.spyOn(sessionDataApi, "readSessionData")
    .mockImplementation(() => new Promise<SessionData>((_resolve, reject) => { fail = reject; }));
  const del = vi.spyOn(sessionDataApi, "deleteSession")
    .mockResolvedValue({ ok: true, backend: true, deleted: 12, local: 0 });
  const reported: string[] = [];
  const { rowEl } = mountSidebar([session("ses_a", "alpha")], {
    onActionErr: (message) => reported.push(message),
  });

  await askDelete(rowEl("alpha")!);
  const open = await vi.waitFor(() => {
    expect(deleteDialog()).not.toBeNull();
    return deleteDialog()!;
  });
  expect(read).toHaveBeenCalledWith("ses_a");
  expect(open.textContent).toContain(t("sidebar.session.deleteChecking"));

  fail(new Error("offline"));
  // The question cannot be answered without the facts, so it goes and says why.
  await vi.waitFor(() => expect(reported).toEqual([t("error.sessionDelete")]));
  await vi.waitFor(() => expect(deleteDialog()).toBeNull());
  expect(del).not.toHaveBeenCalled();
});

test("a late answer for a question the reader already cancelled stays out of the window", async () => {
  noExitAnimation();
  let answer: (data: SessionData) => void = () => {};
  vi.spyOn(sessionDataApi, "readSessionData")
    .mockImplementation(() => new Promise<SessionData>((resolve) => { answer = resolve; }));
  const { rowEl } = mountSidebar([session("ses_a", "alpha")]);

  await askDelete(rowEl("alpha")!);
  const open = await vi.waitFor(() => {
    expect(deleteDialog()).not.toBeNull();
    return deleteDialog()!;
  });
  dialogButton(open, t("confirm.cancel")).click();
  await vi.waitFor(() => expect(deleteDialog()).toBeNull());

  answer(facts(false));
  await vi.waitFor(() => expect(document.body.textContent).not.toContain(t("sidebar.archived.localOnly")));
  expect(deleteDialog()).toBeNull();
});

test("a cancelled read's late failure is quiet and a reopened question ignores the old read", async () => {
  noExitAnimation();
  const reads: Array<{
    resolve: (data: SessionData) => void;
    reject: (error: Error) => void;
  }> = [];
  vi.spyOn(sessionDataApi, "readSessionData").mockImplementation(
    () =>
      new Promise<SessionData>((resolve, reject) => {
        reads.push({ resolve, reject });
      }),
  );
  const reported: string[] = [];
  const { rowEl } = mountSidebar([session("ses_a", "alpha")], {
    onActionErr: (message) => reported.push(message),
  });
  const openQuestion = () =>
    vi.waitFor(() => {
      expect(deleteDialog()).not.toBeNull();
      return deleteDialog()!;
    });
  const cancelQuestion = async () => {
    dialogButton(deleteDialog()!, t("confirm.cancel")).click();
    await vi.waitFor(() => expect(deleteDialog()).toBeNull());
  };

  await askDelete(rowEl("alpha")!);
  await openQuestion();
  await cancelQuestion();
  reads[0]!.reject(new Error("offline"));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(reported).toEqual([]);

  // A second question for the same session: the first read's late answer must
  // not fill it, and only the second read's facts may decide its label.
  await askDelete(rowEl("alpha")!);
  await openQuestion();
  await cancelQuestion();
  await askDelete(rowEl("alpha")!);
  const reopened = await openQuestion();
  reads[1]!.resolve(facts(true));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(reopened.textContent).toContain(t("sidebar.session.deleteChecking"));
  expect(reopened.textContent).not.toContain(t("sidebar.archived.warning.noLocal"));
  reads[2]!.resolve(facts(false));
  await vi.waitFor(() => expect(deleteDialog()!.textContent).toContain(t("sidebar.archived.localOnly")));
});

test("focusing a newly created session waits for it to arrive, unfolds its project, and scrolls it into view", async () => {
  const [focus, setFocus] = createSignal<string | undefined>("ses_new");
  const cleared = vi.fn(() => setFocus(undefined));
  // Pre-fold the project so we also verify unfolding.
  localStorage.setItem("strata.projectFolds", JSON.stringify(["/tmp/proj"]));
  const { host, setRows } = mountSidebar([session("ses_old", "existing")], {
    focusSession: focus,
    clearFocusSession: cleared,
  });

  // Before the refetch lands, focusSession stays armed.
  expect(cleared).not.toHaveBeenCalled();

  const scrolled: HTMLElement[] = [];
  const origScroll = HTMLElement.prototype.scrollIntoView;
  HTMLElement.prototype.scrollIntoView = function (this: HTMLElement) {
    scrolled.push(this);
  };
  try {
    setRows([session("ses_new", "brand new"), session("ses_old", "existing")]);
    await vi.waitFor(() => expect(cleared).toHaveBeenCalledTimes(1));
    await vi.waitFor(() =>
      expect(scrolled.some((el) => el.dataset.sessionId === "ses_new")).toBe(true),
    );
    const target = host.querySelector<HTMLElement>('[data-session-id="ses_new"]');
    expect(target).toBeTruthy();
  } finally {
    HTMLElement.prototype.scrollIntoView = origScroll;
  }
});
