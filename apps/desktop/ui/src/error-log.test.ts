import { describe, expect, test } from "bun:test";
import {
  ERROR_LOG_KEY,
  describeError,
  flushPendingErrors,
  probeLocalStorage,
  readLoggedErrors,
  recordError,
  setErrorReporter,
} from "./error-log";

/** A storage that answers, and one that refuses everything. */
function fakeStorage(initial?: string) {
  const cells = new Map<string, string>();
  if (initial !== undefined) cells.set(ERROR_LOG_KEY, initial);
  return {
    getItem: (key: string) => cells.get(key) ?? null,
    setItem: (key: string, value: string) => {
      cells.set(key, value);
    },
    read: () => cells.get(ERROR_LOG_KEY),
  };
}

const refusingStorage = {
  getItem: (): string | null => {
    throw new Error("storage is gone");
  },
  setItem: (): void => {
    throw new Error("storage is gone");
  },
};

describe("describing a failure", () => {
  test("an error keeps its name, its message and its stack", () => {
    const err = new TypeError("x is not a function");
    const { message, stack } = describeError(err);
    expect(message).toBe("TypeError: x is not a function");
    expect(stack).toContain("TypeError");
  });

  test("a string and a plain object both say something", () => {
    expect(describeError("boom").message).toBe("boom");
    expect(describeError({ code: 7 }).message).toBe('{"code":7}');
  });

  test("a payload that cannot be serialised still names itself", () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(describeError(cyclic).message).toContain("object");
    expect(describeError(undefined).message).toBe("undefined");
  });
});

describe("the ring", () => {
  test("records land in order, newest last", () => {
    const storage = fakeStorage();
    recordError({ kind: "error", error: new Error("first") }, storage);
    recordError({ kind: "boundary", error: new Error("second"), where: "sidebar" }, storage);
    const logged = readLoggedErrors(storage);
    expect(logged.map((entry) => entry.message)).toEqual([
      "Error: first",
      "Error: second",
    ]);
    expect(logged[1]?.kind).toBe("boundary");
    expect(logged[1]?.where).toBe("sidebar");
  });

  test("only the newest few survive", () => {
    const storage = fakeStorage();
    for (let i = 0; i < 25; i += 1) recordError({ kind: "error", error: new Error(`e${i}`) }, storage);
    const logged = readLoggedErrors(storage);
    expect(logged).toHaveLength(20);
    expect(logged[0]?.message).toBe("Error: e5");
    expect(logged[19]?.message).toBe("Error: e24");
  });

  test("a store that is not a ring reads as no record", () => {
    expect(readLoggedErrors(fakeStorage("not json"))).toEqual([]);
    expect(readLoggedErrors(fakeStorage('{"a":1}'))).toEqual([]);
  });

  test("a storage that refuses never throws out of recordError", () => {
    expect(() => recordError({ kind: "error", error: new Error("boom") }, refusingStorage)).not.toThrow();
    expect(readLoggedErrors(refusingStorage)).toEqual([]);
  });

  test("flushPendingErrors sends queued errors once a reporter succeeds and clears them", async () => {
    const store = new Map<string, string>();
    store.set(
      "strata.errors.pending",
      JSON.stringify([{ at: 1000, kind: "error", message: "Error: offline boom" }]),
    );
    const storage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
    };
    const sent: unknown[] = [];
    setErrorReporter(async (entries) => {
      sent.push(...entries);
      return true;
    });
    try {
      await flushPendingErrors(storage);
      expect(sent).toHaveLength(1);
      expect(JSON.parse(store.get("strata.errors.pending") ?? "[]")).toEqual([]);
    } finally {
      setErrorReporter(undefined);
    }
  });

  test("probeLocalStorage succeeds on working storage and queues an in-memory diagnostic when storage refuses", async () => {
    const store = new Map<string, string>();
    const okStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    };
    expect(probeLocalStorage(okStorage)).toBe(true);
    expect(store.size).toBe(0);

    const brokenStorage = {
      getItem: (): string | null => {
        throw new Error("access denied");
      },
      setItem: (): void => {
        throw new Error("access denied");
      },
      removeItem: (): void => {
        throw new Error("access denied");
      },
    };
    setErrorReporter(undefined);
    expect(probeLocalStorage(brokenStorage)).toBe(false);

    const sent: Array<{ where?: string; message: string }> = [];
    setErrorReporter(async (entries) => {
      sent.push(...entries);
      return true;
    });
    try {
      await flushPendingErrors();
      expect(sent.some((e) => e.where === "startup:localStorage" && e.message.includes("access denied"))).toBe(true);
      // Once flushed, the in-memory queue is empty.
      sent.length = 0;
      await flushPendingErrors();
      expect(sent).toEqual([]);
    } finally {
      setErrorReporter(undefined);
    }
  });
});
