import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LinksFile, type Link } from "../src/links";
import { newMessageId } from "../src/message-id";

function dir(): string {
  return mkdtempSync(join(tmpdir(), "sessions-links-"));
}

function link(over: Partial<Link> = {}): Link {
  return {
    id: "l1",
    source: "opencode:a",
    connection_id: "conn1",
    workspace: "/repo",
    state: "created",
    target: "opencode:b",
    created_at: "2026-12-19T00:00:00Z",
    deliveries: [],
    ...over,
  };
}

const silent = { info() {}, warn() {}, error() {} };

describe("LinksFile", () => {
  test("a write survives a reopen, with the file private to the user", () => {
    const d = dir();
    const path = join(d, "links.json");
    new LinksFile(path).mutate((links) => void links.push(link()));
    expect(new LinksFile(path).all()).toEqual([link()]);
    // Windows has no permission bits: every file reads back as 0o666 there.
    if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(path, "utf8")).version).toBe(1);
  });

  test("a failed save leaves both the file and the answers as they were", () => {
    const d = dir();
    const path = join(d, "links.json");
    let failRename = false;
    const file = new LinksFile(path, silent, {
      writeFileSync: (p, data, options) => writeFileSync(p, data, options),
      renameSync: (from, to) => {
        if (failRename) throw new Error("disk full");
        renameSync(from, to);
      },
    });
    file.mutate((links) => void links.push(link()));
    failRename = true;
    expect(() => file.mutate((links) => void links.push(link({ id: "l2" })))).toThrow("disk full");
    expect(file.all().map((l) => l.id)).toEqual(["l1"]);
    expect(new LinksFile(path).all().map((l) => l.id)).toEqual(["l1"]);
    expect(readdirSync(d)).toEqual(["links.json"]);
  });

  test("a change that throws is not written", () => {
    const path = join(dir(), "links.json");
    const file = new LinksFile(path);
    expect(() =>
      file.mutate((links) => {
        links.push(link());
        throw new Error("changed my mind");
      }),
    ).toThrow("changed my mind");
    expect(file.all()).toEqual([]);
    expect(existsSync(path)).toBe(false);
  });

  test("concurrent callers each land their change", async () => {
    const path = join(dir(), "links.json");
    const file = new LinksFile(path);
    await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        Promise.resolve().then(() => file.mutate((links) => void links.push(link({ id: `l${i}` })))),
      ),
    );
    expect(new LinksFile(path).all()).toHaveLength(10);
  });

  test("a corrupt file is set aside and the table starts empty", () => {
    const d = dir();
    const path = join(d, "links.json");
    writeFileSync(path, "{ not json");
    const errors: string[] = [];
    const file = new LinksFile(path, { ...silent, error: (m) => void errors.push(m) });
    expect(file.all()).toEqual([]);
    expect(readdirSync(d).some((name) => name.startsWith("links.json.corrupt-"))).toBe(true);
    expect(errors[0]).toContain("unreadable");
  });

  test("recovery settles what a previous run left in flight", () => {
    const path = join(dir(), "links.json");
    new LinksFile(path).mutate((links) => {
      links.push(link({ id: "creating", state: "creating", target: undefined }));
      links.push(
        link({
          id: "sent",
          deliveries: [
            { message_id: "msg_landed", tool: "create", state: "sending", at: "t" },
            { message_id: "msg_lost", tool: "send", state: "sending", at: "t" },
            { message_id: "msg_old", tool: "send", state: "failed", at: "t" },
          ],
        }),
      );
    });
    const file = new LinksFile(path);
    file.recover((target, messageId) => target === "opencode:b" && messageId === "msg_landed");
    const [creating, sent] = new LinksFile(path).all();
    expect(creating?.state).toBe("create_unknown");
    expect(sent?.deliveries.map((d) => d.state)).toEqual(["submitted", "unknown", "failed"]);
  });

  test("lookups by source, target and call id", () => {
    const file = new LinksFile(join(dir(), "links.json"));
    file.mutate((links) => {
      links.push(link({ id: "l1", call_id: "call_create" }));
      links.push(
        link({
          id: "l2",
          target: "opencode:c",
          deliveries: [{ message_id: "msg_1", call_id: "call_send", tool: "send", state: "submitted", at: "t" }],
        }),
      );
      links.push(link({ id: "l3", source: "opencode:other", target: "opencode:d", call_id: "call_send" }));
    });
    expect(file.bySource("opencode:a").map((l) => l.id)).toEqual(["l1", "l2"]);
    expect(file.byTarget("opencode:c")?.id).toBe("l2");
    expect(file.byCall("opencode:a", "call_create")?.link.id).toBe("l1");
    expect(file.byCall("opencode:a", "call_send")?.delivery?.message_id).toBe("msg_1");
    expect(file.byCall("opencode:other", "call_send")?.link.id).toBe("l3");
    expect(file.byCall("opencode:a", "nope")).toBeUndefined();
  });
});

describe("newMessageId", () => {
  test("passes the prompt route's check and sorts by time", () => {
    const a = newMessageId(1_000);
    const b = newMessageId(1_000);
    const c = newMessageId(2_000);
    for (const id of [a, b, c]) expect(id).toMatch(/^msg_[A-Za-z0-9_-]{1,64}$/);
    expect(a < b && b < c).toBe(true);
    expect(a).not.toBe(b);
  });
});
