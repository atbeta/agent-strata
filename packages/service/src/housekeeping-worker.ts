import { Database } from "bun:sqlite";
import { mkdirSync, unlinkSync } from "node:fs";
import { dirname } from "node:path";
import { REBUILDABLE_EVENT_TYPES } from "@agent-strata/schema";
import { renameSyncWithRetry } from "./fs-retry";

export type HousekeepingTask =
  | { type: "quick_check"; dbPath: string }
  | { type: "integrity_check"; dbPath: string }
  | { type: "backup"; dbPath: string; targetPath: string }
  | { type: "optimize"; dbPath: string }
  | { type: "checkpoint"; dbPath: string }
  | { type: "vacuum"; dbPath: string }
  | { type: "stats"; dbPath: string };

export interface CheckResult {
  ok: boolean;
  results: string[];
}

export interface PageStats {
  page_count: number;
  freelist_count: number;
  page_size: number;
}

export type HousekeepingTaskResult =
  | CheckResult
  | { path: string }
  | { ok: true }
  | PageStats;

function readCheckRows(db: Database, pragma: "quick_check" | "integrity_check"): CheckResult {
  const rows = db.query(`PRAGMA ${pragma}`).all() as Record<string, unknown>[];
  const results = rows.map((row) => String(Object.values(row)[0] ?? ""));
  return { ok: results.length === 1 && results[0] === "ok", results };
}

function readSingleInt(db: Database, pragma: string): number {
  const row = db.query(`PRAGMA ${pragma}`).get() as Record<string, unknown> | null;
  if (!row) return 0;
  const value = Number(Object.values(row)[0]);
  return Number.isFinite(value) ? value : 0;
}

function hasTable(db: Database, name: string): boolean {
  const row = db
    .query("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name=?")
    .get(name);
  return row !== null;
}

function tableColumns(db: Database, name: string): Set<string> {
  const rows = db.query(`PRAGMA table_info(${name})`).all() as { name: string }[];
  return new Set(rows.map((r) => r.name));
}

/**
 * Write a compact local-only SQLite backup containing only non-rebuildable
 * events (permissions, questions, goals, plans, statuses, end/delete markers)
 * plus the matching session metadata and origins.
 *
 * The backend (e.g. OpenCode) is the source of truth for conversation
 * transcripts, and FTS is derived from events. Leaving `session_rev` empty and
 * `sessions.mapper = NULL` ensures that restoring this backup immediately
 * Back up all non-rebuildable data into a fresh SQLite file:
 * - For OpenCode (which owns its own durable DB and resyncs transcripts), only
 *   local-only events (`type NOT IN REBUILDABLE_EVENT_TYPES`) are copied so the
 *   backup stays compact.
 * - For backends with no upstream resync (such as ACP), the full event stream
 *   is preserved so restoring a backup never loses ACP transcripts.
 */
function backupNonRebuildable(srcPath: string, targetPath: string): { path: string } {
  mkdirSync(dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.tmp`;
  try {
    unlinkSync(tmpPath);
  } catch {
    // no stale temp file
  }

  const src = new Database(srcPath, { readonly: true });
  const dst = new Database(tmpPath);
  try {
    src.exec("PRAGMA busy_timeout=5000");
    dst.exec("PRAGMA journal_mode=DELETE");
    dst.exec(`
      CREATE TABLE events(
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        ts TEXT NOT NULL,
        type TEXT NOT NULL,
        backend TEXT NOT NULL,
        body TEXT NOT NULL,
        UNIQUE(session_id, seq)
      );
      CREATE INDEX events_session_flags ON events(session_id, seq)
        WHERE type IN ('session.updated', 'session.deleted');
      CREATE INDEX events_session_status ON events(session_id, seq)
        WHERE type IN ('session.status', 'session.ended', 'session.error', 'session.deleted');
      CREATE TABLE sessions(
        session_id TEXT PRIMARY KEY,
        backend TEXT,
        workspace TEXT,
        title TEXT,
        started_at TEXT,
        last_seq INTEGER NOT NULL DEFAULT 0,
        last_ts TEXT,
        mapper TEXT,
        origin TEXT,
        parent_session_id TEXT
      );
      CREATE INDEX sessions_parent ON sessions(parent_session_id)
        WHERE parent_session_id IS NOT NULL;
      CREATE VIRTUAL TABLE events_fts USING fts5(
        event_id UNINDEXED, session_id UNINDEXED, text
      );
      CREATE TABLE session_rev(
        session_id TEXT PRIMARY KEY,
        rev REAL NOT NULL
      );
      CREATE TABLE store_meta(
        k TEXT PRIMARY KEY,
        v TEXT NOT NULL
      );
      CREATE TABLE origins(origin TEXT PRIMARY KEY);
    `);

    const marks = REBUILDABLE_EVENT_TYPES.map(() => "?").join(",");
    const eventsQuery = hasTable(src, "events")
      ? src.query(
          `SELECT id, session_id, seq, ts, type, backend, body
           FROM events
           WHERE type NOT IN (${marks}) OR backend != 'opencode'
           ORDER BY session_id, seq`,
        )
      : undefined;

    const sessionMeta = new Map<
      string,
      {
        backend: string | null;
        workspace: string | null;
        title: string | null;
        origin: string | null;
        parent_session_id: string | null;
      }
    >();
    if (hasTable(src, "sessions")) {
      const cols = tableColumns(src, "sessions");
      const originExpr = cols.has("origin") ? "origin" : "NULL AS origin";
      const parentExpr = cols.has("parent_session_id")
        ? "parent_session_id"
        : "NULL AS parent_session_id";
      const rows = src
        .query(
          `SELECT session_id, backend, workspace, title, ${originExpr}, ${parentExpr} FROM sessions`,
        )
        .all() as {
        session_id: string;
        backend: string | null;
        workspace: string | null;
        title: string | null;
        origin: string | null;
        parent_session_id: string | null;
      }[];
      for (const row of rows) {
        sessionMeta.set(row.session_id, row);
      }
    }

    const origins = hasTable(src, "origins")
      ? (src.query("SELECT origin FROM origins").all() as { origin: string }[])
      : [];

    const metaRows = hasTable(src, "store_meta")
      ? (src
          .query("SELECT k, v FROM store_meta WHERE k != 'fts_seg'")
          .all() as { k: string; v: string }[])
      : [];

    const insertEvent = dst.query(
      "INSERT INTO events(id, session_id, seq, ts, type, backend, body) VALUES(?, ?, ?, ?, ?, ?, ?)",
    );
    const insertSession = dst.query(
      `INSERT INTO sessions(
         session_id, backend, workspace, title, started_at, last_seq, last_ts, mapper, origin, parent_session_id
       ) VALUES(?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
    );
    const insertOrigin = dst.query("INSERT OR IGNORE INTO origins(origin) VALUES(?)");
    const insertMeta = dst.query("INSERT OR REPLACE INTO store_meta(k, v) VALUES(?, ?)");

    const bySession = new Map<
      string,
      { backend: string; minTs: string; maxTs: string; maxSeq: number }
    >();

    dst.transaction(() => {
      for (const row of origins) {
        insertOrigin.run(row.origin);
      }
      for (const row of metaRows) {
        insertMeta.run(row.k, row.v);
      }
      if (eventsQuery) {
        const iter = eventsQuery.iterate(...REBUILDABLE_EVENT_TYPES) as IterableIterator<{
          id: string;
          session_id: string;
          seq: number;
          ts: string;
          type: string;
          backend: string;
          body: string;
        }>;
        for (const ev of iter) {
          insertEvent.run(ev.id, ev.session_id, ev.seq, ev.ts, ev.type, ev.backend, ev.body);
          const agg = bySession.get(ev.session_id);
          if (!agg) {
            bySession.set(ev.session_id, {
              backend: ev.backend,
              minTs: ev.ts,
              maxTs: ev.ts,
              maxSeq: ev.seq,
            });
          } else {
            if (ev.ts < agg.minTs) agg.minTs = ev.ts;
            if (ev.ts > agg.maxTs) agg.maxTs = ev.ts;
            if (ev.seq > agg.maxSeq) agg.maxSeq = ev.seq;
          }
        }
      }
      for (const [sessionId, agg] of bySession) {
        const meta = sessionMeta.get(sessionId);
        insertSession.run(
          sessionId,
          meta?.backend ?? agg.backend,
          meta?.workspace ?? null,
          meta?.title ?? null,
          agg.minTs,
          agg.maxSeq,
          agg.maxTs,
          meta?.origin ?? null,
          meta?.parent_session_id ?? null,
        );
      }
    })();

    dst.close();
    src.close();
    renameSyncWithRetry(tmpPath, targetPath);
    return { path: targetPath };
  } catch (error) {
    try {
      dst.close();
    } catch {
      // ignore
    }
    try {
      src.close();
    } catch {
      // ignore
    }
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    throw error;
  }
}

/**
 * Run one synchronous SQLite maintenance task on its own connection.
 *
 * Opening and closing per task keeps the worker from holding any lock or open
 * WAL read mark while idle, and running inside a Bun Worker keeps heavy
 * operations (`integrity_check`, `VACUUM`) off the HTTP/SSE event loop.
 */
export function executeHousekeepingTask(task: HousekeepingTask): HousekeepingTaskResult {
  if (task.type === "backup") {
    return backupNonRebuildable(task.dbPath, task.targetPath);
  }
  const db = new Database(task.dbPath);
  try {
    db.exec("PRAGMA busy_timeout=5000");
    switch (task.type) {
      case "quick_check":
        return readCheckRows(db, "quick_check");
      case "integrity_check":
        return readCheckRows(db, "integrity_check");
      case "optimize": {
        db.exec("PRAGMA optimize");
        try {
          db.exec("INSERT INTO events_fts(events_fts) VALUES('optimize')");
        } catch {
          // FTS table may be absent on a bare or freshly-initialized file.
        }
        return { ok: true };
      }
      case "checkpoint":
        db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
        return { ok: true };
      case "vacuum":
        db.exec("VACUUM");
        return { ok: true };
      case "stats":
        return {
          page_count: readSingleInt(db, "page_count"),
          freelist_count: readSingleInt(db, "freelist_count"),
          page_size: readSingleInt(db, "page_size"),
        };
    }
  } finally {
    db.close();
  }
}

interface WorkerRequest {
  id: number;
  task: HousekeepingTask;
}

if (typeof Bun !== "undefined" && !Bun.isMainThread && typeof self !== "undefined" && "postMessage" in self) {
  const workerSelf = self as unknown as {
    onmessage: ((event: MessageEvent<WorkerRequest>) => void) | null;
    postMessage: (message: unknown) => void;
  };
  workerSelf.onmessage = (event: MessageEvent<WorkerRequest>) => {
    const { id, task } = event.data;
    try {
      const result = executeHousekeepingTask(task);
      workerSelf.postMessage({ id, ok: true, result });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      workerSelf.postMessage({ id, ok: false, error: message });
    }
  };
}
