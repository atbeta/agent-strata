import { expect, test, vi } from "vitest";
import { matchingRange, revealHit, bindSearchReveal } from "./search-reveal";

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
  vi.stubGlobal("CSS", { escape: (value: string) => value });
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
