import { emptySessionView } from "@agent-strata/projector";
import { createSignal } from "solid-js";
import { render } from "solid-js/web";
import { afterEach, expect, test, vi } from "vitest";
import { SessionComposer, useSessionComposer, type SessionComposerCtl } from "../session-composer";
import { writePreferredModel } from "../model-preference";

let dispose: (() => void) | undefined;
const host = document.createElement("div");

afterEach(() => {
  dispose?.();
  dispose = undefined;
  host.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  localStorage.clear();
});

function session(id: string, model: string, agent: string) {
  const view = emptySessionView(id, "opencode");
  view.turns = [{ turn_id: "t", assistant: [{ content: [], model, agent }], tool_calls: [] }];
  return view;
}

function mount() {
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    disconnect() {}
  });
  Element.prototype.scrollIntoView ??= () => {};
  document.body.appendChild(host);
  const [sessionId, switchTo] = createSignal("opencode:a");
  const [view, setView] = createSignal(session(sessionId(), "p/second", "plan"));
  const onBuiltin = vi.fn();
  let c!: SessionComposerCtl;
  dispose = render(() => {
    c = useSessionComposer({
      sessionId,
      view,
      booting: () => view().session_id !== sessionId(),
      caps: () => ({ connected: true, extension: "opencode" }),
      commands: () => [{ name: "compact", source: "builtin" }, { name: "help", source: "builtin" }],
      onBuiltin,
      options: () => ({
        models: [
          { providerID: "p", modelID: "first", name: "First" },
          { providerID: "p", modelID: "second", name: "Second", variants: ["high"] },
        ],
        agents: [{ name: "build" }, { name: "plan" }],
      }),
      replayPos: () => null,
      refreshView: async () => {},
      sessionActivity: () => [],
    });
    return <SessionComposer c={c} sessionId={sessionId} plan={undefined} title={undefined} />;
  }, host);
  const box = host.querySelector("textarea")!;
  const key = (key: string, options: KeyboardEventInit = {}) =>
    box.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...options }));
  const input = (text: string, isComposing = false) => {
    box.value = text;
    box.dispatchEvent(new InputEvent("input", { bubbles: true, isComposing }));
  };
  return { c, box, input, key, switchTo, setView, onBuiltin };
}

test("session choices survive refresh, reset on a cold switch and resolve on a warm switch", () => {
  const { c, key, switchTo, setView } = mount();
  expect(c.choice()).toMatchObject({ agent: "plan", model: { providerID: "p", modelID: "second" } });
  expect(c.effortVariants()).toBe(1);
  expect(host.querySelector(".composer-model")?.textContent).toContain("Second");
  key("Tab", { shiftKey: true });
  setView(session("opencode:a", "p/second", "plan"));
  expect(c.choice().agent).toBe("build");
  setView(session("opencode:a", "p/second", "build"));
  setView(session("opencode:a", "p/second", "plan"));
  expect(c.choice().agent).toBe("plan");

  switchTo("opencode:b");
  c.resetFor("opencode:b");
  expect(c.choice().agent).toBeUndefined();
  expect(c.choice().model).toBeUndefined();
  writePreferredModel("p/second");
  setView(emptySessionView("opencode:b", "opencode"));
  expect(c.choice()).toMatchObject({ agent: "build", model: { modelID: "second" } });

  setView(session("opencode:c", "p/first", "plan"));
  switchTo("opencode:c");
  c.resetFor("opencode:c");
  expect(c.choice()).toMatchObject({ agent: "plan", model: { modelID: "first" } });
});

test("IME confirmation keeps ordinary text and runs a completed slash command once", () => {
  const { c, box, key, input, onBuiltin } = mount();
  for (const text of ["中文", "/compact"]) {
    box.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    input(text, true);
    key("Enter", { isComposing: true });
    expect(onBuiltin).not.toHaveBeenCalled();
    box.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
    if (text === "中文") expect(c.draft()).toBe(text);
  }
  expect(onBuiltin).toHaveBeenCalledExactlyOnceWith("compact", "");
  expect(c.draft()).toBe("");
});

test("switching from file search to slash commands cancels the old result and keeps keyboard selection", async () => {
  vi.useFakeTimers();
  let complete!: (response: Response) => void;
  const pending = new Promise<Response>((resolve) => { complete = resolve; });
  const request = vi.fn((_url: string, _init: RequestInit) => pending);
  vi.stubGlobal("fetch", request);
  const { c, input, key, box, onBuiltin } = mount();
  input("@src");
  await vi.advanceTimersByTimeAsync(120);
  expect(request).toHaveBeenCalledOnce();
  const signal = request.mock.calls[0]![1].signal;
  expect(signal?.aborted).toBe(false);
  input("/");
  expect(signal?.aborted).toBe(true);
  key("ArrowDown");
  complete(Response.json(["src/late.ts"]));
  await vi.advanceTimersByTimeAsync(0);
  expect(c.menuItems().map((item) => item.value)).toEqual(["compact", "help"]);
  expect(box.getAttribute("aria-activedescendant")).toBe(c.menuId + "-1");
  key("Enter");
  expect(onBuiltin).toHaveBeenCalledExactlyOnceWith("help", "");
});

test("Tab inserts a file at the caret without cycling agent or sending the draft", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("fetch", async () => Response.json(["src/notes.md"]));
  const { c, input, key, box } = mount();
  input("请看 @not");
  await vi.advanceTimersByTimeAsync(120);
  expect(c.menuItems()[0]).toMatchObject({ label: "notes.md", detail: "src" });
  key("Tab");
  await Promise.resolve();
  expect(box.value).toBe("请看 @src/notes.md ");
  expect(box.selectionStart).toBe(box.value.length);
  expect(c.menuOpen()).toBe(false);
  expect(c.choice().agent).toBe("plan");
});
