// Local HTTP service exposing the agent-strata horizontal layer to UIs.
// The desktop shell (Tauri) runs this as a sidecar and talks to it over
// localhost. One store file, many backend connections, SSE fan-out to clients.

import { existsSync, mkdirSync, readFileSync, unlinkSync, unwatchFile, watchFile, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { openStore, SCHEMA_VERSION, type AppendOptions, type Store, type StoreSchemaInfo } from "@agent-strata/store";
import { emptySessionView, projectSession, type SessionView } from "@agent-strata/projector";
import { allowTool, loadPolicy, type Policy } from "@agent-strata/policy";
import { createAuthorizer } from "./authorization";
import { createPolicyRuntime } from "./policy-runtime";
import { policyRoute } from "./policy-routes";
import { PermissionRequests } from "./permission-requests";
import { listRowOf } from "./session-list";
import { ConnectionRegistry } from "./connection-registry";
import { GoalRunner } from "./goal-runner";
import { sessionAutonomous } from "./goal";
import type { BackendDriver, BackendSink } from "./driver";
import { connectOpencodeDriver } from "./opencode-driver";
import { LiveOverlay } from "./live";
import { ViewCache } from "./views";
import { makeEvent, type EventInput } from "@agent-strata/schema";
import { connectAcpDriver } from "./acp-driver";
import { bootPlan, REMEMBERED_PROBE_MS } from "./boot-connect";
import { forgottenOrigins, sourceTable } from "./sources";
import { sameEndpoint } from "./connection-phase";
import { connectionRoute, type ConnectionAttempt } from "./connection-routes";
import {
  agentNameOf,
  connectionMemory,
  endpointOf,
  isEmbeddedOrigin,
  isLoopback,
  looksEmbedded,
  machineTier,
  sameServer,
  sessionOrigin,
  type ConnectBody,
} from "./connections";
import { extensionRoute } from "./extension-route";
import { providerRoute } from "./provider-auth";
import { probeV2Plugin } from "./plugin-probe";
import { maintenanceDirs } from "./maintenance";
import { createHousekeeping } from "./housekeeping";
import { createErrorCollector } from "./diagnostics/collector";
import { createRedactor } from "./diagnostics/redact";
import { diagnosticsRoute } from "./diagnostics/routes";
import { summarizeBrowserState } from "./diagnostics/bundle";
import { refused, shellCors } from "./shell-origin";
import {
  clientAddress,
  denialError,
  requestAdmitted,
  resolveWeb,
  stripApiPrefix,
  uiAsset,
  webAuthResponse,
  webFromEnv,
} from "./web";
import { queryTokenOk, readApiToken, tokenOk } from "./api-token";
import { writeSecureJson } from "./secure-write";
import { terminalClose, terminalMessage, terminalOpen, terminalRoute, terminalUpgrade, type TerminalLink } from "./terminal";
import { pathInside } from "./path-inside";
import { PluginHost, type RegisteredPlugin } from "./plugins/host";
import { builtinPlugins } from "./plugins/builtin";
import { pluginRoute } from "./plugins/routes";
import { isPluginSocketLink, pluginUpgrade, type PluginSocketLink } from "./plugins/upgrade";
import { mcpRoute } from "./plugins/mcp";
import { createMcpTickets } from "./plugins/tickets";
import { SessionClaims } from "./identity";
import { promptRoute } from "./prompt-routes";
import { makeSessionControl } from "./session-ops";
import { sessionRoute } from "./session-routes";
import { searchRoute } from "./search-routes";
import { delegateWorktree } from "./worktree-delegate";
import { skillRoute } from "./skill-routes";
import { mcpManageRoute } from "./mcp-routes";
import { eventRoute } from "./event-routes";
import { desktopRoute } from "./desktop-routes";
import { workspaceRoute } from "./workspace-routes";
import {
  autoConnectPlacement,
  readOpencodeMode,
  readOpencodeStatus,
  readWorktreeRoot,
} from "./opencode-status";

function logLine(message: string, data?: unknown): string {
  if (data === undefined) return message;
  let text: string;
  try {
    text = JSON.stringify(data);
  } catch {
    text = String(data);
  }
  return text.length > 2_000 ? `${message} ${text.slice(0, 2_000)}…` : `${message} ${text}`;
}

const MAX_REQUEST_BODY_BYTES = 80 * 1024 * 1024;

/**
 * A request slower than this is worth a log line: no answer is that
 * expensive, so the wait is the event loop being busy elsewhere.
 */
const SLOW_REQUEST_MS = 2_000;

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
   * registering it here rather than in `builtinPlugins` keeps a proof of the
   * architecture out of what a user installs, while still letting the suite
   * exercise the real routes.
   */
  plugins?: RegisteredPlugin[];
  /** Skip plugin autostart without changing saved choices; plugins can be enabled one by one in Settings. */
  safeMode?: boolean;
}

export interface RunningService {
  port: number;
  store: Store;
  sink: BackendSink;
  stop: () => void;
}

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
  //
  // Bun ends the process on an unhandled rejection, and this service has a
  // great many of them: writes to the store, the projection, the SSE fan-out,
  // the goal runner, the plugin host. One missed catch used to mean the reader
  // came back to a dead service and a red line, with nothing to say why. The
  // rejection is still an error and still goes in the log — it just does not
  // get to be the last thing the process does.
  const onUnhandledRejection = (reason: unknown) => {
    console.error("agent-strata service: unhandled rejection:", reason);
    const isZod = Boolean(reason && typeof reason === "object" && (reason as { name?: unknown }).name === "ZodError");
    collector.record({
      source: "service",
      error: reason,
      ...(isZod ? { code: "schema.drift", kind: "bug" as const } : {}),
    });
  };
  // A real throw is different: the process cannot be trusted after one, so it
  // exits — but the reason is written down first, and the page asks the shell
  // to start it again.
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
  const store = openStore(opts.db ?? ":memory:", { migrationBackupDir: maintenanceDirsInfo.backupDir });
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
    // A disconnected server's folders go with its sessions: left behind, one
    // was an empty project whose new session opened on whichever server was
    // the default, where the path need not exist.
    for (const summary of store.listSessions({ exceptOrigins: hiddenOrigins() })) {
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
  const loadPolicyFile = (): Policy | undefined => {
    if (!opts.policyFile) return undefined;
    try {
      return loadPolicy(JSON.parse(readFileSync(opts.policyFile, "utf8")));
    } catch {
      return undefined;
    }
  };
  const policyRuntime = createPolicyRuntime(loadPolicyFile(), (sessionId) => parentOf(sessionId));
  const policyForSession = policyRuntime.policyForSession;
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
  let rememberAlways = (_tool: string): void => {};
  const permissionRequests = new PermissionRequests({
    store,
    sessionView: (sessionId) => sessionView(sessionId),
    pendingQuestions: (sessionId) => listRowOf(sessionId, { views, live, sessionView }).questions,
    driverFor: (sessionId) => driverFor(sessionId),
    directoryOf: (sessionId) => directoryOf(sessionId),
    rememberAlways: (tool) => rememberAlways(tool),
    waiting: (ask) => broadcast({ type: "permission.waiting", ...ask }),
    questionTimeoutMs: opts.questionTimeoutMs,
  });
  const goalRunner = new GoalRunner({
    store,
    sessionView: (sessionId) => sessionView(sessionId),
    driverFor: (sessionId) => driverFor(sessionId),
    directoryOf: (sessionId) => directoryOf(sessionId),
    hasPending: (sessionId) => permissionRequests.hasPending(sessionId),
    retryDelaysMs: opts.goalRetryDelaysMs,
  });
  const subscribers = new Set<(payload: unknown) => void>();
  const broadcast = (payload: unknown) => {
    for (const fn of subscribers) fn(payload);
  };
  rememberAlways = (tool) => {
    const next = allowTool(policyRuntime.shared, tool);
    if (next === policyRuntime.shared) return;
    policyRuntime.setShared(next);
    persistPolicy();
    broadcast({ type: "policy.changed" });
  };
  const live = new LiveOverlay();
  const views = new ViewCache(store);
  const plugins = new PluginHost({
    dataDir: desktopDir,
    logger: {
      info: (message, data) => console.log(logLine(message, data)),
      warn: (message, data) => console.warn(logLine(message, data)),
      error: (message, data) => {
        const formatted = logLine(message, data);
        console.error(formatted);
        const match = /^\[plugin:([^\]]+)\]/.exec(message) ?? /\bplugin\s+([a-z0-9._-]+)\b/i.exec(message);
        const pluginId = match?.[1];
        collector.record({
          source: pluginId ? `plugin:${pluginId}` : "service",
          error: data instanceof Error ? data : new Error(formatted),
          context: pluginId ? { plugin: pluginId } : undefined,
        });
      },
    },
    workspaceOf: (sessionId) => directoryOf(sessionId) ?? driverFor(sessionId)?.directory,
    resolveSession: (given) => resolveSessionId(given),
    pendingCall: (sessionId, toolName) => {
      try {
        const view = sessionView(sessionId);
        let found: { call_id: string; ts?: string } | undefined;
        for (const turn of view.turns) {
          for (const call of turn.tool_calls) {
            if (call.tool !== toolName || call.status !== "pending") continue;
            found = { call_id: call.call_id, ts: call.ts };
          }
        }
        return found?.call_id;
      } catch {
        return undefined;
      }
    },
    onStreamEvent: (event) => broadcast(event),
    onProgress: (progress) => {
      broadcast({
        type: "tool.progress",
        session_id: progress.session_id,
        plugin_id: progress.plugin_id,
        tool: progress.tool,
        call_id: progress.call_id,
        message: progress.message,
        percent: progress.percent,
        data: progress.data,
      });
    },
  });
  for (const extra of opts.plugins ?? []) plugins.register(extra);
  const sessionControl = makeSessionControl({
    connections: conns,
    claims,
    createdDirs,
    touched,
    goalRunner,
    directoryOf: (sessionId) => directoryOf(sessionId),
    driverFor: (sessionId) => driverFor(sessionId),
  });
  for (const builtin of builtinPlugins({
    dataDir: desktopDir,
    webMode: web.enabled,
    isLocalSession: (sessionId) => {
      const driver = driverFor(sessionId);
      if (driver?.nativeId(sessionId)) return machineTier(driver.backend, driver.baseUrl) === "local";
      // No live driver (the backend is gone, or a test seeded a finished
      // session): fall back to the origin recorded with the session. An
      // unknown origin is not local — this gate only fails closed.
      const origin = store.listSessions({ sessionId, limit: 1 })[0]?.origin;
      if (!origin) return false;
      if (isEmbeddedOrigin(origin) || origin.startsWith("acp:")) return true;
      return origin.startsWith("opencode:") && isLoopback(origin.slice("opencode:".length));
    },
    isAutonomousSession: (sessionId) => {
      try {
        return sessionAutonomous(sessionView(sessionId));
      } catch {
        return false;
      }
    },
    workspaceOf: (sessionId) => directoryOf(sessionId) ?? driverFor(sessionId)?.directory,
    workspaces: async () => [...(await knownDirs()).keys()],
    isPending: (sessionId, requestId) => permissionRequests.pendingAsks.get(requestId)?.session_id === sessionId,
    pendingToolAsk: (sessionId, session) => permissionRequests.pendingToolAsk(sessionId, session),
    // Declared further down in this function, so it is read lazily — the
    // plugin asks per request, long after startService has finished.
    hiddenOrigins: () => hiddenOrigins(),
    terminalRemoteOf: (sessionId) => {
      const driver = driverFor(sessionId);
      const terminal = driver?.extension?.terminal;
      if (!driver?.nativeId(sessionId) || !terminal) return undefined;
      // A loopback backend shares this machine — a local spawn is both
      // correct there and strictly more capable (signals, exit codes).
      if (isLoopback(driver.baseUrl)) return undefined;
      const directory = directoryOf(sessionId) ?? driver.directory;
      return directory ? { api: terminal, directory } : undefined;
    },
    sessions: {
      list: (opts) => store.listSessions(opts),
      searchSessions: (query, opts) =>
        store.searchSessionsAsync(query, { ...opts, exceptOrigins: hiddenOrigins() }),
      indexState: () => ({
        partial: store.reindexing(),
        syncing: activeSyncs.size > 0 || pendingSyncs.size > 0,
      }),
      view: (sessionId) => sessionView(sessionId),
    },
    worktree: {
      delegate: async (sessionId, task, name) => {
        const directory = directoryOf(sessionId) ?? driverFor(sessionId)?.directory;
        if (!directory) throw new Error("this session has no workspace");
        const connectionId = sessionControl.connectionOf(sessionId);
        if (!connectionId) throw new Error("this session has no connected backend");
        const driver = conns.get(connectionId);
        if (!driver) throw new Error("this session has no connected backend");
        return delegateWorktree({
          directory,
          connectionId,
          backend: driver.backend,
          baseUrl: driver.baseUrl,
          task,
          name,
          stateDir: desktopDir,
          root: readWorktreeRoot(desktopDir),
          control: sessionControl,
        });
      },
    },
    sessionControl,
  })) {
    plugins.register(builtin);
  }
  plugins.onChange(() => broadcast({ type: "plugins.changed" }));

  const mcpTickets = createMcpTickets({
    baseUrl: () => `http://127.0.0.1:${server.port ?? 0}`,
  });
  const activeSyncs = new Map<string, { done: number; total: number }>();
  const housekeeping = createHousekeeping({
    dbPath: maintenanceDirsInfo.dbPath,
    dir: maintenanceDirsInfo.dir,
    isBusy: () => live.hasActive() || activeSyncs.size > 0,
    onCorrupt: () => broadcast({ type: "housekeeping.corrupt" }),
    onError: (entry) => collector.record({ source: "service", ...entry }),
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
  const pendingSyncs = new Set<string>();
  /** the origin each connection writes its sessions under — the server identity a sync reconciles against */
  const driverOrigins = new Map<string, string>();
  conns.locate({
    originOf: (sessionId) => store.sessionOrigin(sessionId) ?? undefined,
    serves: (origin, driver) => sameServer(origin, driverOrigins.get(driver.id), false),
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
      if (announced || stopped) return;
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
          const legacy = singleOpencode(driver.baseUrl);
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

  const json = (data: unknown, status = 200) =>
    new Response(JSON.stringify(data), {
      status,
      headers: { "content-type": "application/json" },
    });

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

  const resolveSessionId = (given: string): string => conns.resolveSessionId(given);
  const authorize = createAuthorizer({
    policyFor(sessionId) {
      const source = policySourceFor(sessionId);
      return source ? source(sessionId) : policyForSession(sessionId);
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

  const directoryOf = (casfId: string): string | undefined => {
    try {
      const workspace = sessionView(casfId).workspace;
      if (workspace && workspace !== "unknown" && workspace !== "no workspace") return workspace;
    } catch {
      // session has no events yet
    }
    return undefined;
  };
  const driverFor = (casfId: string): BackendDriver | undefined => conns.driverFor(casfId);
  const policySourceFor = (casfId: string): ((sessionId: string) => Policy | undefined) | undefined =>
    conns.policySourceFor(casfId);

  const settle = async (sessionId: string): Promise<void> => {
    const until = Date.now() + 5_000;
    while (Date.now() < until) {
      try {
        if (!sessionView(sessionId).busy) return;
      } catch {
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
  };

  const releaseInside = async (dir: string): Promise<void> => {
    const disposed = new Set<string>();
    const terminalsClosed = new Set<string>();
    await plugins.releaseDirectory(dir);
    const sessions = store.listSessions();
    const parents = new Map<string, string | undefined>();
    for (const summary of sessions) {
      try {
        parents.set(summary.session_id, sessionView(summary.session_id).parent_session_id);
      } catch {
        // a session with no events yet has no parent to read
      }
    }
    const doomed = new Set(
      sessions.filter((summary) => summary.workspace && pathInside(dir, summary.workspace)).map((summary) => summary.session_id),
    );
    let grew = doomed.size > 0;
    while (grew) {
      grew = false;
      for (const summary of sessions) {
        const parent = parents.get(summary.session_id);
        if (parent && doomed.has(parent) && !doomed.has(summary.session_id)) {
          doomed.add(summary.session_id);
          grew = true;
        }
      }
    }
    for (const summary of sessions) {
      if (!doomed.has(summary.session_id)) continue;
      const workspace =
        summary.workspace && summary.workspace !== "unknown" && summary.workspace !== "no workspace"
          ? summary.workspace
          : undefined;
      const inFolder = workspace !== undefined && pathInside(dir, workspace);
      const where = workspace ?? directoryOf(summary.session_id);
      goalRunner.pause(summary.session_id);
      const conn = driverFor(summary.session_id);
      if (!conn) continue;
      const terminal = conn.extension?.terminal;
      if (terminal && workspace && inFolder && !terminalsClosed.has(workspace)) {
        terminalsClosed.add(workspace);
        const shells = await terminal.list(workspace).catch(() => []);
        for (const shell of shells) await terminal.remove(workspace, shell.id).catch(() => {});
      }
      if (!conn.capabilities.abort) continue;
      const native = conn.nativeId(summary.session_id);
      if (!native) continue;
      await conn.abort(native, where).catch(() => {});
      await settle(summary.session_id);
      if (inFolder && workspace && !disposed.has(workspace)) {
        disposed.add(workspace);
        await conn.extension?.dispose?.(workspace).catch(() => {});
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
  };

  const parentOf = (casfId: string): string | undefined => {
    try {
      return sessionView(casfId).parent_session_id;
    } catch {
      return undefined;
    }
  };
  const memory = connectionMemory(opts.db);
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
    const env = opts.autoConnectGeneration;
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
  const beginAttempt = (body: ConnectBody) => {
    const endpoint = endpointOf(body);
    attempts.set(endpoint, { endpoint, backend: body.backend ?? "opencode", phase: "retrying" });
  };
  const failAttempt = (body: ConnectBody, error: unknown, settle: boolean) => {
    const endpoint = endpointOf(body);
    const current = attempts.get(endpoint);
    if (current?.phase === "retrying" && !settle) return;
    const message = error instanceof Error ? error.message : String(error);
    attempts.set(endpoint, {
      endpoint,
      backend: body.backend ?? "opencode",
      phase: "failed",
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

  /**
   * What a live probe of the backend's tool table found, per connection.
   *
   * The shim registers this service's plugin tools into the backend's own
   * table, so asking the backend which tools it has answers the capability
   * question directly instead of inferring it from the address: a remote
   * machine that genuinely carries the shim reads as capable, and a loopback
   * server started with a foreign config reads as not. A missing entry is an
   * inconclusive probe (old backend without the endpoint, or a hiccup), which
   * the reader treats by falling back to where the machine is.
   */
  const pluginProbes = new Map<string, boolean>();
  const probePluginTools = (driver: BackendDriver) => {
    if (driver.backend !== "opencode") return;
    const ext = driver.extension;
    if (ext?.kind !== "opencode") return;
    void (async () => {
      try {
        // The comparison set is this service's own table, and that table is
        // only complete once the plugins have finished starting — probe too
        // early and an empty set reads every backend as incapable.
        await pluginsReady;
        if (ext.apiVersion === "v2") {
          // v2 has no tool-id list. Its plugins load asynchronously, so a cold
          // catalog needs the same short client-side wait as OpenCode's CLI.
          await probeV2Plugin(
            async () => {
              const res = await ext.get("/plugin", new URLSearchParams(), driver.directory);
              return res.ok ? ((await res.json()) as unknown) : undefined;
            },
            (active) => pluginProbes.set(driver.id, active),
          );
          return;
        }
        const res = await ext.get("/experimental/tool/ids", new URLSearchParams(), driver.directory);
        if (!res.ok) return;
        const ids = (await res.json()) as unknown;
        if (!Array.isArray(ids)) return;
        const names = new Set(plugins.toolTable().map((entry) => entry.name));
        if (names.size === 0) return;
        pluginProbes.set(driver.id, ids.some((id) => typeof id === "string" && names.has(id)));
      } catch {
        // An inconclusive probe says nothing; the locality inference below stands in.
      }
    })();
  };
  const shouldReloadPlugins = (conn: BackendDriver): boolean => {
    if (conn.backend !== "opencode" || !conn.extension?.reloadPlugins) return false;
    const probed = pluginProbes.get(conn.id);
    if (probed !== undefined) return probed;
    return machineTier(conn.backend, conn.baseUrl) === "local";
  };
  const reloadPluginBackends = async (): Promise<void> => {
    const targets = [...conns.values()].filter(shouldReloadPlugins);
    if (targets.length === 0) return;
    await Promise.all(
      targets.map(async (conn) => {
        try {
          await conn.extension!.reloadPlugins!();
          probePluginTools(conn);
        } catch (error) {
          console.warn(
            `opencode plugin reload failed on ${conn.id}:`,
            error instanceof Error ? error.message : String(error),
          );
        }
      }),
    );
  };
  const inflightConnects = new Map<string, Promise<{ id: string; indexed: number }>>();
  const dismissedEmbedded = new Map<string, string>();
  const connectBackend = (body: ConnectBody): Promise<{ id: string; indexed: number }> => {
    if (stopped) return Promise.reject(new Error("service is stopped"));
    const key = endpointOf(body);
    const pending = inflightConnects.get(key);
    if (pending) return pending;
    const job = connectOnce(body).finally(() => inflightConnects.delete(key));
    inflightConnects.set(key, job);
    return job;
  };
  const connectOnce = async (body: ConnectBody): Promise<{ id: string; indexed: number }> => {
    if (stopped) throw new Error("service is stopped");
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
        openMcp: () => mcpTickets.open(),
      });
    } else {
      throw new Error(`backend ${backend} is not registered`);
    }
    if (stopped) {
      driver.stop();
      throw new Error("service is stopped");
    }
    conns.add(driver, policy, body.password);
    driverOrigins.set(driver.id, origin);
    probePluginTools(driver);
    pendingSyncs.add(driver.id);
    let indexed: string[] = [];
    try {
      indexed = await driver.indexSessions();
      conns.ownMany(indexed, driver.id);
    } catch (error) {
      console.error(`index sessions on ${driver.id} failed: ${error}`);
    }
    if (stopped) {
      driver.stop();
      throw new Error("service is stopped");
    }
    void syncDriver(driver).catch((error) => console.error(`sync ${driver.id} failed: ${error}`));
    finishAttempt(endpoint);
    // A connection that just landed knows which generation it is under, and
    // that is the authority over the file the desktop writes.
    if (backend === "opencode") recoverEmbedded();
    return { id: driver.id, indexed: indexed.length };
  };

  const withEmbeddedCredentials = (body: ConnectBody): ConnectBody => {
    if (body.password) return body;
    if (body.placement !== "embed" && body.credentials !== "opencode-status") return body;
    const status = readOpencodeStatus(desktopDir);
    if (!status.url || !status.username || !status.password) return body;
    if (!sameEndpoint(status.url, body.baseUrl ?? "")) return body;
    return { ...body, username: status.username, password: status.password };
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
    // Which embedded generation is alive right now. The same answer the
    // connect used, so the two never disagree about who owns the runs.
    const generation = embeddedGeneration(status);
    if (!generation) return;
    const endpoint = opts.autoConnect ?? status.url;
    const current = sessionOrigin(
      { backend: "opencode", placement: "embed", baseUrl: endpoint, apiVersion: status.apiVersion },
      generation,
    );
    // The opencode servers that are alive right now.
    //
    // A record no live server has claimed belongs to one that is gone. The
    // claim is the origin a connection writes when it sees the session, so
    // this asks a fact rather than guessing from how many addresses the
    // store remembers — a remembered address that no longer answers is not
    // an owner, and treating it as one left the very marks this exists for
    // standing forever.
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

  const placement = autoConnectPlacement(opts, desktopDir);
  const remembered = memory.pruneEmbedded(placement, opts.autoConnect);
  // After the prune: the address the previous run used is gone by now, and
  // counting it would make a store with one opencode look like it has two —
  // which is what keeps the records nobody claims from being corrected.
  recoverEmbedded();
  const boot: ConnectBody[] = opts.autoConnect
    ? [
        {
          baseUrl: opts.autoConnect,
          username: opts.autoConnectUsername,
          password: opts.autoConnectPassword,
          placement,
          apiVersion: readOpencodeStatus(desktopDir).apiVersion,
        },
        ...remembered.filter((conn) => endpointOf(conn) !== opts.autoConnect).map(withEmbeddedCredentials),
      ]
    : remembered.map(withEmbeddedCredentials);
  for (const { body, mode } of bootPlan(boot, opts.autoConnect)) {
    const endpoint = endpointOf(body);
    const deadline = Date.now() + (opts.autoConnectTimeoutMs ?? 15_000);
    beginAttempt(body);
    void (async () => {
      for (;;) {
        try {
          const { id } = await connectBackend(
            mode === "once" ? { ...body, connectTimeoutMs: REMEMBERED_PROBE_MS } : body,
          );
          memory.remember(body);
          console.log(`auto-connected backend ${id}`);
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

  const reconcileEmbedded = () => {
    if (stopped || readOpencodeMode(desktopDir) !== "embed") return;
    recoverEmbedded();
    const status = readOpencodeStatus(desktopDir);
    const url = status.url;
    if (status.state !== "running" || !url || !status.username || !status.password) return;
    if (dismissedEmbedded.get(url) === status.password) return;
    const current = [...conns.values()].find((conn) => conn.baseUrl === url);
    if (current) {
      if (conns.passwordOf(current.id) === status.password) return;
      current.stop();
      conns.remove(current.id);
      pluginProbes.delete(current.id);
      claims.release(current.id);
    }
    if (attempts.has(url)) return;
    const body: ConnectBody = {
      baseUrl: url,
      username: status.username,
      password: status.password,
      placement: "embed",
      name: "embedded",
    };
    beginAttempt(body);
    void connectBackend(body)
      .then(() => memory.remember(body))
      .catch((error) => failAttempt(body, error, true));
  };
  const statusFile = join(desktopDir, "opencode-status.json");
  let reconcileTimer: ReturnType<typeof setTimeout> | undefined;
  const onStatusChange = () => {
    if (stopped) return;
    clearTimeout(reconcileTimer);
    reconcileTimer = setTimeout(reconcileEmbedded, 200);
  };
  try {
    const statusWatcher = watchFile(statusFile, { interval: 200 }, onStatusChange);
    statusWatcher.unref();
  } catch {
    // No desktop directory to watch; the interval below still catches up.
  }
  const reconcilePoll = setInterval(reconcileEmbedded, 10_000);
  reconcilePoll.unref?.();
  reconcileEmbedded();

  async function route(req: Request, url: URL): Promise<Response> {
    const path = url.pathname;
    if (path === "/health") return json({ ok: true, conns: conns.size });

    const desktop = await desktopRoute(req, path, { desktopDir, knownDirs });
    if (desktop) return desktop;

    const search = await searchRoute(req, path, {
      store,
      hiddenOrigins,
      syncing: () => activeSyncs.size > 0 || pendingSyncs.size > 0,
    });
    if (search) return search;

    const session = await sessionRoute(req, path, {
      store,
      connections: conns,
      claims,
      permissions: permissionRequests,
      views,
      live,
      plugins,
      createdDirs,
      touched,
      goalRunner,
      sessionView,
      directoryOf,
      driverFor,
      broadcast,
      sources,
      hiddenOrigins,
    });
    if (session) return session;

    const diagnostics = await diagnosticsRoute(req, url, {
      dir: maintenanceDirsInfo.dir,
      desktopDir,
      collector,
      housekeeping,
      schemaInfo,
      chromeExtension: async () => {
        const res = await plugins.route("browser", new Request("http://127.0.0.1/internal/state"), "/state");
        if (!res || !res.ok) return { pluginRunning: false };
        const raw: unknown = await res.json().catch(() => null);
        return summarizeBrowserState(raw);
      },
      connections: () =>
        [...conns.values()].map((c) => ({
          id: c.id,
          name: c.name,
          backend: c.backend,
          baseUrl: c.baseUrl,
          status: "connected",
        })),
    });
    if (diagnostics) return diagnostics;

    const events = await eventRoute(req, path, { store, views, live, sessionView, subscribers, activeSyncs });
    if (events) return events;

    const workspace = await workspaceRoute(req, path, {
      desktopDir,
      knownDirs,
      workspaceTallies: () => store.workspaceTallies({ exceptOrigins: hiddenOrigins() }),
      releaseInside,
      // Read per request: the setting lives in a file the settings page
      // writes, and a value captured at boot would be ignored until restart.
      worktreeRoot: () => readWorktreeRoot(desktopDir),
    });
    if (workspace) return workspace;

    const connection = await connectionRoute(req, path, {
      connections: conns,
      pluginProbes,
      sourceOf: (id) => {
        const origin = driverOrigins.get(id);
        return origin ? sources()(origin) : undefined;
      },
      attempts,
      activeSyncs,
      pendingSyncs,
      desktopDir,
      memory,
      dismissedEmbedded,
      claims,
      connectBackend,
      withEmbeddedCredentials,
      syncDriver,
      failAttempt,
    });
    if (connection) return connection;

    const hasRunningSessions = (connectionId: string): boolean =>
      store.runningSessions().some((row) => conns.driverFor(row.session_id)?.id === connectionId);

    const skills = await skillRoute(req, path, {
      connections: conns,
      desktopDir,
      opencodeConfigDir: opts.opencodeConfigDir,
      knownDirs,
      hasRunningSessions,
    });
    if (skills) return skills;

    const mcpManage = await mcpManageRoute(req, path, {
      connections: conns,
      opencodeConfigDir: opts.opencodeConfigDir,
      knownDirs,
      hasRunningSessions,
    });
    if (mcpManage) return mcpManage;

    const policy = await policyRoute(req, path, {
      runtime: policyRuntime,
      store,
      policyFile: opts.policyFile,
      persist: persistPolicy,
      broadcast,
    });
    if (policy) return policy;

    const prompted = await promptRoute(req, path, permissionRequests);
    if (prompted) return prompted;

    const terminal = await terminalRoute(req, url, ownedTerminal);
    if (terminal) return terminal;

    const pluginHit = await pluginRoute(req, url, {
      host: plugins,
      resolveSession: resolveSessionId,
      mcp: (request, target) =>
        mcpRoute(request, target, {
          host: plugins,
          tools: () => plugins.toolTable(),
          execute: async (pluginId, tool, sessionId, input, signal, callId) => {
            const found = plugins.resolveTool(pluginId, tool);
            if (!found) throw new Error(`no tool ${pluginId}_${tool}`);
            const verdict = await authorize(sessionId, found.entry, input);
            if (!verdict.allow) throw new Error(verdict.error);
            const result = await plugins.callTool(pluginId, tool, { callId, sessionId, input, signal });
            return { output: result.output, isError: result.isError, attachments: result.attachments };
          },
          sessionOf: (ticket) => mcpTickets.sessionOf(ticket),
          json,
        }),
      authorize,
      directoryOf,
      json,
      onChanged: (listener) => plugins.onChange(listener),
      ready: pluginsReady,
      onToolsChanged: reloadPluginBackends,
    });
    if (pluginHit) return pluginHit;

    const providers = await providerRoute(req, path, (id) => conns.get(id)?.extension?.providers);
    if (providers) return providers;

    const extension = await extensionRoute(req, url, {
      web: web.reach,
      connection: (id) => conns.get(id),
      session: (casfId) => {
        const driver = driverFor(casfId);
        if (!driver?.nativeId(casfId)) return undefined;
        const directory = directoryOf(casfId);
        return directory ? { driver, directory } : undefined;
      },
    });
    if (extension) return extension;

    return json({ error: "not found" }, 404);
  }

  const ownedTerminal = (casfId: string) => {
    const driver = driverFor(casfId);
    const terminal = driver?.extension?.terminal;
    if (!driver?.nativeId(casfId) || !terminal) return undefined;
    const directory = directoryOf(casfId);
    return directory ? { directory, terminal } : undefined;
  };

  const safeMode =
    opts.safeMode === true ||
    process.env.STRATA_SAFE_MODE === "1" ||
    existsSync(join(desktopDir, "safe-mode"));
  const pluginsReady = plugins.startAll({ safeMode }).catch((error: unknown) => {
    console.error("plugins failed to start:", error);
  });

  const server = Bun.serve<TerminalLink | PluginSocketLink>({
    hostname: web.bindHost,
    port: opts.port ?? 0,
    idleTimeout: 0,
    maxRequestBodySize: MAX_REQUEST_BODY_BYTES,
    websocket: {
      open(ws) {
        if (isPluginSocketLink(ws.data)) {
          try {
            ws.data.handlers.open?.(ws);
          } catch {
            ws.close();
          }
          return;
        }
        terminalOpen(ws as unknown as Parameters<typeof terminalOpen>[0]);
      },
      message(ws, message) {
        if (isPluginSocketLink(ws.data)) {
          try {
            ws.data.handlers.message?.(ws, message);
          } catch {
            ws.close();
          }
          return;
        }
        terminalMessage(ws as unknown as Parameters<typeof terminalMessage>[0], message);
      },
      close(ws) {
        if (isPluginSocketLink(ws.data)) {
          try {
            ws.data.handlers.close?.(ws);
          } catch {}
          return;
        }
        terminalClose(ws as unknown as Parameters<typeof terminalClose>[0]);
      },
    },
    async fetch(req, server) {
      const allow = {
        vary: "origin",
        "x-content-type-options": "nosniff",
        ...shellCors(req.headers.get("origin")),
      };
      const url = new URL(req.url);
      if (web.enabled) url.pathname = stripApiPrefix(url.pathname);
      const isUpgrade = req.headers.get("upgrade")?.toLowerCase() === "websocket";
      // A Chrome extension's Origin is not this page's origin, and it should
      // not be: the extension is a separately paired program. Let its named
      // upgrade path through the page-origin gate and let the plugin do the
      // checking (it insists on loopback plus its own credential). Every
      // other request still goes through the gate below.
      const selfAuthenticatedBridge = isUpgrade && plugins.selfAuthenticatedUpgrade(url.pathname);
      if (!selfAuthenticatedBridge && refused(req, web.reach)) {
        return Response.json({ error: "forbidden" }, { status: 403, headers: allow });
      }
      const declared = Number(req.headers.get("content-length") ?? "");
      if (Number.isFinite(declared) && declared > MAX_REQUEST_BODY_BYTES) {
        return Response.json({ error: "request body too large" }, { status: 413, headers: allow });
      }
      if (req.method === "OPTIONS") {
        return new Response(null, {
          status: 204,
          headers: {
            ...allow,
            "access-control-allow-methods": "GET,POST,PUT,DELETE,OPTIONS",
            "access-control-allow-headers": "authorization, x-strata-token, content-type",
          },
        });
      }
      // The login page is this response. It has to arrive before the password
      // is known, and a missing asset must fall through rather than become it.
      if (web.uiDir && req.method === "GET") {
        const asset = uiAsset(web.uiDir, url.pathname);
        if (asset) {
          for (const [key, value] of Object.entries(allow)) asset.headers.set(key, value);
          return asset;
        }
      }
      // Auth routes exist only in web mode. On the desktop service they would
      // otherwise be a door that does not ask for the capability token.
      if (web.enabled) {
        const ip = clientAddress(req, server.requestIP(req)?.address);
        const authed = await webAuthResponse(req, url.pathname, web.auth, ip);
        if (authed) {
          for (const [key, value] of Object.entries(allow)) authed.headers.set(key, value);
          return authed;
        }
      }
      const upgrade = isUpgrade;
      const browserless =
        upgrade || url.pathname === "/stream" || /^\/plugins\/[a-z][a-z0-9-]*\/events$/.test(url.pathname);
      const ticket = url.pathname === "/plugins/mcp";
      const health = req.method === "GET" && url.pathname === "/health";
      // A plugin that names its own WebSocket subpath as self-authenticated
      // is admitted without the shared token: the caller is a separately
      // paired program (a Chrome extension) which cannot hold it. The plugin
      // checks the peer, Origin and credential itself; the host only decides
      // whether the manifest opted this subpath out.
      const selfAuthenticated = upgrade && plugins.selfAuthenticatedUpgrade(url.pathname);
      const admitted = requestAdmitted({
        health,
        ticket: ticket || selfAuthenticated,
        tokenConfigured: !!apiToken,
        tokenOk: !!apiToken && (tokenOk(req, apiToken) || (browserless && queryTokenOk(url, apiToken))),
        passwordRequired: web.auth.required,
        sessionOk: web.auth.ok(req.headers.get("cookie")),
      });
      if (!admitted) {
        return Response.json({ error: denialError(web.auth.required) }, { status: 401, headers: allow });
      }
      let res: Response;
      const started = performance.now();
      if (
        req.method !== "GET" &&
        req.method !== "HEAD" &&
        req.method !== "OPTIONS" &&
        url.pathname !== "/diagnostics/errors"
      ) {
        housekeeping.noteActivity();
      }
      try {
        const upgraded = terminalUpgrade(req, url, server as Parameters<typeof terminalUpgrade>[2], ownedTerminal);
        if (upgraded === "upgraded") return undefined;
        const plugin = upgraded ? undefined : await pluginUpgrade(req, url, server as Parameters<typeof pluginUpgrade>[2], plugins);
        if (plugin === "upgraded") return undefined;
        res = upgraded ?? plugin ?? (await route(req, url));
      } catch (error) {
        console.error(`route ${req.method} ${url.pathname} failed:`, error);
        const isZod = Boolean(error && typeof error === "object" && (error as { name?: unknown }).name === "ZodError");
        collector.record({
          source: "service",
          error,
          ...(isZod ? { code: "schema.drift", kind: "bug" as const } : {}),
          context: { route: `${req.method} ${url.pathname}` },
        });
        res = json({ error: String(error) }, 500);
      }
      // A request that waits seconds for its response is the event loop being
      // busy elsewhere, not the route being slow — which is exactly the
      // degradation that otherwise only shows up as "the app feels stuck".
      // The log line is the first place that slowdown becomes visible.
      const took = performance.now() - started;
      if (took >= SLOW_REQUEST_MS && url.pathname !== "/stream") {
        console.log(`slow request: ${req.method} ${url.pathname} took ${Math.round(took)} ms`);
      }
      for (const [key, value] of Object.entries(allow)) res.headers.set(key, value);
      return res;
    },
  });

  // The search index predates the CJK segmentation on an existing store, and
  // rebuilding it takes seconds on a large one (18.6 s at 300k events). That
  // must not sit in front of the window, so it runs here — after the port is
  // open. `reindex` yields between chunks, so requests are answered while it
  // works; the earlier `setTimeout` form only delayed the start of one long
  // synchronous run, which froze the service instead of the startup.
  // A failure is not fatal: the marker stays absent and the next start retries.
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
    sink,
    stop: () => {
      if (stopped) return;
      stopped = true;
      process.off("unhandledRejection", onUnhandledRejection);
      process.off("uncaughtException", onUncaughtException);
      housekeeping.stop();
      goalRunner.stop();
      collector.flush();
      clearTimeout(reconcileTimer);
      clearInterval(reconcilePoll);
      unwatchFile(statusFile, onStatusChange);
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
    console.log(`agent-strata service listening on http://${exposed.bindHost}:${svc.port} (db: ${db})`);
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
