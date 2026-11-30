import { describe, expect, test } from "bun:test";
import { alreadyLanded, newMessageId, retryMessageId } from "./message-id";

describe("the id a message carries", () => {
  test("it uses the backend's ascending shape", () => {
    expect(newMessageId()).toMatch(/^msg_[0-9a-f]{12}[0-9A-Za-z]{14}$/);
  });

  test("no two messages share one", () => {
    const ids = new Set(Array.from({ length: 500 }, () => newMessageId()));
    expect(ids.size).toBe(500);
  });

  test("the same millisecond still gives different ids", () => {
    const now = 1_700_000_000_000;
    expect(newMessageId(now)).not.toBe(newMessageId(now));
  });

  test("ids minted in the same millisecond sort ascending", () => {
    const now = Date.now();
    const ids = Array.from({ length: 20 }, () => newMessageId(now));
    expect(ids).toEqual([...ids].sort());
  });

  test("an id minted now sorts after an id from an earlier millisecond", () => {
    expect(newMessageId() > "msg_21a5b8d9f0014tS3vdST8TPYS9").toBe(true);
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

describe("whether a retry keeps its message id", () => {
  const retryOf = { messageId: "msg_retry", text: "lost", attachments: ["data:one", "data:two"] };
  const attachments = (urls: string[]) => urls.map((url) => ({ url }));

  test("the exact failed send carries the same id", () => {
    expect(retryMessageId(retryOf, { text: "lost", attachments: attachments(["data:one", "data:two"]) })).toBe("msg_retry");
  });

  test("edited words or attachments mint a new id", () => {
    expect(retryMessageId(retryOf, { text: "lost and edited", attachments: attachments(["data:one", "data:two"]) })).toBeUndefined();
    expect(retryMessageId(retryOf, { text: "lost", attachments: attachments(["data:two", "data:one"]) })).toBeUndefined();
    expect(retryMessageId(retryOf, { text: "lost", attachments: attachments(["data:one"]) })).toBeUndefined();
    expect(retryMessageId(undefined, { text: "lost", attachments: attachments(["data:one", "data:two"]) })).toBeUndefined();
  });
});
