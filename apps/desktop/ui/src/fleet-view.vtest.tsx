import { createSignal } from "solid-js";
import { afterEach, expect, test, vi } from "vitest";
import { render } from "solid-js/web";
import { setLocale } from "./i18n";
import { fetchDailyUsage, type ScheduleRow, type ScheduleRun, type SessionRow } from "./api";
import { FleetView, labelled } from "./fleet-view";

vi.mock("./api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./api")>()),
  fetchDailyUsage: vi.fn(async () => []),
}));

vi.mock("./fleet-dev", () => ({ FleetDevSection: () => null }));

const session: SessionRow = {
  summary: {
    session_id: "opencode:s1",
    backend: "opencode",
    workspace: "/repo",
    title: "发布流水线",
    started_at: "2026-12-01T00:00:00.000Z",
    last_ts: "2026-12-05T00:00:00.000Z",
    last_seq: 3,
  },
  status: "idle",
  totals: { input: 0, output: 0, cost_usd: 0, tool_calls: 0, cache_read: 0, cache_write: 0 },
};

const missed: ScheduleRow = {
  id: "nightly",
  name: "夜间构建",
  prompt: "跑一遍构建",
  created_by: "opencode:s1",
  enabled: false,
  when: { kind: "at", at: Date.now() - 3_600_000 },
  target: { kind: "session", session_id: "opencode:s1" },
  next_at: null,
  last_run_at: new Date(Date.now() - 3_600_000).toISOString(),
  last_result: "missed",
};

let dispose: (() => void) | undefined;
let host: HTMLDivElement | undefined;

afterEach(() => {
  dispose?.();
  dispose = undefined;
  host?.remove();
  host = undefined;
  vi.clearAllMocks();
});

function mount(
  schedules: ScheduleRow[] = [],
  onOpenAutomation: (id?: string) => void = () => {},
  runs: ScheduleRun[] = [],
  live?: boolean,
  sessions: SessionRow[] = [session],
) {
  host = document.createElement("div");
  document.body.append(host);
  dispose = render(
    () => (
      <FleetView
        sessions={sessions}
        schedules={schedules}
        runs={runs}
        now={Date.now()}
        refreshKey={1}
        live={live}
        onOpen={() => {}}
        onOpenAutomation={onOpenAutomation}
        onOpenProject={() => {}}
      />
    ),
    host,
  );
  return host;
}

test("a pending trend does not claim zero usage before daily data arrives", async () => {
  setLocale("zh");
  let finish!: () => void;
  vi.mocked(fetchDailyUsage).mockImplementationOnce(() => new Promise((resolve) => {
    finish = () => resolve([]);
  }));
  const view = mount();
  expect(view.textContent).not.toContain("该时段暂无 Token 用量记录");
  finish();
  await vi.waitFor(() => expect(view.textContent).toContain("该时段暂无 Token 用量记录"));
  expect(view.querySelectorAll('[role="img"][tabindex="0"]')).toHaveLength(14);
});

test("the period switch drives the KPI and trend scope together and never prints $0.00 for unpriced tokens", async () => {
  setLocale("zh");
  const now = new Date();
  const dayKey = (back: number) => {
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - back);
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  };
  vi.mocked(fetchDailyUsage).mockResolvedValueOnce([
    {
      session_id: session.summary.session_id,
      day: dayKey(0),
      model: "opencode-go/deepseek-v4.1-flash",
      input: 1000,
      output: 200,
      reasoning: 0,
      cache_read: 8000,
      cache_write: 0,
      cost_usd: 0,
      messages: 3,
      tool_calls: 4,
      tool_errors: 0,
    },
    {
      session_id: session.summary.session_id,
      day: dayKey(1),
      model: "opencode-go/deepseek-v4.1-flash",
      input: 500,
      output: 100,
      reasoning: 0,
      cache_read: 1000,
      cache_write: 0,
      cost_usd: 0,
      messages: 2,
      tool_calls: 2,
      tool_errors: 0,
    },
  ]);
  const homeSession: SessionRow = {
    ...session,
    workspace: "/Users/beta",
    summary: { ...session.summary, workspace: "/Users/beta" },
  };
  const view = mount([], () => {}, [], undefined, [homeSession]);
  await vi.waitFor(() => expect(view.querySelectorAll('[role="img"][tabindex="0"]')).toHaveLength(14));
  expect(view.textContent).not.toContain("$0.00");
  expect(view.textContent).toContain("主目录 (~)");
  expect(view.querySelector('[title="/Users/beta"]')?.textContent).toBe("/Users/beta");

  const radios = () => [...view.querySelectorAll<HTMLButtonElement>('.period-switch [role="radio"]')];
  const week = radios().find((button) => button.textContent === "近 7 天")!;
  expect(week).toBeTruthy();
  week.click();
  await vi.waitFor(() => {
    expect(view.querySelectorAll('[role="img"][tabindex="0"]')).toHaveLength(7);
    expect(week.getAttribute("aria-checked")).toBe("true");
  });
  const usageCard = view.querySelector(".usage-hero-card")!;
  expect(usageCard.textContent).toContain("近 7 天");
  expect(usageCard.textContent).toContain("10,800");
});

test("recent session rows reserve no left gutter when idle and put live marks after the title", () => {
  setLocale("zh");
  const running: SessionRow = {
    ...session,
    summary: {
      ...session.summary,
      session_id: "opencode:running",
      title: "正在跑的任务",
      last_ts: new Date(Date.now()).toISOString(),
    },
    status: "busy",
    busy: true,
  };
  const view = mount([], () => {}, [], undefined, [session, running]);
  const recentSection = [...view.querySelectorAll("section")].find((s) =>
    s.querySelector("h2")?.textContent?.includes("最近会话"),
  )!;
  const items = [...recentSection.querySelectorAll("ul li")];
  const runningItem = items.find((li) => li.textContent?.includes("正在跑的任务"))!;
  const idleItem = items.find((li) => li.textContent?.includes("发布流水线"))!;
  expect(runningItem).toBeTruthy();
  expect(idleItem).toBeTruthy();

  const runningTitle = [...runningItem.querySelectorAll("span")].find((s) => s.textContent === "正在跑的任务")!;
  const runningLine = runningTitle.parentElement!;
  expect(runningLine.firstElementChild).toBe(runningTitle);
  expect(runningLine.querySelector("svg")).not.toBeNull();

  const idleTitle = [...idleItem.querySelectorAll("span")].find((s) => s.textContent === "发布流水线")!;
  const idleLine = idleTitle.parentElement!;
  expect(idleLine.firstElementChild).toBe(idleTitle);
  expect(idleLine.querySelector("svg")).toBeNull();
});

test("a schedule summary opens its automation detail instead of a session", async () => {
  setLocale("zh");
  let opened: string | undefined;
  mount([missed], (id) => { opened = id; });
  await vi.waitFor(() => expect(host!.textContent).toContain("夜间构建"));
  const row = [...host!.querySelectorAll("button")].find((button) => button.textContent?.includes("夜间构建"));
  row!.click();
  expect(opened).toBe("nightly");
});

test("a busy skip shares its row with the next fire and leaves no empty upcoming card", () => {
  setLocale("zh");
  const view = mount([{
    ...missed,
    enabled: true,
    when: { kind: "every", everyMs: 600_000 },
    last_result: "skipped-busy",
    next_at: new Date(Date.now() + 60_000).toISOString(),
  }]);
  expect(view.textContent?.match(/夜间构建/g)).toHaveLength(1);
  const row = [...view.querySelectorAll("li")].find((item) => item.textContent?.includes("夜间构建"));
  expect(row?.textContent).toContain("会话忙，已跳过 · 下次 1 分钟后");
  expect(row?.title).toContain("最近运行");
  expect(view.textContent).not.toContain("即将运行");
});

test("a permission alert keeps its next fire while a second task for the same session stays upcoming", () => {
  setLocale("zh");
  const task = { ...missed, enabled: true, last_result: "ok", next_at: new Date(Date.now() + 120_000).toISOString() };
  const view = mount([task, { ...task, id: "second", name: "构建检查" }], () => {}, [{
    id: "waiting",
    schedule_id: task.id,
    trigger: "schedule",
    ran_at: new Date().toISOString(),
    result: "ok",
    execution_status: "waiting-permission",
  }]);
  expect(view.textContent?.match(/夜间构建/g)).toHaveLength(1);
  expect(view.textContent).toContain("等待授权 · 下次 2 分钟后");
  expect(view.textContent).toContain("即将运行1构建检查");
});

test("the overview reports a permission denial instead of stopping at accepted", async () => {
  setLocale("zh");
  mount([{ ...missed, last_result: "ok" }], () => {}, [{
    id: "run_denied",
    schedule_id: missed.id,
    trigger: "schedule",
    ran_at: new Date().toISOString(),
    result: "ok",
    execution_status: "permission-denied",
    permission_by: "policy",
  }], false);
  await vi.waitFor(() => expect(host!.textContent).toContain("权限被拒绝"));
  expect(host!.textContent).not.toContain("已发送，");
  expect(host!.textContent).not.toContain("权限被拒绝 ·");
});

test("an empty connected overview only offers creation after a successful read", () => {
  setLocale("zh");
  const create = vi.fn();
  const retry = vi.fn();
  const [state, setState] = createSignal("loading");
  host = document.createElement("div");
  document.body.append(host);
  dispose = render(() => (
    <FleetView sessions={[]} schedules={[]} now={Date.now()} onOpen={vi.fn()} onOpenAutomation={vi.fn()}
      onOpenProject={vi.fn()} loadingSessions={state() === "loading"} sessionsFailed={state() === "failed"}
      onNewSession={create} retrySessions={retry} />
  ), host);
  const button = (label: string) => [...host!.querySelectorAll("button")].find((b) => b.textContent === label);
  expect(button("新建会话")).toBeUndefined();
  setState("failed");
  expect(button("新建会话")).toBeUndefined();
  button("重试")!.click();
  expect(retry).toHaveBeenCalledOnce();
  setState("ready");
  button("新建会话")!.click();
  expect(create).toHaveBeenCalledOnce();
});

test("trend chart x-axis labels stay bounded and never crowd the final tick", () => {
  for (const total of [7, 8, 14, 21, 30, 31, 52, 83, 120, 200]) {
    const shown = Array.from({ length: total }, (_, i) => i).filter((i) => labelled(i, total));
    expect(shown[0]).toBe(0);
    expect(shown.at(-1)).toBe(total - 1);
    if (total <= 8) {
      expect(shown).toHaveLength(total);
    } else {
      expect(shown.length).toBeLessThanOrEqual(10);
      const step = Math.max(3, Math.ceil((total - 1) / 8));
      const minGap = Math.max(2, Math.ceil(step * 0.65));
      for (let k = 1; k < shown.length; k++) {
        expect(shown[k]! - shown[k - 1]!, `total=${total} ticks=${shown.join(",")}`).toBeGreaterThanOrEqual(minGap);
      }
    }
  }
});

test("composition mix rows keep block Tip wrappers so percentages align to the right edge", async () => {
  setLocale("zh");
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const today = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  vi.mocked(fetchDailyUsage).mockResolvedValueOnce([
    {
      session_id: session.summary.session_id,
      day: today,
      model: "opencode-go/deepseek-v4.1-flash",
      input: 600,
      output: 400,
      reasoning: 0,
      cache_read: 0,
      cache_write: 0,
      cost_usd: 0.02,
      messages: 2,
      tool_calls: 1,
      tool_errors: 0,
    },
  ]);
  const view = mount();
  await vi.waitFor(() => expect(view.textContent).toContain("60%"));
  const mixRow = [...view.querySelectorAll("div")].find(
    (el) => el.textContent === "输入60%" && el.classList.contains("flex"),
  );
  expect(mixRow).toBeTruthy();
  const tipWrapper = mixRow!.parentElement!;
  expect(tipWrapper.classList.contains("block")).toBe(true);
  expect(tipWrapper.classList.contains("inline-flex")).toBe(false);
});
