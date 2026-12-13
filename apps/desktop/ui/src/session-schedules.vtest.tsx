import { afterEach, expect, test, vi } from "vitest";
import { render } from "solid-js/web";
import { SessionSchedules } from "./session-schedules";
import { setLocale } from "./i18n";
import type { ScheduleRow } from "./api";
import type { SchedulesController } from "./use-schedules";

const rows: ScheduleRow[] = [
  {
    id: "sch_here",
    name: "每日站会",
    prompt: "整理今天的工作",
    created_by: "",
    workspace: "/repo",
    enabled: true,
    when: { kind: "daily", hour: 9, minute: 0 },
    target: { kind: "session", session_id: "opencode:me" },
    target_title: "当前会话",
    next_at: new Date(Date.now() + 3_600_000).toISOString(),
  },
  {
    id: "sch_owned",
    name: "新建会话巡检",
    prompt: "巡检",
    created_by: "opencode:me",
    workspace: "/repo",
    enabled: true,
    when: { kind: "every", everyMs: 600_000 },
    target: { kind: "new_session" },
    next_at: new Date(Date.now() + 3_600_000).toISOString(),
  },
  {
    id: "sch_other",
    name: "其他会话任务",
    prompt: "其他",
    created_by: "opencode:other",
    workspace: "/other",
    enabled: true,
    when: { kind: "daily", hour: 9, minute: 0 },
    target: { kind: "session", session_id: "opencode:other" },
    next_at: null,
  },
];

let dispose: (() => void) | undefined;

afterEach(() => {
  dispose?.();
  dispose = undefined;
  document.body.innerHTML = "";
  location.hash = "";
  vi.unstubAllGlobals();
});

function controller(): SchedulesController {
  return {
    rows: () => rows,
    candidates: () => [{ session_id: "opencode:me", title: "当前会话", workspace: "/repo" }],
    runs: () => [],
    attention: () => [],
    loadState: () => "ready",
    error: () => undefined,
    reload: vi.fn(),
  } as SchedulesController;
}

function mount() {
  const requests: { url: string; method: string; body?: Record<string, unknown> }[] = [];
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
    requests.push({
      url: String(input),
      method: init?.method ?? "GET",
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    });
    return Promise.resolve(Response.json({ ok: true }));
  });
  const host = document.createElement("div");
  document.body.appendChild(host);
  dispose = render(() => (
    <SessionSchedules
      sessionId={() => "opencode:me"}
      controller={controller()}
      workspaces={() => ["/repo"]}
      open={() => true}
      onOpenChange={() => {}}
    />
  ), host);
  return requests;
}

test("the session dialog lists targeted and owned schedules, then creates for this session", async () => {
  setLocale("zh");
  const requests = mount();
  await vi.waitFor(() => expect(document.body.textContent).toContain("每日站会"));
  expect(document.body.textContent).toContain("新建会话巡检");
  expect(document.body.textContent).not.toContain("其他会话任务");

  const createOpen = [...document.querySelectorAll("button")].find((button) => button.textContent?.includes("新建"));
  createOpen!.click();
  const name = document.querySelector<HTMLInputElement>("input");
  name!.value = "会话内创建";
  name!.dispatchEvent(new InputEvent("input", { bubbles: true }));
  const prompt = document.querySelector<HTMLTextAreaElement>("textarea");
  prompt!.value = "执行任务";
  prompt!.dispatchEvent(new InputEvent("input", { bubbles: true }));
  const create = [...document.querySelectorAll("button")].find((button) => button.textContent === "创建");
  create!.click();
  await vi.waitFor(() => {
    const request = requests.find((item) => item.method === "POST");
    expect(request?.body).toMatchObject({
      name: "会话内创建",
      workspace: "/repo",
      session_id: "opencode:me",
      new_session: false,
    });
  });
});

test("editing from the session uses the shared application update route", async () => {
  setLocale("zh");
  const requests = mount();
  await vi.waitFor(() => expect(document.body.textContent).toContain("每日站会"));
  const row = [...document.querySelectorAll("button")].find((button) => button.textContent?.includes("整理今天的工作"));
  row!.click();
  expect(document.body.textContent).toContain("编辑「每日站会」");
  const prompt = document.querySelector<HTMLTextAreaElement>("textarea");
  prompt!.value = "修改后的指令";
  prompt!.dispatchEvent(new InputEvent("input", { bubbles: true }));
  const save = [...document.querySelectorAll("button")].find((button) => button.textContent === "保存");
  save!.click();
  await vi.waitFor(() => {
    const request = requests.find((item) => item.method === "PUT");
    expect(request?.url).toContain("/sch_here");
    expect(request?.body).toMatchObject({ prompt: "修改后的指令", session_id: "opencode:me" });
  });
  await vi.waitFor(() => expect(document.body.textContent).toContain("每日站会"));
  expect(document.querySelectorAll("[data-schedule-list]")).toHaveLength(1);
  expect((document.querySelector("[data-schedule-list]") as HTMLElement).style.display).toBe("flex");
});
