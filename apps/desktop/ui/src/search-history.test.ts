import { describe, expect, test } from "bun:test";
import {
  clearSearchHistory,
  readSearchHistory,
  rememberSearch,
  updateSearchHistory,
  type SearchHistoryEntry,
} from "./search-history";

function memoryStorage(): Storage {
  const values = new Map<string, string>();
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => { values.set(key, value); },
    removeItem: (key) => { values.delete(key); },
  } as Storage;
}

describe("recent search history", () => {
  test("the latest spelling wins and identical scopes are deduplicated", () => {
    const first = updateSearchHistory([], { query: "  Flux  ", kind: "all", workspace: "", archived: false }, 1);
    const second = updateSearchHistory(first, { query: "flux", kind: "all", workspace: "", archived: false }, 2);
    expect(second).toHaveLength(1);
    expect(second[0]).toMatchObject({ query: "flux", usedAt: 2 });

    const scoped = updateSearchHistory(second, { query: "FLUX", kind: "all", workspace: "/repo", archived: false }, 3);
    expect(scoped).toHaveLength(2);
    expect(scoped[0]!.workspace).toBe("/repo");
  });

  test("history is bounded and blank queries add nothing", () => {
    let entries: SearchHistoryEntry[] = [];
    for (let i = 0; i < 12; i++) {
      entries = updateSearchHistory(entries, { query: `q${i}`, kind: "all", workspace: "", archived: false }, i);
    }
    expect(entries).toHaveLength(8);
    expect(entries[0]!.query).toBe("q11");
    expect(entries.at(-1)!.query).toBe("q4");
    expect(updateSearchHistory(entries, { query: "   ", kind: "all", workspace: "", archived: false }, 20)).toEqual(entries);
  });

  test("storage round trips and clearing removes only the history entry", () => {
    const storage = memoryStorage();
    rememberSearch({ query: "定时任务", kind: "message", workspace: "/repo", archived: true }, storage);
    expect(readSearchHistory(storage)).toEqual([
      { query: "定时任务", kind: "message", workspace: "/repo", archived: true, usedAt: readSearchHistory(storage)[0]!.usedAt },
    ]);
    clearSearchHistory(storage);
    expect(readSearchHistory(storage)).toEqual([]);
  });

  test("damaged or unavailable storage falls back to an empty history", () => {
    const damaged = memoryStorage();
    damaged.setItem("strata.searchHistory.v1", "{not json");
    expect(readSearchHistory(damaged)).toEqual([]);
    const unavailable = {
      getItem: () => { throw new Error("denied"); },
      setItem: () => { throw new Error("denied"); },
      removeItem: () => { throw new Error("denied"); },
    } as unknown as Storage;
    expect(readSearchHistory(unavailable)).toEqual([]);
    expect(() => rememberSearch({ query: "q", kind: "all", workspace: "", archived: false }, unavailable)).not.toThrow();
    expect(() => clearSearchHistory(unavailable)).not.toThrow();
  });
});
