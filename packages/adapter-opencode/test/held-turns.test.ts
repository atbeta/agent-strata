import { describe, expect, test } from "bun:test";
import type { EventInput } from "@agent-strata/schema";
import { withHeldUserTurns } from "../src/import";

const session = "opencode:ses";
const user = (id: string, held?: boolean): EventInput => ({
  id: `opencode:${id}:turn.user`,
  session_id: session,
  source: { backend: "opencode" },
  type: "turn.user",
  ts: "2026-11-29T00:00:00.000Z",
  data: { turn_id: id, content: [{ type: "text", text: id }], ...(held ? { held: true } : {}) },
});

describe("held user turns", () => {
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
});
