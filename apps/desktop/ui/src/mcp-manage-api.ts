import { apiFetch, type McpServerStatus } from "./api";
import { ServiceError } from "./errors";

export interface ManagedMcpConfig {
  type: "local" | "remote";
  command?: string[];
  environment?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  enabled: boolean;
  timeout?: number;
}

export interface McpToolSummary {
  name: string;
  description?: string;
}

export interface McpInventory {
  tools: McpToolSummary[];
  resources: number;
  source: "opencode" | "probe";
  probedAt: number;
}

export interface ManagedMcpItem {
  name: string;
  scope: "global" | "project" | "runtime";
  file: string | null;
  writable: boolean;
  config?: ManagedMcpConfig;
  status?: McpServerStatus;
  inventory?: McpInventory;
}

export interface ManagedMcpListing {
  servers: ManagedMcpItem[];
  workspaces: { directory: string; name?: string }[];
  workspace: string | null;
  connection: { id: string; name?: string; local: boolean };
  globalAvailable: boolean;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await apiFetch(path, init);
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string; code?: string };
    throw ServiceError.http(res.status, body?.error, body?.code);
  }
  return (await res.json()) as T;
}

export function readManagedMcp(
  connectionId: string,
  workspace?: string,
): Promise<ManagedMcpListing> {
  const params = new URLSearchParams({ connection: connectionId });
  if (workspace) params.set("workspace", workspace);
  return request<ManagedMcpListing>(`/mcp/manage?${params}`);
}

export function saveManagedMcp(
  name: string,
  body: {
    connection: string;
    workspace?: string;
    scope: "global" | "project";
    config: {
      type: "local" | "remote";
      command?: string | string[];
      environment?: Record<string, string>;
      url?: string;
      headers?: Record<string, string>;
      enabled: boolean;
      timeout?: number;
    };
  },
): Promise<{ ok: true; name: string; scope: "global" | "project"; file: string; reloaded: boolean; deferred?: boolean }> {
  return request(`/mcp/manage/${encodeURIComponent(name)}`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

export function deleteManagedMcp(
  name: string,
  params: { connection: string; scope: "global" | "project"; workspace?: string },
): Promise<{ ok: true; reloaded: boolean; deferred?: boolean }> {
  const qs = new URLSearchParams({ connection: params.connection, scope: params.scope });
  if (params.workspace) qs.set("workspace", params.workspace);
  return request(`/mcp/manage/${encodeURIComponent(name)}?${qs}`, { method: "DELETE" });
}

export function toggleManagedMcp(
  name: string,
  action: "connect" | "disconnect",
  body: { connection: string; workspace?: string },
): Promise<{ ok: true; status?: McpServerStatus }> {
  return request(`/mcp/manage/${encodeURIComponent(name)}/${action}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

export function startManagedMcpAuth(
  name: string,
  body: { connection: string; workspace?: string },
): Promise<{ url: string } | { ok: true }> {
  return request(`/mcp/manage/${encodeURIComponent(name)}/auth`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

export function finishManagedMcpAuth(
  name: string,
  body: { connection: string; workspace?: string; code: string },
): Promise<{ ok: true; status?: McpServerStatus }> {
  return request(`/mcp/manage/${encodeURIComponent(name)}/auth/callback`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

export function inspectManagedMcp(body: {
  connection: string;
  workspace?: string;
  names?: string[];
  force?: boolean;
}): Promise<{ inventory: Record<string, McpInventory> }> {
  return request(`/mcp/manage/inspect`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}
