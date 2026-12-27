import type { Event, OpencodeClient, Session } from "@opencode-ai/sdk/v2";
import type { EventInput } from "@agent-strata/schema";
import {
  OPENCODE_MAPPER_VERSION,
  OPENCODE_REBUILT_TYPES,
  rebuildEvents,
  snapshotEvents,
  type SnapshotMessage,
} from "./map";
import type { OpencodeSyncGuard, Sink } from "./types";

/**
 * User turns the live bus held because the backend's record did not have them
 * yet. A rebuild deletes every `turn.user` and writes the record back; these
 * rows go with that write until the record includes the same turn id. A turn
 * that is not marked was the backend's own, and a revert still removes it.
 *
 * One held turn is not waiting for the record — it is gone. A message the
 * reader took back out of the inbox never reached the agent, so the record
 * will never include it, and keeping it here would bring a cancelled message
 * back on the next rebuild.
 */
export function withHeldUserTurns(fresh: readonly EventInput[], prior: readonly EventInput[]): EventInput[] {
  const present = new Set<string>();
  for (const event of fresh) {
    if (event.type === "turn.user") present.add(event.data.turn_id);
  }
  const removed = new Set<string>();
  for (const event of prior) {
    if (event.type === "message.removed") removed.add(event.data.message_id);
  }
  const kept = prior.filter(
    (event) =>
      event.type === "turn.user" &&
      event.data.held === true &&
      !present.has(event.data.turn_id) &&
      !removed.has(event.data.turn_id),
  );
  return kept.length === 0 ? [...fresh] : [...fresh, ...kept];
}

/**
 * Roots asked for in one list call. A short page is the end of the directory.
 *
 * Eighty is what a sync used to stop at. It stays the page size: a directory
 * under it costs the one request it always did.
 */
export const ROOT_PAGE = 80;

/**
 * Further pages a full page may open, per directory.
 *
 * Twenty more is 1,600 older roots on top of the first 80. Past that, one
 * sync would start walking every child's tree, and the cap is the point
 * where that stops being a fallback and becomes the whole history.
 */
export const ROOT_FURTHER_PAGES = 20;

function updatedAt(info: { time?: { updated?: number; created?: number } }): number | undefined {
  const t = info.time?.updated ?? info.time?.created;
  return typeof t === "number" ? t : undefined;
}

/** The fields a tail proof reads. The parts ride along untouched. */
interface TailInfo {
  id: string;
  role: string;
  time?: { created?: number };
  parentID?: string;
}

/**
 * One stored message, plus the parent the mapper needs when the page itself
 * does not name it. v1 carries `parentID` on the message. v2 does not: the
 * client recovers it by walking the page, and a tail can start after the user
 * message that owns the first assistant.
 */
export interface TranscriptMessage extends SnapshotMessage {
  info: SnapshotMessage["info"] & { parentID?: string };
}

/**
 * How many recent messages an incremental read asks for.
 *
 * A transcript can be tens of megabytes — one session of 19k parts is 65MB
 * — and the server serializes that whole body on its one thread, so every
 * other request waits behind it. The tail is where an update is. It is
 * appended only when `transcriptTail` can prove it overlaps the messages
 * already stored. Anything else is read in full and replaces the session,
 * so a gap is never inserted after the tail.
 *
 * Fifty reaches back past a busy run: at twenty, a session that added more
 * than a page's worth of messages between two syncs could not prove the
 * overlap and paid for a full read and a replace instead.
 */
export const SYNC_TAIL_MESSAGES = 50;

/**
 * Whether a limited page may be appended.
 *
 * A page shorter than `limit` is the whole session. A full page is only the
 * tail when its oldest message is already stored — the page then overlaps the
 * prefix the store holds, and the messages past that prefix are a suffix.
 * Anything that cannot prove the overlap writes nothing: the caller reads
 * the whole session and replaces it, because appending the missing middle
 * later would put those messages after the tail.
 *
 * The session's updated stamp is deliberately not part of the proof. It moves
 * when a streamed part or a title changes without any message being added,
 * and refusing on it would make every such sync a full read and a
 * whole-session replace.
 */
export function transcriptTail<T extends { info: TailInfo }>(
  messages: readonly T[],
  limit: number,
  known: (messageId: string) => boolean,
  turnOf?: (messageId: string) => string | undefined,
): { accept: true; messages: T[] } | { accept: false } {
  if (messages.length < limit) return { accept: true, messages: orderTranscript(messages) };
  if (!messages.every((message) => message.info.id !== "" && typeof message.info.time?.created === "number")) {
    return { accept: false };
  }
  const ordered = orderTranscript(messages);
  const oldest = ordered[0];
  if (!oldest || !known(oldest.info.id)) return { accept: false };
  const attributed = attributeParents(ordered, known, turnOf);
  if (!attributed) return { accept: false };
  return { accept: true, messages: attributed };
}

/** Chronological order when every message is stamped. Otherwise the server's order stands. */
function orderTranscript<T extends { info: TailInfo }>(messages: readonly T[]): T[] {
  const copy = [...messages];
  if (!copy.every((message) => typeof message.info.time?.created === "number")) return copy;
  return copy.sort((a, b) => (a.info.time?.created ?? 0) - (b.info.time?.created ?? 0));
}

/**
 * Fill in a parent the page did not name.
 *
 * A new assistant with no parent in the page and none remembered for it would
 * be stored on a turn of its own. A message the store already holds can keep
 * the row it has — a repeat of its id does not overwrite that row — so only
 * a new one with nowhere to go refuses the page.
 */
function attributeParents<T extends { info: TailInfo }>(
  messages: readonly T[],
  known: (messageId: string) => boolean,
  turnOf?: (messageId: string) => string | undefined,
): T[] | undefined {
  let parent: string | undefined;
  const out: T[] = [];
  for (const message of messages) {
    if (message.info.role === "user") {
      parent = message.info.id;
      out.push(message);
      continue;
    }
    if (message.info.parentID) {
      parent = message.info.parentID;
      out.push(message);
      continue;
    }
    if (!parent) {
      const stored = turnOf?.(message.info.id);
      if (stored) parent = stored;
      else if (known(message.info.id)) {
        out.push(message);
        continue;
      } else {
        return undefined;
      }
    }
    out.push({ ...message, info: { ...message.info, parentID: parent } });
  }
  return out;
}

/** The oldest update time on a page. The next page asks for sessions strictly before it. */
function oldestUpdated(rows: { time?: { updated?: number; created?: number } }[]): number | undefined {
  let cursor: number | undefined;
  for (const row of rows) {
    const t = updatedAt(row);
    if (t === undefined) continue;
    if (cursor === undefined || t < cursor) cursor = t;
  }
  return cursor;
}

/**
 * Every root session in one directory, newest first, past the first page
 * when that page comes back full.
 *
 * All pages come from the experimental list: its `cursor` selects sessions
 * updated strictly before that value, and a cursor always belongs to the same
 * collection that produced it. A further page that fails, or a server that
 * repeats the page it was just given, leaves the roots already collected — a
 * directory over the page size must not fail the sync, and must not spin.
 *
 * Archived roots are included on every page so an old archived session remains
 * reachable from the archive fold.
 */
export async function listRootSessions(
  client: OpencodeClient,
  directory: string | undefined,
): Promise<Session[]> {
  const list = (cursor?: number) =>
    client.experimental.session.list({
      directory,
      roots: true,
      limit: ROOT_PAGE,
      cursor,
      archived: true,
    });
  const first = await list();
  const roots: Session[] = (first.data ?? []).filter((row) => !!row?.id);
  if (roots.length < ROOT_PAGE) return roots;
  let cursor = oldestUpdated(roots);
  if (cursor === undefined) return roots;
  const seen = new Set(roots.map((row) => row.id));
  for (let page = 0; page < ROOT_FURTHER_PAGES; page++) {
    let more;
    try {
      more = await list(cursor);
    } catch (err) {
      console.error(`opencode session list page failed for ${directory ?? "(default)"}:`, err);
      return roots;
    }
    const batch = (more.data ?? []).filter((row) => !!row?.id);
    let added = 0;
    for (const info of batch) {
      if (seen.has(info.id)) continue;
      seen.add(info.id);
      roots.push(info);
      added += 1;
    }
    if (batch.length < ROOT_PAGE || added === 0) return roots;
    const next = oldestUpdated(batch);
    if (next === undefined || next >= cursor) return roots;
    cursor = next;
  }
  console.error(
    `opencode session list capped at ${roots.length} roots for ${directory ?? "(default)"}`,
  );
  return roots;
}

/**
 * A full import. One snapshot is one append, and the write for the next session
 * waits until the event loop has had a turn.
 */

export function createSessionImport(args: {
  client: OpencodeClient;
  directory?: string;
  sink: Sink;
  ingestor: {
    handle: (evt: Event, source?: "live" | "history") => void;
    handleBatch: (events: Event[]) => void;
  };
  /**
   * The live stream is writing this session as it runs. A sync rereading it
   * would fetch the whole transcript on every pass only to find events the
   * stream already stored; it is imported once it stops instead.
   */
  following?: (sessionID: string) => boolean;
  /**
   * The live stream has written this session since it was last imported, so
   * the store already shows what the server has. Its import only settles the
   * final clocks and the todo table, and does not hold the reader's list.
   */
  carried?: (sessionID: string) => boolean;
  /** the session was just imported; what the stream carried is settled */
  settled?: (sessionID: string) => void;
  /**
   * Decide whether a fetched todo table should be recorded. Used to keep an
   * aborted session's stale server-side todo table from resurrecting the plan
   * strip on a later sync.
   */
  acceptImportedTodos?: (sessionID: string, todos: { content: string; status: string }[]) => boolean;
  /** Monotonic generation of metadata writes so a slow crawl never rolls back a newer write. */
  metaWriteGen?: () => number;
  metaWrittenAt?: (sessionID: string) => number;
}) {
  const { client, ingestor } = args;
  const opts = { directory: args.directory, sink: args.sink };

  const importedRevision = new Map<string, number>();
  /** In-memory first, then what the store recorded on an earlier run. */
  const knownRevision = (sessionID: string) =>
    importedRevision.get(sessionID) ?? opts.sink.sessionRevision?.(`opencode:${sessionID}`) ?? undefined;
  const noteRevision = (sessionID: string, rev: number) => {
    importedRevision.set(sessionID, rev);
    opts.sink.markRevision?.(`opencode:${sessionID}`, rev);
    args.settled?.(sessionID);
  };
  const sessionInfo = async (sessionID: string, directory?: string): Promise<Session> => {
    const sess = await client.session.get({ sessionID, directory: directory ?? opts.directory });
    if (!sess.data) throw new Error(`session ${sessionID} not found`);
    return sess.data;
  };
  const readSession = async (sessionID: string, directory?: string): Promise<Event[]> => {
    const snapGen = args.metaWriteGen?.() ?? 0;
    let info = await sessionInfo(sessionID, directory);
    const msgs = await client.session.messages({ sessionID, directory: directory ?? opts.directory });
    // If a local archive/rename/revert landed while messages were being read,
    // re-fetch the small session doc so replaceSession does not commit stale metadata.
    if ((args.metaWrittenAt?.(sessionID) ?? 0) > snapGen) {
      info = await sessionInfo(sessionID, directory);
    }
    return snapshotEvents(sessionID, info, msgs.data ?? []);
  };
  const commitSnapshot = async (sessionID: string, events: Event[], mode: "append" | "replace"): Promise<number> => {
    if (mode === "append" || !opts.sink.replaceSession) {
      ingestor.handleBatch(events);
      return events.length;
    }
    const fresh = rebuildEvents(
      events,
      opts.directory,
      opts.sink.spillAttachment?.bind(opts.sink),
    );
    const prior = opts.sink.readEvents?.(`opencode:${sessionID}`) ?? [];
    const rebuilt = withHeldUserTurns(fresh, prior);
    await opts.sink.replaceSession(`opencode:${sessionID}`, rebuilt, {
      replaceTypes: OPENCODE_REBUILT_TYPES,
      mapper: OPENCODE_MAPPER_VERSION,
    });
    return rebuilt.length;
  };
  const fetchSnapshot = async (
    sessionID: string,
    directory?: string,
    options: { force?: boolean } = {},
  ): Promise<{ updated: number; events: Event[]; mode: "append" | "replace" } | null> => {
    const snapGen = args.metaWriteGen?.() ?? 0;
    let info = await sessionInfo(sessionID, directory);
    // The session doc carries its own revision. An unchanged one means the
    // messages fetch — the expensive part, the whole transcript — would replay
    // exactly what the store already holds, so a click on a session the
    // listener already imported costs one small GET instead.
    const updated = info.time?.updated ?? info.time?.created ?? 0;
    const prev = knownRevision(sessionID);
    if (!options.force && prev === updated) return null;
    const dir = directory ?? opts.directory;
    // An imported session is read from the tail; one we have never read (or a
    // forced read) still gets the whole transcript.
    const anchor = options.force ? undefined : prev;
    const [msgs, todos] = await Promise.all([
      client.session.messages(
        anchor !== undefined
          ? { sessionID, directory: dir, limit: SYNC_TAIL_MESSAGES }
          : { sessionID, directory: dir },
      ),
      // The todo table answers where the transcript cannot prove a plan —
      // a compacted or partial replay holds no completed todowrite — while a
      // transcript that does prove one still wins in the projector. The table
      // is the backend's word, so a failed read stays out of the batch rather
      // than landing as an empty list.
      client.session.todo({ sessionID, directory: dir }).then(
        (r) => (Array.isArray(r.data) ? r.data : undefined),
        () => undefined,
      ),
    ]);
    let messages = (msgs.data ?? []) as TranscriptMessage[];
    let mode: "append" | "replace" = "append";
    if (anchor !== undefined) {
      const casfId = `opencode:${sessionID}`;
      const decided = transcriptTail(
        messages,
        SYNC_TAIL_MESSAGES,
        (id) => opts.sink.hasMessage?.(casfId, id) === true,
        (id) => opts.sink.messageTurn?.(casfId, id) ?? undefined,
      );
      if (decided.accept) messages = decided.messages;
      else {
        messages = ((await client.session.messages({ sessionID, directory: dir })).data ??
          []) as TranscriptMessage[];
        messages = orderTranscript(messages);
        // Replacing rewrites the session in server order. Appending the full
        // read on top of a tail that did not overlap would leave the gap at
        // the end of the transcript.
        mode = opts.sink.replaceSession ? "replace" : "append";
      }
    }
    if ((args.metaWrittenAt?.(sessionID) ?? 0) > snapGen) {
      info = await sessionInfo(sessionID, directory);
    }
    const events = snapshotEvents(sessionID, info, messages);
    if (todos !== undefined && (args.acceptImportedTodos?.(sessionID, todos) ?? true)) {
      events.push({
        id: `import:${sessionID}:todos`,
        type: "todo.updated",
        properties: { sessionID, todos },
      } as unknown as Event);
    }
    // Keep `updated` from before the message fetch as the transcript revision
    // watermark. Refreshing `info` above only updates metadata (archive/title);
    // advancing the watermark past the fetched messages would skip a message
    // written while the read was in flight.
    return { updated, events, mode };
  };
  const importSession = async (
    sessionID: string,
    directory?: string,
    options: { force?: boolean } = {},
  ): Promise<boolean> => {
    const snap = await fetchSnapshot(sessionID, directory, options);
    if (!snap) return false;
    await commitSnapshot(sessionID, snap.events, snap.mode);
    noteRevision(sessionID, snap.updated);
    return true;
  };
  const rebuildSession = async (sessionID: string, directory?: string): Promise<number> => {
    if (!opts.sink.replaceSession) throw new Error("this sink cannot rebuild sessions");
    return commitSnapshot(sessionID, await readSession(sessionID, directory), "replace");
  };

  /** Sync crawl fans out over session trees; bound it so one idle poll is cheap. */
  const SYNC_CONCURRENCY = 6;
  /**
   * How many transcripts are read at once.
   *
   * The server is one Bun process and a transcript body is serialized on its
   * thread, so six at once is not six times the throughput — it is every
   * other request (a prompt, a status read, a session's view) queueing behind
   * them. Two keep the wire busy without blocking the rest.
   */
  const IMPORT_CONCURRENCY = 2;
  const mapLimit = async <T>(items: T[], limit: number, fn: (item: T) => Promise<void>) => {
    let i = 0;
    await Promise.all(
      Array.from({ length: Math.min(limit, items.length) }, async () => {
        while (i < items.length) await fn(items[i++]!);
      }),
    );
  };

  /**
   * Breadth-first over every pending session's children, one level at a time:
   * a level's `children` calls run at SYNC_CONCURRENCY, then its visits, then
   * the next level is queued. `seen` starts with the frontier's own ids, so a
   * cycle or a repeat across roots is walked once.
   */
  const walkChildren = async (
    pending0: { sessionID: string; directory: string | undefined }[],
    visit: (info: Session, directory: string | undefined) => Promise<void> | void,
  ) => {
    const seen = new Set(pending0.map((p) => p.sessionID));
    let frontier = pending0;
    while (frontier.length) {
      const next: { info: Session; directory: string | undefined }[] = [];
      await mapLimit(frontier, SYNC_CONCURRENCY, async ({ sessionID, directory }) => {
        let kids;
        try {
          kids = await client.session.children({ sessionID, directory });
        } catch (err) {
          console.error(`opencode children failed for ${sessionID}:`, err);
          return;
        }
        for (const info of kids.data ?? []) {
          if (!info?.id || seen.has(info.id)) continue;
          seen.add(info.id);
          // The route already names the parent. Some servers leave parentID
          // off the child docs themselves, and without it the child can
          // neither sit under its parent's board nor inherit its policy.
          next.push({ info: info.parentID ? info : { ...info, parentID: sessionID }, directory });
        }
      });
      await mapLimit(next, SYNC_CONCURRENCY, async ({ info, directory }) => {
        await visit(info, directory);
      });
      frontier = next.map(({ info, directory }) => ({ sessionID: info.id, directory }));
    }
  };

  /** Project directories the pending-ask reads are scoped to; sync keeps it current. */
  const knownDirectories = new Set<string | undefined>([opts.directory]);

  /**
   * Prompts waiting on a user answer live server-side, not on the event
   * bus: an ask raised while this connection was down never reaches us as
   * `permission.asked`, and the session sits busy forever with no card.
   * The server owns a list of them — replaying each as the asked event
   * runs the same policy and prompt path a live ask would, and the
   * ingestor's inflight set makes a re-poll a no-op.
   *
   * The lists are scoped per project directory: an unscoped call only
   * sees asks bound to the server's own root, which is why this runs per
   * known directory (plus once unscoped for that root).
   */
  const restorePendingPrompts = async (directories: Set<string | undefined>) => {
    const pending: Event[] = [];
    const seen = new Set<string>();
    await mapLimit([undefined, ...directories], SYNC_CONCURRENCY, async (directory) => {
      const [perms, questions] = await Promise.all([
        client.permission.list({ directory }).then(
          (r) => r.data ?? [],
          (err) => {
            console.error("opencode permission list failed:", err);
            return [];
          },
        ),
        client.question.list({ directory }).then(
          (r) => r.data ?? [],
          (err) => {
            console.error("opencode question list failed:", err);
            return [];
          },
        ),
      ]);
      for (const req of perms) {
        if (seen.has(`p:${req.id}`)) continue;
        seen.add(`p:${req.id}`);
        pending.push({
          id: `restore:permission:${req.id}`,
          type: "permission.asked",
          properties: req,
        } as Event);
      }
      for (const req of questions) {
        if (seen.has(`q:${req.id}`)) continue;
        seen.add(`q:${req.id}`);
        pending.push({
          id: `restore:question:${req.id}`,
          type: "question.asked",
          properties: req,
        } as Event);
      }
    });
    for (const evt of pending) ingestor.handle(evt, "history");
  };

  const indexSessions = async () => {
    const crawlGen = args.metaWriteGen?.() ?? 0;
    const roots = await listRootSessions(client, opts.directory);
    const ids: string[] = [];
    const visit = async (info: Session) => {
      if ((args.metaWrittenAt?.(info.id) ?? 0) <= crawlGen) {
        ingestor.handle({
          id: `index:${info.id}`,
          type: "session.updated",
          properties: { sessionID: info.id, info },
        } as Event, "history");
      }
      ids.push(info.id);
    };
    for (const info of roots) await visit(info);
    await walkChildren(
      roots.map((r) => ({ sessionID: r.id, directory: r.directory || opts.directory })),
      visit,
    );
    return ids;
  };

  /**
   * Re-read every project the server knows and pull transcripts that moved
   * since the last sync. Safe to call repeatedly: an unchanged session is
   * not imported again. Two phases — a concurrent metadata crawl that makes
   * every session a row, then a concurrent import of only what moved.
   */
  const refreshSessions = async (guard?: OpencodeSyncGuard, { catchUp = false } = {}) => {
    const crawlGen = args.metaWriteGen?.() ?? 0;
    // Built here, not in the shared set: a catch-up and a sync can be out at
    // once, and one clearing the set the other is about to crawl would drop
    // its directories mid-pass. The shared set is replaced in one pass below,
    // so a concurrent reader sees the old list or the new one, never half.
    const directories = new Set<string | undefined>([opts.directory]);
    try {
      const projects = await client.project.list();
      for (const project of projects.data ?? []) {
        if (project.worktree) directories.add(project.worktree);
        for (const sandbox of project.sandboxes ?? []) directories.add(sandbox);
      }
    } catch (err) {
      console.error("opencode project list failed:", err);
    }
    knownDirectories.clear();
    for (const directory of directories) knownDirectories.add(directory);
    await restorePendingPrompts(directories);
    const seen = new Set<string>();
    const found: { info: Session; directory: string | undefined }[] = [];
    const collect = (info: Session, directory: string | undefined) => {
      if (!info?.id || seen.has(info.id)) return;
      seen.add(info.id);
      // The same session can be driven over another channel at once. Whoever
      // holds it writes it; touching it here would make a second copy of a
      // conversation the user is already watching.
      if (guard?.taken?.(`opencode:${info.id}`)) return;
      // Sync walks every project the server knows while indexSessions walks
      // one, so most sessions arrive by this road. Claiming here is what
      // keeps a second OpenCode from making all of them unroutable.
      guard?.claimed?.(`opencode:${info.id}`);
      // A row the store has never held is a change the reader will see.
      if (guard?.known && !guard.known(`opencode:${info.id}`)) guard.importing?.();
      try {
        // A crawl that started before a local write (or live update) for this
        // session can carry a pre-write archive/title snapshot; skip its
        // metadata frame so it cannot roll back the fresher write.
        if ((args.metaWrittenAt?.(info.id) ?? 0) <= crawlGen) {
          ingestor.handle({
            id: `sync:${info.id}:${info.time?.updated ?? 0}`,
            type: "session.updated",
            properties: { sessionID: info.id, info },
          } as Event, "history");
        }
        found.push({ info, directory: info.directory || directory });
      } catch (err) {
        console.error(`sync session ${info.id} failed:`, err);
      }
    };
    await mapLimit([...directories], SYNC_CONCURRENCY, async (directory) => {
      let roots: Session[];
      try {
        roots = await listRootSessions(client, directory);
      } catch (err) {
        console.error(`opencode session list failed for ${directory ?? "(default)"}:`, err);
        return;
      }
      for (const info of roots) collect(info, directory);
      await walkChildren(
        roots.map((r) => ({ sessionID: r.id, directory: r.directory || directory })),
        (info, directory) => collect(info, directory),
      );
    });
    // Local sessions the crawl never saw were deleted while nobody was
    // listening — a delete in the TUI only reaches clients connected at the
    // time — or were missed by the listing. One direct lookup settles which:
    // a session that still answers joins the found set and is imported below;
    // a 404 goes down the same session.deleted road a live delete would have.
    //
    // A crawl that found nothing is not evidence of anything. An empty listing
    // is what a wrong port, a changed data directory, or a reinstall looks
    // like, and the per-session lookup below cannot tell those apart from a
    // genuine wipe — it answers 404 either way, because it is asking the same
    // server that just said it has nothing. Believing it would mark every
    // session the reader ever had as deleted and empty the sidebar. Losing a
    // real deletion until the next sync costs one stale row; the other way
    // round costs the entire history.
    const crawled = seen.size > 0;
    const ghosts = crawled
      ? (guard?.local?.() ?? []).filter((g) => g.id && !seen.has(g.id))
      : [];
    await mapLimit(ghosts, SYNC_CONCURRENCY, async ({ id, directory }) => {
      let res;
      try {
        res = await client.session.get({ sessionID: id, directory });
        // The stored workspace may have drifted since the session was read;
        // a miss there is not proof either, so ask once more unscoped.
        if (!res.data && directory !== undefined) {
          res = await client.session.get({ sessionID: id });
        }
      } catch {
        // An unreachable server is not proof of a delete.
        return;
      }
      if (res.data) {
        collect(res.data, res.data.directory ?? directory);
        return;
      }
      if (res.response?.status !== 404) return;
      try {
        ingestor.handle({
          id: `reconcile:${id}`,
          type: "session.deleted",
          properties: { sessionID: id },
        } as Event, "history");
        guard?.reconciled?.(`opencode:${id}`);
      } catch (err) {
        console.error(`reconcile session ${id} failed:`, err);
      }
    });
    let imported = 0;
    let done = 0;
    guard?.progress?.(0, found.length);
    const tick = () => {
      done += 1;
      // One broadcast per session would turn a steady-state poll into a
      // stream of its own; the UI only needs landmarks.
      if (done % 8 === 0 || done === found.length) guard?.progress?.(done, found.length);
    };
    // Message bodies overlap, up to SYNC_CONCURRENCY. The write does not:
    // one transcript is one synchronous transaction, and the next waits
    // until the event loop has had a turn, so a view or a list can get in
    // between sessions. A body is released once its write finishes.
    let write = Promise.resolve();
    const turn = (fn: () => Promise<void>) => {
      const run = write.then(async () => {
        try {
          await fn();
        } finally {
          // Bun.sleep(0) resumes before timers and sockets already waiting.
          // A macrotask is what lets a view request in between transcripts.
          await new Promise((resolve) => setTimeout(resolve, 0));
        }
      });
      write = run.then(
        () => {},
        () => {},
      );
      return run;
    };
    await mapLimit(found, IMPORT_CONCURRENCY, async ({ info, directory }) => {
      const updated = info.time?.updated ?? info.time?.created ?? 0;
      if (knownRevision(info.id) === updated || (!catchUp && args.following?.(info.id))) {
        tick();
        return;
      }
      const casfId = `opencode:${info.id}`;
      try {
        if (guard?.stale?.(casfId)) {
          guard?.importing?.();
          await turn(async () => {
            await rebuildSession(info.id, directory);
            noteRevision(info.id, updated);
            imported += 1;
          });
        } else {
          const snap = await fetchSnapshot(info.id, directory);
          if (snap) {
            const settling = args.carried?.(info.id) === true && guard?.known?.(casfId) === true;
            if (!settling) guard?.importing?.();
            await turn(async () => {
              await commitSnapshot(info.id, snap.events, snap.mode);
              noteRevision(info.id, snap.updated);
              imported += 1;
            });
          }
        }
      } catch (err) {
        console.error(`sync session ${info.id} failed:`, err);
      }
      tick();
    });
    return imported;
  };

  return {
    knownDirectories,
    importSession,
    rebuildSession,
    indexSessions,
    restorePendingPrompts,
    refreshSessions,
  };
}
