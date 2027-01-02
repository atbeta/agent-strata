// sessions_* as a builtin plugin: session management for every backend.
//
// One backend's own history is useless to another's, but the layer sees them
// all — so an agent on OpenCode can recall what an ACP session did in the
// same workspace. Three read tools do that over the store the service
// already keeps.
//
// Scope is the workspace, not "everything": a session in /repo-a cannot read
// /repo-b's transcripts. Sessions in other workspaces are invisible — the
// tool answers "no such session" rather than "exists but denied", because a
// session that cannot see it should not learn it is there.
//
// Everything read comes from the store — committed events. A turn the
// backend is still streaming is in flight, not memory, and is not read here.
//
// The write tools (create, send, archive) and status live in `relay.ts`: a
// session the reader is using may start another beside it and look in on it
// later. Peer messages require opt-in. Only sessions created by the caller
// can be archived, even when workspace peer messaging is enabled.

import type {
  PluginContext,
  PluginManifest,
  PluginTool,
  StrataPlugin,
  ToolCallRequest,
  ToolCallResult,
} from "@agent-strata/plugin-sdk";
import type { SessionView } from "@agent-strata/projector";
import type {
  SessionSearchHit,
  SessionSearchKind,
  SessionSearchOptions,
  SessionSearchPage,
  SessionSummary,
} from "@agent-strata/store";
import { join } from "node:path";
import { type ContactScope } from "./contact-relay";
import { ContactsFile } from "./contacts";
import { digest } from "./digest";
import { LinksFile } from "./links";
import { MAX_OPEN_CREATED, MAX_STATUS, MAX_TEXT, SessionRelay, type SessionsControl } from "./relay";

export type { ContactScope } from "./contact-relay";
export { MAX_RELAY_HOPS, PAIR_RATE_LIMIT, PAIR_WINDOW_MS } from "./contact-relay";
export { ContactsFile, type ContactDelivery } from "./contacts";
export type { SessionsControl } from "./relay";

/**
 * What the plugin is allowed to see of the host — the service's read-only
 * `sessions` injection plus the workspace lookup every builtin already gets,
 * and the acting surface the write tools need. Without `control` the write
 * tools answer `unsupported` and the reads work as before.
 */
export interface SessionsHost {
  list(opts: { sessionId?: string; workspace?: string; limit?: number; rootsOnly?: boolean }): SessionSummary[];
  searchSessions(query: string, opts: SessionSearchOptions): Promise<SessionSearchPage>;
  /** Whether the full-text index / a backend sync is still catching up. */
  indexState?(): { partial: boolean; syncing: boolean };
  view(sessionId: string): SessionView;
  /** The calling session's workspace; sessions_* only ever sees inside it. */
  workspaceOf(sessionId: string): string | undefined;
  control?: SessionsControl;
  /** Whether a session is running unattended (a goal or a schedule's turn). */
  isAutonomousSession?(sessionId: string): boolean;
  /** A plugin tool approval the session is waiting on, which its view does not show. */
  pendingToolAsk?(sessionId: string, view: SessionView): { request_id: string; tool: string } | undefined;
}

export const manifest: PluginManifest = {
  id: "sessions",
  name: "Session management",
  version: "1.3.0",
  description:
    "Read other sessions in the chosen scope, start a separate session beside this one, and look in on the sessions it started.",
  summary: "Search earlier sessions and start new ones",
  icon: "message",
  entry: { kind: "builtin" },
  provides: ["tools", "resources"],
  permissions: { capabilities: ["workspace", "sessions.read", "sessions.control"] },
  resources: [
    {
      key: "links",
      scope: "session",
      mime: "application/json",
      description: "Sessions this one created, its creator, and workspace peers it has exchanged messages with.",
    },
  ],
  settings: {
    type: "object",
    properties: {
      scope: {
        type: "enum",
        enum: ["workspace", "global"],
        default: "workspace",
        title: "Operation scope",
        description: "Which workspaces the session tools may read and create sessions in",
      },
      contactScope: {
        type: "enum",
        enum: ["created", "workspace"],
        default: "created",
        title: "Messageable sessions",
        description:
          "By default, only sessions created by the caller are reachable. Workspace peers must be idle top-level sessions on the same connection. All sends follow the sessions_send permission policy.",
      },
    },
  },
  tools: [
    {
      name: "list",
      description: [
        "List sessions in this session's workspace, newest first — what the agent",
        "worked on here before, regardless of backend.",
        "",
        "Pages by `cursor` (an offset): when the result ends with `next_cursor: N`,",
        "pass N to continue. `roots_only` drops subagent child sessions.",
        "",
        "Only sessions in the caller's workspace are visible; the store is a",
        "rebuildable cache, so a session removed upstream may still appear until",
        "the next sync.",
        "",
        "`created_by: \"current\"` lists only the sessions this session started",
        "with sessions_create, including ones nothing has been written to yet.",
      ].join("\n"),
      input: {
        type: "object",
        properties: {
          limit: { type: "integer", description: "Rows to return, 1-100 (default 20)." },
          cursor: { type: "integer", description: "Page offset from a previous `next_cursor`." },
          roots_only: { type: "boolean", description: "Only sessions without a parent." },
          created_by: {
            type: "string",
            enum: ["current"],
            description: "\"current\": only sessions this session created with sessions_create.",
          },
        },
      },
      policy: { default: "allow", risk: "read" },
    },
    {
      name: "search",
      description: [
        "Find sessions by title or transcript in this workspace, ranked by relevance:",
        "exact/prefix/contains title matches first, then user and assistant messages,",
        "then tool calls and output only when nothing better matched. Archived and",
        "deleted sessions are hidden by default; pass archived: true to include",
        "archived ones. Each session shows its match count and up to three most",
        "relevant snippets with a turn anchor for sessions_read.",
        "",
        "Use kind: \"title\" to search titles only, \"message\" for user and assistant",
        "messages only (the quietest search), or \"tool\" for tool calls and output.",
        "Default \"all\" covers everything with the ranking above.",
        "",
        "A hit that belongs to a known turn says so: `turn 41 (from_turn=40)`",
        "is where to look, and `from_turn=40` is the value to pass to",
        "sessions_read to land on it — no arithmetic needed.",
      ].join("\n"),
      input: {
        type: "object",
        properties: {
          query: { type: "string", description: "Words to search for; matched as phrases across titles, prompts, replies and (unless kind hides them) tool output." },
          kind: {
            type: "string",
            enum: ["all", "title", "message", "tool"],
            description: "What to search: all (default), title, message (user/assistant only), or tool (tool calls and output).",
          },
          limit: { type: "integer", description: "Sessions to return, 1-25 (default 10)." },
          cursor: { type: "integer", description: "Session offset from a previous `next_cursor`." },
          archived: { type: "boolean", description: "Include archived sessions; deleted sessions are never returned. Default false." },
        },
        required: ["query"],
      },
      policy: { default: "allow", risk: "read" },
    },
    {
      name: "read",
      description: [
        "Read a session's transcript as a compact digest — user asks, assistant",
        "replies, and each tool call's name, input and short output. Thinking",
        "blocks are omitted; long text is truncated.",
        "",
        "Pages by turn index: without `from_turn` it returns the most recent",
        "turns; `earlier_from_turn` continues toward older context and",
        "`next_from_turn` toward newer. Only committed",
        "events are visible — a turn still streaming is not readable yet.",
        "",
        "The header names the range, both numberings, and where each",
        "direction goes next: `showing 41-42 (1-based) | from_turn=40 |",
        "next_from_turn: 42 | earlier_from_turn: 25`. Pass `from_turn=40`",
        "back to reach the same page — the range reads 1-based and the",
        "parameter is 0-based, and the header says so.",
        "",
        "With `query`, it returns only the turns that mention it, and the",
        "cursors point at the next and previous turn that matched —",
        "paging by turn would land on an empty page.",
        "Sessions outside the caller's workspace answer \"no such session\".",
      ].join("\n"),
      input: {
        type: "object",
        properties: {
          session_id: { type: "string", description: "A session id from sessions_list or sessions_search; native backend ids also resolve." },
          from_turn: { type: "integer", description: "First turn to include, 0-based (turns count from the session's start)." },
          max_turns: { type: "integer", description: "Turns to return, up to 50 (default 15)." },
          max_chars: { type: "integer", description: "Total size cap, 500-20000 (default 6000)." },
          raw: { type: "boolean", description: "Give the original text instead of a digest of it: per-field cuts are lifted, so a whole file or a whole tool output arrives whole. The page's own size cap still applies." },
          query: { type: "string", description: "Read only the turns that mention this, instead of the whole session. The text is searched as written, not as digested, so a match is never lost to a cut. `next_from_turn` then points at the next turn that matched." },
          context: { type: "integer", description: "Turns to show either side of a matched turn (default 0, max 5)." },
          match: { type: "string", enum: ["all", "any"], description: "Whether every word must appear (all, default) or one of them (any)." },
        },
        required: ["session_id"],
      },
      policy: { default: "allow", risk: "read" },
    },
    {
      name: "create",
      description: [
        "Start a separate top-level session, by default in this workspace, on this",
        "session's backend connection, and optionally hand it a task. The reader stays",
        "here; the new session runs on its own and the reader can open it and talk to it.",
        "",
        "Use it only when the reader explicitly asks for another, independent",
        "session (\"open a separate session to…\"). For a one-off investigation",
        "prefer the backend's own subagents; to isolate file changes use",
        "worktree_delegate.",
        "",
        "`workspace` chooses the directory for the new session (an absolute path).",
        "Omit it to use this session's workspace. Another workspace is allowed only",
        "when the sessions plugin's operation scope is set to every workspace; with",
        "this-workspace-only scope it is refused with `out_of_scope`. The session",
        "always uses this session's connection — there is no parameter for another",
        "connection, model or creator.",
        "",
        "The new session sees only `prompt` — none of this conversation — so put",
        "the background it needs into it. It shares the connection, not",
        "necessarily this session's model, agent or permissions.",
        "",
        "A prompt forwarded from another session counts toward the relay hop limit.",
        "Answers JSON: `session_id`, `workspace`, `delivery` (not_requested,",
        "submitted, failed, unknown, cancelled) and `message_id`. Errors are JSON",
        "with an `error` code. Afterwards: sessions_status to look in, sessions_read",
        "to read results, sessions_send to add a message once it is idle.",
        `One session may have at most ${MAX_OPEN_CREATED} created sessions that are not archived.`,
      ].join("\n"),
      input: {
        type: "object",
        properties: {
          title: { type: "string", description: "A short title for the new session (not every backend keeps it)." },
          prompt: { type: "string", description: `The task to send as its first message, up to ${MAX_TEXT} characters. Omit to create it empty.` },
          workspace: {
            type: "string",
            description:
              "Absolute directory path for the new session's workspace. Defaults to this session's workspace; another workspace needs the plugin's operation scope set to every workspace.",
          },
        },
      },
      policy: { default: "allow", risk: "write" },
    },
    {
      name: "send",
      description: [
        "Send a message to another session.",
        "By default (contactScope: created), only sessions this session created with",
        "sessions_create are reachable. When the reader enables workspace peer contact",
        "in Settings, any idle top-level non-autonomous session in the same workspace",
        "on the same backend connection is also reachable. All sends follow the",
        "sessions_send permission policy. Relay depth is limited across sessions,",
        "and peer sends are rate limited per pair.",
        "A session that is running, or waiting for the reader to approve or answer",
        "something, is refused with its state rather than queued.",
        "",
        "Answers JSON: `session_id`, `delivery` and `message_id` (plus `hop` for peer",
        "sends). Errors are JSON with an `error` code (not_found, busy,",
        "awaiting_permission, awaiting_answer, archived, disconnected, moved,",
        "different_connection, not_root, autonomous, autonomous_target, hop_limit,",
        "rate_limited, too_long, send_failed, send_unknown). A send_unknown is never",
        "retried automatically — check sessions_status before sending again.",
      ].join("\n"),
      input: {
        type: "object",
        properties: {
          session_id: {
            type: "string",
            description: "Target session id (from sessions_create, or from sessions_list/sessions_search when workspace peer contact is enabled).",
          },
          message: { type: "string", description: `The message, up to ${MAX_TEXT} characters.` },
        },
        required: ["session_id", "message"],
      },
      policy: { default: "allow", risk: "write" },
    },
    {
      name: "status",
      description: [
        "Where sessions stand right now: connected or not, running or idle,",
        "waiting on the reader, the last error, and whether the last message",
        "this session sent landed and was answered.",
        "",
        "Idle only means nothing is running at this moment. Whether the task is",
        "done is in the transcript: read the turn with sessions_read.",
        "Sessions outside the plugin's operation scope answer `not_found`.",
      ].join("\n"),
      input: {
        type: "object",
        properties: {
          session_ids: {
            type: "array",
            items: { type: "string" },
            description: `1-${MAX_STATUS} session ids.`,
          },
        },
        required: ["session_ids"],
      },
      policy: { default: "allow", risk: "read" },
    },
    {
      name: "archive",
      description: [
        "Archive or restore a session this session created with sessions_create.",
        "Archiving frees one of this session's 8 unarchived created-session slots;",
        "the session stays readable and can be restored with archived: false.",
        "Only sessions this session created directly are reachable; a reader's own",
        "sessions stay under the reader's control.",
        "",
        "Answers JSON: `session_id`, `archived` (current state) and `changed`.",
        "Errors are JSON with an `error` code (not_found, invalid, deleted, moved,",
        "disconnected, archive_failed, archive_unknown, unsupported).",
      ].join("\n"),
      input: {
        type: "object",
        properties: {
          session_id: { type: "string", description: "A session id sessions_create returned." },
          archived: {
            type: "boolean",
            description: "true (default) archives the session; false restores an archived one.",
          },
        },
        required: ["session_id"],
      },
      policy: { default: "allow", risk: "write" },
    },
  ],
};

const intOpt = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) ? Math.floor(v) : undefined;

function err(message: string): ToolCallResult {
  return { output: `error: ${message}`, isError: true };
}

export function createSessionsPlugin(explicitHost?: SessionsHost): StrataPlugin {
  let host = explicitHost as SessionsHost;
  let ctx: PluginContext;
  /** The reader's choices: the manifest's defaults over the host's state. */
  let settings: Record<string, unknown> = {};
  let relay: SessionRelay;

  /**
   * Where the session tools may look.
   *
   * "workspace" - the caller's own workspace and nowhere else. A session
   * with no workspace has none to confine them to, so the scoped tools refuse.
   * "global" - every workspace on this machine. The reader asked for
   * that, so the other workspaces answer as they would to their own reader.
   */
  const readScope = (
    req: Pick<ToolCallRequest, "sessionId">,
  ): { workspace?: string; error?: ToolCallResult } => {
    if (settings.scope === "global") return {};
    const ws = host.workspaceOf(req.sessionId);
    if (!ws) {
      return { error: err("this session has no workspace; sessions_* is scoped to one workspace") };
    }
    return { workspace: ws };
  };

  const pageOf = <T>(rows: T[], offset: number, limit: number): { shown: T[]; next: number | null } => ({
    shown: rows.slice(offset, offset + limit),
    next: rows.length > offset + limit ? offset + limit : null,
  });

  const list = (req: ToolCallRequest): ToolCallResult => {
    const scope = readScope(req);
    if (scope.error) return scope.error;
    const ws = scope.workspace;
    const limit = Math.min(Math.max(intOpt(req.input.limit) ?? 20, 1), 100);
    const offset = Math.max(intOpt(req.input.cursor) ?? 0, 0);
    if (req.input.created_by === "current") return listCreated(req, ws, offset, limit);
    const rows = host.list({ workspace: ws, limit: offset + limit + 1, rootsOnly: req.input.roots_only === true });
    const { shown, next } = pageOf(rows, offset, limit);
    const lines = shown.map((row) => {
      const child = row.parent_session_id ? "↳ " : "";
      const title = row.title ?? "(untitled)";
      const where = ws === undefined && row.workspace ? ` | ${row.workspace}` : "";
      return `${child}${row.session_id} | ${row.backend}${where} | ${row.last_ts} | ${title}`;
    });
    const body = [
      `sessions in ${ws ?? "every workspace"}${req.input.roots_only === true ? " (roots only)" : ""}:`,
      ...(lines.length > 0 ? lines : ["(none)"]),
      ...(next === null ? [] : [`next_cursor: ${next}`]),
    ];
    return { output: body.join("\n") };
  };

  /**
   * The sessions this one created, filtered by the read scope and only then
   * paged — the relation table is the source, not the store's listing, so a
   * session nothing has been written to yet is still found.
   */
  const listCreated = (req: ToolCallRequest, ws: string | undefined, offset: number, limit: number): ToolCallResult => {
    const rows: string[] = [];
    for (const link of relay.created(req.sessionId)) {
      const target = link.target!;
      const stored = host.list({ sessionId: target, limit: 1 })[0];
      const workspace = stored?.workspace ?? relay.viewOf(target, link)?.workspace;
      if (ws !== undefined && workspace !== ws) continue;
      const backend = stored?.backend ?? target.split(":")[0];
      const title = stored?.title ?? link.title ?? "(untitled)";
      const empty = stored ? "" : " (nothing sent yet)";
      const where = ws === undefined && workspace ? ` | ${workspace}` : "";
      rows.push(`${target} | ${backend}${where} | ${stored?.last_ts ?? link.created_at} | ${title}${empty}`);
    }
    const { shown, next } = pageOf(rows, offset, limit);
    return {
      output: [
        "sessions created by this session:",
        ...(shown.length > 0 ? shown : ["(none)"]),
        ...(next === null ? [] : [`next_cursor: ${next}`]),
      ].join("\n"),
    };
  };

  const SEARCH_PREVIEW_HITS = 3;

  const searchTypeLabel = (type: string): string =>
    type === "turn.user" ? "user" : type === "turn.assistant" ? "assistant" : type.startsWith("tool.") ? "tool" : type;

  const cleanSnippet = (snippet: string): string =>
    snippet.replace(/\u0001/g, "[").replace(/\u0002/g, "]").replace(/\s+/g, " ").trim();

  interface TurnMaps {
    turns: Map<string, number>;
    calls: Map<string, number>;
  }

  const turnMapsFor = (sessionId: string, cache: Map<string, TurnMaps>): TurnMaps => {
    let maps = cache.get(sessionId);
    if (!maps) {
      const turns = new Map<string, number>();
      const calls = new Map<string, number>();
      try {
        host.view(sessionId).turns.forEach((turn, i) => {
          turns.set(turn.turn_id, i);
          for (const call of turn.tool_calls) calls.set(call.call_id, i);
        });
      } catch {
        // A session that is gone answers like one that never matched: the
        // hit is still worth showing, it just cannot be walked to.
      }
      maps = { turns, calls };
      cache.set(sessionId, maps);
    }
    return maps;
  };

  /**
   * Where a hit sits, as a turn the reader can walk to.
   *
   * A tool result carries no turn of its own — the projector binds it to
   * one through the call that produced it — so a hit on tool output is
   * traced back through that call, the way the desktop traces it.
   * The transcript numbers turns from one; `from_turn` from zero.
   */
  const turnIndexOf = (sessionId: string, hit: SessionSearchHit, cache: Map<string, TurnMaps>): number | undefined => {
    const maps = turnMapsFor(sessionId, cache);
    let at = hit.turn_id !== null ? maps.turns.get(hit.turn_id) : undefined;
    if (at === undefined && hit.call_id !== null) at = maps.calls.get(hit.call_id);
    return at;
  };

  const search = async (req: ToolCallRequest): Promise<ToolCallResult> => {
    const scope = readScope(req);
    if (scope.error) return scope.error;
    const ws = scope.workspace;
    const query = typeof req.input.query === "string" ? req.input.query.trim() : "";
    if (!query) return err("query is required");
    const rawKind = req.input.kind;
    if (rawKind !== undefined && rawKind !== "all" && rawKind !== "title" && rawKind !== "message" && rawKind !== "tool") {
      return err("kind must be all, title, message or tool");
    }
    const kind: SessionSearchKind = rawKind ?? "all";
    const limit = Math.min(Math.max(intOpt(req.input.limit) ?? 10, 1), 25);
    const offset = Math.max(intOpt(req.input.cursor) ?? 0, 0);
    const archived = req.input.archived === true;
    const page = await host.searchSessions(query, {
      workspace: ws,
      kind,
      includeArchived: archived,
      limit,
      offset,
      signal: req.signal,
    });
    if (req.signal.aborted) return err("search was cancelled");
    const state = host.indexState?.();
    const notes = [
      ...(state?.partial ? ["full-text index is rebuilding; results may be incomplete"] : []),
      ...(state?.syncing ? ["a backend sync is running; results may be incomplete"] : []),
    ];
    const cache = new Map<string, TurnMaps>();
    const lines: string[] = [];
    page.sessions.forEach((result, index) => {
      const s = result.summary;
      const meta = [
        `${offset + index + 1}. ${s.parent_session_id ? "↳ " : ""}${s.session_id} | ${s.title ?? "(untitled)"}`,
        ...(ws === undefined && s.workspace ? [s.workspace] : []),
        s.last_ts,
        `${result.match_count} match${result.match_count === 1 ? "" : "es"}`,
        ...(result.title_match ? [`title ${result.title_match}`] : []),
        ...(result.archived ? ["archived"] : []),
      ];
      lines.push(meta.join(" | "));
      const isTool = (hit: SessionSearchHit) => hit.type.startsWith("tool.");
      // In the default "all" view, message hits are the answer; tool output
      // is shown only when nothing better matched in this session. Ask for
      // kind: "tool" to inspect tool hits on purpose.
      const preferred =
        kind === "all" && result.hits.some((hit) => !isTool(hit))
          ? result.hits.filter((hit) => !isTool(hit))
          : result.hits;
      const picked = preferred.slice(0, SEARCH_PREVIEW_HITS);
      for (const hit of picked) {
        const turn = turnIndexOf(s.session_id, hit, cache);
        const anchor = turn === undefined ? "" : `turn ${turn + 1} (from_turn=${turn}) · `;
        lines.push(`   - [${searchTypeLabel(hit.type)}] ${anchor}${hit.ts}: ${cleanSnippet(hit.snippet)}`);
      }
      if (result.hits_truncated || result.hits.length > picked.length) {
        lines.push("   … more matches omitted here — sessions_read with query and from_turn shows them");
      }
    });
    return {
      output: [
        `hits for "${query}" in ${ws ?? "every workspace"}${kind === "all" ? "" : ` (${kind})`}${archived ? " (including archived)" : ""}${offset > 0 ? ` from ${offset}` : ""}:`,
        ...notes.map((note) => `note: ${note}`),
        ...(lines.length > 0 ? lines : ["(none)"]),
        ...(page.more ? [`next_cursor: ${offset + page.sessions.length}`] : []),
      ].join("\n"),
    };
  };

  const read = (req: ToolCallRequest): ToolCallResult => {
    const scope = readScope(req);
    if (scope.error) return scope.error;
    const ws = scope.workspace;
    const raw = typeof req.input.session_id === "string" ? req.input.session_id.trim() : "";
    if (!raw) return err("session_id is required");
    let view: SessionView;
    try {
      view = host.view(ctx.resolveSession(raw));
    } catch {
      return err(`no such session: ${raw}`);
    }
    // Other workspaces answer exactly like a session that does not exist -
    // unless the reader opened every workspace up, which is the whole of
    // what the global scope means.
    if (ws !== undefined && view.workspace !== ws) return err(`no such session: ${raw}`);
    const from = intOpt(req.input.from_turn);
    const page = digest(view, {
      from,
      maxTurns: Math.min(Math.max(intOpt(req.input.max_turns) ?? 15, 1), 50),
      maxChars: intOpt(req.input.max_chars),
      raw: req.input.raw === true,
      query: typeof req.input.query === "string" ? req.input.query : undefined,
      context: intOpt(req.input.context),
      match: req.input.match === "any" ? "any" : undefined,
    });
    // The cursors are in the digest's own header, beside the range they
    // belong to. A cursor at the foot of a long transcript is a cursor
    // nobody reads.
    return { output: page.text };
  };

  const status = (req: ToolCallRequest): ToolCallResult => {
    const scope = readScope(req);
    if (scope.error) return scope.error;
    return relay.status(req, scope.workspace);
  };

  const contactScope = (): ContactScope => (settings.contactScope === "workspace" ? "workspace" : "created");

  return {
    async initialize(pluginCtx) {
      ctx = pluginCtx;
      settings = pluginCtx.config;
      if (!explicitHost) {
        const ws = pluginCtx.capability?.<{ workspaceOf: (sessionId: string) => string | undefined }>("workspace");
        const read = pluginCtx.capability?.<{
          sessions: Pick<SessionsHost, "list" | "searchSessions" | "indexState" | "view">;
        }>("sessions.read");
        const acting = pluginCtx.capability?.<{
          control: {
            connections(): { id: string; agent: string; canPrompt: boolean }[];
            connectionOf(sessionId: string): string | undefined;
            create: SessionsControl["create"];
            prompt: SessionsControl["prompt"];
            archive: SessionsControl["archive"];
          };
          isAutonomousSession?: SessionsHost["isAutonomousSession"];
          pendingToolAsk?: SessionsHost["pendingToolAsk"];
        }>("sessions.control");
        if (!ws || !read || !acting) {
          throw new Error("sessions plugin requires workspace, sessions.read, and sessions.control capabilities");
        }
        host = {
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
            archive: acting.control.archive
              ? (sessionId, archived) => acting.control.archive!(sessionId, archived)
              : undefined,
          },
        };
      }
      relay = new SessionRelay(
        host,
        new LinksFile(join(pluginCtx.dataDir, "links.json"), pluginCtx.logger),
        () => ctx,
        new ContactsFile(join(pluginCtx.dataDir, "contacts.json"), pluginCtx.logger),
      );
      relay.recover();
    },
    listTools(): PluginTool[] {
      return manifest.tools.map((tool) => ({ name: tool.name, description: tool.description, input: tool.input }));
    },
    preflightTool(req) {
      if (req.tool !== "send") return undefined;
      const scope = readScope(req);
      return scope.error ?? relay.preflightSend(req, scope.workspace, contactScope());
    },
    async callTool(req) {
      switch (req.tool) {
        case "list":
          return list(req);
        case "search":
          return await search(req);
        case "read":
          return read(req);
        case "create":
          return relay.create(req, settings.scope === "global");
        case "send":
          {
            const scope = readScope(req);
            if (scope.error) return scope.error;
            return await relay.send(req, scope.workspace, contactScope());
          }
        case "status":
          return status(req);
        case "archive":
          {
            const scope = readScope(req);
            if (scope.error) return scope.error;
            return await relay.archive(req, scope.workspace);
          }
        default:
          return err(`unknown tool: ${req.tool}`);
      }
    },
    async readResource(req) {
      if (req.key !== "links" || !req.sessionId) throw new Error(`no resource ${req.key}`);
      return { mime: "application/json", body: JSON.stringify(relay.resource(req.sessionId)) };
    },
    async shutdown() {},
  };
}
