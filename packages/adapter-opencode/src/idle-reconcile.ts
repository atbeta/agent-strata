import type { OpencodeClient } from "@opencode-ai/sdk/v2";
import type { EventInput } from "@agent-strata/schema";
import type { AppendOptions } from "@agent-strata/store";
import type { OpencodeMapper } from "./map";
import { singleFlight } from "./single-flight";
import type { Sink } from "./types";

export interface IdleReconcilerDeps {
  readClient: OpencodeClient;
  sink: Sink;
  mapper: OpencodeMapper;
  append: (events: EventInput[], opts?: AppendOptions) => void;
  origin?: string;
  reconcileLegacy?: boolean;
  reconcileProbesMax?: number;
  reconcileRequestMs?: number;
  quietProbeMs?: number;
  statusReprobeMs?: number;
  followed: Set<string>;
}

export function createIdleReconciler(deps: IdleReconcilerDeps) {
  const { readClient, sink, mapper, append, origin, reconcileLegacy, followed } = deps;
  const RECONCILE_PROBES_MAX = deps.reconcileProbesMax ?? 50;
  const RECONCILE_REQUEST_MS = deps.reconcileRequestMs ?? 5_000;
  const QUIET_MS = deps.quietProbeMs ?? 15_000;
  const REPROBE_MS = deps.statusReprobeMs ?? 60_000;

  /**
   * When each session last said anything. The bus heartbeats keep the socket
   * alive while one session goes silent, so quiet has to be measured per
   * session — a frame without a `sessionID` refreshes nothing.
   */
  const lastEventAt = new Map<string, number>();
  const lastProbeAt = new Map<string, number>();

  /** The answer, or `undefined` when the request did not come back in time. */
  const bounded = async <T>(request: Promise<T>): Promise<T | undefined> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        request,
        new Promise<undefined>((resolve) => {
          timer = setTimeout(() => resolve(undefined), RECONCILE_REQUEST_MS);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };

  const sweep = async () => {
    const all = sink.runningSessions?.();
    if (!all || all.length === 0) return;
    const candidates = all.filter(
      (row) =>
        row.backend === "opencode" &&
        (origin === undefined ||
          row.origin === origin ||
          (row.origin === undefined && reconcileLegacy === true)),
    );
    if (candidates.length === 0) return;
    const expectedSeq = Object.fromEntries(candidates.map((row) => [row.session_id, row.seq]));
    const read = sink.sessionRunning?.bind(sink);

    const confirmed = new Map<string, string | undefined>();
    let requests = 0;
    for (const row of candidates) {
      if (requests >= RECONCILE_PROBES_MAX) break;
      const native = row.session_id.replace(/^opencode:/, "");
      if (!native) continue;
      const stored =
        row.workspace && row.workspace !== "unknown" && row.workspace !== "no workspace"
          ? row.workspace
          : undefined;
      try {
        requests += 1;
        let res = await bounded(
          readClient.session.get({
            sessionID: native,
            ...(stored ? { directory: stored } : {}),
          }),
        );
        if (!res?.data && stored !== undefined) {
          requests += 1;
          res = await bounded(readClient.session.get({ sessionID: native }));
        }
        if (!res?.data) continue;
        const fromServer = (res.data as { directory?: string }).directory;
        confirmed.set(native, fromServer ?? stored);
      } catch {
        // An unreachable server is not evidence either way.
      }
    }
    if (confirmed.size === 0) return;

    const byDirectory = new Map<string, string[]>();
    for (const [native, dir] of confirmed) {
      const key = dir ?? "";
      const list = byDirectory.get(key);
      if (list) list.push(native);
      else byDirectory.set(key, [native]);
    }

    const idle: string[] = [];
    for (const [directory, sessions] of byDirectory) {
      try {
        const statuses = await bounded(
          readClient.session.status({
            ...(directory ? { directory } : {}),
          }),
        );
        if (!statuses || statuses.error || statuses.data === undefined) {
          console.error(
            `opencode status reconcile failed for ${directory || "(root)"}:`,
            statuses?.error ?? "no answer",
          );
          continue;
        }
        const busy = new Set(
          Object.entries(statuses.data)
            .filter(([, status]) => (status as { type?: string }).type !== "idle")
            .map(([sessionID]) => sessionID),
        );
        for (const native of sessions) if (!busy.has(native)) idle.push(native);
      } catch (err) {
        console.error(`opencode status reconcile failed for ${directory || "(root)"}:`, err);
      }
    }

    if (idle.length > 0) {
      const events = mapper.reconcileIdle(idle, read, expectedSeq);
      append(events, { ifUnchanged: expectedSeq });
    }
  };

  const reconcileIdle = singleFlight(sweep, { again: true });

  const quietTimer = setInterval(() => {
    const now = Date.now();
    const running = sink.sessionRunning?.bind(sink);
    if (!running) return;
    let stale = false;
    for (const [id, at] of lastEventAt) {
      if (!running(`opencode:${id}`).running) {
        lastEventAt.delete(id);
        lastProbeAt.delete(id);
        followed.delete(id);
        continue;
      }
      if (now - at < QUIET_MS || now - (lastProbeAt.get(id) ?? 0) < REPROBE_MS) continue;
      lastProbeAt.set(id, now);
      stale = true;
    }
    if (stale) void reconcileIdle();
  }, Math.min(QUIET_MS, 10_000));

  return {
    noteSessionEvent(sessionID: string) {
      lastEventAt.set(sessionID, Date.now());
    },
    reconcileIdle,
    stop() {
      clearInterval(quietTimer);
    },
  };
}
