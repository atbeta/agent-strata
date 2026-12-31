import type { Server, ServerWebSocket } from "bun";
import type { SessionView } from "@agent-strata/projector";
import type { Store, StoreSchemaInfo } from "@agent-strata/store";
import { queryTokenOk, tokenOk } from "./api-token";
import type { createAuthorizer } from "./authorization";
import type { ConnectionBootstrap } from "./connection-bootstrap";
import type { ConnectionRegistry } from "./connection-registry";
import { connectionRoute } from "./connection-routes";
import { desktopRoute } from "./desktop-routes";
import { summarizeBrowserState } from "./diagnostics/bundle";
import type { createErrorCollector } from "./diagnostics/collector";
import { diagnosticsRoute } from "./diagnostics/routes";
import type { BackendDriver } from "./driver";
import { eventRoute } from "./event-routes";
import { extensionRoute } from "./extension-route";
import type { GoalRunner } from "./goal-runner";
import type { createHousekeeping } from "./housekeeping";
import type { SessionClaims } from "./identity";
import type { LiveOverlay } from "./live";
import { mcpManageRoute } from "./mcp-routes";
import { readWorktreeRoot } from "./opencode-status";
import type { PermissionRequests } from "./permission-requests";
import type { PluginHost } from "./plugins/host";
import { isPluginSocketLink, pluginUpgrade, type PluginSocketLink } from "./plugins/upgrade";
import { policyRoute } from "./policy-routes";
import type { PolicyRuntime } from "./policy-runtime";
import { promptRoute } from "./prompt-routes";
import { providerRoute } from "./provider-auth";
import { searchRoute } from "./search-routes";
import { sessionRoute } from "./session-routes";
import { refused, shellCors } from "./shell-origin";
import { skillRoute } from "./skill-routes";
import {
  terminalClose,
  terminalMessage,
  terminalOpen,
  terminalRoute,
  terminalUpgrade,
  type TerminalLink,
} from "./terminal";
import type { ViewCache } from "./views";
import {
  clientAddress,
  denialError,
  requestAdmitted,
  stripApiPrefix,
  uiAsset,
  webAuthResponse,
  type WebConfig,
} from "./web";
import { workspaceRoute } from "./workspace-routes";

export const MAX_REQUEST_BODY_BYTES = 80 * 1024 * 1024;

/**
 * A request slower than this is worth a log line: no answer is that
 * expensive, so the wait is the event loop being busy elsewhere.
 */
const SLOW_REQUEST_MS = 2_000;

export interface HttpRouterDeps {
  desktopDir: string;
  maintenanceDir: string;
  apiToken: string | undefined;
  web: WebConfig;
  policyFile?: string;
  opencodeConfigDir?: string;
  store: Store;
  schemaInfo: () => StoreSchemaInfo;
  connections: ConnectionRegistry;
  claims: SessionClaims;
  createdDirs: Map<string, string>;
  touched: Set<string>;
  live: LiveOverlay;
  views: ViewCache;
  goalRunner: GoalRunner;
  permissionRequests: PermissionRequests;
  policyRuntime: PolicyRuntime;
  persistPolicy: () => void;
  plugins: PluginHost;
  pluginCapability: (conn: BackendDriver) => boolean;
  handlePluginRoute: (
    req: Request,
    url: URL,
    opts: { authorize: ReturnType<typeof createAuthorizer>; json: (data: unknown, status?: number) => Response },
  ) => Promise<Response | undefined>;
  authorize: ReturnType<typeof createAuthorizer>;
  collector: ReturnType<typeof createErrorCollector>;
  housekeeping: ReturnType<typeof createHousekeeping>;
  subscribers: Set<(payload: unknown) => void>;
  broadcast: (payload: unknown) => void;
  activeSyncs: Map<string, { done: number; total: number }>;
  pendingSyncs: Set<string>;
  driverOrigins: Map<string, string>;
  syncDriver: (driver: BackendDriver) => Promise<{ imported: number; reconciled: number }>;
  bootstrap: ConnectionBootstrap;
  knownDirs: (connectionId?: string) => Promise<Map<string, { directory: string; name?: string }>>;
  sessionView: (sessionId: string) => SessionView;
  directoryOf: (casfId: string) => string | undefined;
  driverFor: (casfId: string) => BackendDriver | undefined;
  releaseInside: (dir: string) => Promise<void>;
}

export function createHttpRouter(deps: HttpRouterDeps) {
  const {
    desktopDir,
    maintenanceDir,
    apiToken,
    web,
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
    authorize,
    collector,
    housekeeping,
    subscribers,
    broadcast,
    activeSyncs,
    pendingSyncs,
    driverOrigins,
    syncDriver,
    bootstrap,
    knownDirs,
    sessionView,
    directoryOf,
    driverFor,
    releaseInside,
  } = deps;

  const json = (data: unknown, status = 200) =>
    new Response(JSON.stringify(data), {
      status,
      headers: { "content-type": "application/json" },
    });

  const ownedTerminal = (casfId: string) => {
    const driver = driverFor(casfId);
    const terminal = driver?.extension?.terminal;
    if (!driver?.nativeId(casfId) || !terminal) return undefined;
    const directory = directoryOf(casfId);
    return directory ? { directory, terminal } : undefined;
  };

  async function route(req: Request, url: URL): Promise<Response> {
    const path = url.pathname;
    if (path === "/health") return json({ ok: true, conns: conns.size });

    const desktop = await desktopRoute(req, path, { desktopDir, knownDirs });
    if (desktop) return desktop;

    const search = await searchRoute(req, path, {
      store,
      hiddenOrigins: bootstrap.hiddenOrigins,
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
      sources: bootstrap.sources,
      hiddenOrigins: bootstrap.hiddenOrigins,
    });
    if (session) return session;

    const diagnostics = await diagnosticsRoute(req, url, {
      dir: maintenanceDir,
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
      workspaceTallies: () => store.workspaceTallies({ exceptOrigins: bootstrap.hiddenOrigins() }),
      releaseInside,
      // Read per request: the setting lives in a file the settings page
      // writes, and a value captured at boot would be ignored until restart.
      worktreeRoot: () => readWorktreeRoot(desktopDir),
    });
    if (workspace) return workspace;

    const connection = await connectionRoute(req, path, {
      connections: conns,
      pluginCapability: deps.pluginCapability,
      sourceOf: (id) => {
        const origin = driverOrigins.get(id);
        return origin ? bootstrap.sources()(origin) : undefined;
      },
      attempts: bootstrap.attempts,
      activeSyncs,
      pendingSyncs,
      desktopDir,
      memory: bootstrap.memory,
      dismissedEmbedded: bootstrap.dismissedEmbedded,
      claims,
      connectBackend: bootstrap.connectBackend,
      withEmbeddedCredentials: bootstrap.withEmbeddedCredentials,
      syncDriver,
      failAttempt: bootstrap.failAttempt,
    });
    if (connection) return connection;

    const hasRunningSessions = (connectionId: string): boolean =>
      store.runningSessions().some((row) => conns.driverFor(row.session_id)?.id === connectionId);

    const skills = await skillRoute(req, path, {
      connections: conns,
      desktopDir,
      opencodeConfigDir: deps.opencodeConfigDir,
      knownDirs,
      hasRunningSessions,
    });
    if (skills) return skills;

    const mcpManage = await mcpManageRoute(req, path, {
      connections: conns,
      opencodeConfigDir: deps.opencodeConfigDir,
      knownDirs,
      hasRunningSessions,
    });
    if (mcpManage) return mcpManage;

    const policy = await policyRoute(req, path, {
      runtime: policyRuntime,
      store,
      policyFile: deps.policyFile,
      persist: persistPolicy,
      broadcast,
    });
    if (policy) return policy;

    const prompted = await promptRoute(req, path, permissionRequests);
    if (prompted) return prompted;

    const terminal = await terminalRoute(req, url, ownedTerminal);
    if (terminal) return terminal;

    const pluginHit = await deps.handlePluginRoute(req, url, { authorize, json });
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

  const websocket = {
    open(ws: ServerWebSocket<TerminalLink | PluginSocketLink>) {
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
    message(ws: ServerWebSocket<TerminalLink | PluginSocketLink>, message: string | Buffer) {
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
    close(ws: ServerWebSocket<TerminalLink | PluginSocketLink>) {
      if (isPluginSocketLink(ws.data)) {
        try {
          ws.data.handlers.close?.(ws);
        } catch {
          // Plugin socket close handler errors must not break server teardown.
        }
        return;
      }
      terminalClose(ws as unknown as Parameters<typeof terminalClose>[0]);
    },
  };

  async function fetch(req: Request, server: Server<TerminalLink | PluginSocketLink>): Promise<Response | undefined> {
    const allow = {
      vary: "origin",
      "x-content-type-options": "nosniff",
      ...shellCors(req.headers.get("origin")),
    };
    const url = new URL(req.url);
    if (web.enabled) url.pathname = stripApiPrefix(url.pathname);
    const isUpgrade = req.headers.get("upgrade")?.toLowerCase() === "websocket";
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
    if (web.uiDir && req.method === "GET") {
      const asset = uiAsset(web.uiDir, url.pathname);
      if (asset) {
        for (const [key, value] of Object.entries(allow)) asset.headers.set(key, value);
        return asset;
      }
    }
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
      const plugin = upgraded
        ? undefined
        : await pluginUpgrade(req, url, server as Parameters<typeof pluginUpgrade>[2], plugins);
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
    const took = performance.now() - started;
    if (took >= SLOW_REQUEST_MS && url.pathname !== "/stream") {
      console.log(`slow request: ${req.method} ${url.pathname} took ${Math.round(took)} ms`);
    }
    for (const [key, value] of Object.entries(allow)) res.headers.set(key, value);
    return res;
  }

  return { websocket, fetch };
}
