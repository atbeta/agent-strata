import { readFileSync, unwatchFile, watchFile } from "node:fs";
import { join } from "node:path";
import { loadPolicy, type Policy } from "@agent-strata/policy";
import { makeEvent, type EventInput } from "@agent-strata/schema";
import type { Store } from "@agent-strata/store";
import { connectAcpDriver } from "./acp-driver";
import { bootPlan, REMEMBERED_PROBE_MS } from "./boot-connect";
import { sameEndpoint } from "./connection-phase";
import type { ConnectionRegistry } from "./connection-registry";
import type { ConnectionAttempt } from "./connection-routes";
import {
  agentNameOf,
  connectionMemory,
  endpointOf,
  isEmbeddedOrigin,
  looksEmbedded,
  sessionOrigin,
  type ConnectBody,
} from "./connections";
import type { createErrorCollector } from "./diagnostics/collector";
import type { BackendDriver, BackendSink } from "./driver";
import type { SessionClaims } from "./identity";
import { connectOpencodeDriver } from "./opencode-driver";
import { autoConnectPlacement, readOpencodeMode, readOpencodeStatus } from "./opencode-status";
import type { PermissionRequests } from "./permission-requests";
import type { PolicyRuntime } from "./policy-runtime";
import { forgottenOrigins, sourceTable, type SessionSource } from "./sources";

export interface ConnectionBootstrapOpts {
  db?: string;
  desktopDir: string;
  bootStarted: number;
  autoConnect?: string;
  autoConnectUsername?: string;
  autoConnectPassword?: string;
  autoConnectTimeoutMs?: number;
  autoConnectPlacement?: "embed" | "external";
  autoConnectGeneration?: string;
  store: Store;
  connections: ConnectionRegistry;
  claims: SessionClaims;
  policyRuntime: PolicyRuntime;
  permissionRequests: PermissionRequests;
  collector: ReturnType<typeof createErrorCollector>;
  driverOrigins: Map<string, string>;
  pendingSyncs: Set<string>;
  sinkFor: (origin: string) => BackendSink;
  syncDriver: (driver: BackendDriver) => Promise<{ imported: number; reconciled: number }>;
  openMcp: Parameters<typeof connectAcpDriver>[0]["openMcp"];
  probePluginDriver: (driver: BackendDriver) => Promise<void>;
  isStopped: () => boolean;
}

export interface ConnectionBootstrap {
  memory: ReturnType<typeof connectionMemory>;
  attempts: Map<string, ConnectionAttempt>;
  dismissedEmbedded: Map<string, string>;
  sources: () => (origin: string | null | undefined) => SessionSource | undefined;
  hiddenOrigins: () => string[];
  singleOpencode: (current?: string) => boolean;
  connectBackend: (body: ConnectBody) => Promise<{ id: string; indexed: number }>;
  withEmbeddedCredentials: (body: ConnectBody) => ConnectBody;
  failAttempt: (body: ConnectBody, error: unknown, settle: boolean) => void;
  start: () => { recoverMs: number };
  stop: () => void;
}

export function createConnectionBootstrap(deps: ConnectionBootstrapOpts): ConnectionBootstrap {
  const {
    desktopDir,
    store,
    connections: conns,
    claims,
    policyRuntime,
    permissionRequests,
    collector,
    driverOrigins,
    pendingSyncs,
    sinkFor,
    syncDriver,
  } = deps;

  const memory = connectionMemory(deps.db);
  const liveOrigins = () => {
    const live: string[] = [];
    for (const conn of conns.values()) {
      const origin = driverOrigins.get(conn.id);
      if (origin) live.push(origin);
    }
    return live;
  };
  const sources = () => {
    const names = new Map<string, string>();
    for (const saved of memory.saved()) {
      if (saved.name && saved.placement !== "embed") names.set(sessionOrigin(saved), saved.name);
    }
    return sourceTable({ recorded: store.originOrder(), live: liveOrigins(), names });
  };
  const hiddenOrigins = () =>
    forgottenOrigins({
      recorded: store.originOrder(),
      live: liveOrigins(),
      remembered: memory
        .saved()
        .filter((saved) => saved.placement !== "embed")
        .map((saved) => sessionOrigin(saved)),
    });

  /**
   * The generation the desktop was on when this service started.
   *
   * The file the desktop writes and the environment it hands the service
   * agree, except in two moments, and each has to be read the right way
   * round:
   *
   * At startup the file still holds the *previous* run's generation — the
   * supervisor thread stamps it a moment after the service is spawned. The
   * environment is the one that is right.
   *
   * If the desktop re-plans while the service runs, the environment is the
   * one left behind and the file is the one that moved. A generation that is
   * not the one this service started with means the desktop moved.
   */
  const bootGeneration = readOpencodeStatus(desktopDir).generation;
  const embeddedGeneration = (status?: { generation?: string }): string | undefined => {
    const file = status?.generation;
    const env = deps.autoConnectGeneration;
    if (env === undefined) return file;
    if (file === undefined) return env;
    if (file !== bootGeneration) return file;
    return env;
  };

  const singleOpencode = (current?: string) => {
    const endpoints = new Set<string>();
    for (const saved of memory.saved()) {
      if ((saved.backend ?? "opencode") === "opencode") endpoints.add(endpointOf(saved));
    }
    for (const conn of conns.values()) if (conn.backend === "opencode") endpoints.add(conn.baseUrl);
    if (current) endpoints.add(current);
    return endpoints.size <= 1;
  };

  const attempts = new Map<string, ConnectionAttempt>();
  const attemptPlacement = (body: ConnectBody): "embed" | "external" | undefined =>
    body.placement ?? (looksEmbedded(body) ? "embed" : undefined);

  const beginAttempt = (body: ConnectBody) => {
    const endpoint = endpointOf(body);
    const placement = attemptPlacement(body);
    attempts.set(endpoint, {
      endpoint,
      backend: body.backend ?? "opencode",
      phase: "retrying",
      ...(placement ? { placement } : {}),
    });
  };

  const failAttempt = (body: ConnectBody, error: unknown, settle: boolean) => {
    const endpoint = endpointOf(body);
    const current = attempts.get(endpoint);
    if (current?.phase === "retrying" && !settle) return;
    const message = error instanceof Error ? error.message : String(error);
    const placement = attemptPlacement(body) ?? current?.placement;
    attempts.set(endpoint, {
      endpoint,
      backend: body.backend ?? "opencode",
      phase: "failed",
      ...(placement ? { placement } : {}),
      error: message.slice(0, 240),
    });
    collector.record({
      source: `adapter:${body.backend ?? "opencode"}`,
      code: "backend.unreachable",
      kind: "env",
      error,
      context: { backend: endpoint },
    });
  };

  const finishAttempt = (endpoint: string) => {
    attempts.delete(endpoint);
  };

  const clearEmbeddedAttempts = (exceptEndpoint?: string) => {
    for (const [ep, attempt] of attempts) {
      if (attempt.placement === "embed" && ep !== exceptEndpoint) attempts.delete(ep);
    }
  };

  /**
   * The generation this service has already reconciled against.
   *
   * The recovery only has work to do when the generation changes, and finding
   * out costs a pass over every stored session. Doing that on every poll
   * would spend the same answer over and over on a store that never changes.
   */
  let reconciledGeneration: string | undefined;
  let reconciledOwners: string | undefined;
  const recoverEmbedded = () => {
    if (readOpencodeMode(desktopDir) !== "embed") return;
    const status = readOpencodeStatus(desktopDir);
    const generation = embeddedGeneration(status);
    if (!generation) return;
    const endpoint = deps.autoConnect ?? status.url;
    const current = sessionOrigin(
      { backend: "opencode", placement: "embed", baseUrl: endpoint, apiVersion: status.apiVersion },
      generation,
    );
    const owners = [...conns.values()]
      .filter((conn) => conn.backend === "opencode")
      .map((conn) => conn.baseUrl)
      .sort()
      .join("|");
    const generationChanged = reconciledGeneration !== current;
    const ownersChanged = reconciledOwners !== owners;
    if (!generationChanged && !ownersChanged) return;
    reconciledGeneration = current;
    reconciledOwners = owners;
    const stale = store
      .runningSessions()
      .filter(
        (row) =>
          row.backend === "opencode" &&
          ((generationChanged && isEmbeddedOrigin(row.origin) && row.origin !== current) ||
            (ownersChanged && row.origin === undefined)),
      );
    if (stale.length === 0) return;
    const ifUnchanged = Object.fromEntries(stale.map((row) => [row.session_id, row.seq]));
    store.append(
      stale.map((row) =>
        makeEvent({
          id: `opencode:${row.session_id.replace(/^opencode:/, "")}:reconcile:idle:${row.seq}`,
          session_id: row.session_id,
          source: { backend: "opencode", native_id: row.session_id.replace(/^opencode:/, "") },
          type: "session.status",
          data: { state: "idle" },
          ...(row.ts ? { ts: row.ts } : {}),
        } as EventInput),
      ),
      { ifUnchanged },
    );
  };

  const inflightConnects = new Map<string, Promise<{ id: string; indexed: number }>>();
  const dismissedEmbedded = new Map<string, string>();

  const connectOnce = async (body: ConnectBody): Promise<{ id: string; indexed: number }> => {
    if (deps.isStopped()) throw new Error("service is stopped");
    const backend = body.backend ?? "opencode";
    const endpoint = endpointOf(body);
    const already = [...conns.values()].find((conn) => conn.baseUrl === endpoint);
    if (already) {
      finishAttempt(endpoint);
      pendingSyncs.add(already.id);
      void syncDriver(already).catch((error) => console.error(`sync ${already.id} failed: ${error}`));
      return { id: already.id, indexed: 0 };
    }
    const launch = readOpencodeStatus(desktopDir);
    const generation = embeddedGeneration(launch);
    const origin = sessionOrigin(
      { ...body, apiVersion: body.apiVersion ?? launch.apiVersion },
      generation,
    );
    const scopedSink = sinkFor(origin);
    const explicit: Policy | undefined = body.policy ? loadPolicy(body.policy) : undefined;
    const policy = policyRuntime.policyForConnection(explicit);
    let driver: BackendDriver;
    if (backend === "opencode") {
      if (!body.baseUrl) throw new Error("baseUrl required");
      driver = await connectOpencodeDriver({
        sink: scopedSink,
        baseUrl: body.baseUrl,
        apiVersion: body.apiVersion ?? launch.apiVersion,
        name: body.name,
        directory: body.directory,
        username: body.username,
        password: body.password,
        policy,
        connectTimeoutMs: body.connectTimeoutMs,
        origin,
        reconcileLegacy: singleOpencode(endpoint),
        onAsk: permissionRequests.onAsk,
        onQuestion: permissionRequests.onQuestion,
        onSettled: permissionRequests.settleAsk,
        onQuestionSettled: permissionRequests.settleQuestion,
        onError: (entry) => {
          let backendVersion: string | undefined;
          try {
            const rt = JSON.parse(readFileSync(join(desktopDir, "opencode-runtime.json"), "utf8")) as {
              version?: string;
            };
            backendVersion = rt.version;
          } catch {
            // runtime metadata may be absent
          }
          collector.record({
            source: "adapter:opencode",
            code: entry.code,
            kind: entry.kind,
            error: entry.error,
            context: { backend: body.baseUrl, backendVersion },
          });
        },
      });
    } else if (backend === "acp") {
      if (!body.command) throw new Error("command required");
      driver = await connectAcpDriver({
        sink: scopedSink,
        command: body.command,
        args: body.args,
        cwd: body.cwd ?? body.directory,
        agentName: body.agentName ?? agentNameOf(body.command),
        name: body.name,
        policy,
        onAsk: permissionRequests.onAsk,
        openMcp: deps.openMcp,
      });
    } else {
      throw new Error(`backend ${backend} is not registered`);
    }
    if (deps.isStopped()) {
      driver.stop();
      throw new Error("service is stopped");
    }
    conns.add(driver, policy, body.password);
    driverOrigins.set(driver.id, origin);
    void deps.probePluginDriver(driver);
    pendingSyncs.add(driver.id);
    let indexed: string[] = [];
    try {
      indexed = await driver.indexSessions();
      conns.ownMany(indexed, driver.id);
    } catch (error) {
      console.error(`index sessions on ${driver.id} failed: ${error}`);
    }
    if (deps.isStopped()) {
      driver.stop();
      throw new Error("service is stopped");
    }
    void syncDriver(driver).catch((error) => console.error(`sync ${driver.id} failed: ${error}`));
    finishAttempt(endpoint);
    if (backend === "opencode") recoverEmbedded();
    return { id: driver.id, indexed: indexed.length };
  };

  const connectBackend = (body: ConnectBody): Promise<{ id: string; indexed: number }> => {
    if (deps.isStopped()) return Promise.reject(new Error("service is stopped"));
    const key = endpointOf(body);
    const pending = inflightConnects.get(key);
    if (pending) return pending;
    const job = connectOnce(body).finally(() => inflightConnects.delete(key));
    inflightConnects.set(key, job);
    return job;
  };

  const withEmbeddedCredentials = (body: ConnectBody): ConnectBody => {
    if (body.password) return body;
    if (body.placement !== "embed" && body.credentials !== "opencode-status") return body;
    const status = readOpencodeStatus(desktopDir);
    if (!status.url || !status.username || !status.password) return body;
    if (!sameEndpoint(status.url, body.baseUrl ?? "")) return body;
    return { ...body, username: status.username, password: status.password };
  };

  const statusFile = join(desktopDir, "opencode-status.json");
  let reconcileTimer: ReturnType<typeof setTimeout> | undefined;
  let reconcilePoll: ReturnType<typeof setInterval> | undefined;
  let watchingStatus = false;

  const reconcileEmbedded = (skipRecover = false) => {
    if (deps.isStopped() || readOpencodeMode(desktopDir) !== "embed") return;
    if (!skipRecover) recoverEmbedded();
    const status = readOpencodeStatus(desktopDir);
    const url = status.url;
    if (status.state !== "running" || !url || !status.username || !status.password) return;
    clearEmbeddedAttempts(url);
    if (dismissedEmbedded.get(url) === status.password) return;
    const current = [...conns.values()].find((conn) => conn.baseUrl === url);
    if (current) {
      if (conns.passwordOf(current.id) === status.password) return;
      current.stop();
      conns.remove(current.id);
      claims.release(current.id);
    }
    if (attempts.get(url)?.phase === "retrying") return;
    const body: ConnectBody = {
      baseUrl: url,
      username: status.username,
      password: status.password,
      placement: "embed",
      name: "embedded",
    };
    beginAttempt(body);
    void connectBackend(body)
      .then(() => {
        clearEmbeddedAttempts();
        memory.remember(body);
      })
      .catch((error) => failAttempt(body, error, true));
  };

  const onStatusChange = () => {
    if (deps.isStopped()) return;
    clearTimeout(reconcileTimer);
    reconcileTimer = setTimeout(reconcileEmbedded, 200);
  };

  const start = () => {
    const placement = autoConnectPlacement(deps, desktopDir);
    const remembered = memory.pruneEmbedded(placement, deps.autoConnect);
    const recoverStart = performance.now();
    recoverEmbedded();
    const recoverMs = Math.round(performance.now() - recoverStart);
    const boot: ConnectBody[] = deps.autoConnect
      ? [
          {
            baseUrl: deps.autoConnect,
            username: deps.autoConnectUsername,
            password: deps.autoConnectPassword,
            placement,
            apiVersion: readOpencodeStatus(desktopDir).apiVersion,
          },
          ...remembered.filter((conn) => endpointOf(conn) !== deps.autoConnect).map(withEmbeddedCredentials),
        ]
      : remembered.map(withEmbeddedCredentials);
    for (const { body, mode } of bootPlan(boot, deps.autoConnect)) {
      const endpoint = endpointOf(body);
      const deadline = Date.now() + (deps.autoConnectTimeoutMs ?? 15_000);
      beginAttempt(body);
      void (async () => {
        for (;;) {
          try {
            const { id } = await connectBackend(
              mode === "once" ? { ...body, connectTimeoutMs: REMEMBERED_PROBE_MS } : body,
            );
            memory.remember(body);
            console.log(`auto-connected backend ${id} (+${Math.round(performance.now() - deps.bootStarted)}ms)`);
            return;
          } catch (error) {
            if (mode === "once" || Date.now() > deadline) {
              console.error(`auto-connect to ${endpoint} gave up: ${error}`);
              if (looksEmbedded(body)) {
                memory.forget(endpoint);
                attempts.delete(endpoint);
                return;
              }
              failAttempt(body, error, true);
              return;
            }
            await Bun.sleep(750);
          }
        }
      })();
    }

    try {
      const statusWatcher = watchFile(statusFile, { interval: 200 }, onStatusChange);
      statusWatcher.unref();
      watchingStatus = true;
    } catch {
      // No desktop directory to watch; the interval below still catches up.
    }
    reconcilePoll = setInterval(() => reconcileEmbedded(false), 10_000);
    reconcilePoll.unref?.();
    reconcileEmbedded(true);

    return { recoverMs };
  };

  const stop = () => {
    clearTimeout(reconcileTimer);
    if (reconcilePoll) clearInterval(reconcilePoll);
    if (watchingStatus) unwatchFile(statusFile, onStatusChange);
  };

  return {
    memory,
    attempts,
    dismissedEmbedded,
    sources,
    hiddenOrigins,
    singleOpencode,
    connectBackend,
    withEmbeddedCredentials,
    failAttempt,
    start,
    stop,
  };
}
