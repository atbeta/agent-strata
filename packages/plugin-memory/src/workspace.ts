// The workspace a memory belongs to.
//
// A workspace is a directory, and a directory is not a name: it moves, it is
// symlinked, and two of them can be the same place under different names. A
// git linked worktree is also the same repository as its main working tree, so
// memories learned in one branch worktree stay visible in the main repo and
// sibling worktrees instead of becoming orphans when the worktree is removed.

import { createHash } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

/** The resolved path, so two names for one directory get one key. */
export function realish(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/**
 * Resolve a git linked worktree back to its main repository root.
 *
 * Only linked worktrees have a `.git` file whose `gitdir` contains a
 * `commondir` file. Normal repositories have a `.git` directory, and git
 * submodules lack `commondir`, so both stay untouched and keep their exact
 * existing workspace key.
 */
export function canonicalWorkspacePath(path: string): string {
  const resolved = realish(path);
  try {
    const dotGit = join(resolved, ".git");
    if (!statSync(dotGit).isFile()) return resolved;
    const raw = readFileSync(dotGit, "utf8");
    const match = /^gitdir:\s*(.+)$/m.exec(raw);
    if (!match) return resolved;
    const gitdir = resolve(resolved, match[1]!.trim());
    const commonFile = join(gitdir, "commondir");
    if (!statSync(commonFile).isFile()) return resolved;
    const commonText = readFileSync(commonFile, "utf8").trim();
    if (!commonText) return resolved;
    const commonDir = realish(resolve(gitdir, commonText));
    return basename(commonDir) === ".git" ? realish(dirname(commonDir)) : commonDir;
  } catch {
    return resolved;
  }
}

/** A short, stable name for a workspace directory. */
export function workspaceKey(path: string): string {
  return createHash("sha256").update(canonicalWorkspacePath(path)).digest("hex").slice(0, 16);
}
