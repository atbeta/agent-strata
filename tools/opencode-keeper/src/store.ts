import { Database } from "bun:sqlite"
import { copyFileSync, existsSync, statSync } from "node:fs"
import { dirname, join } from "node:path"
import { partText, messageRole } from "./extract"
import { buildPlan, revertMessageId, type ArchivePlan, type MessageRow, type SessionRow } from "./plan"

const REQUIRED = ["session", "message", "part"] as const
const SIDE_TABLES = ["todo", "session_input", "session_context_epoch", "session_message"] as const

export type FileFacts = {
  path: string
  archivePath: string
  bytes: number
  walBytes: number
  shmBytes: number
  pageSize: number
  pageCount: number
  freelistCount: number
  freelistBytes: number
  sessionMessageRows: number
}

export type InspectResult = {
  facts: FileFacts
  plan: ArchivePlan
  blockedReason: string | null
}

export function archivePathFor(dbPath: string): string {
  if (dbPath.endsWith(".db")) return `${dbPath.slice(0, -3)}-archive.db`
  return `${dbPath}-archive.db`
}

export function inspectDatabase(dbPath: string, now: number, keepDays: number): InspectResult {
  const db = openRead(dbPath)
  try {
    assertV1(db)
    const facts = readFacts(db, dbPath)
    const plan = buildPlan({
      sessions: readSessions(db),
      messages: readMessages(db),
      now,
      keepDays,
    })
    const blockedReason =
      facts.sessionMessageRows > 0
        ? "库里已有 session_message 行。这一版只搬 1.x 的 message / part，两边一起动才会保持一致。"
        : null
    return { facts, plan, blockedReason }
  } finally {
    db.close()
  }
}

export type ArchiveResult = {
  archivedMessages: number
  archivedSessions: number
  archivePath: string
  sourceBytesBefore: number
  sourceBytesAfter: number
}

/**
 * Copy the planned messages and their parts into the archive, then delete
 * them from the live database. The archive commit happens first. A failure
 * while deleting leaves the archive copy in place and the live rows untouched
 * only when the delete transaction rolls back.
 */
export function archiveDatabase(dbPath: string, now: number, keepDays: number): ArchiveResult {
  const inspected = inspectDatabase(dbPath, now, keepDays)
  if (inspected.blockedReason) throw new Error(inspected.blockedReason)
  const messageIds = inspected.plan.messages.filter((message) => message.action === "archive").map((message) => message.id)
  const sessionIds = inspected.plan.sessions
    .filter((session) => session.sessionAction === "archive")
    .map((session) => session.id)
  const archivePath = inspected.facts.archivePath
  const sourceBytesBefore = fileBytes(dbPath) + fileBytes(`${dbPath}-wal`)
  if (messageIds.length === 0 && sessionIds.length === 0) {
    return {
      archivedMessages: 0,
      archivedSessions: 0,
      archivePath,
      sourceBytesBefore,
      sourceBytesAfter: sourceBytesBefore,
    }
  }

  const source = openWrite(dbPath)
  const archive = openArchive(archivePath)
  try {
    assertV1(source)
    copyTable(source, archive, "message", "id", messageIds)
    copyTable(source, archive, "part", "message_id", messageIds)
    copyTable(source, archive, "session", "id", sessionIds)
    indexKnowledge(source, archive, messageIds)
    const copied = countIds(archive, "message", messageIds)
    if (copied !== messageIds.length) {
      throw new Error(`归档写入了 ${copied} 条消息，计划是 ${messageIds.length} 条，原库未改`)
    }
    source.exec("BEGIN IMMEDIATE")
    try {
      deleteBy(source, "part", "message_id", messageIds)
      deleteBy(source, "message", "id", messageIds)
      deleteBy(source, "session", "id", sessionIds)
      source.exec("COMMIT")
    } catch (error) {
      source.exec("ROLLBACK")
      throw error
    }
  } finally {
    source.close()
    archive.close()
  }
  return {
    archivedMessages: messageIds.length,
    archivedSessions: sessionIds.length,
    archivePath,
    sourceBytesBefore,
    sourceBytesAfter: fileBytes(dbPath) + fileBytes(`${dbPath}-wal`),
  }
}

export type SearchHit = {
  sessionId: string
  messageId: string
  title: string
  directory: string
  role: string
  timeCreated: number | null
  snippet: string
}

export type ReadingPart = {
  id: string
  kind: string
  body: string
}

export type ReadingMessage = {
  id: string
  role: string
  timeCreated: number | null
  place: "live" | "archive"
  action: "keep" | "archive"
  reason: string
  parts: ReadingPart[]
}

export type SessionReading = {
  sessionId: string
  title: string
  directory: string
  messages: ReadingMessage[]
}

/**
 * The messages of one session, live rows first in time order, then anything
 * that already lives only in the archive. Each live message carries the same
 * keep-or-archive decision as the plan, so reading is how you check the move.
 */
export function readSession(dbPath: string, sessionId: string, now: number, keepDays: number): SessionReading {
  const inspected = inspectDatabase(dbPath, now, keepDays)
  const decision = new Map(inspected.plan.messages.map((message) => [message.id, message]))
  const live = openRead(dbPath)
  const archive = openArchiveRead(inspected.facts.archivePath)
  try {
    const session = findSession(live, sessionId) ?? findSession(archive, sessionId)
    if (!session) throw new Error(`没有会话 ${sessionId}`)
    const seen = new Set<string>()
    const messages = [
      ...loadMessages(live, sessionId, "live", decision, seen),
      ...loadMessages(archive, sessionId, "archive", decision, seen),
    ]
    messages.sort((a, b) => (a.timeCreated ?? 0) - (b.timeCreated ?? 0) || a.id.localeCompare(b.id))
    return { sessionId, title: session.title, directory: session.directory, messages }
  } finally {
    live.close()
    archive?.close()
  }
}

function openArchiveRead(path: string): Database | null {
  if (!existsSync(path)) return null
  return openRead(path)
}

function findSession(db: Database | null, sessionId: string): { title: string; directory: string } | null {
  if (!db || !tableExists(db, "session")) return null
  const row = db
    .query("SELECT title, directory FROM session WHERE id = ?")
    .get(sessionId) as { title: string | null; directory: string | null } | null
  if (!row) return null
  return { title: row.title ?? sessionId, directory: row.directory ?? "" }
}

function loadMessages(
  db: Database | null,
  sessionId: string,
  place: ReadingMessage["place"],
  decision: Map<string, { action: "keep" | "archive"; reason: string }>,
  seen: Set<string>,
): ReadingMessage[] {
  if (!db || !tableExists(db, "message")) return []
  const rows = db
    .query(
      "SELECT id, time_created AS timeCreated, data FROM message WHERE session_id = ? ORDER BY time_created, id",
    )
    .all(sessionId) as { id: string; timeCreated: number | null; data: string }[]
  const parts = tableExists(db, "part")
    ? (db
        .query("SELECT id, message_id AS messageId, data FROM part WHERE session_id = ? ORDER BY time_created, id")
        .all(sessionId) as { id: string; messageId: string; data: string }[])
    : []
  const byMessage = new Map<string, ReadingPart[]>()
  for (const part of parts) {
    const text = partText(parseJson(part.data))
    const list = byMessage.get(part.messageId) ?? []
    list.push({ id: part.id, kind: text.role || "part", body: text.body })
    byMessage.set(part.messageId, list)
  }
  const out: ReadingMessage[] = []
  for (const row of rows) {
    if (seen.has(row.id)) continue
    seen.add(row.id)
    const planned = decision.get(row.id)
    out.push({
      id: row.id,
      role: messageRole(parseJson(row.data)),
      timeCreated: row.timeCreated,
      place,
      action: planned?.action ?? "archive",
      reason: planned?.reason ?? (place === "archive" ? "已在归档库" : "留在原库"),
      parts: byMessage.get(row.id) ?? [],
    })
  }
  return out
}

export function searchArchive(archivePath: string, query: string, limit = 20): SearchHit[] {
  if (!existsSync(archivePath)) return []
  const trimmed = query.trim()
  if (!trimmed) return []
  const db = openRead(archivePath)
  try {
    const has = db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'knowledge'").get()
    if (!has) return []
    const fts = ftsQuery(trimmed)
    return db
      .query(
        `SELECT k.session_id AS sessionId, k.message_id AS messageId, k.title AS title,
                k.directory AS directory, k.role AS role, k.time_created AS timeCreated,
                snippet(knowledge_fts, 0, '[', ']', '…', 18) AS snippet
         FROM knowledge_fts
         JOIN knowledge k ON k.id = knowledge_fts.rowid
         WHERE knowledge_fts MATCH ?
         LIMIT ?`,
      )
      .all(fts, limit) as SearchHit[]
  } finally {
    db.close()
  }
}

/** A timestamped copy of the live database, written beside it before a vacuum. */
export function backupDatabase(dbPath: string, now: number): string {
  const stamp = new Date(now).toISOString().replace(/[:.]/g, "-")
  const dest = join(dirname(dbPath), `${dbPath.split("/").pop()}.backup-${stamp}`)
  copyFileSync(dbPath, dest)
  for (const suffix of ["-wal", "-shm"]) {
    if (existsSync(dbPath + suffix)) copyFileSync(dbPath + suffix, dest + suffix)
  }
  return dest
}

export function vacuumDatabase(dbPath: string): { before: number; after: number } {
  const before = fileBytes(dbPath) + fileBytes(`${dbPath}-wal`)
  const db = openWrite(dbPath)
  try {
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)")
    db.exec("VACUUM")
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)")
  } finally {
    db.close()
  }
  return { before, after: fileBytes(dbPath) + fileBytes(`${dbPath}-wal`) }
}

function openRead(path: string): Database {
  if (!existsSync(path)) throw new Error(`找不到数据库 ${path}`)
  return new Database(path, { readonly: true })
}

function openWrite(path: string): Database {
  if (!existsSync(path)) throw new Error(`找不到数据库 ${path}`)
  const db = new Database(path)
  db.exec("PRAGMA foreign_keys = ON")
  db.exec("PRAGMA busy_timeout = 2000")
  return db
}

function openArchive(path: string): Database {
  const db = new Database(path, { create: true })
  db.exec("PRAGMA foreign_keys = OFF")
  db.exec("PRAGMA busy_timeout = 2000")
  return db
}

function assertV1(db: Database): void {
  const missing = REQUIRED.filter((name) => !tableExists(db, name))
  if (missing.length > 0) {
    throw new Error(`这不是 OpenCode 1.x 的库，缺少表 ${missing.join("、")}`)
  }
}

function readFacts(db: Database, dbPath: string): FileFacts {
  const pageSize = pragmaNumber(db, "page_size")
  const pageCount = pragmaNumber(db, "page_count")
  const freelistCount = pragmaNumber(db, "freelist_count")
  return {
    path: dbPath,
    archivePath: archivePathFor(dbPath),
    bytes: fileBytes(dbPath),
    walBytes: fileBytes(`${dbPath}-wal`),
    shmBytes: fileBytes(`${dbPath}-shm`),
    pageSize,
    pageCount,
    freelistCount,
    freelistBytes: freelistCount * pageSize,
    sessionMessageRows: tableExists(db, "session_message") ? countTable(db, "session_message") : 0,
  }
}

function readSessions(db: Database): SessionRow[] {
  const side = new Set<string>()
  for (const table of SIDE_TABLES) {
    if (!tableExists(db, table) || !columnExists(db, table, "session_id")) continue
    const rows = db.query(`SELECT DISTINCT session_id AS id FROM ${table}`).all() as { id: string }[]
    for (const row of rows) side.add(row.id)
  }
  const rows = db
    .query(
      "SELECT id, parent_id AS parentId, title, directory, revert FROM session",
    )
    .all() as {
    id: string
    parentId: string | null
    title: string | null
    directory: string | null
    revert: string | null
  }[]
  return rows.map((row) => ({
    id: row.id,
    parentId: row.parentId,
    title: row.title ?? row.id,
    directory: row.directory ?? "",
    revertMessageId: parseRevert(row.revert),
    hasLiveSideRows: side.has(row.id),
  }))
}

function readMessages(db: Database): MessageRow[] {
  const rows = db
    .query(
      `SELECT m.id AS id, m.session_id AS sessionId, m.time_created AS timeCreated,
              length(m.data) AS messageBytes,
              coalesce((SELECT sum(length(p.data)) FROM part p WHERE p.message_id = m.id), 0) AS partBytes
       FROM message m`,
    )
    .all() as {
    id: string
    sessionId: string
    timeCreated: number | null
    messageBytes: number
    partBytes: number
  }[]
  return rows.map((row) => ({
    id: row.id,
    sessionId: row.sessionId,
    timeCreated: row.timeCreated,
    bytes: row.messageBytes + row.partBytes,
  }))
}

function copyTable(source: Database, archive: Database, table: string, key: string, ids: readonly string[]): void {
  if (ids.length === 0) return
  ensureMirror(source, archive, table)
  const columns = columnNames(source, table)
  const listed = columns.map((name) => `"${name}"`).join(", ")
  const placeholders = columns.map(() => "?").join(", ")
  const read = source.prepare(`SELECT ${listed} FROM "${table}" WHERE "${key}" = ?`)
  const write = archive.prepare(`INSERT OR IGNORE INTO "${table}" (${listed}) VALUES (${placeholders})`)
  const insert = archive.transaction((wanted: readonly string[]) => {
    for (const id of wanted) {
      for (const row of read.all(id) as Record<string, unknown>[]) {
        write.run(...columns.map((name) => row[name]))
      }
    }
  })
  insert(ids)
}

function indexKnowledge(source: Database, archive: Database, messageIds: readonly string[]): void {
  archive.exec(`
    CREATE TABLE IF NOT EXISTS knowledge (
      id INTEGER PRIMARY KEY,
      session_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      part_id TEXT,
      title TEXT NOT NULL,
      directory TEXT NOT NULL,
      role TEXT NOT NULL,
      time_created INTEGER,
      body TEXT NOT NULL
    );
    CREATE VIRTUAL TABLE IF NOT EXISTS knowledge_fts USING fts5(
      body,
      content='knowledge',
      content_rowid='id'
    );
  `)
  if (messageIds.length === 0) return
  const sessions = new Map(
    (
      source.query("SELECT id, title, directory FROM session").all() as {
        id: string
        title: string | null
        directory: string | null
      }[]
    ).map((row) => [row.id, row]),
  )
  const write = archive.prepare(
    `INSERT INTO knowledge (session_id, message_id, part_id, title, directory, role, time_created, body)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  const already = archive.prepare("SELECT 1 FROM knowledge WHERE message_id = ? LIMIT 1")
  const insert = archive.transaction((wanted: readonly string[]) => {
    for (const messageId of wanted) {
      if (already.get(messageId)) continue
      const message = source
        .query("SELECT id, session_id, time_created, data FROM message WHERE id = ?")
        .get(messageId) as
        | { id: string; session_id: string; time_created: number | null; data: string }
        | null
      if (!message) continue
      const session = sessions.get(message.session_id)
      const title = session?.title ?? message.session_id
      const directory = session?.directory ?? ""
      const role = messageRole(parseJson(message.data))
      const parts = source
        .query("SELECT id, data FROM part WHERE message_id = ?")
        .all(messageId) as { id: string; data: string }[]
      const bodies = parts
        .map((part) => partText(parseJson(part.data)))
        .filter((part) => part.body.trim())
      if (bodies.length === 0 && role) {
        write.run(message.session_id, message.id, null, title, directory, role, message.time_created, role)
      }
      for (const part of parts) {
        const text = partText(parseJson(part.data))
        if (!text.body.trim()) continue
        write.run(
          message.session_id,
          message.id,
          part.id,
          title,
          directory,
          text.role || role,
          message.time_created,
          text.body,
        )
      }
    }
  })
  insert(messageIds)
  archive.exec("INSERT INTO knowledge_fts(knowledge_fts) VALUES('rebuild')")
}

function ensureMirror(source: Database, archive: Database, table: string): void {
  const exists = archive.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table)
  if (exists) return
  const columns = archiveColumns(source, table)
  const defs = columns.map((column) => {
    const pk = column.pk ? " PRIMARY KEY" : ""
    const notNull = column.notnull && !column.pk ? " NOT NULL" : ""
    return `"${column.name}" ${column.type || "TEXT"}${pk}${notNull}`
  })
  archive.exec(`CREATE TABLE "${table}" (${defs.join(", ")})`)
}

function archiveColumns(db: Database, table: string): { name: string; type: string; pk: number; notnull: number }[] {
  return db.query(`PRAGMA table_info("${table}")`).all() as {
    name: string
    type: string
    pk: number
    notnull: number
  }[]
}

function columnNames(db: Database, table: string): string[] {
  return archiveColumns(db, table).map((column) => column.name)
}

function columnExists(db: Database, table: string, column: string): boolean {
  return columnNames(db, table).includes(column)
}

function deleteBy(db: Database, table: string, key: string, ids: readonly string[]): void {
  if (ids.length === 0 || !tableExists(db, table)) return
  const statement = db.prepare(`DELETE FROM "${table}" WHERE "${key}" = ?`)
  for (const id of ids) statement.run(id)
}

function countIds(db: Database, table: string, ids: readonly string[]): number {
  if (ids.length === 0) return 0
  const statement = db.prepare(`SELECT 1 FROM "${table}" WHERE id = ?`)
  return ids.filter((id) => statement.get(id)).length
}

function tableExists(db: Database, name: string): boolean {
  return Boolean(db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name))
}

function countTable(db: Database, name: string): number {
  const row = db.query(`SELECT count(*) AS n FROM "${name}"`).get() as { n: number }
  return row.n
}

function pragmaNumber(db: Database, name: string): number {
  const row = db.query(`PRAGMA ${name}`).get() as Record<string, number>
  return row[name] ?? 0
}

function parseRevert(raw: string | null): string | null {
  if (!raw) return null
  return revertMessageId(parseJson(raw))
}

function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw)
  } catch {
    return null
  }
}

function fileBytes(path: string): number {
  if (!existsSync(path)) return 0
  return statSync(path).size
}

function ftsQuery(query: string): string {
  const terms = query
    .split(/\s+/)
    .map((term) => term.replace(/["*]/g, ""))
    .filter(Boolean)
    .map((term) => `"${term}"`)
  if (terms.length === 0) throw new Error("空的搜索")
  return terms.join(" ")
}
