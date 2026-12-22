import { afterEach, expect, test, vi } from "vitest";
import { createRoot, createSignal } from "solid-js";
import { render } from "solid-js/web";
import { ReplayBar } from "./replay-bar";
import { useSessionComposer } from "./session-composer";
import { setLocale, t } from "./i18n";
import type { TraceBlock } from "./trace-model";

let dispose: (() => void) | undefined;

afterEach(() => {
  dispose?.();
  dispose = undefined;
  vi.restoreAllMocks();
  document.body.innerHTML = "";
});

function sampleBlock(overrides: Partial<TraceBlock> = {}): TraceBlock {
  return {
    key: "tool:1",
    seq: 42,
    firstSeq: 40,
    ts: "2026-01-01T00:00:00Z",
    startTs: 1_000,
    endTs: 1_500,
    lane: "tool",
    turn: 3,
    step: 2,
    status: "ok",
    title: "bash",
    preview: "ls -la",
    tone: "bg-event-tool",
    ...overrides,
  };
}

test("ReplayBar shows snapshot position, status hints, and wires step and return actions", () => {
  setLocale("zh");
  const host = document.body.appendChild(document.createElement("div"));
  const events: string[] = [];
  dispose = render(
    () => (
      <ReplayBar
        block={sampleBlock()}
        hasDraft
        liveRunning
        canStepPrev
        canStepNext={false}
        onStepPrev={() => events.push("prev")}
        onStepNext={() => events.push("next")}
        onReturnLive={() => events.push("return")}
      />
    ),
    host,
  );

  expect(host.textContent).toContain(t("trace.replaying"));
  expect(host.textContent).toContain(t("trace.step", { turn: 3, step: 2 }));
  expect(host.textContent).toContain("bash");
  expect(host.textContent).toContain(t("trace.bar.draftKept"));
  expect(host.textContent).toContain(t("trace.bar.sessionRunning"));

  const prev = host.querySelector<HTMLButtonElement>(`button[aria-label="${t("trace.bar.prev")}"]`);
  const next = host.querySelector<HTMLButtonElement>(`button[aria-label="${t("trace.bar.next")}"]`);
  expect(prev?.disabled).toBe(false);
  expect(next?.disabled).toBe(true);

  prev!.click();
  const returnBtn = Array.from(host.querySelectorAll("button")).find((btn) =>
    btn.textContent?.includes(t("trace.bar.return")),
  );
  expect(returnBtn).toBeDefined();
  returnBtn!.click();

  expect(events).toEqual(["prev", "return"]);
});

test("ReplayBar omits optional hints and step controls when not applicable and handles null block", () => {
  setLocale("en");
  const host = document.body.appendChild(document.createElement("div"));
  const onReturn = vi.fn();
  dispose = render(
    () => (
      <ReplayBar
        block={null}
        hasDraft={false}
        liveRunning={false}
        canStepPrev={false}
        canStepNext={false}
        onStepPrev={() => {}}
        onStepNext={() => {}}
        onReturnLive={onReturn}
      />
    ),
    host,
  );

  expect(host.textContent).toContain(t("trace.replaying"));
  expect(host.textContent).not.toContain(t("trace.bar.draftKept"));
  expect(host.textContent).not.toContain(t("trace.bar.sessionRunning"));
  expect(host.querySelector(`button[aria-label="${t("trace.bar.prev")}"]`)).toBeNull();
  expect(host.querySelector(`button[aria-label="${t("trace.bar.next")}"]`)).toBeNull();

  const returnBtn = Array.from(host.querySelectorAll("button")).find((btn) =>
    btn.textContent?.includes(t("trace.bar.return")),
  );
  returnBtn!.click();
  expect(onReturn).toHaveBeenCalledTimes(1);
});

test("useSessionComposer blocks writes while a historical replay snapshot is active", () => {
  const onBuiltin = vi.fn();
  const fetchSpy = vi.spyOn(globalThis, "fetch");

  createRoot((cleanup) => {
    dispose = cleanup;
    const [replayPos, setReplayPos] = createSignal<number | null>(42);
    const composer = useSessionComposer({
      sessionId: () => "ses_replay_guard",
      view: () => undefined,
      booting: () => false,
      caps: () => ({ extension: "opencode", connected: true, commands: true, shell: false, attachments: false, revert: true, inbox: false }),
      commands: () => [{ name: "compact", description: "Compact", source: "builtin" }],
      onBuiltin,
      options: () => undefined,
      replayPos,
      refreshView: () => Promise.resolve(),
      sessionActivity: () => [],
    });

    composer.setDraft("keep my draft");
    expect(composer.canSend()).toBe(false);

    // Every write entry point is refused while replaying, leaving draft intact.
    composer.send();
    composer.editTurn("turn_1", "overwritten");
    composer.runQuickCommand("compact");
    expect(composer.draft()).toBe("keep my draft");
    expect(onBuiltin).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();

    // Returning to live restores writability without losing the preserved draft.
    setReplayPos(null);
    expect(composer.canSend()).toBe(true);
    expect(composer.draft()).toBe("keep my draft");
    composer.runQuickCommand("compact");
    expect(onBuiltin).toHaveBeenCalledWith("compact", "");
  });
});
