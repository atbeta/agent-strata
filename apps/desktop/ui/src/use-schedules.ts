import { createEffect, createMemo, createResource, onCleanup } from "solid-js";
import { listSchedules, type ScheduleRow, type ScheduleRun } from "./api";
import { settled } from "./resource";
import { registryVersion } from "./plugin-registry";
import { attentionScheduleRows } from "./schedule-summary";
import {
  announceAutomationDenied,
  announceAutomationWaiting,
  automationPermissionTransitions,
  rememberAutomationPermissions,
} from "./notify";

export type SchedulesController = ReturnType<typeof useSchedules>;

export function useSchedules(enabled: () => boolean = () => true, hot: () => boolean = () => false) {
  const [data, { refetch }] = createResource(
    () => (enabled() ? registryVersion() : undefined),
    () => listSchedules(),
  );
  const rows = createMemo<ScheduleRow[]>(() => settled(data)?.schedules ?? []);
  const runs = createMemo<ScheduleRun[]>(() => settled(data)?.runs ?? []);
  const attention = createMemo(() => attentionScheduleRows(rows(), runs()));
  const loadState = (): "loading" | "ready" | "error" => {
    if (settled(data) !== undefined) return "ready";
    if (data.error) return "error";
    return "loading";
  };
  const error = () => {
    const value = data.error;
    return value ? (value instanceof Error ? value.message : String(value)) : undefined;
  };
  const reload = () => {
    void refetch();
  };

  // Route changes inside either mode must not postpone the next refresh.
  const interval = createMemo(() => enabled() ? (hot() ? 5_000 : 30_000) : 0);
  createEffect(() => {
    const ms = interval();
    if (!ms) return;
    const timer = setInterval(reload, ms);
    onCleanup(() => clearInterval(timer));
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

  return { rows, runs, attention, loadState, error, reload };
}
