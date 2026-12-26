import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readdirSync, renameSync, statSync, statfsSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  EVENT_DATA_CLASS,
  Event,
  EventInput,
  REBUILDABLE_EVENT_TYPES,
  isEphemeralEvent,
  isStreamingSnapshot,
  makeEvent,
  parseEvent,
  type EventType,
} from "@agent-strata/schema";

export interface EventQuery {
  session_id?: string;
  backend?: string;
  types?: string[];
  since?: string;
  until?: string;
  /** cursor over (session_id, seq): only events past this stored sequence */
  after_seq?: number;
  text?: string;
  order?: "asc" | "desc";
  offset?: number;
  limit?: number;
}

export interface SessionSummary {
  session_id: string;
  backend: string;
  workspace: string | null;
  title: string | null;
  started_at: string;
  last_seq: number;
  last_ts: string;
  /** mapping version that produced the session's rebuildable events; null until a rebuild records one */
  mapper: string | null;
  /** the session this was forked or handed off from; roots have none */
  parent_session_id: string | null;
  /** the server the session was recorded from; null for records from before origins were kept */
  origin?: string | null;
}

export interface SearchHit {
  event: Event;
  snippet: string;
}

export type SessionSearchKind = "all" | "title" | "message" | "tool";

export interface SessionSearchHit {
  event_id: string;
  seq: number;
  ts: string;
  type: string;
  turn_id: string | null;
  message_id: string | null;
  call_id: string | null;
  snippet: string;
}

export interface SessionSearchResult {
  summary: SessionSummary;
  archived: boolean;
  title_match: "exact" | "prefix" | "contains" | null;
  match_count: number;
  hits: SessionSearchHit[];
  hits_truncated: boolean;
}

export interface SessionSearchPage {
  sessions: SessionSearchResult[];
  more: boolean;
}

interface SessionScore {
  session_id: string;
  match_count: number;
  class_rank: number;
  fts_rank: number;
}

export interface SessionSearchOptions {
  workspace?: string;
  kind?: SessionSearchKind;
  includeArchived?: boolean;
  exceptOrigins?: readonly string[];
  limit?: number;
  offset?: number;
  signal?: AbortSignal;
}

export interface AppendOptions {
  /** backend connection or embedded generation that produced these events */
  origin?: string;
  /** live evidence may move a session to this origin; a historical sync may not */
  claimOrigin?: boolean;
  /** write only sessions still at these positions */
  ifUnchanged?: Record<string, number>;
}

export interface ReplaceOptions {
  /** the event types the new events stand in for; every other type is kept */
  replaceTypes: EventType[];
  /** recorded on the session so a later mapping change can tell it is stale */
  mapper?: string;
  /** connection reading the rebuild; never displaces an established origin */
  origin?: string;
}

export interface ClassStats {
  events: number;
  bytes: number;
}

export interface StoreStats {
  sessions: number;
  events: number;
  /** Sum of stored event bodies, not the size of the database file. */
  bytes: number;
  fts: number;
  oldest: string | null;
  newest: string | null;
  rebuildable: ClassStats;
  local: ClassStats;
}

export interface SessionClassStats {
  session_id: string;
  rebuildable: number;
  local: number;
  rebuildable_bytes: number;
  local_bytes: number;
}

export interface Store {
  append(inputs: EventInput[], opts?: AppendOptions): Event[];
  /**
   * Swap one session's events of `replaceTypes` for `inputs` in one
   * transaction. Subscribers are not called; the caller announces the rebuild.
   */
  replaceSession(session_id: string, inputs: EventInput[], opts: ReplaceOptions): number;
  read(opts: { session_id: string; after_seq?: number; limit?: number }): Event[];
  query(q: EventQuery): Event[];
  /**
   * Sessions, newest first.
   *
   * `rootsOnly` filters to sessions with no parent *before* the limit applies.
   * Filtering after the fact is not the same query: the sidebar shows roots
   * only, so a page taken without this can be filled entirely by subagent
   * sessions and render as an empty list over a store that is full.
   */
  listSessions(opts?: {
    sessionId?: string;
    limit?: number;
    backend?: string;
    rootsOnly?: boolean;
    workspace?: string;
    /** Only sessions whose latest archive flag is set (and that are not deleted), filtered before the limit. */
    archivedOnly?: boolean;
    /** every descendant of this session (all depths), for a session's child board/prompts */
    descendantsOf?: string;
    /** left out before the limit applies, like `rootsOnly`; no-origin sessions stay */
    exceptOrigins?: readonly string[];
  }): SessionSummary[];
  sessionMapper(session_id: string): string | null;
  /** record the mapping behind a session that has none yet; a recorded one is kept */
  markMapper(session_id: string, mapper: string): void;
  /** Last metadata update, unless the session was subsequently deleted. */
  lastSessionUpdate(sessionId: string): Extract<Event, { type: "session.updated" }> | null;
  /**
   * The backend revision a session's transcript was last imported at, absent
   * until one is recorded. Survives restarts, so a sync can tell "unchanged"
   * without fetching the transcript to find out.
   */
  /**
   * The latest `plan.updated` event stored for one session, if any.
   *
   * Lets a fresh adapter generation seed its plan dedup state from durable
   * history so an unchanged table dedups and a returning plan advances past
   * every prior counter instead of colliding with an older event id.
   */
  lastPlan(session_id: string): { id: string; entries: { content: string; status: string }[] } | null;
  sessionRevision(session_id: string): number | null;
  markRevision(session_id: string, rev: number): void;
  /**
   * Whether the log already holds this backend message.
   *
   * Importers append a tail only when its oldest message is already here.
   * The id is the one the OpenCode mapper writes (`opencode:<message>:turn.user:…`
   * or `opencode:<message>:turn.assistant`), looked up directly so a long
   * transcript is not read to answer it.
   */
  hasMessage(session_id: string, messageId: string): boolean;
  /**
   * The turn a stored message belongs to.
   *
   * A user message is its own turn. An assistant message records the user
   * turn on `turn.assistant`. Absent when the message is not stored.
   */
  messageTurn(session_id: string, messageId: string): string | null;
  lastSeq(session_id: string): number;
  /**
   * Whether the stored projection still says this session is running, and the
   * position that answer was read at.
   *
   * The projection is derived: it replays events in order, and the last one
   * among the three that carry a run's ending decides. Reading it here rather
   * than scanning every event keeps the question cheap enough to ask once per
   * connection for every session the backend reports.
   *
   * `seq` and `ts` come back with it because the caller has to write a
   * correction that survives the store's id dedupe and does not move the
   * session up the list.
   */
  sessionRunning(session_id: string): { running: boolean; seq: number; ts?: string };
  /**
   * Every session the projection still calls running, with where it sits.
   *
   * The same question as `sessionRunning` asked of the whole store at once.
   * A correction at connect time has to act on sessions this process never
   * watched — that is the shape of the failure it exists for — and asking one
   * row at a time meant one query per stored session before the check could
   * even start.
   *
   * `workspace` rides along because the answer it is compared against comes
   * from the backend per directory: the status table is one instance's, and a
   * session belonging to another directory is not in it. Without the grouping
   * key a caller cannot tell "not running" from "asked the wrong instance".
   */
  runningSessions(): {
    session_id: string;
    backend: string;
    seq: number;
    ts?: string;
    workspace?: string;
    /** connection/generation whose live evidence last owned the session */
    origin?: string;
  }[];
  /**
   * Visible root sessions per directory, and the directories with none left.
   *
   * The sidebar pages the newest roots, and a directory whose sessions are all
   * older than that page would otherwise look empty. `sessions` is the tally
   * of the roots that page would show — not archived, not deleted, not a
   * child — so the directory can say how many it holds without projecting
   * every session. Archived and deleted live on `session.updated` and
   * `session.deleted`; a later update clears a deletion, the same way the
   * projection does when a backend speaks for the session again.
   *
   * `dormant` is a directory whose roots are all archived or deleted. That is
   * not an empty place, and it is not a directory the page merely failed to
   * reach: its sessions live in the archive, or they are gone.
   */
  workspaceTallies(opts?: { exceptOrigins?: readonly string[] }): {
    sessions: Map<string, number>;
    dormant: Set<string>;
  };
  search(
    query: string,
    opts?: { session_id?: string; workspace?: string; limit?: number },
  ): SearchHit[];
  searchSessions(
    query: string,
    opts?: SessionSearchOptions,
  ): SessionSearchPage;
  searchSessionsAsync(
    query: string,
    opts?: SessionSearchOptions,
  ): Promise<SessionSearchPage>;
  subscribe(fn: (e: Event) => void): () => void;
  close(): void;

  /** Counts and content bytes, split by what a rebuild can reproduce. */
  stats(): StoreStats;
  /** Per-session split (retained for the standalone database trimming tool). Omit ids to count every session. */
  classCounts(session_ids?: string[]): SessionClassStats[];
  /** Sessions that carry a session.deleted event, however old. */
  deletedSessions(): string[];
  /** Every session of a backend with the server recorded as its owner. */
  sessionOrigins(backend: string): { session_id: string; workspace: string | null; origin: string | null }[];
  /** The server one session was recorded from; null when unknown. */
  sessionOrigin(session_id: string): string | null;
  /** Each recorded origin once, in the order the store first held a session from it — deleting those sessions does not move it. */
  originOrder(): string[];
  /** Remove every event, the session row and its revision marker. */
  deleteSessions(session_ids: string[]): number;
  /**
   * Remove only what an import can rebuild, keeping permissions, questions,
   * status and goals. A session left with no events is removed as a whole.
   * Retained for the standalone database trimming tool (no longer exposed via HTTP).
   */
  deleteRebuildable(session_ids: string[]): number;
  /** A compact copy of the live database. `:memory:` stores can be saved too. */
  backupTo(path: string): void;
  integrityCheck(): string[];
  /** Cheap housekeeping: query planner, FTS index, WAL checkpoint. */
  optimize(): void;
  /**
   * Rewrite the search index with the current segmentation.
   *
   * Called after startup rather than during it: on a large store this takes
   * seconds, and the window must not wait for it.
   *
   * Asynchronous because the work is chunked and yields between chunks: a
   * store of 300k events took 18.6 s to rebuild in one transaction, and a
   * synchronous transaction stops the whole event loop — no request, no
   * stream, no plugin callback — for its entire duration. Deferring the call
   * with `setTimeout` did not help; it moved the start, not the work.
   * Measured at that size, 500-row chunks hold the longest stall to ~31 ms
   * while costing only 0.7 s over the single-transaction version.
   *
   * Cheap and safe to call when there is nothing to do — it checks the marker
   * first. Safe to call twice; the second call awaits the same run.
   */
  reindex(): Promise<void>;
  /** Whether `reindex` still has work, i.e. this store predates the current scheme. */
  reindexPending(): boolean;
  /** True while a `reindex` is running, so search results can say they are partial. */
  reindexing(): boolean;
  /** Rewrites the database file; can take a while on a large store. */
  vacuum(): void;
  /** Monotonic schema version stamp and any migration-backup / downgrade state from this open. */
  schemaInfo?(): StoreSchemaInfo;
}

export const SCHEMA_VERSION = 1;

export interface StoreSchemaInfo {
  /** Stored schema_version after this open (the newer version's number when newerThanSupported). */
  version: number;
  /** Schema version this build writes. */
  supported: number;
  newerThanSupported: boolean;
  /** Filename in backups/ of the full pre-migration snapshot taken during this open, if any. */
  migrationBackup?: string;
}

/** Monotonic store schema version stored in store_meta under `schema_version`. */
function readStoredSchemaVersion(path: string): number | undefined {
  const ro = new Database(path, { readonly: true });
  try {
    // Without busy_timeout a short-lived EXCLUSIVE lock from another connection
    // (e.g. a service still shutting down during a restart) fails this read in
    // milliseconds, long before the main connection's busy_timeout takes effect.
    ro.exec("PRAGMA busy_timeout=5000");
    const hasMeta = ro.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='store_meta'").get();
    if (!hasMeta) return undefined;
    const row = ro.query("SELECT v FROM store_meta WHERE k='schema_version'").get() as { v: string } | null;
    const parsed = row ? Number(row.v) : NaN;
    return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
  } finally {
    ro.close();
  }
}

/**
 * Full-database pre-migration snapshot. Unlike the daily local-only snapshot
 * (which omits rebuildable transcript rows), a schema migration touches every
 * table, so this uses `VACUUM INTO` for a complete copy and publishes it into
 * backups/ only after an integrity_check passes.
 */
/** Free bytes available to this user on the volume holding `dir`, or undefined where statfs cannot tell. */
function availableDiskBytes(dir: string): number | undefined {
  try {
    const s = statfsSync(dir);
    const bytes = Number(s.bavail) * Number(s.bsize);
    return Number.isFinite(bytes) && bytes >= 0 ? bytes : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Checks that a full-database pre-migration snapshot fits on the target volume
 * before `VACUUM INTO` runs. Returns a user-actionable error message when free
 * space is clearly insufficient; `freeBytes === undefined` (statfs unsupported)
 * never blocks a snapshot. `freeBytes` is a parameter so tests can exercise it
 * without filling a real disk.
 */
export function preMigrationSpaceError(freeBytes: number | undefined, sourceBytes: number): string | undefined {
  if (freeBytes === undefined) return undefined;
  // VACUUM INTO writes roughly the main DB size; allow 20% slack plus 32 MiB.
  const needed = Math.ceil(sourceBytes * 1.2) + 32 * 1024 * 1024;
  if (freeBytes >= needed) return undefined;
  const mib = (n: number) => Math.max(1, Math.ceil(n / (1024 * 1024)));
  return `Not enough free disk space for the pre-migration backup: needs about ${mib(needed)} MiB free, but only ${mib(freeBytes)} MiB is available. Free up space on the disk holding the data directory (its backups/ folder) and start the app again.`;
}

function writePreMigrationSnapshot(db: Database, dir: string, sourceBytes: number, now = new Date()): string {
  mkdirSync(dir, { recursive: true });
  // A previous attempt killed mid-VACUUM (for example by an outer startup
  // timeout) can leave orphaned .tmp files that are never listed as backups.
  for (const name of readdirSync(dir)) {
    if (!name.startsWith(".pre-migrate-") || !name.endsWith(".tmp")) continue;
    try {
      unlinkSync(join(dir, name));
    } catch {
      // A leftover temp file we cannot remove is harmless; never block on it.
    }
  }
  const spaceError = preMigrationSpaceError(availableDiskBytes(dir), sourceBytes);
  if (spaceError) throw new Error(spaceError);
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(
    now.getMinutes(),
  )}${pad(now.getSeconds())}`;
  let name = `pre-migrate-${stamp}.db`;
  for (let i = 1; existsSync(join(dir, name)) && i < 1000; i++) name = `pre-migrate-${stamp}-${i}.db`;
  const target = join(dir, name);
  const tmp = join(dir, `.pre-migrate-${process.pid}-${Date.now()}.tmp`);
  try {
    db.exec(`VACUUM INTO '${tmp.replace(/'/g, "''")}'`);
    const check = new Database(tmp, { readonly: true });
    try {
      const rows = check.query("PRAGMA integrity_check").all() as Record<string, unknown>[];
      if (rows.length === 0 || rows.some((row) => String(Object.values(row)[0] ?? "") !== "ok")) {
        throw new Error("pre-migration backup failed integrity_check");
      }
    } finally {
      check.close();
    }
    renameSync(tmp, target);
    return name;
  } catch (error) {
    try {
      unlinkSync(tmp);
    } catch {
      // nothing to clean up
    }
    throw error;
  }
}

function ftsText(e: Event): string {
  const parts: string[] = [];
  const d = e.data as Record<string, unknown>;
  if (Array.isArray(d.content)) {
    for (const b of d.content as { type?: string; text?: string }[]) {
      if ((b.type === "text" || b.type === "thinking") && b.text) parts.push(b.text);
    }
  }
  if (e.type === "tool.call") {
    parts.push(String(d.tool ?? ""), JSON.stringify(d.input ?? {}));
  }
  if (e.type === "tool.result" && typeof d.output === "string") parts.push(d.output);
  return parts.join("\n");
}

/**
 * Letters and digits of the scripts that do not put spaces between words.
 *
 * FTS5's `unicode61` tokenizer splits on word boundaries, and these scripts
 * have none: `全文搜索不支持中文` is one token to it, so a search for `搜索`
 * matches nothing and a search for the whole sentence matches only itself.
 * Splitting each character apart at index time gives the tokenizer the
 * boundaries it expects.
 */
const CJK = "\\u3400-\\u4DBF\\u4E00-\\u9FFF\\uF900-\\uFAFF\\u3040-\\u30FF\\uAC00-\\uD7AF";
const CJK_RE = new RegExp(`[${CJK}]`);
const CJK_RUN_RE = new RegExp(`[${CJK}]+`, "gu");

/** Split CJK characters apart; leave everything else as the tokenizer left it. */
function ftsSegment(text: string): string {
  return text.replace(CJK_RUN_RE, (run) => ` ${Array.from(run).join(" ")} `).replace(/\s+/g, " ").trim();
}

/**
 * The MATCH expression for a search box's contents.
 *
 * Each run is a phrase, which is what keeps a two-character Chinese word from
 * matching the same two characters scattered through a sentence: in the
 * segmented index `中文` is stored as `中 文`, and the phrase `"中 文"`
 * requires them adjacent, where `"中" "文"` would also match `中国文字`.
 * A run of non-CJK text stays one word, so `FTS` and `performance` still match
 * exactly what `unicode61` would have matched before.
 *
 * Everything is quoted, so no input can reach FTS5 as an operator.
 */
function ftsMatchQuery(q: string): string {
  const phrases: string[] = [];
  for (const run of q.match(new RegExp(`[${CJK}]+|[\\p{L}\\p{N}_]+`, "gu")) ?? []) {
    const quoted =
      CJK_RE.test(run) ? Array.from(run).join(" ") : run;
    phrases.push(`"${quoted.replace(/"/g, '""')}"`);
  }
  return phrases.join(" ");
}

/**
 * Undo the spacing segmentation added, for display.
 *
 * A snippet comes back with a space between every two Chinese characters,
 * which is not how the text was written. Removing a space only when both
 * neighbours are CJK (or a highlight bracket around one) leaves the spacing
 * inside English text alone.
 */
function ftsTidySnippet(s: string): string {
  return s.replace(
    new RegExp(`(?<=[${CJK}\\]\\u0002])\\s+(?=[${CJK}\\[\\]\\u0001\\u0002])`, "gu"),
    "",
  );
}

interface Parsed {
  event: EventInput;
  // only an explicit source clock may rewrite an already-stored event
  clock: string | undefined;
}

export function openStore(path: string | ":memory:", opts?: { migrationBackupDir?: string }): Store {
  // SQLite does not create parent directories, so a first run against a fresh
  // ~/.agent-strata fails with SQLITE_CANTOPEN. Create it up front.
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const existedBefore = path !== ":memory:" && existsSync(path);
  const storedVersion = existedBefore ? readStoredSchemaVersion(path) : undefined;
  const newerThanSupported = storedVersion !== undefined && storedVersion > SCHEMA_VERSION;
  const needsSchemaVersionUpgrade = storedVersion === undefined || storedVersion < SCHEMA_VERSION;
  const db = new Database(path === ":memory:" ? ":memory:" : path);
  db.exec("PRAGMA busy_timeout=5000");
  let migrationBackupName: string | undefined;
  // Snapshot a legacy or older-schema file DB before the first DDL below.
  // If the snapshot cannot be written and verified, abort before touching DDL.
  if (
    opts?.migrationBackupDir &&
    existedBefore &&
    needsSchemaVersionUpgrade &&
    !newerThanSupported
  ) {
    const sizeOf = (p: string) => (existsSync(p) ? statSync(p).size : 0);
    const sourceBytes = sizeOf(path) + sizeOf(`${path}-wal`);
    migrationBackupName = writePreMigrationSnapshot(db, opts.migrationBackupDir, sourceBytes);
  }
  // Whether the store has been closed.
  //
  // A write that arrives after the close is dropped, not thrown. The
  // service closes the store while a backend it started may still be
  // finishing a turn, and Bun answers a write on a closed database with an
  // internal RangeError. Inside a detached promise that becomes an
  // unhandled rejection, and an unhandled rejection can take the whole
  // service process down - which leaves the reader with a red "cannot
  // reach the service" page and no way back. The events have nowhere to
  // go anyway: the store is closed and the service is going away.
  let closed = false;
  let closedNotice = false;
  const noteClosed = (what: string) => {
    if (closedNotice) return;
    closedNotice = true;
    console.error(`store is closed; dropped a late ${what}`);
  };
  if (!newerThanSupported) {
    if (path !== ":memory:") db.exec("PRAGMA journal_mode=WAL");
    db.exec(`
    CREATE TABLE IF NOT EXISTS events(
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      ts TEXT NOT NULL,
      type TEXT NOT NULL,
      backend TEXT NOT NULL,
      body TEXT NOT NULL,
      UNIQUE(session_id, seq)
    );
    -- The workspace tally reads only these two types. The session_id index
    -- otherwise walks every event of every root — transcripts included — to
    -- find the few rows that decide archived and deleted. This index holds
    -- just those rows, and IF NOT EXISTS covers a store created before it.
    CREATE INDEX IF NOT EXISTS events_session_flags ON events(session_id, seq)
      WHERE type IN ('session.updated', 'session.deleted');
    CREATE TABLE IF NOT EXISTS sessions(
      session_id TEXT PRIMARY KEY,
      backend TEXT,
      workspace TEXT,
      title TEXT,
      started_at TEXT,
      last_seq INTEGER NOT NULL DEFAULT 0,
      last_ts TEXT,
      mapper TEXT
    );
    CREATE VIRTUAL TABLE IF NOT EXISTS events_fts USING fts5(
      event_id UNINDEXED, session_id UNINDEXED, text
    );
    CREATE TABLE IF NOT EXISTS session_rev(
      session_id TEXT PRIMARY KEY,
      rev REAL NOT NULL
    );
    CREATE TABLE IF NOT EXISTS store_meta(
      k TEXT PRIMARY KEY,
      v TEXT NOT NULL
    );
  `);
    const sessionColumns = db.query("PRAGMA table_info(sessions)").all() as { name: string }[];
    if (!sessionColumns.some((c) => c.name === "mapper")) db.exec("ALTER TABLE sessions ADD COLUMN mapper TEXT");
    if (!sessionColumns.some((c) => c.name === "origin")) db.exec("ALTER TABLE sessions ADD COLUMN origin TEXT");
    // A subagent's session names its parent, and the sidebar shows roots only.
    if (!sessionColumns.some((c) => c.name === "parent_session_id")) {
      db.exec("ALTER TABLE sessions ADD COLUMN parent_session_id TEXT");
    }
  }
  if (!newerThanSupported) {
    // Rows left without any events cannot be opened and would show an empty sidebar row.
    const orphanSessions = db
      .query("SELECT 1 AS ok FROM sessions s WHERE NOT EXISTS (SELECT 1 FROM events e WHERE e.session_id=s.session_id) LIMIT 1")
      .get();
    if (orphanSessions) {
      db.exec("DELETE FROM sessions WHERE NOT EXISTS (SELECT 1 FROM events e WHERE e.session_id=sessions.session_id)");
      db.exec("DELETE FROM session_rev WHERE session_id NOT IN (SELECT session_id FROM sessions)");
    }
    db.exec(
      "CREATE INDEX IF NOT EXISTS sessions_parent ON sessions(parent_session_id) WHERE parent_session_id IS NOT NULL",
    );
    const hadOrigins = db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='origins'").get();
    db.exec("CREATE TABLE IF NOT EXISTS origins(origin TEXT PRIMARY KEY)");
    if (!hadOrigins) {
      db.exec(
        "INSERT OR IGNORE INTO origins(origin) SELECT origin FROM sessions WHERE origin IS NOT NULL GROUP BY origin ORDER BY MIN(rowid)",
      );
    }
  }
  const noteOrigin = (origin: string): void => {
    db.query("INSERT OR IGNORE INTO origins(origin) VALUES(?)").run(origin);
  };

  // The index's segmentation is a property of the rows already written, not of
  // the schema: a store created before the CJK change holds the old single-token
  // Chinese text, and `CREATE TABLE IF NOT EXISTS` leaves it untouched.
  //
  // It cannot be rebuilt here. On a store of 50k events carrying 110 MB of text
  // the rebuild measured 14 s, and this runs before the window is shown — the
  // same shape of freeze that made startup wait on the sync it was supposed to
  // do in the background. So opening marks the work and returns; the caller
  // runs `reindex` when it can (the service does, after it is listening), and
  // until then search keeps answering from the rows already there, which are
  // still correct for everything except Chinese.
  const FTS_TEXT_SEGMENTED = "1";

  /**
   * Rows converted per transaction during a rebuild.
   *
   * This is the knob that decides how long the event loop is held. Measured on
   * a 300k-event store (189 MB): the whole rebuild in one transaction took
   * 18.6 s with the loop stalled throughout; 2000-row chunks took 10.3 s but
   * still stalled up to 458 ms; 500-row chunks took 11.0 s and stalled no more
   * than 31 ms — one frame. Below 500 the total only gets worse (200 rows:
   * 11.9 s, no better stall), because the per-transaction cost stops being
   * amortised.
   *
   * With the empty-table step and the paged read in place (below), the same
   * store rebuilds in 12.9 s with a worst stall of 53 ms.
   */
  const REINDEX_CHUNK = 500;

  /** The rebuild in flight, so a second caller waits instead of starting one. */
  let running: Promise<void> | undefined;
  let preparedScoreTable: string | undefined;
  let nextScoreTable = 0;

  const metaGet = (k: string): string | undefined =>
    (db.query("SELECT v FROM store_meta WHERE k=?").get(k) as { v: string } | null)?.v;
  const metaSet = (k: string, v: string): void => {
    db.query("INSERT INTO store_meta(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").run(k, v);
  };
  // A store with no events has nothing to re-index, so a fresh database is
  // already current. Only an existing one can be behind.
  if (!newerThanSupported && metaGet("fts_seg") === undefined) {
    const anyEvent = db.query("SELECT 1 AS x FROM events LIMIT 1").get();
    if (!anyEvent) metaSet("fts_seg", FTS_TEXT_SEGMENTED);
  }

  // The parent of a subagent was always in the stored events; only the column
  // that holds it is new. On a store that predates the column every session's
  // column is NULL — roots and subagents alike — so the roots-only filter
  // cannot tell them apart: a page comes back full of subagents, the client
  // drops them, and the sidebar renders empty over a store holding hundreds
  // of sessions.
  //
  // Both event types carry it. A session met through one of its messages
  // first is stored with a parent-less `session.started`, and the parent lands
  // on a later `session.updated` — which the projector reads too, so the
  // client drops that session while the column says it is a root. Reading
  // only the started body would leave exactly those children behind.
  //
  // A rebuild would fill the column, but it only runs when the mapper version
  // changed, so without this the column stays NULL for good. Backfill once,
  // from the bodies that are already there. A store that cannot be read this
  // way keeps the column empty and is retried on the next open — the store
  // must open either way.
  const PARENT_BACKFILLED = "1";
  if (!newerThanSupported && metaGet("parent_seg") !== PARENT_BACKFILLED) {
    try {
      db.exec(
        `UPDATE sessions SET parent_session_id = (
           SELECT MAX(json_extract(e.body, '$.data.parent_session_id'))
           FROM events e
           WHERE e.session_id = sessions.session_id
             AND e.type IN ('session.started', 'session.updated'))
         WHERE parent_session_id IS NULL`,
      );
      metaSet("parent_seg", PARENT_BACKFILLED);
    } catch (error) {
      console.error("parent backfill failed:", error);
    }
  }
  if (!newerThanSupported && needsSchemaVersionUpgrade) {
    metaSet("schema_version", String(SCHEMA_VERSION));
  }
  const schemaState: StoreSchemaInfo = {
    version: newerThanSupported ? storedVersion! : SCHEMA_VERSION,
    supported: SCHEMA_VERSION,
    newerThanSupported,
    ...(migrationBackupName ? { migrationBackup: migrationBackupName } : {}),
  };

  const isSqliteBusy = (err: unknown): boolean => {
    if (!err || typeof err !== "object") return false;
    const code = (err as { code?: unknown }).code;
    if (code === "SQLITE_BUSY" || code === "SQLITE_LOCKED") return true;
    const msg = err instanceof Error ? err.message : String(err);
    return /database is locked|SQLITE_BUSY/i.test(msg);
  };

  // A deferred read-to-write upgrade in WAL returns SQLITE_BUSY immediately;
  // taking the write lock up front is what lets busy_timeout do its job.
  // Retry briefly if a background maintenance write briefly outlasts busy_timeout.
  const writeTransaction = <T,>(fn: () => T): (() => T) => () => {
    const run = db.transaction(fn);
    for (let attempt = 0; ; attempt++) {
      try {
        return run.immediate();
      } catch (err) {
        if (attempt >= 1 || !isSqliteBusy(err)) throw err;
        if (typeof Bun !== "undefined" && typeof Bun.sleepSync === "function") {
          Bun.sleepSync(50);
        }
      }
    }
  };

  const listeners = new Set<(e: Event) => void>();

  const notify = (events: Event[]) => {
    for (const e of events)
      for (const fn of listeners) {
        try {
          fn(e);
        } catch (err) {
          console.error("store subscriber error:", err);
        }
      }
  };

  // Ephemeral events — a streaming snapshot, a tool's progress — are for the
  // live overlay, never for the log. Dropping them here rather than at each
  // call site is what makes "the log only holds durable events" true no matter
  // which writer reaches the store.
  const parseAll = (inputs: EventInput[]): Parsed[] =>
    inputs
      .filter((i) => !isStreamingSnapshot(i) && !isEphemeralEvent(i))
      // `clock: false` when the writer supplied no timestamp; otherwise
      // `makeEvent` fills in *now*, and "now" is when the import ran. An
      // import replays a session's whole history at once, so every replayed
      // event would claim the moment of the replay — the ordering of a
      // session list then reflects import order rather than anything that
      // happened in the session.
      .map((i) => ({ event: makeEvent(i, { clock: i.ts !== undefined }), clock: i.ts }));

  /**
   * A stamp for an event whose source carried none.
   *
   * Not the clock. An import replays a session's history in one burst, so the
   * clock would report that every replayed event happened at import time —
   * and the session list orders by it, which turns the sidebar into import
   * order. Subagent sessions import after their roots, so they took the top
   * of the list; the sidebar drops children, and a store with hundreds of
   * sessions showed "no sessions yet".
   *
   * Not the epoch either. Every unstamped event would tie at the bottom,
   * losing the order among them and dropping them below events years older
   * than the session they belong to.
   *
   * The session's own last known time is the closest true statement: this
   * event happened in this session, and everything else we know about the
   * session happened around then. `MAX(ts)` is used rather than `MIN` so a
   * replay continues the session's clock instead of predating its start.
   */
  const unstampedTs = (sessionId: string): string => {
    const row = db
      .query("SELECT MAX(ts) AS t FROM events WHERE session_id=?")
      .get(sessionId) as { t: string | null } | null;
    // A session with nothing stored yet — its very first event, unstamped —
    // has no session time to borrow. Fall back to the store's newest, which
    // keeps it near its contemporaries rather than in 1970.
    const any = row?.t;
    if (any) return any;
    const newest = db.query("SELECT MAX(ts) AS t FROM events").get() as { t: string | null };
    return newest.t ?? "1970-01-01T00:00:00.000Z";
  };

  // Runs inside a caller's transaction.
  const insertAll = (parsed: Parsed[], opts: AppendOptions = {}): { out: Event[]; inserted: Event[] } => {
    const out: Event[] = [];
    const inserted: Event[] = [];
    const positions = new Map<string, number>();
    for (const item of parsed) {
      const input = item.event;
      const expected = opts.ifUnchanged?.[input.session_id];
      if (expected !== undefined) {
        let position = positions.get(input.session_id);
        if (position === undefined) {
          position =
            (db
              .query("SELECT last_seq FROM sessions WHERE session_id=?")
              .get(input.session_id) as { last_seq: number } | null)?.last_seq ?? 0;
          positions.set(input.session_id, position);
        }
        if (position !== expected) continue;
      }
      const existing = db
        .query("SELECT body FROM events WHERE id = ?")
        .get(input.id!) as { body: string } | null;
      if (existing) {
        const stored = parseEvent(JSON.parse(existing.body));
        if (opts.origin !== undefined) {
          db.query("UPDATE sessions SET origin=? WHERE session_id=? AND origin IS NULL").run(
            opts.origin,
            stored.session_id,
          );
          noteOrigin(opts.origin);
        }
        if (item.clock && item.clock !== stored.ts) {
          const next = parseEvent({ ...stored, ts: item.clock });
          db.query("UPDATE events SET ts=?, body=? WHERE id=?").run(
            next.ts,
            JSON.stringify(next),
            next.id,
          );
          db.query(
            `UPDATE sessions SET last_ts=(SELECT MAX(ts) FROM events WHERE session_id=?)
             WHERE session_id=?`,
          ).run(next.session_id, next.session_id);
          out.push(next);
          inserted.push(next);
          continue;
        }
        out.push(stored);
        continue;
      }
      const sessionId = input.session_id;
      const last =
        (db
          .query("SELECT last_seq FROM sessions WHERE session_id = ?")
          .get(sessionId) as { last_seq: number } | null)?.last_seq ?? 0;
      const seq = last + 1;
      // The row needs a timestamp. An event whose source carried none gets one
      // that sorts *below* everything already stored, not the clock: the
      // clock is when this process wrote the row, which during an import is
      // unrelated to when anything in the session happened. Claiming "now"
      // made a fully-replayed session look like the most recent activity.
      const candidate = { ...input, seq, ts: input.ts ?? unstampedTs(input.session_id) };
      const event = parseEvent(candidate); // throws -> rollback
      db.query(
        "INSERT INTO events(id,session_id,seq,ts,type,backend,body) VALUES(?,?,?,?,?,?,?)",
      ).run(
        event.id,
        event.session_id,
        event.seq,
        event.ts,
        event.type,
        event.source.backend,
        JSON.stringify(event),
      );
      if (event.type === "session.started") {
        const d = event.data;
        db.query(
          `INSERT INTO sessions(session_id,backend,workspace,title,started_at,last_seq,last_ts,parent_session_id)
           VALUES(?,?,?,?,?,?,?,?)
           ON CONFLICT(session_id) DO UPDATE SET
             backend=excluded.backend, workspace=excluded.workspace,
             title=COALESCE(excluded.title, sessions.title),
             started_at=MIN(sessions.started_at, excluded.started_at),
             last_seq=MAX(sessions.last_seq, excluded.last_seq),
             last_ts=MAX(sessions.last_ts, excluded.last_ts),
             parent_session_id=COALESCE(excluded.parent_session_id, sessions.parent_session_id)`,
        ).run(
          sessionId,
          event.source.backend,
          d.workspace,
          d.title ?? null,
          event.ts,
          seq,
          event.ts,
          d.parent_session_id ?? null,
        );
      } else {
        db.query(
          `INSERT INTO sessions(session_id,backend,started_at,last_seq,last_ts)
           VALUES(?,?,?,?,?)
           ON CONFLICT(session_id) DO UPDATE SET
             last_seq=MAX(sessions.last_seq, excluded.last_seq),
             last_ts=MAX(sessions.last_ts, excluded.last_ts),
             started_at=MIN(sessions.started_at, excluded.started_at)`,
        ).run(sessionId, event.source.backend, event.ts, seq, event.ts);
        if (event.type === "session.updated") {
          const d = event.data;
          if (d.title !== undefined) {
            db.query("UPDATE sessions SET title=? WHERE session_id=?").run(d.title, sessionId);
          }
          if (d.workspace !== undefined) {
            db.query("UPDATE sessions SET workspace=? WHERE session_id=?").run(d.workspace, sessionId);
          }
          // The started event may have gone out before the parent was known
          // (a session met through one of its messages first).
          if (d.parent_session_id !== undefined) {
            db.query("UPDATE sessions SET parent_session_id=? WHERE session_id=?").run(
              d.parent_session_id,
              sessionId,
            );
          }
        }
      }
      if (opts.origin !== undefined) {
        db.query(
          "UPDATE sessions SET origin=? WHERE session_id=? AND (origin IS NULL OR ?=1)",
        ).run(opts.origin, sessionId, opts.claimOrigin === true ? 1 : 0);
        noteOrigin(opts.origin);
      }
      const text = ftsText(event);
      if (text.trim()) {
        db.query(
          "INSERT INTO events_fts(event_id,session_id,text) VALUES(?,?,?)",
        ).run(event.id, event.session_id, ftsSegment(text));
      }
      out.push(event);
      inserted.push(event);
    }
    return { out, inserted };
  };

  const storedMessageTurn = (session_id: string, messageId: string): string | null => {
    if (!messageId) return null;
    // The user-turn id carries a hash of the text, so it is a range on the
    // primary key rather than one exact id. The end is the same prefix with
    // the final ':' moved to the next character.
    const userStart = `opencode:${messageId}:turn.user:`;
    const userEnd = `opencode:${messageId}:turn.user;`;
    const user = db
      .query("SELECT 1 AS ok FROM events WHERE session_id=? AND id>=? AND id<? LIMIT 1")
      .get(session_id, userStart, userEnd) as { ok: number } | null;
    if (user) return messageId;
    // A stopped or interrupted open message is written under a tag after the
    // plain id, so this is the same primary-key range the user turn uses.
    const assistantStart = `opencode:${messageId}:turn.assistant`;
    const row = db
      .query("SELECT body FROM events WHERE session_id=? AND id>=? AND id<? LIMIT 1")
      .get(session_id, assistantStart, `${assistantStart};`) as { body: string } | null;
    if (!row) return null;
    try {
      const event = parseEvent(JSON.parse(row.body));
      if (event.type === "turn.assistant" && typeof event.data.turn_id === "string") return event.data.turn_id;
    } catch {
      return null;
    }
    return null;
  };

  const SEARCH_ASYNC_CHUNK = 2000;
  const withSearchScores = (scores: readonly SessionScore[], run: () => SessionSearchPage): SessionSearchPage => {
    const table = `search_scores_${nextScoreTable++}`;
    db.exec(`CREATE TEMP TABLE ${table}(
      session_id TEXT PRIMARY KEY, match_count INTEGER NOT NULL, class_rank INTEGER NOT NULL, fts_rank REAL NOT NULL
    )`);
    try {
      // Deferred transaction writes only to the TEMP database and does not take
      // a write lock on the main WAL file.
      db.transaction(() => {
        const insert = db.query(`INSERT INTO ${table}(session_id,match_count,class_rank,fts_rank) VALUES(?,?,?,?)`);
        for (const score of scores) insert.run(score.session_id, score.match_count, score.class_rank, score.fts_rank);
      })();
      const previous = preparedScoreTable;
      preparedScoreTable = table;
      try {
        return run();
      } finally {
        preparedScoreTable = previous;
      }
    } finally {
      db.exec(`DROP TABLE ${table}`);
    }
  };

  const store: Store = {
    append(inputs, opts) {
      if (closed) {
        noteClosed("append");
        return [];
      }
      const parsed = parseAll(inputs);
      const result = writeTransaction(() => insertAll(parsed, opts))();
      notify(result.inserted);
      return result.out;
    },

    replaceSession(session_id, inputs, { replaceTypes, mapper, origin }) {
      if (closed) {
        noteClosed("rebuild");
        return 0;
      }
      for (const i of inputs) {
        if (i.session_id !== session_id) {
          throw new Error(`event for ${i.session_id} in a rebuild of ${session_id}`);
        }
      }
      const parsed = parseAll(inputs);
      const marks = replaceTypes.map(() => "?").join(",");
      return writeTransaction(() => {
        if (replaceTypes.length > 0) {
          db.query(
            `DELETE FROM events_fts WHERE event_id IN
               (SELECT id FROM events WHERE session_id=? AND type IN (${marks}))`,
          ).run(session_id, ...replaceTypes);
          db.query(`DELETE FROM events WHERE session_id=? AND type IN (${marks})`).run(
            session_id,
            ...replaceTypes,
          );
        }
        const { inserted } = insertAll(parsed, { origin });
        db.query(
          `UPDATE sessions SET
             last_ts=(SELECT MAX(ts) FROM events WHERE session_id=?),
             started_at=(SELECT MIN(ts) FROM events WHERE session_id=?)
           WHERE session_id=?`,
        ).run(session_id, session_id, session_id);
        if (mapper !== undefined) {
          db.query("UPDATE sessions SET mapper=? WHERE session_id=?").run(mapper, session_id);
        }
        const remaining = (
          db.query("SELECT COUNT(*) AS n FROM events WHERE session_id=?").get(session_id) as { n: number }
        ).n;
        if (remaining === 0) {
          db.query("DELETE FROM sessions WHERE session_id=?").run(session_id);
          db.query("DELETE FROM session_rev WHERE session_id=?").run(session_id);
        }
        return inserted.length;
      })();
    },

    read({ session_id, after_seq = 0, limit = 500 }) {
      const rows = db
        .query(
          "SELECT body FROM events WHERE session_id=? AND seq>? ORDER BY seq ASC LIMIT ?",
        )
        .all(session_id, after_seq, limit) as { body: string }[];
      return rows.map((r) => parseEvent(JSON.parse(r.body)));
    },

    lastSessionUpdate(sessionId) {
      const row = db.query(
        `SELECT body FROM events WHERE session_id=? AND type IN ('session.updated', 'session.deleted')
         ORDER BY seq DESC LIMIT 1`,
      ).get(sessionId) as { body: string } | null;
      if (!row) return null;
      const event = parseEvent(JSON.parse(row.body));
      return event.type === "session.updated" ? event : null;
    },

    lastPlan(session_id) {
      const row = db
        .query(
          "SELECT id, body FROM events WHERE session_id=? AND type='plan.updated' ORDER BY seq DESC LIMIT 1",
        )
        .get(session_id) as { id: string; body: string } | null;
      if (!row) return null;
      try {
        const parsed = parseEvent(JSON.parse(row.body));
        if (parsed.type !== "plan.updated") return null;
        return { id: row.id, entries: parsed.data.entries };
      } catch {
        return null;
      }
    },

    query(q) {
      const where: string[] = [];
      const params: (string | number)[] = [];
      const useFts = q.text !== undefined && q.text.trim() !== "";
      let sql = useFts
        ? "SELECT e.body FROM events e JOIN events_fts f ON f.event_id = e.id"
        : "SELECT e.body FROM events e";
      if (useFts) {
        const terms = ftsMatchQuery(q.text!);
        if (terms) {
          where.push("events_fts MATCH ?");
          params.push(terms);
        }
      }
      if (q.session_id !== undefined) {
        where.push("e.session_id = ?");
        params.push(q.session_id);
      }
      if (q.backend !== undefined) {
        where.push("e.backend = ?");
        params.push(q.backend);
      }
      if (q.types !== undefined && q.types.length > 0) {
        where.push(`e.type IN (${q.types.map(() => "?").join(",")})`);
        params.push(...q.types);
      }
      if (q.since !== undefined) {
        where.push("e.ts > ?");
        params.push(q.since);
      }
      if (q.until !== undefined) {
        where.push("e.ts <= ?");
        params.push(q.until);
      }
      if (q.after_seq !== undefined) {
        where.push("e.seq > ?");
        params.push(q.after_seq);
      }
      if (where.length > 0) sql += ` WHERE ${where.join(" AND ")}`;
      if (useFts && q.order === undefined) {
        sql += " ORDER BY f.rank";
      } else {
        sql += ` ORDER BY e.session_id ${q.order === "desc" ? "DESC" : "ASC"}, e.seq ${q.order === "desc" ? "DESC" : "ASC"}`;
      }
      const limit = Math.min(q.limit ?? 500, 10_000);
      sql += " LIMIT ?";
      params.push(limit);
      if (q.offset !== undefined && q.offset > 0) {
        sql += " OFFSET ?";
        params.push(q.offset);
      }
      const rows = db.query(sql).all(...params) as { body: string }[];
      return rows.map((r) => parseEvent(JSON.parse(r.body)));
    },

    listSessions({ sessionId, limit, backend, rootsOnly, workspace, archivedOnly, descendantsOf, exceptOrigins } = {}) {
      let sql =
        "SELECT session_id,backend,workspace,title,started_at,last_seq,last_ts,mapper,parent_session_id,origin FROM sessions";
      const where: string[] = [];
      const params: (string | number)[] = [];
      let withClause = "";
      if (descendantsOf !== undefined) {
        withClause = `WITH RECURSIVE descendants(session_id) AS (
          SELECT session_id FROM sessions WHERE parent_session_id=?
          UNION
          SELECT s.session_id FROM sessions s JOIN descendants d ON s.parent_session_id=d.session_id
        ) `;
        params.push(descendantsOf);
        where.push("session_id IN (SELECT session_id FROM descendants)");
      }
      if (sessionId !== undefined) {
        where.push("session_id=?");
        params.push(sessionId);
      }
      if (backend !== undefined) {
        where.push("backend=?");
        params.push(backend);
      }
      if (workspace !== undefined) {
        where.push("workspace=?");
        params.push(workspace);
      }
      if (rootsOnly === true) where.push("parent_session_id IS NULL");
      if (exceptOrigins !== undefined && exceptOrigins.length > 0) {
        where.push(`(origin IS NULL OR origin NOT IN (${exceptOrigins.map(() => "?").join(",")}))`);
        params.push(...exceptOrigins);
      }
      if (where.length > 0) sql += ` WHERE ${where.join(" AND ")}`;
      // Ties are real: an import without clocks gives many sessions the same
      // stamp, and SQLite does not promise an order for tied keys — which
      // makes the page boundary move, so a session can show up on two pages
      // or on none. The insertion order breaks the tie the same way every time.
      sql += " ORDER BY last_ts DESC, rowid DESC";
      if (archivedOnly === true) {
        // Archive flags live in `session.updated` events, not on the row. Read
        // the newest flag per root from the partial index (only these two
        // event types), filter the already-ordered candidates, and only then
        // apply the limit — so an archive older than the page still shows.
        const candidates = db.query(`${withClause}${sql}`).all(...params) as SessionSummary[];
        if (candidates.length === 0) return candidates;
        const wanted = new Set(candidates.map((row) => row.session_id));
        const flags = db
          .query(
            `SELECT session_id, type, json_extract(body,'$.data.archived') AS archived
             FROM events WHERE type IN ('session.updated', 'session.deleted')
             ORDER BY session_id, seq`,
          )
          .all() as { session_id: string; type: string; archived: number | null }[];
        const archived = new Set<string>();
        const deleted = new Set<string>();
        for (const flag of flags) {
          if (!wanted.has(flag.session_id)) continue;
          if (flag.type === "session.deleted") {
            deleted.add(flag.session_id);
            continue;
          }
          deleted.delete(flag.session_id);
          if (flag.archived === 1) archived.add(flag.session_id);
          else if (flag.archived === 0) archived.delete(flag.session_id);
        }
        const archivedRows = candidates.filter((row) => archived.has(row.session_id) && !deleted.has(row.session_id));
        return limit !== undefined ? archivedRows.slice(0, limit) : archivedRows;
      }
      if (limit !== undefined) {
        sql += " LIMIT ?";
        params.push(limit);
      }
      return db.query(`${withClause}${sql}`).all(...params) as SessionSummary[];
    },

    sessionMapper(session_id) {
      const row = db.query("SELECT mapper FROM sessions WHERE session_id=?").get(session_id) as
        | { mapper: string | null }
        | null;
      return row?.mapper ?? null;
    },

    markMapper(session_id, mapper) {
      if (closed) {
        noteClosed("mapper mark");
        return;
      }
      db.query("UPDATE sessions SET mapper=? WHERE session_id=? AND mapper IS NULL").run(mapper, session_id);
    },

    sessionRevision(session_id) {
      const row = db.query("SELECT rev FROM session_rev WHERE session_id=?").get(session_id) as
        | { rev: number }
        | null;
      return row?.rev ?? null;
    },

    markRevision(session_id, rev) {
      if (closed) {
        noteClosed("revision mark");
        return;
      }
      db.query(
        "INSERT INTO session_rev(session_id,rev) VALUES(?,?) ON CONFLICT(session_id) DO UPDATE SET rev=excluded.rev",
      ).run(session_id, rev);
    },

    hasMessage(session_id, messageId) {
      return storedMessageTurn(session_id, messageId) !== null;
    },

    messageTurn(session_id, messageId) {
      return storedMessageTurn(session_id, messageId);
    },

    lastSeq(session_id) {
      const row = db.query("SELECT last_seq FROM sessions WHERE session_id=?").get(session_id) as
        | { last_seq: number }
        | null;
      return row?.last_seq ?? 0;
    },

    sessionRunning(session_id) {
      const head = db.query("SELECT last_seq, last_ts FROM sessions WHERE session_id=?").get(
        session_id,
      ) as { last_seq: number; last_ts: string | null } | null;
      if (!head) return { running: false, seq: 0 };
      // The four event types that decide whether the projection reads as
      // running. `session.started` and `session.updated` do not touch it, and
      // reading only these keeps the answer a single row rather than a replay.
      //
      // The body is parsed here instead of with `json_extract` so the query
      // does not depend on SQLite's JSON1 being compiled in, and one row is
      // cheaper to parse than the alternative of scanning every event.
      const last = db
        .query(
          `SELECT seq, ts, type, body FROM events
           WHERE session_id=? AND type IN ('session.status','session.ended','session.error','session.deleted')
           ORDER BY seq DESC LIMIT 1`,
        )
        .get(session_id) as { seq: number; ts: string; type: string; body: string } | null;
      if (!last) return { running: false, seq: head.last_seq, ts: head.last_ts ?? undefined };
      let state: string | undefined;
      try {
        state = (JSON.parse(last.body) as { data?: { state?: string } }).data?.state;
      } catch {
        // A body this store cannot read says nothing about the run either way.
        return { running: false, seq: head.last_seq, ts: head.last_ts ?? undefined };
      }
      return {
        running: last.type === "session.status" && state !== undefined && state !== "idle",
        seq: head.last_seq,
        ts: head.last_ts ?? undefined,
      };
    },

    runningSessions() {
      // The same answer as `sessionRunning`, asked once for every session.
      //
      // Correlating the last of the four deciding events per session is one
      // pass over the events table with an index on `session_id`, where asking
      // one session at a time was one query each before the caller could even
      // start. The join to `sessions` supplies the position and workspace the
      // correction needs; a session with no deciding event at all is not
      // running and does not appear.
      //
      // Oldest activity first. A caller that can only afford to check some of
      // them — the reconcile names a capped number to the server — wants the
      // ones that have been quiet longest: a mark that has not moved since
      // yesterday is a mark left behind, while a session that moved today may
      // well be running. Newest-first would spend the whole budget on live
      // sessions and never reach the stale ones at all.
      const rows = db
        .query(
          `SELECT e.session_id AS sid, e.type AS type, e.body AS body, s.backend AS backend,
                  s.last_seq AS head_seq, s.last_ts AS head_ts, s.workspace AS workspace, s.origin AS origin
           FROM events e
           JOIN (SELECT session_id, MAX(seq) AS seq FROM events
                 WHERE type IN ('session.status','session.ended','session.error','session.deleted')
                 GROUP BY session_id) last
             ON last.session_id = e.session_id AND last.seq = e.seq
           JOIN sessions s ON s.session_id = e.session_id
           ORDER BY COALESCE(s.last_ts, '') ASC, e.session_id ASC`,
        )
        .all() as {
        sid: string;
        type: string;
        body: string;
        backend: string | null;
        head_seq: number;
        head_ts: string | null;
        workspace: string | null;
        origin: string | null;
      }[];
      const out: {
        session_id: string;
        backend: string;
        seq: number;
        ts?: string;
        workspace?: string;
        origin?: string;
      }[] = [];
      for (const row of rows) {
        // Only a `session.status` that is not `idle` reads as running; an
        // ending of any kind is not. Parsed here rather than with
        // `json_extract`, for the reason `sessionRunning` gives.
        if (row.type !== "session.status") continue;
        let state: string | undefined;
        try {
          state = (JSON.parse(row.body) as { data?: { state?: string } }).data?.state;
        } catch {
          continue;
        }
        if (state === undefined || state === "idle") continue;
        out.push({
          session_id: row.sid,
          backend: row.backend ?? "",
          seq: row.head_seq,
          ts: row.head_ts ?? undefined,
          ...(row.workspace ? { workspace: row.workspace } : {}),
          ...(row.origin ? { origin: row.origin } : {}),
        });
      }
      return out;
    },

    search(query, { session_id, workspace, limit } = {}) {
      const q = ftsMatchQuery(query);
      if (!q) return [];
      let sql = `SELECT e.body, snippet(events_fts,2,'[',']','…',16) AS snip
                 FROM events_fts f JOIN events e ON e.id=f.event_id
                 WHERE events_fts MATCH ?`;
      const params: (string | number)[] = [q];
      if (session_id !== undefined) {
        sql += " AND f.session_id=?";
        params.push(session_id);
      }
      if (workspace !== undefined) {
        sql += " AND f.session_id IN (SELECT session_id FROM sessions WHERE workspace=?)";
        params.push(workspace);
      }
      sql += " ORDER BY f.rank";
      if (limit !== undefined) {
        sql += " LIMIT ?";
        params.push(limit);
      }
      const rows = db.query(sql).all(...params) as { body: string; snip: string }[];
      return rows.map((r) => ({
        event: parseEvent(JSON.parse(r.body)),
        snippet: ftsTidySnippet(r.snip),
      }));
    },

    searchSessions(query, { workspace, kind = "all", includeArchived, exceptOrigins, limit = 20, offset = 0 } = {}) {
      const match = ftsMatchQuery(query);
      if (!match) return { sessions: [], more: false };
      const titleQuery = query.trim().replace(/[\\%_]/g, "\\$&");
      const titleMatch = `CASE
        WHEN lower(s.title)=lower(?) THEN 0
        WHEN lower(s.title) LIKE lower(?) ESCAPE '\\' THEN 1
        WHEN lower(s.title) LIKE lower(?) ESCAPE '\\' THEN 2
        ELSE NULL END`;
      const content = kind !== "title";
      const titles = kind === "all" || kind === "title";
      const typeFilter =
        kind === "message"
          ? " AND e.type IN ('turn.user','turn.assistant')"
          : kind === "tool"
            ? " AND e.type IN ('tool.call','tool.result')"
            : "";
      const scoreCte = content && !preparedScoreTable
        ? `fts_hits AS (
             SELECT f.session_id AS session_id, f.rank AS fts_rank,
               CASE WHEN e.type='turn.user' THEN 0 WHEN e.type='turn.assistant' THEN 1 ELSE 3 END AS class_rank
             FROM events_fts f JOIN events e ON e.id=f.event_id
             WHERE events_fts MATCH ?${typeFilter}
           ),
           session_scores AS (
             SELECT session_id, COUNT(*) AS match_count, MIN(class_rank) AS class_rank, MIN(fts_rank) AS fts_rank
             FROM fts_hits GROUP BY session_id
           ),`
        : "";
      const flagCtes = `flag_events AS (
          SELECT session_id, seq, type, json_extract(body,'$.data.archived') AS archived
          FROM events WHERE type IN ('session.updated','session.deleted')
        ),
        session_flags AS (
          SELECT session_id,
            MAX(CASE WHEN type='session.deleted' THEN seq ELSE 0 END) AS deleted_seq,
            MAX(CASE WHEN type='session.updated' THEN seq ELSE 0 END) AS updated_seq
          FROM flag_events GROUP BY session_id
        ),
        archive_flags AS (
          SELECT f.session_id, f.archived FROM flag_events f
          JOIN (
            SELECT session_id, MAX(seq) AS seq FROM flag_events WHERE archived IS NOT NULL GROUP BY session_id
          ) latest ON latest.session_id=f.session_id AND latest.seq=f.seq
          WHERE f.archived IS NOT NULL
        )`;
      const scoreJoin = content
        ? `LEFT JOIN ${preparedScoreTable ?? "session_scores"} sc ON sc.session_id=s.session_id`
        : "";
      const scoreColumns = content
        ? "COALESCE(sc.match_count,0) AS content_count, sc.class_rank AS class_rank, sc.fts_rank AS fts_rank"
        : "0 AS content_count, NULL AS class_rank, NULL AS fts_rank";
      const params: (string | number)[] = [];
      if (content && !preparedScoreTable) params.push(match);
      if (titles) params.push(query.trim(), `${titleQuery}%`, `%${titleQuery}%`);
      const where: string[] = [
        "COALESCE(fl.deleted_seq,0)<=COALESCE(fl.updated_seq,0)",
      ];
      if (!includeArchived) where.push("COALESCE(af.archived,0)!=1");
      if (workspace !== undefined) {
        where.push("s.workspace=?");
        params.push(workspace);
      }
      if (exceptOrigins !== undefined && exceptOrigins.length > 0) {
        where.push(`(s.origin IS NULL OR s.origin NOT IN (${exceptOrigins.map(() => "?").join(",")}))`);
        params.push(...exceptOrigins);
      }
      const matched = titles
        ? content
          ? "(c.title_rank IS NOT NULL OR c.content_count>0)"
          : "c.title_rank IS NOT NULL"
        : "c.content_count>0";
      const take = Math.max(1, Math.floor(limit));
      const skip = Math.max(0, Math.floor(offset));
      const rows = db
        .query(
          `WITH ${scoreCte} ${flagCtes},
           candidates AS (
             SELECT s.rowid AS session_rowid, s.*, COALESCE(af.archived,0) AS archived,
               ${titles ? titleMatch : "NULL"} AS title_rank, ${scoreColumns}
             FROM sessions s
             ${scoreJoin}
             LEFT JOIN session_flags fl ON fl.session_id=s.session_id
             LEFT JOIN archive_flags af ON af.session_id=s.session_id
             WHERE ${where.join(" AND ")}
           )
           SELECT c.* FROM candidates c
           WHERE ${matched}
           ORDER BY COALESCE(c.title_rank,3), COALESCE(c.class_rank,9), c.fts_rank,
             c.last_ts DESC, c.session_rowid DESC
           LIMIT ? OFFSET ?`,
        )
        .all(...params, take + 1, skip) as ({
        session_rowid: number;
        session_id: string;
        backend: string | null;
        workspace: string | null;
        title: string | null;
        started_at: string | null;
        last_seq: number;
        last_ts: string | null;
        mapper: string | null;
        parent_session_id: string | null;
        origin: string | null;
        archived: number;
        title_rank: number | null;
        content_count: number;
      } & Record<string, unknown>)[];
      const more = rows.length > take;
      const page = rows.slice(0, take);
      const summaries = new Map(
        page.map((row) => [
          row.session_id,
          {
            session_id: row.session_id,
            backend: row.backend ?? "",
            workspace: row.workspace,
            title: row.title,
            started_at: row.started_at ?? "",
            last_seq: row.last_seq,
            last_ts: row.last_ts ?? "",
            mapper: row.mapper,
            parent_session_id: row.parent_session_id,
            origin: row.origin,
          } satisfies SessionSummary,
        ]),
      );
      const hits = new Map<string, SessionSearchHit[]>();
      if (content && page.some((row) => row.content_count > 0)) {
        const ids = page.map((row) => row.session_id);
        const hitRows = db
          .query(
            `WITH fts_hits AS (
               SELECT f.session_id AS session_id, f.rank AS fts_rank, e.id AS event_id, e.seq,
                 snippet(events_fts,2,'\u0001','\u0002','…',24) AS snip,
                 CASE WHEN e.type='turn.user' THEN 0 WHEN e.type='turn.assistant' THEN 1 ELSE 3 END AS class_rank
               FROM events_fts f JOIN events e ON e.id=f.event_id
               WHERE events_fts MATCH ? AND f.session_id IN (${ids.map(() => "?").join(",")})${typeFilter}
             ),
             ranked AS (
               SELECT *, ROW_NUMBER() OVER (
                 PARTITION BY session_id ORDER BY class_rank, fts_rank, seq DESC
               ) AS hit_index
               FROM fts_hits
             )
             SELECT e.id AS event_id, e.session_id AS session_id, e.seq AS seq, e.ts AS ts, e.type AS type,
               json_extract(e.body,'$.data.turn_id') AS turn_id,
               json_extract(e.body,'$.data.msg_id') AS message_id,
               json_extract(e.body,'$.data.call_id') AS call_id,
               r.snip AS snip
             FROM ranked r JOIN events e ON e.id=r.event_id
             WHERE r.hit_index<=100 ORDER BY r.session_id, r.hit_index`,
          )
          .all(match, ...ids) as {
          event_id: string;
          session_id: string;
          seq: number;
          ts: string;
          type: string;
          turn_id: unknown;
          message_id: unknown;
          call_id: unknown;
          snip: string;
        }[];
        for (const row of hitRows) {
          const list = hits.get(row.session_id) ?? [];
          list.push({
            event_id: row.event_id,
            seq: row.seq,
            ts: row.ts,
            type: row.type,
            turn_id: typeof row.turn_id === "string" ? row.turn_id : null,
            message_id: typeof row.message_id === "string" ? row.message_id : null,
            call_id: typeof row.call_id === "string" ? row.call_id : null,
            snippet: ftsTidySnippet(row.snip),
          });
          hits.set(row.session_id, list);
        }
      }
      const titleKinds = ["exact", "prefix", "contains"] as const;
      return {
        sessions: page.map((row) => {
          const sessionHits = hits.get(row.session_id) ?? [];
          return {
            summary: summaries.get(row.session_id)!,
            archived: row.archived === 1,
            title_match: row.title_rank === null ? null : titleKinds[row.title_rank] ?? null,
            match_count: row.content_count + (row.title_rank === null ? 0 : 1),
            hits: sessionHits,
            hits_truncated: row.content_count > sessionHits.length,
          };
        }),
        more,
      };
    },

    async searchSessionsAsync(query, opts = {}) {
      if (opts.signal?.aborted) return { sessions: [], more: false };
      const kind = opts.kind ?? "all";
      const match = ftsMatchQuery(query);
      if (!match) return { sessions: [], more: false };
      if (kind === "title" || running) return store.searchSessions(query, opts);
      const typeFilter =
        kind === "message"
          ? " AND e.type IN ('turn.user','turn.assistant')"
          : kind === "tool"
            ? " AND e.type IN ('tool.call','tool.result')"
            : "";
      const hasWorkspace = opts.workspace !== undefined;
      const hasExcept = opts.exceptOrigins !== undefined && opts.exceptOrigins.length > 0;
      const sessionJoin = hasWorkspace || hasExcept ? " JOIN sessions s ON s.session_id=f.session_id" : "";
      const scopeFilters: string[] = [];
      const scopeParams: string[] = [];
      if (hasWorkspace) {
        scopeFilters.push("s.workspace=?");
        scopeParams.push(opts.workspace!);
      }
      if (hasExcept) {
        scopeFilters.push(`(s.origin IS NULL OR s.origin NOT IN (${opts.exceptOrigins!.map(() => "?").join(",")}))`);
        scopeParams.push(...opts.exceptOrigins!);
      }
      const scopeSql = scopeFilters.length ? ` AND ${scopeFilters.join(" AND ")}` : "";
      const scores = new Map<string, SessionScore>();
      let cursor = 0;
      for (;;) {
        const rows = db
          .query(
            `SELECT f.rowid AS rid, f.session_id AS session_id, f.rank AS fts_rank,
               CASE WHEN e.type='turn.user' THEN 0 WHEN e.type='turn.assistant' THEN 1 ELSE 3 END AS class_rank
             FROM events_fts f JOIN events e ON e.id=f.event_id${sessionJoin}
             WHERE events_fts MATCH ? AND f.rowid>?${typeFilter}${scopeSql}
             ORDER BY f.rowid LIMIT ?`,
          )
          .all(match, cursor, ...scopeParams, SEARCH_ASYNC_CHUNK) as {
          rid: number;
          session_id: string;
          fts_rank: number;
          class_rank: number;
        }[];
        for (const row of rows) {
          const score = scores.get(row.session_id) ?? {
            session_id: row.session_id,
            match_count: 0,
            class_rank: row.class_rank,
            fts_rank: row.fts_rank,
          };
          score.match_count++;
          score.class_rank = Math.min(score.class_rank, row.class_rank);
          score.fts_rank = Math.min(score.fts_rank, row.fts_rank);
          scores.set(row.session_id, score);
        }
        if (rows.length < SEARCH_ASYNC_CHUNK) break;
        cursor = rows[rows.length - 1]!.rid;
        await Bun.sleep(0);
        if (opts.signal?.aborted || closed) return { sessions: [], more: false };
        // A rebuild replaces the FTS table. Finish from its current contents
        // synchronously instead of continuing against a vanished rowid map.
        if (running) return store.searchSessions(query, opts);
      }
      if (opts.signal?.aborted || closed) return { sessions: [], more: false };
      return withSearchScores([...scores.values()], () => store.searchSessions(query, opts));
    },

    stats() {
      const totals = db
        .query(
          "SELECT COUNT(*) AS events, COALESCE(SUM(length(body)),0) AS bytes, MIN(ts) AS oldest, MAX(ts) AS newest FROM events",
        )
        .get() as { events: number; bytes: number; oldest: string | null; newest: string | null };
      const sessions = (
        db.query("SELECT COUNT(*) AS n FROM sessions").get() as { n: number }
      ).n;
      const fts = (db.query("SELECT COUNT(*) AS n FROM events_fts").get() as { n: number }).n;
      const byType = db
        .query(
          "SELECT type, COUNT(*) AS events, COALESCE(SUM(length(body)),0) AS bytes FROM events GROUP BY type",
        )
        .all() as { type: EventType; events: number; bytes: number }[];
      const rebuildable: ClassStats = { events: 0, bytes: 0 };
      const local: ClassStats = { events: 0, bytes: 0 };
      for (const row of byType) {
        const bucket = EVENT_DATA_CLASS[row.type] === "local" ? local : rebuildable;
        bucket.events += row.events;
        bucket.bytes += row.bytes;
      }
      return { ...totals, sessions, fts, rebuildable, local };
    },

    classCounts(session_ids) {
      const useFilter = session_ids !== undefined && session_ids.length > 0;
      const marks = useFilter ? session_ids.map(() => "?").join(",") : "";
      const rows = db
        .query(
          `SELECT session_id, type, COUNT(*) AS events, COALESCE(SUM(length(body)),0) AS bytes
             FROM events${useFilter ? ` WHERE session_id IN (${marks})` : ""}
             GROUP BY session_id, type`,
        )
        .all(...(useFilter ? session_ids : [])) as {
        session_id: string;
        type: EventType;
        events: number;
        bytes: number;
      }[];
      const out = new Map<string, SessionClassStats>();
      if (session_ids) {
        for (const id of session_ids) {
          out.set(id, {
            session_id: id,
            rebuildable: 0,
            local: 0,
            rebuildable_bytes: 0,
            local_bytes: 0,
          });
        }
      }
      for (const row of rows) {
        const entry = out.get(row.session_id) ?? {
          session_id: row.session_id,
          rebuildable: 0,
          local: 0,
          rebuildable_bytes: 0,
          local_bytes: 0,
        };
        if (EVENT_DATA_CLASS[row.type] === "local") {
          entry.local += row.events;
          entry.local_bytes += row.bytes;
        } else {
          entry.rebuildable += row.events;
          entry.rebuildable_bytes += row.bytes;
        }
        out.set(row.session_id, entry);
      }
      return [...out.values()].sort((a, b) => a.session_id.localeCompare(b.session_id));
    },

    workspaceTallies({ exceptOrigins } = {}) {
      let sql = `SELECT session_id, workspace FROM sessions
        WHERE parent_session_id IS NULL
          AND workspace IS NOT NULL
          AND workspace != ''
          AND workspace != 'unknown'
          AND workspace != 'no workspace'`;
      const params: string[] = [];
      if (exceptOrigins !== undefined && exceptOrigins.length > 0) {
        sql += ` AND (origin IS NULL OR origin NOT IN (${exceptOrigins.map(() => "?").join(",")}))`;
        params.push(...exceptOrigins);
      }
      const roots = db.query(sql).all(...params) as { session_id: string; workspace: string }[];
      const sessions = new Map<string, number>();
      const dormant = new Set<string>();
      if (roots.length === 0) return { sessions, dormant };
      const rootIds = new Set(roots.map((root) => root.session_id));
      // The partial index holds only these two types, so this does not read
      // transcripts. Root-hood is applied here: putting the session list in
      // the SQL made the planner walk every event of each root instead.
      const flags = db
        .query(
          `SELECT session_id, type, body FROM events
           WHERE type IN ('session.updated', 'session.deleted')
           ORDER BY session_id, seq`,
        )
        .all() as { session_id: string; type: string; body: string }[];
      const archived = new Set<string>();
      const deleted = new Set<string>();
      for (const row of flags) {
        if (!rootIds.has(row.session_id)) continue;
        if (row.type === "session.deleted") {
          deleted.add(row.session_id);
          continue;
        }
        // A later update is the backend answering for the session again.
        deleted.delete(row.session_id);
        let data: { archived?: unknown } | undefined;
        try {
          data = (JSON.parse(row.body) as { data?: { archived?: unknown } }).data;
        } catch {
          continue;
        }
        if (data?.archived === true) archived.add(row.session_id);
        else if (data?.archived === false) archived.delete(row.session_id);
      }
      const hidden = new Set<string>();
      for (const root of roots) {
        if (deleted.has(root.session_id) || archived.has(root.session_id)) {
          hidden.add(root.workspace);
          continue;
        }
        sessions.set(root.workspace, (sessions.get(root.workspace) ?? 0) + 1);
      }
      // One live root keeps the directory. Dormant is what has nothing left to show.
      for (const workspace of hidden) if (!sessions.has(workspace)) dormant.add(workspace);
      return { sessions, dormant };
    },

    deletedSessions() {
      const rows = db
        .query("SELECT DISTINCT session_id FROM events WHERE type='session.deleted'")
        .all() as { session_id: string }[];
      return rows.map((r) => r.session_id);
    },

    sessionOrigins(backend) {
      return db
        .query("SELECT session_id, workspace, origin FROM sessions WHERE backend=?")
        .all(backend) as { session_id: string; workspace: string | null; origin: string | null }[];
    },

    sessionOrigin(session_id) {
      return (
        (db.query("SELECT origin FROM sessions WHERE session_id=?").get(session_id) as { origin: string | null } | null)
          ?.origin ?? null
      );
    },

    originOrder() {
      const rows = db.query("SELECT origin FROM origins ORDER BY rowid").all() as { origin: string }[];
      return rows.map((r) => r.origin);
    },

    deleteSessions(session_ids) {
      if (session_ids.length === 0) return 0;
      return writeTransaction(() => {
        let deleted = 0;
        for (const id of session_ids) {
          deleted += (
            db.query("SELECT COUNT(*) AS n FROM events WHERE session_id=?").get(id) as {
              n: number;
            }
          ).n;
          db.query("DELETE FROM events_fts WHERE session_id=?").run(id);
          db.query("DELETE FROM events WHERE session_id=?").run(id);
          db.query("DELETE FROM sessions WHERE session_id=?").run(id);
          db.query("DELETE FROM session_rev WHERE session_id=?").run(id);
        }
        return deleted;
      })();
    },

    deleteRebuildable(session_ids) {
      if (session_ids.length === 0) return 0;
      const marks = REBUILDABLE_EVENT_TYPES.map(() => "?").join(",");
      return writeTransaction(() => {
        let deleted = 0;
        for (const id of session_ids) {
          const before = (
            db.query("SELECT COUNT(*) AS n FROM events WHERE session_id=?").get(id) as {
              n: number;
            }
          ).n;
          db.query(
            `DELETE FROM events_fts WHERE event_id IN
               (SELECT id FROM events WHERE session_id=? AND type IN (${marks}))`,
          ).run(id, ...REBUILDABLE_EVENT_TYPES);
          db.query(`DELETE FROM events WHERE session_id=? AND type IN (${marks})`).run(
            id,
            ...REBUILDABLE_EVENT_TYPES,
          );
          const left = (
            db.query("SELECT COUNT(*) AS n FROM events WHERE session_id=?").get(id) as {
              n: number;
            }
          ).n;
          deleted += before - left;
          if (left === 0) {
            db.query("DELETE FROM sessions WHERE session_id=?").run(id);
            db.query("DELETE FROM session_rev WHERE session_id=?").run(id);
          } else {
            // The transcript is gone, so the next sync has to rebuild it; the
            // local-only facts keep the session and its title.
            db.query(
              `UPDATE sessions SET
                 last_seq=COALESCE((SELECT MAX(seq) FROM events WHERE session_id=?), 0),
                 last_ts=(SELECT MAX(ts) FROM events WHERE session_id=?),
                 started_at=(SELECT MIN(ts) FROM events WHERE session_id=?),
                 mapper=NULL
               WHERE session_id=?`,
            ).run(id, id, id, id);
            db.query("DELETE FROM session_rev WHERE session_id=?").run(id);
          }
        }
        return deleted;
      })();
    },

    backupTo(path) {
      if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
      const escaped = path.replace(/'/g, "''");
      db.exec(`VACUUM INTO '${escaped}'`);
    },

    integrityCheck() {
      const rows = db.query("PRAGMA integrity_check").all() as Record<string, unknown>[];
      return rows.map((row) => String(Object.values(row)[0] ?? "")).filter(Boolean);
    },

    reindexPending() {
      return !newerThanSupported && metaGet("fts_seg") !== FTS_TEXT_SEGMENTED;
    },

    reindexing() {
      return running !== undefined;
    },

    schemaInfo() {
      return { ...schemaState };
    },

    reindex() {
      if (newerThanSupported) return Promise.resolve();
      // Two callers must not rebuild at once. A second call joins the run in
      // flight instead of starting a second one — the second would begin by
      // deleting the rows the first is filling.
      if (running) return running;
      if (!this.reindexPending()) return Promise.resolve();

      const run = (async () => {
        try {
          // The rows this run indexes are the ones that exist now. An event
          // written while the rebuild runs is indexed by the write path — it
          // inserts into the table this run recreates — so this run must not
          // index it again, or the event would be found twice. The snapshot
          // and the table swap sit together with no await between them, so no
          // write can land in between and be lost with the old table.
          const maxRowid =
            (db.query("SELECT MAX(rowid) AS r FROM events").get() as { r: number | null }).r ?? 0;

          // Emptied by dropping the table, not by deleting its rows. Deleting
          // 300k FTS rows is a per-row unindex and measured 4.2 s of held
          // event loop — the single worst stall in the rebuild, and one no
          // amount of chunking can help, because it is one statement. Dropping
          // and recreating the virtual table is 38 ms and produces the same
          // empty index.
          db.exec("DROP TABLE IF EXISTS events_fts");
          db.exec(
            "CREATE VIRTUAL TABLE events_fts USING fts5(event_id UNINDEXED, session_id UNINDEXED, text)",
          );

          // Paged by `rowid`, never by `seq`: `seq` is per session, so a cursor
          // on it silently skips rows (measured: 300k rows reduced to 75k
          // indexed). `rowid` is the table's own insertion order.
          let cursor = 0;
          for (;;) {
            const chunk = db
              .query(
                "SELECT rowid AS rid, id, session_id, body FROM events WHERE rowid > ? AND rowid <= ? ORDER BY rowid LIMIT ?",
              )
              .all(cursor, maxRowid, REINDEX_CHUNK) as {
              rid: number;
              id: string;
              session_id: string;
              body: string;
            }[];
            if (chunk.length === 0) break;

            writeTransaction(() => {
              const ins = db.query(
                "INSERT INTO events_fts(event_id,session_id,text) VALUES(?,?,?)",
              );
              for (const row of chunk) {
                let event: Event;
                try {
                  event = parseEvent(JSON.parse(row.body));
                } catch {
                  continue;
                }
                const text = ftsText(event);
                if (text.trim()) ins.run(row.id, row.session_id, ftsSegment(text));
              }
            })();
            cursor = chunk[chunk.length - 1]!.rid;

            // The yield is the point of the chunking: without it this loop is
            // one long synchronous run and the service answers nothing until
            // it ends. `sleep(0)` releases the loop for whatever is waiting —
            // an HTTP request, a stream frame — then resumes.
            await Bun.sleep(0);
          }

          // Written last, and only on success. A run killed halfway leaves the
          // marker absent, so the next open asks for the work again rather
          // than accepting a half-filled index as current.
          metaSet("fts_seg", FTS_TEXT_SEGMENTED);

          // Merging the b-tree fragments is worth a second on a large store.
          // The index is correct and usable before this — only slower to
          // search — so a failure here must not fail the rebuild.
          try {
            db.exec("INSERT INTO events_fts(events_fts) VALUES('optimize')");
          } catch (error) {
            console.error("search index optimize failed:", error);
          }
        } finally {
          running = undefined;
        }
      })();
      running = run;
      return run;
    },

    optimize() {
      db.exec("PRAGMA optimize");
      db.exec("INSERT INTO events_fts(events_fts) VALUES('optimize')");
      if (path !== ":memory:") {
        try {
          db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
        } catch {
          // No WAL, or a reader holding it open. Housekeeping is best-effort.
        }
      }
    },

    vacuum() {
      db.exec("VACUUM");
    },

    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },

    close() {
      closed = true;
      if (path !== ":memory:") {
        try {
          db.exec("PRAGMA optimize");
        } catch {
          // Best-effort query planner stats on clean shutdown.
        }
      }
      db.close();
    },
  };
  return store;
}
