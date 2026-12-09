import { beforeAll, expect, test } from "vitest";
import { render } from "solid-js/web";
import { BlockText } from "./transcript";
import { setLocale } from "./i18n";
import type { ContentBlock } from "./api";

/**
 * A thought with nothing in it is not a row, and it is not the live row
 * either. Both are render-time facts: `bun test` never mounts a component, so
 * a block list that grows an empty row — and paints the finished row above it
 * as still thinking — passes every other suite in the repo.
 */

beforeAll(() => {
  setLocale("zh");
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  Element.prototype.scrollIntoView ??= () => {};
  window.matchMedia ??= ((query: string) => ({
    matches: false,
    media: query,
  })) as unknown as typeof window.matchMedia;
});

const thought = (text: string): ContentBlock => ({ type: "thinking", text });
const words = (text: string): ContentBlock => ({ type: "text", text });

function mount(blocks: ContentBlock[], live?: boolean) {
  const host = document.createElement("div");
  document.body.append(host);
  const dispose = render(() => <BlockText blocks={blocks} live={live} />, host);
  return {
    host,
    dispose,
    /** one row per thought — the row is the only thing that expands */
    thoughts: () => host.querySelectorAll("button[aria-expanded]").length,
    pulsing: () => host.querySelector('[class*="animate-pulse"]') !== null,
  };
}

test("a thought with nothing in it draws no row", () => {
  const { host, dispose, thoughts } = mount([thought("")]);
  expect(thoughts()).toBe(0);
  expect(host.textContent).toBe("");
  dispose();
});

test("a thought with words still draws its row", () => {
  const { host, dispose, thoughts } = mount([thought("mull it over")]);
  expect(thoughts()).toBe(1);
  expect(host.textContent).toContain("思考");
  dispose();
});

test("an empty thought after a finished one does not make that one live", () => {
  const { host, dispose, thoughts, pulsing } = mount([thought("mull it over"), thought("")], true);
  expect(thoughts()).toBe(1);
  expect(host.textContent).toContain("思考");
  expect(host.textContent).not.toContain("思考中");
  expect(pulsing()).toBe(false);
  dispose();
});

test("a thought still being written is the live row", () => {
  const { host, dispose, thoughts, pulsing } = mount([thought("mull it over")], true);
  expect(thoughts()).toBe(1);
  expect(host.textContent).toContain("思考中");
  expect(pulsing()).toBe(true);
  dispose();
});

test("an empty thought between a finished one and the words being written draws nothing", () => {
  const { host, dispose, thoughts } = mount([thought("mull it over"), thought(""), words("writing")], true);
  expect(thoughts()).toBe(1);
  expect(host.textContent).toContain("writing");
  dispose();
});
