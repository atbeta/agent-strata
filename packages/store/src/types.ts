import type { Event, EventInput, EventType } from "@agent-strata/schema";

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
    /** Skip this many matching sessions when reading a limited page. */
    offset?: number;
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
   * Visible root sessions per directory, their latest timestamp, and the
   * directories with none left.
   *
   * The sidebar pages the newest roots, and a directory whose sessions are all
   * older than that page would otherwise look empty. `sessions` is the tally
   * of the roots that page would show — not archived, not deleted, not a
   * child — and `lastTs` is the latest `last_ts` among those roots, so the
   * directory can say how many it holds and keep its recency place without
   * projecting every session. Archived and deleted live on `session.updated`
   * and `session.deleted`; a later update clears a deletion, the same way the
   * projection does when a backend speaks for the session again.
   *
   * `dormant` is a directory whose roots are all archived or deleted. That is
   * not an empty place, and it is not a directory the page merely failed to
   * reach: its sessions live in the archive, or they are gone.
   */
  workspaceTallies(opts?: { exceptOrigins?: readonly string[] }): {
    sessions: Map<string, number>;
    lastTs: Map<string, string>;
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

export interface StoreSchemaInfo {
  /** Stored schema_version after this open (the newer version's number when newerThanSupported). */
  version: number;
  /** Schema version this build writes. */
  supported: number;
  newerThanSupported: boolean;
  /** Filename in backups/ of the full pre-migration snapshot taken during this open, if any. */
  migrationBackup?: string;
}
