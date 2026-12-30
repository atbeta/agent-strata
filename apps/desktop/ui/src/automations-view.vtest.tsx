import { afterEach, expect, test, vi } from "vitest";
import { createSignal } from "solid-js";
import { render } from "solid-js/web";
import { AutomationsView } from "./automations-view";
import { setLocale } from "./i18n";
import { useSchedules } from "./use-schedules";
import type { ScheduleCandidate, ScheduleRow, ScheduleRun } from "./api";

const now = Date.now();
const payload = (): { schedules: ScheduleRow[]; candidates: ScheduleCandidate[]; runs: ScheduleRun[] } => ({
  schedules: [
    {
      id: "sch_daily",
      name: "每日站会",
      prompt: "整理今天的工作",
      created_by: "",
      workspace: "/repo",
      enabled: true,
      when: { kind: "daily", hour: 9, minute: 30 },
      target: { kind: "new_session" },
      next_at: new Date(now + 3_600_000).toISOString(),
      last_run_at: new Date(now - 3_600_000).toISOString(),
      last_result: "ok",
    },
    {
      id: "sch_paused",
      name: "发布检查",
      prompt: "检查发布",
      created_by: "opencode:s1",
      workspace: "/other",
      enabled: false,
      when: { kind: "weekly", weekday: 5, hour: 18, minute: 0 },
      target: { kind: "session", session_id: "opencode:s1" },
      target_title: "发布流水线",
      next_at: null,
      last_result: "failed",
      last_run_at: new Date(now - 7_200_000).toISOString(),
    },
  ],
  candidates: [{ session_id: "opencode:s1", title: "发布流水线", workspace: "/repo" }],
  runs: [
    {
      id: "run_1",
      schedule_id: "sch_daily",
      trigger: "manual",
      ran_at: new Date(now - 3_600_000).toISOString(),
      result: "ok",
      session_id: "opencode:run1",
    },
  ],
});

let dispose: (() => void) | undefined;
let host: HTMLDivElement | undefined;

afterEach(() => {
  dispose?.();
  dispose = undefined;
  host?.remove();
  host = undefined;
  vi.unstubAllGlobals();
  location.hash = "";
});

function mount(
  data: ReturnType<typeof payload> = payload(),
  createSession?: () => string | undefined,
  clock: () => number = Date.now,
) {
  const requests: { url: string; method: string; body?: unknown }[] = [];
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    if (url.includes("/plugins/schedule/schedules")) {
      requests.push({ url, method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      if (url.includes("/schedules/candidates?")) return Promise.resolve(Response.json({ candidates: data.candidates }));
      if (method === "GET") return Promise.resolve(Response.json({ schedules: data.schedules, runs: data.runs }));
      return Promise.resolve(Response.json({ ok: true }));
    }
    return Promise.reject(new Error(`unexpected ${url}`));
  });
  host = document.createElement("div");
  document.body.appendChild(host);
  dispose = render(() => {
    const controller = useSchedules(() => true, () => true, clock);
    return (
      <AutomationsView
        controller={controller}
        workspaces={() => ["/repo", "/other"]}
        selectedId={() => "sch_daily"}
        createSession={createSession}
      />
    );
  }, host);
  return requests;
}

test("the application page lists global schedules and their run history", async () => {
  setLocale("zh");
  mount();
  await vi.waitFor(() => expect(host!.textContent).toContain("每日站会"));
  expect(host!.textContent).toContain("发布检查");
  expect(host!.textContent).toContain("运行记录");
  expect(host!.querySelector('ol [role="img"][aria-label="手动触发"]')).not.toBeNull();
  const historyRow = host!.querySelector("ol li")!;
  expect(historyRow.textContent).toContain("已发送");
  expect(historyRow.textContent).not.toContain("手动触发");
  expect(host!.textContent).not.toContain("成功，1 小时前");
});

test("the card and its detail link only existing session targets, independently of selecting the task", async () => {
  setLocale("zh");
  const data = payload();
  data.schedules[0]!.target = { kind: "session", session_id: "opencode:team/a#1" };
  data.schedules[0]!.target_title = "今天的站会";
  data.schedules[1]!.target = { kind: "new_session" };
  data.schedules[1]!.target_title = undefined;
  mount(data);
  await vi.waitFor(() => expect(host!.textContent).toContain("每日站会"));
  const links = host!.querySelectorAll<HTMLAnchorElement>('a[href^="#/session/"]');
  expect(links).toHaveLength(2);
  for (const link of links) {
    expect(link.textContent).toBe("今天的站会");
    expect(link.hash).toBe("#/session/opencode%3Ateam%2Fa%231");
    expect(link.closest("button")).toBeNull();
  }
  expect(host!.textContent).toContain("每次新建会话");
  const row = [...host!.querySelectorAll("button")].find((button) => button.textContent === "每日站会");
  row!.click();
  expect(location.hash).toBe("#/automations/sch_daily");
});

test("workspace search filters by path and resets after a keyboard selection", async () => {
  Element.prototype.scrollIntoView ??= () => {};
  setLocale("zh");
  mount();
  await vi.waitFor(() => expect(host!.textContent).toContain("每日站会"));
  // jsdom otherwise leaves the popover waiting for a closing animation.
  host!.appendChild(document.createElement("style")).textContent = "[role=dialog] { animation-name: none }";
  const trigger = host!.querySelector<HTMLButtonElement>('button[aria-label="工作区"]')!;
  const open = async () => {
    trigger.click();
    await vi.waitFor(() => expect(document.activeElement?.getAttribute("role")).toBe("combobox"));
    return document.activeElement as HTMLInputElement;
  };
  const search = await open();
  search.value = " /OTH ";
  search.dispatchEvent(new InputEvent("input", { bubbles: true }));
  expect(document.querySelectorAll('[role="option"]')).toHaveLength(1);
  expect(document.querySelector('[role="option"]')!.textContent).toBe("/other");
  search.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, isComposing: true }));
  expect(trigger.textContent).toBe("全部工作区");
  search.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  expect(trigger.textContent).toBe("/other");
  await vi.waitFor(() => expect(document.activeElement).toBe(trigger));
  expect((await open()).value).toBe("");
  expect(document.querySelectorAll('[role="option"]')).toHaveLength(3);
});

test("run history starts with five compact rows and expands on request", async () => {
  setLocale("zh");
  const data = payload();
  data.runs = Array.from({ length: 7 }, (_, index) => ({
    id: `run_${index}`,
    schedule_id: "sch_daily",
    trigger: "schedule",
    ran_at: new Date(now - index * 60_000).toISOString(),
    result: "ok",
  }));
  mount(data);
  await vi.waitFor(() => expect(host!.textContent).toContain("显示全部 7"));
  expect(host!.querySelectorAll("ol li")).toHaveLength(5);
  const expand = [...host!.querySelectorAll("button")].find((button) => button.textContent?.includes("显示全部 7"));
  expand!.click();
  expect(host!.querySelectorAll("ol li")).toHaveLength(7);
  const collapse = [...host!.querySelectorAll("button")].find((button) => button.textContent?.includes("收起"));
  collapse!.click();
  expect(host!.querySelectorAll("ol li")).toHaveLength(5);
});

test("a skipped run keeps its reason in the status tooltip instead of a second text line", async () => {
  setLocale("zh");
  const data = payload();
  data.runs = [
    {
      id: "run_busy",
      schedule_id: "sch_daily",
      trigger: "schedule",
      ran_at: new Date(now - 60_000).toISOString(),
      result: "skipped-busy",
      code: "busy",
      note: "session was busy; not queued",
      session_id: "opencode:run1",
    },
    {
      id: "run_stale",
      schedule_id: "sch_daily",
      trigger: "schedule",
      ran_at: new Date(now - 120_000).toISOString(),
      result: "ok",
      code: "busy",
      note: "session was busy; not queued",
      session_id: "opencode:run1",
    },
  ];
  mount(data);
  await vi.waitFor(() => expect(host!.querySelectorAll("ol li")).toHaveLength(2));
  const rows = host!.querySelectorAll<HTMLLIElement>("ol li");
  expect(rows[0]!.textContent).not.toContain("session was busy");
  expect(rows[0]!.textContent).toContain("会话忙，已跳过");
  expect(rows[0]!.textContent).not.toContain("定时触发");
  expect(rows[0]!.textContent).not.toContain("查看会话");

  const busyStatus = rows[0]!.querySelector<HTMLElement>('span[tabindex="0"]')!;
  expect(busyStatus.textContent).toBe("会话忙，已跳过");
  busyStatus.focus();
  await vi.waitFor(() => {
    expect(document.body.querySelector('[role="tooltip"]')?.textContent).toContain("会话正忙，本次触发未排队执行");
  });

  const staleStatus = rows[1]!.querySelector<HTMLElement>('span[tabindex="0"]')!;
  expect(staleStatus.textContent).toBe("已发送");
  staleStatus.focus();
  await vi.waitFor(() => expect(document.body.querySelector('[role="tooltip"]')).toBeNull());
  expect(rows[1]!.querySelector('button[aria-label="查看会话"]')).not.toBeNull();
});

test("a denied run exposes its reason, tool, and recovery actions", async () => {
  setLocale("zh");
  const data = payload();
  data.runs[0] = {
    ...data.runs[0]!,
    execution_status: "permission-denied",
    permission_request_id: "perm_1",
    permission_tool: "bash",
    permission_reason: "timeout",
    permission_by: "auto",
  };
  mount(data);
  await vi.waitFor(() => expect(host!.querySelector('ol span[tabindex="0"]')?.textContent).toBe("权限被拒绝"));
  const status = host!.querySelector<HTMLElement>('ol span[tabindex="0"]')!;
  status.focus();
  await vi.waitFor(() => {
    const tip = document.body.querySelector('[role="tooltip"]')?.textContent ?? "";
    expect(tip).toContain("已超时，自动拒绝");
    expect(tip).toContain("bash");
  });
  expect(host!.querySelector('button[aria-label="调整权限"]')).not.toBeNull();
  expect(host!.querySelector('button[aria-label="重新运行"]')).not.toBeNull();
  expect(host!.textContent).not.toContain("已发送，1 小时前");
});

test("a waiting run links directly to its permission request", async () => {
  setLocale("zh");
  const data = payload();
  data.runs[0] = {
    ...data.runs[0]!,
    execution_status: "waiting-permission",
    permission_request_id: "perm_1",
    permission_tool: "bash",
  };
  mount(data);
  await vi.waitFor(() => expect(host!.querySelector('ol span[tabindex="0"]')?.textContent).toBe("等待授权"));
  const status = host!.querySelector<HTMLElement>('ol span[tabindex="0"]')!;
  status.focus();
  await vi.waitFor(() => expect(document.body.querySelector('[role="tooltip"]')?.textContent).toContain("后端请求的时限由后端决定"));
  const handle = host!.querySelector<HTMLButtonElement>('button[aria-label="处理授权"]');
  expect(handle).not.toBeNull();
  handle!.click();
  expect(location.hash).toBe("#/session/opencode%3Arun1");
});

test("a session handoff opens one prefilled full-page form and consumes the route", async () => {
  setLocale("zh");
  const data = payload();
  data.candidates[0]!.workspace = "/other";
  const requests = mount(data, () => location.hash === "#/automations" ? undefined : "opencode:s1");
  await vi.waitFor(() => expect(host!.querySelector("textarea")).not.toBeNull());
  const name = host!.querySelector<HTMLInputElement>("input");
  expect(name!.value).toBe("发布流水线 · 定时任务");
  expect(requests.some((r) => r.url.endsWith("/candidates?session=opencode%3As1"))).toBe(true);
  expect(requests.some((r) => r.url.endsWith("/candidates?workspace=%2Fother"))).toBe(true);
  expect(location.hash).toBe("#/automations");
  const prompt = host!.querySelector<HTMLTextAreaElement>("textarea");
  prompt!.value = "从会话带入的定时任务";
  prompt!.dispatchEvent(new InputEvent("input", { bubbles: true }));
  const create = [...host!.querySelectorAll("button")].find((button) => button.textContent === "创建");
  create!.click();
  await vi.waitFor(() => {
    const request = requests.find((item) => item.method === "POST");
    expect(request?.body).toMatchObject({
      name: "发布流水线 · 定时任务",
      prompt: "从会话带入的定时任务",
      workspace: "/other",
      session_id: "opencode:s1",
      new_session: false,
    });
  });
  await vi.waitFor(() => expect(host!.textContent).not.toContain("新建定时任务名称"));
});

test("run now uses the manual route and creation names its workspace", async () => {
  setLocale("zh");
  const requests = mount();
  await vi.waitFor(() => expect(host!.textContent).toContain("每日站会"));
  const run = [...host!.querySelectorAll("button")].find((button) => button.textContent?.includes("立即运行"));
  run!.click();
  await vi.waitFor(() => expect(requests.some((request) => request.method === "POST" && request.url.includes("/sch_daily/run"))).toBe(true));

  const createOpen = [...host!.querySelectorAll("button")].find((button) => button.textContent?.includes("新建定时任务"));
  createOpen!.click();
  expect(host!.textContent).toContain("桌面端发起的请求在 5 分钟后自动拒绝");
  expect(host!.textContent).toContain("查看权限规则");
  const name = host!.querySelector<HTMLInputElement>("input");
  expect(name!.className).toContain("placeholder:text-faint-foreground");
  name!.value = "新的任务";
  name!.dispatchEvent(new InputEvent("input", { bubbles: true }));
  const prompt = host!.querySelector<HTMLTextAreaElement>("textarea");
  expect(prompt!.className).toContain("placeholder:text-faint-foreground");
  prompt!.value = "执行任务";
  prompt!.dispatchEvent(new InputEvent("input", { bubbles: true }));
  const create = [...host!.querySelectorAll("button")].find((button) => button.textContent === "创建");
  create!.click();
  await vi.waitFor(() => {
    const request = requests.find((item) => item.method === "POST" && !item.url.includes("/run"));
    expect(request?.body).toMatchObject({
      name: "新的任务",
      prompt: "执行任务",
      workspace: "/repo",
      new_session: true,
      daily: "09:00",
    });
  });
});

test("a new session waits for its own workspace before opening the form", async () => {
  vi.useFakeTimers();
  try {
    const data = payload();
    data.candidates = [];
    mount(data, () => "opencode:s1");
    await vi.advanceTimersByTimeAsync(1);
    expect(host!.querySelector("textarea")).toBeNull();
    data.candidates = [{ session_id: "opencode:s1", workspace: "unknown" }];
    await vi.advanceTimersByTimeAsync(150);
    expect(host!.querySelector("textarea")).toBeNull();
    data.candidates = [{ session_id: "opencode:s1", workspace: "/other", title: "new session" }];
    await vi.advanceTimersByTimeAsync(400);
    expect(host!.querySelector("textarea")).not.toBeNull();
    expect(host!.querySelector("input")!.value).toContain("new session");
  } finally {
    vi.useRealTimers();
  }
});

test("a missing handoff never assigns the first workspace", async () => {
  vi.useFakeTimers();
  try {
    const requests = mount(payload(), () => "opencode:missing");
    await vi.advanceTimersByTimeAsync(4_000);
    expect(host!.querySelector('[role="alert"]')).not.toBeNull();
    expect(host!.querySelector("textarea")).toBeNull();
    expect(requests.every((request) => request.method === "GET")).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});

test("navigation within a polling mode keeps the pending refresh", async () => {
  vi.useFakeTimers();
  try {
    const fetch = vi.fn(async () => Response.json(payload()));
    vi.stubGlobal("fetch", fetch);
    const [route, setRoute] = createSignal({ name: "session", id: 0 });
    host = document.body.appendChild(document.createElement("div"));
    dispose = render(() => {
      useSchedules(() => true, () => route().name === "automations");
      return null;
    }, host);
    for (let id = 1; id <= 40; id++) {
      await vi.advanceTimersByTimeAsync(10_000);
      setRoute({ name: "session", id });
    }
    expect(fetch).toHaveBeenCalledTimes(14);
    setRoute({ name: "automations", id: 0 });
    // The last result is ten seconds old, so entering the list refreshes it.
    await vi.advanceTimersByTimeAsync(3_000);
    expect(fetch).toHaveBeenCalledTimes(15);
    setRoute({ name: "automations", id: 1 });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(fetch).toHaveBeenCalledTimes(16);
    for (let id = 0; id < 6; id++) {
      setRoute({ name: id % 2 ? "automations" : "session", id });
      await vi.advanceTimersByTimeAsync(3_000);
    }
    expect(fetch).toHaveBeenCalledTimes(19);
  } finally {
    dispose?.();
    dispose = undefined;
    vi.useRealTimers();
  }
});

test("identical polls keep focus and history rows while the clock and changed runs still update", async () => {
  setLocale("zh");
  vi.useFakeTimers();
  try {
    const data = payload();
    const [clock, tick] = createSignal(now);
    data.schedules[0]!.next_at = new Date(now + 180_000).toISOString();
    const requests = mount(data, undefined, clock);
    await vi.advanceTimersByTimeAsync(1);
    const button = [...host!.querySelectorAll("button")].find((item) => item.textContent?.includes("每日站会"))!;
    const card = button.parentElement!;
    const history = host!.querySelector("ol li")!;
    button.focus();
    expect(card.textContent).toContain("3 分钟后");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(requests).toHaveLength(2);
    expect(document.activeElement).toBe(button);
    expect(history.isConnected).toBe(true);

    tick(now + 60_000);
    expect(card.textContent).toContain("2 分钟后");
    data.schedules[1]!.name = "另一项任务";
    data.runs[0]!.execution_status = "waiting-permission";
    await vi.advanceTimersByTimeAsync(5_000);
    expect(host!.textContent).toContain("另一项任务");
    expect(card.textContent).toContain("等待授权");
    expect(document.activeElement).toBe(button);
  } finally {
    dispose?.();
    dispose = undefined;
    vi.useRealTimers();
  }
});

test("an empty automations list hides the filter toolbar and shows a single primary create button", async () => {
  setLocale("zh");
  mount({ schedules: [], candidates: [], runs: [] });
  await vi.waitFor(() => expect(host!.textContent).toContain("暂无定时任务"));
  expect(host!.querySelector('input[type="search"]')).toBeNull();
  const createButtons = [...host!.querySelectorAll("button")].filter((button) =>
    button.textContent?.includes("新建定时任务"),
  );
  expect(createButtons).toHaveLength(1);
  createButtons[0]!.click();
  expect(host!.querySelector("textarea")).not.toBeNull();
});
