import { describe, expect, test } from "bun:test";
import type { OpencodeClient, Session } from "@opencode-ai/sdk/v2";
import { createSessionImport } from "../src/import";

/** One message with a readable id and a creation stamp the tail check uses. */
function message(id: string, created: number) {
  return {
    info: { id, role: "user", time: { created, completed: created } },
    parts: [{ id: `p_${id}`, type: "text", text: id }],
  };
}

/** `count` messages whose creation times run from `newest` downwards. */
function messages(count: number, newest: number): ReturnType<typeof message>[] {
  return Array.from({ length: count }, (_, i) => message(`m${newest - i}`, newest - i));
}

describe("incremental transcript fetch", () => {
  function harness(updated: { at: number }, onMessages: (q: { limit?: number }) => ReturnType<typeof message>[]) {
    const calls: { limit?: number }[] = [];
    const revisions = new Map<string, number>();
    const client = {
      session: {
        get: async () => ({ data: { id: "s1", time: { created: 1, updated: updated.at } } as unknown as Session }),
        messages: async (q: { limit?: number }) => {
          calls.push({ ...q });
          return { data: onMessages(q) };
        },
        todo: async () => ({ data: [] }),
      },
    } as unknown as OpencodeClient;
    const sink = {
      sessionRevision: (id: string) => revisions.get(id) ?? null,
      markRevision: (id: string, rev: number) => void revisions.set(id, rev),
      append: () => [],
      readEvents: () => [],
    };
    const importer = createSessionImport({
      client,
      sink: sink as never,
      ingestor: { handle: () => {}, handleBatch: () => {} },
    });
    return { importer, calls };
  }

  test("a first import reads the whole transcript", async () => {
    const { importer, calls } = harness({ at: 1_000 }, () => messages(3, 900));
    await importer.importSession("s1");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.limit).toBeUndefined();
  });

  test("a later read asks for the tail, and takes it when it reaches back", async () => {
    const updated = { at: 1_000 };
    // The oldest message (created 981) predates the revision we hold (1000):
    // the tail overlaps what the store has, so nothing can be missed.
    const { importer, calls } = harness(updated, () => messages(20, 1_000));
    await importer.importSession("s1");
    expect(calls).toHaveLength(1);
    calls.length = 0;

    updated.at = 2_000;
    await importer.importSession("s1");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.limit).toBe(20);
  });

  test("a tail that starts after the revision we hold is read again in full", async () => {
    const updated = { at: 1_000 };
    // 20 messages, all created after the anchor: a gap can sit behind them.
    const { importer, calls } = harness(updated, () => messages(20, 5_000));
    updated.at = 2_000;
    // The first read has no revision yet, so it is full and sets the anchor.
    await importer.importSession("s1");
    expect(calls[0]!.limit).toBeUndefined();
    calls.length = 0;

    updated.at = 3_000;
    await importer.importSession("s1");
    // Tail (limit) followed by a full read.
    expect(calls.map((c) => c.limit)).toEqual([20, undefined]);
  });

  test("a short tail is the whole session and needs no second read", async () => {
    const updated = { at: 1_000 };
    const { importer, calls } = harness(updated, () => messages(5, 5_000));
    await importer.importSession("s1");
    calls.length = 0;

    updated.at = 3_000;
    await importer.importSession("s1");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.limit).toBe(20);
  });
});
