import { createSignal } from "solid-js";
import { render } from "solid-js/web";
import { expect, test, vi } from "vitest";
import { createRowLayout } from "./row-layout";
import { Virtual, type MissedHeight } from "./virtual";

class FakeResizeObserver {
  static instances: FakeResizeObserver[] = [];
  private readonly callback: ResizeObserverCallback;
  private readonly targets = new Set<Element>();

  constructor(callback: ResizeObserverCallback) {
    this.callback = callback;
    FakeResizeObserver.instances.push(this);
  }

  observe(el: Element) {
    this.targets.add(el);
  }

  unobserve(el: Element) {
    this.targets.delete(el);
  }

  disconnect() {
    this.targets.clear();
  }

  fire(el: Element, h: number) {
    if (!this.targets.has(el)) return;
    this.callback(
      [{ target: el, borderBoxSize: [{ blockSize: h, inlineSize: 100 }] } as unknown as ResizeObserverEntry],
      this as unknown as ResizeObserver,
    );
  }
}

const nativeOffsetHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight");

function installDom(heights: Map<string, number>, reads: { n: number }) {
  FakeResizeObserver.instances = [];
  vi.stubGlobal("ResizeObserver", FakeResizeObserver);
  Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
    configurable: true,
    get(this: HTMLElement) {
      reads.n += 1;
      const row = this.querySelector("[data-vrow]")?.getAttribute("data-vrow");
      return row ? heights.get(row) ?? 0 : 0;
    },
  });
  vi.useFakeTimers();
  return () => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    if (nativeOffsetHeight) Object.defineProperty(HTMLElement.prototype, "offsetHeight", nativeOffsetHeight);
  };
}

const flush = async () => {
  await Promise.resolve();
  await Promise.resolve();
};

const frames = (n: number) => {
  for (let i = 0; i < n; i++) vi.advanceTimersToNextFrame();
};

function mountList(input: {
  ids: string[];
  heights: Map<string, number>;
  gap?: number;
  viewport?: number;
  overscan?: number;
  seed?: Map<string, number>;
  top?: () => number;
}) {
  const host = document.body.appendChild(document.createElement("div"));
  const [items, setItems] = createSignal<readonly string[]>(input.ids);
  const layout = createRowLayout({
    ids: () => items(),
    gap: input.gap ?? 0,
    estimate: 80,
    ...(input.seed ? { seed: input.seed } : {}),
  });
  const missed: MissedHeight[] = [];
  let commits = 0;
  const dispose = render(
    () => (
      <Virtual
        items={items()}
        id={(id) => id}
        layout={layout}
        commit={(heights) => {
          commits += 1;
          layout.commit(heights);
        }}
        missed={(m) => missed.push(m)}
        top={input.top ?? (() => 0)}
        viewport={() => input.viewport ?? 500}
        overscan={input.overscan ?? 0}
      >
        {(item) => <div data-vrow={item()}>{item()}</div>}
      </Virtual>
    ),
    host,
  );
  const row = (id: string) =>
    host.querySelector(`[data-vrow="${id}"]`)!.parentElement as HTMLElement;
  return {
    host,
    layout,
    missed,
    row,
    setItems,
    commits: () => commits,
    dispose: () => {
      dispose();
      host.remove();
    },
    observer: () => FakeResizeObserver.instances.at(-1)!,
  };
}

test("a silently grown measured row is repaired when the window mounts another row", async () => {
  const heights = new Map([["a", 100]]);
  const reads = { n: 0 };
  const restore = installDom(heights, reads);
  const list = mountList({ ids: ["a"], heights, gap: 10 });
  try {
    await flush();
    expect(list.layout.isMeasured("a")).toBe(true);

    heights.set("a", 200);
    heights.set("b", 50);
    list.setItems(["a", "b"]);
    await flush();

    expect(list.row("b").style.top).toBe("210px");
    expect(list.missed).toEqual([]);
    frames(3);
    expect(list.missed).toHaveLength(1);
    expect(list.missed[0]).toMatchObject({ id: "a", laid: 100, real: 200, via: "mount", sinceReport: undefined });
  } finally {
    list.dispose();
    restore();
  }
});

test("a silently grown measured row is repaired by the audit when only items changes", async () => {
  const heights = new Map([
    ["a", 100],
    ["b", 50],
  ]);
  const reads = { n: 0 };
  const restore = installDom(heights, reads);
  const list = mountList({ ids: ["a", "b"], heights, gap: 10 });
  try {
    await flush();
    vi.advanceTimersByTime(1_000);
    expect(list.row("b").style.top).toBe("110px");

    heights.set("a", 200);
    list.setItems(["a", "b"]);
    vi.advanceTimersByTime(999);
    expect(list.row("b").style.top).toBe("110px");
    vi.advanceTimersByTime(1);

    expect(list.row("b").style.top).toBe("210px");
    frames(3);
    expect(list.missed).toHaveLength(1);
    expect(list.missed[0]).toMatchObject({ id: "a", laid: 100, real: 200, via: "audit" });
  } finally {
    list.dispose();
    restore();
  }
});

test("an observer report inside the confirmation frames clears the suspicion", async () => {
  const heights = new Map([["a", 100]]);
  const reads = { n: 0 };
  const restore = installDom(heights, reads);
  const list = mountList({ ids: ["a"], heights, gap: 10 });
  try {
    await flush();
    heights.set("a", 200);
    heights.set("b", 50);
    list.setItems(["a", "b"]);
    await flush();
    expect(list.row("b").style.top).toBe("210px");

    frames(1);
    list.observer().fire(list.row("a"), 200);
    frames(2);
    expect(list.missed).toEqual([]);
    expect(list.row("b").style.top).toBe("210px");
  } finally {
    list.dispose();
    restore();
  }
});

test("a window move with every row measured reads no heights and the audit goes quiet", async () => {
  const ids = Array.from({ length: 20 }, (_, i) => `r${i}`);
  const heights = new Map(ids.map((id) => [id, 20]));
  const reads = { n: 0 };
  const restore = installDom(heights, reads);
  const [top, setTop] = createSignal(0);
  const list = mountList({
    ids,
    heights,
    viewport: 40,
    seed: new Map(ids.map((id) => [id, 20])),
    top,
  });
  try {
    await flush();
    expect(list.host.querySelector('[data-vrow="r10"]')).toBeNull();
    reads.n = 0;
    setTop(200);
    await flush();

    expect(list.host.querySelector('[data-vrow="r10"]')).not.toBeNull();
    expect(reads.n).toBe(0);
    vi.advanceTimersByTime(1_000);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    list.dispose();
    restore();
  }
});

test("disposing with an audit pending leaves no timers and makes no later commits", async () => {
  const heights = new Map([["a", 100]]);
  const reads = { n: 0 };
  const restore = installDom(heights, reads);
  const list = mountList({ ids: ["a"], heights });
  try {
    await flush();
    const commits = list.commits();
    list.dispose();
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(2_000);
    frames(3);
    expect(list.commits()).toBe(commits);
    expect(list.missed).toEqual([]);
  } finally {
    restore();
  }
});
