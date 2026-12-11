import { createEffect, createMemo, createResource, onCleanup } from "solid-js";
import { listSchedules, type ScheduleCandidate, type ScheduleRow } from "./api";
import { t } from "./i18n";
import { settled } from "./resource";
import { scheduleFacts } from "./schedule-format";
import { nextScheduleRow, scheduleRowsForSession } from "./schedule-summary";

export type SchedulesController = ReturnType<typeof useSchedules>;

export function useSchedules(sessionId: () => string, enabled: () => boolean = () => true) {
  const [data, { refetch }] = createResource(
    () => (enabled() ? sessionId() : undefined),
    (id) => listSchedules(id),
  );
  // A missing schedule plugin is an empty listing from `listSchedules`. Read
  // through `settled` for every later failure so a refresh cannot unmount the
  // session page. `loadState` still reports other errors to the panel.
  const rows = createMemo<ScheduleRow[]>(() => settled(data)?.schedules ?? []);
  const candidates = createMemo<ScheduleCandidate[]>(() => settled(data)?.candidates ?? []);
  const loadState = (): "loading" | "ready" | "error" => {
    if (settled(data) !== undefined) return "ready";
    if (data.error) return "error";
    return "loading";
  };
  const error = () => {
    const value = data.error;
    return value ? (value instanceof Error ? value.message : String(value)) : undefined;
  };
  const current = createMemo(() => scheduleRowsForSession(rows(), sessionId()));
  const count = createMemo(() => current().length);
  const names = createMemo(() => current().map((row) => row.name));
  const upcoming = createMemo(() => nextScheduleRow(current()));
  const next = () => {
    const row = upcoming();
    if (row) return scheduleFacts(row, sessionId()).next;
    return count() > 0 ? t("schedule.panel.noUpcoming") : "";
  };
  const reload = () => {
    void refetch();
  };

  createEffect(() => {
    if (!enabled()) return;
    sessionId();
    const timer = setInterval(reload, 5_000);
    onCleanup(() => clearInterval(timer));
  });

  return { rows, candidates, loadState, error, current, count, names, next, reload };
}
