import { afterEach, expect, test } from "vitest";
import { render } from "solid-js/web";
import { SectionHeader } from "./section-header";

let dispose: (() => void) | undefined;

afterEach(() => {
  dispose?.();
  dispose = undefined;
  document.body.innerHTML = "";
});

function mount(open: boolean, lane = false) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  dispose?.();
  dispose = render(
    () => (
      <SectionHeader
        label="Project"
        count={1}
        open={open}
        onToggle={() => {}}
        icon="folder"
        chevron={lane}
        lane={lane}
      />
    ),
    host,
  );
  return host;
}

test("a collapsible group keeps one row height open or closed", () => {
  const opened = mount(true).querySelector("h2")!.className;
  const closed = mount(false).querySelector("h2")!.className;

  for (const cls of [opened, closed]) {
    expect(cls).toContain("h-[var(--list-row-height)]");
    expect(cls).toContain("hover:bg-secondary/70");
    expect(cls).not.toContain("py-0.5");
    expect(cls).not.toContain("pt-2.5");
  }

  const button = mount(false).querySelector("button")!;
  expect(button.className).toContain("h-full");
});

test("a folder row reveals its fold arrow on hover in the same icon column", () => {
  const host = mount(false);
  const button = host.querySelector("button")!;
  const chevron = [...button.querySelectorAll("svg")].find(
    (svg) => svg.querySelector("path")?.getAttribute("d") === "M4 6.2 8 10l4-3.8",
  );
  const folder = [...button.querySelectorAll("svg")].find((svg) =>
    svg.querySelector("path")?.getAttribute("d")?.startsWith("M20 20a2 2 0 0 0 2-2V8"),
  );

  expect(chevron).not.toBeNull();
  expect(chevron?.getAttribute("class")).toContain("opacity-0");
  expect(chevron?.getAttribute("class")).toContain("group-hover/hdr:opacity-100");
  expect(chevron?.getAttribute("class")).toContain("-rotate-90");
  expect(folder?.getAttribute("class")).toContain("group-hover/hdr:opacity-0");
});

test("an open folder's hover arrow points back down", () => {
  const host = mount(true);
  const chevron = [...host.querySelectorAll("button svg")].find(
    (svg) => svg.querySelector("path")?.getAttribute("d") === "M4 6.2 8 10l4-3.8",
  );
  expect(chevron?.getAttribute("class")).toContain("group-hover/hdr:opacity-100");
  expect(chevron?.getAttribute("class")).not.toContain("-rotate-90");
});

test("a lane keeps its label shape rather than becoming a list row", () => {
  const cls = mount(false, true).querySelector("h2")!.className;
  expect(cls).toContain("pt-2.5");
  expect(cls).not.toContain("h-[var(--list-row-height)]");
});
