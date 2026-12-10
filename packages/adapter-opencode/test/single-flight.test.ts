import { describe, expect, test } from "bun:test";
import { singleFlight } from "../src/single-flight";

function deferred() {
  let resolve!: () => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("singleFlight", () => {
  test("one run starts while none is out", async () => {
    let runs = 0;
    const ask = singleFlight(async () => {
      runs += 1;
    }, { again: true });
    await ask();
    expect(runs).toBe(1);
  });

  test("again:true asks during a run queue exactly one more, started after it finishes", async () => {
    const first = deferred();
    const order: string[] = [];
    let runs = 0;
    const ask = singleFlight(async () => {
      runs += 1;
      order.push(`start${runs}`);
      if (runs === 1) await first.promise;
      order.push(`end${runs}`);
    }, { again: true });

    const initial = ask();
    const coalesced = [ask(), ask(), ask()];
    expect(coalesced.every((promise) => promise === initial)).toBe(true);
    expect(runs).toBe(1);
    first.resolve();
    await initial;
    await Promise.all(coalesced);
    const deadline = Date.now() + 500;
    while (runs < 2 && Date.now() < deadline) await Bun.sleep(1);
    expect(runs).toBe(2);
    expect(order).toEqual(["start1", "end1", "start2", "end2"]);
  });

  test("again:false drops asks and returns the in-flight promise", async () => {
    const gate = deferred();
    let runs = 0;
    const ask = singleFlight(async () => {
      runs += 1;
      await gate.promise;
    }, { again: false });

    const initial = ask();
    const dropped = ask();
    expect(dropped).toBe(initial);
    gate.resolve();
    await initial;
    await Bun.sleep(0);
    expect(runs).toBe(1);
  });

  test("a rejected run releases the lock", async () => {
    let runs = 0;
    const ask = singleFlight(async () => {
      runs += 1;
      if (runs === 1) throw new Error("no");
    }, { again: true });
    await expect(ask()).resolves.toBeUndefined();
    await expect(ask()).resolves.toBeUndefined();
    expect(runs).toBe(2);
  });

  test("a fresh ask after completion starts a new run", async () => {
    let runs = 0;
    const ask = singleFlight(async () => {
      runs += 1;
    }, { again: false });
    const first = ask();
    await first;
    const second = ask();
    expect(second).not.toBe(first);
    await second;
    expect(runs).toBe(2);
  });
});
