import { describe, expect, test } from "bun:test";
import {
  PINS_KEY,
  PROJECT_PINS_KEY,
  readPins,
  readProjectPins,
  togglePin,
  writePins,
  writeProjectPins,
} from "./pins";

function store(seed: Record<string, string> = {}) {
  const map = new Map(Object.entries(seed));
  return {
    map,
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
  };
}

describe("pinned sessions", () => {
  test("is empty when nothing is stored", () => {
    expect(readPins(store())).toEqual([]);
  });

  test("round trips the id list", () => {
    const s = store();
    writePins(["a", "b"], s);
    expect(readPins(s)).toEqual(["a", "b"]);
  });

  test("malformed and mistyped storage read as no pins", () => {
    expect(readPins(store({ [PINS_KEY]: "not json" }))).toEqual([]);
    expect(readPins(store({ [PINS_KEY]: "{}" }))).toEqual([]);
    expect(readPins(store({ [PINS_KEY]: "[1, 2, null]" }))).toEqual([]);
  });

  test("blank and duplicate entries are dropped", () => {
    expect(readPins(store({ [PINS_KEY]: '["a", "", "a", "b"]' }))).toEqual(["a", "b"]);
  });

  test("toggling a new pin puts it first and toggling again removes it", () => {
    expect(togglePin(["a"], "b")).toEqual(["b", "a"]);
    expect(togglePin(["b", "a"], "b")).toEqual(["a"]);
  });
});


describe("pinned projects", () => {
  test("paths round trip independently from session pins", () => {
    const s = store();
    writeProjectPins(["/work/agent-strata", "/work/lector"], s);
    expect(readProjectPins(s)).toEqual(["/work/agent-strata", "/work/lector"]);
    expect(readPins(s)).toEqual([]);
    expect(s.map.has(PROJECT_PINS_KEY)).toBe(true);
    expect(s.map.has(PINS_KEY)).toBe(false);
  });

  test("toggling a project puts the most recent path first", () => {
    expect(togglePin(readProjectPins(store()), "/work/lector")).toEqual(["/work/lector"]);
    expect(togglePin(["/work/agent-strata"], "/work/lector")).toEqual([
      "/work/lector",
      "/work/agent-strata",
    ]);
  });
});
