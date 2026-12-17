import { explain } from "./errors";
import { createEffect, createMemo, createResource, onCleanup } from "solid-js";
import { listSchedules, type ScheduleRow, type ScheduleRun } from "./api";
import { settled } from "./resource";
import { holdRows, sameValue } from "./session-rows";
import { registryVersion } from "./plugin-registry";
import { attentionScheduleRows } from "./schedule-summary";
import {
  announceAutomationDenied,
  announceAutomationWaiting,
  automationPermissionTransitions,
  rememberAutomationPermissions,
} from "./notify";

export type SchedulesController = ReturnType<typeof useSchedules>;

// Polls return new JSON objects. Keep both the unchanged entries (so For
// preserves focus) and the array if no dependent work needs to run.
function stableRows<T extends { id: string }>(next: T[], prev?: T[]): T[] {
  if (!prev || next === prev) return next;
  const rows = holdRows(next, prev, (item) => item.id, sameValue);
  return prev.length === rows.length && rows.every((item, i) => item === prev[i]) ? prev : rows;
}

export function useSchedules(
  enabled: () => boolean = () => true,
  hot: () => boolean = () => false,
  now: () => number = Date.now,
) {
  let lastRefresh = Date.now();
  const [data, { refetch }] = createResource(
    () => (enabled() ? registryVersion() : undefined),
    () => listSchedules().finally(() => { lastRefresh = Date.now(); }),
  );
  const rows = createMemo((prev: ScheduleRow[] | undefined) => stableRows(settled(data)?.schedules ?? [], prev));
  const runs = createMemo((prev: ScheduleRun[] | undefined) => stableRows(settled(data)?.runs ?? [], prev));
  const attention = createMemo(() => attentionScheduleRows(rows(), runs()));
  const loadState = createMemo((): "loading" | "ready" | "error" => {
    if (settled(data) !== undefined) return "ready";
    if (data.error) return "error";
    return "loading";
  });
  const error = () => {
    const value = data.error;
    return value ? explain(value, "error.scheduleLoad") : undefined;
  };
  const reload = () => {
    void refetch();
  };

  // Route changes inside either mode must not postpone the next refresh.
  const interval = createMemo(() => enabled() ? (hot() ? 5_000 : 30_000) : 0);
  createEffect(() => {
    const ms = interval();
    if (!ms || data.loading) return;
    // Switching between the list and a session changes the deadline, but
    // never resets the age of the last result. Do not overlap slow polls.
    const elapsed = Math.max(0, Date.now() - lastRefresh);
    const timer = setTimeout(reload, Math.max(0, ms - elapsed));
    onCleanup(() => clearTimeout(timer));
  });

  const permissionSeen = new Map<string, string>();
  let permissionNoticesReady = false;
  createEffect(() => {
    if (loadState() !== "ready") return;
    const current = [...runs()].sort((left, right) => Date.parse(left.ran_at) - Date.parse(right.ran_at));
    if (!permissionNoticesReady) {
      rememberAutomationPermissions(permissionSeen, current);
      permissionNoticesReady = true;
      return;
    }
    const transitions = automationPermissionTransitions(permissionSeen, current);
    for (const run of transitions) {
      const name = rows().find((row) => row.id === run.schedule_id)?.name ?? run.schedule_id;
      if (run.execution_status === "waiting-permission") announceAutomationWaiting(name, run.schedule_id);
      if (run.execution_status === "permission-denied") announceAutomationDenied(name, run.schedule_id);
    }
    rememberAutomationPermissions(permissionSeen, current);
  });

  return { rows, runs, attention, loadState, error, reload, now };
}
