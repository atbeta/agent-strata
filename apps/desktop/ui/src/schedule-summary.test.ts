import { describe, expect, test } from "bun:test";
import type { ScheduleRow, ScheduleRun } from "./api";
import {
  attentionScheduleRows,
  latestScheduleRun,
  nextScheduleRow,
  scheduleRowsForSession,
  upcomingScheduleRows,
} from "./schedule-summary";

function row(over: Partial<ScheduleRow> = {}): ScheduleRow {
  return {
    id: "sch_1",
    name: "standup",
    prompt: "post the summary",
    created_by: "opencode:creator",
    enabled: true,
    when: { kind: "daily", hour: 9, minute: 0 },
    target: { kind: "session", session_id: "opencode:me" },
    next_at: "2026-11-20T09:00:00.000Z",
    ...over,
  };
}

describe("the current session's schedule summary", () => {
  test("counts tasks aimed at the session, not tasks merely created by it", () => {
    const rows = [
      row(),
      row({ id: "sch_2", target: { kind: "session", session_id: "opencode:other" } }),
      row({ id: "sch_3", target: { kind: "new_session" } }),
    ];
    expect(scheduleRowsForSession(rows, "opencode:me").map((item) => item.id)).toEqual(["sch_1"]);
  });

  test("chooses the nearest enabled run and ignores paused or invalid dates", () => {
    const rows = [
      row({ id: "later", next_at: "2026-11-21T09:00:00.000Z" }),
      row({ id: "paused", enabled: false, next_at: "2026-11-19T09:00:00.000Z" }),
      row({ id: "broken", next_at: "not-a-date" }),
      row({ id: "nearest", next_at: "2026-11-20T08:00:00.000Z" }),
    ];
    expect(nextScheduleRow(rows)?.id).toBe("nearest");
    expect(nextScheduleRow(rows.map((item) => ({ ...item, enabled: false })))).toBeUndefined();
  });
});

describe("the overview's read of the schedules", () => {
  test("a failed, missed or skipped fire asks for attention; ok and late do not", () => {
    const rows = [
      row({ id: "sch_ok", last_result: "ok" }),
      row({ id: "sch_late", last_result: "late" }),
      row({ id: "sch_failed", last_result: "failed" }),
      row({ id: "sch_missed", last_result: "missed" }),
      row({ id: "sch_busy", last_result: "skipped-busy" }),
      row({ id: "sch_waiting", last_result: "skipped-waiting" }),
      row({ id: "sch_never" }),
    ];
    // A paused failure keeps its row: the plugin disables a schedule on the
    // very paths this list exists for, so `enabled` cannot tell a reader's
    // pause apart from a dead one-shot or a target that ended.
    expect(attentionScheduleRows(rows).map((item) => item.id)).toEqual([
      "sch_failed",
      "sch_missed",
      "sch_busy",
      "sch_waiting",
    ]);
  });

  test("a disabled schedule with an unclean result still asks for attention", () => {
    const rows = [
      row({ id: "sch_oneshot", enabled: false, last_result: "missed" }),
      row({ id: "sch_paused_ok", enabled: false, last_result: "ok" }),
    ];
    expect(attentionScheduleRows(rows).map((item) => item.id)).toEqual(["sch_oneshot"]);
  });

  test("permission states ask for attention even after the prompt was accepted", () => {
    const rows = [row({ id: "sch_ok", last_result: "ok" }), row({ id: "sch_denied", last_result: "ok" })];
    const runs = [{
      id: "run_denied",
      schedule_id: "sch_denied",
      trigger: "schedule",
      ran_at: "2026-11-19T10:00:00.000Z",
      result: "ok",
      execution_status: "permission-denied",
    }] as ScheduleRun[];
    expect(attentionScheduleRows(rows, runs).map((item) => item.id)).toEqual(["sch_denied"]);
    expect(latestScheduleRun(runs, "sch_denied")?.id).toBe("run_denied");
  });

  test("upcoming runs sort soonest first and skip paused or dateless rows", () => {
    const rows = [
      row({ id: "sch_later", next_at: "2026-11-20T18:00:00.000Z" }),
      row({ id: "sch_sooner", next_at: "2026-11-20T08:00:00.000Z" }),
      row({ id: "sch_paused", enabled: false, next_at: "2026-11-20T07:00:00.000Z" }),
      row({ id: "sch_nodate", next_at: null }),
    ];
    expect(upcomingScheduleRows(rows).map((item) => item.id)).toEqual(["sch_sooner", "sch_later"]);
  });
});
