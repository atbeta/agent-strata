import { ServiceError } from "./errors";
import { apiFetch } from "./api";

export interface SessionData {
  session_id: string;
  title: string | null;
  workspace: string | null;
  last_ts: string | null;
  rebuildable: number;
  local: number;
  rebuildable_bytes: number;
  local_bytes: number;
  backend: boolean;
  /** The connected backend can delete its copy; otherwise only local data goes. */
  can_delete: boolean;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await apiFetch(path, init);
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    throw ServiceError.http(res.status, body?.error);
  }
  return (await res.json()) as T;
}

export function unarchiveSession(id: string): Promise<void> {
  return request<{ ok: true }>(`/sessions/${encodeURIComponent(id)}/unarchive`, {
    method: "POST",
  }).then(() => undefined);
}

export function readSessionData(id: string): Promise<SessionData> {
  return request<SessionData>(`/sessions/${encodeURIComponent(id)}/data`);
}

export function deleteSession(id: string, localOnly: boolean): Promise<{
  ok: true;
  backend: boolean;
  deleted: number;
  local: number;
}> {
  return request(`/sessions/${encodeURIComponent(id)}${localOnly ? "?local=1" : ""}`, {
    method: "DELETE",
  });
}
