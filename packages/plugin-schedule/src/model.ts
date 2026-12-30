// What a schedule is and when it fires.
//
// The grammar is deliberately small — `at`, `every`, `daily`, `weekly` —
// because a hand-rolled RFC 5545 subset is a bug farm (DST, BY* semantics)
// and these four cover how an agent actually defers work. Local wall time
// for the clock-based kinds: the user reads 09:00 as 09:00 in their zone.

/** Epoch-milliseconds based kinds and wall-clock kinds, one schedule one when. */
export type When =
  | { kind: "at"; at: number }
  | { kind: "every"; everyMs: number }
  | { kind: "daily"; hour: number; minute: number }
  | { kind: "weekly"; weekday: number; weekdays?: number[]; hour: number; minute: number };

export type Target =
  | { kind: "session"; session_id: string }
  | { kind: "new_session"; connection_id?: string };

export interface ScheduleModel {
  providerID: string;
  modelID: string;
}

export type RunResult = "ok" | "skipped-busy" | "skipped-waiting" | "failed" | "missed" | "late";

export type RunTrigger = "schedule" | "manual";
export type RunPermissionStatus = "waiting-permission" | "permission-denied";

export interface ScheduleRun {
  id: string;
  schedule_id: string;
  trigger: RunTrigger;
  /** The planned beat; absent for a manual run. */
  scheduled_at?: string;
  ran_at: string;
  result: RunResult;
  note?: string;
  code?: string;
  /** The session that received the prompt, including one created for this run. */
  session_id?: string;
  execution_status?: RunPermissionStatus;
  permission_request_id?: string;
  permission_tool?: string;
  permission_reason?: string;
  permission_by?: "user" | "policy" | "auto";
  /** Set once an idle turn has been scanned, so history is not rebuilt forever. */
  permission_checked?: boolean;
}

export interface Schedule {
  id: string;
  name: string;
  prompt: string;
  /** the casf session that created it — only the owner may update/delete; empty for app-created */
  created_by: string;
  /** Explicit for app-created schedules; legacy rows derive it from created_by. */
  workspace?: string;
  created_at: string;
  enabled: boolean;
  when: When;
  target: Target;
  /** Optional model override when target is `new_session`. Omit for backend default. */
  model?: ScheduleModel;
  /** computed; null for a finished one-shot */
  next_at: string | null;
  last_run_at?: string;
  last_result?: RunResult;
  last_note?: string;
  /**
   * A stable code for the note above. The note is prose for the log; the
   * code is what a reader's window can show a translated sentence for,
   * the way a service error carries a code beside its message.
   */
  last_code?: string;
  /** whether a missed fire may still run inside the catch-up window (default true) */
  catchup?: boolean;
}

const DAY_MS = 24 * 60 * 60 * 1000;

const WEEKDAY_ORDER = [1, 2, 3, 4, 5, 6, 0] as const;

const WEEKDAYS: Record<string, number> = {
  sun: 0,
  sunday: 0,
  mon: 1,
  monday: 1,
  tue: 2,
  tuesday: 2,
  wed: 3,
  wednesday: 3,
  thu: 4,
  thursday: 4,
  fri: 5,
  friday: 5,
  sat: 6,
  saturday: 6,
};

/** Deduplicate and order weekday numbers Mon..Sun (1..6, 0). */
export function normalizeWeekdays(days: readonly number[]): number[] {
  const set = new Set<number>();
  for (const day of days) {
    if (!Number.isInteger(day) || day < 0 || day > 6) {
      throw new Error(`weekday must be 0-6, got ${JSON.stringify(day)}`);
    }
    set.add(day);
  }
  return WEEKDAY_ORDER.filter((day) => set.has(day));
}

/** All weekdays a weekly schedule fires on, normalized Mon..Sun. */
export function weeklyDays(when: Extract<When, { kind: "weekly" }>): number[] {
  if (Array.isArray(when.weekdays) && when.weekdays.length > 0) {
    const valid = when.weekdays.filter((day) => Number.isInteger(day) && day >= 0 && day <= 6);
    if (valid.length > 0) return normalizeWeekdays(valid);
  }
  return Number.isInteger(when.weekday) && when.weekday >= 0 && when.weekday <= 6 ? [when.weekday] : [];
}

/** "HH:MM" or "H:MM" → wall-clock time, or a readable error. */
export function parseClock(text: string): { hour: number; minute: number } {
  const m = /^(\d{1,2}):(\d{2})$/.exec(text.trim());
  if (!m) throw new Error(`expected HH:MM, got ${JSON.stringify(text)}`);
  const hour = Number(m[1]);
  const minute = Number(m[2]);
  if (hour > 23 || minute > 59) throw new Error(`${text} is not a time of day`);
  return { hour, minute };
}

/** "fri 18:00" / "mon,wed,fri 09:00" → a weekly when. */
export function parseWeekly(text: string): { weekday: number; weekdays?: number[]; hour: number; minute: number } {
  const m = /^([a-z]+(?:\s*,\s*[a-z]+)*)\s+(.+)$/i.exec(text.trim());
  if (!m) throw new Error(`expected "<weekday[,weekday...]> HH:MM", got ${JSON.stringify(text)}`);
  const parsed: number[] = [];
  for (const part of m[1]!.split(",")) {
    const token = part.trim();
    const weekday = WEEKDAYS[token.toLowerCase()];
    if (weekday === undefined) throw new Error(`${token} is not a weekday`);
    parsed.push(weekday);
  }
  const weekdays = normalizeWeekdays(parsed);
  const clock = parseClock(m[2]!);
  return weekdays.length > 1
    ? { weekday: weekdays[0]!, weekdays, ...clock }
    : { weekday: weekdays[0]!, ...clock };
}

/**
 * The next wall-clock occurrence strictly after `after` (a local-time Date
 * read). `at` and `every` kinds do not come through here — their next is
 * arithmetic on next_at, done by the engine.
 */
export function nextClockAt(when: When, after: Date): number | null {
  if (when.kind !== "daily" && when.kind !== "weekly") return null;
  if (when.kind === "daily") {
    const d = new Date(after.getTime());
    d.setSeconds(0, 0);
    d.setHours(when.hour, when.minute, 0, 0);
    if (d.getTime() <= after.getTime()) d.setTime(d.getTime() + DAY_MS);
    return d.getTime();
  }
  const days = weeklyDays(when);
  if (days.length === 0) return null;
  let soonest = Number.POSITIVE_INFINITY;
  for (const weekday of days) {
    const d = new Date(after.getTime());
    d.setSeconds(0, 0);
    const delta = (weekday - d.getDay() + 7) % 7;
    d.setDate(d.getDate() + delta);
    d.setHours(when.hour, when.minute, 0, 0);
    if (d.getTime() <= after.getTime()) d.setDate(d.getDate() + 7);
    if (d.getTime() < soonest) soonest = d.getTime();
  }
  return Number.isFinite(soonest) ? soonest : null;
}

/** First fire time for a freshly created schedule. */
export function firstAt(when: When, now: number): number | null {
  switch (when.kind) {
    case "at":
      return when.at;
    case "every":
      return now + when.everyMs;
    default:
      return nextClockAt(when, new Date(now));
  }
}

/** The fire after `prev` for a repeating schedule; skips missed beats. */
export function followingAt(when: When, now: number): number | null {
  switch (when.kind) {
    case "at":
      return null;
    case "every":
      return now + when.everyMs;
    default:
      return nextClockAt(when, new Date(now));
  }
}

/** One readable line for list output. */
export function describeWhen(when: When): string {
  switch (when.kind) {
    case "at":
      return `once at ${new Date(when.at).toISOString()}`;
    case "every": {
      const mins = when.everyMs / 60000;
      return mins % 60 === 0 ? `every ${mins / 60}h` : `every ${mins}m`;
    }
    case "daily":
      return `daily ${String(when.hour).padStart(2, "0")}:${String(when.minute).padStart(2, "0")}`;
    case "weekly": {
      const days = weeklyDays(when).map(
        (weekday) => Object.keys(WEEKDAYS).find((k) => k.length === 3 && WEEKDAYS[k] === weekday) ?? "?",
      );
      return `${days.join(",") || "?"} ${String(when.hour).padStart(2, "0")}:${String(when.minute).padStart(2, "0")}`;
    }
  }
}
