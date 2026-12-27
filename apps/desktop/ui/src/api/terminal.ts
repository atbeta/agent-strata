import { ServiceError } from "../errors";
import { apiFetch, getPluginJson, streamUrlFor, throwOnError } from "./request";

export interface PtySession {
  id: string;
  title: string;
  command: string;
  cwd: string;
  status: "running" | "exited";
  exit_code?: number | null;
  mode: "user" | "shared";
}

export interface PtyShell {
  name: string;
  /** Reported so the picker can show which binary would actually run. It is not
   *  a capability: the service resolves the name to this path server-side. */
  path: string;
  /** Whether the backend will accept this name. False entries are reported
   *  rather than hidden, so a shell that is installed but not offered has a
   *  reason to show. */
  acceptable: boolean;
}

export interface PtyListing {
  sessions: PtySession[];
  shells: PtyShell[];
}

export function listTerminals(sessionId: string): Promise<PtyListing> {
  const query = new URLSearchParams({ session: sessionId });
  return getPluginJson(
    `/plugins/terminal/terminals?${query}`,
    { sessions: [], shells: [] },
    { signal: AbortSignal.timeout(10_000) },
  );
}

/**
 * `shell` is a name from the listing above, never a path: the service resolves
 * it against its own whitelist and refuses anything outside it, which is also
 * why an unknown name is a 400 rather than something to retry.
 */
export async function openTerminal(
  sessionId: string,
  opts: { title?: string; shell?: string } = {},
): Promise<PtySession> {
  const body: { title?: string; shell?: string } = {};
  if (opts.title) body.title = opts.title;
  if (opts.shell) body.shell = opts.shell;
  const query = new URLSearchParams({ session: sessionId });
  const res = await apiFetch(`/plugins/terminal/terminals?${query}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  });
  const data = (await res.json().catch(() => ({}))) as PtySession & { error?: string };
  if (!res.ok) throw ServiceError.http(res.status, data?.error);
  return data;
}

export async function closeTerminal(sessionId: string, ptyId: string): Promise<void> {
  const query = new URLSearchParams({ session: sessionId });
  await throwOnError(
    await apiFetch(`/plugins/terminal/terminals/${encodeURIComponent(ptyId)}?${query}`, {
      method: "DELETE",
    }),
  );
}

export async function setTerminalMode(
  sessionId: string,
  ptyId: string,
  mode: PtySession["mode"],
): Promise<PtySession> {
  const query = new URLSearchParams({ session: sessionId });
  const res = await apiFetch(`/plugins/terminal/terminals/${encodeURIComponent(ptyId)}/mode?${query}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ mode }),
    signal: AbortSignal.timeout(10_000),
  });
  const data = (await res.json().catch(() => ({}))) as PtySession & { error?: string };
  if (!res.ok) throw ServiceError.http(res.status, data?.error);
  return data;
}

export async function resizeTerminal(sessionId: string, ptyId: string, rows: number, cols: number): Promise<void> {
  const query = new URLSearchParams({ session: sessionId });
  await throwOnError(
    await apiFetch(`/plugins/terminal/terminals/${encodeURIComponent(ptyId)}/size?${query}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ rows, cols }),
    }),
  );
}

/** The native plugin owns the PTY; closing this socket only detaches the page. */
export async function terminalSocket(sessionId: string, ptyId: string): Promise<string> {
  const query = new URLSearchParams({ session: sessionId });
  const path = `/plugins/terminal/terminals/${encodeURIComponent(ptyId)}/connect?${query}`;
  return (await streamUrlFor(path)).replace(/^http/, "ws");
}
