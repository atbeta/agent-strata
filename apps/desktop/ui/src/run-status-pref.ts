import { STALL_AFTER_MS } from "./run-phase";

/**
 * How much the transcript says about a run that has stopped moving.
 *
 * The default names only silence, because that is the case the transcript
 * cannot draw: work in flight already has a row, a ticker or a growing message,
 * and a line beside it repeats what the reader can see. Somebody debugging a
 * stuck session wants the opposite — every phase, with the evidence — and
 * somebody reading a long conversation wants neither. So it is a setting, and
 * the setting is the reader's.
 *
 * It lives in this window's own storage, like the thinking toggle and the rail
 * width: it is a way of reading, not a fact about a session or a backend, and
 * nothing on the service needs to know it.
 */

export const RUN_STATUS_MODE_KEY = "strata.runStatus";
export const RUN_STATUS_STALL_KEY = "strata.runStatus.stall";
/** Fired on save so an open transcript changes without a reload. */
export const RUN_STATUS_EVENT = "strata-run-status";

export type RunStatusMode = "off" | "silent" | "always";

export const RUN_STATUS_MODES: readonly RunStatusMode[] = ["off", "silent", "always"];

/**
 * The thresholds offered, in ms.
 *
 * Deliberately a short list. A threshold is a claim about how long a backend
 * may be quiet before it is worth mentioning, and a reader with a free-text
 * field would have to guess at it; ten seconds is impatient, a minute forgives
 * a slow provider, and the default sits between the two. Nothing outside this
 * list is honoured, so a hand-edited storage cannot set a threshold of zero and
 * turn every run into a stall.
 */
export const STALL_CHOICES: readonly number[] = [10_000, 20_000, 60_000];

export interface RunStatusPref {
  mode: RunStatusMode;
  stallAfterMs: number;
}

export function readRunStatusMode(
  storage: Pick<Storage, "getItem"> = localStorage,
): RunStatusMode {
  try {
    const v = storage.getItem(RUN_STATUS_MODE_KEY);
    return v === "off" || v === "silent" || v === "always" ? v : "silent";
  } catch {
    return "silent";
  }
}

export function readStallAfterMs(storage: Pick<Storage, "getItem"> = localStorage): number {
  try {
    const raw = storage.getItem(RUN_STATUS_STALL_KEY);
    const v = raw === null ? NaN : Number(raw);
    return STALL_CHOICES.includes(v) ? v : STALL_AFTER_MS;
  } catch {
    return STALL_AFTER_MS;
  }
}

export function readRunStatusPref(storage: Pick<Storage, "getItem"> = localStorage): RunStatusPref {
  return { mode: readRunStatusMode(storage), stallAfterMs: readStallAfterMs(storage) };
}

function announce(): void {
  if (typeof window !== "undefined") window.dispatchEvent(new Event(RUN_STATUS_EVENT));
}

export function saveRunStatusMode(
  mode: RunStatusMode,
  storage: Pick<Storage, "setItem"> = localStorage,
): void {
  try {
    storage.setItem(RUN_STATUS_MODE_KEY, mode);
  } catch {
    // A full or disabled storage keeps the value this window already holds.
  }
  announce();
}

export function saveStallAfterMs(
  ms: number,
  storage: Pick<Storage, "setItem"> = localStorage,
): void {
  const value = STALL_CHOICES.includes(ms) ? ms : STALL_AFTER_MS;
  try {
    storage.setItem(RUN_STATUS_STALL_KEY, String(value));
  } catch {
    // as above
  }
  announce();
}
