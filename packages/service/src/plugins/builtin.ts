// The builtin plugins, one line each.
//
// A static array rather than a scan of `packages/*/plugin.json`: the import is
// what makes the registration typechecked and the plugin present in a compiled
// sidecar, and a scan would be a second, runtime-only way for a package to be
// "there" without anything importing it. Adding a capability is one import and
// one line — which is the seam this whole design is built around, stated in the
// only place a reader will look for it.
//
// Third-party plugins (M4) are the case a directory scan is for, and the
// manifest format they will be read with is the same one these use.
//
// The `echo` reference plugin is deliberately *not* here. It exists to prove
// that a capability is a package and a line of registration, and a proof that
// ships is a tool every user sees: its three tools would appear in the tool
// list of every OpenCode on the machine, its system prompt would join every
// prompt, and its panel would add a tab nobody asked for. Tests register it
// through `ServiceOpts.plugins`.

import type { PluginHost, RegisteredPlugin } from "./host";
import { manifest as backgroundManifest, createBackgroundPlugin } from "@agent-strata/plugin-background";
import { manifest as browserManifest, createBrowserPlugin } from "@agent-strata/plugin-browser";
import { manifest as devManifest, createDevPlugin } from "@agent-strata/plugin-dev-process";
import { manifest as memoryManifest, createMemoryPlugin } from "@agent-strata/plugin-memory";
import { manifest as scheduleManifest, createSchedulePlugin, type ScheduleHost } from "@agent-strata/plugin-schedule";
import { manifest as sessionsManifest, createSessionsPlugin } from "@agent-strata/plugin-sessions";
import { manifest as worktreeManifest, createWorktreePlugin, type WorktreeDelegation } from "@agent-strata/plugin-worktree";
import { manifest as terminalManifest, createTerminalPlugin } from "@agent-strata/plugin-terminal";
import type { SessionView } from "@agent-strata/projector";
import type { SessionSearchOptions, SessionSearchPage, SessionSummary } from "@agent-strata/store";

export interface BuiltinOptions {
  /** The service data directory; plugin state and per-plugin data live under it. */
  dataDir: string;
  /** Where a session's workspace is, for `guards.workspace` and the dev plugin. */
  workspaceOf: (sessionId: string) => string | undefined;
  /**
   * The backend's own terminal api for a session whose workspace lives on the
   * backend's machine — undefined for anything local, where spawning here is
   * both correct and strictly more capable.
   */
  terminalRemoteOf?: (sessionId: string) =>
    | { api: import("@agent-strata/plugin-terminal").RemotePtyApi; directory: string }
    | undefined;
  isPending?: ScheduleHost["isPending"];
  pendingToolAsk?: ScheduleHost["pendingToolAsk"];
  /** Whether a session's backend runs on this machine (remote backends cannot drive local Chrome). */
  isLocalSession: (sessionId: string) => boolean;
  /** Whether a session is unattended (an active goal or a scheduler's turn). */
  isAutonomousSession?: (sessionId: string) => boolean;
  /** The service is being served in web mode; browser control is desktop-only. */
  webMode?: boolean;
  /** Known workspace roots for app-level schedules. */
  workspaces: () => Promise<string[]>;
  /** Origins the reader forgot; a schedule may not be aimed at their sessions. */
  hiddenOrigins?: () => readonly string[];
  /** Read access to the session store, for plugins that let an agent look at other sessions. */
  sessions: {
    list(opts: {
      sessionId?: string;
      workspace?: string;
      limit?: number;
      rootsOnly?: boolean;
      exceptOrigins?: readonly string[];
    }): SessionSummary[];
    searchSessions(query: string, opts: SessionSearchOptions): Promise<SessionSearchPage>;
    indexState?(): { partial: boolean; syncing: boolean };
    view(sessionId: string): SessionView;
  };
  /** Acting on sessions on the user's behalf — the same paths the HTTP routes take. */
  worktree: {
    delegate(sessionId: string, task: string, name?: string): Promise<WorktreeDelegation>;
  };
  sessionControl: {
    connections(): { id: string; agent: string; canPrompt: boolean }[];
    connectionOf(sessionId: string): string | undefined;
    /** throws a readable Error on an unknown connection or one that cannot prompt */
    create(
      opts: { connectionId: string; title?: string; directory?: string },
      signal?: AbortSignal,
    ): Promise<{ sessionId: string }>;
    /** throws when no backend owns the session, or `connectionId` names another owner */
    prompt(
      sessionId: string,
      text: string,
      opts?: {
        signal?: AbortSignal;
        messageId?: string;
        connectionId?: string;
        directory?: string;
        model?: { providerID: string; modelID: string };
      },
    ): Promise<void>;
    /** archive or restore a session (backend must support manage) */
    archive(sessionId: string, archived: boolean): Promise<void>;
  };
}

/** All local desktop sessions share Chrome grants, including goals and scheduled runs. */
export function browserSessionBlocked(
  options: Pick<BuiltinOptions, "webMode" | "isLocalSession">,
  sessionId: string,
): string | undefined {
  if (options.webMode === true) {
    return "The web UI cannot control Chrome on this machine by default. Use the desktop app to grant a page.";
  }
  if (!options.isLocalSession(sessionId)) {
    return "This session's backend runs on another machine, so it cannot control Chrome on this machine.";
  }
  return undefined;
}

export interface BuiltinCapabilityMap {
  workspace: {
    workspaceOf: BuiltinOptions["workspaceOf"];
    workspaces: BuiltinOptions["workspaces"];
  };
  "terminal.remote": {
    remoteOf: BuiltinOptions["terminalRemoteOf"];
  };
  "session.locality": {
    webMode?: boolean;
    isLocalSession: BuiltinOptions["isLocalSession"];
  };
  "sessions.read": {
    sessions: BuiltinOptions["sessions"];
    hiddenOrigins?: BuiltinOptions["hiddenOrigins"];
  };
  "sessions.control": {
    control: BuiltinOptions["sessionControl"];
    isAutonomousSession?: BuiltinOptions["isAutonomousSession"];
    isPending?: BuiltinOptions["isPending"];
    pendingToolAsk?: BuiltinOptions["pendingToolAsk"];
  };
  "worktree.delegate": {
    delegate: BuiltinOptions["worktree"]["delegate"];
  };
}

export function builtinCapabilities(options: BuiltinOptions): BuiltinCapabilityMap {
  return {
    workspace: {
      workspaceOf: options.workspaceOf,
      workspaces: options.workspaces,
    },
    "terminal.remote": {
      remoteOf: options.terminalRemoteOf,
    },
    "session.locality": {
      webMode: options.webMode,
      isLocalSession: options.isLocalSession,
    },
    "sessions.read": {
      sessions: options.sessions,
      hiddenOrigins: options.hiddenOrigins,
    },
    "sessions.control": {
      control: options.sessionControl,
      isAutonomousSession: options.isAutonomousSession,
      isPending: options.isPending,
      pendingToolAsk: options.pendingToolAsk,
    },
    "worktree.delegate": {
      delegate: options.worktree.delegate,
    },
  };
}

type CapabilityResolver = <K extends keyof BuiltinCapabilityMap>(
  pluginId: string,
  name: K,
) => BuiltinCapabilityMap[K];

function buildBuiltinPlugins(
  dataDir: string,
  cap: CapabilityResolver,
): RegisteredPlugin[] {
  return [
    {
      manifest: backgroundManifest,
      create: () => createBackgroundPlugin(),
    },
    {
      manifest: devManifest,
      // dev servers are the app's own long-lived processes, so the pid table
      // sits where the old service-level manager kept it
      create: () => {
        const ws = cap("dev", "workspace");
        return createDevPlugin({ pidFile: `${dataDir}/dev-processes.json`, workspaceOf: ws.workspaceOf });
      },
    },
    {
      manifest: terminalManifest,
      create: () => {
        const ws = cap("terminal", "workspace");
        const remote = cap("terminal", "terminal.remote");
        return createTerminalPlugin({ workspaceOf: ws.workspaceOf, remoteOf: remote.remoteOf });
      },
    },
    {
      manifest: browserManifest,
      create: () => {
        const locality = cap("browser", "session.locality");
        return createBrowserPlugin({
          sessionBlocked: (sessionId) => browserSessionBlocked(locality, sessionId),
        });
      },
    },
    {
      manifest: memoryManifest,
      // the notes live in the plugin's own data directory, so the only thing
      // it needs from the host is which workspace a session works in
      create: () => {
        const ws = cap("memory", "workspace");
        return createMemoryPlugin({ workspaceOf: ws.workspaceOf });
      },
    },
    {
      manifest: sessionsManifest,
      // store reads plus the acting surface the schedule plugin also gets;
      // writes reach only the sessions the caller created, on its connection;
      // another workspace is selectable only when the plugin's scope allows it
      create: () => {
        const ws = cap("sessions", "workspace");
        const read = cap("sessions", "sessions.read");
        const acting = cap("sessions", "sessions.control");
        return createSessionsPlugin({
          ...read.sessions,
          workspaceOf: ws.workspaceOf,
          isAutonomousSession: acting.isAutonomousSession,
          pendingToolAsk: acting.pendingToolAsk,
          control: {
            connectionOf: (sessionId) => acting.control.connectionOf(sessionId),
            connectionOnline: (connectionId) =>
              acting.control.connections().some((conn) => conn.id === connectionId),
            canPrompt: (connectionId) =>
              acting.control.connections().find((conn) => conn.id === connectionId)?.canPrompt === true,
            create: (opts, signal) => acting.control.create(opts, signal),
            prompt: (sessionId, text, opts) => acting.control.prompt(sessionId, text, opts),
            archive: (sessionId, archived) => acting.control.archive(sessionId, archived),
          },
        });
      },
    },
    {
      manifest: worktreeManifest,
      create: () => {
        const ws = cap("worktree", "workspace");
        const wt = cap("worktree", "worktree.delegate");
        return createWorktreePlugin({ workspaceOf: ws.workspaceOf, delegate: wt.delegate });
      },
    },
    {
      manifest: scheduleManifest,
      // the acting surface, not the read one — its timer may only do what a
      // user prompt already does
      create: () => {
        const ws = cap("schedule", "workspace");
        const read = cap("schedule", "sessions.read");
        const acting = cap("schedule", "sessions.control");
        return createSchedulePlugin({
          control: acting.control,
          view: read.sessions.view,
          workspaceOf: ws.workspaceOf,
          workspaces: ws.workspaces,
          isPending: acting.isPending,
          pendingToolAsk: acting.pendingToolAsk,
          // Picker and exact handoff lookups both exclude forgotten origins.
          listSessions: (opts) =>
            read.sessions
              .list({
                ...opts,
                ...(read.hiddenOrigins ? { exceptOrigins: read.hiddenOrigins() } : {}),
              })
              .map((s) => ({
                session_id: s.session_id,
                title: s.title,
                workspace: s.workspace,
              })),
        });
      },
    },
  ];
}

/**
 * @deprecated Prefer `registerBuiltinPlugins(host, options)` so every capability
 * lookup is checked against `manifest.permissions.capabilities`. Kept only for
 * hostless unit tests.
 */
export function builtinPlugins(options: BuiltinOptions): RegisteredPlugin[] {
  const table = builtinCapabilities(options);
  return buildBuiltinPlugins(options.dataDir, (_pluginId, name) => table[name]);
}

/**
 * Provide host capabilities on `host` and register every builtin plugin so each
 * capability access is checked against `manifest.permissions.capabilities`.
 */
export function registerBuiltinPlugins(host: PluginHost, options: BuiltinOptions): void {
  const table = builtinCapabilities(options);
  for (const [name, value] of Object.entries(table)) {
    host.provideCapability(name, value);
  }
  const entries = buildBuiltinPlugins(options.dataDir, (pluginId, name) => {
    const value = host.capabilityFor<BuiltinCapabilityMap[typeof name]>(pluginId, name);
    if (value === undefined) throw new Error(`missing host capability "${name}" for plugin "${pluginId}"`);
    return value;
  });
  for (const entry of entries) {
    host.register(entry);
  }
}
