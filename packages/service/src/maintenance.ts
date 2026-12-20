import { existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";

export interface BackendDbInfo {
  backend: "opencode";
  path: string;
  bytes: number;
}

/**
 * Detect a local OpenCode database so the Data settings screen can surface its
 * size, location, and backup advice without touching or backing up the
 * backend's own source-of-truth store.
 */
export function detectOpencodeDb(opts?: {
  env?: NodeJS.ProcessEnv;
  home?: string;
  platform?: NodeJS.Platform;
}): BackendDbInfo | undefined {
  const env = opts?.env ?? process.env;
  const home = opts?.home ?? homedir();
  const platform = opts?.platform ?? process.platform;
  const candidates: string[] = [];
  if (env.XDG_DATA_HOME) {
    candidates.push(join(env.XDG_DATA_HOME, "opencode", "opencode.db"));
  }
  if (home) {
    candidates.push(join(home, ".local", "share", "opencode", "opencode.db"));
  }
  if (platform === "win32" && env.LOCALAPPDATA) {
    candidates.push(join(env.LOCALAPPDATA, "opencode", "opencode.db"));
  }
  for (const candidate of new Set(candidates)) {
    const main = fileInfo(candidate);
    if (!main) continue;
    const wal = fileInfo(`${candidate}-wal`)?.bytes ?? 0;
    const shm = fileInfo(`${candidate}-shm`)?.bytes ?? 0;
    return {
      backend: "opencode",
      path: candidate,
      bytes: main.bytes + wal + shm,
    };
  }
  return undefined;
}

export interface FileInfo {
  name: string;
  path: string;
  bytes: number;
  modified_at: number;
}

export function fileInfo(path: string, name = basename(path)): FileInfo | undefined {
  try {
    const stat = statSync(path);
    if (!stat.isFile()) return undefined;
    return { name, path, bytes: stat.size, modified_at: stat.mtimeMs };
  } catch {
    return undefined;
  }
}

/** Managed copies live in a subdirectory, one file each, newest first. */
export function listBackups(dir: string): FileInfo[] {
  const root = join(dir, "backups");
  let names: string[];
  try {
    names = readdirSync(root);
  } catch {
    return [];
  }
  return names
    .filter((name) => name.endsWith(".db") && name === basename(name))
    .map((name) => fileInfo(join(root, name), name))
    .filter((info): info is FileInfo => info !== undefined)
    .sort((a, b) => b.modified_at - a.modified_at);
}

/** Count `events.db.broken-*` files set aside during backup restores (for diagnostic bundles). */
export function countBrokenCopies(dir: string): number {
  try {
    return readdirSync(dir).filter((name) => name.startsWith("events.db.broken-")).length;
  } catch {
    return 0;
  }
}

/** Stored names never carry a path; deleting or restoring one cannot escape its directory. */
export function safeName(name: string): boolean {
  return name.length > 0 && name === basename(name) && name !== "." && name !== ".." && !name.includes("\0");
}

export function backupName(now = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `events-${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(
    now.getHours(),
  )}${pad(now.getMinutes())}${pad(now.getSeconds())}.db`;
}

/** The backup a `VACUUM INTO` can actually create: the name is not taken yet. */
export function availableBackupName(dir: string, now = new Date()): string {
  const root = join(dir, "backups");
  const base = backupName(now);
  if (!existsSync(join(root, base))) return base;
  const stem = base.slice(0, -3);
  for (let i = 1; i < 1000; i++) {
    const candidate = `${stem}-${i}.db`;
    if (!existsSync(join(root, candidate))) return candidate;
  }
  throw new Error("could not choose a backup name");
}

export function maintenanceDirs(db: string | undefined, desktopDir: string): {
  dir: string;
  dbPath: string | null;
  backupDir: string;
} {
  const dbPath = db && db !== ":memory:" ? db : null;
  const dir = dbPath ? join(dbPath, "..") : desktopDir;
  return { dir, dbPath, backupDir: join(dir, "backups") };
}
