import { existsSync } from "node:fs";
import { join } from "node:path";
import type { SessionView } from "@agent-strata/projector";
import type { Store } from "@agent-strata/store";
import type { ToolEntry } from "@agent-strata/plugin-sdk";
import type { ConnectionRegistry } from "../connection-registry";
import { isEmbeddedOrigin, isLoopback, machineTier } from "../connections";
import type { ErrorCollector } from "../diagnostics/collector";
import type { BackendDriver } from "../driver";
import { sessionAutonomous } from "../goal";
import { readWorktreeRoot } from "../opencode-status";
import type { PermissionRequests } from "../permission-requests";
import { createPluginProbes } from "../plugin-probe";
import { delegateWorktree } from "../worktree-delegate";
import { registerBuiltinPlugins, type BuiltinOptions } from "./builtin";
import { PluginHost, type RegisteredPlugin } from "./host";
import { mcpRoute } from "./mcp";
import { pluginRoute } from "./routes";
import { createMcpTickets } from "./tickets";

function formatLogLine(message: string, data?: unknown): string {
  if (data === undefined) return message;
  let text: string;
  try {
    text = JSON.stringify(data);
  } catch {
    text = String(data);
  }
  return text.length > 2_000 ? `${message} ${text.slice(0, 2_000)}…` : `${message} ${text}`;
}

export interface AssemblePluginsDeps {
  desktopDir: string;
  webMode: boolean;
  extraPlugins?: RegisteredPlugin[];
  safeModeOpt?: boolean;
  store: Store;
  connections: ConnectionRegistry;
  sessionControl: BuiltinOptions["sessionControl"];
  permissionRequests: PermissionRequests;
  collector: ErrorCollector;
  broadcast: (payload: unknown) => void;
  sessionView: (sessionId: string) => SessionView;
  directoryOf: (sessionId: string) => string | undefined;
  driverFor: (sessionId: string) => BackendDriver | undefined;
  resolveSessionId: (given: string) => string;
  knownDirs: () => Promise<Map<string, unknown>>;
  hiddenOrigins: () => readonly string[];
  isSyncing: () => boolean;
  mcpBaseUrl: () => string;
}

export function assemblePluginPlatform(deps: AssemblePluginsDeps) {
  const workspaceOf = (sessionId: string) =>
    deps.directoryOf(sessionId) ?? deps.driverFor(sessionId)?.directory;

  const plugins = new PluginHost({
    dataDir: deps.desktopDir,
    logger: {
      info: (message, data) => console.log(formatLogLine(message, data)),
      warn: (message, data) => console.warn(formatLogLine(message, data)),
      error: (message, data) => {
        const formatted = formatLogLine(message, data);
        console.error(formatted);
        const match =
          /^\[plugin:([^\]]+)\]/.exec(message) ?? /\bplugin\s+([a-z0-9._-]+)\b/i.exec(message);
        const pluginId = match?.[1];
        deps.collector.record({
          source: pluginId ? `plugin:${pluginId}` : "service",
          error: data instanceof Error ? data : new Error(formatted),
          context: pluginId ? { plugin: pluginId } : undefined,
        });
      },
    },
    workspaceOf,
    resolveSession: (given) => deps.resolveSessionId(given),
    pendingCall: (sessionId, toolName) => {
      try {
        const view = deps.sessionView(sessionId);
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
    onStreamEvent: (event) => deps.broadcast(event),
    onProgress: (progress) => {
      deps.broadcast({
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

  for (const extra of deps.extraPlugins ?? []) plugins.register(extra);

  registerBuiltinPlugins(plugins, {
    dataDir: deps.desktopDir,
    webMode: deps.webMode,
    isLocalSession: (sessionId) => {
      const driver = deps.driverFor(sessionId);
      if (driver?.nativeId(sessionId)) {
        return machineTier(driver.backend, driver.baseUrl) === "local";
      }
      // No live driver: fall back to recorded session origin (fail closed on unknown).
      const origin = deps.store.listSessions({ sessionId, limit: 1 })[0]?.origin;
      if (!origin) return false;
      if (isEmbeddedOrigin(origin) || origin.startsWith("acp:")) return true;
      return origin.startsWith("opencode:") && isLoopback(origin.slice("opencode:".length));
    },
    isAutonomousSession: (sessionId) => {
      try {
        return sessionAutonomous(deps.sessionView(sessionId));
      } catch {
        return false;
      }
    },
    workspaceOf,
    workspaces: async () => [...(await deps.knownDirs()).keys()],
    isPending: (sessionId, requestId) =>
      deps.permissionRequests.pendingAsks.get(requestId)?.session_id === sessionId,
    pendingToolAsk: (sessionId, session) =>
      deps.permissionRequests.pendingToolAsk(sessionId, session),
    hiddenOrigins: () => deps.hiddenOrigins(),
    terminalRemoteOf: (sessionId) => {
      const driver = deps.driverFor(sessionId);
      const terminal = driver?.extension?.terminal;
      if (!driver?.nativeId(sessionId) || !terminal) return undefined;
      if (isLoopback(driver.baseUrl)) return undefined;
      const directory = deps.directoryOf(sessionId) ?? driver.directory;
      return directory ? { api: terminal, directory } : undefined;
    },
    sessions: {
      list: (opts) => deps.store.listSessions(opts),
      searchSessions: (query, opts) =>
        deps.store.searchSessionsAsync(query, { ...opts, exceptOrigins: deps.hiddenOrigins() }),
      indexState: () => ({
        partial: deps.store.reindexing(),
        syncing: deps.isSyncing(),
      }),
      view: (sessionId) => deps.sessionView(sessionId),
    },
    worktree: {
      delegate: async (sessionId, task, name) => {
        const directory = workspaceOf(sessionId);
        if (!directory) throw new Error("this session has no workspace");
        const connectionId = deps.sessionControl.connectionOf(sessionId);
        if (!connectionId) throw new Error("this session has no connected backend");
        const driver = deps.connections.get(connectionId);
        if (!driver) throw new Error("this session has no connected backend");
        return delegateWorktree({
          directory,
          connectionId,
          backend: driver.backend,
          baseUrl: driver.baseUrl,
          task,
          name,
          stateDir: deps.desktopDir,
          root: readWorktreeRoot(deps.desktopDir),
          control: deps.sessionControl,
        });
      },
    },
    sessionControl: deps.sessionControl,
  });

  plugins.onChange(() => deps.broadcast({ type: "plugins.changed" }));

  const mcpTickets = createMcpTickets({
    baseUrl: deps.mcpBaseUrl,
  });

  let readyPromise: Promise<void> | undefined;
  let probesInstance: ReturnType<typeof createPluginProbes> | undefined;

  const bootPlugins = (onSettledInitMs?: (ms: number) => void) => {
    const safeMode =
      deps.safeModeOpt === true ||
      process.env.STRATA_SAFE_MODE === "1" ||
      existsSync(join(deps.desktopDir, "safe-mode"));
    const pluginsInitStart = performance.now();
    const pluginsReady = plugins
      .startAll({ safeMode })
      .catch((error: unknown) => {
        console.error("plugins failed to start:", error);
      })
      .finally(() => {
        onSettledInitMs?.(Math.round(performance.now() - pluginsInitStart));
      });
    const pluginsInitMs = Math.round(performance.now() - pluginsInitStart);
    const pluginProbes = createPluginProbes(pluginsReady, () => plugins.toolTable());
    readyPromise = pluginsReady;
    probesInstance = pluginProbes;
    return { pluginsReady, pluginsInitMs, pluginProbes };
  };

  const handlePluginRoute = (
    req: Request,
    url: URL,
    routeDeps: {
      authorize: (
        sessionId: string,
        tool: ToolEntry,
        input: Record<string, unknown>,
      ) => Promise<{ allow: true } | { allow: false; status: number; error: string }>;
      json: (data: unknown, status?: number) => Response;
    },
  ) =>
    pluginRoute(req, url, {
      host: plugins,
      resolveSession: deps.resolveSessionId,
      mcp: (request, target) =>
        mcpRoute(request, target, {
          host: plugins,
          tools: () => plugins.toolTable(),
          execute: async (pluginId, tool, sessionId, input, signal, callId) => {
            const found = plugins.resolveTool(pluginId, tool);
            if (!found) throw new Error(`no tool ${pluginId}_${tool}`);
            const verdict = await routeDeps.authorize(sessionId, found.entry, input);
            if (!verdict.allow) throw new Error(verdict.error);
            const result = await plugins.callTool(pluginId, tool, {
              callId,
              sessionId,
              input,
              signal,
            });
            return {
              output: result.output,
              isError: result.isError,
              attachments: result.attachments,
            };
          },
          sessionOf: (ticket) => mcpTickets.sessionOf(ticket),
          json: routeDeps.json,
        }),
      authorize: routeDeps.authorize,
      directoryOf: deps.directoryOf,
      json: routeDeps.json,
      onChanged: (listener) => plugins.onChange(listener),
      ready: readyPromise,
      onToolsChanged: () => probesInstance?.reload(deps.connections.values()),
    });

  return {
    plugins,
    mcpTickets,
    bootPlugins,
    handlePluginRoute,
  };
}
