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

function buildBuiltinPlugins(dataDir: string): RegisteredPlugin[] {
  return [
    {
      manifest: backgroundManifest,
      create: () => createBackgroundPlugin(),
    },
    {
      manifest: devManifest,
      // Dev servers are the app's own long-lived processes, so the pid table
      // sits where the old service-level manager kept it. Capabilities are
      // resolved inside `initialize(ctx)` via `ctx.capability(...)`.
      create: () => createDevPlugin({ pidFile: `${dataDir}/dev-processes.json` }),
    },
    {
      manifest: terminalManifest,
      create: () => createTerminalPlugin(),
    },
    {
      manifest: browserManifest,
      create: () => createBrowserPlugin(),
    },
    {
      manifest: memoryManifest,
      create: () => createMemoryPlugin(),
    },
    {
      manifest: sessionsManifest,
      create: () => createSessionsPlugin(),
    },
    {
      manifest: worktreeManifest,
      create: () => createWorktreePlugin(),
    },
    {
      manifest: scheduleManifest,
      create: () => createSchedulePlugin(),
    },
  ];
}

/**
 * Provide host capabilities on `host` and register every builtin plugin. Each
 * plugin acquires its declared capabilities inside `initialize(ctx)` through
 * `ctx.capability(...)`, checked against `manifest.permissions.capabilities`.
 */
export function registerBuiltinPlugins(host: PluginHost, options: BuiltinOptions): void {
  const table = builtinCapabilities(options);
  for (const [name, value] of Object.entries(table)) {
    host.provideCapability(name, value);
  }
  for (const entry of buildBuiltinPlugins(options.dataDir)) {
    host.register(entry);
  }
}
