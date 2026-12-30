import { expect, test, vi } from "vitest";
import { createSignal } from "solid-js";
import { render } from "solid-js/web";
import type { Turn } from "./api";
import { setLocale } from "./i18n";
import { TurnBlock } from "./transcript";
import { revealHit } from "./search-reveal";
import type { TurnPart } from "./turn-segments";

function quietStepsTurn(): Turn {
  const assistant: Turn["assistant"] = Array.from({ length: 8 }, (_, i) => ({
    msg_id: `m${i}`,
    content: [{ type: "thinking" as const, text: `thinking step ${i}` }],
    stop_reason: "tool-calls",
  }));
  assistant.push({
    msg_id: "m8",
    content: [{ type: "text" as const, text: "the prose answer" }],
    stop_reason: "end_turn",
  });
  return {
    turn_id: "grouped-turn",
    user: [{ type: "text", text: "do it" }],
    assistant,
    tool_calls: assistant.slice(0, 8).map((m, i) => ({
      call_id: `c${i}`,
      tool: "terminal_write",
      input: { terminal_id: "pty", data: `echo ${i}\n` },
      status: "ok" as const,
      msg_id: m.msg_id,
    })),
  };
}

const whole = (turn: Turn, mode: TurnPart["mode"]): TurnPart => ({
  part: 0,
  last: true,
  msgFrom: 0,
  msgTo: turn.assistant.length,
  mode,
});

test("a settled grouped turn folds quiet thinking and terminal steps behind one run", () => {
  setLocale("en");
  const turn = quietStepsTurn();
  const host = document.body.appendChild(document.createElement("div"));
  const dispose = render(() => <TurnBlock turn={turn} part={whole(turn, "grouped")} />, host);
  try {
    const activity = host.querySelector<HTMLElement>("[data-run-messages]");
    expect(activity).not.toBeNull();
    expect(host.querySelectorAll("[data-run-messages]").length).toBe(1);
    expect(activity?.dataset.runMessages).toBe("0,1,2,3,4,5,6,7");
    const header = host.querySelector<HTMLButtonElement>('button[aria-expanded="false"]');
    expect(header?.textContent).toContain("8 tool calls");
    expect(host.textContent).toContain("the prose answer");
    expect(host.querySelector("[data-thought]")).toBeNull();
    expect(host.querySelector("[data-call-id]")).toBeNull();

    header!.click();
    expect(header!.getAttribute("aria-expanded")).toBe("true");
    expect(host.querySelectorAll("[data-thought]").length).toBe(8);
    expect(host.querySelectorAll("[data-call-id]").length).toBe(8);
    expect(host.textContent).toContain("thinking step 0");
    expect(host.textContent).toContain("echo 7");
    expect(host.textContent).toContain("the prose answer");
  } finally {
    dispose();
    host.remove();
  }
});

test("a plain live turn keeps the old per-message rows and tool cards", () => {
  setLocale("en");
  const turn = quietStepsTurn();
  const host = document.body.appendChild(document.createElement("div"));
  const dispose = render(
    () => <TurnBlock turn={turn} part={whole(turn, "plain")} live={() => true} tailTurn={() => true} />,
    host,
  );
  try {
    expect(host.querySelector("[data-run-messages]")).toBeNull();
    expect(host.querySelectorAll('[data-message-role="assistant"]').length).toBe(9);
    expect(host.querySelectorAll("[data-thought]").length).toBe(8);
    expect(host.querySelectorAll("[data-call-id]").length).toBe(8);
    expect(host.textContent).toContain("the prose answer");
    expect(host.textContent).not.toContain("8 tool calls");
  } finally {
    dispose();
    host.remove();
  }
});

test("searching a folded thought opens its activity run in the mounted transcript", () => {
  vi.useFakeTimers();
  vi.stubGlobal("CSS", { escape: (value: string) => value.replace(/[^a-zA-Z0-9_-]/g, (ch) => `\\${ch}`) });
  const turn = quietStepsTurn();
  const pane = document.body.appendChild(document.createElement("div"));
  const row = pane.appendChild(document.createElement("div"));
  row.dataset.rowId = turn.turn_id;
  const dispose = render(() => <TurnBlock turn={turn} part={whole(turn, "grouped")} />, row);
  const owner = { jumpTo: vi.fn(), jumpToOffset: vi.fn() };
  const missing = vi.fn();
  try {
    expect(row.querySelector('[data-thought="m3:0"]')).toBeNull();
    const cancel = revealHit(
      pane,
      owner,
      { kind: "assistant", rowId: turn.turn_id, index: 3, thought: "m3:0" },
      [],
      missing,
    );
    vi.advanceTimersToNextFrame();
    const thought = row.querySelector<HTMLElement>('[data-thought="m3:0"]');
    expect(thought).not.toBeNull();
    expect(row.querySelector<HTMLElement>("[data-run-messages]")?.dataset.runMessages).toBe("0,1,2,3,4,5,6,7");
    expect(owner.jumpTo).not.toHaveBeenCalled();
    expect(owner.jumpToOffset).toHaveBeenCalledWith(turn.turn_id, 0);
    vi.advanceTimersToNextFrame();
    expect(row.querySelector("[data-search-focus]")?.classList.contains("md")).toBe(true);
    cancel();
    expect(missing).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
    vi.useRealTimers();
    dispose();
    pane.remove();
  }
});

test("an activity run with an attention-needing child stays expanded until the child settles", () => {
  setLocale("en");
  const base = quietStepsTurn();
  const turn: Turn = {
    ...base,
    tool_calls: base.tool_calls.map((call, i) =>
      i === 2 ? { ...call, tool: "task", child_session_id: "child-1" } : call,
    ),
  };
  const [busy, setBusy] = createSignal(true);
  const host = document.body.appendChild(document.createElement("div"));
  const dispose = render(
    () => (
      <TurnBlock
        turn={turn}
        part={whole(turn, "grouped")}
        childOf={(id) => (id === "child-1" ? { title: "Subtask", status: busy() ? "active" : "completed", busy: busy() } : undefined)}
      />
    ),
    host,
  );
  try {
    const header = host.querySelector<HTMLButtonElement>("button[aria-expanded]")!;
    expect(header.getAttribute("aria-expanded")).toBe("true");
    expect(host.querySelectorAll("[data-call-id]").length).toBe(8);

    setBusy(false);
    expect(header.getAttribute("aria-expanded")).toBe("false");
    expect(host.querySelector("[data-call-id]")).toBeNull();
  } finally {
    dispose();
    host.remove();
  }
});

test.each(["plain", "grouped"] as const)(
  "TurnBlock (%s) renders earlier unattributed tool calls before the final reply",
  (mode) => {
    setLocale("en");
    const earlier = "msg_27614e67e0016N2wRI0CymPylr";
    const finalMsg = "msg_276151ff6001z6VHuejGGFs5Gc";
    const turn: Turn = {
      turn_id: "t-order",
      assistant: [{ msg_id: finalMsg, content: [{ type: "text", text: "All checks passed." }] }],
      tool_calls: [
        { call_id: "c-early", msg_id: earlier, tool: "bash", input: { command: "bun test" }, status: "ok" },
      ],
    };
    const host = document.body.appendChild(document.createElement("div"));
    const dispose = render(() => <TurnBlock turn={turn} part={whole(turn, mode)} />, host);
    try {
      const callEl = host.querySelector<HTMLElement>('[data-call-id="c-early"]')!;
      const msgEl = host.querySelector<HTMLElement>('[data-message-role="assistant"]')!;
      expect(callEl).not.toBeNull();
      expect(msgEl).not.toBeNull();
      // Tool call must precede the final assistant output in DOM order.
      expect(Boolean(callEl.compareDocumentPosition(msgEl) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
    } finally {
      dispose();
      host.remove();
    }
  },
);
