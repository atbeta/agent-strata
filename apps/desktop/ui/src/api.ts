import {
  type ApiProvider,
  type SessionListSummary,
  type OAuthStart,
  type OpencodeLaunch,
  type OpencodeApiVersion,
  type OpencodeLaunchMode,
} from "@agent-strata/api";

export type {
  ApiProvider,
  DevStopResult,
  OAuthStart,
  OpencodeLaunch,
  OpencodeApiVersion,
  OpencodeLaunchMode,
  OpencodeLaunchState,
  OpencodeRuntime,
  OpencodeRuntimeSource,
  ProviderMethod,
  ProviderPrompt,
} from "@agent-strata/api";
import { inDesktopShell } from "./shell";
import { apiFetch, getJson, throwOnError } from "./api/request";
import { t } from "./i18n";
import { displayTitle } from "./session-title";
import { ServiceError } from "./errors";
import type { MessageKey } from "./locales/zh";
import type {
  FileChangeView,
  FileEditView,
  PermissionInfo,
  QuestionOption,
  QuestionPrompt,
  SessionView,
  ToolCallView,
  Turn,
} from "@agent-strata/projector";

export type {
  AssistantStep,
  ContentBlock,
  RetryAction,
  SessionDiagnostic,
  SessionRetry,
} from "@agent-strata/schema";
export type {
  FileChangeView as FileChange,
  FileEditView as FileEdit,
  PermissionInfo as PendingPermission,
  QuestionOption,
  QuestionPrompt as PendingQuestion,
  SessionView,
  ToolCallView,
  Turn,
};

export {
  api,
  apiFetch,
  apiToken,
  getJson,
  getJsonWhenUp,
  SERVICE_BOOT_MS,
  serviceUrl,
  serviceUrlSettled,
  streamUrl,
  streamUrlFor,
  withAuth,
} from "./api/request";
export * from "./api/dev-process";
export * from "./api/plugins";
export * from "./api/schedules";
export * from "./api/terminal";

export interface SessionSource {
  /** the app's own engine: drawn without a colour */
  local?: true;
  /** index into the source palette; absent for the local engine */
  color?: number;
  name: string;
  connected: boolean;
}

export interface SessionRow {
  summary: SessionListSummary;
  status: string;
  busy?: boolean;
  retry?: SessionView["retry"];
  compacting?: boolean;
  session_error?: SessionView["session_error"];
  title?: string;
  workspace?: string;
  /** set for subagent / child sessions; the sidebar hides these */
  parent?: string;
  archived?: boolean;
  deleted?: boolean;
  needs_input?: boolean;
  /**
   * A dev server the session's shell has not exited. Absent unless the command
   * is one that stays up and the call is still pending.
   */
  shell?: { command: string; detail: string; since?: string };
  /**
   * The connection this session belongs to, when a connected backend claims
   * it. Two instances of the same backend kind are otherwise
   * indistinguishable in the list — `backend` only says which kind, never
   * which server.
   */
  connection_id?: string;
  /**
   * The server the session was recorded from, read from the store rather than
   * from whichever connection owns it now — so it outlasts a disconnect.
   * Absent for records from before origins were kept.
   */
  source?: SessionSource;
  totals: {
    input: number;
    output: number;
    cost_usd: number;
    tool_calls: number;
    cache_read: number;
    cache_write: number;
  };
}

export interface SessionsResponse {
  sessions: SessionRow[];
  aggregate: { total: { cost_usd: number; input: number; output: number } };
  /** The store had more than the requested page. */
  more?: boolean;
}

/** One full-text hit inside a session. `snippet` brackets its matches: "…lo[ad]ing…". */
export interface SearchHit {
  seq: number;
  ts: string;
  type: string;
  message_id?: string | null;
  /** Which turn the hit belongs to. Tool results name their call instead. */
  turn_id: string | null;
  call_id: string | null;
  snippet: string;
}

export type GlobalSearchKind = "all" | "title" | "message" | "tool";

export interface GlobalSearchHit extends SearchHit {
  event_id: string;
  message_id: string | null;
}

export interface GlobalSearchSession {
  summary: SessionRow["summary"];
  archived: boolean;
  title_match: "exact" | "prefix" | "contains" | null;
  match_count: number;
  hits: GlobalSearchHit[];
  hits_truncated: boolean;
}

export interface GlobalSearchResponse {
  sessions: GlobalSearchSession[];
  more: boolean;
  partial: boolean;
  syncing: boolean;
}

/** The last turns of a session's view, and where they sit in the whole. */
export interface ViewTail extends Omit<SessionView, "files_changed"> {
  turn_offset: number;
  /** the turn just before the tail, so a reader can tell the two still line up */
  prev_turn_id: string | null;
  /** names the files list; sending it back leaves an unchanged list out */
  files_key: string;
  files_changed?: SessionView["files_changed"];
}

export interface TurnPair {
  a_turn: { turn_id: string; first_user_text: string | null } | null;
  b_turn: { turn_id: string; first_user_text: string | null } | null;
  same_prompt: boolean;
  tools: { only_a: string[]; only_b: string[]; shared: string[] };
  delta: { input: number; output: number; cost_usd: number; duration_ms: number | null };
}

export interface SessionComparison {
  a: { session_id: string; backend: string; model?: string; totals: SessionView["totals"] };
  b: { session_id: string; backend: string; model?: string; totals: SessionView["totals"] };
  turn_pairs: TurnPair[];
  summary: {
    turn_pairs: number;
    same_prompt: number;
    shared_tools: string[];
    only_a_tools: string[];
    only_b_tools: string[];
    delta_totals: { input: number; output: number; cost_usd: number };
  };
}

export interface PendingAsk {
  /** True for shared-policy requests, false for backend requests. Absent on older services. */
  local?: boolean;
  /** This tool needs fresh approval every call; "always allow" does not apply. */
  fresh?: boolean;
  request_id: string;
  session_id: string;
  tool: string;
  input: Record<string, unknown>;
  asked_at: string;
  call_id?: string;
}

export interface StrataEvent {
  id: string;
  session_id: string;
  backend: string;
  type: string;
  seq: number;
  ts: string;
  data: Record<string, unknown>;
}

export type ConnectionPlacement = "embed" | "external";

/** What `/connections` says the backends are doing, once it has answered. */
export type ConnectionPhaseName = "connected" | "attaching" | "failed" | "missing" | "idle";

export interface ConnectionAttempt {
  endpoint: string;
  backend: string;
  phase: "retrying" | "failed";
  error?: string;
  placement?: ConnectionPlacement;
}

export interface ConnectionsResponse {
  connections: Connection[];
  attempts?: ConnectionAttempt[];
  phase?: ConnectionPhaseName;
}

export interface Connection {
  id: string;
  backend: string;
  baseUrl: string;
  name?: string;
  directory?: string;
  /** OpenCode only: the shell spawned this server, or it is someone else's. */
  placement?: ConnectionPlacement;
  /**
   * Where the server's machine is: this one (its files are editable here, a
   * terminal spawns locally) or another. Says nothing about plugins — that
   * is `plugins`.
   */
  tier?: "local" | "remote";
  /**
   * Whether the backend's agent carries the app's plugin tools, guards and
   * prompt contributions: probed from its own tool table, with locality only
   * as the fallback when the probe could not answer.
   */
  plugins?: boolean;
  /** the source colour its sessions are drawn with in the list; absent for the local engine */
  color?: number;
  /** the service's own sync word: "starting" until the run begins, counts only while "syncing" */
  sync?: "starting" | "syncing" | "idle";
  syncDone?: number;
  syncTotal?: number;
  capabilities?: {
    prompt: boolean;
    abort: boolean;
    models: boolean;
    agents: boolean;
    import: boolean;
    manage?: boolean;
    /** live workspace state this backend can be read for; absent for a backend with none */
    extension?: "opencode";
  };
}

export interface VcsInfo {
  /** null outside a git repository */
  branch?: string | null;
  default_branch?: string | null;
}

export interface WorkspaceInfo {
  directory: string;
  name?: string;
  /** set when the directory is a linked git worktree — `repo` is the main checkout */
  worktree?: { repo: string; branch?: string };
  /** the repository's main checkout, set whenever the directory sits inside a repo at all */
  repo?: string;
  /** Visible root sessions in this directory, including ones the sidebar page has not loaded. */
  sessions?: number;
  /** Latest timestamp among visible root sessions in this directory, so off-page directories keep their recency order. */
  last_ts?: string;
  /** Every root here is archived or deleted. The archive holds what is left; the project list does not. */
  dormant?: boolean;
}

export interface WorktreeCreated {
  directory: string;
  branch: string;
  repo: string;
}

/** A second checkout of a workspace's repository, to aim a new session at. */
export async function createWorktree(directory: string): Promise<WorktreeCreated> {
  const res = await apiFetch("/worktrees", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ directory }),
  });
  await throwOnError(res);
  return (await res.json()) as WorktreeCreated;
}

/**
 * "dirty" when uncommitted changes ask for a second, explicit remove,
 * "locked" when git was told to keep the checkout, and "busy" when something
 * still holds the folder open — a program running in it, an editor with a
 * file in it. The first two need the reader's second click; the last one needs
 * the holder to let go.
 */
export async function removeWorktree(
  directory: string,
  force?: boolean,
): Promise<"ok" | "dirty" | "locked" | "busy"> {
  const res = await apiFetch("/worktrees/remove", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ directory, force }),
  });
  if (res.status === 409 || res.status === 423) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    if (body.error === "worktree locked") return "locked";
    if (res.status === 423) return "busy";
    return "dirty";
  }
  await throwOnError(res);
  return "ok";
}

export interface OptionsResponse {
  models: {
    providerID: string;
    modelID: string;
    name: string;
    variants?: string[];
    context?: number;
  }[];
  agents: { name: string; mode?: string }[];
}

/** One piece of a prompt; paths are relative to the session's workspace. */
export type PromptPart =
  | { type: "text"; text: string }
  | { type: "file_ref"; path: string; mention?: { start: number; end: number } }
  | { type: "attachment"; mime: string; url: string; filename?: string };

/** A command takes its words as arguments, so its files cannot point into any text. */
export type CommandPart =
  | Extract<PromptPart, { type: "attachment" }>
  | { type: "file_ref"; path: string; mention?: never };

export interface SessionCapabilities {
  connected: boolean;
  /** the connection driving this session, when one is */
  connection_id?: string;
  prompt?: boolean;
  abort?: boolean;
  commands?: boolean;
  /** a leading `!` runs a shell command with the agent answering */
  shell?: boolean;
  attachments?: boolean;
  /** rename, archive, delete */
  manage?: boolean;
  revert?: boolean;
  fork?: boolean;
  summarize?: boolean;
  share?: boolean;
  /** take a message back out of a running session's queue */
  inbox?: boolean;
  extension?: "opencode";
}

export interface CommandInfo {
  name: string;
  description?: string;
  /** "builtin" marks a command this app runs itself; the rest come from the backend. */
  source?: "command" | "mcp" | "skill" | "builtin";
  /** the command cannot run until the reader types something after the name */
  argument?: boolean;
  hints?: string[];
}

export interface PromptChoice {
  model?: { providerID: string; modelID: string };
  agent?: string;
  variant?: string;
}

export interface PolicyCondition {
  matches?: string;
  equals?: string | number | boolean;
  glob?: string;
}

export interface PolicyRule {
  id: string;
  effect: "allow" | "deny" | "ask";
  tool: string;
  when?: Record<string, PolicyCondition>;
  reason?: string;
}

export interface Policy {
  version: 1;
  default: "ask" | "allow" | "deny";
  rules: PolicyRule[];
}

export interface PolicyResponse {
  policy: Policy | null;
  file: string | null;
}

export interface PolicyDecision {
  decision: "allow" | "deny" | "ask";
  rule_id?: string;
  reason?: string;
}

/** A read of the session's OpenCode backend beyond its record: files, commands, VCS. */
export function opencodePath(sessionId: string, path: string, query?: Record<string, string | number>): string {
  const q = query ? new URLSearchParams(Object.entries(query).map(([k, v]) => [k, String(v)])).toString() : "";
  return `/sessions/${encodeURIComponent(sessionId)}/opencode${path}${q ? `?${q}` : ""}`;
}

/** Undefined when the session's backend has no OpenCode extension: another backend, or not connected. */
export async function readOpencode<T>(
  sessionId: string,
  path: string,
  query?: Record<string, string | number>,
  signal?: AbortSignal,
): Promise<T | undefined> {
  const res = await apiFetch(opencodePath(sessionId, path, query), { signal });
  if (res.status === 404) return undefined;
  await throwOnError(res);
  return (await res.json()) as T;
}

export function readVcs(sessionId: string, signal?: AbortSignal): Promise<VcsInfo | undefined> {
  return readOpencode<VcsInfo>(sessionId, "/vcs", undefined, signal);
}

export type ReviewDiff = {
  file?: string;
  patch?: string;
  additions: number;
  deletions: number;
  status?: "added" | "deleted" | "modified";
};

/** `git` is the worktree. `branch` is the worktree against the default branch. */
export function readVcsDiff(sessionId: string, mode: "git" | "branch"): Promise<ReviewDiff[] | undefined> {
  return readOpencode<ReviewDiff[]>(sessionId, "/vcs/diff", { mode });
}

export type FileNode = {
  name: string;
  path: string;
  absolute: string;
  type: "file" | "directory";
  ignored: boolean;
};

export type FileBody = {
  type: "text" | "binary";
  content: string;
  encoding?: "base64";
  mimeType?: string;
};

export function listFiles(sessionId: string, path: string): Promise<FileNode[] | undefined> {
  return readOpencode<FileNode[]>(sessionId, "/file", { path });
}

export function readFileBody(sessionId: string, path: string): Promise<FileBody | undefined> {
  return readOpencode<FileBody>(sessionId, "/file/content", { path });
}

export async function openInEditor(editor: "cursor" | "vscode", path: string): Promise<void> {
  const res = await apiFetch("/desktop/editor", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ editor, path }),
  });
  await throwOnError(res);
}

/** Ask the OS file manager to show `path` — a file selects, a folder opens. */
export async function revealPath(path: string): Promise<void> {
  const res = await apiFetch("/desktop/reveal", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ path }),
  });
  await throwOnError(res);
}

/** What the service says about one path. */
export type PathProbe = { path: string; ok: boolean; code?: string };

/**
 * Ask which of these paths are real local paths inside the folders this
 * reader may open.
 *
 * The service owns HOME and the list of allowed folders, so it is the only
 * side that can answer. The paths arrive already absolute — the caller
 * resolves them against the session workspace first.
 */
export async function probePaths(paths: readonly string[]): Promise<PathProbe[]> {
  if (!paths.length) return [];
  const res = await apiFetch("/desktop/paths", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ paths }),
  });
  await throwOnError(res);
  const body = (await res.json().catch(() => ({}))) as { paths?: PathProbe[] };
  return body.paths ?? [];
}

export function readCapabilities(sessionId: string): Promise<SessionCapabilities> {
  return getJson<SessionCapabilities>(`/sessions/${encodeURIComponent(sessionId)}/capabilities`);
}

export function readCommands(sessionId: string): Promise<CommandInfo[] | undefined> {
  return readOpencode<CommandInfo[]>(sessionId, "/command");
}

export type McpServerStatus = {
  status: "connected" | "disabled" | "failed" | "needs_auth" | "needs_client_registration";
  error?: string;
};
export type SkillInfo = { name: string; description?: string; location: string; content: string };

export function readMcp(sessionId: string): Promise<Record<string, McpServerStatus> | undefined> {
  return readOpencode<Record<string, McpServerStatus>>(sessionId, "/mcp");
}

export type LspServer = { id: string; name: string; root: string; status: "connected" | "error" };

export function readLsp(sessionId: string): Promise<LspServer[] | undefined> {
  return readOpencode<LspServer[]>(sessionId, "/lsp");
}

export function readSkills(sessionId: string): Promise<SkillInfo[] | undefined> {
  return readOpencode<SkillInfo[]>(sessionId, "/skill");
}

export type SkillSource =
  | "opencode-global"
  | "opencode-project"
  | "claude"
  | "agents"
  | "custom"
  | "http"
  | "console"
  | "builtin"
  | "unknown";

export interface ManagedSkill {
  key: string;
  id: string;
  name: string;
  description: string;
  content: string;
  autoInvoke: boolean;
  location: string;
  source: SkillSource;
  scope: "global" | "project" | "other";
  status: "active" | "overridden" | "inactive";
  writable: boolean;
  readonlyReason?: "remote" | "compatibility" | "custom" | "builtin" | "symlink";
  directoryForm: boolean;
  files: string[];
  error?: string;
}

export interface ManagedSkillsResponse {
  skills: ManagedSkill[];
  workspace: string;
  connection: { id: string; name?: string; local: boolean };
  globalAvailable: boolean;
}

export interface SkillDraft {
  name: string;
  description: string;
  content: string;
  autoInvoke: boolean;
}

export interface SkillTargetsResponse {
  workspaces: WorkspaceInfo[];
  connection: { id: string; name?: string; local: boolean };
  globalAvailable: boolean;
}

export function listSkillWorkspaces(connection: string): Promise<SkillTargetsResponse> {
  return getJson(`/skills?${new URLSearchParams({ connection })}`);
}

function skillsQuery(connection: string, workspace: string): string {
  return new URLSearchParams({ connection, workspace }).toString();
}

export function listManagedSkills(
  connection: string,
  workspace: string,
  signal?: AbortSignal,
): Promise<ManagedSkillsResponse> {
  return getJson(`/skills?${skillsQuery(connection, workspace)}`, { signal });
}

export async function createManagedSkill(
  connection: string,
  workspace: string,
  scope: "global" | "project",
  id: string,
  draft: SkillDraft,
): Promise<{ reloaded: boolean; deferred?: boolean }> {
  const res = await apiFetch("/skills", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ connection, workspace, scope, id, ...draft }),
  });
  await throwOnError(res);
  return (await res.json()) as { reloaded: boolean; deferred?: boolean };
}

export async function updateManagedSkill(
  key: string,
  connection: string,
  workspace: string,
  draft: SkillDraft,
): Promise<{ reloaded: boolean; deferred?: boolean }> {
  const res = await apiFetch(`/skills/${encodeURIComponent(key)}?${skillsQuery(connection, workspace)}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(draft),
  });
  await throwOnError(res);
  return (await res.json()) as { reloaded: boolean; deferred?: boolean };
}

export async function deleteManagedSkill(
  key: string,
  connection: string,
  workspace: string,
): Promise<{ reloaded: boolean; deferred?: boolean }> {
  const res = await apiFetch(`/skills/${encodeURIComponent(key)}?${skillsQuery(connection, workspace)}`, {
    method: "DELETE",
  });
  await throwOnError(res);
  return (await res.json()) as { reloaded: boolean; deferred?: boolean };
}

export async function addMcp(
  sessionId: string,
  server: {
    name: string;
    command?: string;
    url?: string;
    environment?: Record<string, string>;
    headers?: Record<string, string>;
  },
): Promise<void> {
  await throwOnError(
    await apiFetch(`/sessions/${encodeURIComponent(sessionId)}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(server),
    }),
  );
}

export async function beginMcpLogin(
  sessionId: string,
  name: string,
  signal?: AbortSignal,
): Promise<{ url: string } | { ok: true }> {
  const res = await apiFetch(`/sessions/${encodeURIComponent(sessionId)}/mcp/${encodeURIComponent(name)}/auth`, {
    method: "POST",
    signal,
  });
  await throwOnError(res);
  return (await res.json()) as { url: string } | { ok: true };
}

export async function finishMcpLogin(
  sessionId: string,
  name: string,
  code: string,
  signal?: AbortSignal,
): Promise<void> {
  const res = await apiFetch(
    `/sessions/${encodeURIComponent(sessionId)}/mcp/${encodeURIComponent(name)}/auth/callback`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code }),
      signal,
    },
  );
  await throwOnError(res);
}

export async function connectMcp(sessionId: string, name: string): Promise<void> {
  await throwOnError(
    await apiFetch(`/sessions/${encodeURIComponent(sessionId)}/mcp/${encodeURIComponent(name)}/connect`, {
      method: "POST",
    }),
  );
}

export async function disconnectMcp(sessionId: string, name: string): Promise<void> {
  await throwOnError(
    await apiFetch(`/sessions/${encodeURIComponent(sessionId)}/mcp/${encodeURIComponent(name)}/disconnect`, {
      method: "POST",
    }),
  );
}

export function findFiles(sessionId: string, query: string, signal?: AbortSignal): Promise<string[] | undefined> {
  return readOpencode<string[]>(sessionId, "/find/file", { query, limit: 20, dirs: "false" }, signal);
}

export async function sendPrompt(
  sessionId: string,
  parts: PromptPart[],
  choice: PromptChoice,
  messageId?: string,
): Promise<void> {
  await throwOnError(
    await apiFetch(`/sessions/${encodeURIComponent(sessionId)}/prompt`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ parts, ...choice, ...(messageId ? { messageId } : {}) }),
    }),
  );
}

export async function runCommand(
  sessionId: string,
  command: { name: string; args: string; parts?: CommandPart[] },
  choice: PromptChoice,
): Promise<void> {
  await throwOnError(
    await apiFetch(`/sessions/${encodeURIComponent(sessionId)}/command`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        command: command.name,
        arguments: command.args,
        ...(command.parts?.length ? { parts: command.parts } : {}),
        ...choice,
      }),
    }),
  );
}

/**
 * A command for the session's shell, the agent answering for it.
 *
 * Not a local exec: this is OpenCode's own `!` behaviour, and the reply comes
 * back as an ordinary turn. Whether the command is allowed is the backend's
 * call, surfacing as the same permission asks a tool call would produce.
 */
export async function runShell(sessionId: string, command: string, choice: PromptChoice): Promise<void> {
  // `variant` is dropped deliberately: it is the prompt path's reasoning-effort
  // knob, and v1's shell body has no such field. Sending it would look like it
  // worked while the backend ignored it.
  const { variant: _variant, ...rest } = choice;
  await throwOnError(
    await apiFetch(`/sessions/${encodeURIComponent(sessionId)}/shell`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ command, ...rest }),
    }),
  );
}

/**
 * The name an exported session is saved under.
 *
 * A product prefix travels with the file: the export leaves this app and lands
 * in a Downloads folder, where "strata-" says nothing about what the file is
 * and something about who made it. The session's own name says both — so the
 * title leads, and the id is the fallback for a session that never got one.
 */
export function exportFileName(sessionId: string, title?: string | null): string {
  const slug = fileSlug(displayTitle(title));
  if (slug) return `${slug}.ndjson`;
  return `session-${sessionId.replace(/[^\w.-]+/g, "_")}.ndjson`;
}

/**
 * A name a file system takes and a person can still read: letters and digits
 * from any script, dashes between words, nothing a path would mind.
 */
function fileSlug(label: string | undefined): string {
  if (!label) return "";
  return label
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, " ")
    .replace(/\s+/g, "-")
    .replace(/[^\p{L}\p{N}._-]+/gu, "")
    .replace(/-{2,}/g, "-")
    .replace(/^[.-]+|[.-]+$/g, "")
    .slice(0, 60);
}

/** One session's usage on one local day — the grain the overview's windows
 *  actually measure, so a session touched today no longer drags its whole
 *  lifetime into "today". */
export interface DailyUsageRow {
  session_id: string;
  /** Local day in the requested tz, `YYYY-MM-DD`. */
  day: string;
  /** The model the message was made by, when the backend named one. */
  model: string | null;
  input: number;
  output: number;
  reasoning: number;
  cache_read: number;
  cache_write: number;
  cost_usd: number;
  messages: number;
  tool_calls: number;
  tool_errors: number;
}

export function fetchDailyUsage(tz: string): Promise<DailyUsageRow[]> {
  return getJson<{ rows: DailyUsageRow[] }>(`/usage/daily?tz=${encodeURIComponent(tz)}`).then(
    (r) => r.rows,
  );
}

/**
 * A tool attachment's bytes, as a URL this page can show.
 *
 * Fetched rather than linked. The page's CSP allows `img-src 'self' data:
 * blob:` and nothing else, so an `<img src="http://127.0.0.1:...">` would be
 * blocked outright — and the service wants the token on the request anyway,
 * which an `<img>` cannot carry. Fetching brings both into one path: the bytes
 * arrive authorised, and a blob URL is something the page may render.
 *
 * The caller owns the URL and must revoke it. It is deliberately not cached
 * here: the viewer is opened a few times a session, and a cache would have to
 * decide when to let go of megabytes.
 */
export async function attachmentUrl(id: string): Promise<string> {
  const res = await apiFetch(`/attachments/${encodeURIComponent(id)}`);
  await throwOnError(res);
  return URL.createObjectURL(await res.blob());
}

/**
 * The shell's page and the service are different origins, so a link to the
 * export would be a cross-site navigation the service refuses. Fetch it and
 * save it from this page instead. In the desktop shell a webview download
 * drops into ~/Downloads without asking, so the save goes through a native
 * panel — and its answer comes back so the button can say where it went.
 */
export async function downloadExport(
  sessionId: string,
  title?: string | null,
): Promise<string | undefined> {
  const res = await apiFetch(`/export?session_id=${encodeURIComponent(sessionId)}`);
  await throwOnError(res);
  const blob = await res.blob();
  const fileName = exportFileName(sessionId, title);
  if (inDesktopShell()) {
    const { invoke } = await import("@tauri-apps/api/core");
    const saved = await invoke<string | null>("save_export", {
      fileName,
      contents: new Uint8Array(await blob.arrayBuffer()),
    });
    return saved ?? undefined;
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
  return undefined;
}

/**
 * Newest stored sequence number for a session, or 0.
 *
 * Covers `(session_id, seq)`, so this is an index probe: it answers "has this
 * session moved" for a few hundred bytes, against a projection that has to be
 * rebuilt from every event it ever received. A reader that has to notice a
 * change it was not told about pays this instead of the view.
 *
 * It counts *stored* events. A message still being written lives in the
 * service's live overlay and never reaches the log, so a moving head means
 * something durable landed — a user turn, a finished message, a tool result —
 * not that the text on screen is still changing.
 */
export async function readHead(id: string): Promise<number> {
  const r = await getJson<{ events: { seq: number }[] }>(
    `/events?session_id=${encodeURIComponent(id)}&order=desc&limit=1`,
  );
  return r.events[0]?.seq ?? 0;
}

export async function readViewTail(id: string, turns: number, filesKey?: string): Promise<ViewTail> {
  const q = new URLSearchParams({ tail: String(turns) });
  if (filesKey) q.set("files_key", filesKey);
  return getJson<ViewTail>(`/sessions/${encodeURIComponent(id)}/view?${q}`);
}

export function searchGlobal(
  q: string,
  opts: {
    workspace?: string;
    kind?: GlobalSearchKind;
    archived?: boolean;
    limit?: number;
    offset?: number;
  } = {},
  signal?: AbortSignal,
): Promise<GlobalSearchResponse> {
  const query = new URLSearchParams({ q });
  if (opts.workspace) query.set("workspace", opts.workspace);
  if (opts.kind) query.set("kind", opts.kind);
  if (opts.archived) query.set("archived", "1");
  if (opts.limit !== undefined) query.set("limit", String(opts.limit));
  if (opts.offset !== undefined) query.set("offset", String(opts.offset));
  return getJson<GlobalSearchResponse>(`/search?${query}`, { signal });
}

/** Full-text search inside one session. Backed by the store's FTS index. */
export async function searchSession(
  id: string,
  q: string,
  limit = 300,
): Promise<{ hits: SearchHit[]; more: boolean; partial: boolean }> {
  return getJson<{ hits: SearchHit[]; more: boolean; partial: boolean }>(
    `/sessions/${encodeURIComponent(id)}/search?q=${encodeURIComponent(q)}&limit=${limit}`,
  );
}

export async function importSession(id: string): Promise<void> {
  // A cold open waits on this before the transcript appears, so it cannot be
  // allowed to hang: a backend that has stopped answering would leave the pane
  // on its loading state for as long as the socket stayed open, with nothing on
  // screen saying why. Ten seconds is well past a real import of a long session
  // and short enough to read as a pause rather than a freeze.
  const res = await apiFetch(`/sessions/${encodeURIComponent(id)}/import`, {
    method: "POST",
    signal: AbortSignal.timeout(10_000),
  });
  await throwOnError(res);
}

export async function renameSession(id: string, title: string): Promise<void> {
  const res = await apiFetch(`/sessions/${encodeURIComponent(id)}/rename`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ title }),
  });
  await throwOnError(res);
}

export async function archiveSession(id: string): Promise<void> {
  await throwOnError(await apiFetch(`/sessions/${encodeURIComponent(id)}/archive`, { method: "POST" }));
}

export async function abortSession(id: string): Promise<void> {
  const res = await apiFetch(`/sessions/${encodeURIComponent(id)}/abort`, { method: "POST" });
  await throwOnError(res);
}

export async function revertSession(
  id: string,
  messageId: string,
  opts?: { abortIfBusy?: boolean },
): Promise<void> {
  await throwOnError(
    await apiFetch(`/sessions/${encodeURIComponent(id)}/revert`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        message_id: messageId,
        ...(opts?.abortIfBusy ? { abort_if_busy: true } : {}),
      }),
    }),
  );
}

export async function unrevertSession(id: string): Promise<void> {
  await throwOnError(await apiFetch(`/sessions/${encodeURIComponent(id)}/unrevert`, { method: "POST" }));
}

/**
 * Take a message back out of a running session's queue.
 *
 * `inboxId` is the id the message was sent with, which is also the id of the
 * turn it became. A message the agent has already picked up is refused with a
 * `ServiceError` carrying `inbox-gone`, so the caller can say so instead of
 * showing a withdrawn message that is still going to be answered.
 */
export async function cancelQueued(sessionId: string, inboxId: string): Promise<void> {
  await throwOnError(
    await apiFetch(`/sessions/${encodeURIComponent(sessionId)}/inbox/${encodeURIComponent(inboxId)}/cancel`, {
      method: "POST",
    }),
  );
}

/** Opens a session on the chosen connection, with this briefing and prompt choice as its first turn. */
export async function handoffSession(id: string, connectionId: string, choice: PromptChoice): Promise<string> {
  const res = await apiFetch(`/sessions/${encodeURIComponent(id)}/handoff`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ connection_id: connectionId, ...choice }),
  });
  await throwOnError(res);
  const data = (await res.json()) as { id: string };
  return data.id;
}

/**
 * A new session with this one's messages: all of them, those before `before`,
 * or those up to and including `through`.
 */
export async function forkSession(
  id: string,
  at: { before: string } | { through: string } | "all",
): Promise<string> {
  const body = at === "all" ? {} : "before" in at ? { message_id: at.before } : { message_id: at.through, through: true };
  const res = await apiFetch(`/sessions/${encodeURIComponent(id)}/fork`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  await throwOnError(res);
  const data = (await res.json()) as { id: string };
  return data.id;
}

export async function summarizeSession(
  id: string,
  model?: { providerID: string; modelID: string },
): Promise<void> {
  await throwOnError(
    await apiFetch(`/sessions/${encodeURIComponent(id)}/summarize`, {
      method: "POST",
      headers: model ? { "content-type": "application/json" } : undefined,
      body: model ? JSON.stringify({ model }) : undefined,
    }),
  );
}

/** Publishes the session; resolves with its share URL when the backend hands one back. */
export async function shareSession(id: string): Promise<string | undefined> {
  const res = await apiFetch(`/sessions/${encodeURIComponent(id)}/share`, { method: "POST" });
  await throwOnError(res);
  const body = (await res.json().catch(() => ({}))) as { url?: string | null };
  return body.url ?? undefined;
}

export async function unshareSession(id: string): Promise<void> {
  await throwOnError(await apiFetch(`/sessions/${encodeURIComponent(id)}/unshare`, { method: "POST" }));
}

export async function respondQuestion(
  requestId: string,
  decision: "reply" | "reject",
  answers?: string[][],
): Promise<void> {
  const res = await apiFetch(`/questions/${encodeURIComponent(requestId)}/respond`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ decision, answers }),
  });
  if (!res.ok) throw ServiceError.http(res.status);
}

export async function respondPermission(
  requestId: string,
  decision: "allow" | "deny",
  scope?: "once" | "always",
): Promise<void> {
  const res = await apiFetch(`/permissions/${encodeURIComponent(requestId)}/respond`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ decision, scope }),
  });
  if (!res.ok) throw ServiceError.http(res.status);
}

/** Whether this session stops asking, or follows the shared policy. */
export type SessionPolicyMode = "auto" | "inherit";

/** What happens to a call nobody wrote a rule about. */
export type PolicyPosture = "ask" | "allow" | "deny";

export async function readSessionPolicy(
  id: string,
): Promise<{ mode: SessionPolicyMode; posture: PolicyPosture }> {
  const res = await apiFetch(`/sessions/${encodeURIComponent(id)}/policy`);
  if (!res.ok) throw ServiceError.http(res.status);
  const body = (await res.json()) as { mode?: string; posture?: string };
  const posture: PolicyPosture = body.posture === "allow" || body.posture === "deny" ? body.posture : "ask";
  return { mode: body.mode === "auto" ? "auto" : "inherit", posture };
}

export async function setSessionPolicy(id: string, mode: SessionPolicyMode): Promise<void> {
  const res = await apiFetch(`/sessions/${encodeURIComponent(id)}/policy`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ mode }),
  });
  if (!res.ok) throw ServiceError.http(res.status);
}

export async function setGoal(sessionId: string, text: string): Promise<void> {
  await throwOnError(
    await apiFetch(`/sessions/${encodeURIComponent(sessionId)}/goal`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text }),
    }),
  );
}

export async function setGoalPaused(sessionId: string, paused: boolean): Promise<void> {
  await throwOnError(
    await apiFetch(`/sessions/${encodeURIComponent(sessionId)}/goal`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ paused }),
    }),
  );
}

export async function clearGoal(sessionId: string): Promise<void> {
  await throwOnError(
    await apiFetch(`/sessions/${encodeURIComponent(sessionId)}/goal`, { method: "DELETE" }),
  );
}

export function listProviders(connectionId: string): Promise<{ providers: ApiProvider[] }> {
  return getJson(`/connections/${encodeURIComponent(connectionId)}/providers`);
}

export async function saveProviderKey(connectionId: string, providerId: string, key: string): Promise<void> {
  const res = await apiFetch(`/connections/${encodeURIComponent(connectionId)}/providers/${encodeURIComponent(providerId)}`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ key }),
  });
  await throwOnError(res);
}

export async function removeProviderKey(connectionId: string, providerId: string): Promise<void> {
  const res = await apiFetch(`/connections/${encodeURIComponent(connectionId)}/providers/${encodeURIComponent(providerId)}`, {
    method: "DELETE",
  });
  await throwOnError(res);
}

export async function beginProviderLogin(
  connectionId: string,
  providerId: string,
  method: number,
  inputs?: Record<string, string>,
): Promise<OAuthStart> {
  const res = await apiFetch(`/connections/${encodeURIComponent(connectionId)}/providers/${encodeURIComponent(providerId)}/oauth`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ method, ...(inputs ? { inputs } : {}) }),
  });
  await throwOnError(res);
  return (await res.json()) as OAuthStart;
}

export async function finishProviderLogin(
  connectionId: string,
  providerId: string,
  method: number,
  code: string | undefined,
  signal?: AbortSignal,
  attempt?: string,
): Promise<void> {
  const res = await apiFetch(
    `/connections/${encodeURIComponent(connectionId)}/providers/${encodeURIComponent(providerId)}/oauth/callback`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ method, ...(code ? { code } : {}), ...(attempt ? { attempt } : {}) }),
      signal,
    },
  );
  await throwOnError(res);
}

export function readOpencodeLaunch(): Promise<OpencodeLaunch> {
  return getJson<OpencodeLaunch>("/desktop/opencode");
}

export async function saveOpencodeMode(
  mode: OpencodeLaunchMode,
  apiVersion?: OpencodeApiVersion,
): Promise<{ mode: OpencodeLaunchMode; apiVersion: OpencodeApiVersion; applied: "next-launch" }> {
  const res = await apiFetch("/desktop/opencode", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ mode, ...(apiVersion ? { apiVersion } : {}) }),
  });
  await throwOnError(res);
  return (await res.json()) as { mode: OpencodeLaunchMode; apiVersion: OpencodeApiVersion; applied: "next-launch" };
}

export async function savePolicy(policy: Policy): Promise<void> {
  const res = await apiFetch("/policy", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(policy),
  });
  await throwOnError(res);
}

export async function clearPolicy(): Promise<void> {
  await throwOnError(await apiFetch("/policy", { method: "DELETE" }));
}

export async function syncBackend(): Promise<{ connected: boolean; imported: number }> {
  const res = await apiFetch("/sync", { method: "POST" });
  const data = (await res.json().catch(() => ({}))) as {
    connected?: boolean;
    imported?: number;
    error?: string;
  };
  if (!res.ok) throw ServiceError.http(res.status, data?.error);
  return { connected: data.connected === true, imported: data.imported ?? 0 };
}

export async function connectBackend(body: {
  backend?: "opencode" | "acp";
  baseUrl?: string;
  command?: string;
  args?: string[];
  cwd?: string;
  name?: string;
  directory?: string;
  username?: string;
  password?: string;
  placement?: "embed" | "external";
}): Promise<string> {
  const res = await apiFetch("/connect", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = (await res.json().catch(() => ({}))) as { id?: string; error?: string };
  if (!res.ok) throw ServiceError.http(res.status, data?.error);
  return data.id!;
}

export async function disconnectBackend(id: string): Promise<void> {
  await throwOnError(await apiFetch(`/connections/${encodeURIComponent(id)}`, { method: "DELETE" }));
}

/** Drop a remembered address so the next launch does not dial it again. */
export async function forgetBackend(endpoint: string): Promise<void> {
  await throwOnError(
    await apiFetch("/connections/forget", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ endpoint }),
    }),
  );
}

export async function testPolicy(body: {
  tool: string;
  input: Record<string, unknown>;
  policy?: unknown;
}): Promise<PolicyDecision> {
  const res = await apiFetch("/policy/test", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = (await res.json().catch(() => ({}))) as PolicyDecision & { error?: string };
  if (!res.ok) throw ServiceError.http(res.status, data?.error);
  return data;
}

/**
 * Dollars, at a precision that matches the size of the number.
 *
 * Four places on every figure is false precision once a session costs dollars
 * — `$5.9363` is noise past the cent — and throws away the only digit that
 * carries information when it costs fractions of one, where `$0.0013` would
 * otherwise round to `$0.00`.
 */
export function fmtUsd(n: number) {
  if (!Number.isFinite(n) || n === 0) return "$0.00";
  return `$${n.toFixed(Math.abs(n) < 1 ? 4 : 2)}`;
}

/**
 * Always cents, for a column that is read down its length.
 *
 * `fmtUsd` widens to four places below a dollar so a lone session that cost
 * fractions of one does not print as `$0.00`. In a column where each row is
 * compared with the next, that rule makes the `$` step sideways row by row and
 * the decimal points never line up — the precision the reader wants least is
 * the one they cannot scan. Same figures, same order, aligned.
 */
export function fmtUsdFlat(n: number): string {
  if (!Number.isFinite(n)) return "$0.00";
  return `$${n.toFixed(2)}`;
}

/**
 * A duration at a size you can read at a glance.
 *
 * Milliseconds alone go to five digits on any real model call, and seconds alone
 * lose the sub-second tool calls that are the whole point of a timing view. Past
 * ten seconds the hundredths stop paying for the width they take, and past a
 * minute the figure wants to read as a clock rather than as a number.
 */
export function fmtDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "—";
  if (ms < 1_000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1_000).toFixed(ms < 10_000 ? 2 : 1)} s`;
  const m = Math.floor(ms / 60_000);
  return `${m} m ${String(Math.round((ms % 60_000) / 1_000)).padStart(2, "0")} s`;
}

export function fmtDurationDelta(ms: number | null): string {
  if (ms == null || !Number.isFinite(ms)) return "—";
  const sign = ms > 0 ? "+" : ms < 0 ? "-" : "";
  return `${sign}${fmtDuration(Math.abs(ms))}`;
}

/** Placeholder workspaces the adapter emits before a real directory is known. */
export function realWorkspace(ws?: string | null): string | undefined {
  if (!ws || ws === "unknown" || ws === "no workspace") return undefined;
  return ws;
}

/** A workspace's one-word name — the last path segment, or the root marker
 *  when the session sits at `/`. */
export function folderLabel(ws: string | null | undefined): string | undefined {
  const real = realWorkspace(ws ?? undefined);
  if (!real) return undefined;
  return real === "/" || real === "\\" ? t("path.root") : real.split(/[/\\]/).filter(Boolean).at(-1);
}

/**
 * The status vocabulary, in one place: which colour a dot takes, and which
 * dictionary key names it. Keys rather than finished words, so a caller renders
 * them with `t()` instead of freezing a language into a module-level object.
 */
export const STATUS_DOT: Record<string, string> = {
  active: "bg-status-active",
  completed: "bg-status-completed",
  error: "bg-status-error",
  cancelled: "bg-status-cancelled",
};

export const STATUS_LABEL: Record<string, MessageKey> = {
  active: "api.status.active",
  completed: "api.status.completed",
  error: "api.status.error",
  cancelled: "api.status.cancelled",
};

/**
 * The backend's own name, spelled the way its author does. `opencode` is a
 * product, not a lowercase word, and printing the raw field made a sidebar row
 * and the session's own popover disagree about what it is called.
 */
export function backendLabel(backend: string): string {
  if (backend === "opencode") return "OpenCode";
  if (backend === "acp") return "ACP";
  return backend;
}
