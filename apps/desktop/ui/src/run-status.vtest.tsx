import { afterEach, beforeAll, expect, test } from "vitest";
import { render } from "solid-js/web";
import { RunStatusBar } from "./run-status";
import { runFacts, runPhase, type RunPhaseInput, type RunStatus } from "./run-phase";
import { setLocale } from "./i18n";

beforeAll(() => {
  setLocale("zh");
});

let disposeCurrent: (() => void) | undefined;
afterEach(() => {
  disposeCurrent?.();
  disposeCurrent = undefined;
  document.body.innerHTML = "";
});

function statusOf(over: Partial<RunPhaseInput> = {}): RunStatus {
  const input: RunPhaseInput = { busy: true, now: Date.now(), ...over };
  return { phase: runPhase(input), facts: () => runFacts(input) };
}

function mount(over: Partial<RunPhaseInput> = {}, extra?: { onJumpToInput?: () => void }) {
  const host = document.createElement("div");
  document.body.append(host);
  disposeCurrent = render(
    () => <RunStatusBar status={() => statusOf(over)} onJumpToInput={extra?.onJumpToInput} />,
    host,
  );
  return host;
}

test("renders as a borderless absolute status line with run timer and no routine link suffix", () => {
  const host = mount({ lastEventAt: Date.now() - 10_000, runStartedAt: Date.now() - 20_000 });
  const bar = host.querySelector("[data-run-status-bar]")!;
  expect(bar).not.toBeNull();
  expect(bar.classList.contains("absolute")).toBe(true);
  expect(bar.classList.contains("px-3")).toBe(false);
  const line = bar.querySelector("[data-run-status-pill]") as HTMLElement | null;
  expect(line).not.toBeNull();
  expect(line!.classList.contains("border")).toBe(false);
  expect(bar.querySelector(".reading-column")).not.toBeNull();
  expect(host.textContent).toContain("运行中");
  expect(host.textContent).toContain("20s");
  expect(host.textContent).not.toContain("连接正常");
  expect(host.textContent).not.toContain("·");
  expect(host.querySelector('[role="status"]')?.textContent).toBe("运行中");
});

test("routine phases (thinking, tool, working, awaiting) all say 运行中 without repeating thinking or tool names", () => {
  for (const over of [
    { liveThinking: true, lastEventAt: Date.now() - 5_000 },
    { runningTool: "bash", lastEventAt: Date.now() - 5_000 },
    { produced: true, lastEventAt: Date.now() - 45_000 },
    { lastEventAt: Date.now() - 10_000 },
  ] as Partial<RunPhaseInput>[]) {
    const host = mount(over);
    expect(host.textContent).toContain("运行中");
    expect(host.textContent).not.toContain("思考中");
    expect(host.textContent).not.toContain("bash");
    expect(host.textContent).not.toContain("仍在等待");
    expect(host.textContent).not.toContain("连接正常");
    expect(host.querySelector(".text-status-error")).toBeNull();
    expect(host.querySelector(".text-event-permission")).toBeNull();
    disposeCurrent?.();
    disposeCurrent = undefined;
    document.body.innerHTML = "";
  }
});

test("awaiting the first output uses a muted dot rather than the active green dot", () => {
  const host = mount({ lastEventAt: Date.now() - 5_000 });
  const dot = host.querySelector<HTMLElement>("[data-run-status-pill] .rounded-full")!;
  expect(dot.classList.contains("bg-muted-foreground/60")).toBe(true);
  expect(dot.classList.contains("bg-status-active")).toBe(false);
});

test("quiet duration without a known run start says 无新输出 rather than masquerading as run time", () => {
  const host = mount({ produced: true, lastEventAt: Date.now() - 12_000 });
  expect(host.textContent).toContain("无新输出 12s");
});

test("very long quiet adds a factual note without red or amber text", () => {
  const host = mount({ produced: true, lastEventAt: Date.now() - 200_000, runStartedAt: Date.now() - 300_000 });
  expect(host.textContent).toContain("运行中");
  expect(host.textContent).toContain("已 3 分钟无新输出");
  expect(host.querySelector(".text-status-error")).toBeNull();
  expect(host.querySelector(".text-event-permission")).toBeNull();
});

test("an SSE drop inside the reconnect grace window says reconnecting instead of claiming link healthy", () => {
  const host = mount({ runningTool: "bash", streamAlive: false, lastFrameAt: Date.now() - 1_000 });
  expect(host.textContent).toContain("运行中");
  expect(host.textContent).toContain("连接重连中…");
  expect(host.textContent).not.toContain("连接正常");
  const dot = host.querySelector<HTMLElement>("[data-run-status-pill] .rounded-full")!;
  expect(dot.classList.contains("bg-event-permission")).toBe(true);
});

test("needs-input names approval vs answer, is a self-labelled Button with group hover, and has no link suffix", () => {
  let jumps = 0;
  const auth = mount({ needsInput: true, pendingAuth: true }, { onJumpToInput: () => { jumps += 1; } });
  expect(auth.textContent).toContain("等待你的授权");
  expect(auth.textContent).not.toContain("·");
  expect(auth.textContent).not.toContain("连接正常");
  const btn = auth.querySelector("button")!;
  expect(btn).not.toBeNull();
  expect(btn.getAttribute("aria-label")).toBeNull();
  expect(btn.classList.contains("group")).toBe(true);
  expect(btn.textContent).toContain("去处理");
  btn.click();
  expect(jumps).toBe(1);

  disposeCurrent?.();
  disposeCurrent = undefined;
  document.body.innerHTML = "";
  const reply = mount({ needsInput: true, pendingAuth: false }, { onJumpToInput: () => { jumps += 1; } });
  expect(reply.textContent).toContain("等待你的回答");
});

test("offline names reconnecting plainly without repeating link-down in a suffix", () => {
  const host = mount({ streamAlive: false, lastFrameAt: Date.now() - 10_000 });
  expect(host.textContent).toContain("连接已断开，正在重连…");
  expect(host.textContent).not.toContain("链路中断");
  expect(host.querySelector(".bg-status-error")).not.toBeNull();
});

test("retry uses amber dot and text tone rather than green active dot", () => {
  const host = mount({ retry: { attempt: 2, message: "rate limited", next: Date.now() + 5_000 } });
  expect(host.textContent).toContain("第 2 次重试中");
  expect(host.textContent).not.toContain("连接正常");
  expect(host.querySelector(".text-event-permission")).not.toBeNull();
  expect(host.querySelector(".bg-event-permission")).not.toBeNull();
  expect(host.querySelector(".bg-status-active")).toBeNull();
});

test("hover tooltip shows real stage, run time, and last heartbeat from facts", () => {
  const now = Date.now();
  const host = mount({ runningTool: "bash", runStartedAt: now - 20_000, lastEventAt: now - 3_000, lastFrameAt: now - 2_000 });
  const trigger = host.querySelector("[data-run-status-pill] > span:not(.sr-only)")!;
  trigger.dispatchEvent(new MouseEvent("mouseenter"));
  const tip = document.querySelector('[role="tooltip"]');
  expect(tip).not.toBeNull();
  expect(tip!.textContent).toContain("当前阶段");
  expect(tip!.textContent).toContain("正在运行 bash");
  expect(tip!.textContent).toContain("本次运行");
  expect(tip!.textContent).toContain("20s");
  expect(tip!.textContent).toContain("连接心跳");
});
