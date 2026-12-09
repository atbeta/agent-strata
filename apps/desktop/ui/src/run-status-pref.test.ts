import { describe, expect, test } from "bun:test";
import { STALL_AFTER_MS } from "./run-phase";
import {
  readRunStatusPref,
  readRunStatusMode,
  readStallAfterMs,
  RUN_STATUS_MODE_KEY,
  RUN_STATUS_STALL_KEY,
  saveRunStatusMode,
  saveStallAfterMs,
  STALL_CHOICES,
} from "./run-status-pref";

const store = (seed: Record<string, string> = {}) => {
  const map = new Map(Object.entries(seed));
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, v),
    map,
  };
};

describe("how much the transcript says", () => {
  test("silence is named by default", () => {
    expect(readRunStatusMode(store())).toBe("silent");
    expect(readRunStatusPref(store())).toEqual({ mode: "silent", stallAfterMs: STALL_AFTER_MS });
  });

  test("a mode the app does not know falls back rather than drawing nothing", () => {
    expect(readRunStatusMode(store({ [RUN_STATUS_MODE_KEY]: "loud" }))).toBe("silent");
  });

  test("every mode round-trips", () => {
    for (const mode of ["off", "silent", "always"] as const) {
      const s = store();
      saveRunStatusMode(mode, s);
      expect(readRunStatusMode(s)).toBe(mode);
    }
  });

  test("a storage that throws keeps the window's own value", () => {
    const broken = {
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {
        throw new Error("denied");
      },
    };
    expect(readRunStatusMode(broken)).toBe("silent");
    expect(() => saveRunStatusMode("off", broken)).not.toThrow();
  });
});

describe("how long silence has to be", () => {
  test("only the offered thresholds are honoured", () => {
    for (const ms of STALL_CHOICES) {
      const s = store();
      saveStallAfterMs(ms, s);
      expect(readStallAfterMs(s)).toBe(ms);
    }
    // A hand-edited zero would turn every run into a stall.
    const s = store({ [RUN_STATUS_STALL_KEY]: "0" });
    expect(readStallAfterMs(s)).toBe(STALL_AFTER_MS);
  });

  test("a threshold outside the list is not written", () => {
    const s = store();
    saveStallAfterMs(1_234, s);
    expect(s.map.get(RUN_STATUS_STALL_KEY)).toBe(String(STALL_AFTER_MS));
  });

  test("junk in storage is not a threshold", () => {
    expect(readStallAfterMs(store({ [RUN_STATUS_STALL_KEY]: "soon" }))).toBe(STALL_AFTER_MS);
  });
});
