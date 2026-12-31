import type { GlobalSearchKind } from "./api";

const STORAGE_KEY = "strata.searchHistory.v1";
const HISTORY_LIMIT = 8;
const KINDS: readonly GlobalSearchKind[] = ["all", "title", "message", "tool"];

export interface SearchHistoryEntry {
  query: string;
  kind: GlobalSearchKind;
  workspace: string;
  archived: boolean;
  usedAt: number;
}

export type SearchHistoryDraft = Omit<SearchHistoryEntry, "usedAt">;

function valid(value: unknown): value is SearchHistoryEntry {
  if (typeof value !== "object" || value === null) return false;
  const entry = value as Partial<SearchHistoryEntry>;
  return typeof entry.query === "string" && entry.query.trim().length > 0 &&
    KINDS.includes(entry.kind as GlobalSearchKind) &&
    typeof entry.workspace === "string" &&
    typeof entry.archived === "boolean" &&
    typeof entry.usedAt === "number" && Number.isFinite(entry.usedAt);
}

function keyOf(entry: SearchHistoryEntry): string {
  return [entry.query.trim().toLocaleLowerCase(), entry.kind, entry.workspace, entry.archived].join("\u0000");
}

export function updateSearchHistory(
  entries: readonly SearchHistoryEntry[],
  draft: SearchHistoryDraft,
  now = Date.now(),
): SearchHistoryEntry[] {
  const query = draft.query.trim();
  if (!query) return entries.slice(0, HISTORY_LIMIT);
  const entry: SearchHistoryEntry = { ...draft, query, usedAt: now };
  const key = keyOf(entry);
  return [entry, ...entries.filter((existing) => keyOf(existing) !== key)].slice(0, HISTORY_LIMIT);
}

export function readSearchHistory(storage?: Storage): SearchHistoryEntry[] {
  try {
    const raw = (storage ?? globalThis.localStorage)?.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter(valid).slice(0, HISTORY_LIMIT) : [];
  } catch {
    return [];
  }
}

export function rememberSearch(draft: SearchHistoryDraft, storage?: Storage): SearchHistoryEntry[] {
  const next = updateSearchHistory(readSearchHistory(storage), draft);
  try {
    (storage ?? globalThis.localStorage)?.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    return next;
  }
  return next;
}

export function clearSearchHistory(storage?: Storage): void {
  try {
    (storage ?? globalThis.localStorage)?.removeItem(STORAGE_KEY);
  } catch {
    // Ignore storage removal errors in restricted or private browsing environments.
  }
}
