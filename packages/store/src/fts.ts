import type { Event } from "@agent-strata/schema";

export function ftsText(e: Event): string {
  const parts: string[] = [];
  const d = e.data as Record<string, unknown>;
  if (Array.isArray(d.content)) {
    for (const b of d.content as { type?: string; text?: string }[]) {
      if ((b.type === "text" || b.type === "thinking") && b.text) parts.push(b.text);
    }
  }
  if (e.type === "tool.call") {
    parts.push(String(d.tool ?? ""), JSON.stringify(d.input ?? {}));
  }
  if (e.type === "tool.result" && typeof d.output === "string") parts.push(d.output);
  return parts.join("\n");
}

/**
 * Letters and digits of the scripts that do not put spaces between words.
 *
 * FTS5's `unicode61` tokenizer splits on word boundaries, and these scripts
 * have none: `全文搜索不支持中文` is one token to it, so a search for `搜索`
 * matches nothing and a search for the whole sentence matches only itself.
 * Splitting each character apart at index time gives the tokenizer the
 * boundaries it expects.
 */
const CJK = "\\u3400-\\u4DBF\\u4E00-\\u9FFF\\uF900-\\uFAFF\\u3040-\\u30FF\\uAC00-\\uD7AF";
const CJK_RE = new RegExp(`[${CJK}]`);
const CJK_RUN_RE = new RegExp(`[${CJK}]+`, "gu");

/** Split CJK characters apart; leave everything else as the tokenizer left it. */
export function ftsSegment(text: string): string {
  return text.replace(CJK_RUN_RE, (run) => ` ${Array.from(run).join(" ")} `).replace(/\s+/g, " ").trim();
}

/**
 * The MATCH expression for a search box's contents.
 *
 * Each run is a phrase, which is what keeps a two-character Chinese word from
 * matching the same two characters scattered through a sentence: in the
 * segmented index `中文` is stored as `中 文`, and the phrase `"中 文"`
 * requires them adjacent, where `"中" "文"` would also match `中国文字`.
 * A run of non-CJK text stays one word, so `FTS` and `performance` still match
 * exactly what `unicode61` would have matched before.
 *
 * Everything is quoted, so no input can reach FTS5 as an operator.
 */
export function ftsMatchQuery(q: string): string {
  const phrases: string[] = [];
  for (const run of q.match(new RegExp(`[${CJK}]+|[\\p{L}\\p{N}_]+`, "gu")) ?? []) {
    const quoted =
      CJK_RE.test(run) ? Array.from(run).join(" ") : run;
    phrases.push(`"${quoted.replace(/"/g, '""')}"`);
  }
  return phrases.join(" ");
}

/**
 * Undo the spacing segmentation added, for display.
 *
 * A snippet comes back with a space between every two Chinese characters,
 * which is not how the text was written. Removing a space only when both
 * neighbours are CJK (or a highlight bracket around one) leaves the spacing
 * inside English text alone.
 */
export function ftsTidySnippet(s: string): string {
  return s.replace(
    new RegExp(`(?<=[${CJK}\\]\\u0002])\\s+(?=[${CJK}\\[\\]\\u0001\\u0002])`, "gu"),
    "",
  );
}
