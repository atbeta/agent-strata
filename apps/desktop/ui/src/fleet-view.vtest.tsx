import { afterEach, expect, test, vi } from "vitest";
import { render } from "solid-js/web";
import { setLocale } from "./i18n";
import { fetchDailyUsage, type ScheduleRow, type ScheduleRun, type SessionRow } from "./api";
import { FleetView } from "./fleet-view";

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
) {
  host = document.createElement("div");
  document.body.append(host);
  dispose = render(
    () => (
      <FleetView
        sessions={[session]}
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
  expect(view.textContent).not.toContain("近 14 天暂无 Token 用量记录");
  finish();
  await vi.waitFor(() => expect(view.textContent).toContain("近 14 天暂无 Token 用量记录"));
  expect(view.querySelectorAll('[role="img"][tabindex="0"]')).toHaveLength(14);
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
});
