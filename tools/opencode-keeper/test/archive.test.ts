import { describe, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { archiveDatabase, inspectDatabase, readSession, searchArchive } from "../src/store"

const NOW = Date.parse("2026-12-15T00:00:00Z")
const DAY = 24 * 60 * 60 * 1000

function seed(path: string): void {
  const db = new Database(path)
  db.exec(`
    CREATE TABLE session (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      parent_id TEXT,
      title TEXT NOT NULL,
      directory TEXT NOT NULL,
      revert TEXT,
      time_created INTEGER,
      time_updated INTEGER
    );
    CREATE TABLE message (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      time_created INTEGER,
      time_updated INTEGER,
      data TEXT NOT NULL
    );
    CREATE TABLE part (
      id TEXT PRIMARY KEY,
      message_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      time_created INTEGER,
      data TEXT NOT NULL
    );
    CREATE TABLE todo (
      session_id TEXT NOT NULL,
      content TEXT NOT NULL,
      position INTEGER NOT NULL
    );
  `)
  const session = db.prepare(
    "INSERT INTO session (id, project_id, parent_id, title, directory, revert, time_created, time_updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  )
  const message = db.prepare(
    "INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)",
  )
  const part = db.prepare(
    "INSERT INTO part (id, message_id, session_id, time_created, data) VALUES (?, ?, ?, ?, ?)",
  )
  session.run("parent", "proj", null, "父会话", "/repo", null, NOW - 80 * DAY, NOW - 80 * DAY)
  session.run("child", "proj", "parent", "子会话", "/repo", JSON.stringify({ messageID: "pinned" }), NOW - 1 * DAY, NOW)
  session.run("gone", "proj", null, "整段搬走", "/repo", null, NOW - 100 * DAY, NOW - 100 * DAY)
  message.run("old", "parent", NOW - 70 * DAY, NOW - 70 * DAY, JSON.stringify({ role: "user" }))
  message.run("pinned", "child", NOW - 90 * DAY, NOW - 90 * DAY, JSON.stringify({ role: "user" }))
  message.run("fresh", "child", NOW - 1 * DAY, NOW - 1 * DAY, JSON.stringify({ role: "assistant" }))
  message.run("ancient", "gone", NOW - 100 * DAY, NOW - 100 * DAY, JSON.stringify({ role: "user" }))
  part.run(
    "p-old",
    "old",
    "parent",
    NOW - 70 * DAY,
    JSON.stringify({ type: "tool", tool: "read", state: { output: "SECRET_OLD_OUTPUT" } }),
  )
  part.run("p-fresh", "fresh", "child", NOW - 1 * DAY, JSON.stringify({ type: "text", text: "still here" }))
  part.run("p-ancient", "ancient", "gone", NOW - 100 * DAY, JSON.stringify({ type: "text", text: "全会话归档" }))
  db.prepare("INSERT INTO todo (session_id, content, position) VALUES (?, ?, ?)").run("child", "还在做", 0)
  db.close()
}

describe("archive a 1.x database", () => {
  test("moves whole messages, keeps the revert target and the parent row, and the archive is searchable", () => {
    const dir = mkdtempSync(join(tmpdir(), "keeper-"))
    const path = join(dir, "opencode.db")
    seed(path)

    const before = inspectDatabase(path, NOW, 30)
    expect(before.blockedReason).toBeNull()
    expect(before.plan.archiveMessages).toBe(2)
    expect(before.plan.sessions.find((row) => row.id === "gone")?.sessionAction).toBe("archive")
    expect(before.plan.sessions.find((row) => row.id === "parent")?.sessionAction).toBe("stay")

    const result = archiveDatabase(path, NOW, 30)
    expect(result.archivedMessages).toBe(2)
    expect(result.archivedSessions).toBe(1)

    const live = new Database(path, { readonly: true })
    const messages = live.query("SELECT id FROM message ORDER BY id").all() as { id: string }[]
    expect(messages.map((row) => row.id)).toEqual(["fresh", "pinned"])
    expect(live.query("SELECT id FROM part").all()).toEqual([{ id: "p-fresh" }])
    expect(live.query("SELECT id FROM session ORDER BY id").all()).toEqual([{ id: "child" }, { id: "parent" }])
    expect(live.query("SELECT content FROM todo").get()).toEqual({ content: "还在做" })
    live.close()

    const hits = searchArchive(result.archivePath, "SECRET_OLD_OUTPUT")
    expect(hits).toHaveLength(1)
    expect(hits[0]?.title).toBe("父会话")
    expect(hits[0]?.messageId).toBe("old")

    const again = archiveDatabase(path, NOW, 30)
    expect(again.archivedMessages).toBe(0)

    const reading = readSession(path, "parent", NOW, 30)
    expect(reading.title).toBe("父会话")
    expect(reading.messages.map((message) => message.place)).toEqual(["archive"])
    expect(reading.messages[0]?.parts[0]?.body).toContain("SECRET_OLD_OUTPUT")
    const child = readSession(path, "child", NOW, 30)
    expect(child.messages.map((message) => `${message.id}:${message.action}`)).toEqual(["pinned:keep", "fresh:keep"])
    expect(child.messages[0]?.reason).toBe("回滚点还指向这条消息")
    expect(child.messages[1]?.parts[0]?.body).toBe("still here")
  })

  test("session_message rows block the move", () => {
    const dir = mkdtempSync(join(tmpdir(), "keeper-"))
    const path = join(dir, "opencode.db")
    seed(path)
    const db = new Database(path)
    db.exec("CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, data TEXT NOT NULL)")
    db.prepare("INSERT INTO session_message (id, session_id, data) VALUES (?, ?, ?)").run("x", "gone", "{}")
    db.close()
    const inspected = inspectDatabase(path, NOW, 30)
    expect(inspected.blockedReason).toContain("session_message")
    expect(() => archiveDatabase(path, NOW, 30)).toThrow(/session_message/)
  })
})
