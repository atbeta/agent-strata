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
// The write tools (create, send) and status live in `relay.ts`: a session the
// reader is using may start another beside it and look in on it later. Their
// limits are stricter than the reads' and do not follow the read scope.

import type {
  PluginContext,
  PluginManifest,
  PluginTool,
  StrataPlugin,
  ToolCallRequest,
  ToolCallResult,
} from "@agent-strata/plugin-sdk";
import type { SessionView } from "@agent-strata/projector";
import type { SearchHit, SessionSummary } from "@agent-strata/store";
import { join } from "node:path";
import { digest } from "./digest";
import { LinksFile } from "./links";
import { MAX_OPEN_CREATED, MAX_STATUS, MAX_TEXT, SessionRelay, type SessionsControl } from "./relay";

export type { SessionsControl } from "./relay";

/**
 * What the plugin is allowed to see of the host — the service's read-only
 * `sessions` injection plus the workspace lookup every builtin already gets,
 * and the acting surface the write tools need. Without `control` the write
 * tools answer `unsupported` and the reads work as before.
 */
export interface SessionsHost {
  list(opts: { sessionId?: string; workspace?: string; limit?: number; rootsOnly?: boolean }): SessionSummary[];
  search(query: string, opts: { workspace?: string; sessionId?: string; limit?: number }): SearchHit[];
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
  version: "1.1.0",
  description:
    "Read other sessions in this workspace, start a separate session beside this one, and look in on the sessions it started.",
  summary: "Search earlier sessions and start new ones",
  icon: "message",
  entry: { kind: "builtin" },
  provides: ["tools", "resources"],
  permissions: {},
  resources: [
    {
      key: "links",
      scope: "session",
      mime: "application/json",
      description: "Sessions this one created with sessions_create, and the session that created it.",
    },
  ],
  settings: {
    type: "object",
    properties: {
      scope: {
        type: "enum",
        enum: ["workspace", "global"],
        default: "workspace",
        title: "Read scope",
        description: "Which workspaces sessions_* may read",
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
            type: "enum",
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
        "Full-text search over the stored events of sessions in this workspace.",
        "Returns matching snippets with the session and time each came from.",
        "Use this to recall where something was decided or built, then",
        "sessions_read to get the context around it.",
        "",
        "A hit that belongs to a known turn says so: `turn 41 (from_turn=40)`",
        "is where to look, and `from_turn=40` is the value to pass to",
        "sessions_read to land on it — no arithmetic needed.",
      ].join("\n"),
      input: {
        type: "object",
        properties: {
          query: { type: "string", description: "Words to search for; matched across titles, prompts, replies and tool output." },
          limit: { type: "integer", description: "Hits to return, 1-50 (default 10)." },
          cursor: { type: "integer", description: "Page offset from a previous `next_cursor`." },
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
          match: { type: "enum", enum: ["all", "any"], description: "Whether every word must appear (all, default) or one of them (any)." },
        },
        required: ["session_id"],
      },
      policy: { default: "allow", risk: "read" },
    },
    {
      name: "create",
      description: [
        "Start a separate top-level session in this workspace, on this session's",
        "backend connection, and optionally hand it a task. The reader stays here;",
        "the new session runs on its own and the reader can open it and talk to it.",
        "",
        "Use it only when the reader explicitly asks for another, independent",
        "session (\"open a separate session to…\"). For a one-off investigation",
        "prefer the backend's own subagents; to isolate file changes use",
        "worktree_delegate.",
        "",
        "The new session sees only `prompt` — none of this conversation — so put",
        "the background it needs into it. It shares the connection, not",
        "necessarily this session's model, agent or permissions. There is no",
        "parameter for another directory, connection, model or creator.",
        "",
        "Answers JSON: `session_id`, `delivery` (not_requested, submitted,",
        "failed, unknown, cancelled) and `message_id`. Errors are JSON with an",
        "`error` code. Afterwards: sessions_status to look in, sessions_read to",
        "read results, sessions_send to add a message once it is idle.",
        `One session may have at most ${MAX_OPEN_CREATED} created sessions that are not archived.`,
      ].join("\n"),
      input: {
        type: "object",
        properties: {
          title: { type: "string", description: "A short title for the new session (not every backend keeps it)." },
          prompt: { type: "string", description: `The task to send as its first message, up to ${MAX_TEXT} characters. Omit to create it empty.` },
        },
      },
      policy: { default: "allow", risk: "write" },
    },
    {
      name: "send",
      description: [
        "Send a message to a session this session created with sessions_create.",
        "Only those sessions are reachable, and only while they are idle: a",
        "session that is running, or waiting for the reader to approve or answer",
        "something, is refused with its state rather than queued.",
        "",
        "Answers JSON: `session_id`, `delivery` and `message_id`. Errors are JSON",
        "with an `error` code (not_found, busy, awaiting_permission,",
        "awaiting_answer, archived, disconnected, moved, too_long, send_failed,",
        "send_unknown). A send_unknown is never retried automatically — check",
        "sessions_status before sending again.",
      ].join("\n"),
      input: {
        type: "object",
        properties: {
          session_id: { type: "string", description: "A session id sessions_create returned." },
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
        "waiting on the reader, the last error, and — for sessions this one",
        "created — whether the last message sent landed and was answered.",
        "",
        "Idle only means nothing is running at this moment. Whether the task is",
        "done is in the transcript: read the turn with sessions_read.",
        "Sessions outside the read scope answer `not_found`.",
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
  ],
};

const intOpt = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) ? Math.floor(v) : undefined;

function err(message: string): ToolCallResult {
  return { output: `error: ${message}`, isError: true };
}

export function createSessionsPlugin(host: SessionsHost): StrataPlugin {
  let ctx: PluginContext;
  /** The reader's choices: the manifest's defaults over the host's state. */
  let settings: Record<string, unknown> = {};
  let relay: SessionRelay;

  /**
   * Where the reads may look.
   *
   * "workspace" - the caller's own workspace and nowhere else. A session
   * with no workspace has none to confine them to, so the reads refuse.
   * "global" - every workspace on this machine. The reader asked for
   * that, so the other workspaces answer as they would to their own reader.
   */
  const readScope = (
    req: ToolCallRequest,
  ): { workspace?: string; error?: ToolCallResult } => {
    if (settings.scope === "global") return {};
    const ws = host.workspaceOf(req.sessionId);
    if (!ws) {
      return { error: err("this session has no workspace; sessions_* reads are scoped to one") };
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
      return `${child}${row.session_id} | ${row.backend} | ${row.last_ts} | ${title}`;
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
      rows.push(`${target} | ${backend} | ${stored?.last_ts ?? link.created_at} | ${title}${empty}`);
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

  const search = (req: ToolCallRequest): ToolCallResult => {
    const scope = readScope(req);
    if (scope.error) return scope.error;
    const ws = scope.workspace;
    const query = typeof req.input.query === "string" ? req.input.query.trim() : "";
    if (!query) return err("query is required");
    const limit = Math.min(Math.max(intOpt(req.input.limit) ?? 10, 1), 50);
    const offset = Math.max(intOpt(req.input.cursor) ?? 0, 0);
    const hits = host.search(query, { workspace: ws, limit: offset + limit + 1 });
    const { shown, next } = pageOf(hits, offset, limit);
    const titles = new Map(host.list({ workspace: ws, limit: 2000 }).map((row) => [row.session_id, row.title]));
    const turns = turnOf(hits);
    // Hits from one turn are one place to look, so they are one line.
    // A query about a symbol often matches a dozen tool results inside
    // the same turn, and a dozen lines that all say the same turn is a
    // dozen lines of noise.
    const groups: { hit: SearchHit; members: SearchHit[] }[] = [];
    const byKey = new Map<string, { hit: SearchHit; members: SearchHit[] }>();
    for (const hit of shown) {
      const turn = turns.get(hit);
      // Without a turn there is nothing to fold into: these stay apart.
      const key = turn === undefined ? undefined : `${hit.event.session_id}#${turn}`;
      const group = key === undefined ? undefined : byKey.get(key);
      if (group) {
        group.members.push(hit);
        continue;
      }
      const fresh = { hit, members: [hit] };
      groups.push(fresh);
      if (key !== undefined) byKey.set(key, fresh);
    }
    const lines = groups.map(({ hit, members }) => {
      const turn = turns.get(hit);
      const anchor = turn === undefined ? "" : ` | turn ${turn + 1} (from_turn=${turn})`;
      const many = members.length > 1 ? ` ×${members.length}` : "";
      const head = `${hit.event.session_id} | ${titles.get(hit.event.session_id) ?? "(untitled)"} | ${hit.event.ts}${anchor}${many}`;
      return [head, ...members.map((m) => `   ${m.snippet}`)].join("\n");
    });
    return {
      output: [
        `hits for "${query}" in ${ws ?? "every workspace"}:`,
        ...(lines.length > 0 ? lines : ["(none)"]),
        ...(next === null ? [] : [`next_cursor: ${next}`]),
      ].join("\n"),
    };
  };

  /**
   * Where each hit sits, as a turn the reader can walk to.
   *
   * A tool result carries no turn of its own — the projector binds it to
   * one through the call that produced it — so a match on tool output is
   * traced back through that call, the way the desktop traces it.
   * Without this a reader has a snippet and no way to reach the turn it
   * came from, which is the whole cost of reading a session by paging.
   *
   * The transcript numbers its turns from one; the parameter that asks
   * for a turn numbers them from zero. So the anchor carries both, and
   * the reader pastes the second one without arithmetic.
   */
  const turnOf = (hits: readonly SearchHit[]): Map<SearchHit, number> => {
    const anchors = new Map<SearchHit, number>();
    const bySession = new Map<string, { turns: Map<string, number>; calls: Map<string, number> }>();
    for (const hit of hits) {
      const sessionId = hit.event.session_id;
      let maps = bySession.get(sessionId);
      if (!maps) {
        const turns = new Map<string, number>();
        const calls = new Map<string, number>();
        try {
          host.view(sessionId).turns.forEach((turn, i) => {
            turns.set(turn.turn_id, i);
            for (const call of turn.tool_calls) calls.set(call.call_id, i);
          });
        } catch {
          // A session that is gone answers like one that never matched:
          // the hit is still worth showing, it just cannot be walked to.
        }
        maps = { turns, calls };
        bySession.set(sessionId, maps);
      }
      // The ids are only on the events that have them, and a hit's
      // event may carry no data at all — so this reads them defensively.
      const data = hit.event.data as { turn_id?: unknown; call_id?: unknown } | undefined;
      const turnId = typeof data?.turn_id === "string" ? data.turn_id : undefined;
      const callId = typeof data?.call_id === "string" ? data.call_id : undefined;
      let at: number | undefined;
      if (turnId !== undefined) at = maps.turns.get(turnId);
      if (at === undefined && callId !== undefined) at = maps.calls.get(callId);
      if (at === undefined) continue;
      anchors.set(hit, at);
    }
    return anchors;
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

  return {
    async initialize(pluginCtx) {
      ctx = pluginCtx;
      settings = pluginCtx.config;
      relay = new SessionRelay(host, new LinksFile(join(pluginCtx.dataDir, "links.json"), pluginCtx.logger), () => ctx);
      relay.recover();
    },
    listTools(): PluginTool[] {
      return manifest.tools.map((tool) => ({ name: tool.name, description: tool.description, input: tool.input }));
    },
    async callTool(req) {
      switch (req.tool) {
        case "list":
          return list(req);
        case "search":
          return search(req);
        case "read":
          return read(req);
        case "create":
          return relay.create(req);
        case "send":
          return relay.send(req);
        case "status":
          return status(req);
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
