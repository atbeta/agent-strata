import type { Database } from "bun:sqlite";
import { parseEvent } from "@agent-strata/schema";
import { ftsMatchQuery, ftsTidySnippet } from "./fts";
import type {
  SessionSearchHit,
  SessionSearchKind,
  SessionSearchOptions,
  SessionSearchPage,
  Store,
} from "./types";

const SEARCH_ASYNC_CHUNK = 2000;
const HIT_RANK = "CASE WHEN e.type='turn.user' THEN 0 WHEN e.type='turn.assistant' THEN 1 ELSE 3 END";

interface SessionScore {
  session_id: string;
  match_count: number;
  class_rank: number;
  fts_rank: number;
}

function searchTypeFilter(kind: SessionSearchKind): string {
  if (kind === "message") return " AND e.type IN ('turn.user','turn.assistant')";
  if (kind === "tool") return " AND e.type IN ('tool.call','tool.result')";
  return "";
}

// Both the async scoring pass and the final page refer to sessions as s.
function searchScope({ workspace, exceptOrigins }: SessionSearchOptions) {
  const filters: string[] = [];
  const params: string[] = [];
  if (workspace !== undefined) {
    filters.push("s.workspace=?");
    params.push(workspace);
  }
  if (exceptOrigins !== undefined && exceptOrigins.length > 0) {
    filters.push(`(s.origin IS NULL OR s.origin NOT IN (${exceptOrigins.map(() => "?").join(",")}))`);
    params.push(...exceptOrigins);
  }
  return { filters, params };
}

// Rank snippets within each session, only for sessions on the requested page.
function pageHits(db: Database, match: string, typeFilter: string, ids: string[]) {
  const hits = new Map<string, SessionSearchHit[]>();
  const hitRows = db
    .query(
      `WITH fts_hits AS (
         SELECT f.session_id AS session_id, f.rank AS fts_rank, e.id AS event_id, e.seq,
           snippet(events_fts,2,'\u0001','\u0002','…',24) AS snip,
           ${HIT_RANK} AS class_rank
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
  return hits;
}

// The sync path scores in a CTE. A chunked search supplies its own TEMP table
// for this call only. Both paths share filtering, ordering and pagination.
function searchPage(
  db: Database,
  query: string,
  { workspace, kind = "all", includeArchived, exceptOrigins, limit = 20, offset = 0 }: SessionSearchOptions = {},
  preparedScoreTable?: string,
): SessionSearchPage {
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
  const typeFilter = searchTypeFilter(kind);
  const scoreCte = content && !preparedScoreTable
    ? `fts_hits AS (
         SELECT f.session_id AS session_id, f.rank AS fts_rank,
           ${HIT_RANK} AS class_rank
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
  const scope = searchScope({ workspace, exceptOrigins });
  where.push(...scope.filters);
  params.push(...scope.params);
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
    .all(...params, take + 1, skip) as {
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
  }[];
  const more = rows.length > take;
  const page = rows.slice(0, take);
  const hits = content && page.some((row) => row.content_count > 0)
    ? pageHits(db, match, typeFilter, page.map((row) => row.session_id))
    : new Map<string, SessionSearchHit[]>();
  const titleKinds = ["exact", "prefix", "contains"] as const;
  return {
    sessions: page.map((row) => {
      const sessionHits = hits.get(row.session_id) ?? [];
      return {
        summary: {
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
        },
        archived: row.archived === 1,
        title_match: row.title_rank === null ? null : titleKinds[row.title_rank] ?? null,
        match_count: row.content_count + (row.title_rank === null ? 0 : 1),
        hits: sessionHits,
        hits_truncated: row.content_count > sessionHits.length,
      };
    }),
    more,
  };
}

export function createSearch(
  db: Database,
  state: { isClosed(): boolean; isReindexing(): boolean },
): Pick<Store, "search" | "searchSessions" | "searchSessionsAsync"> {
  let nextScoreTable = 0;
  function withSearchScores(scores: Iterable<SessionScore>, run: (table: string) => SessionSearchPage) {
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
      return run(table);
    } finally {
      db.exec(`DROP TABLE ${table}`);
    }
  }

  return {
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

    searchSessions(query, opts) {
      return searchPage(db, query, opts);
    },

    async searchSessionsAsync(query, opts = {}) {
      if (opts.signal?.aborted) return { sessions: [], more: false };
      const kind = opts.kind ?? "all";
      const match = ftsMatchQuery(query);
      if (!match) return { sessions: [], more: false };
      if (kind === "title" || state.isReindexing()) return searchPage(db, query, opts);
      const typeFilter = searchTypeFilter(kind);
      const { filters, params } = searchScope(opts);
      const sessionJoin = filters.length ? " JOIN sessions s ON s.session_id=f.session_id" : "";
      const scopeSql = filters.length ? ` AND ${filters.join(" AND ")}` : "";
      const scores = new Map<string, SessionScore>();
      let cursor = 0;
      for (;;) {
        const rows = db
          .query(
            `SELECT f.rowid AS rid, f.session_id AS session_id, f.rank AS fts_rank,
               ${HIT_RANK} AS class_rank
             FROM events_fts f JOIN events e ON e.id=f.event_id${sessionJoin}
             WHERE events_fts MATCH ? AND f.rowid>?${typeFilter}${scopeSql}
             ORDER BY f.rowid LIMIT ?`,
          )
          .all(match, cursor, ...params, SEARCH_ASYNC_CHUNK) as {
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
        if (opts.signal?.aborted || state.isClosed()) return { sessions: [], more: false };
        // A rebuild replaces the FTS table. Finish from its current contents
        // synchronously instead of continuing against a vanished rowid map.
        if (state.isReindexing()) return searchPage(db, query, opts);
      }
      if (opts.signal?.aborted || state.isClosed()) return { sessions: [], more: false };
      return withSearchScores(scores.values(), (table) => searchPage(db, query, opts, table));
    },
  };
}
