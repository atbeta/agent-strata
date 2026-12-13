import { describe, expect, test } from "bun:test";
import type { EventInput } from "@agent-strata/schema";
import { withHeldUserTurns } from "../src/import";
import { rebuildEvents, snapshotEvents, type SnapshotMessage } from "../src/index";

const session = "opencode:ses";
const user = (id: string, held?: boolean): EventInput => ({
  id: `opencode:${id}:turn.user`,
  session_id: session,
  source: { backend: "opencode" },
  type: "turn.user",
  ts: "2026-11-29T00:00:00.000Z",
  data: { turn_id: id, content: [{ type: "text", text: id }], ...(held ? { held: true } : {}) },
});

const removed = (id: string): EventInput => ({
  id: `opencode:${id}:message.removed`,
  session_id: session,
  source: { backend: "opencode" },
  type: "message.removed",
  ts: "2026-11-29T00:00:01.000Z",
  data: { message_id: id },
});

describe("held user turns", () => {
  test("unanswered prompts already in history stay before the next completed reply", () => {
    const sessionID = "ses";
    const prompt = (id: string, created: number): SnapshotMessage => ({
      info: { id, role: "user", time: { created } },
      parts: [{ id: id + "-text", sessionID, messageID: id, type: "text", text: id }],
    });
    const reply = {
      info: {
        id: "answer", role: "assistant", parentID: "latest", time: { created: 4, completed: 5 },
        providerID: "p", modelID: "m", cost: 0, finish: "stop",
        tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
      },
      parts: [{ id: "body", sessionID, messageID: "answer", type: "text" as const, text: "Done" }],
    };
    const info = { id: sessionID, directory: "/repo", title: "T", time: { created: 1, updated: 5 } };
    const fresh = rebuildEvents(snapshotEvents(sessionID, info, [
      prompt("missed", 1), prompt("retry", 2), prompt("latest", 3), reply,
    ]));
    const rebuilt = withHeldUserTurns(fresh, [user("missed", true), user("retry", true)]);
    const users = rebuilt.filter((event) => event.type === "turn.user");
    expect(users.map((event) => event.data.turn_id)).toEqual(["missed", "retry", "latest"]);
    expect(users.some((event) => event.data.held)).toBe(false);
    expect(rebuilt.at(-1)).toMatchObject({ type: "turn.assistant", data: { turn_id: "latest" } });
  });

  test("a rebuild keeps a held turn the snapshot does not have", () => {
    const fresh = [user("server")];
    const prior = [user("inbox", true), user("old")];
    expect(withHeldUserTurns(fresh, prior).filter((event) => event.type === "turn.user").map((event) => event.data.turn_id)).toEqual([
      "server",
      "inbox",
    ]);
  });

  test("a held turn the snapshot now includes is not written twice", () => {
    const fresh = [user("inbox")];
    expect(withHeldUserTurns(fresh, [user("inbox", true)])).toEqual(fresh);
  });

  test("a held turn the reader took back is not kept", () => {
    // The record will never include it — the agent never reached it — so
    // keeping it would bring a withdrawn message back on the next rebuild.
    const fresh = [user("server")];
    const prior = [user("inbox", true), removed("inbox"), user("queued", true)];
    expect(withHeldUserTurns(fresh, prior).filter((event) => event.type === "turn.user").map((event) => event.data.turn_id)).toEqual([
      "server",
      "queued",
    ]);
  });
});
