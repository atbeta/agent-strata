import { Database } from "bun:sqlite"
import { mkdirSync } from "node:fs"
import { join } from "node:path"

/** A small 1.x database so the window can be opened without a real OpenCode install. */
const root = process.argv[2] ?? join(import.meta.dir, "..", ".demo")
mkdirSync(root, { recursive: true })
const path = join(root, "opencode.db")
const now = Date.now()
const day = 24 * 60 * 60 * 1000
const db = new Database(path)
db.exec(`
  CREATE TABLE IF NOT EXISTS session (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    parent_id TEXT,
    title TEXT NOT NULL,
    directory TEXT NOT NULL,
    revert TEXT,
    time_created INTEGER,
    time_updated INTEGER
  );
  CREATE TABLE IF NOT EXISTS message (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    time_created INTEGER,
    time_updated INTEGER,
    data TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS part (
    id TEXT PRIMARY KEY,
    message_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    time_created INTEGER,
    data TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS todo (
    session_id TEXT NOT NULL,
    content TEXT NOT NULL,
    position INTEGER NOT NULL
  );
`)
db.exec("DELETE FROM part; DELETE FROM message; DELETE FROM todo; DELETE FROM session;")
const session = db.prepare(
  "INSERT INTO session (id, project_id, parent_id, title, directory, revert, time_created, time_updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
)
const message = db.prepare(
  "INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)",
)
const part = db.prepare("INSERT INTO part (id, message_id, session_id, time_created, data) VALUES (?, ?, ?, ?, ?)")
session.run("parent", "proj", null, "整理发布说明", "/repo", null, now - 80 * day, now - 40 * day)
session.run("child", "proj", "parent", "修滚动", "/repo", JSON.stringify({ messageID: "pinned" }), now - 2 * day, now)
session.run("gone", "proj", null, "去年的实验", "/repo", null, now - 400 * day, now - 200 * day)
message.run("old", "parent", now - 70 * day, now - 70 * day, JSON.stringify({ role: "user" }))
message.run("pinned", "child", now - 90 * day, now - 90 * day, JSON.stringify({ role: "user" }))
message.run("fresh", "child", now - day, now - day, JSON.stringify({ role: "assistant" }))
message.run("ancient", "gone", now - 200 * day, now - 200 * day, JSON.stringify({ role: "user" }))
part.run(
  "p-old",
  "old",
  "parent",
  now - 70 * day,
  JSON.stringify({ type: "tool", tool: "read", state: { output: "发布说明里写着 WAL 要在 VACUUM 之后截断" } }),
)
part.run("p-pinned", "pinned", "child", now - 90 * day, JSON.stringify({ type: "text", text: "滚动位置又跳回去了，我还停在原来那一句。" }))
part.run("p-fresh", "fresh", "child", now - day, JSON.stringify({ type: "text", text: "滚动锚点还在原来那一句" }))
part.run("p-ancient", "ancient", "gone", now - 200 * day, JSON.stringify({ type: "text", text: "实验会话的旧笔记" }))
db.prepare("INSERT INTO todo (session_id, content, position) VALUES (?, ?, ?)").run("child", "核对回滚点", 0)
db.close()
console.log(path)
