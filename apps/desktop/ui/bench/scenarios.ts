import type { Page } from "playwright";
import { openStore } from "@agent-strata/store";
import {
  appWrites,
  drift,
  frameStats,
  jumpStats,
  openStats,
  placeError,
  placeOf,
  selfMove,
  switchStats,
  type Place,
  type Recording,
} from "./metrics";

/**
 * The reader's journeys the bench replays, and what each one must get right.
 *
 * `failures` are correctness: things a reader has reported and a release has
 * claimed to fix. They fail the run. Everything in `metrics` is quality, read
 * against a baseline rather than a threshold.
 */

export type Metric = number | boolean | null;

export interface StepResult {
  name: string;
  failures: string[];
  metrics: Record<string, Metric>;
}

export interface FlowContext {
  page: Page;
  uiUrl: string;
  /** The throwaway store the service reads — a flow that adds stored events writes here. */
  dbPath?: string;
  /** Turn ids of each session, in order, as the service projects them. */
  orders: ReadonlyMap<string, readonly string[]>;
  /** Page errors raised since the current step began; drained by each step. */
  errors: string[];
  emit: (event: unknown) => void;
  /** Run wheel steps on the browser's native path by asking for reduced motion. */
  nativeWheel?: boolean;
}

type Settled = { settled: boolean; at: number };

/** Allowed distance between where a row should be and where it is. */
const PLACE_TOLERANCE = 24;
/** A click that has not moved the transcript by now reads as an unresponsive window. */
const CLICK_RESPONSE_MS = 500;
/** The old conversation may outlive the route change by about a frame or two. */
const STALE_MS = 150;

const bench = (page: Page) => ({
  now: () => page.evaluate(() => (window as any).__bench.now() as number),
  setTarget: (ids: readonly string[] | null) =>
    page.evaluate((x) => (window as any).__bench.setTarget(x), ids ? [...ids] : null),
  async settle(notBefore: number, quiet: number, cap: number): Promise<Settled> {
    const inPage = page.evaluate(
      ([q, c, n]) => (window as any).__bench.waitSettled(q, c, n) as Promise<Settled>,
      [quiet, cap, notBefore] as const,
    );
    // The page's own cap needs frames to run. A main thread that never frees
    // again would leave the evaluate hanging, so the bench keeps its own.
    const guard = new Promise<Settled>((_, reject) =>
      setTimeout(() => reject(new Error(`page produced no frames for ${cap + 5000}ms`)), cap + 5000),
    );
    return Promise.race([inPage, guard]);
  },
  take: (from: number) => page.evaluate((f) => (window as any).__bench.take(f) as Recording, from),
  stepUp: (total: number, step: number) =>
    page.evaluate(([t, s]) => (window as any).__bench.stepUp(t, s) as Promise<void>, [total, step] as const),
  box: () =>
    page.evaluate(
      () => (window as any).__bench.scrollerBox() as { x: number; y: number; width: number; height: number } | null,
    ),
});

const hashFor = (id: string) => `/session/${encodeURIComponent(id)}`;

function orderOf(ctx: FlowContext, id: string): readonly string[] {
  const o = ctx.orders.get(id);
  if (!o?.length) throw new Error(`no turns known for ${id}`);
  return o;
}

function activity(rec: Recording, from: number, to: number): Record<string, Metric> {
  const f = frameStats(rec.samples, from, to);
  const w = appWrites(rec.writes, from, to);
  const lt = rec.longtasks.filter((x) => x.t >= from && x.t <= to);
  return {
    frames: f.frames,
    maxGap: f.maxGap,
    p95Gap: f.p95Gap,
    over50: f.over50,
    over100: f.over100,
    blockedMs: f.blockedMs,
    appWrites: w.count,
    appWritePx: w.movedPx,
    longtaskMs: lt.length ? lt.reduce((n, x) => n + x.d, 0) : null,
  };
}

function common(rec: Recording, from: number, to: number, r: Settled): Record<string, Metric> {
  return { settled: r.settled, settleMs: r.at - from, ...activity(rec, from, to) };
}

/**
 * A resize observer whose callback changed layout enough to need another
 * round in the same frame. Not a crash: the browser drops the extra round and
 * says so. It is how often the list's measuring fights its own layout, so it
 * is counted rather than failed.
 */
const RO_LOOP = /ResizeObserver loop/;

function finish(ctx: FlowContext, name: string, metrics: Record<string, Metric>, failures: string[]): StepResult {
  const errors = ctx.errors.splice(0);
  metrics.roLoops = errors.filter((e) => RO_LOOP.test(e)).length;
  for (const e of errors) if (!RO_LOOP.test(e)) failures.push(`page error: ${e}`);
  if (metrics.settled === false) failures.push("did not settle");
  return { name, metrics, failures };
}

/** A fresh page opened straight onto a session: the cold open. */
export async function openCold(ctx: FlowContext, name: string, id: string): Promise<StepResult> {
  const b = bench(ctx.page);
  const order = orderOf(ctx, id);
  await ctx.page.goto(`${ctx.uiUrl}/#${hashFor(id)}`);
  await b.setTarget(order);
  // With no backend connected the app stops at its startup gate, and the
  // transcript only mounts once the reader enters with local history. The
  // open is timed from that click: what came before it is the gate, not the
  // transcript.
  const gate = ctx.page.getByRole("button", { name: /enter with local history only|仅本地历史/i });
  const rows = ctx.page.locator("[data-transcript-scroller] [data-turn-id]").first();
  await Promise.race([gate.waitFor({ timeout: 20_000 }), rows.waitFor({ timeout: 20_000 })]);
  let from = 0;
  if (await gate.isVisible()) {
    const before = await b.now();
    await gate.click();
    from = (await b.take(before)).clicks[0] ?? before;
  }
  const r = await b.settle(from, 800, 20_000);
  const rec = await b.take(0);
  const o = openStats(rec.samples, order, from, r.at);
  const failures: string[] = [];
  if (!o.atTail) failures.push("did not open on the latest turn");
  if (o.headShown) failures.push(`painted turn ${o.minIndexShown} of ${order.length} on the way to the tail`);
  if (o.blankFrames > 0) failures.push(`${o.blankFrames} blank frames after content appeared`);
  return finish(ctx, name, { ...common(rec, from, r.at, r), gated: from > 0, ...o }, failures);
}

/** Scroll up at a steady rate the bench controls, so drift can be measured exactly. */
export async function stepUp(ctx: FlowContext, name: string, total: number, step: number): Promise<StepResult> {
  const b = bench(ctx.page);
  const t0 = await b.now();
  await b.stepUp(total, step);
  const t1 = await b.now();
  const r = await b.settle(t1, 500, 8_000);
  const rec = await b.take(t0);
  const d = drift(rec.samples, t0, r.at);
  const m = selfMove(rec.samples, t0, r.at);
  return finish(
    ctx,
    name,
    {
      ...common(rec, t0, r.at, r),
      gestureMs: t1 - t0,
      driftFrames: d.frames,
      driftMax: d.maxAbs,
      driftSum: d.sumAbs,
      driftOver2: d.over2,
      selfMoveFrames: m.frames,
      selfMoveMax: m.maxAbs,
      selfMoveOver2: m.over2,
    },
    [],
  );
}

/**
 * Wheel input for a whole gesture. On the shipped path the transcript's wheel
 * smoother owns each notch, so this measures the eased journey; with
 * `--native-wheel` reduced motion turns the smoother off around just this
 * step, and the same gesture measures the browser's native path. A baseline
 * taken on one is not a baseline for the other.
 */
async function wheelLoop(ctx: FlowContext, total: number, step: number): Promise<void> {
  const native = ctx.nativeWheel === true;
  if (native) await ctx.page.emulateMedia({ reducedMotion: "reduce" });
  try {
    for (let done = 0; done < total; done += step) {
      await ctx.page.mouse.wheel(0, -step);
      await ctx.page.waitForTimeout(16);
    }
  } finally {
    if (native) await ctx.page.emulateMedia({ reducedMotion: "no-preference" });
  }
}

export async function wheelUp(ctx: FlowContext, name: string, total: number, step: number): Promise<StepResult> {
  const b = bench(ctx.page);
  const box = await b.box();
  if (!box) throw new Error("no transcript scroller");
  await ctx.page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  const t0 = await b.now();
  await wheelLoop(ctx, total, step);
  const t1 = await b.now();
  const r = await b.settle(t1, 500, 8_000);
  const rec = await b.take(t0);
  const first = rec.samples[0];
  const last = rec.samples.at(-1);
  // The wheel path cannot use `drift`: how far a gesture actually travels is
  // the browser's answer, not the driver's. `selfMove` asks the question that
  // does not need it — did the page move on its own under the reader?
  const m = selfMove(rec.samples, t0, r.at);
  return finish(
    ctx,
    name,
    {
      ...common(rec, t0, r.at, r),
      gestureMs: t1 - t0,
      scrolledPx: first && last ? first.st - last.st : null,
      selfMoveFrames: m.frames,
      selfMoveMax: m.maxAbs,
      selfMoveOver2: m.over2,
    },
    [],
  );
}

function streamLatestTurn(ctx: FlowContext, id: string): () => number {
  const turnId = orderOf(ctx, id).at(-1)!;
  let count = 0;
  const write = () => {
    count += 1;
    ctx.emit({
      session_id: id,
      type: "turn.assistant",
      data: {
        turn_id: turnId,
        msg_id: "bench-running",
        partial: true,
        content: [{ type: "text", text: `Running snapshot ${"delta ".repeat(count)}` }],
      },
    });
  };
  write();
  const timer = setInterval(write, 50);
  return () => {
    clearInterval(timer);
    return count;
  };
}

function runningResult(
  ctx: FlowContext,
  name: string,
  rec: Recording,
  from: number,
  to: number,
  partials: number,
  extra: Record<string, Metric> = {},
): StepResult {
  const failures = partials < 2 ? [`running step emitted only ${partials} partial snapshots`] : [];
  return finish(ctx, name, { ...activity(rec, from, to), partials, ...extra }, failures);
}

export async function runningTail(ctx: FlowContext, name: string, id: string): Promise<StepResult> {
  const b = bench(ctx.page);
  const stop = streamLatestTurn(ctx, id);
  const t0 = await b.now();
  await ctx.page.waitForTimeout(1_000);
  const t1 = await b.now();
  const partials = stop();
  const rec = await b.take(t0);
  const atTail = openStats(rec.samples, orderOf(ctx, id), t0, t1).atTail;
  return runningResult(ctx, name, rec, t0, t1, partials, { atTail });
}

export async function runningStepUp(
  ctx: FlowContext,
  name: string,
  id: string,
  total: number,
  step: number,
): Promise<StepResult> {
  const b = bench(ctx.page);
  const stop = streamLatestTurn(ctx, id);
  const t0 = await b.now();
  try {
    await b.stepUp(total, step);
  } catch (e) {
    stop();
    throw e;
  }
  const t1 = await b.now();
  const partials = stop();
  const rec = await b.take(t0);
  const d = drift(rec.samples, t0, t1);
  return runningResult(ctx, name, rec, t0, t1, partials, {
    gestureMs: t1 - t0,
    driftFrames: d.frames,
    driftMax: d.maxAbs,
    driftSum: d.sumAbs,
    driftOver2: d.over2,
  });
}

export async function runningWheelUp(
  ctx: FlowContext,
  name: string,
  id: string,
  total: number,
  step: number,
): Promise<StepResult> {
  const b = bench(ctx.page);
  const box = await b.box();
  if (!box) throw new Error("no transcript scroller");
  await ctx.page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  const stop = streamLatestTurn(ctx, id);
  const t0 = await b.now();
  try {
    await wheelLoop(ctx, total, step);
  } catch (e) {
    stop();
    throw e;
  }
  const t1 = await b.now();
  const partials = stop();
  const rec = await b.take(t0);
  const first = rec.samples[0];
  const last = rec.samples.at(-1);
  return runningResult(ctx, name, rec, t0, t1, partials, {
    gestureMs: t1 - t0,
    scrolledPx: first && last ? first.st - last.st : null,
  });
}

/**
 * A reply the way a model writes one: headings, mixed-language prose, lists,
 * several code blocks, a table and a quote, about 10KB. D's snapshot is one
 * line of plain words and never reaches what the markdown parser costs.
 */
export function longReply(): string {
  const sections: string[] = [];
  for (let i = 0; i < 6; i++) {
    sections.push(
      [
        `## 第 ${i + 1} 节：render pipeline step ${i + 1}`,
        `这一节说明第 ${i + 1} 步在做什么。The renderer reads the source once per frame, keeps the blocks that have already closed, and only parses the part that can still change. 如果某一块已经结束，它的节点就不应该再被替换；selection、图片和滚动锚点都依赖这一点。`,
        [
          "- 第一项：`stableKeys` 在键不变时返回原数组",
          "- 第二项：**已完成的块**按源码缓存 HTML",
          `- 第三项：[参考链接](https://example.com/${i}) 和行内 \`code\``,
        ].join("\n"),
        [
          "```ts",
          ...Array.from({ length: 16 }, (_, k) => `const value${k} = compute(${i}, ${k}); // step ${k} of section ${i}`),
          "```",
        ].join("\n"),
        [
          "| 指标 | 之前 | 之后 |",
          "| --- | --- | --- |",
          `| maxGap | ${40 + i} | ${20 + i} |`,
          `| blockedMs | ${30 + i} | ${10 + i} |`,
        ].join("\n"),
        `> 第 ${i + 1} 节结束。A quote closes the section so the next heading starts a new block.`,
      ].join("\n\n"),
    );
  }
  return sections.join("\n\n");
}

/**
 * The message flow S streams and then finishes. A finished reply is written to
 * the store the reps share, and a snapshot for a message the store already
 * holds as finished is ignored — so every rep streams a message of its own.
 */
let replyId = "bench-reply";

/**
 * A new prompt at the end of `id`, written before the session opens so the
 * open does not count as its arrival. Every rep's reply then streams into a
 * turn of its own: written into one shared turn, each rep's reply landed in
 * the row the next rep streams into, and every rep measured a bigger row.
 */
export function askAnew(ctx: FlowContext, id: string): void {
  if (!ctx.dbPath) throw new Error("askAnew needs a writable store");
  const tag = `bench-ask-${orderOf(ctx, id).length}`;
  const store = openStore(ctx.dbPath);
  try {
    store.append([
      {
        id: `${tag}-e0`,
        session_id: id,
        ts: new Date().toISOString(),
        source: { backend: id.split(":")[0]!, native_id: tag },
        type: "turn.user",
        data: { turn_id: tag, content: [{ type: "text", text: "write it up" }] },
      } as never,
    ]);
  } finally {
    store.close();
  }
  (ctx.orders as Map<string, readonly string[]>).set(id, [...orderOf(ctx, id), tag]);
}

/** Stream `text` into the latest turn, `chunk` characters every 50ms, as whole-message snapshots. */
function streamReply(ctx: FlowContext, id: string, text: string, chunk: number): Promise<number> {
  const turnId = orderOf(ctx, id).at(-1)!;
  let sent = 0;
  let count = 0;
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setInterval> | undefined;
    const write = () => {
      sent = Math.min(text.length, sent + chunk);
      count += 1;
      ctx.emit({
        session_id: id,
        type: "turn.assistant",
        data: {
          turn_id: turnId,
          msg_id: replyId,
          partial: true,
          content: [{ type: "text", text: text.slice(0, sent) }],
        },
      });
      if (sent >= text.length) {
        clearInterval(timer);
        resolve(count);
      }
    };
    timer = setInterval(write, 50);
    write();
  });
}

export async function streamingReply(ctx: FlowContext, name: string, id: string): Promise<StepResult> {
  const b = bench(ctx.page);
  replyId = `bench-reply-${Date.now()}`;
  const t0 = await b.now();
  const partials = await streamReply(ctx, id, longReply(), 64);
  await ctx.page.waitForTimeout(200);
  const t1 = await b.now();
  const rec = await b.take(t0);
  const atTail = openStats(rec.samples, orderOf(ctx, id), t0, t1).atTail;
  return runningResult(ctx, name, rec, t0, t1, partials, { atTail });
}

/**
 * The reply finishes: its last block stops being written and is drawn as a
 * finished one. A finished message makes the app read the view again, so it
 * has to be in the store first — announced alone, the re-read drops it.
 */
export async function replyDone(ctx: FlowContext, name: string, id: string): Promise<StepResult> {
  if (!ctx.dbPath) throw new Error("reply-done needs a writable store");
  const b = bench(ctx.page);
  const turnId = orderOf(ctx, id).at(-1)!;
  const data = { turn_id: turnId, msg_id: replyId, content: [{ type: "text", text: longReply() }] };
  const store = openStore(ctx.dbPath);
  try {
    store.append([
      {
        id: `${replyId}-done`,
        session_id: id,
        ts: new Date().toISOString(),
        source: { backend: id.split(":")[0]!, native_id: replyId },
        type: "turn.assistant",
        data,
      } as never,
    ]);
  } finally {
    store.close();
  }
  const t0 = await b.now();
  ctx.emit({ session_id: id, type: "turn.assistant", data });
  const r = await b.settle(t0, 400, 8_000);
  const rec = await b.take(t0);
  const last = longReply().split("\n").at(-1)!.slice(2, 40);
  const shown = await ctx.page.evaluate(
    (needle) => [...document.querySelectorAll("[data-message-role=assistant] .md")].some((m) => m.textContent?.includes(needle)),
    last,
  );
  return finish(ctx, name, common(rec, t0, r.at, r), shown ? [] : ["the finished reply is not on screen"]);
}

/** Click a prompt in the outline and land on it. */
export async function jump(ctx: FlowContext, name: string, id: string, fraction: number): Promise<StepResult> {
  const order = orderOf(ctx, id);
  const index = Math.min(order.length - 1, Math.max(0, Math.floor(order.length * fraction)));
  return jumpToTurn(ctx, name, id, order[index]!);
}

/** Click the outline tick of a known turn and land on it. */
export async function jumpToTurn(ctx: FlowContext, name: string, id: string, turnId: string): Promise<StepResult> {
  const b = bench(ctx.page);
  const order = orderOf(ctx, id);
  // The rail windows its ticks, so "whichever tick is mounted in the middle"
  // is a different turn on every run — a tail tick when the scroll has not
  // landed yet, a near one when it has. The turn is fixed from the session;
  // the rail is scrolled until that tick exists, then that tick is clicked.
  const index = order.indexOf(turnId);
  if (index < 0) throw new Error(`turn ${turnId} is not in ${id}`);
  const target = turnId;
  const rail = ctx.page.locator(".prompt-nav .rail");
  await rail.evaluate((el, i) => {
    const row = parseFloat(getComputedStyle(el).getPropertyValue("--nav-row-size"));
    const rowPx = Number.isFinite(row) && row > 0 ? row : 8;
    el.scrollTop = Math.max(0, i * rowPx + rowPx / 2 - el.clientHeight / 2);
  }, index);
  const tick = rail.locator(`.nav-tick[data-turn-id="${target}"]`);
  await tick.waitFor({ state: "attached", timeout: 5_000 });
  const t0 = await b.now();
  await tick.click();
  const clicked = (await b.take(t0)).clicks[0] ?? t0;
  const r = await b.settle(clicked, 600, 8_000);
  const rec = await b.take(t0);
  const j = jumpStats(rec.samples, target, clicked);
  const failures: string[] = [];
  if (j.firstMoveMs === null || j.firstMoveMs > CLICK_RESPONSE_MS)
    failures.push(`click moved nothing within ${CLICK_RESPONSE_MS}ms (first move: ${j.firstMoveMs ?? "never"})`);
  if (j.landingError === null) failures.push("jump target is not on screen");
  else if (j.landingError > PLACE_TOLERANCE) failures.push(`jump target landed ${Math.round(j.landingError)}px off`);
  return finish(
    ctx,
    name,
    { ...common(rec, clicked, r.at, r), targetIndex: order.indexOf(target), ...j },
    failures,
  );
}

/** Where the reader is right now. */
export async function placeNow(ctx: FlowContext): Promise<Place | null> {
  const b = bench(ctx.page);
  return placeOf((await b.take((await b.now()) - 200)).samples.at(-1));
}

/**
 * Open another session in the same pane, the way the sidebar does (it sets
 * the route). `expect` says where the reader should land: the tail for a
 * session never left mid-way, or the place they left it.
 */
export async function switchTo(
  ctx: FlowContext,
  name: string,
  prev: string,
  next: string,
  expect: { tail: true } | { place: Place },
): Promise<StepResult> {
  const b = bench(ctx.page);
  const prevIds = new Set(orderOf(ctx, prev));
  const order = orderOf(ctx, next);
  await b.setTarget(order);
  const t0 = await ctx.page.evaluate((h) => {
    const t = performance.now();
    location.hash = h;
    return t;
  }, hashFor(next));
  const r = await b.settle(t0, 800, 15_000);
  const rec = await b.take(t0);
  const s = switchStats(rec.samples, prevIds, order, t0, r.at);
  const o = openStats(rec.samples, order, t0, r.at);
  const failures: string[] = [];
  if (s.staleMs > STALE_MS) failures.push(`previous session still on screen ${Math.round(s.staleMs)}ms after the switch`);
  if (s.blankAfter > 0) failures.push(`${s.blankAfter} blank frames after the new session appeared`);
  const metrics: Record<string, Metric> = { ...common(rec, t0, r.at, r), ...s, headShown: o.headShown };
  if ("tail" in expect) {
    metrics.atTail = o.atTail;
    if (!o.atTail) failures.push("did not open on the latest turn");
    if (o.headShown) failures.push(`painted turn ${o.minIndexShown} of ${order.length} on the way to the tail`);
  } else {
    const err = placeError(expect.place, rec.samples.at(-1));
    metrics.placeError = err;
    if (err === null) failures.push(`came back without the turn the reader left on screen (${expect.place.id})`);
    else if (err > PLACE_TOLERANCE) failures.push(`came back ${Math.round(err)}px from where the reader left`);
  }
  return finish(ctx, name, metrics, failures);
}

export interface FlowSessions {
  long: string;
  heavy: string;
  /** Flow A uses the first, flow C the next two. */
  small: readonly string[];
  /** Flow E: a session with hundred-message turns, and the two it visits. */
  giant?: { id: string; turns: string[] };
}

const smallAt = (s: FlowSessions, i: number) => {
  const id = s.small[i];
  if (!id) throw new Error(`flow needs at least ${i + 1} small sessions`);
  return id;
};

export type Flow = (ctx: FlowContext, s: FlowSessions, record: (r: StepResult) => void) => Promise<void>;

/**
 * A: the long session, cold, then everything a reader does in it, then away
 * and back. Each step starts where the last one left the reader.
 */
export const flowA: Flow = async (ctx, s, record) => {
  record(await openCold(ctx, "open", s.long));
  record(await stepUp(ctx, "step-up", 6_000, 120));
  record(await wheelUp(ctx, "wheel-up", 6_000, 100));
  record(await jump(ctx, "jump", s.long, 0.25));
  const left = await placeNow(ctx);
  record(await switchTo(ctx, "switch-heavy", s.long, s.heavy, { tail: true }));
  record(await switchTo(ctx, "switch-small", s.heavy, smallAt(s, 0), { tail: true }));
  if (!left) throw new Error("no place recorded before leaving the long session");
  record(await switchTo(ctx, "return-long", smallAt(s, 0), s.long, { place: left }));
  record(await switchTo(ctx, "return-heavy", s.long, s.heavy, { tail: true }));
};

/**
 * C: opening a session nobody has visited yet, once from a reader following
 * the tail and once from a reader who had scrolled away. Both must land on the
 * new session's latest turn; only the state of the session being left differs.
 */
export const flowC: Flow = async (ctx, s, record) => {
  record(await openCold(ctx, "open", s.long));
  record(await switchTo(ctx, "from-pinned", s.long, smallAt(s, 1), { tail: true }));
  record(await switchTo(ctx, "back-long", smallAt(s, 1), s.long, { tail: true }));
  record(await stepUp(ctx, "step-up", 3_000, 120));
  record(await switchTo(ctx, "from-scrolled", s.long, smallAt(s, 2), { tail: true }));
};

/** B: the session whose turns are individually enormous, cold. */
export const flowB: Flow = async (ctx, s, record) => {
  record(await openCold(ctx, "open", s.heavy));
  record(await stepUp(ctx, "step-up", 4_000, 120));
  record(await jump(ctx, "jump", s.heavy, 0.5));
};

export const flowD: Flow = async (ctx, s, record) => {
  record(await openCold(ctx, "open", s.long));
  record(await runningTail(ctx, "running-tail", s.long));
  record(await stepUp(ctx, "position-old", 12_000, 120));
  record(await runningStepUp(ctx, "running-step-up", s.long, 6_000, 120));
  record(await runningWheelUp(ctx, "running-wheel-up", s.long, 6_000, 100));
};

/**
 * S: a long reply streams into the session the reader is following, then
 * finishes. Each finished reply stays in the shared store, so a later rep's
 * open carries the earlier ones — read stream-reply and reply-done, not open.
 */
export const flowS: Flow = async (ctx, s, record) => {
  askAnew(ctx, s.long);
  record(await openCold(ctx, "open", s.long));
  record(await streamingReply(ctx, "stream-reply", s.long));
  record(await replyDone(ctx, "reply-done", s.long));
};

/**
 * E: a session whose individual turns hold hundreds of messages. Scroll up
 * into one from below, jump straight onto another, then come back to the
 * first — the revisit is where the markdown cache earns its keep.
 */
export const flowE: Flow = async (ctx, s, record) => {
  const g = s.giant;
  if (!g) throw new Error("flow E needs a giant session (a real store needs --giant and --giant-turns)");
  record(await openCold(ctx, "open", g.id));
  record(await stepUp(ctx, "step-up", 6_000, 120));
  const order = orderOf(ctx, g.id);
  const after = order[order.indexOf(g.turns[0]!) + 1];
  if (!after) throw new Error(`no turn after ${g.turns[0]} in ${g.id}`);
  record(await jumpToTurn(ctx, "jump-after", g.id, after));
  record(await stepUp(ctx, "step-into", 6_000, 120));
  record(await jumpToTurn(ctx, "jump-giant", g.id, g.turns[1]!));
  record(await jumpToTurn(ctx, "return-giant", g.id, g.turns[0]!));
};

/**
 * F: the entrance. A turn that arrives while the reader is watching animates
 * once — and then keeps writing. Growing it past a segment boundary mounts
 * new rows that are continuations of the same arrival, not new arrivals, so
 * none of them may play rise-in again.
 */
export const flowF: Flow = async (ctx, s, record) => {
  if (!ctx.dbPath) throw new Error("flow F needs a writable store");
  const id = s.small[3];
  if (!id) throw new Error("flow F needs a fourth small session");
  const b = bench(ctx.page);
  // The appended turn persists in the shared store across reps, so each rep
  // arrives a turn of its own — and the order it lands in is updated so later
  // reps open onto a session that already carries the earlier ones.
  const tag = `bench-arrive-${orderOf(ctx, id).length}`;
  const order = [...orderOf(ctx, id), tag];
  record(await openCold(ctx, "open", id));
  // Row-insert recording is flow F's alone; other flows pay no observer cost.
  await ctx.page.evaluate(() => (window as any).__bench.watchRows());

  const store = openStore(ctx.dbPath);
  try {
    store.append([
      {
        id: `${tag}-e0`,
        session_id: id,
        ts: new Date().toISOString(),
        source: { backend: id.split(":")[0]!, native_id: tag },
        type: "turn.user",
        data: {
          turn_id: tag,
          content: [{ type: "text", text: "arriving while you read" }],
        },
      } as never,
    ]);
  } finally {
    store.close();
  }
  const t0 = await b.now();
  (ctx.orders as Map<string, readonly string[]>).set(id, order);
  ctx.emit({ session_id: id, type: "turn.user", data: { turn_id: tag } });
  await b.setTarget(order);
  const mounted = await ctx.page
    .waitForSelector(`[data-row-id="${tag}"]`, { state: "attached", timeout: 10_000 })
    .then(() => true)
    .catch(() => false);
  if (!mounted) {
    record({ name: "arrive", failures: ["arriving turn never mounted"], metrics: {} });
    record({ name: "stream-across", failures: ["arriving turn never mounted"], metrics: {} });
    return;
  }
  await ctx.page.waitForTimeout(120); // the animation check fills in on the next frame
  const recA = await b.take(t0);
  const arrivals = recA.rows.filter((r) => r.rowId === tag);
  const rise = arrivals.some((r) => r.riseIn || r.anims.includes("rise-in"));
  record(
    finish(ctx, "arrive", { ...activity(recA, t0, await b.now()), riseIn: rise },
      rise ? [] : ["arriving turn mounted without the entrance"]),
  );

  // stream-across: 16 partial messages push the turn past SEGMENT_MESSAGES,
  // mounting bench-arrive#1 — a continuation, not a new arrival.
  const t1 = await b.now();
  for (let k = 0; k < 16; k++) {
    ctx.emit({
      session_id: id,
      type: "turn.assistant",
      data: {
        turn_id: tag,
        msg_id: `${tag}-m${k}`,
        partial: true,
        content: [{ type: "text", text: `arriving ${"delta ".repeat(k + 1)}` }],
      },
    });
    await ctx.page.waitForTimeout(50);
  }
  const t2 = await b.now();
  const grown = await ctx.page
    .waitForSelector(`[data-row-id="${tag}#1"]`, { state: "attached", timeout: 3_000 })
    .then(() => true)
    .catch(() => false);
  await ctx.page.waitForTimeout(120);
  const recS = await b.take(t1);
  const continued = recS.rows.filter((r) => r.rowId.startsWith(`${tag}#`));
  const failures: string[] = [];
  if (!grown) failures.push("turn grew past a segment without mounting a continuation row");
  for (const r of continued) {
    if (r.riseIn || r.anims.includes("rise-in")) failures.push(`continuation row ${r.rowId} played the entrance`);
  }
  const atTail = openStats(recS.samples, order, t1, t2).atTail;
  if (!atTail) failures.push("reader lost the tail while the turn grew");
  record(
    finish(ctx, "stream-across",
      { ...activity(recS, t1, t2), partials: 16, atTail, continuationRows: continued.length },
      failures),
  );

  // scroll-back: remounts are allowed to play whatever they played before
  // segmentation; it is recorded, not failed.
  const t3 = await b.now();
  await b.stepUp(3_000, 120);
  await b.settle(await b.now(), 500, 8_000);
  await ctx.page.evaluate(() => {
    const sc = document.querySelector("[data-transcript-scroller]") as HTMLElement | null;
    if (sc) sc.scrollTop = sc.scrollHeight;
  });
  await ctx.page.waitForTimeout(400);
  const recB = await b.take(t3);
  const remounts = recB.rows.filter((r) => r.rowId === tag || r.rowId.startsWith(`${tag}#`));
  record(
    finish(ctx, "scroll-back",
      {
        ...activity(recB, t3, await b.now()),
        remounted: remounts.length,
        replayRiseIn: remounts.some((r) => r.riseIn || r.anims.includes("rise-in")),
      },
      []),
  );
};

/**
 * Z: zoom. Two panes are already open. Maximising one must not mount that
 * pane's transcript a second time — the hidden tree and a covering copy used
 * to both stay alive, so a long session paid twice and unpinning the cover
 * dropped the pin the hidden copy still needed.
 */
export const flowZ: Flow = async (ctx, s, record) => {
  const left = smallAt(s, 0);
  const right = smallAt(s, 1);
  await ctx.page.addInitScript((saved) => {
    localStorage.setItem("strata.panes.v1", saved);
    // Make the pane edges constrain the reading column even after zoom.
    localStorage.setItem("strata.content-width", "1440");
  }, JSON.stringify({
    mode: "multiplex",
    focusedPaneId: "pane-2",
    zoomedPaneId: null,
    root: {
      kind: "split",
      id: "split-1",
      dir: "row",
      ratio: 0.5,
      a: { kind: "leaf", id: "pane-1", sessionId: left },
      b: { kind: "leaf", id: "pane-2", sessionId: right },
    },
  }));
  record(await openCold(ctx, "open", right));

  const b = bench(ctx.page);
  const t0 = await b.now();
  await ctx.page.locator('[data-pane-id="pane-2"]').getByRole("button", { name: /最大化当前窗格|Maximize pane/ }).click();
  await ctx.page.waitForFunction(
    () => document.querySelector('[data-pane-id="pane-2"]')?.className.includes("absolute"),
    undefined,
    { timeout: 5_000 },
  );
  const panes = await ctx.page.evaluate(() => {
    const ids = [...document.querySelectorAll("[data-pane-id]")].map((el) => el.getAttribute("data-pane-id") ?? "");
    const seen = new Set<string>();
    const duplicates: string[] = [];
    for (const id of ids) {
      if (seen.has(id)) duplicates.push(id);
      seen.add(id);
    }
    return { count: ids.length, duplicates };
  });
  const failures: string[] = [];
  if (panes.duplicates.length > 0) failures.push(`zoomed pane mounted again: ${panes.duplicates.join(", ")}`);
  if (panes.count !== 2) failures.push(`expected both panes to stay mounted, saw ${panes.count}`);
  const r = await b.settle(t0, 400, 10_000);
  const rec = await b.take(t0);
  const offset = await ctx.page.evaluate(() => {
    const row = document.querySelector('[data-pane-id="pane-2"] [data-row-id]')?.getBoundingClientRect();
    const composer = document.querySelector(".surface-composer")?.getBoundingClientRect();
    if (!row || !composer) return null;
    return Math.max(Math.abs(row.left - composer.left), Math.abs(row.right - composer.right));
  });
  if (offset === null || offset > 1) failures.push(`zoomed transcript and composer misaligned (offset: ${offset})`);
  record(
    finish(ctx, "zoom", {
      ...common(rec, t0, r.at, r), panes: panes.count, duplicates: panes.duplicates.length, offset,
    }, failures),
  );
};

export const FLOWS: Record<string, Flow> = {
  A: flowA,
  B: flowB,
  C: flowC,
  D: flowD,
  E: flowE,
  F: flowF,
  S: flowS,
  Z: flowZ,
};
