import type {
  CommandPart,
  GlobalSearchKind,
  GlobalSearchResponse,
  Policy,
  PolicyDecision,
  PromptChoice,
  PromptPart,
  SearchHit,
  SessionCapabilities,
  SessionListSummary,
  SessionSource,
  TurnPair,
} from "@agent-strata/api";
import type { SessionView } from "@agent-strata/projector";
import { ServiceError } from "../errors";
import { displayTitle } from "../session-title";
import { inDesktopShell } from "../shell";
import { apiFetch, getJson, throwOnError } from "./request";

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
  shell?: { command: string; detail: string; since?: string };
  connection_id?: string;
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
  more?: boolean;
}

/** The last turns of a session's view, and where they sit in the whole. */
export interface ViewTail extends Omit<SessionView, "files_changed"> {
  turn_offset: number;
  prev_turn_id: string | null;
  files_key: string;
  files_changed?: SessionView["files_changed"];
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

export interface DailyUsageRow {
  session_id: string;
  day: string;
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

export type SessionPolicyMode = "auto" | "inherit";
export type PolicyPosture = "ask" | "allow" | "deny";

export function readCapabilities(sessionId: string): Promise<SessionCapabilities> {
  return getJson<SessionCapabilities>(`/sessions/${encodeURIComponent(sessionId)}/capabilities`);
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

export async function runShell(sessionId: string, command: string, choice: PromptChoice): Promise<void> {
  const { variant: _variant, ...rest } = choice;
  await throwOnError(
    await apiFetch(`/sessions/${encodeURIComponent(sessionId)}/shell`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ command, ...rest }),
    }),
  );
}

export function exportFileName(sessionId: string, title?: string | null): string {
  const slug = fileSlug(displayTitle(title));
  if (slug) return `${slug}.ndjson`;
  return `session-${sessionId.replace(/[^\w.-]+/g, "_")}.ndjson`;
}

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

export function fetchDailyUsage(tz: string): Promise<DailyUsageRow[]> {
  return getJson<{ rows: DailyUsageRow[] }>(`/usage/daily?tz=${encodeURIComponent(tz)}`).then(
    (r) => r.rows,
  );
}

export async function attachmentUrl(id: string): Promise<string> {
  const res = await apiFetch(`/attachments/${encodeURIComponent(id)}`);
  await throwOnError(res);
  return URL.createObjectURL(await res.blob());
}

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

export async function cancelQueued(sessionId: string, inboxId: string): Promise<void> {
  await throwOnError(
    await apiFetch(`/sessions/${encodeURIComponent(sessionId)}/inbox/${encodeURIComponent(inboxId)}/cancel`, {
      method: "POST",
    }),
  );
}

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
