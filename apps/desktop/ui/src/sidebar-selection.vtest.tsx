import { afterEach, beforeAll, expect, test, vi } from "vitest";
import { createSignal } from "solid-js";
import { render } from "solid-js/web";
import { Sidebar } from "./sidebar";
import { t, tn } from "./i18n";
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
    onLoadDir?: (dir: string) => void;
    onPin?: (dir: string) => void;
    onNewSession?: (dir?: string, worktree?: boolean) => void;
    repoOf?: string;
  } = {},
) {
  const [rows, setRows] = createSignal(initial);
  const [active, setActive] = createSignal<string | undefined>(undefined);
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
    archived: () => [],
    groups,
    pins: () => [],
    lens: () => NO_LENS,
    lensActive: () => false,
    actionErr: () => "",
    setActionErr: () => {},
    scopeCapped: () => false,
    dirLoaded: () => over.loaded?.() ?? false,
    isDeleting: () => false,
    runAction: async () => {},
    runDelete: async () => {},
    loadDirectory: (dir: string) => {
      over.onLoadDir?.(dir);
      return Promise.resolve();
    },
    togglePinned: () => {},
    refetch: () => {},
  } as unknown as SessionListCtl;
  const ws = {
    worktreeOf: () => undefined,
    repoOf: () => over.repoOf,
    toggleProjectPin: (dir: string) => over.onPin?.(dir),
    isBookmark: () => false,
    dirOpen: () => false,
    dirDraft: () => "",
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
    [{ compacting: true }, "session.status.compacting", "M14 2v5"],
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

test("a project with sessions beyond the page loads them from its own footer", async () => {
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
  const label = tn("sidebar.project.loadOlder", 2);
  await vi.waitFor(() => expect(host.textContent).toContain(label));
  [...host.querySelectorAll<HTMLElement>("button")]
    .find((el) => el.textContent?.includes(label))!
    .click();
  expect(calls).toEqual(["/tmp/proj"]);
  await vi.waitFor(() => expect(host.textContent).not.toContain(label));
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
  expect(host.querySelector('[aria-label="新建 worktree 会话"]')).toBeNull();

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
  await vi.waitFor(() => expect(document.body.textContent).toContain("新建 worktree 会话"));
  const worktree = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) => el.textContent?.includes("新建 worktree 会话"))!;
  worktree.focus();
  worktree.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  await vi.waitFor(() => expect(onNewSession).toHaveBeenCalledWith("/tmp/proj", true));
});
