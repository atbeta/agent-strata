import { describe, expect, test } from "bun:test";
import type { OpencodeClient, Session } from "@opencode-ai/sdk/v2";
import { createSessionImport, SYNC_TAIL_MESSAGES, transcriptTail } from "../src/import";

/** One message with a readable id and a creation stamp. */
function message(id: string, created: number, role: "user" | "assistant" = "user") {
  return {
    info: { id, role, time: { created, completed: created } },
    parts: [{ id: `p_${id}`, type: "text", text: id }],
  };
}

/** `count` messages, oldest first. Creation times run up to `newest`. */
function chronological(count: number, newest: number, role: "user" | "assistant" = "user") {
  const oldest = newest - count + 1;
  return Array.from({ length: count }, (_, i) => message(`m${oldest + i}`, oldest + i, role));
}

/** The same messages, newest first — the order a desc page comes back in. */
function newestFirst(count: number, newest: number) {
  return chronological(count, newest).reverse();
}

describe("transcript tail proof", () => {
  const limit = 20;

  test("a page shorter than the limit is the whole session", () => {
    const page = newestFirst(5, 50);
    const decided = transcriptTail(page, limit, () => false);
    expect(decided.accept).toBe(true);
    if (!decided.accept) return;
    expect(decided.messages.map((m) => m.info.id)).toEqual(["m46", "m47", "m48", "m49", "m50"]);
  });

  test("a full page is a suffix only when its oldest message is already stored", () => {
    const page = newestFirst(limit, 2_000);
    const oldest = "m1981";
    const accepted = transcriptTail(page, limit, (id) => id === oldest);
    expect(accepted.accept).toBe(true);
    if (!accepted.accept) return;
    expect(accepted.messages[0]!.info.id).toBe(oldest);
    expect(accepted.messages.at(-1)!.info.id).toBe("m2000");

    // The first element is the newest message. Its stamp is newer than the
    // revision we hold, which used to be read as "the oldest is too new".
    const rejected = transcriptTail(page, limit, () => false);
    expect(rejected.accept).toBe(false);
  });

  test("a full page whose oldest message is stored is the tail, however old its newest stamp is", () => {
    const page = chronological(limit, 500);
    const decided = transcriptTail(page, limit, (id) => id === "m481");
    expect(decided.accept).toBe(true);
    if (!decided.accept) return;
    expect(decided.messages[0]!.info.id).toBe("m481");
  });

  test("a message with no creation stamp cannot prove a boundary", () => {
    const page = chronological(limit, 2_000).map((entry, index) =>
      index === 0 ? { ...entry, info: { ...entry.info, time: undefined } } : entry,
    );
    const decided = transcriptTail(page, limit, () => true);
    expect(decided.accept).toBe(false);
  });

  test("a new assistant before any user in the page borrows the stored turn, or the page is refused", () => {
    const oldest = message("a0", 1_000, "assistant");
    const fresh = message("a1", 1_001, "assistant");
    const rest = chronological(18, 2_000);
    const page = [oldest, fresh, ...rest];
    const known = new Set(["a0"]);
    const refused = transcriptTail(page, limit, (id) => known.has(id));
    expect(refused.accept).toBe(false);

    const accepted = transcriptTail(
      page,
      limit,
      (id) => known.has(id),
      (id) => (id === "a0" ? "u0" : undefined),
    );
    expect(accepted.accept).toBe(true);
    if (!accepted.accept) return;
    expect(accepted.messages[1]!.info).toMatchObject({ id: "a1", parentID: "u0" });
    expect(accepted.messages[2]!.info.id).toBe("m1983");
    expect(accepted.messages[2]!.info.role).toBe("user");
  });
});

describe("incremental transcript fetch", () => {
  function harness(
    updated: { at: number },
    onMessages: (q: { limit?: number }) => ReturnType<typeof message>[],
    known: (messageId: string) => boolean = () => false,
  ) {
    const calls: { limit?: number }[] = [];
    const revisions = new Map<string, number>();
    const writes: string[] = [];
    const client = {
      session: {
        get: async () =>
          ({
            data: { id: "s1", directory: "/repo", time: { created: 1, updated: updated.at } },
          }) as { data: Session },
        messages: async (q: { limit?: number }) => {
          calls.push({ limit: q.limit });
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
      replaceSession: () => {
        writes.push("replace");
        return 0;
      },
      hasMessage: (_sessionId: string, messageId: string) => known(messageId),
      messageTurn: () => null,
    };
    const importer = createSessionImport({
      client,
      directory: "/repo",
      sink: sink as never,
      ingestor: {
        handle: () => {},
        handleBatch: () => {
          writes.push("append");
        },
      },
    });
    return { importer, calls, writes, revisions };
  }

  test("a first import reads the whole transcript", async () => {
    const { importer, calls, writes } = harness({ at: 1_000 }, () => chronological(3, 900));
    await importer.importSession("s1");
    expect(calls).toEqual([{ limit: undefined }]);
    expect(writes).toEqual(["append"]);
  });

  test("a later read keeps the tail when its oldest message is already stored", async () => {
    const updated = { at: 1_000 };
    const page = () => newestFirst(SYNC_TAIL_MESSAGES, 2_000);
    const { importer, calls, writes } = harness(updated, page, (id) => id === "m1951");
    await importer.importSession("s1");
    expect(calls).toEqual([{ limit: undefined }]);
    calls.length = 0;
    writes.length = 0;

    updated.at = 2_000;
    await importer.importSession("s1");
    expect(calls).toEqual([{ limit: SYNC_TAIL_MESSAGES }]);
    expect(writes).toEqual(["append"]);
  });

  test("a tail whose oldest message is not stored is rebuilt from the whole transcript", async () => {
    const updated = { at: 1_000 };
    let full = false;
    const { importer, calls, writes, revisions } = harness(
      updated,
      (q) => {
        if (q.limit === undefined) {
          full = true;
          return chronological(3, 900);
        }
        return chronological(SYNC_TAIL_MESSAGES, 5_000);
      },
      () => false,
    );
    await importer.importSession("s1");
    calls.length = 0;
    writes.length = 0;
    full = false;

    updated.at = 3_000;
    await importer.importSession("s1");
    expect(full).toBe(true);
    expect(calls.map((c) => c.limit)).toEqual([SYNC_TAIL_MESSAGES, undefined]);
    expect(writes).toEqual(["replace"]);
    expect(revisions.get("opencode:s1")).toBe(3_000);
  });

  test("a tail that fails is not recorded when the full read fails", async () => {
    const updated = { at: 1_000 };
    let armed = false;
    const { importer, revisions } = harness(updated, (q) => {
      if (!armed) return chronological(3, 900);
      if (q.limit === SYNC_TAIL_MESSAGES) return chronological(SYNC_TAIL_MESSAGES, 5_000);
      throw new Error("full read failed");
    });
    await importer.importSession("s1");
    armed = true;
    updated.at = 3_000;
    await expect(importer.importSession("s1")).rejects.toThrow("full read failed");
    expect(revisions.get("opencode:s1")).toBe(1_000);
  });

  test("a short tail is the whole session and needs no second read", async () => {
    const updated = { at: 1_000 };
    const { importer, calls, writes } = harness(updated, () => chronological(5, 5_000));
    await importer.importSession("s1");
    calls.length = 0;
    writes.length = 0;

    updated.at = 3_000;
    await importer.importSession("s1");
    expect(calls).toEqual([{ limit: SYNC_TAIL_MESSAGES }]);
    expect(writes).toEqual(["append"]);
  });
});
