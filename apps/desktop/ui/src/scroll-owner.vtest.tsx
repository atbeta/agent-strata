import { createRoot } from "solid-js";
import { expect, test, vi } from "vitest";
import { createRowLayout } from "./row-layout";
import { createScrollOwner, type ScrollOwner } from "./scroll-owner";

test.each([false, true])("return to latest with a delayed scrollHeight and user scroll = %s", (scrollUp) => {
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    disconnect() {}
  });
  vi.useFakeTimers();
  const el = document.body.appendChild(document.createElement("div"));
  const ids = ["a", "b"];
  let height = 1000;
  Object.defineProperties(el, {
    clientHeight: { value: 400 },
    scrollHeight: { get: () => height },
  });
  const layout = createRowLayout({ ids: () => ids, gap: 0, estimate: 500 });
  let owner!: ScrollOwner;
  const dispose = createRoot((cleanup) => {
    owner = createScrollOwner({
      scroller: () => el,
      host: () => undefined,
      layout,
      initial: { pinned: false, turnId: "a", offset: 0 },
      remember: () => {},
    });
    return cleanup;
  });
  try {
    owner.toLatest();
    expect(el.scrollTop).toBe(600);
    // WebKit reports the old extent during the row measurement callback.
    layout.commit(new Map([["b", 548]]));
    height = 1048;
    if (scrollUp) el.scrollTop -= 20;
    vi.advanceTimersToNextFrame();
    expect(el.scrollTop).toBe(scrollUp ? 580 : 648);
    expect(owner.following()).toBe(!scrollUp);
  } finally {
    dispose();
    el.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

test("explicit search jumps re-anchor inside one long row and survive a measurement above it", () => {
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    disconnect() {}
  });
  const el = document.body.appendChild(document.createElement("div"));
  Object.defineProperties(el, {
    clientHeight: { value: 400 },
    scrollHeight: { value: 3000 },
  });
  const layout = createRowLayout({ ids: () => ["a", "b"], gap: 0, estimate: 1000 });
  let owner!: ScrollOwner;
  const dispose = createRoot((cleanup) => {
    owner = createScrollOwner({
      scroller: () => el,
      host: () => undefined,
      layout,
      initial: { pinned: true },
      remember: () => {},
    });
    return cleanup;
  });
  try {
    owner.jumpToOffset("b", 520);
    expect(el.scrollTop).toBe(1520);
    owner.jumpToOffset("b", 210);
    expect(el.scrollTop).toBe(1210);
    layout.commit(new Map([["a", 1100]]));
    expect(el.scrollTop).toBe(1310);
    expect(owner.following()).toBe(false);
  } finally {
    dispose();
    el.remove();
    vi.unstubAllGlobals();
  }
});
