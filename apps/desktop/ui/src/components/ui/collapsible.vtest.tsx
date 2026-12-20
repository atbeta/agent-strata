import { afterEach, expect, test, vi } from "vitest";
import { createSignal } from "solid-js";
import { render } from "solid-js/web";
import { Collapsible } from "./collapsible";

let dispose: (() => void) | undefined;

afterEach(() => {
  dispose?.();
  dispose = undefined;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.innerHTML = "";
});

function mount(initial: boolean, withCssTransition = false) {
  const host = document.createElement("div");
  if (withCssTransition) {
    const style = document.createElement("style");
    style.textContent = ".collapse-grid { transition-duration: 160ms; }";
    host.appendChild(style);
  }
  document.body.appendChild(host);
  const [open, setOpen] = createSignal(initial);
  dispose = render(
    () => (
      <Collapsible open={open()}>
        <p data-body="">Body content</p>
      </Collapsible>
    ),
    host,
  );
  return { host, setOpen };
}

function fireGridTransitionEnd(el: Element) {
  const event = new Event("transitionend", { bubbles: true });
  Object.defineProperty(event, "propertyName", { value: "grid-template-rows" });
  el.dispatchEvent(event);
}

test("closed collapsible renders nothing; open collapsible renders settled immediately", () => {
  const closed = mount(false);
  expect(closed.host.querySelector("[data-body]")).toBeNull();
  dispose?.();

  const opened = mount(true, true);
  const grid = opened.host.querySelector<HTMLElement>(".collapse-grid");
  expect(grid).not.toBeNull();
  expect(grid?.hasAttribute("data-open")).toBe(true);
  expect(grid?.hasAttribute("data-settled")).toBe(true);
  expect(opened.host.querySelector("[data-body]")?.textContent).toBe("Body content");
});

test("without active CSS transition (jsdom default), open and close settle synchronously", () => {
  const { host, setOpen } = mount(false, false);
  expect(host.querySelector("[data-body]")).toBeNull();

  setOpen(true);
  const grid = host.querySelector<HTMLElement>(".collapse-grid");
  expect(grid?.hasAttribute("data-open")).toBe(true);
  expect(grid?.hasAttribute("data-settled")).toBe(true);

  setOpen(false);
  expect(host.querySelector("[data-body]")).toBeNull();
});

test("with active CSS transition, closing holds mount with inert until transitionend and re-opening cancels unmount", async () => {
  const { host, setOpen } = mount(true, true);
  const grid = host.querySelector<HTMLElement>(".collapse-grid")!;
  expect(grid.hasAttribute("data-open")).toBe(true);

  // Start closing: stays mounted with inert while shrinking.
  setOpen(false);
  expect(host.querySelector("[data-body]")).not.toBeNull();
  expect(grid.hasAttribute("data-open")).toBe(false);
  expect(grid.hasAttribute("data-settled")).toBe(false);
  expect(grid.inert).toBe(true);

  // Re-open mid-close: reverses smoothly and stays mounted.
  setOpen(true);
  expect(grid.hasAttribute("data-open")).toBe(true);
  expect(grid.inert).toBe(false);
  fireGridTransitionEnd(grid);
  expect(grid.hasAttribute("data-settled")).toBe(true);

  // Close again and let transitionend finish -> unmounts cleanly.
  setOpen(false);
  expect(host.querySelector("[data-body]")).not.toBeNull();
  fireGridTransitionEnd(grid);
  expect(host.querySelector("[data-body]")).toBeNull();
});

test("respects prefers-reduced-motion by unmounting immediately on close", () => {
  vi.stubGlobal("matchMedia", () => ({ matches: true }) as MediaQueryList);
  const { host, setOpen } = mount(true, true);
  expect(host.querySelector("[data-body]")).not.toBeNull();

  setOpen(false);
  expect(host.querySelector("[data-body]")).toBeNull();
});
