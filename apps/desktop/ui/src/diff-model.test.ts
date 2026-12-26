import { describe, expect, test } from "bun:test";
import {
  buildSplitRows,
  buildUnifiedRows,
  diffWords,
  DIFF_MAX_BYTES,
  DIFF_MAX_LINES,
  filterChangeFiles,
  foldSplitRows,
  foldUnifiedRows,
  highlightDiffLine,
  joinWorkspacePath,
  measurePatch,
  parseHunkHeader,
  summarizeChanges,
} from "./diff-model";

describe("diff model", () => {
  test("parseHunkHeader extracts line starts, range, and optional function context", () => {
    expect(parseHunkHeader("@@ -42,6 +45,8 @@ export function run() {")).toEqual({
      oldStart: 42,
      newStart: 45,
      range: "@@ -42,6 +45,8 @@",
      context: "export function run() {",
    });
    expect(parseHunkHeader("@@ -1 +1 @@")).toEqual({
      oldStart: 1,
      newStart: 1,
      range: "@@ -1 +1 @@",
    });
  });

  test("a CRLF hunk header still parses its line starts and function context", () => {
    // `.` does not match `\r`, so an anchored pattern failed the whole header
    // and the row fell back to line 0 — every line number in the hunk was wrong.
    expect(parseHunkHeader("@@ -42,6 +45,8 @@ export function run() {\r")).toEqual({
      oldStart: 42,
      newStart: 45,
      range: "@@ -42,6 +45,8 @@",
      context: "export function run() {",
    });
    expect(parseHunkHeader("@@ -1,2 +1,2 @@\r")).toEqual({
      oldStart: 1,
      newStart: 1,
      range: "@@ -1,2 +1,2 @@",
    });
    // Both layouts read the same header, so they have to agree on it.
    expect(buildSplitRows("@@ -3,2 +3,2 @@ fn()\r\n a\r\n-b\r\n+c\r\n")[0]).toMatchObject({
      kind: "hunk",
      range: "@@ -3,2 +3,2 @@",
      context: "fn()",
    });
  });

  test("a blank context line keeps the line numbers of everything after it", () => {
    const rows = buildUnifiedRows(["@@ -10,4 +10,5 @@", " a", "", "-b", "+B", " c"].join("\n"));
    expect(rows.map((row) => row.kind)).toEqual(["hunk", "ctx", "ctx", "del", "add", "ctx"]);
    expect(rows[1]).toMatchObject({ kind: "ctx", oldLine: 10, newLine: 10 });
    // The blank line itself is line 11 — without it, `b` would claim line 11.
    expect(rows[2]).toMatchObject({ kind: "ctx", oldLine: 11, newLine: 11 });
    expect(rows[3]).toMatchObject({ kind: "del", oldLine: 12 });
    expect(rows[4]).toMatchObject({ kind: "add", newLine: 12 });
    expect(rows[5]).toMatchObject({ kind: "ctx", oldLine: 13, newLine: 13 });
  });

  test("measurePatch sizes a patch without building rows", () => {
    expect(measurePatch("a\nb\nc")).toEqual({ lines: 3, bytes: 5, oversized: false });
    const manyLines = Array.from({ length: DIFF_MAX_LINES + 1 }, () => " line").join("\n");
    expect(measurePatch(manyLines).lines).toBe(DIFF_MAX_LINES + 1);
    expect(measurePatch(manyLines).oversized).toBe(true);
    expect(measurePatch("x".repeat(DIFF_MAX_BYTES + 1)).oversized).toBe(true);
    expect(measurePatch("x".repeat(1000)).oversized).toBe(false);
  });

  test("diffWords highlights changed identifiers cleanly and skips unrelated rewrites", () => {
    const edited = diffWords("const timeoutMs = 5000;", "const timeoutMs = 15000;");
    expect(edited).toBeDefined();
    expect(edited!.oldParts.filter((p) => p.changed).map((p) => p.text)).toEqual(["5000"]);
    expect(edited!.newParts.filter((p) => p.changed).map((p) => p.text)).toEqual(["15000"]);

    expect(diffWords("completely different line", "xyz(1, 2, 3)")).toBeUndefined();
  });

  test("highlightDiffLine merges syntax tokens with inline diff spans", () => {
    const parts = diffWords("const count = 1;", "const count = 2;")!.newParts;
    const segments = highlightDiffLine("const count = 2;", "src/app.ts", parts);
    expect(segments.some((s) => s.tok === "keyword" && s.text === "const" && !s.emph)).toBe(true);
    expect(segments.some((s) => s.tok === "number" && s.text === "2" && s.emph)).toBe(true);
    expect(segments.map((s) => s.text).join("")).toBe("const count = 2;");
  });

  test("buildUnifiedRows keeps hunk headers, dual line numbers, and inline diffs", () => {
    const patch = [
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -10,3 +10,3 @@ function demo()",
      " const a = 1;",
      "-const b = oldValue;",
      "+const b = newValue;",
      " return a + b;",
    ].join("\n");
    const rows = buildUnifiedRows(patch);
    expect(rows[0]).toMatchObject({ kind: "hunk", range: "@@ -10,3 +10,3 @@", context: "function demo()" });
    expect(rows[1]).toMatchObject({ kind: "ctx", oldLine: 10, newLine: 10 });
    expect(rows[2]).toMatchObject({ kind: "del", oldLine: 11 });
    expect(rows[3]).toMatchObject({ kind: "add", newLine: 11 });
    expect(rows[4]).toMatchObject({ kind: "ctx", oldLine: 12, newLine: 12 });
    if (rows[2]!.kind === "del") {
      expect(rows[2]!.inline?.some((p) => p.changed && p.text === "oldValue")).toBe(true);
    }
    if (rows[3]!.kind === "add") {
      expect(rows[3]!.inline?.some((p) => p.changed && p.text === "newValue")).toBe(true);
    }
  });

  test("buildSplitRows attaches inline diffs to paired del/add lines", () => {
    const rows = buildSplitRows("@@ -1,2 +1,2 @@\n-let x = foo;\n+let x = bar;\n");
    expect(rows[0]).toMatchObject({ kind: "hunk", range: "@@ -1,2 +1,2 @@" });
    const pair = rows[1]!;
    expect(pair.kind).toBe("pair");
    if (pair.kind === "pair") {
      expect(pair.left.inline?.some((p) => p.changed && p.text === "foo")).toBe(true);
      expect(pair.right.inline?.some((p) => p.changed && p.text === "bar")).toBe(true);
    }
  });

  test("summarizeChanges, filterChangeFiles, and joinWorkspacePath handle typical inputs", () => {
    const files = [
      { path: "src/alpha.ts", additions: 10, deletions: 2 },
      { path: "src/beta.tsx", additions: 5, deletions: 1 },
    ];
    expect(summarizeChanges(files)).toEqual({ files: 2, additions: 15, deletions: 3 });
    expect(filterChangeFiles(files, (f) => f.path, "BETA").map((f) => f.path)).toEqual(["src/beta.tsx"]);
    expect(joinWorkspacePath("/repo", "src/a.ts")).toBe("/repo/src/a.ts");
    expect(joinWorkspacePath("C:\\repo", "src/a.ts")).toBe("C:\\repo\\src\\a.ts");
    expect(joinWorkspacePath("/repo", "/abs/file.ts")).toBe("/abs/file.ts");
    expect(joinWorkspacePath(undefined, "src/a.ts")).toBeUndefined();
  });

  test("foldUnifiedRows and foldSplitRows collapse long unchanged context while keeping 3 lines around edits", () => {
    const lines = [
      "@@ -1,25 +1,26 @@",
      ...Array.from({ length: 15 }, (_, i) => ` line ${i + 1}`),
      "+added line",
      ...Array.from({ length: 10 }, (_, i) => ` tail ${i + 1}`),
    ].join("\n");

    const unified = foldUnifiedRows(buildUnifiedRows(lines));
    const folds = unified.filter((r) => r.kind === "fold");
    expect(folds).toHaveLength(2);
    if (folds[0]!.kind === "fold") expect(folds[0]!.count).toBe(12); // 15 - 3 context before edit
    if (folds[1]!.kind === "fold") expect(folds[1]!.count).toBe(7); // 10 - 3 context after edit

    const split = foldSplitRows(buildSplitRows(lines));
    expect(split.filter((r) => r.kind === "fold")).toHaveLength(2);

    // Small 3-line hunk is never folded.
    const small = foldUnifiedRows(buildUnifiedRows("@@ -1,3 +1,4 @@\n a\n b\n+c\n d\n"));
    expect(small.some((r) => r.kind === "fold")).toBe(false);
  });
});
