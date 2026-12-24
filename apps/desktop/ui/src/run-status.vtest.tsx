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

function mount(over: Partial<RunPhaseInput> = {}, extra?: { onJumpToInput?: () => void; hideNeedsInput?: boolean }) {
  const host = document.createElement("div");
  document.body.append(host);
  disposeCurrent = render(
    () => (
      <RunStatusBar
        status={() => statusOf(over)}
        onJumpToInput={extra?.onJumpToInput}
        hideNeedsInput={extra?.hideNeedsInput}
      />
    ),
    host,
  );
  return host;
}

test("renders as a borderless absolute status line aligned on the dock reading column, with timer and link status", () => {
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
  expect(host.textContent).toContain("连接正常");
  expect(host.querySelector("button")).toBeNull();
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
    expect(host.querySelector(".text-status-error")).toBeNull();
    expect(host.querySelector(".text-event-permission")).toBeNull();
  }
});

test("very long quiet adds a factual note without red or amber text", () => {
  const host = mount({ produced: true, lastEventAt: Date.now() - 200_000, runStartedAt: Date.now() - 300_000 });
  expect(host.textContent).toContain("运行中");
  expect(host.textContent).toContain("已 3 分钟无新输出");
  expect(host.querySelector(".text-status-error")).toBeNull();
  expect(host.querySelector(".text-event-permission")).toBeNull();
});

test("needs-input names approval vs answer, is clickable via Button primitive, and can be hidden for peer panes", () => {
  let jumps = 0;
  const auth = mount({ needsInput: true, pendingAuth: true }, { onJumpToInput: () => { jumps += 1; } });
  expect(auth.textContent).toContain("等待你的授权");
  const btn = auth.querySelector("button")!;
  expect(btn).not.toBeNull();
  btn.click();
  expect(jumps).toBe(1);

  document.body.innerHTML = "";
  const reply = mount({ needsInput: true, pendingAuth: false }, { onJumpToInput: () => { jumps += 1; } });
  expect(reply.textContent).toContain("等待你的回答");

  document.body.innerHTML = "";
  const hidden = mount({ needsInput: true, pendingAuth: true }, { hideNeedsInput: true });
  expect(hidden.querySelector("[data-run-status-bar]")).toBeNull();
});

test("offline names reconnecting and link-down plainly", () => {
  const host = mount({ streamAlive: false, lastFrameAt: Date.now() - 10_000 });
  expect(host.textContent).toContain("连接已断开，正在重连…");
  expect(host.textContent).toContain("链路中断");
  expect(host.querySelector(".bg-status-error")).not.toBeNull();
});

test("retry uses amber dot and text tone rather than green active dot", () => {
  const host = mount({ retry: { attempt: 2, message: "rate limited", next: Date.now() + 5_000 } });
  expect(host.textContent).toContain("第 2 次重试中");
  expect(host.querySelector(".text-event-permission")).not.toBeNull();
  expect(host.querySelector(".bg-event-permission")).not.toBeNull();
  expect(host.querySelector(".bg-status-active")).toBeNull();
});
