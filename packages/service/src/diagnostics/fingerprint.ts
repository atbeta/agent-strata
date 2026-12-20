import { createHash } from "node:crypto";

/**
 * Normalise variable tokens out of an error message so repeated occurrences of
 * the same failure (different ephemeral ports, session IDs, timestamps, paths)
 * hash to one fingerprint.
 */
export function normalizeMessage(message: string): string {
  return message
    // Local / remote host:port pairs (e.g. 127.0.0.1:64071, localhost:59869)
    .replace(/\b(?:127\.0\.0\.1|localhost|0\.0\.0\.0|\[::1\]):\d+\b/gi, "<host>:<port>")
    // UUIDs
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<uuid>")
    // Session identifiers (ses_..., opencode:..., acp:...)
    .replace(/\b(?:ses_[A-Za-z0-9_-]+|(?:opencode|acp):[A-Za-z0-9_:-]+)\b/g, "<session>")
    // ISO timestamps
    .replace(/\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?\b/g, "<ts>")
    // Unix / Windows / home-relative file paths
    .replace(/(?:~\/|\/(?:Users|home|tmp|var|opt|private|etc)\/|[A-Za-z]:\\)[^\s'")\],]+/g, "<path>")
    // Remaining standalone numbers
    .replace(/\b\d+\b/g, "#")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200);
}

const IGNORED_FRAME_RE =
  /node_modules|\[native code\]|\bnode:|\bbun:|processTicksAndRejections|diagnostics\/collector|diagnostics\\collector/;

/**
 * Extract the first application stack frame and strip directory prefixes
 * outside the repository so identical failures match across machines.
 */
export function firstAppFrame(stack?: string): string {
  if (!stack) return "";
  const lines = stack.split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    // Match V8 (`at fn (file:line:col)`) and JSC/Bun (`fn@file:line:col` or `@file:line:col`).
    const isFrame = line.startsWith("at ") || line.includes("@");
    if (!isFrame) continue;
    if (IGNORED_FRAME_RE.test(line)) continue;

    // Pull out the location portion (`file:line:col` or `file:line`).
    const paren = /\(([^)]+)\)\s*$/.exec(line);
    const atSplit = /@(.+)$/.exec(line);
    const rawLoc = (paren ? paren[1] : atSplit ? atSplit[1] : line.replace(/^at\s+/, ""))?.trim() ?? "";
    if (!rawLoc) continue;

    const normalized = rawLoc.replace(/\\/g, "/");
    // Strip leading path up to repo roots (`packages/`, `apps/`, `src/`) or basename.
    const repoMatch = /(?:^|\/)((?:packages|apps|src)\/.+)$/.exec(normalized);
    if (repoMatch) return repoMatch[1]!;
    const bunfsMatch = /(?:^|\/)(?:\$bunfs|~bun)\/root\/(.+)$/i.exec(normalized);
    if (bunfsMatch) return bunfsMatch[1]!;
    const parts = normalized.split("/");
    return parts[parts.length - 1] ?? normalized;
  }
  return "";
}

export function fingerprint(input: {
  source: string;
  name: string;
  message: string;
  stack?: string;
}): string {
  const key = [
    input.source,
    input.name,
    normalizeMessage(input.message),
    firstAppFrame(input.stack),
  ].join("|");
  return createHash("sha256").update(key).digest("hex").slice(0, 16);
}
