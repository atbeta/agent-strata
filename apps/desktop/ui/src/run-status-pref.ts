/**
 * How much of the fixed session activity bar above the composer to draw.
 *
 * It is a way of reading, not a fact about a session or backend: the choice
 * lives in this window's localStorage and nothing on the service sees it.
 * Default is "alerts" (link trouble, retries, pending input, or long silence);
 * "always" stays available for a continuous run timer.
 *
 * Migration from the old inline run-status line (`strata.runStatus`):
 * - an explicit old "off" stays "off";
 * - legacy "silent" was the old default (an inline timeout line), not a
 *   deliberate request for timeout alerts — it moves to the new default
 *   "alerts", along with legacy "always" and unset storage.
 * Only the v2 key is written, so old builds reading the legacy key are
 * undisturbed, and a saved v2 choice (including "always") always wins.
 */

export const RUN_STATUS_MODE_KEY = "strata.runStatus";
export const RUN_STATUS_BAR_KEY = "strata.runStatus.v2";
export const RUN_STATUS_EVENT = "strata-run-status";

export type RunStatusMode = "always" | "alerts" | "off";

export const RUN_STATUS_MODES: readonly RunStatusMode[] = ["always", "alerts", "off"];

export interface RunStatusPref {
  mode: RunStatusMode;
}

export function resolveRunStatusMode(current: string | null, legacy: string | null): RunStatusMode {
  if (current === "always" || current === "alerts" || current === "off") return current;
  return legacy === "off" ? "off" : "alerts";
}

export function readRunStatusMode(storage: Pick<Storage, "getItem"> = localStorage): RunStatusMode {
  try {
    return resolveRunStatusMode(storage.getItem(RUN_STATUS_BAR_KEY), storage.getItem(RUN_STATUS_MODE_KEY));
  } catch {
    return "alerts";
  }
}

export function readRunStatusPref(storage: Pick<Storage, "getItem"> = localStorage): RunStatusPref {
  return { mode: readRunStatusMode(storage) };
}

function announce(): void {
  if (typeof window !== "undefined") window.dispatchEvent(new Event(RUN_STATUS_EVENT));
}

export function saveRunStatusMode(
  mode: RunStatusMode,
  storage: Pick<Storage, "setItem"> = localStorage,
): void {
  try {
    storage.setItem(RUN_STATUS_BAR_KEY, mode);
  } catch {
    // A full or disabled storage keeps the value this window already holds.
  }
  announce();
}
