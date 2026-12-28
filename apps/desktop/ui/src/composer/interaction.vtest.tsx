import { emptySessionView } from "@agent-strata/projector";
import { createSignal } from "solid-js";
import { render } from "solid-js/web";
import { afterEach, expect, test, vi } from "vitest";
import { SessionComposer, useSessionComposer, type SessionComposerCtl } from "../session-composer";
import { t } from "../i18n";
import { readDraft } from "../prompt-memory";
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
  vi.stubGlobal("scrollTo", vi.fn());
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

test("changing a file query clears old rows and Enter waits for the new results", async () => {
  vi.useFakeTimers();
  const request = vi.fn()
    .mockResolvedValueOnce(Response.json(["src/old.ts"]))
    .mockResolvedValueOnce(Response.json(["src/new.ts"]));
  vi.stubGlobal("fetch", request);
  const { c, input, key, box } = mount();
  input("@old");
  await vi.advanceTimersByTimeAsync(120);
  expect(c.menuItems()[0]?.value).toBe("src/old.ts");
  input("@new");
  expect(c.menuItems()).toEqual([]);
  expect(box.hasAttribute("aria-activedescendant")).toBe(false);
  key("Tab");
  key("Enter");
  expect(c.draft()).toBe("@new");
  expect(request).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(120);
  key("Enter");
  expect(c.draft()).toBe("@src/new.ts ");
});

test("the same file query in a new session cannot pick a previous session's path", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("fetch", async (url: string) =>
    Response.json([url.includes("opencode%3Ab") ? "b/index.ts" : "a/index.ts"]));
  const { c, input, key, switchTo, setView } = mount();
  input("@index");
  await vi.advanceTimersByTimeAsync(120);
  expect(c.menuItems()[0]?.value).toBe("a/index.ts");
  switchTo("opencode:b");
  setView(session("opencode:b", "p/first", "build"));
  c.resetFor("opencode:b");
  input("@index");
  key("Tab");
  expect(c.draft()).toBe("@index");
  await vi.advanceTimersByTimeAsync(120);
  key("Tab");
  expect(c.draft()).toBe("@b/index.ts ");
});

test("a failed file lookup leaves no pending selection and Escape dismisses a pending one", async () => {
  vi.useFakeTimers();
  const request = vi.fn()
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce(new Response(null, { status: 204 }));
  vi.stubGlobal("fetch", request);
  const { c, input, key } = mount();
  input("@missing");
  await vi.advanceTimersByTimeAsync(120);
  expect(c.menuHint()).toBeUndefined();
  expect(c.menuItems()).toEqual([]);
  key("Enter");
  await vi.advanceTimersByTimeAsync(0);
  expect(request.mock.calls[1]?.[0]).toContain("/prompt");
  input("@another");
  key("Escape");
  expect(c.menuOpen()).toBe(false);
  expect(c.draft()).toBe("@another");
});

async function chooseHighEffort() {
  function click(node: HTMLElement) {
    node.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0 }));
    node.dispatchEvent(new MouseEvent("pointerup", { bubbles: true, button: 0 }));
    node.click();
  }
  click(host.querySelector<HTMLElement>(`button[aria-label="${t("picker.effort")}"]`)!);
  const high = await vi.waitFor(() => {
    const item = [...document.querySelectorAll<HTMLElement>("[role=menuitem]")].find((el) => el.textContent === "high");
    expect(item).toBeTruthy();
    return item!;
  });
  click(high);
}

test("effort survives a refresh but stays with the session even when both models support it", async () => {
  const { c, switchTo, setView } = mount();
  await chooseHighEffort();
  setView(session("opencode:a", "p/second", "plan"));
  expect(c.choice().variant).toBe("high");
  switchTo("opencode:b");
  c.resetFor("opencode:b");
  expect(c.choice().variant).toBeUndefined();
  expect(c.choice().model).toBeUndefined();
  setView(session("opencode:b", "p/second", "plan"));
  expect(c.choice().variant).toBeUndefined();
});

test("an inherited model change cannot send an unsupported effort", async () => {
  const { c, setView } = mount();
  await chooseHighEffort();
  expect(c.choice().variant).toBe("high");
  setView(session("opencode:a", "p/first", "plan"));
  expect(c.effortVariants()).toBe(0);
  expect(c.choice().model?.modelID).toBe("first");
  expect(c.choice().variant).toBeUndefined();

  // An unavailable inherited model must not borrow another model's effort or identity.
  setView(session("opencode:a", "p/missing", "plan"));
  expect(c.choice().model?.modelID).toBe("missing");
  expect(c.choice().variant).toBeUndefined();
});

test.each(["inbox", "history"])("%s withdrawal returns to its original draft after a switch", async (source) => {
  let finish!: (response: Response) => void;
  const pending = new Promise<Response>((resolve) => { finish = resolve; });
  vi.stubGlobal("fetch", () => pending);
  const { c, switchTo, setView, input } = mount();
  input("draft A");
  if (source === "inbox") c.editQueuedTurn("queued", "follow-up");
  else void c.revertToDraft("earlier", "follow-up");
  switchTo("opencode:b");
  setView(session("opencode:b", "p/first", "build"));
  c.resetFor("opencode:b");
  c.editTurn("other", "draft B");
  finish(Response.json({ ok: true }));
  await vi.waitFor(() => expect(readDraft("opencode:a")).toBe("follow-up\ndraft A"));
  expect(c.draft()).toBe("draft B");
  expect(c.editingTurn()).toBe(true);
  switchTo("opencode:a");
  c.resetFor("opencode:a");
  expect(c.draft()).toBe("follow-up\ndraft A");
  expect(c.queued()).toEqual([]);
});

test("a file still being read cannot attach to a different conversation", async () => {
  const { c, switchTo, setView } = mount();
  const file = new File(["A"], "private.txt", { type: "text/plain" });
  let finish!: (data: ArrayBuffer) => void;
  file.arrayBuffer = () => new Promise<ArrayBuffer>((resolve) => { finish = resolve; });
  const reading = c.addFiles([file]);
  switchTo("opencode:b");
  setView(session("opencode:b", "p/first", "build"));
  c.resetFor("opencode:b");
  finish(new ArrayBuffer(1));
  await reading;
  expect(c.attachments()).toEqual([]);
});

test("editing history does not overwrite an unsent draft", () => {
  const { c, input } = mount();
  input("unsent");
  c.editTurn("earlier", "history");
  expect(c.draft()).toBe("unsent");
  expect(c.editingTurn()).toBe(false);
  expect(host.textContent).toContain(t("composer.editing_draft_busy"));
  input("");
  c.editTurn("earlier", "history");
  expect(c.editingTurn()).toBe(true);
  expect(c.draft()).toBe("history");
});

test("a revert keeps words typed while waiting and never submits them", async () => {
  const request = vi.fn().mockResolvedValue(Response.json({ ok: true }));
  vi.stubGlobal("fetch", request);
  const { c, input } = mount();
  const operation = c.revertToDraft("earlier", "taken back");
  input("new draft");
  await operation;
  expect(c.draft()).toBe("taken back\nnew draft");
  expect(request).toHaveBeenCalledTimes(1);
  expect(request.mock.calls[0]?.[0]).toContain("opencode%3Aa/revert");
});
