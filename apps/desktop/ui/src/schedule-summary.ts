import type { ScheduleRow, ScheduleRun } from "./api";

export function scheduleRowsForSession(
  rows: readonly ScheduleRow[],
  sessionId: string,
): ScheduleRow[] {
  return rows.filter(
    (row) => row.target.kind === "session" && row.target.session_id === sessionId,
  );
}

export function nextScheduleRow(rows: readonly ScheduleRow[]): ScheduleRow | undefined {
  return rows
    .filter((row) => row.enabled && Number.isFinite(Date.parse(row.next_at ?? "")))
    .sort((left, right) => Date.parse(left.next_at!) - Date.parse(right.next_at!))[0];
}

/**
 * A run that did not run clean is a thing the overview exists to say.
 *
 * `late` is absent on purpose: the fire went out, only behind the clock, and
 * the reader's question "did it run" is answered yes. The four here all mean
 * it did not — and because a schedule fires whether anyone is watching or
 * not, the transcript of the target session is the only other place the
 * failure would ever surface.
 */
const UNCLEAN = new Set(["failed", "missed", "skipped-busy", "skipped-waiting"]);

/** The later of two runs of one schedule; equal stamps keep the first seen. */
const isNewer = (run: ScheduleRun, than: ScheduleRun) => Date.parse(run.ran_at) > Date.parse(than.ran_at);

export function latestScheduleRuns(runs: readonly ScheduleRun[]): ReadonlyMap<string, ScheduleRun> {
  const latest = new Map<string, ScheduleRun>();
  for (const run of runs) {
    const seen = latest.get(run.schedule_id);
    if (!seen || isNewer(run, seen)) latest.set(run.schedule_id, run);
  }
  return latest;
}

/**
 * Permission states ask for attention too, and only the latest run of a
 * schedule is asked. A denial is terminal for the run that earned it, so
 * reading the whole history would keep a schedule flagged for months after
 * the reader retried it and it ran clean — a badge with no way to clear it.
 */
export function attentionScheduleRows(
  rows: readonly ScheduleRow[],
  runs: readonly ScheduleRun[] = [],
): ScheduleRow[] {
  const latest = latestScheduleRuns(runs);
  return rows.filter((row) => {
    const status = latest.get(row.id)?.execution_status;
    return (
      status === "waiting-permission" ||
      status === "permission-denied" ||
      (row.last_result !== undefined && UNCLEAN.has(row.last_result))
    );
  });
}

export function latestScheduleRun(
  runs: readonly ScheduleRun[],
  scheduleId: string,
): ScheduleRun | undefined {
  let latest: ScheduleRun | undefined;
  for (const run of runs) {
    if (run.schedule_id !== scheduleId) continue;
    if (!latest || isNewer(run, latest)) latest = run;
  }
  return latest;
}

/**
 * Enabled runs with a real fire time, soonest first. The list answers "what
 * is about to happen on my behalf", which is why paused rows are out: a
 * paused schedule is not about to do anything.
 */
export function upcomingScheduleRows(rows: readonly ScheduleRow[]): ScheduleRow[] {
  return rows
    .filter((row) => row.enabled && Number.isFinite(Date.parse(row.next_at ?? "")))
    .sort((left, right) => Date.parse(left.next_at!) - Date.parse(right.next_at!));
}
