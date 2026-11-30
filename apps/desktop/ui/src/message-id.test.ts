import { describe, expect, test } from "bun:test";
import { alreadyLanded, newMessageId } from "./message-id";

describe("the id a message carries", () => {
  test("it starts with msg, the way the backend names its messages", () => {
    expect(newMessageId().startsWith("msg_")).toBe(true);
  });

  test("no two messages share one", () => {
    const ids = new Set(Array.from({ length: 500 }, () => newMessageId()));
    expect(ids.size).toBe(500);
  });

  test("the same millisecond still gives different ids", () => {
    const now = 1_700_000_000_000;
    expect(newMessageId(now)).not.toBe(newMessageId(now));
  });
});

describe("whether a message is already in the session", () => {
  const view = { turns: [{ turn_id: "msg_one" }, { turn_id: "msg_two" }] };

  test("a turn named after the message is that message", () => {
    expect(alreadyLanded(view, "msg_two")).toBe(true);
  });

  test("a turn with another name is another message", () => {
    expect(alreadyLanded(view, "msg_three")).toBe(false);
  });

  test("nothing to compare against means nothing landed", () => {
    expect(alreadyLanded(undefined, "msg_one")).toBe(false);
    expect(alreadyLanded(view, undefined)).toBe(false);
  });
});
