import { createHash } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { EventInput } from "@agent-strata/schema";
import { emptySessionView, projectSession, type SessionView } from "@agent-strata/projector";
import type { AppendOptions, Store } from "@agent-strata/store";
import type { ConnectionRegistry } from "./connection-registry";
import { sameServer } from "./connections";
import type { BackendDriver, BackendSink } from "./driver";
import type { GoalRunner } from "./goal-runner";
import type { SessionClaims } from "./identity";
import type { LiveOverlay } from "./live";
import type { ViewCache } from "./views";

function extFor(mime: string): string {
  const base = mime.split(";")[0]?.trim().toLowerCase() ?? "";
  const known: Record<string, string> = {
    "image/png": ".png",
    "image/jpeg": ".jpg",
    "image/gif": ".gif",
    "image/webp": ".webp",
    "image/svg+xml": ".svg",
    "application/pdf": ".pdf",
    "text/plain": ".txt",
    "application/json": ".json",
  };
  return known[base] ?? "";
}

export interface IngestPipelineDeps {
  desktopDir: string;
  store: Store;
  connections: ConnectionRegistry;
  claims: SessionClaims;
  createdDirs: Map<string, string>;
  touched: Set<string>;
  live: LiveOverlay;
  views: ViewCache;
  goalRunner: GoalRunner;
  broadcast: (payload: unknown) => void;
  isStopped: () => boolean;
  singleOpencode: (current?: string) => boolean;
}

export interface IngestPipeline {
  sink: BackendSink;
  sinkFor: (origin: string) => BackendSink;
  activeSyncs: Map<string, { done: number; total: number }>;
  pendingSyncs: Set<string>;
  driverOrigins: Map<string, string>;
  syncDriver: (driver: BackendDriver) => Promise<{ imported: number; reconciled: number }>;
  sessionView: (sessionId: string) => SessionView;
  directoryOf: (casfId: string) => string | undefined;
  parentOf: (casfId: string) => string | undefined;
}

export function createIngestPipeline(deps: IngestPipelineDeps): IngestPipeline {
  const { desktopDir, store, connections: conns, claims, createdDirs, touched, live, views, goalRunner, broadcast } =
    deps;

  const activeSyncs = new Map<string, { done: number; total: number }>();
  const pendingSyncs = new Set<string>();
  /** The origin each connection writes its sessions under — the server identity a sync reconciles against. */
  const driverOrigins = new Map<string, string>();

  conns.locate({
    originOf: (sessionId) => store.sessionOrigin(sessionId) ?? undefined,
    serves: (origin, driver) => sameServer(origin, driverOrigins.get(driver.id), false),
  });

  store.subscribe((event) => {
    // A turn or a goal on disk is itself proof of use — the touched mark the
    // session carried while that was in flight can go. Anything weaker (a
    // bare status or title update) keeps it: still possibly mid-first-send.
    if (event.type.startsWith("turn.") || event.type === "session.goal") touched.delete(event.session_id);
    live.settle(event);
    broadcast(event);
    goalRunner.handleEvent(event);
  });

  const unshadowed = (events: EventInput[]) =>
    events.filter((event) => !claims.shadowed(event.source, event.session_id));

  const appendStored = (events: EventInput[], writeOpts?: AppendOptions) =>
    store.append(unshadowed(events), writeOpts);

  const replaceStored = (
    sessionId: string,
    events: EventInput[],
    replace: { replaceTypes: EventInput["type"][]; mapper?: string },
    origin?: string,
  ) => {
    if (events.some((event) => claims.shadowed(event.source, sessionId))) return 0;
    const count = store.replaceSession(sessionId, events, { ...replace, origin });
    views.drop(sessionId);
    broadcast({ type: "session.rebuilt", session_id: sessionId });
    return count;
  };

  const sink: BackendSink = {
    append: appendStored,
    publish: (events) => {
      for (const event of unshadowed(events)) if (live.put(event)) broadcast(event);
    },
    replaceSession: (sessionId, events, replace) => replaceStored(sessionId, events, replace),
    markMapped: (sessionId, mapper) => store.markMapper(sessionId, mapper),
    sessionRevision: (sessionId) => store.sessionRevision(sessionId),
    markRevision: (sessionId, revision) => store.markRevision(sessionId, revision),
    hasMessage: (sessionId, messageId) => store.hasMessage(sessionId, messageId),
    messageTurn: (sessionId, messageId) => store.messageTurn(sessionId, messageId),
    sessionRunning: (sessionId) => store.sessionRunning(sessionId),
    runningSessions: () => store.runningSessions(),
    lastSessionUpdate: (sessionId) => store.lastSessionUpdate(sessionId),
    lastPlan: (sessionId) => store.lastPlan(sessionId),
    readEvents: (sessionId) => {
      const all: EventInput[] = [];
      let after = 0;
      for (;;) {
        const page = store.read({ session_id: sessionId, after_seq: after, limit: 500 });
        all.push(...page);
        if (page.length < 500) break;
        const seq = page.at(-1)?.seq ?? after;
        if (seq <= after) break;
        after = seq;
      }
      return all;
    },
    spillAttachment: (mime, base64) => {
      try {
        const bytes = Buffer.from(base64, "base64");
        const id = `${createHash("sha256").update(bytes).digest("hex").slice(0, 32)}${extFor(mime)}`;
        const dir = join(desktopDir, "attachments");
        const path = join(dir, id);
        if (!existsSync(path)) {
          mkdirSync(dir, { recursive: true });
          writeFileSync(path, bytes, { mode: 0o600 });
        }
        return id;
      } catch (error) {
        console.error("could not keep a tool attachment:", error);
        return undefined;
      }
    },
  };

  const sinkFor = (origin: string): BackendSink => ({
    ...sink,
    append: (events, writeOpts) => appendStored(events, { ...writeOpts, origin }),
    replaceSession: (sessionId, events, replace) => replaceStored(sessionId, events, replace, origin),
  });

  /**
   * A sync is announced only once it writes something the reader will see
   * change. The crawl that only confirms what the store already holds is
   * most syncs, and announcing it held the reader's list still, muted the
   * sounds and spun the strip every time, for nothing.
   */
  const syncDriver = (driver: BackendDriver) => {
    pendingSyncs.delete(driver.id);
    let announced = false;
    let at = { done: 0, total: 0 };
    const announce = () => {
      if (announced || deps.isStopped()) return;
      announced = true;
      activeSyncs.set(driver.id, { ...at });
      broadcast({ type: "sync.started", connection_id: driver.id, ...at });
    };
    const reconciled = new Set<string>();
    const mine = driverOrigins.get(driver.id);
    // A server that lists one of these holds it, so its delete was heard
    // second-hand — another server's 404, from before reconciling was scoped
    // to the server that recorded the session — and the delete goes. A
    // rebuild keeps session.deleted, so answering it with a session.updated
    // would not outlast the next one. A delete the reader made here removes
    // the events outright, and a real one leaves the server 404ing, so
    // neither reaches this.
    const deleted = new Set(store.deletedSessions());
    const revive = (casfId: string) => {
      if (!deleted.delete(casfId)) return;
      announce();
      replaceStored(casfId, [], { replaceTypes: ["session.deleted"] });
    };
    return driver
      .sync({
        stale: (casfId) =>
          driver.mapperVersion !== undefined && store.sessionMapper(casfId) !== driver.mapperVersion,
        taken: (casfId) => {
          const native = driver.nativeId(casfId);
          return (
            native !== undefined &&
            claims.shadowed({ backend: driver.agent, native_id: native }, casfId)
          );
        },
        claimed: (casfId) => {
          revive(casfId);
          return conns.own(casfId, driver.id);
        },
        local: () => {
          const gone = new Set(store.deletedSessions());
          const legacy = deps.singleOpencode(driver.baseUrl);
          const rows: { id: string; directory?: string }[] = [];
          for (const row of store.sessionOrigins(driver.agent)) {
            // Only the server that recorded a session can say it is gone;
            // any other 404s it for never having had it.
            if (!sameServer(row.origin, mine, legacy)) continue;
            const id = driver.nativeId(row.session_id);
            if (!id || gone.has(row.session_id)) continue;
            if (claims.shadowed({ backend: driver.agent, native_id: id }, row.session_id)) continue;
            rows.push({ id, directory: row.workspace ?? undefined });
          }
          return rows;
        },
        reconciled: (casfId) => reconciled.add(casfId),
        // A deleted session keeps its events, so it is still known.
        known: (casfId) => store.lastSeq(casfId) > 0,
        importing: announce,
        progress: (done, total) => {
          at = { done, total };
          if (!announced) return;
          activeSyncs.set(driver.id, { done, total });
          broadcast({ type: "sync.progress", connection_id: driver.id, done, total });
        },
      })
      .then((imported) => ({ imported, reconciled: reconciled.size }))
      .finally(() => {
        pendingSyncs.delete(driver.id);
        if (!announced) return;
        activeSyncs.delete(driver.id);
        broadcast({ type: "sync.finished", connection_id: driver.id });
      });
  };

  const sessionView = (sessionId: string): SessionView => {
    try {
      if (!live.has(sessionId)) return views.view(sessionId);
      const stored = views.events(sessionId);
      return projectSession([...stored, ...live.events(sessionId, stored.at(-1)?.seq ?? 0)]);
    } catch (error) {
      if (error instanceof Error && error.message === "no events" && conns.owns(sessionId)) {
        return {
          ...emptySessionView(sessionId, sessionId.split(":")[0]!),
          workspace: createdDirs.get(sessionId),
        };
      }
      throw error;
    }
  };

  const directoryOf = (casfId: string): string | undefined => {
    try {
      const workspace = sessionView(casfId).workspace;
      if (workspace && workspace !== "unknown" && workspace !== "no workspace") return workspace;
    } catch {
      // session has no events yet
    }
    return undefined;
  };

  const parentOf = (casfId: string): string | undefined => {
    try {
      return sessionView(casfId).parent_session_id;
    } catch {
      return undefined;
    }
  };

  return {
    sink,
    sinkFor,
    activeSyncs,
    pendingSyncs,
    driverOrigins,
    syncDriver,
    sessionView,
    directoryOf,
    parentOf,
  };
}
