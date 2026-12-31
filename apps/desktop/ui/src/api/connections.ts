import type {
  ApiProvider,
  CommandInfo,
  FileBody,
  FileNode,
  OAuthStart,
  OpencodeApiVersion,
  OpencodeLaunch,
  OpencodeLaunchMode,
  PathProbe,
  ReviewDiff,
  VcsInfo,
  WorkspaceInfo,
  WorktreeCreated,
} from "@agent-strata/api";
import { ServiceError } from "../errors";
import { apiFetch, getJson, throwOnError } from "./request";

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

/** A read of the session's OpenCode backend beyond its record: files, commands, VCS. */
export function opencodePath(sessionId: string, path: string, query?: Record<string, string | number>): string {
  const q = query ? new URLSearchParams(Object.entries(query).map(([k, v]) => [k, String(v)])).toString() : "";
  return `/sessions/${encodeURIComponent(sessionId)}/opencode${path}${q ? `?${q}` : ""}`;
}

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

export function readVcsDiff(sessionId: string, mode: "git" | "branch"): Promise<ReviewDiff[] | undefined> {
  return readOpencode<ReviewDiff[]>(sessionId, "/vcs/diff", { mode });
}

export function listFiles(sessionId: string, path: string): Promise<FileNode[] | undefined> {
  return readOpencode<FileNode[]>(sessionId, "/file", { path });
}

export function readFileBody(sessionId: string, path: string): Promise<FileBody | undefined> {
  return readOpencode<FileBody>(sessionId, "/file/content", { path });
}

export function findFiles(sessionId: string, query: string, signal?: AbortSignal): Promise<string[] | undefined> {
  return readOpencode<string[]>(sessionId, "/find/file", { query, limit: 20, dirs: "false" }, signal);
}

export async function openInEditor(editor: "cursor" | "vscode", path: string): Promise<void> {
  const res = await apiFetch("/desktop/editor", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ editor, path }),
  });
  await throwOnError(res);
}

export async function revealPath(path: string): Promise<void> {
  const res = await apiFetch("/desktop/reveal", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ path }),
  });
  await throwOnError(res);
}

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

export function listProviders(connectionId: string): Promise<{ providers: ApiProvider[] }> {
  return getJson(`/connections/${encodeURIComponent(connectionId)}/providers`);
}

export async function saveProviderKey(connectionId: string, providerId: string, key: string): Promise<void> {
  const res = await apiFetch(
    `/connections/${encodeURIComponent(connectionId)}/providers/${encodeURIComponent(providerId)}`,
    {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ key }),
    },
  );
  await throwOnError(res);
}

export async function removeProviderKey(connectionId: string, providerId: string): Promise<void> {
  const res = await apiFetch(
    `/connections/${encodeURIComponent(connectionId)}/providers/${encodeURIComponent(providerId)}`,
    {
      method: "DELETE",
    },
  );
  await throwOnError(res);
}

export async function beginProviderLogin(
  connectionId: string,
  providerId: string,
  method: number,
  inputs?: Record<string, string>,
): Promise<OAuthStart> {
  const res = await apiFetch(
    `/connections/${encodeURIComponent(connectionId)}/providers/${encodeURIComponent(providerId)}/oauth`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ method, ...(inputs ? { inputs } : {}) }),
    },
  );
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

export async function forgetBackend(endpoint: string): Promise<void> {
  await throwOnError(
    await apiFetch("/connections/forget", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ endpoint }),
    }),
  );
}
