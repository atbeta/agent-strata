import { expect, test, vi } from "vitest";
import { matchingRange, revealHit, bindSearchReveal } from "./search-reveal";

const cssEscape = (value: string) => value.replace(/[^a-zA-Z0-9_-]/g, (ch) => `\\${ch}`);

test("a match crosses inline markdown and syntax tokens without replacing their nodes", () => {
  const message = document.createElement("div");
  const strong = document.createElement("strong");
  strong.textContent = "Search";
  message.append("before ", strong, "Target after");
  expect(matchingRange(message, ["searchtarget"])?.toString()).toBe("SearchTarget");
  expect(matchingRange(message, ["other"])).toBeUndefined();
  expect(message.querySelector("strong")).toBe(strong);
});

test("a matching tool opens its run before the call and scrolls only its own pane", () => {
  vi.useFakeTimers();
  vi.stubGlobal("CSS", { escape: cssEscape });
  const pane = document.body.appendChild(document.createElement("div"));
  const row = document.createElement("div");
  row.dataset.rowId = "turn";
  const group = document.createElement("div");
  group.dataset.runFirst = "first";
  const call = document.createElement("div");
  call.dataset.callId = "second";
  const output = document.createElement("div");
  output.dataset.toolOutput = "";
  bindSearchReveal(group, () => group.append(call));
  bindSearchReveal(call, () => call.append(output));
  row.append(group);
  const owner = { jumpTo: vi.fn(), jumpToOffset: vi.fn() };
  const location = { kind: "tool", rowId: "turn", run: "first", call: "second", output: true } as const;
  const missing = vi.fn();
  try {
    const cancel = revealHit(pane, owner, location, ["hidden"], missing);
    expect(owner.jumpTo).toHaveBeenCalledWith("turn", "start");
    pane.append(row);
    vi.advanceTimersToNextFrame();
    expect(output.isConnected).toBe(true);
    expect(owner.jumpToOffset).toHaveBeenCalledWith("turn", 0);
    vi.advanceTimersToNextFrame();
    expect(output.hasAttribute("data-search-focus")).toBe(true);
    cancel();
    expect(output.hasAttribute("data-search-focus")).toBe(false);
    expect(missing).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
    vi.useRealTimers();
    pane.remove();
  }
});

test("a matching thought opens the folded activity run that absorbed its message", () => {
  vi.useFakeTimers();
  vi.stubGlobal("CSS", { escape: cssEscape });
  const pane = document.body.appendChild(document.createElement("div"));
  const row = document.createElement("div");
  row.dataset.rowId = "turn";
  const activity = document.createElement("div");
  activity.dataset.runMessages = "2,3";
  bindSearchReveal(activity, () => {
    const message = document.createElement("div");
    message.dataset.messageIndex = "3";
    const thought = document.createElement("div");
    thought.dataset.thought = "turn:m3:0";
    const body = document.createElement("div");
    body.className = "md";
    body.textContent = "hidden thought target";
    thought.append(body);
    message.append(thought);
    activity.append(message);
  });
  row.append(activity);
  const owner = { jumpTo: vi.fn(), jumpToOffset: vi.fn() };
  const location = { kind: "assistant", rowId: "turn", index: 3, thought: "turn:m3:0" } as const;
  const missing = vi.fn();
  try {
    const cancel = revealHit(pane, owner, location, [], missing);
    pane.append(row);
    vi.advanceTimersToNextFrame();
    const body = activity.querySelector<HTMLElement>(".md");
    expect(body?.isConnected).toBe(true);
    expect(owner.jumpToOffset).toHaveBeenCalledWith("turn", 0);
    vi.advanceTimersToNextFrame();
    expect(body?.hasAttribute("data-search-focus")).toBe(true);
    cancel();
    expect(missing).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
    vi.useRealTimers();
    pane.remove();
  }
});

test("a call inside a merged run is found by its original per-message run key", () => {
  vi.useFakeTimers();
  vi.stubGlobal("CSS", { escape: cssEscape });
  const pane = document.body.appendChild(document.createElement("div"));
  const row = document.createElement("div");
  row.dataset.rowId = "turn";
  const activity = document.createElement("div");
  activity.dataset.runFirst = "c0";
  activity.dataset.runKeys = "c0,c1";
  bindSearchReveal(activity, () => {
    const call = document.createElement("div");
    call.dataset.callId = "c1";
    activity.append(call);
  });
  row.append(activity);
  const owner = { jumpTo: vi.fn(), jumpToOffset: vi.fn() };
  const location = { kind: "tool", rowId: "turn", run: "c1", call: "c1", output: false } as const;
  const missing = vi.fn();
  try {
    const cancel = revealHit(pane, owner, location, ["hidden"], missing);
    pane.append(row);
    vi.advanceTimersToNextFrame();
    expect(activity.querySelector('[data-call-id="c1"]')?.isConnected).toBe(true);
    expect(owner.jumpToOffset).toHaveBeenCalledWith("turn", 0);
    cancel();
    expect(missing).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
    vi.useRealTimers();
    pane.remove();
  }
});
