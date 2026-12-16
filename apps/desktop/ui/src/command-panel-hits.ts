import type { AppCommand } from "./commands";
import type { GlobalSearchSession } from "./api";
import type { SearchHistoryEntry } from "./search-history";

export type PanelHit =
  | { kind: "heading"; key: string; label: string }
  | { kind: "command"; key: string; cmd: AppCommand }
  | { kind: "history"; key: string; entry: SearchHistoryEntry }
  | { kind: "result"; key: string; result: GlobalSearchSession }
  | { kind: "more"; key: string };

export function buildPanelHits(input: {
  query: string;
  commands: readonly AppCommand[];
  results: readonly GlobalSearchSession[] | undefined;
  history?: readonly SearchHistoryEntry[];
  more?: boolean;
  label: (group: string) => string;
  commandGroupLabel: (id: string) => string;
}): PanelHit[] {
  const q = input.query.trim().toLocaleLowerCase();
  const commands = input.commands.filter((cmd) => !q || cmd.title().toLocaleLowerCase().includes(q));
  const bySubgroup = new Map<string, AppCommand[]>();
  for (const cmd of commands) {
    const subgroup = input.commandGroupLabel(cmd.id);
    bySubgroup.set(subgroup, [...(bySubgroup.get(subgroup) ?? []), cmd]);
  }

  const out: PanelHit[] = [];
  const push = (heading: string, hits: PanelHit[]) => {
    if (!hits.length) return;
    out.push({ kind: "heading", key: heading, label: input.label(heading) });
    out.push(...hits);
  };
  push(
    "recent",
    q ? [] : (input.history ?? []).map((entry) => ({
      kind: "history" as const,
      key: `history:${entry.query}:${entry.kind}:${entry.workspace}:${entry.archived}`,
      entry,
    })),
  );
  for (const [subgroup, cmds] of bySubgroup) {
    push(
      subgroup,
      cmds.map((cmd) => ({ kind: "command" as const, key: `command:${cmd.id}`, cmd })),
    );
  }
  push(
    "sessions",
    (q ? (input.results ?? []) : []).map((result) => ({
      kind: "result" as const,
      key: `result:${result.summary.session_id}`,
      result,
    })),
  );
  if (q && input.more) out.push({ kind: "more", key: "search:more" });
  return out;
}

export function actionable(hits: readonly PanelHit[]): PanelHit[] {
  return hits.filter((h) => h.kind !== "heading");
}

export function actionableIndexAt(hits: readonly PanelHit[], index: number): number {
  let n = 0;
  for (let i = 0; i < index && i < hits.length; i++) if (hits[i]!.kind !== "heading") n++;
  return n;
}

export interface SnippetPart {
  text: string;
  match: boolean;
}

export function snippetParts(snippet: string): SnippetPart[] {
  const parts: SnippetPart[] = [];
  let at = 0;
  for (const found of snippet.matchAll(/\u0001([\s\S]*?)\u0002/g)) {
    const start = found.index;
    if (start > at) parts.push({ text: snippet.slice(at, start), match: false });
    parts.push({ text: found[1] ?? "", match: true });
    at = start + found[0].length;
  }
  if (at < snippet.length) parts.push({ text: snippet.slice(at), match: false });
  return parts.length ? parts : [{ text: snippet, match: false }];
}

export function displaySnippetParts(snippet: string): SnippetPart[] {
  const parts = snippetParts(snippet).map((part) => ({
    ...part,
    text: part.text.replace(/\s+/g, " ").replace(/\.{3,}/g, "…"),
  }));
  const first = parts.findIndex((part) => part.text.length > 0);
  const last = parts.length - 1;
  if (first >= 0 && !parts[first]!.match) {
    parts[first]!.text = parts[first]!.text.replace(/^[\s`|]+/, "").replace(/^…\s+/, "…");
  }
  if (last >= 0 && !parts[last]!.match) parts[last]!.text = parts[last]!.text.trimEnd();
  return parts.filter((part) => part.text.length > 0);
}
