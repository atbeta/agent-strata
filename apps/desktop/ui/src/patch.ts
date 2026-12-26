export type DiffRow =
  | { kind: "hunk"; text: string }
  | { kind: "add"; text: string }
  | { kind: "del"; text: string }
  | { kind: "ctx"; text: string };

/** `@@ -old[,count] +new[,count] @@` — the counts are what decide a blank line. */
const HUNK_COUNTS = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

function countOf(group: string | undefined): number {
  return group === undefined ? 1 : Number(group);
}

/**
 * Split a unified diff into rows a reader can look at.
 *
 * Everything before the first `@@` is metadata — the `Index:` line, the `===`
 * ruler, and the `---`/`+++` file headers — and is dropped rather than shown,
 * because those same prefixes are also how added and removed lines start. The
 * header is where the confusion comes from, not the hunk body.
 */
export function parsePatch(patch: string): DiffRow[] {
  const rows: DiffRow[] = [];
  let inHunk = false;
  // Lines the current hunk still claims. A patch producer that strips trailing
  // whitespace turns a blank context line into "", which is otherwise
  // indistinguishable from the split's own trailing entry — the counts tell the
  // two apart, so a real blank line can keep its place in the line numbering.
  let oldLeft = 0;
  let newLeft = 0;
  for (const line of patch.split("\n")) {
    if (line.startsWith("@@")) {
      inHunk = true;
      const m = HUNK_COUNTS.exec(line);
      oldLeft = m ? countOf(m[2]) : 0;
      newLeft = m ? countOf(m[4]) : 0;
      rows.push({ kind: "hunk", text: line });
      continue;
    }
    if (!inHunk) continue;
    // "\ No newline at end of file" is a note about the previous line
    if (line.startsWith("\\")) continue;
    // The split leaves a trailing "" for the patch's own final newline, and two
    // patches joined together leave a blank separator: neither belongs to a hunk
    // that has already spent its lines. Inside a hunk that still expects both
    // sides, an empty line is a real blank context line — dropping it shifts
    // every later line number down by one, and a citation cites the wrong line.
    if (line === "" || line === "\r") {
      if (oldLeft > 0 && newLeft > 0) {
        rows.push({ kind: "ctx", text: "" });
        oldLeft -= 1;
        newLeft -= 1;
      }
      continue;
    }
    if (line.startsWith("+")) {
      rows.push({ kind: "add", text: line.slice(1) });
      newLeft = Math.max(0, newLeft - 1);
    } else if (line.startsWith("-")) {
      rows.push({ kind: "del", text: line.slice(1) });
      oldLeft = Math.max(0, oldLeft - 1);
    } else {
      rows.push({ kind: "ctx", text: line.slice(1) });
      oldLeft = Math.max(0, oldLeft - 1);
      newLeft = Math.max(0, newLeft - 1);
    }
  }
  return rows;
}