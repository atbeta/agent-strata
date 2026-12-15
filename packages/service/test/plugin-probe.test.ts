import { describe, expect, test } from "bun:test";
import { probeV2Plugin, v2PluginActive } from "../src/plugin-probe";

const active = { id: "strata", source: { path: "/config/strata-shim-v2.ts" }, state: { status: "active" } };

describe("the v2 plugin capability probe", () => {
  test("recognizes the active shim and ignores the failed v1 sibling", () => {
    expect(v2PluginActive([
      { source: { path: "/config/strata-shim.ts" }, state: { status: "failed" } },
      active,
    ])).toBe(true);
    expect(v2PluginActive([{ id: "strata", state: { status: "loading" } }])).toBe(false);
  });

  test("waits through a cold catalog and stops when the shim becomes active", async () => {
    const snapshots = [[], [], [active]];
    const applied: boolean[] = [];
    const delays: number[] = [];
    let reads = 0;
    await probeV2Plugin(
      async () => snapshots[reads++],
      (value) => applied.push(value),
      { sleep: async (ms) => { delays.push(ms); } },
    );
    expect(reads).toBe(3);
    expect(applied).toEqual([false, false, true]);
    expect(delays).toEqual([250, 250]);
  });

  test("keeps a definite negative answer after the bounded wait", async () => {
    const applied: boolean[] = [];
    let reads = 0;
    await probeV2Plugin(
      async () => { reads++; return []; },
      (value) => applied.push(value),
      { attempts: 2, sleep: async () => {} },
    );
    expect(reads).toBe(2);
    expect(applied).toEqual([false, false]);
  });

  test("an unavailable catalog stays inconclusive and is not retried forever", async () => {
    const applied: boolean[] = [];
    let reads = 0;
    await probeV2Plugin(
      async () => { reads++; return undefined; },
      (value) => applied.push(value),
    );
    expect(reads).toBe(1);
    expect(applied).toEqual([]);
  });
});
