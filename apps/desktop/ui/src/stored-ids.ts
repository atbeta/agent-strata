/** Local sidebar preferences share an ordered, deduplicated list of ids or paths. */
export function readStoredIds(key: string, storage?: Pick<Storage, "getItem">): string[] {
  try {
    const raw = (storage ?? localStorage).getItem(key);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return [...new Set(parsed.filter((x): x is string => typeof x === "string" && x.length > 0))];
  } catch {
    return [];
  }
}

export function writeStoredIds(
  key: string,
  ids: readonly string[],
  storage?: Pick<Storage, "setItem">,
): void {
  try {
    (storage ?? localStorage).setItem(key, JSON.stringify(ids));
  } catch {
    // A window without storage still keeps its choices until it closes.
  }
}
