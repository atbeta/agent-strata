/**
 * Window-side pins: session ids, and complete workspace paths for projects.
 *
 * A pin says this window cares about an item, which is a property of the
 * person looking, not of the session or the OpenCode project. Storage here
 * keeps that preference off the backend.
 */
export const PINS_KEY = "strata.pins.v1";
export const PROJECT_PINS_KEY = "strata.projectPins.v1";

function readStoredIds(key: string, storage: Pick<Storage, "getItem">): string[] {
  try {
    const raw = storage.getItem(key);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return [...new Set(parsed.filter((x): x is string => typeof x === "string" && x.length > 0))];
  } catch {
    return [];
  }
}

function writeStoredIds(key: string, ids: string[], storage: Pick<Storage, "setItem">): void {
  try {
    storage.setItem(key, JSON.stringify(ids));
  } catch {
    // Private mode can refuse storage; pins simply do not persist.
  }
}

export function readPins(storage: Pick<Storage, "getItem"> = localStorage): string[] {
  return readStoredIds(PINS_KEY, storage);
}

export function writePins(ids: string[], storage: Pick<Storage, "setItem"> = localStorage): void {
  writeStoredIds(PINS_KEY, ids, storage);
}

export function readProjectPins(storage: Pick<Storage, "getItem"> = localStorage): string[] {
  return readStoredIds(PROJECT_PINS_KEY, storage);
}

export function writeProjectPins(ids: string[], storage: Pick<Storage, "setItem"> = localStorage): void {
  writeStoredIds(PROJECT_PINS_KEY, ids, storage);
}

/** Most recently pinned first; unpinning keeps the rest of the order. */
export function togglePin(ids: string[], id: string): string[] {
  return ids.includes(id) ? ids.filter((x) => x !== id) : [id, ...ids];
}
