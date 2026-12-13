import { expect, test } from "vitest";
import { render } from "solid-js/web";
import { Md, parsed } from "./md";

const source = "| Name | Size |\n| :--- | ---: |\n| Guide | 12 |";

test("live, finished and cached tables keep one focusable frame and author alignment", () => {
  for (const finished of [false, true, true]) {
    const content = parsed(source, finished);
    expect(content.querySelectorAll(".md-table")).toHaveLength(1);
    const frame = content.querySelector<HTMLElement>(".md-table")!;
    expect(frame.tabIndex).toBe(0);
    expect(frame.querySelector("table th:last-child")?.getAttribute("align")).toBe("right");
    expect(frame.querySelector("table td:last-child")?.getAttribute("align")).toBe("right");
  }
});

test("horizontal arrow keys pan only an overflowing table and leave shortcuts alone", () => {
  const host = document.body.appendChild(document.createElement("div"));
  const dispose = render(() => <Md text={source} />, host);
  try {
    const frame = host.querySelector<HTMLElement>(".md-table")!;
    const press = (key: string, altKey = false) =>
      frame.dispatchEvent(new KeyboardEvent("keydown", { key, altKey, cancelable: true, bubbles: true }));
    expect(press("ArrowRight")).toBe(true);
    Object.defineProperty(frame, "scrollWidth", { value: 400 });
    expect(press("ArrowRight", true)).toBe(true);
    expect(frame.scrollLeft).toBe(0);
    expect(press("ArrowRight")).toBe(false);
    expect(frame.scrollLeft).toBeGreaterThan(0);
    expect(press("ArrowLeft")).toBe(false);
    expect(frame.scrollLeft).toBe(0);
  } finally {
    dispose();
    host.remove();
  }
});
