import { afterEach, expect, test, vi } from "vitest";
import { render } from "solid-js/web";
import { ShapePicker } from "./shape-picker";
import type { Shape } from "./theme";

const options: { id: Shape; label: string }[] = [
  { id: "soft", label: "圆角" },
  { id: "lifted", label: "悬浮" },
  { id: "outline", label: "线框" },
  { id: "angular", label: "棱角" },
];

let dispose: (() => void) | undefined;
let host: HTMLDivElement | undefined;

afterEach(() => {
  dispose?.();
  dispose = undefined;
  host?.remove();
  host = undefined;
});

function mount(onChange: (id: Shape) => void) {
  host = document.body.appendChild(document.createElement("div"));
  dispose = render(
    () => <ShapePicker label="形状" value="lifted" scheme="dark" options={options} onChange={onChange} />,
    host,
  );
  return host;
}

test("each shape option carries its own live material preview", () => {
  const host = mount(() => {});
  const radios = host.querySelectorAll('[role="radio"]');
  expect(radios).toHaveLength(4);
  expect(Array.from(host.querySelectorAll(".shape-preview"), (el) => el.getAttribute("data-shape"))).toEqual([
    "soft",
    "lifted",
    "outline",
    "angular",
  ]);
  expect(radios[1]?.getAttribute("aria-checked")).toBe("true");
  expect(host.querySelector(".shape-preview")?.getAttribute("data-scheme")).toBe("dark");
  expect(host.querySelectorAll(".shape-preview .surface-card")).toHaveLength(4);
});

test("shape previews keep mouse and roving keyboard selection", () => {
  const change = vi.fn();
  const host = mount(change);
  const radios = Array.from(host.querySelectorAll<HTMLButtonElement>('[role="radio"]'));
  radios[0]!.click();
  expect(change).toHaveBeenLastCalledWith("soft");
  radios[1]!.focus();
  radios[1]!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }));
  expect(change).toHaveBeenLastCalledWith("outline");
  expect(document.activeElement).toBe(radios[2]);
  radios[2]!.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true, cancelable: true }));
  expect(change).toHaveBeenLastCalledWith("angular");
  expect(document.activeElement).toBe(radios[3]);
});
