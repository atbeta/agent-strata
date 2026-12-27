import { apiFetch, getPluginJson, throwOnError } from "./request";

/** One timed prompt, as the schedule plugin holds it. */
export interface ScheduleRow {
  id: string;
  name: string;
  prompt: string;
  created_by: string;
  workspace?: string;
  enabled: boolean;
  /** the shape depends on the kind: at, every, daily, weekly */
  when: { kind: string } & Record<string, unknown>;
  target: { kind: string } & Record<string, unknown>;
  model?: { providerID: string; modelID: string };
  next_at: string | null;
  last_run_at?: string;
  last_result?: string;
  last_note?: string;
  /** a stable code beside the note, so a reader can be shown a translated sentence */
  last_code?: string;
  /** the target session's name, when the plugin could resolve one */
  target_title?: string;
}

export interface ScheduleRun {
  id: string;
  schedule_id: string;
  trigger: "schedule" | "manual";
  scheduled_at?: string;
  ran_at: string;
  result: string;
  note?: string;
  code?: string;
  session_id?: string;
  execution_status?: "waiting-permission" | "permission-denied";
  permission_request_id?: string;
  permission_tool?: string;
  permission_reason?: string;
  permission_by?: "user" | "policy" | "auto";
  permission_checked?: boolean;
}

/** One session the reader may aim a schedule at. */
export interface ScheduleCandidate {
  session_id: string;
  title?: string;
  workspace?: string;
}

export async function scheduleCandidates(scope: { workspace: string } | { session: string }): Promise<ScheduleCandidate[]> {
  const query = new URLSearchParams(scope);
  type Candidates = { candidates?: ScheduleCandidate[] };
  const base = "/plugins/schedule/schedules";
  const data = await getPluginJson<Candidates | undefined>(`${base}/candidates?${query}`, undefined);
  if (data) return data.candidates ?? [];
  // An older service can outlive a UI refresh. Only its original global
  // page is available there, so still enforce the requested scope.
  const legacy = await getPluginJson<Candidates>(base, {});
  return (legacy.candidates ?? []).filter((row) =>
    "session" in scope ? row.session_id === scope.session : row.workspace === scope.workspace,
  );
}

export async function listSchedules(): Promise<{
  schedules: ScheduleRow[];
  runs: ScheduleRun[];
}> {
  const res = await apiFetch("/plugins/schedule/schedules?candidates=0");
  if (res.status === 404) return { schedules: [], runs: [] };
  if (!res.ok) await throwOnError(res);
  const parsed = (await res.json().catch(() => null)) as
    | { schedules?: ScheduleRow[]; runs?: ScheduleRun[] }
    | null;
  return {
    schedules: parsed?.schedules ?? [],
    runs: parsed?.runs ?? [],
  };
}

/** Make a timed prompt with an explicit workspace and target. */
export async function createSchedule(input: Record<string, unknown>): Promise<void> {
  const res = await apiFetch(`/plugins/schedule/schedules`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  });
  if (!res.ok) await throwOnError(res);
}

/** Change a timed prompt's text, timing or target. */
export async function updateSchedule(id: string, input: Record<string, unknown>): Promise<void> {
  const res = await apiFetch(`/plugins/schedule/schedules/${encodeURIComponent(id)}`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  });
  if (!res.ok) await throwOnError(res);
}

/** Pause a timed prompt, or let it run again. */
export async function toggleSchedule(id: string): Promise<void> {
  const res = await apiFetch(`/plugins/schedule/schedules/${encodeURIComponent(id)}/toggle`, {
    method: "POST",
  });
  if (!res.ok) await throwOnError(res);
}

/** Dispatch a schedule now without changing its next planned beat. */
export async function runSchedule(id: string): Promise<void> {
  const res = await apiFetch(`/plugins/schedule/schedules/${encodeURIComponent(id)}/run`, {
    method: "POST",
  });
  if (!res.ok) await throwOnError(res);
}

/** Remove a timed prompt. */
export async function deleteSchedule(id: string): Promise<void> {
  const res = await apiFetch(`/plugins/schedule/schedules/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
  if (!res.ok) await throwOnError(res);
}
