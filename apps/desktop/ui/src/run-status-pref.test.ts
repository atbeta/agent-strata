import { describe, expect, test } from "bun:test";
import {
  readRunStatusMode,
  readRunStatusPref,
  resolveRunStatusMode,
  RUN_STATUS_BAR_KEY,
  RUN_STATUS_MODE_KEY,
  saveRunStatusMode,
} from "./run-status-pref";

const store = (seed: Record<string, string> = {}) => {
  const map = new Map(Object.entries(seed));
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, v),
    map,
  };
};

describe("activity bar preference and migration", () => {
  test("fresh storage defaults to always, showing continuous feedback", () => {
    expect(readRunStatusMode(store())).toBe("always");
    expect(readRunStatusPref(store())).toEqual({ mode: "always" });
  });

  test("legacy silent (the old default) migrates to always while explicit legacy off stays off", () => {
    expect(resolveRunStatusMode(null, "off")).toBe("off");
    expect(resolveRunStatusMode(null, "silent")).toBe("always");
    expect(resolveRunStatusMode(null, "always")).toBe("always");
    expect(resolveRunStatusMode(null, "unknown-mode")).toBe("always");

    expect(readRunStatusMode(store({ [RUN_STATUS_MODE_KEY]: "off" }))).toBe("off");
    expect(readRunStatusMode(store({ [RUN_STATUS_MODE_KEY]: "silent" }))).toBe("always");
  });

  test("a saved v2 preference wins over legacy storage and legacy keys are never overwritten", () => {
    const s = store({ [RUN_STATUS_MODE_KEY]: "off" });
    saveRunStatusMode("alerts", s);
    expect(s.map.get(RUN_STATUS_BAR_KEY)).toBe("alerts");
    expect(s.map.get(RUN_STATUS_MODE_KEY)).toBe("off");
    expect(readRunStatusMode(s)).toBe("alerts");

    saveRunStatusMode("off", s);
    expect(readRunStatusMode(s)).toBe("off");
  });

  test("every new mode round-trips and throwing storage falls back safely", () => {
    for (const mode of ["always", "alerts", "off"] as const) {
      const s = store();
      saveRunStatusMode(mode, s);
      expect(readRunStatusMode(s)).toBe(mode);
    }
    const broken = {
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {
        throw new Error("denied");
      },
    };
    expect(readRunStatusMode(broken)).toBe("always");
    expect(() => saveRunStatusMode("off", broken)).not.toThrow();
  });
});
