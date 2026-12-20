import { ServiceError } from "./errors";
import { apiFetch } from "./api";

/**
 * Where new worktree checkouts go.
 *
 * `worktreeRoot` is what the reader chose (null when they never did), and
 * `createsIn` is where the next one would actually land — the chosen folder,
 * or the state dir's own `worktrees` when there is no choice.
 */
export interface WorktreeRootInfo {
  worktreeRoot: string | null;
  createsIn: string | null;
  knownRoots: string[];
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await apiFetch(path, init);
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    throw ServiceError.http(res.status, body?.error);
  }
  return (await res.json()) as T;
}

export function readWorktreeRoot(): Promise<WorktreeRootInfo> {
  return request<WorktreeRootInfo>("/desktop/worktree-root");
}

/** An empty `path` clears the setting and goes back to the default. */
export function setWorktreeRoot(path: string): Promise<{ worktreeRoot: string | null }> {
  return request("/desktop/worktree-root", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ path }),
  });
}
