import { LOCALE_TAG, locale, t, type MessageKey } from "./i18n";

/**
 * The schedules panel's own vocabulary.
 *
 * Everything the backend sends about a schedule is a wire value: a weekday
 * is 0-6, a run result is "skipped-busy", a note is English prose. A reader
 * sees words. This file is where the two meet, so the panel component itself
 * only has to draw.
 *
 * It is a plain module and not part of a component because these are the
 * rules worth a test: a weekday that lands on Wednesday and a run result
 * that says the session was busy are both easy to get wrong quietly.
 */

/** The wire shape the plugin sends for one schedule's timing. */
export interface ScheduleWhen {
  kind: string;
  at?: number;
  everyMs?: number;
  hour?: number;
  minute?: number;
  weekday?: number;
  weekdays?: number[];
}

export interface ScheduleTarget {
  kind: string;
  session_id?: string;
  connection_id?: string;
}

/** One schedule as the panel holds it. */
export interface ScheduleLike {
  id: string;
  name: string;
  prompt: string;
  enabled: boolean;
  when: ScheduleWhen;
  target: ScheduleTarget;
  next_at: string | null;
  last_run_at?: string;
  last_result?: string;
  last_code?: string;
  last_note?: string;
  /** the session's name, when the plugin could resolve one */
  target_title?: string;
}

/** The message key for a weekday number, 0 being Sunday. */
const WEEKDAY_KEYS: MessageKey[] = [
  "schedule.panel.weekday.sunday",
  "schedule.panel.weekday.monday",
  "schedule.panel.weekday.tuesday",
  "schedule.panel.weekday.wednesday",
  "schedule.panel.weekday.thursday",
  "schedule.panel.weekday.friday",
  "schedule.panel.weekday.saturday",
];

/** Mon..Sun display order used across the weekday picker and summary text. */
export const WEEKDAY_ORDER = [1, 2, 3, 4, 5, 6, 0] as const;

/** Normalized weekdays for a weekly timing, falling back to legacy single `weekday`. */
export function weeklyDaysOf(
  when: { kind?: string; weekday?: unknown; weekdays?: unknown } | undefined,
): number[] {
  if (!when) return [];
  const raw =
    Array.isArray(when.weekdays) && when.weekdays.length > 0
      ? when.weekdays
      : when.weekday !== undefined
        ? [when.weekday]
        : [];
  const set = new Set<number>();
  for (const entry of raw) {
    const n = Number(entry);
    if (Number.isInteger(n) && n >= 0 && n <= 6) set.add(n);
  }
  return WEEKDAY_ORDER.filter((day) => set.has(day));
}

/** The weekday a weekly schedule fires on, in the reader's language. */
export function weekdayName(weekday: number | undefined): string {
  const n = Number(weekday);
  if (!Number.isInteger(n) || n < 0 || n > 6) return "";
  return t(WEEKDAY_KEYS[n]!);
}

export function weekdayShortName(weekday: number): string {
  if (!Number.isInteger(weekday) || weekday < 0 || weekday > 6) return "";
  const date = new Date(2023, 0, weekday + 1);
  return new Intl.DateTimeFormat(LOCALE_TAG[locale()], { weekday: "short" }).format(date);
}

/** The word for a run result, or "" when the backend sent something new. */
export function runResultText(result: string | undefined): string {
  switch (result) {
    case "ok":
      return t("schedule.panel.result.ok");
    case "skipped-busy":
      return t("schedule.panel.result.skippedBusy");
    case "skipped-waiting":
      return t("schedule.panel.result.skippedWaiting");
    case "failed":
      return t("schedule.panel.result.failed");
    case "missed":
      return t("schedule.panel.result.missed");
    case "late":
      return t("schedule.panel.result.late");
    default:
      return "";
  }
}

/**
 * How loud a run result should be.
 *
 * Succeeding is the ordinary case, so it stays the same gray as the rest of
 * the line. A skip and a late catch-up are the schedule not doing what was
 * asked, and a failure or a miss is the schedule not running at all — those
 * two are different colours because they are different kinds of news.
 */
export function runResultTone(result: string | undefined): "neutral" | "warn" | "bad" {
  switch (result) {
    case "failed":
    case "missed":
      return "bad";
    case "skipped-busy":
    case "skipped-waiting":
    case "late":
      return "warn";
    default:
      return "neutral";
  }
}

export interface ScheduleRunStatusLike {
  result: string;
  execution_status?: string;
  permission_by?: string;
  permission_tool?: string;
  permission_reason?: string;
  note?: string;
  code?: string;
}

export function runStatusText(run: ScheduleRunStatusLike): string {
  if (run.execution_status === "waiting-permission") return t("automation.permission.waiting");
  if (run.execution_status === "permission-denied") return t("automation.permission.denied");
  return runResultText(run.result);
}

export function runStatusTone(run: ScheduleRunStatusLike): "neutral" | "warn" | "bad" {
  if (run.execution_status === "waiting-permission") return "warn";
  if (run.execution_status === "permission-denied") return "bad";
  return runResultTone(run.result);
}

export function permissionByText(by: string | undefined): string {
  if (by === "policy") return t("automation.permission.byPolicy");
  if (by === "auto") return t("automation.permission.byAuto");
  if (by === "user") return t("automation.permission.byUser");
  return "";
}

export function runNoteText(run: ScheduleRunStatusLike): string {
  if (run.result === "ok") return "";
  switch (run.code) {
    case "busy":
      return t("automation.runNote.busy");
    case "waiting":
      return t("automation.runNote.waiting");
    case "missed-window":
      return t("automation.runNote.missedWindow");
    case "target-unreadable":
      return t("automation.runNote.targetUnreadable");
    case "target-out-of-scope":
      return t("automation.runNote.targetOutOfScope");
  }
  const note = run.note?.trim();
  if (!note) return "";
  if (note === "session was busy; not queued") {
    return run.result === "skipped-busy" ? t("automation.runNote.busy") : "";
  }
  if (note === "session was waiting on a person; not queued") {
    return run.result === "skipped-waiting" ? t("automation.runNote.waiting") : "";
  }
  if (note === "service was down past the catch-up window") return t("automation.runNote.missedWindow");
  if (note.startsWith("target session ") && note.endsWith(" is not readable")) return t("automation.runNote.targetUnreadable");
  if (note === "schedule operation timed out") return t("automation.runNote.timeout");
  return note;
}

export function runStatusTipText(run: ScheduleRunStatusLike): string {
  const lines = [runStatusText(run) || run.result];
  const note = runNoteText(run);
  if (note) lines.push(note);
  if (run.execution_status) {
    const by = permissionByText(run.permission_by);
    if (by) lines.push(by);
    if (run.permission_tool) lines.push(`${t("automation.permission.tool")}: ${run.permission_tool}`);
    if (run.permission_reason && run.permission_reason !== "timeout") lines.push(run.permission_reason);
    if (run.execution_status === "waiting-permission") lines.push(t("automation.permission.waitingHint"));
  }
  return lines.join("\n");
}

export function runTimeText(ms: number, now: number = Date.now()): string {
  if (!Number.isFinite(ms)) return "";
  const d = new Date(ms);
  const n = new Date(now);
  const sameDay =
    d.getFullYear() === n.getFullYear() &&
    d.getMonth() === n.getMonth() &&
    d.getDate() === n.getDate();
  return sameDay ? clockText(d.getHours(), d.getMinutes()) : dateTimeText(ms);
}

/**
 * "9:05" and "09:05" as a clock, or null when it is not one.
 *
 * The panel asks for a clock in the same 24-hour form the cards already
 * speak. A native time control would redraw that as the machine's own
 * clock — "09:00 AM" in the middle of a Chinese sentence — so the field
 * is text, and this is what decides the text is a time.
 */
export function parseClock(value: string): { hour: number; minute: number } | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
  if (!m) return null;
  const hour = Number(m[1]);
  const minute = Number(m[2]);
  if (hour > 23 || minute > 59) return null;
  return { hour, minute };
}

/** "09:00" from an hour and a minute. */
export function clockText(hour: unknown, minute: unknown): string {
  const h = Number(hour);
  const m = Number(minute);
  if (!Number.isFinite(h) || !Number.isFinite(m)) return "";
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

/**
 * A date and time a reader can read: "12月1日 09:00".
 *
 * The format follows the window's language rather than the machine's:
 * a Chinese reader gets "12月1日" and not "Dec 1", because the panel
 * speaks Chinese everywhere else and a month in another language is a
 * foreign word in the middle of a Chinese sentence.
 */
export function dateTimeText(ms: number): string {
  if (!Number.isFinite(ms)) return "";
  const d = new Date(ms);
  const date = new Intl.DateTimeFormat(LOCALE_TAG[locale()], {
    month: "short",
    day: "numeric",
  }).format(d);
  const time = new Intl.DateTimeFormat(LOCALE_TAG[locale()], {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(d);
  return `${date} ${time}`;
}

/**
 * How far away a moment is, in the reader's language.
 *
 * The unit is chosen by how far away it is — "3 分钟后" while it is still
 * minutes away, "2 小时后" when it is hours — because the number alone never
 * says how long the reader has to wait for something to happen.
 */
export function relativeTimeText(target: number, now: number = Date.now()): string {
  const delta = target - now;
  const abs = Math.abs(delta);
  const sign = delta >= 0 ? "in" : "ago";
  if (abs < 60 * 60 * 1000) {
    const minutes = Math.max(1, Math.round(abs / 60_000));
    return sign === "in"
      ? t("schedule.panel.inMinutes", { minutes: String(minutes) })
      : t("schedule.panel.agoMinutes", { minutes: String(minutes) });
  }
  if (abs < 24 * 60 * 60 * 1000) {
    const hours = Math.max(1, Math.round(abs / (60 * 60 * 1000)));
    return sign === "in"
      ? t("schedule.panel.inHours", { hours: String(hours) })
      : t("schedule.panel.agoHours", { hours: String(hours) });
  }
  const days = Math.max(1, Math.round(abs / (24 * 60 * 60 * 1000)));
  return sign === "in"
    ? t("schedule.panel.inDays", { days: String(days) })
    : t("schedule.panel.agoDays", { days: String(days) });
}

/**
 * The line that says when this schedule runs.
 *
 * A one-shot names its moment; the repeating kinds name their rule. The rule
 * is in the reader's language, not the agent's — the panel holds a weekday
 * number and says "周五".
 */
export function whenText(when: ScheduleWhen): string {
  switch (when.kind) {
    case "daily":
      return t("schedule.panel.dailyAt", { time: clockText(when.hour, when.minute) });
    case "weekly": {
      const time = clockText(when.hour, when.minute);
      const days = weeklyDaysOf(when);
      if (days.length === 7) return t("schedule.panel.dailyAt", { time });
      if (days.length === 5 && days.every((day, i) => day === i + 1)) {
        return t("schedule.panel.weekdaysAt", { time });
      }
      const weekday =
        days.length <= 1
          ? weekdayName(days[0])
          : locale() === "zh"
            ? days.map((day) => weekdayName(day)).join("、")
            : days.map((day) => weekdayShortName(day)).join(", ");
      return t("schedule.panel.weeklyAt", { weekday, time });
    }
    case "every": {
      const mins = Math.round(Number(when.everyMs ?? 0) / 60_000);
      return t("schedule.panel.everyMinutes", { minutes: String(mins) });
    }
    case "at":
      return t("schedule.panel.onceAt", { at: dateTimeText(Number(when.at)) });
    default:
      return "";
  }
}

/**
 * Which session the prompt lands in.
 *
 * The reader's question is "where does this go", and a session id answers
 * nothing to a person. The plugin resolves the title where it can; when it
 * cannot, the id is shown so it is still copyable.
 */
export function targetText(row: ScheduleLike, currentSessionId: string): string {
  if (row.target.kind === "new_session") return t("schedule.panel.target.newSession");
  const id = row.target.session_id ?? "";
  if (id === currentSessionId) return t("schedule.panel.target.thisSession");
  if (row.target_title) return row.target_title;
  return id;
}

/**
 * Whether the target line is worth drawing at all.
 *
 * A schedule aimed at the session the reader is looking at says so in
 * one place. Drawing "生效会话" beside "本会话" says the same thing
 * twice, and the reader learns nothing from the second half.
 */
export function showsTargetLine(row: ScheduleLike, currentSessionId: string): boolean {
  return !targetsThisSession(row, currentSessionId);
}

/** Whether the target is the session the reader is looking at. */
export function targetsThisSession(row: ScheduleLike, currentSessionId: string): boolean {
  return row.target.kind === "session" && row.target.session_id === currentSessionId;
}

/**
 * The facts under a card: where it goes, when it fires next, how the last
 * run went.
 *
 * A definition list gave each of those its own labelled row, and in a rail
 * the label was longer than the fact. The target is left out when it is the
 * session already on screen; the panel draws it on its own line when it is
 * not, and puts the next fire beside the last result.
 */
export interface ScheduleFacts {
  /** "发到 发布流水线", or the new-session sentence. Empty when it is this session. */
  target: string;
  /** "下次 2 小时后", "已暂停", or "" when there is no next fire. */
  next: string;
  /** "成功，20 小时前", or "还没运行过". */
  last: string;
  tone: "neutral" | "warn" | "bad";
}

export function scheduleFacts(
  row: ScheduleLike,
  currentSessionId: string,
  now: number = Date.now(),
): ScheduleFacts {
  let target = "";
  if (showsTargetLine(row, currentSessionId)) {
    target =
      row.target.kind === "new_session"
        ? t("schedule.panel.target.newSession")
        : t("schedule.panel.sendsTo", { target: targetText(row, currentSessionId) });
  }
  let next = "";
  if (!row.enabled) next = t("schedule.panel.paused");
  else if (row.next_at) {
    const at = Date.parse(row.next_at);
    if (Number.isFinite(at)) {
      next = t("schedule.panel.nextShort", { when: relativeTimeText(at, now) });
    }
  }
  const result = runResultText(row.last_result);
  let last = t("schedule.panel.neverRan");
  if (result) {
    const at = row.last_run_at ? Date.parse(row.last_run_at) : NaN;
    last = Number.isFinite(at)
      ? t("schedule.panel.lastDetail", { result, when: relativeTimeText(at, now) })
      : result;
  }
  return { target, next, last, tone: result ? runResultTone(row.last_result) : "neutral" };
}

/**
 * The one-shot's moment as the local value the calendar editor holds.
 *
 * The editor speaks "YYYY-MM-DDTHH:mm" in the reader's own wall time, which
 * is what a person picks on a calendar. The backend wants an instant, so
 * the two ends of this conversion are kept apart on purpose.
 */
export function toLocalInputValue(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/**
 * The instant the calendar editor's local value means.
 *
 * The value has no timezone on it, so it is read as the reader's own
 * wall time — which is the moment they picked on the calendar. A naive
 * `new Date(text)` would read it as UTC and shift the fire by the offset.
 */
export function fromLocalInputValue(value: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(value.trim());
  if (!m) return null;
  const [, y, mo, d, h, mi] = m;
  const year = Number(y);
  const month = Number(mo);
  const day = Number(d);
  const hour = Number(h);
  const minute = Number(mi);
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59) return null;
  const date = new Date(year, month - 1, day, hour, minute, 0, 0);
  if (
    date.getFullYear() !== year ||
    date.getMonth() !== month - 1 ||
    date.getDate() !== day ||
    date.getHours() !== hour ||
    date.getMinutes() !== minute
  ) {
    return null;
  }
  const ms = date.getTime();
  return Number.isFinite(ms) ? ms : null;
}
