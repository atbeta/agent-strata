import { grammarFor, tokenize, type TokenKind } from "./highlight";
import { parsePatch } from "./patch";
import { splitPatch, type SplitCell } from "./split-patch";

export type InlinePart = {
  text: string;
  changed: boolean;
};

export type DiffSegment = {
  text: string;
  tok: TokenKind;
  emph: boolean;
};

export type UnifiedDiffRow =
  | { kind: "hunk"; text: string; range: string; context?: string }
  | {
      kind: "add" | "del" | "ctx";
      text: string;
      oldLine?: number;
      newLine?: number;
      inline?: InlinePart[];
    };

export type UnifiedDisplayRow =
  | UnifiedDiffRow
  | { kind: "fold"; id: string; count: number; rows: Extract<UnifiedDiffRow, { kind: "ctx" }>[] };

export type SplitDiffRow =
  | { kind: "hunk"; text: string; range: string; context?: string }
  | {
      kind: "pair";
      left: SplitCell & { inline?: InlinePart[] };
      right: SplitCell & { inline?: InlinePart[] };
    };

export type SplitDisplayRow =
  | SplitDiffRow
  | { kind: "fold"; id: string; count: number; rows: Extract<SplitDiffRow, { kind: "pair" }>[] };

// No `$`: a CRLF patch leaves a `\r` on the header, `.` does not match it, and
// an anchored pattern then fails the whole header and falls back to line 0.
// `split-patch.ts` reads the same header without an anchor for that reason.
const HUNK_RE = /^(@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@)(?:\s+(.*))?/;
const WORD_BOUNDARY = /[\s()[\]{}.,;:=+\-*/<>!&|?"'`]/;

/** Ceilings for one file's patch before the viewer stops rendering rows. */
export const DIFF_MAX_LINES = 20_000;
export const DIFF_MAX_BYTES = 2 * 1024 * 1024;

/**
 * Size of a patch, measured without building a single row.
 *
 * Every row the model builds ends up as DOM, so a generated file rewritten
 * whole would spend the reader's whole frame budget on nodes nobody scrolls
 * to. Counting first is what lets the viewer say so instead.
 */
export function measurePatch(patch: string): { lines: number; bytes: number; oversized: boolean } {
  let lines = 1;
  for (let i = patch.indexOf("\n"); i !== -1; i = patch.indexOf("\n", i + 1)) lines += 1;
  // UTF-8 never exceeds 3 bytes per UTF-16 unit, so a patch this short cannot
  // be over the ceiling and never pays for the encode.
  const bytes = patch.length <= DIFF_MAX_BYTES / 3 ? patch.length : new TextEncoder().encode(patch).length;
  return { lines, bytes, oversized: lines > DIFF_MAX_LINES || bytes > DIFF_MAX_BYTES };
}

/** Parse a unified hunk header into its line numbers, range token, and trailing context. */
export function parseHunkHeader(line: string): {
  oldStart: number;
  newStart: number;
  range: string;
  context?: string;
} {
  const m = HUNK_RE.exec(line);
  if (!m) return { oldStart: 0, newStart: 0, range: line };
  const context = m[4]?.trim();
  return {
    oldStart: Number(m[2]),
    newStart: Number(m[3]),
    range: m[1]!,
    ...(context ? { context } : {}),
  };
}

/**
 * Lightweight inline word-level diff between a replaced line pair.
 *
 * Computes the shared prefix and suffix, snaps back to token boundaries so an
 * identifier edit highlights the whole identifier rather than two letters in
 * the middle, and suppresses highlighting when the two lines share too little
 * to be a meaningful in-place edit.
 */
export function diffWords(
  oldText: string,
  newText: string,
): { oldParts: InlinePart[]; newParts: InlinePart[] } | undefined {
  if (oldText === newText) return undefined;
  const maxLen = Math.max(oldText.length, newText.length);
  if (maxLen === 0 || maxLen > 800) return undefined;

  let prefix = 0;
  const minLen = Math.min(oldText.length, newText.length);
  while (prefix < minLen && oldText.charCodeAt(prefix) === newText.charCodeAt(prefix)) {
    prefix += 1;
  }

  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    oldText.charCodeAt(oldText.length - 1 - suffix) === newText.charCodeAt(newText.length - 1 - suffix)
  ) {
    suffix += 1;
  }

  // Snap prefix/suffix outward to word boundaries when inside an identifier or number
  // on either side (e.g. `5000` -> `15000` highlights both numbers cleanly).
  while (
    prefix > 0 &&
    !WORD_BOUNDARY.test(oldText[prefix - 1]!) &&
    (!WORD_BOUNDARY.test(oldText[prefix] ?? " ") || !WORD_BOUNDARY.test(newText[prefix] ?? " "))
  ) {
    prefix -= 1;
  }
  while (
    suffix > 0 &&
    !WORD_BOUNDARY.test(oldText[oldText.length - suffix]!) &&
    (!WORD_BOUNDARY.test(oldText[oldText.length - suffix - 1] ?? " ") ||
      !WORD_BOUNDARY.test(newText[newText.length - suffix - 1] ?? " "))
  ) {
    suffix -= 1;
  }

  const shared = prefix + suffix;
  // Require meaningful shared context so unrelated rewritten lines do not flash whole-line boxes.
  if (shared < 4 || shared / maxLen < 0.25) return undefined;

  const build = (src: string): InlinePart[] => {
    const out: InlinePart[] = [];
    const midEnd = src.length - suffix;
    if (prefix > 0) out.push({ text: src.slice(0, prefix), changed: false });
    if (midEnd > prefix) out.push({ text: src.slice(prefix, midEnd), changed: true });
    if (suffix > 0) out.push({ text: src.slice(midEnd), changed: false });
    return out;
  };

  return { oldParts: build(oldText), newParts: build(newText) };
}

/**
 * Intersect syntax tokens with inline diff spans so code stays syntax-colored
 * while the exact changed substring gets stronger visual emphasis.
 */
export function highlightDiffLine(
  text: string,
  file: string | undefined,
  inline?: InlinePart[],
): DiffSegment[] {
  if (!text) return [];
  const grammar = grammarFor(file);
  const tokens = grammar ? tokenize(text, grammar) : [{ kind: "plain" as TokenKind, text }];
  if (!inline || inline.length === 0) {
    return tokens.map((token) => ({ text: token.text, tok: token.kind, emph: false }));
  }

  const out: DiffSegment[] = [];
  let ti = 0;
  let tOff = 0;
  let pi = 0;
  let pOff = 0;

  while (ti < tokens.length && pi < inline.length) {
    const tok = tokens[ti]!;
    const part = inline[pi]!;
    const tRem = tok.text.length - tOff;
    const pRem = part.text.length - pOff;
    const take = Math.min(tRem, pRem);
    if (take > 0) {
      out.push({
        text: tok.text.slice(tOff, tOff + take),
        tok: tok.kind,
        emph: part.changed,
      });
    }
    tOff += take;
    pOff += take;
    if (tOff >= tok.text.length) {
      ti += 1;
      tOff = 0;
    }
    if (pOff >= part.text.length) {
      pi += 1;
      pOff = 0;
    }
  }
  return out;
}

/** Build unified diff rows with hunk headers, dual line numbers, and inline word diffs. */
export function buildUnifiedRows(patch: string): UnifiedDiffRow[] {
  const raw = parsePatch(patch);
  const out: UnifiedDiffRow[] = [];
  let oldLine = 0;
  let newLine = 0;
  let dels: { text: string; oldLine: number }[] = [];
  let adds: { text: string; newLine: number }[] = [];

  const flush = () => {
    const pairs = Math.min(dels.length, adds.length);
    const oldInline: (InlinePart[] | undefined)[] = [];
    const newInline: (InlinePart[] | undefined)[] = [];
    for (let i = 0; i < pairs; i++) {
      const w = diffWords(dels[i]!.text, adds[i]!.text);
      if (w) {
        oldInline[i] = w.oldParts;
        newInline[i] = w.newParts;
      }
    }
    for (let i = 0; i < dels.length; i++) {
      out.push({
        kind: "del",
        text: dels[i]!.text,
        oldLine: dels[i]!.oldLine,
        ...(oldInline[i] ? { inline: oldInline[i] } : {}),
      });
    }
    for (let i = 0; i < adds.length; i++) {
      out.push({
        kind: "add",
        text: adds[i]!.text,
        newLine: adds[i]!.newLine,
        ...(newInline[i] ? { inline: newInline[i] } : {}),
      });
    }
    dels = [];
    adds = [];
  };

  for (const row of raw) {
    if (row.kind === "hunk") {
      flush();
      const parsed = parseHunkHeader(row.text);
      oldLine = parsed.oldStart;
      newLine = parsed.newStart;
      out.push({
        kind: "hunk",
        text: row.text,
        range: parsed.range,
        ...(parsed.context ? { context: parsed.context } : {}),
      });
      continue;
    }
    if (row.kind === "del") {
      if (adds.length > 0) flush();
      dels.push({ text: row.text, oldLine });
      oldLine += 1;
      continue;
    }
    if (row.kind === "add") {
      adds.push({ text: row.text, newLine });
      newLine += 1;
      continue;
    }
    flush();
    out.push({ kind: "ctx", text: row.text, oldLine, newLine });
    oldLine += 1;
    newLine += 1;
  }
  flush();
  return out;
}

/** Build split diff rows with parsed hunk headers and inline word diffs for paired replacements. */
export function buildSplitRows(patch: string): SplitDiffRow[] {
  return splitPatch(patch).map((row) => {
    if (row.kind === "hunk") {
      const parsed = parseHunkHeader(row.text);
      return {
        kind: "hunk",
        text: row.text,
        range: parsed.range,
        ...(parsed.context ? { context: parsed.context } : {}),
      };
    }
    if (row.left.kind === "del" && row.right.kind === "add") {
      const w = diffWords(row.left.text, row.right.text);
      if (w) {
        return {
          kind: "pair",
          left: { ...row.left, inline: w.oldParts },
          right: { ...row.right, inline: w.newParts },
        };
      }
    }
    return { kind: "pair", left: row.left, right: row.right };
  });
}

/**
 * Collapse long stretches of unchanged context inside a hunk so full-file
 * working diffs jump straight to the actual edits instead of forcing the
 * reader to scroll past hundreds of untouched lines.
 */
function foldContextRuns<T, C extends T>(
  rows: readonly T[],
  isHunk: (row: T) => boolean,
  isCtx: (row: T) => row is C,
  contextLines: number,
  minFold: number,
): (T | { kind: "fold"; id: string; count: number; rows: C[] })[] {
  const out: (T | { kind: "fold"; id: string; count: number; rows: C[] })[] = [];
  let foldIndex = 0;

  const flushSegment = (seg: T[]) => {
    let i = 0;
    while (i < seg.length) {
      if (!isCtx(seg[i]!)) {
        out.push(seg[i]!);
        i += 1;
        continue;
      }
      const start = i;
      while (i < seg.length && isCtx(seg[i]!)) i += 1;
      const run = seg.slice(start, i) as C[];
      const hasChangeBefore = start > 0;
      const hasChangeAfter = i < seg.length;
      if (!hasChangeBefore && !hasChangeAfter) {
        out.push(...run);
        continue;
      }
      const keepTop = hasChangeBefore ? contextLines : 0;
      const keepBottom = hasChangeAfter ? contextLines : 0;
      const hiddenCount = run.length - keepTop - keepBottom;
      if (hiddenCount < minFold) {
        out.push(...run);
        continue;
      }
      if (keepTop > 0) out.push(...run.slice(0, keepTop));
      out.push({
        kind: "fold",
        id: `fold-${foldIndex++}`,
        count: hiddenCount,
        rows: run.slice(keepTop, run.length - keepBottom),
      });
      if (keepBottom > 0) out.push(...run.slice(run.length - keepBottom));
    }
  };

  let segment: T[] = [];
  for (const row of rows) {
    if (isHunk(row)) {
      flushSegment(segment);
      segment = [];
      out.push(row);
    } else {
      segment.push(row);
    }
  }
  flushSegment(segment);
  return out;
}

export function foldUnifiedRows(
  rows: readonly UnifiedDiffRow[],
  contextLines = 3,
  minFold = 6,
): UnifiedDisplayRow[] {
  return foldContextRuns(
    rows,
    (row) => row.kind === "hunk",
    (row): row is Extract<UnifiedDiffRow, { kind: "ctx" }> => row.kind === "ctx",
    contextLines,
    minFold,
  );
}

export function foldSplitRows(
  rows: readonly SplitDiffRow[],
  contextLines = 3,
  minFold = 6,
): SplitDisplayRow[] {
  return foldContextRuns(
    rows,
    (row) => row.kind === "hunk",
    (row): row is Extract<SplitDiffRow, { kind: "pair" }> =>
      row.kind === "pair" && row.left.kind === "ctx" && row.right.kind === "ctx",
    contextLines,
    minFold,
  );
}

export function summarizeChanges(
  files: readonly { additions: number; deletions: number }[],
): { files: number; additions: number; deletions: number } {
  let additions = 0;
  let deletions = 0;
  for (const file of files) {
    additions += file.additions;
    deletions += file.deletions;
  }
  return { files: files.length, additions, deletions };
}

export function filterChangeFiles<T>(
  files: readonly T[],
  pathOf: (item: T) => string,
  query: string,
): T[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [...files];
  return files.filter((item) => pathOf(item).toLowerCase().includes(needle));
}

export function joinWorkspacePath(workspace: string | undefined, filePath: string): string | undefined {
  if (!filePath) return undefined;
  if (/^([A-Za-z]:[\\/]|\/|\\\\)/.test(filePath)) return filePath;
  if (!workspace) return undefined;
  const sep = workspace.includes("\\") && !workspace.includes("/") ? "\\" : "/";
  const base = workspace.replace(/[\\/]+$/, "");
  const rel = filePath.replace(/^[\\/]+/, "").replace(/[\\/]/g, sep);
  return `${base}${sep}${rel}`;
}
