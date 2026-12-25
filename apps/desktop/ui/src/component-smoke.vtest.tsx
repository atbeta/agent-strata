import { beforeAll, expect, test, vi } from "vitest";
import { createSignal } from "solid-js";
import { render } from "solid-js/web";
import { emptySessionView, type FileChangeView, type Turn } from "@agent-strata/projector";
import { TurnBlock } from "./transcript";
import { TranscriptView, type TranscriptApi } from "./transcript-view";
import { PlanStrip } from "./plan-strip";
import { writePlanChoice } from "./plan-progress";
import { SessionRail } from "./session-rail";
import { SessionDetail } from "./session-detail";
import * as sessionHeader from "./session-header";
import * as sessionRail from "./session-rail";
import { rememberView } from "./view-cache";
import { SessionEmpty } from "./session-empty";
import { DisclosureContext } from "./disclosure";
import { Segmented } from "./settings-blocks";
import { locale, setLocale, t } from "./i18n";
import * as clipboard from "./clipboard";
import type { DevProcesses } from "./dev-processes";
import type { SessionRowSummary } from "./pane-stage";

/**
 * A component that crashes during setup — a resource whose source reads a
 * const declared below it, a signal the JSX spells wrong — fails nothing in
 * `bun test`, because the suite there never mounts one. These tests exist so
 * a mount-time ReferenceError or render crash is a CI failure, not a report.
 */

beforeAll(() => {
  // jsdom does not implement ResizeObserver; the rail measures its column.
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  // The transcript's virtual list watches visibility the same way.
  globalThis.IntersectionObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
    takeRecords() {
      return [];
    }
  } as unknown as typeof IntersectionObserver;
  Element.prototype.scrollIntoView ??= () => {};
  // jsdom has no matchMedia; the rail asks it whether motion is welcome.
  window.matchMedia ??= ((query: string) => ({
    matches: false,
    media: query,
    addEventListener() {},
    removeEventListener() {},
  })) as unknown as typeof window.matchMedia;
  // No service is listening: reads land as connection failures, the same
  // state the app itself boots through while the sidecar warms up.
  vi.stubGlobal("fetch", () => Promise.reject(new Error("offline")));
  vi.stubGlobal(
    "EventSource",
    class {
      close() {}
      addEventListener() {}
      set onmessage(_v: unknown) {}
    },
  );
});

const devStub = {
  processes: () => [],
  running: () => 0,
  count: () => 0,
  commands: () => [],
  stop: async () => {},
  forget: async () => {},
  refetch: async () => {},
} as unknown as DevProcesses;

test("PlanStrip mounts and draws a cancelled step as struck", () => {
  const host = document.createElement("div");
  // A plan with nothing in flight starts collapsed; pin it open the way a
  // reader's saved choice would.
  writePlanChoice("ses_x", true);
  render(
    () => (
      <PlanStrip
        sessionId="ses_x"
        generating={false}
        plan={[
          { content: "landed", status: "completed" },
          { content: "dropped", status: "cancelled" },
          { content: "waiting", status: "pending" },
        ]}
      />
    ),
    host,
  );
  const rows = [...host.querySelectorAll("li")];
  expect(rows.map((r) => r.textContent)).toEqual(
    expect.arrayContaining([expect.stringContaining("dropped")]),
  );
  const dropped = rows.find((r) => r.textContent?.includes("dropped"));
  expect(dropped?.querySelector(".line-through")).toBeTruthy();
});

test("PlanStrip dims in_progress when idle and only offers dismiss while idle", () => {
  const host = document.body.appendChild(document.createElement("div"));
  const liveHost = document.body.appendChild(document.createElement("div"));
  writePlanChoice("ses_idle_plan", true);
  let dismissed = 0;
  let disposeIdle: (() => void) | undefined;
  let disposeLive: (() => void) | undefined;
  try {
    disposeIdle = render(
      () => (
        <PlanStrip
          sessionId="ses_idle_plan"
          generating={false}
          plan={[{ content: "stale step", status: "in_progress" }]}
          onDismiss={() => {
            dismissed += 1;
          }}
        />
      ),
      host,
    );
    // Idle in_progress must NOT paint a bright live green dot.
    expect(host.querySelector(".bg-status-active")).toBeNull();
    const dismissBtn = host.querySelector<HTMLButtonElement>('button[aria-label="隐藏计划"], button[aria-label="Hide plan"]')!;
    expect(dismissBtn).toBeTruthy();
    dismissBtn.click();
    expect(dismissed).toBe(1);

    writePlanChoice("ses_live_plan", true);
    disposeLive = render(
      () => (
        <PlanStrip
          sessionId="ses_live_plan"
          generating={true}
          plan={[{ content: "active step", status: "in_progress" }]}
          onDismiss={() => {}}
        />
      ),
      liveHost,
    );
    expect(liveHost.querySelector(".bg-status-active")).toBeTruthy();
    expect(liveHost.querySelector('button[aria-label="隐藏计划"], button[aria-label="Hide plan"]')).toBeNull();
  } finally {
    disposeIdle?.();
    disposeLive?.();
    host.remove();
    liveHost.remove();
  }
});

const edit: FileChangeView = {
  path: "src/alpha.ts",
  change: "modify",
  count: 1,
  additions: 3,
  deletions: 1,
  unexplained: false,
  edits: [{ change: "modify", additions: 3, deletions: 1, turn_index: -1 }],
};

const railProps = (view: ReturnType<typeof emptySessionView>, opencode: boolean) => ({
  sessionId: () => view.session_id,
  view: () => view,
  opencode: () => opencode,
  open: () => true,
  tab: () => "changes" as const,
  onSelectTab: () => {},
  onClose: () => {},
  onJumpToTurn: () => {},
  onCite: () => {},
  dev: devStub,
  vcs: () => undefined,
});

test("SessionRail mounts the session pane for a non-OpenCode backend", () => {
  const view = emptySessionView("acp:s1", "acp");
  view.files_changed.push(edit);
  const host = document.createElement("div");
  render(() => <SessionRail {...railProps(view, false)} />, host);
  expect(host.textContent).toContain("alpha.ts");
});

test("a change with no counted lines does not print a zero stat", () => {
  const view = emptySessionView("acp:zeros", "acp");
  view.files_changed.push(
    {
      path: "src/collapse.vue",
      change: "modify",
      count: 1,
      additions: 0,
      deletions: 0,
      unexplained: true,
      edits: [{ change: "modify", additions: 0, deletions: 0, turn_index: -1 }],
    },
    {
      path: "src/counted.vue",
      change: "modify",
      count: 2,
      additions: 4,
      deletions: 1,
      unexplained: true,
      edits: [
        { change: "modify", additions: 4, deletions: 1, turn_index: -1 },
        { change: "modify", additions: 0, deletions: 0, turn_index: -1 },
      ],
    },
  );
  const host = document.createElement("div");
  render(() => <SessionRail {...railProps(view, false)} />, host);
  const row = (name: string) =>
    [...host.querySelectorAll("li")].find((el) => el.textContent?.includes(name));
  // The file stays. The "≥+0 −0" that used to fill the list does not.
  expect(row("collapse.vue")?.textContent).toContain("collapse.vue");
  expect(row("collapse.vue")?.textContent).not.toContain("≥");
  expect(row("collapse.vue")?.textContent).not.toContain("+0");
  // A lower bound that actually counted something is still said.
  expect(row("counted.vue")?.textContent).toContain("≥+");
  expect(row("counted.vue")?.textContent).toContain("4");
});

test("SessionRail mounts for an OpenCode session on the default source", () => {
  const view = emptySessionView("opencode:s2", "opencode");
  view.files_changed.push(edit);
  const host = document.createElement("div");
  render(() => <SessionRail {...railProps(view, true)} />, host);
  // Default source is "session": the file record renders, not a git fetch.
  expect(host.textContent).toContain("alpha.ts");
});

test("SessionRail places panel tabs in the single header row and switches cleanly", async () => {
  const view = emptySessionView("opencode:launcher", "opencode");
  view.files_changed.push(edit);
  const [tab, setTab] = createSignal<string>("changes");
  const [open, setOpen] = createSignal(true);
  const host = document.createElement("div");
  document.body.appendChild(host);
  const dispose = render(
    () => <SessionRail {...railProps(view, true)} tab={tab} open={open} onSelectTab={setTab} />,
    host,
  );
  const panelButton = (label: string) =>
    [...host.querySelectorAll("button")].find((button) => button.textContent?.includes(label));
  const tabList = () => host.querySelector('[role="tablist"][aria-label="切换面板"]');
  const tabButton = (label: string) =>
    [...(tabList()?.querySelectorAll("button") ?? [])].find((button) => button.textContent?.includes(label));

  expect(tabList()?.textContent).toContain("改动");
  expect(tabList()?.textContent).toContain("文件");
  expect(tabList()?.textContent).toContain("后台");
  expect(tabButton("改动")?.textContent).toContain("1");
  expect(host.textContent).not.toContain("选择面板");
  panelButton("alpha.ts")?.click();
  expect(panelButton("alpha.ts")?.getAttribute("aria-current")).toBe("true");

  tabButton("后台")?.click();
  expect(tab()).toBe("background");
  expect(tabButton("后台")?.getAttribute("aria-selected")).toBe("true");
  expect(host.textContent).toContain("当前会话暂无后台进程");

  setOpen(false);
  await new Promise((resolve) => setTimeout(resolve, 160));
  setOpen(true);
  expect(host.textContent).toContain("当前会话暂无后台进程");

  tabButton("改动")?.click();
  expect(tab()).toBe("changes");
  expect(host.textContent).toContain("alpha.ts");
  expect(panelButton("alpha.ts")?.getAttribute("aria-current")).toBe("true");
  dispose();
  host.remove();
});

test("SessionRail measures its mounted parent instead of the window", async () => {
  const view = emptySessionView("acp:geometry", "acp");
  const host = document.createElement("div");
  Object.defineProperty(host, "clientWidth", { value: 660, configurable: true });
  localStorage.setItem("strata.rail-width", "700");
  const dispose = render(() => <SessionRail {...railProps(view, false)} />, host);
  await Promise.resolve();
  const rail = host.querySelector("aside")!;
  expect(rail.style.width).toBe("409px");
  expect(rail.querySelector('[role="separator"]')?.getAttribute("aria-valuemax")).toBe("409");
  dispose();
});

test("SessionRail holds its mount for the exit, then leaves", async () => {
  const view = emptySessionView("acp:exit", "acp");
  const [open, setOpen] = createSignal(true);
  const host = document.createElement("div");
  const dispose = render(() => <SessionRail {...railProps(view, false)} open={open} />, host);
  expect(host.querySelector("aside")?.className).toContain("rail-in");
  setOpen(false);
  // The close is answered at once in the class, but the aside stays for the fade.
  expect(host.querySelector("aside")?.className).toContain("rail-out");
  await new Promise((r) => setTimeout(r, 200));
  expect(host.querySelector("aside")).toBeNull();
  dispose();
});

test("a scheduled prompt keeps its source in the user bubble, not its wire text", () => {
  const turn: Turn = {
    turn_id: "scheduled",
    user: [{ type: "text", text: "[scheduled: 测试定时任务]\n\n看到只需要回复一个 OK" }],
    assistant: [],
    tool_calls: [],
  };
  const host = document.createElement("div");
  const dispose = render(() => <TurnBlock turn={turn} />, host);
  const message = host.querySelector('[data-message-role="user"]');
  const source = host.querySelector('[data-message-source="scheduled"]');
  expect(source?.textContent).toContain("定时任务");
  expect(source?.textContent).toContain("测试定时任务");
  expect(message?.textContent).toContain("看到只需要回复一个 OK");
  expect(message?.textContent).not.toContain("[scheduled:");
  expect(turn.user?.[0]).toEqual({
    type: "text",
    text: "[scheduled: 测试定时任务]\n\n看到只需要回复一个 OK",
  });
  dispose();
});

function actionLabels(host: HTMLElement) {
  return [...host.querySelectorAll(".message-actions [aria-label]")].map((el) => el.getAttribute("aria-label"));
}

test("a queued turn without an inbox keeps edit, revert, and fork", () => {
  setLocale("en");
  const turn: Turn = {
    turn_id: "queued-v1",
    user: [{ type: "text", text: "follow up" }],
    assistant: [],
    tool_calls: [],
  };
  const host = document.createElement("div");
  const dispose = render(
    () => (
      <TurnBlock
        turn={turn}
        queued={() => true}
        onEdit={() => {}}
        onRevert={() => {}}
        onFork={() => {}}
      />
    ),
    host,
  );
  const labels = actionLabels(host);
  expect(labels).toContain("Edit");
  expect(labels).toContain("Revert");
  expect(labels).toContain("Fork");
  expect(labels).not.toContain("Withdraw queued message");
  dispose();
});

test("a queued turn that can be withdrawn offers that, and withholds revert and fork", () => {
  setLocale("en");
  const turn: Turn = {
    turn_id: "queued-v2",
    user: [{ type: "text", text: "follow up" }],
    assistant: [],
    tool_calls: [],
  };
  const host = document.createElement("div");
  const dispose = render(
    () => (
      <TurnBlock
        turn={turn}
        queued={() => true}
        onEdit={() => {}}
        onRevert={() => {}}
        onFork={() => {}}
        onEditQueued={() => {}}
        onCancelQueued={() => {}}
      />
    ),
    host,
  );
  const labels = actionLabels(host);
  expect(labels).toContain("Edit");
  expect(labels).toContain("Withdraw queued message");
  expect(labels).not.toContain("Revert");
  expect(labels).not.toContain("Fork");
  dispose();
});

test("a queued turn shows its badge, and an unqueued one does not", () => {
  setLocale("zh");
  const turn: Turn = {
    turn_id: "queued",
    user: [{ type: "text", text: "follow up" }],
    assistant: [],
    tool_calls: [],
  };
  const queuedHost = document.createElement("div");
  const disposeQueued = render(() => <TurnBlock turn={turn} queued={() => true} />, queuedHost);
  const badge = queuedHost.querySelector('[data-message-source="queued"]');
  expect(badge?.textContent).toContain("排队中");
  disposeQueued();

  const plainHost = document.createElement("div");
  const disposePlain = render(() => <TurnBlock turn={turn} queued={() => false} />, plainHost);
  expect(plainHost.querySelector('[data-message-source="queued"]')).toBeNull();
  disposePlain();
});

test("the segmented indicator follows keyboard selection of unequal-width labels", () => {
  const host = document.createElement("div");
  document.body.append(host);
  const [value, setValue] = createSignal("a");
  const options = [{ id: "a", label: "A" }, { id: "b", label: "Second" }];
  const dispose = render(() => <Segmented label="Test" options={options} value={value()} onChange={setValue} />, host);
  const [first, second] = host.querySelectorAll("button");
  Object.defineProperties(second!, { offsetLeft: { value: 41 }, offsetWidth: { value: 83 } });
  first!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
  expect(document.activeElement).toBe(second);
  expect(second!.getAttribute("aria-checked")).toBe("true");
  const indicator = host.querySelector<HTMLElement>(".segment-indicator");
  expect(indicator?.style.transform).toBe("translateX(41px)");
  expect(indicator?.style.width).toBe("83px");
  dispose();
  host.remove();
});

test.each([
  { tool: "bash", output: "\x1b[32mok\x1b[0m", expected: "ok" },
  { tool: "bash", output: "", expected: "bun run lint" },
  { tool: "terminal_read", output: JSON.stringify({ output: "ready" }), expected: "ready" },
  { tool: "read", output: "export const n = 2;", expected: "export const n = 2;" },
])("the expanded $tool header copies $expected without collapsing the output", async ({ tool, output, expected }) => {
  const turn: Turn = {
    turn_id: "copy-tool",
    user: [],
    assistant: [],
    tool_calls: [{ call_id: "copy", tool, input: { command: "bun run lint" }, status: "ok", output }],
  };
  const host = document.body.appendChild(document.createElement("div"));
  const copy = vi.spyOn(clipboard, "copyText").mockResolvedValue(true);
  const dispose = render(() => <TurnBlock turn={turn} />, host);
  try {
    const row = host.querySelector<HTMLElement>('[role="button"][aria-expanded]')!;
    const label = output ? t("tool.copyOutput") : t("tool.copyCommand");
    const selector = `button[aria-label="${label}"]`;
    expect(host.querySelector(selector)).toBeNull();
    row.click();
    const button = host.querySelector<HTMLButtonElement>(selector)!;
    expect(row.contains(button)).toBe(false);
    expect(row.parentElement!.contains(button)).toBe(true);
    button.click();
    expect(copy).toHaveBeenCalledWith(expected);
    await vi.waitFor(() => expect(button.getAttribute("aria-label")).toBe(t("payload.copied")));
    expect(row.getAttribute("aria-expanded")).toBe("true");
    row.click();
    expect(button.isConnected).toBe(false);
  } finally {
    dispose();
    copy.mockRestore();
    host.remove();
  }
});

test("back to latest follows generation while reading history and disappears on return", () => {
  const host = document.body.appendChild(document.createElement("div"));
  const [generating, setGenerating] = createSignal(false);
  const turns: Turn[] = ["first", "last"].map((turn_id) => ({ turn_id, user: [], assistant: [], tool_calls: [] }));
  let api!: TranscriptApi;
  const dispose = render(() => (
    <TranscriptView
      paneId="latest-pane"
      sessionId="latest-session"
      turns={turns}
      ready
      nav={false}
      empty={null}
      generating={generating()}
      renderTurn={(turn) => <p>{turn().turn_id}</p>}
      api={(handle) => { api = handle; }}
    />
  ), host);
  try {
    const latest = () => host.querySelector<HTMLButtonElement>(`button[aria-label="${t("nav.latest")}"]`);
    expect(latest()).toBeNull();
    api.jumpToIndex(0);
    const button = latest()!;
    expect(button.querySelector("svg")).not.toBeNull();
    expect(button.querySelector(".tool-dot")).toBeNull();
    setGenerating(true);
    expect(latest()).toBe(button);
    expect(button.querySelectorAll(".tool-dot")).toHaveLength(3);
    setGenerating(false);
    expect(button.querySelector(".tool-dot")).toBeNull();
    setGenerating(true);
    button.click();
    expect(latest()).toBeNull();
  } finally {
    dispose();
    host.remove();
  }
});

test("each resolved replay follows its tail and leaves the live reading intact", () => {
  const host = document.body.appendChild(document.createElement("div"));
  const live: Turn[] = ["a", "b", "c"].map((turn_id) => ({ turn_id, user: [], assistant: [], tool_calls: [] }));
  const [snapshot, setSnapshot] = createSignal<Turn[]>();
  let api!: TranscriptApi;
  let following = false;
  const dispose = render(() => (
    <TranscriptView
      paneId="replay-pane"
      sessionId="replay-session"
      turns={snapshot() ?? live}
      replay={snapshot() !== undefined}
      ready
      nav={false}
      empty={null}
      generating={false}
      renderTurn={(turn) => <p>{turn().turn_id}</p>}
      api={(handle) => { api = handle; }}
      onScrollGate={(gate) => { following = gate.following; }}
    />
  ), host);
  try {
    api.jumpToIndex(0);
    expect(following).toBe(false);
    setSnapshot(live.slice(0, 2));
    expect(following).toBe(true);
    api.jumpToIndex(0);
    expect(following).toBe(false);
    // A reply and its prompt can have the same turn ids and count.
    setSnapshot(live.slice(0, 2));
    expect(following).toBe(true);
    setSnapshot(undefined);
    expect(following).toBe(false);
  } finally {
    dispose();
    host.remove();
  }
});

test("a closing tool is inert and a quick reopen cancels its exit", () => {
  const turn: Turn = {
    turn_id: "disclosure",
    user: [],
    assistant: [],
    tool_calls: [{ call_id: "disclose", tool: "read", input: { path: "a.ts" }, status: "ok", output: "hello" }],
  };
  const host = document.createElement("div");
  document.body.append(host);
  const dispose = render(() => <TurnBlock turn={turn} />, host);
  const row = host.querySelector<HTMLElement>('[role="button"][aria-expanded]')!;
  row.click();
  expect(row.getAttribute("aria-expanded")).toBe("true");
  row.click();
  expect(row.getAttribute("aria-expanded")).toBe("false");
  const body = host.querySelector<HTMLElement>(".expand-out");
  expect(body?.inert).toBe(true);
  const end = () => body!.dispatchEvent(Object.assign(new Event("animationend"), { animationName: "expand-out" }));
  row.click();
  end();
  expect(host.textContent).toContain("hello");
  expect(host.querySelector(".expand-out")).toBeNull();
  row.click();
  end();
  expect(host.textContent).not.toContain("hello");
  const media = vi.spyOn(window, "matchMedia").mockReturnValue({ matches: true } as MediaQueryList);
  row.click();
  row.click();
  expect(host.querySelector(".expand-out")).toBeNull();
  expect(host.textContent).not.toContain("hello");
  media.mockRestore();
  dispose();
  host.remove();
});

test("empty sessions offer localized drafts only where a composer is attached", () => {
  const previous = locale();
  const host = document.body.appendChild(document.createElement("div"));
  const pick = vi.fn();
  const dispose = render(() => (
    <SessionEmpty workspace="/work/demo" hints={{ mention: true, command: false }} onPick={pick} />
  ), host);
  try {
    expect([...host.querySelectorAll("kbd")].map((el) => el.textContent)).toEqual([
      "@",
      "Shift",
      expect.stringMatching(/^(Return|Enter)$/),
    ]);
    expect(host.querySelectorAll("button")).toHaveLength(3);
    setLocale("en");
    host.querySelector("button")!.click();
    expect(pick).toHaveBeenCalledWith("Explain this project");
  } finally {
    dispose();
    host.remove();
    setLocale(previous);
  }
  const peer = render(() => <SessionEmpty workspace="/work/demo" />, host);
  expect(host.textContent).toContain("demo");
  expect(host.querySelector("button, kbd, img")).toBeNull();
  peer();
});

test("a live tool settling does not wait for the manual collapse animation", () => {
  const [turn, setTurn] = createSignal<Turn>({
    turn_id: "running",
    assistant: [],
    tool_calls: [{ call_id: "live", tool: "read", input: { path: "a.ts" }, status: "pending" }],
  });
  const host = document.createElement("div");
  const choices = new Map([["call:live", true]]);
  const mount = () => render(() => (
    <DisclosureContext.Provider value={choices}>
      <TurnBlock turn={turn()} live={() => true} />
    </DisclosureContext.Provider>
  ), host);
  const dispose = mount();
  const row = host.querySelector('[role="button"][aria-expanded]')!;
  expect(row.getAttribute("aria-expanded")).toBe("true");
  expect(row.classList.contains("tool-settled")).toBe(false);
  setTurn((prev) => ({ ...prev, tool_calls: [{ ...prev.tool_calls[0]!, status: "ok" }] }));
  expect(row.classList.contains("tool-settled")).toBe(true);
  expect(host.querySelector('[role="button"][aria-expanded]') === row).toBe(true);
  expect(host.querySelector(".tool-dot")).toBeNull();
  expect(row.getAttribute("aria-expanded")).toBe("false");
  expect(host.querySelector(".expand-out")).toBeNull();
  dispose();
  const remount = mount();
  expect(host.querySelector('[role="button"][aria-expanded]')?.getAttribute("aria-expanded")).toBe("false");
  remount();
});

test("the main transcript uses category colour without hiding a failed tool", () => {
  const turn: Turn = {
    turn_id: "semantic-colour",
    user: [{ type: "text", text: "read the file" }],
    assistant: [],
    tool_calls: [
      { call_id: "read-ok", tool: "read", input: { path: "a.ts" }, status: "ok" },
    ],
  };
  const host = document.createElement("div");
  const dispose = render(() => <TurnBlock turn={turn} />, host);
  const bubble = host.querySelector('[data-message-role="user"] > div.rounded-xl');
  expect(bubble?.className).toContain("border-event-user/25");
  expect(bubble?.className).toContain("bg-event-user/10");
  expect(host.querySelectorAll(".text-event-tool")).toHaveLength(2);
  expect(host.querySelector(".tool-settled > .tool-subject")?.textContent).toBe("a.ts");
  dispose();

  turn.tool_calls[0]!.status = "error";
  const failedHost = document.createElement("div");
  const disposeFailed = render(() => <TurnBlock turn={turn} />, failedHost);
  expect(failedHost.querySelectorAll(".text-event-tool")).toHaveLength(0);
  expect(failedHost.querySelector(".tool-settled")).toBeNull();
  expect(failedHost.querySelectorAll(".text-destructive").length).toBeGreaterThanOrEqual(2);
  disposeFailed();
});

test("tool rows can clip directories separately without changing paths or commands", () => {
  const path = "/work/桌面/src/session.tsx";
  const win = "C:\\work\\src\\session.tsx";
  const command = "cat /work/src/session.tsx";
  const turn: Turn = {
    turn_id: "paths",
    assistant: [],
    tool_calls: [
      { call_id: "r", tool: "read", input: { filePath: path }, status: "ok" },
      { call_id: "e", tool: "edit", input: { file_path: win }, status: "ok" },
      { call_id: "b", tool: "bash", input: { command }, status: "ok" },
    ],
  };
  const host = document.createElement("div");
  const dispose = render(() => <TurnBlock turn={turn} />, host);
  const rows = Array.from(host.querySelectorAll<HTMLElement>(".tool-subject"));
  expect(rows.map((row) => row.textContent)).toEqual([path, win, command]);
  expect(rows.map((row) => row.title)).toEqual([path, win, command]);
  expect(rows.map((row) => row.querySelector("bdi")?.textContent)).toEqual([
    "/work/桌面/src/", "C:\\work\\src\\", undefined,
  ]);
  dispose();
});

test("a run summarizes before the turn ends and folds only when the writer moves on", () => {
  const [live, setLive] = createSignal(true);
  const [turn, setTurn] = createSignal<Turn>({
    turn_id: "read-group",
    assistant: [{ msg_id: "a", content: [], stop_reason: "tool-calls" }],
    tool_calls: Array.from({ length: 4 }, (_, i) => ({
      call_id: String(i), msg_id: "a", tool: "read", input: { path: "index.ts" },
      status: i === 3 ? "pending" : "ok",
    })),
  });
  const host = document.body.appendChild(document.createElement("div"));
  const dispose = render(() => <TurnBlock turn={turn()} live={live} />, host);
  const header = host.querySelector<HTMLButtonElement>('button[aria-expanded="true"]')!;
  expect(header.textContent).toContain("4");
  setTurn((prev) => ({ ...prev, tool_calls: prev.tool_calls.map((c) => ({ ...c, status: "ok" })) }));
  expect(header.textContent).toContain(locale() === "zh" ? "读取 1 个文件" : "Read 1 file");
  expect(header.getAttribute("aria-expanded")).toBe("true");
  setTurn((prev) => ({
    ...prev, assistant: [...prev.assistant, { content: [{ type: "text", text: "Next step" }], partial: true }],
  }));
  expect(header.getAttribute("aria-expanded")).toBe("false");
  expect(host.querySelectorAll(".tool-subject")).toHaveLength(0);
  header.click();
  expect(header.getAttribute("aria-expanded")).toBe("true");
  setLive(false);
  expect(header.textContent).toContain(locale() === "zh" ? "读取 1 个文件" : "Read 1 file");
  expect(header.getAttribute("aria-expanded")).toBe("true");
  expect(host.querySelectorAll(".tool-subject")).toHaveLength(4);
  dispose();
  host.remove();
});

test("short runs on adjacent tool-only messages stay separate", () => {
  const turn: Turn = {
    turn_id: "consecutive",
    assistant: [
      { msg_id: "a", content: [], stop_reason: "tool-calls" },
      { msg_id: "b", content: [], stop_reason: "tool-calls" },
      { msg_id: "c", content: [{ type: "text", text: "Checking the result" }], stop_reason: "tool-calls" },
      { msg_id: "d", content: [{ type: "thinking", text: "One more check" }], stop_reason: "tool-calls" },
    ],
    tool_calls: ["a", "a", "b", "b", "c", "c", "d", "d", "d", "d"].map((msg_id, i) => ({
      call_id: String(i), msg_id, tool: "read", input: { path: i + ".ts" }, status: i === 9 ? "error" : "ok",
    })),
  };
  const host = document.createElement("div");
  const dispose = render(() => <TurnBlock turn={turn} live={() => true} />, host);
  expect(host.textContent).toContain("Checking the result");
  expect(Array.from(host.querySelectorAll(".tool-subject"), (row) => row.textContent)).toEqual([
    "0.ts", "1.ts", "2.ts", "3.ts", "4.ts", "5.ts", "6.ts", "7.ts", "8.ts", "9.ts",
  ]);
  dispose();
});

test("a manually folded run cannot hide a later failure before or after attribution", () => {
  const [turn, setTurn] = createSignal<Turn>({
    turn_id: "separate-runs",
    assistant: [{ msg_id: "a", content: [], stop_reason: "tool-calls" }],
    tool_calls: Array.from({ length: 4 }, (_, i) => ({
      call_id: String(i), msg_id: "a", tool: "read", input: { path: i + ".ts" }, status: "ok",
    })),
  });
  const host = document.body.appendChild(document.createElement("div"));
  const dispose = render(() => <TurnBlock turn={turn()} live={() => true} />, host);
  try {
    const header = host.querySelector<HTMLButtonElement>('button[aria-expanded="true"]')!;
    header.click();
    expect(host.querySelectorAll(".tool-subject")).toHaveLength(0);
    const first = turn();
    const failed: Turn["tool_calls"][number] = {
      call_id: "failed", msg_id: "b", tool: "read", input: { path: "missing.ts" },
      status: "error", output: "File not found",
    };
    // The call can arrive before the message that owns it.
    setTurn({ ...first, tool_calls: [...first.tool_calls, failed] });
    const checkFailure = () => {
      expect(header.getAttribute("aria-expanded")).toBe("false");
      expect(header.textContent).toContain(locale() === "zh" ? "读取 4 个文件" : "Read 4 files");
      expect(host.querySelectorAll(".tool-subject")).toHaveLength(1);
      expect(host.querySelector(".tool-subject")?.textContent).toBe("missing.ts");
      expect(host.textContent).toContain("File not found");
    };
    checkFailure();
    setTurn((prev) => ({
      ...prev,
      assistant: [...prev.assistant, { msg_id: "b", content: [], stop_reason: "tool-calls" }],
    }));
    checkFailure();
  } finally {
    dispose();
    host.remove();
  }
});

test("a folded tool run stays prominent while its child is busy or failed", () => {
  const [status, setStatus] = createSignal("busy");
  const turn: Turn = {
    turn_id: "group",
    assistant: [],
    tool_calls: Array.from({ length: 4 }, (_, i) => ({
      call_id: String(i), tool: "task", input: {}, status: "ok", child_session_id: "child",
    })),
  };
  const host = document.createElement("div");
  const dispose = render(() => (
    <TurnBlock turn={turn} childOf={() => ({ title: "child", status: status(), busy: status() === "busy" })} />
  ), host);
  const header = host.querySelector('button[aria-expanded="false"]')!;
  expect(header.classList.contains("tool-settled")).toBe(false);
  setStatus("error");
  expect(header.classList.contains("tool-settled")).toBe(false);
  setStatus("idle");
  expect(header.classList.contains("tool-settled")).toBe(true);
  dispose();
});

test("a permission wait is amber and still, while real work keeps its active signal", () => {
  const waiting: Turn = {
    turn_id: "waiting",
    assistant: [],
    tool_calls: [
      {
        call_id: "permission",
        tool: "read",
        input: { path: "a.ts" },
        status: "pending",
        permission: { request_id: "ask-permission" },
      },
    ],
  };
  const host = document.createElement("div");
  const dispose = render(() => <TurnBlock turn={waiting} live={() => true} />, host);
  expect(host.querySelector("span.text-event-permission")).not.toBeNull();
  expect(host.querySelector('[class*="animate-pulse"]')).toBeNull();
  expect(host.querySelector(".tool-dot")).toBeNull();
  dispose();

  waiting.tool_calls[0]!.permission = undefined;
  const runningHost = document.createElement("div");
  const disposeRunning = render(() => <TurnBlock turn={waiting} live={() => true} />, runningHost);
  expect(runningHost.querySelector(".tool-dot")).not.toBeNull();
  disposeRunning();
});

test("SessionDetail mounts — the view that crashed on a forward-referenced resource", () => {
  const row: SessionRowSummary = {
    summary: { session_id: "opencode:s3", title: "s", workspace: "/tmp/ws" },
    status: "active",
  };
  const host = document.createElement("div");
  // Every resource inside fires a fetch that rejects here; the mount is what
  // is under test — a setup-time throw would escape render() and fail this.
  render(() => <SessionDetail id={row.summary.session_id} sessions={[row]} onNewSession={() => {}} />, host);
  expect(host.innerHTML.length).toBeGreaterThan(0);
});

test("switching to an uncached session leaves late header and rail reads safe", () => {
  const first = emptySessionView("opencode:warm-a", "opencode");
  const second = emptySessionView("opencode:warm-b", "opencode");
  first.title = "Warm A";
  second.title = "Warm B";
  rememberView(first.session_id, first);
  rememberView(second.session_id, second);
  const [id, navigate] = createSignal(first.session_id);
  const header = vi.spyOn(sessionHeader, "SessionHeader");
  const rail = vi.spyOn(sessionRail, "SessionRail");
  const host = document.createElement("div");
  const dispose = render(
    () => <SessionDetail id={id()} sessions={[]} onNewSession={() => {}} />,
    host,
  );
  try {
    // A queued computation may still hold the props of the departing branch.
    const heading = header.mock.calls[0]![0];
    const panel = rail.mock.calls[0]![0];
    expect(heading.view.session_id).toBe(first.session_id);
    navigate(second.session_id);
    expect(heading.view.session_id).toBe(second.session_id);
    expect(panel.view().session_id).toBe(second.session_id);
    navigate("opencode:cold");
    expect(host.textContent).not.toContain("Warm B");
    expect(heading.view.session_id).toBe(second.session_id);
    expect(panel.view().session_id).toBe(second.session_id);
    navigate(first.session_id);
    expect(host.textContent).toContain("Warm A");
    expect(panel.view().session_id).toBe(second.session_id);
  } finally {
    dispose();
    header.mockRestore();
    rail.mockRestore();
  }
});

test("an assistant failure summarizes locally and keeps raw details inside closed disclosure", () => {
  const raw = "untrusted raw details";
  const turn: Turn = {
    turn_id: "assistant-error",
    user: [],
    assistant: [{ msg_id: "a", content: [], error: raw }],
    tool_calls: [],
  };
  const host = document.body.appendChild(document.createElement("div"));
  const dispose = render(() => <TurnBlock turn={turn} />, host);
  const alert = host.querySelector("[role='alert']");
  expect(alert?.textContent).toContain(t("message.replyError.other"));
  const details = alert?.querySelector("details");
  expect(details).toBeTruthy();
  expect(details?.open).toBe(false);
  expect(details?.querySelector("pre")?.textContent).toBe(raw);
  dispose();
  host.remove();

  const stopped: Turn = {
    ...turn,
    turn_id: "assistant-stopped",
    assistant: [{ msg_id: "a", content: [], error: "Aborted" }],
  };
  const stoppedHost = document.body.appendChild(document.createElement("div"));
  const disposeStopped = render(() => <TurnBlock turn={stopped} />, stoppedHost);
  expect(stoppedHost.querySelector("[role='alert']")).toBeNull();
  expect(stoppedHost.querySelector("details")).toBeNull();
  expect(stoppedHost.textContent).toContain(t("transcript.stopped"));
  disposeStopped();
  stoppedHost.remove();
});
