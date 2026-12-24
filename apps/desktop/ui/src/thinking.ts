export const THINKING_KEY = "strata.thinking";

/** Whether a thought starts open. A missing value is collapsed. */
export function readThinkingOpen(storage?: Pick<Storage, "getItem">): boolean {
  try {
    return (storage ?? localStorage).getItem(THINKING_KEY) === "open";
  } catch {
    return false;
  }
}

export function saveThinkingOpen(open: boolean, storage?: Pick<Storage, "setItem">): void {
  try {
    (storage ?? localStorage).setItem(THINKING_KEY, open ? "open" : "closed");
  } catch {
    // Private or read-only storage; still notify listeners in this window.
  }
  if (typeof window !== "undefined") window.dispatchEvent(new Event("strata-thinking"));
}
