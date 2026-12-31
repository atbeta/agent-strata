// Shrinking file-size budget check.
//
// Keeps new and refactored source files under DEFAULT_MAX_LINES (1,000 LOC) so
// monoliths do not creep back in. Legacy files that are already over the cap
// are pinned in BASELINE_LINE_CAPS at their current size: they may shrink or
// stay flat, never grow. Once a file drops to <= DEFAULT_MAX_LINES, remove its
// entry from BASELINE_LINE_CAPS so the budget ratchets downward permanently.
import { existsSync } from "node:fs";
import { join, sep } from "node:path";

const root = join(import.meta.dir, "..");
const slashed = (path: string) => path.split(sep).join("/");

const DEFAULT_MAX_LINES = 1_000;

/**
 * Grandfathered oversized source files and their maximum allowed line counts.
 * Lowering or deleting an entry is encouraged; raising one requires review.
 */
const BASELINE_LINE_CAPS: Record<string, number> = {
  "apps/desktop/src-tauri/src/main.rs": 2103,
  "apps/desktop/ui/src/transcript.tsx": 2076,
  "apps/desktop/ui/src/session-composer.tsx": 1804,
  "apps/desktop/ui/src/trace.tsx": 1585,
  "apps/desktop/ui/src/sidebar.tsx": 1477,
  "apps/desktop/ui/src/session-detail.tsx": 1351,
  "packages/store/src/index.ts": 1336,
  "packages/plugin-browser/extension/src/page-scripts.ts": 1188,
  "packages/plugin-browser/src/manifest.ts": 1152,
  "apps/desktop/ui/src/fleet-view.tsx": 1121,
  "apps/desktop/ui/src/mcp-settings.tsx": 1112,
  "apps/desktop/ui/src/trace-model.ts": 1018,
  "packages/service/src/plugins/host.ts": 1013,
};

const scannedRoots = ["packages", "apps/desktop/ui/src", "apps/desktop/src-tauri/src", "scripts"];
const skippedDir = /(?:^|\/)(?:node_modules|dist|target|\.cache|\.git|results|bench)\//;
const skippedFile = /(?:\.test\.|\.vtest\.|\/test\/|\/locales\/|icons\.tsx$)/;

const violations: string[] = [];
const seen = new Set<string>();

for (const top of scannedRoots) {
  const cwd = join(root, top);
  if (!existsSync(cwd)) continue;
  for await (const found of new Bun.Glob("**/*").scan({ cwd, onlyFiles: true })) {
    const rel = slashed(found);
    const repoPath = `${top}/${rel}`;
    if (!/\.(?:tsx?|rs)$/.test(repoPath)) continue;
    if (skippedDir.test(repoPath) || skippedFile.test(repoPath)) continue;
    seen.add(repoPath);
    const text = await Bun.file(join(root, repoPath)).text();
    const lines = text.length === 0 ? 0 : text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
    const cap = BASELINE_LINE_CAPS[repoPath] ?? DEFAULT_MAX_LINES;
    if (lines > cap) {
      const kind = repoPath in BASELINE_LINE_CAPS ? `baseline cap ${cap}` : `budget ${DEFAULT_MAX_LINES}`;
      violations.push(`${repoPath}: ${lines} lines exceeds ${kind} (+${lines - cap})`);
    }
  }
}

for (const [repoPath, cap] of Object.entries(BASELINE_LINE_CAPS)) {
  if (!seen.has(repoPath)) {
    violations.push(`${repoPath}: listed in BASELINE_LINE_CAPS (${cap}) but file no longer exists — remove it.`);
    continue;
  }
  const text = await Bun.file(join(root, repoPath)).text();
  const lines = text.length === 0 ? 0 : text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
  if (lines <= DEFAULT_MAX_LINES) {
    violations.push(
      `${repoPath}: ${lines} lines is now <= ${DEFAULT_MAX_LINES} — remove its entry from BASELINE_LINE_CAPS.`,
    );
  }
}

if (violations.length > 0) {
  console.error("file budget check failed:");
  for (const v of violations) console.error(`  ${v}`);
  process.exit(1);
}

console.log(`file budget check passed (${seen.size} source files, ${Object.keys(BASELINE_LINE_CAPS).length} grandfathered)`);
