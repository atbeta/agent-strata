// Local HTTP service exposing the agent-strata horizontal layer to UIs.
// The desktop shell (Tauri) runs this as a sidecar and talks to it over
// localhost. One store file, many backend connections, SSE fan-out to clients.

import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { allowTool, loadPolicy, type Policy } from "@agent-strata/policy";
import { openStore, SCHEMA_VERSION, type Store, type StoreSchemaInfo } from "@agent-strata/store";
import { readApiToken } from "./api-token";
import { createAuthorizer } from "./authorization";
import { createConnectionBootstrap } from "./connection-bootstrap";
import { ConnectionRegistry } from "./connection-registry";
import { createErrorCollector } from "./diagnostics/collector";
import { createRedactor } from "./diagnostics/redact";
import type { BackendDriver, BackendSink } from "./driver";
import { GoalRunner } from "./goal-runner";
import { createHousekeeping } from "./housekeeping";
import { createHttpRouter, MAX_REQUEST_BODY_BYTES } from "./http-router";
import { SessionClaims } from "./identity";
import { createIngestPipeline } from "./ingest-pipeline";
import { LiveOverlay } from "./live";
import { maintenanceDirs } from "./maintenance";
import { PermissionRequests } from "./permission-requests";
import { assemblePluginPlatform } from "./plugins/assembly";
import type { RegisteredPlugin } from "./plugins/host";
import type { PluginSocketLink } from "./plugins/upgrade";
import { createPolicyRuntime } from "./policy-runtime";
import { releaseDirectorySessions } from "./release-directory";
import { writeSecureJson } from "./secure-write";
import { listRowOf } from "./session-list";
import { makeSessionControl } from "./session-ops";
import type { TerminalLink } from "./terminal";
import { ViewCache } from "./views";
import { resolveWeb, webFromEnv } from "./web";

export interface ServiceOpts {
  db?: string;
  port?: number;
  // the capability token every request has to present; unset means no check
  apiToken?: string;
  // web mode serves the built UI and accepts the browser's own host.
  // off unless the operator asked: the desktop service stays on loopback.
  web?: boolean;
  // bind address. loopback unless a container or a proxy needs something else.
  bindHost?: string;
  // built UI directory. web mode serves it at /.
  uiDir?: string;
  // public hostnames allowed in web mode. empty trusts the proxy's Host.
  webHosts?: string[];
  // when set, the browser signs in before it can call the API.
  webPassword?: string;
  // optional JSON file the live policy is loaded from / persisted to
  policyFile?: string;
  // backend baseUrl to connect on boot, retried until autoConnectTimeoutMs.
  // username/password are the HTTP basic pair for `opencode serve`.
  autoConnect?: string;
  autoConnectUsername?: string;
  autoConnectPassword?: string;
  autoConnectTimeoutMs?: number;
  // whether autoConnect is the server the app starts, or one someone else runs
  autoConnectPlacement?: "embed" | "external";
  // desktop-owned process generation; survives a service-only restart unchanged
  autoConnectGeneration?: string;
  // directory holding desktop.json and opencode-status.json; default ~/.agent-strata
  desktopDir?: string;
  // how long an unattended session's question waits before the judgment
  // answer; default ten minutes, shorter in tests
  questionTimeoutMs?: number;
  // waits before each retry of a transient goal failure; tests shorten them
  goalRetryDelaysMs?: readonly number[];
  // the shell's resolved OpenCode config directory; global skills live below it
  opencodeConfigDir?: string;
  /**
   * Plugins to register on top of the builtins.
   *
   * The seam exists because the reference plugin (`echo`) is a test fixture:
   * registering it here rather than in `registerBuiltinPlugins` keeps a proof of the
   * architecture out of what a user installs, while still letting the suite
   * exercise the real routes.
   */
  plugins?: RegisteredPlugin[];
  /** Skip plugin autostart without changing saved choices; plugins can be enabled one by one in Settings. */
  safeMode?: boolean;
}

export interface StartupTimings {
  totalMs: number;
  storeMs: number;
  recoverMs: number;
  pluginsInitMs: number;
  listenMs: number;
}

export interface RunningService {
  port: number;
  store: Store;
  sink: BackendSink;
  startupTimings: StartupTimings;
  pluginsReady: Promise<void>;
  stop: () => void;
}

/**
 * Why the service stopped, for the page to read.
 *
 * A service that ran and then stopped is a different case from one that never
 * started: the shell's own file is about the second, and only the service
 * itself knows the first. It writes the reason beside its own log, and the
 * page reads it back when the connection comes apart.
 */
function noteCrash(db: string, detail: string): void {
  if (!db || db === ":memory:") return;
  try {
    writeFileSync(
      join(dirname(db), "service-crash.json"),
      JSON.stringify({ code: "serviceCrashed", detail, at: new Date().toISOString() }),
    );
  } catch {
    // A file that cannot be written is a file the page cannot read; the log
    // still has the reason.
  }
}

export function startService(opts: ServiceOpts = {}): RunningService {
  const bootStarted = performance.now();
  const dbPath = opts.db ?? ":memory:";
  // STRATA_DESKTOP_DIR exists mostly for tests: without it a suite on a dev
  // machine reads the real ~/.agent-strata — a running embedded server there
  // is a real backend the reconcile would happily connect to.
  const desktopDir = opts.desktopDir ?? process.env.STRATA_DESKTOP_DIR ?? join(homedir(), ".agent-strata");
  const apiToken = readApiToken(opts);
  const maintenanceDirsInfo = maintenanceDirs(opts.db, desktopDir);
  const redactor = createRedactor({
    literals: [apiToken, opts.autoConnectPassword, opts.webPassword],
  });
  const collector = createErrorCollector({
    dir: maintenanceDirsInfo.dir,
    redact: redactor,
  });

  // Ingest any shell-side errors or previous service crash before clearing the
  // crash marker for this run.
  collector.ingestShellErrors();
  if (dbPath && dbPath !== ":memory:") {
    const crashPath = join(dirname(dbPath), "service-crash.json");
    try {
      const crashRaw = readFileSync(crashPath, "utf8");
      const crash = JSON.parse(crashRaw) as { detail?: string; at?: string };
      if (crash?.detail) {
        collector.record({
          source: "service",
          code: "service.crash",
          kind: "bug",
          error: new Error(crash.detail),
          at: crash.at ? Date.parse(crash.at) || Date.now() : Date.now(),
        });
      }
    } catch {
      // No crash file from before.
    }
    try {
      unlinkSync(crashPath);
    } catch {
      // No note from before, or one that cannot be removed. Either way the
      // next crash writes its own.
    }
  }

  // A promise nobody handled must not take the whole service down.
  const onUnhandledRejection = (reason: unknown) => {
    console.error("agent-strata service: unhandled rejection:", reason);
    const isZod = Boolean(reason && typeof reason === "object" && (reason as { name?: unknown }).name === "ZodError");
    collector.record({
      source: "service",
      error: reason,
      ...(isZod ? { code: "schema.drift", kind: "bug" as const } : {}),
    });
  };
  const onUncaughtException = (error: unknown) => {
    console.error("agent-strata service: uncaught exception:", error);
    collector.record({ source: "service", code: "service.crash", kind: "bug", error });
    collector.flush();
    noteCrash(dbPath, error instanceof Error ? error.message : String(error));
    process.exit(1);
  };
  process.on("unhandledRejection", onUnhandledRejection);
  process.on("uncaughtException", onUncaughtException);

  const web = resolveWeb(opts);
  const storeStart = performance.now();
  const store = openStore(opts.db ?? ":memory:", { migrationBackupDir: maintenanceDirsInfo.backupDir });
  const storeMs = Math.round(performance.now() - storeStart);
  const schemaInfo = (): StoreSchemaInfo =>
    store.schemaInfo?.() ?? { version: SCHEMA_VERSION, supported: SCHEMA_VERSION, newerThanSupported: false };
  if (schemaInfo().newerThanSupported) {
    const message = `database schema_version ${schemaInfo().version} is newer than supported ${schemaInfo().supported}; skipped DDL migrations and index rebuilds`;
    console.error(message);
    collector.record({
      source: "service",
      code: "db.schema_newer",
      kind: "env",
      error: new Error(message),
    });
  }

  let stopped = false;
  const conns = new ConnectionRegistry();
  const createdDirs = new Map<string, string>();
  const touched = new Set<string>();
  const claims = new SessionClaims();
  const live = new LiveOverlay();
  const views = new ViewCache(store);
  const subscribers = new Set<(payload: unknown) => void>();
  const broadcast = (payload: unknown) => {
    for (const fn of subscribers) fn(payload);
  };

  const driverFor = (casfId: string): BackendDriver | undefined => conns.driverFor(casfId);
  const policySourceFor = (casfId: string): ((sessionId: string) => Policy | undefined) | undefined =>
    conns.policySourceFor(casfId);
  const resolveSessionId = (given: string): string => conns.resolveSessionId(given);

  const loadPolicyFile = (): Policy | undefined => {
    if (!opts.policyFile) return undefined;
    try {
      return loadPolicy(JSON.parse(readFileSync(opts.policyFile, "utf8")));
    } catch {
      return undefined;
    }
  };

  // Pipeline and bootstrap reference each other via lazy callbacks (`singleOpencode`, `probePluginDriver`).
  const policyRuntime = createPolicyRuntime(loadPolicyFile(), (sessionId) => pipeline.parentOf(sessionId));
  const persistPolicy = () => {
    if (!opts.policyFile) return;
    if (policyRuntime.shared === undefined) {
      try {
        unlinkSync(opts.policyFile);
      } catch {
        // already gone
      }
      return;
    }
    mkdirSync(dirname(opts.policyFile), { recursive: true });
    writeSecureJson(opts.policyFile, policyRuntime.shared);
  };

  const rememberAlways = (tool: string) => {
    const next = allowTool(policyRuntime.shared, tool);
    if (next === policyRuntime.shared) return;
    policyRuntime.setShared(next);
    persistPolicy();
    broadcast({ type: "policy.changed" });
  };

  const permissionRequests = new PermissionRequests({
    store,
    sessionView: (sessionId) => pipeline.sessionView(sessionId),
    pendingQuestions: (sessionId) => listRowOf(sessionId, { views, live, sessionView: pipeline.sessionView }).questions,
    driverFor,
    directoryOf: (sessionId) => pipeline.directoryOf(sessionId),
    rememberAlways,
    enrichAsk: (tool, input) => {
      if (tool !== "sessions_send") return undefined;
      const raw = typeof input.session_id === "string" ? input.session_id.trim() : "";
      if (!raw) return undefined;
      const targetId = resolveSessionId(raw);
      try {
        const view = pipeline.sessionView(targetId);
        const policySource = policySourceFor(targetId);
        const effectivePolicy = policySource ? policySource(targetId) : policyRuntime.policyForSession(targetId);
        const autoAccept =
          policyRuntime.modeOf(targetId) === "auto" || effectivePolicy?.default === "allow";
        return {
          session_id: targetId,
          title: view.title ?? null,
          workspace: view.workspace ?? null,
          auto_accept: autoAccept,
        };
      } catch {
        return { session_id: targetId };
      }
    },
    waiting: (ask) => broadcast({ type: "permission.waiting", ...ask }),
    questionTimeoutMs: opts.questionTimeoutMs,
  });

  const goalRunner = new GoalRunner({
    store,
    sessionView: (sessionId) => pipeline.sessionView(sessionId),
    driverFor,
    directoryOf: (sessionId) => pipeline.directoryOf(sessionId),
    hasPending: (sessionId) => permissionRequests.hasPending(sessionId),
    retryDelaysMs: opts.goalRetryDelaysMs,
  });

  const pipeline = createIngestPipeline({
    desktopDir,
    store,
    connections: conns,
    claims,
    createdDirs,
    touched,
    live,
    views,
    goalRunner,
    broadcast,
    isStopped: () => stopped,
    singleOpencode: (current) => bootstrap.singleOpencode(current),
  });

  const knownDirs = async (connectionId?: string): Promise<Map<string, { directory: string; name?: string }>> => {
    const dirs = new Map<string, { directory: string; name?: string }>();
    const selected = connectionId === undefined ? [...conns.values()] : [conns.get(connectionId)];
    for (const conn of selected) {
      if (!conn) continue;
      if (conn.directory && !dirs.has(conn.directory)) dirs.set(conn.directory, { directory: conn.directory });
      try {
        for (const workspace of await conn.listWorkspaces()) {
          if (workspace.directory && !dirs.has(workspace.directory)) {
            dirs.set(workspace.directory, { directory: workspace.directory, name: workspace.name });
          }
        }
      } catch {
        // a backend that cannot list projects still contributes its sessions
      }
    }
    for (const summary of store.listSessions({ exceptOrigins: bootstrap.hiddenOrigins() })) {
      if (connectionId !== undefined) {
        const owner = conns.connectionOf(summary.session_id);
        const belongs =
          owner === connectionId ||
          (owner === undefined && conns.size === 1 && summary.backend === selected[0]?.backend);
        if (!belongs) continue;
      }
      const workspace = summary.workspace;
      if (workspace && workspace !== "unknown" && workspace !== "no workspace" && !dirs.has(workspace)) {
        dirs.set(workspace, { directory: workspace });
      }
    }
    return dirs;
  };

  const sessionControl = makeSessionControl({
    connections: conns,
    claims,
    createdDirs,
    touched,
    goalRunner,
    directoryOf: pipeline.directoryOf,
    driverFor,
  });

  const { plugins, mcpTickets, bootPlugins, handlePluginRoute } = assemblePluginPlatform({
    desktopDir,
    webMode: web.enabled,
    extraPlugins: opts.plugins,
    safeModeOpt: opts.safeMode,
    store,
    connections: conns,
    sessionControl,
    permissionRequests,
    collector,
    broadcast,
    sessionView: pipeline.sessionView,
    directoryOf: pipeline.directoryOf,
    driverFor,
    resolveSessionId,
    knownDirs: () => knownDirs(),
    hiddenOrigins: () => bootstrap.hiddenOrigins(),
    isSyncing: () => pipeline.activeSyncs.size > 0 || pipeline.pendingSyncs.size > 0,
    mcpBaseUrl: () => `http://127.0.0.1:${server.port ?? 0}`,
  });

  const housekeeping = createHousekeeping({
    dbPath: maintenanceDirsInfo.dbPath,
    dir: maintenanceDirsInfo.dir,
    isBusy: () => live.hasActive() || pipeline.activeSyncs.size > 0,
    onCorrupt: () => broadcast({ type: "housekeeping.corrupt" }),
    onError: (entry) => collector.record({ source: "service", ...entry }),
  });

  const authorize = createAuthorizer({
    policyFor(sessionId) {
      const source = policySourceFor(sessionId);
      return source ? source(sessionId) : policyRuntime.policyForSession(sessionId);
    },
    askPermission(sessionId, tool, input, options) {
      return permissionRequests.askPermission(sessionId, tool, input, options);
    },
    approvalFor(sessionId, tool, input) {
      return plugins.toolApproval(sessionId, tool, input);
    },
    approved(sessionId, tool, input) {
      return plugins.toolApproved(sessionId, tool, input);
    },
    async nested(sessionId, tool, input) {
      return plugins.nestedToolCalls(sessionId, tool, input);
    },
    audit(sessionId, tool, verdict) {
      console.log(
        `[plugin-audit] ${tool.name} session=${sessionId} decision=${verdict.decision}` +
          (verdict.rule_id ? ` rule=${verdict.rule_id}` : "") +
          (verdict.reason ? ` (${verdict.reason})` : ""),
      );
    },
  });

  const releaseInside = (dir: string): Promise<void> =>
    releaseDirectorySessions(dir, {
      plugins,
      store,
      goalRunner,
      sessionView: pipeline.sessionView,
      directoryOf: pipeline.directoryOf,
      driverFor,
    });

  const { pluginsReady, pluginsInitMs, pluginProbes } = bootPlugins((ms) => {
    startupTimings.pluginsInitMs = ms;
  });

  const bootstrap = createConnectionBootstrap({
    db: opts.db,
    desktopDir,
    bootStarted,
    autoConnect: opts.autoConnect,
    autoConnectUsername: opts.autoConnectUsername,
    autoConnectPassword: opts.autoConnectPassword,
    autoConnectTimeoutMs: opts.autoConnectTimeoutMs,
    autoConnectPlacement: opts.autoConnectPlacement,
    autoConnectGeneration: opts.autoConnectGeneration,
    store,
    connections: conns,
    claims,
    policyRuntime,
    permissionRequests,
    collector,
    driverOrigins: pipeline.driverOrigins,
    pendingSyncs: pipeline.pendingSyncs,
    sinkFor: pipeline.sinkFor,
    syncDriver: pipeline.syncDriver,
    openMcp: () => mcpTickets.open(),
    probePluginDriver: (driver) => pluginProbes.probe(driver),
    isStopped: () => stopped,
  });

  const { recoverMs } = bootstrap.start();

  const router = createHttpRouter({
    desktopDir,
    maintenanceDir: maintenanceDirsInfo.dir,
    apiToken,
    web,
    policyFile: opts.policyFile,
    opencodeConfigDir: opts.opencodeConfigDir,
    store,
    schemaInfo,
    connections: conns,
    claims,
    createdDirs,
    touched,
    live,
    views,
    goalRunner,
    permissionRequests,
    policyRuntime,
    persistPolicy,
    plugins,
    pluginCapability: pluginProbes.capable,
    handlePluginRoute,
    authorize,
    collector,
    housekeeping,
    subscribers,
    broadcast,
    activeSyncs: pipeline.activeSyncs,
    pendingSyncs: pipeline.pendingSyncs,
    driverOrigins: pipeline.driverOrigins,
    syncDriver: pipeline.syncDriver,
    bootstrap,
    knownDirs,
    sessionView: pipeline.sessionView,
    directoryOf: pipeline.directoryOf,
    driverFor,
    releaseInside,
  });

  const listenStart = performance.now();
  const server = Bun.serve<TerminalLink | PluginSocketLink>({
    hostname: web.bindHost,
    port: opts.port ?? 0,
    idleTimeout: 0,
    maxRequestBodySize: MAX_REQUEST_BODY_BYTES,
    websocket: router.websocket,
    fetch: router.fetch,
  });

  const listenMs = Math.round(performance.now() - listenStart);
  const startupTimings: StartupTimings = {
    totalMs: Math.round(performance.now() - bootStarted),
    storeMs,
    recoverMs,
    pluginsInitMs,
    listenMs,
  };

  // The search index predates the CJK segmentation on an existing store, and
  // rebuilding it takes seconds on a large one (18.6 s at 300k events). That
  // must not sit in front of the window, so it runs here — after the port is
  // open.
  if (store.reindexPending()) {
    setTimeout(() => {
      const started = Date.now();
      void store
        .reindex()
        .then(() => {
          console.log(`search index rebuilt in ${Date.now() - started} ms`);
        })
        .catch((error: unknown) => {
          console.error("search index rebuild failed:", error);
        });
    }, 1000).unref?.();
  }

  return {
    port: server.port ?? (opts.port ?? 0),
    store,
    sink: pipeline.sink,
    startupTimings,
    pluginsReady,
    stop: () => {
      if (stopped) return;
      stopped = true;
      process.off("unhandledRejection", onUnhandledRejection);
      process.off("uncaughtException", onUncaughtException);
      housekeeping.stop();
      goalRunner.stop();
      collector.flush();
      bootstrap.stop();
      for (const conn of conns.values()) conn.stop();
      conns.clear();
      void plugins.stopAll();
      server.stop();
      store.close();
    },
  };
}

function userHome(): string {
  const home = process.env.HOME || process.env.USERPROFILE;
  return home && home.length > 0 ? home : ".";
}

export function main(): void {
  const home = userHome();
  const db = process.env.STRATA_DB ?? join(home, ".agent-strata", "events.db");
  const port = Number(process.env.STRATA_PORT ?? 7700);
  const policyFile = process.env.STRATA_POLICY ?? join(home, ".agent-strata", "policy.json");
  const placement = process.env.STRATA_OPENCODE_PLACEMENT;
  const exposed = webFromEnv(process.env, process.cwd());
  for (const warning of exposed.warnings) console.warn(warning);
  try {
    const svc = startService({
      db,
      port,
      policyFile,
      apiToken: process.env.STRATA_API_TOKEN,
      opencodeConfigDir: process.env.STRATA_OPENCODE_CONFIG_DIR,
      autoConnect: process.env.STRATA_OPENCODE_URL,
      autoConnectUsername: process.env.STRATA_OPENCODE_USERNAME,
      autoConnectPassword: process.env.STRATA_OPENCODE_PASSWORD,
      autoConnectGeneration: process.env.STRATA_OPENCODE_GENERATION,
      autoConnectPlacement: placement === "embed" || placement === "external" ? placement : undefined,
      web: exposed.web,
      bindHost: exposed.bindHost,
      uiDir: exposed.uiDir,
      webHosts: exposed.webHosts,
      webPassword: exposed.webPassword,
    });
    const t = svc.startupTimings;
    console.log(
      `agent-strata service listening on http://${exposed.bindHost}:${svc.port} (db: ${db}) [startup: total=${t.totalMs}ms, store=${t.storeMs}ms, recover=${t.recoverMs}ms, plugins_kickoff=${t.pluginsInitMs}ms, listen=${t.listenMs}ms]`,
    );
    void svc.pluginsReady.then(() => {
      console.log(`agent-strata plugins ready in ${svc.startupTimings.pluginsInitMs}ms`);
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    noteCrash(db, detail);
    console.error(error);
    process.exit(1);
  }
}

// `bun packages/service/src/index.ts` (tauri dev). The compiled sidecar does
// not use this: on Windows, bun --compile reports import.meta.main as false,
// so a binary that gated listen on the flag started, printed nothing, and
// exited. The shell then reported the port as taken.
if (import.meta.main) main();
