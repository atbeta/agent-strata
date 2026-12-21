import { beforeAll, expect, test } from "vitest";
import { render } from "solid-js/web";
import { RunStatusLine, RUN_ICON } from "./run-status";
import { SessionStatusMark } from "./components/ui/session-status";
import { sessionStatus } from "./session-status";
import { Icon } from "./icons";
import { runFacts, runPhase, type RunPhaseInput, type RunStatus } from "./run-phase";
import { setLocale } from "./i18n";

/**
 * The status line only exists at render time: a wrong tone, a pulse on a
 * stall, or a figure that never appears are all invisible to `bun test`. These
 * mount it and look at what it actually drew.
 */

beforeAll(() => {
  setLocale("zh");
});

/** Real clocks, because the figure counts from the reader's own `Date.now()`. */
function statusOf(over: Partial<RunPhaseInput> = {}): RunStatus {
  const input: RunPhaseInput = { busy: true, now: Date.now(), ...over };
  return { phase: runPhase(input), facts: () => runFacts(input) };
}

function mount(status: RunStatus) {
  const host = document.createElement("div");
  document.body.append(host);
  const dispose = render(() => <RunStatusLine status={() => status} />, host);
  return { host, dispose, trigger: () => host.querySelector("button")! };
}

beforeAll(() => {
  // Kobalte measures its popover; jsdom has no layout to measure.
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
});

test("a stall says so, counts it, and does not animate", () => {
  const { host, dispose } = mount(statusOf({ lastEventAt: Date.now() - 45_000, produced: true }));
  expect(host.textContent).toContain("仍在等待");
  expect(host.textContent).toContain("45s");
  // An animation on a line whose message is that nothing is moving is the one
  // lie this feature cannot afford.
  expect(host.querySelector('[class*="animate-pulse"]')).toBeNull();
  dispose();
});

test("a run that has produced nothing is not called a stall", () => {
  const { host, dispose } = mount(statusOf({ lastEventAt: Date.now() - 45_000 }));
  // The same words it had while it was waiting, and no claim about the model.
  expect(host.textContent).toContain("等待响应");
  expect(host.textContent).not.toContain("仍在等待");
  expect(host.textContent).toContain("45s");
  // Past the threshold nothing is moving, so it must not pulse.
  expect(host.querySelector('[class*="animate-pulse"]')).toBeNull();
  dispose();
});

test("a wait that is still short draws no figure", () => {
  const { host, dispose } = mount(statusOf({ lastEventAt: Date.now() - 2_000 }));
  expect(host.textContent).toContain("等待响应");
  expect(host.querySelector(".tabular-nums")).toBeNull();
  dispose();
});

test("a wait that is still short stays still", () => {
  const { host, dispose } = mount(statusOf({ lastEventAt: Date.now() - 2_000 }));
  expect(host.querySelector("button")).not.toBeNull();
  expect(host.querySelector('[class*="animate-pulse"]')).toBeNull();
  dispose();
});

test("a wait and a thought are not the same picture", () => {
  // The glyph is all that tells the two apart before the threshold, and the
  // change of glyph at the threshold is the signal the line exists to give —
  // a wait that already drew the clock would have nothing left to change to.
  expect(RUN_ICON.awaiting).not.toBe(RUN_ICON.thinking);
  expect(RUN_ICON.awaiting).not.toBe(RUN_ICON["no-response"]);

  const waiting = mount(statusOf({ lastEventAt: Date.now() - 2_000 }));
  const thinking = mount(statusOf({ liveThinking: true, lastEventAt: Date.now() - 1_000 }));
  expect(waiting.host.querySelector("svg")?.innerHTML).not.toBe(
    thinking.host.querySelector("svg")?.innerHTML,
  );
  waiting.dispose();
  thinking.dispose();
});

test("a retry names its attempt", () => {
  const { host, dispose } = mount(
    statusOf({ retry: { attempt: 2, message: "overloaded" }, lastEventAt: Date.now() - 1_000 }),
  );
  expect(host.textContent).toContain("第 2 次重试");
  expect(host.querySelector('[class*="animate-pulse"]')).toBeNull();
  dispose();
});

test("compacting uses the vertical fold mark, distinct from archive and collapse-all", () => {
  expect(RUN_ICON.compacting).toBe("compact");
  const line = mount(statusOf({ compacting: true }));
  expect(line.host.textContent).toContain("正在压缩上下文");
  expect(line.host.querySelector("svg")?.innerHTML).toContain("m15 5-3 3-3-3");
  expect(line.host.querySelector("svg")?.innerHTML).not.toContain("M3 5h8");
  expect(line.host.querySelector("svg")?.classList.contains("compact-working")).toBe(true);
  line.dispose();

  const host = document.createElement("div");
  document.body.append(host);
  const dispose = render(
    () => <SessionStatusMark status={sessionStatus({ busy: true, compacting: true })} />,
    host,
  );
  // The slot beside the title is a mark wide. The three characters stay for
  // the reader that cannot see it.
  expect(host.querySelector(".rounded-sm")).toBeNull();
  expect(host.querySelector(".sr-only")?.textContent).toBe("压缩中");
  expect(host.querySelector("svg")?.innerHTML).toContain("m15 5-3 3-3-3");
  expect(host.querySelector("svg")?.classList.contains("compact-working")).toBe(true);
  dispose();

  const shelf = document.createElement("div");
  document.body.append(shelf);
  const disposeShelf = render(() => <Icon name="archive" class="size-3.5" />, shelf);
  const drawn = shelf.querySelector("svg")?.innerHTML ?? "";
  expect(drawn).toContain("22 12 16 12 14 15 10 15 8 12 2 12");
  expect(drawn).not.toContain("m15 5-3 3-3-3");
  disposeShelf();
});

test("a running tool is named", () => {
  const { host, dispose } = mount(statusOf({ runningTool: "bash", lastEventAt: Date.now() - 1_000 }));
  expect(host.textContent).toContain("正在运行 bash");
  dispose();
});

test("the evidence is one click away, and says what was never received", () => {
  const { dispose, trigger } = mount(statusOf({ lastEventAt: Date.now() - 45_000 }));
  trigger().click();
  const body = document.body.textContent ?? "";
  expect(body).toContain("上次后端事件");
  expect(body).toContain("未收到事件");
  expect(body).toContain("事件流");
  expect(body).toContain("等待提示时间");
  dispose();
});

test("the evidence names the event it did receive", () => {
  const { dispose, trigger } = mount(
    statusOf({
      lastEventAt: Date.now() - 45_000,
      lastEventType: "tool.call",
      lastFrameAt: Date.now() - 3_000,
      streamAlive: true,
      runStartedAt: Date.now() - 120_000,
      queued: 2,
    }),
  );
  trigger().click();
  const body = document.body.textContent ?? "";
  expect(body).toContain("tool.call");
  expect(body).toContain("最近一帧");
  expect(body).toContain("本次运行开始");
  expect(body).toContain("排队消息");
  dispose();
});

test("a dead stream is said plainly, and is not animated", () => {
  const { host, dispose } = mount(statusOf({ streamAlive: false }));
  expect(host.textContent).toContain("与服务端连接中断");
  expect(host.querySelector('[class*="animate-pulse"]')).toBeNull();
  dispose();
});
