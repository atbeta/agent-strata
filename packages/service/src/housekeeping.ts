import { mkdirSync, readFileSync, statfsSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  availableBackupName,
  detectOpencodeDb,
  fileInfo,
  listBackups,
  type BackendDbInfo,
  type FileInfo,
} from "./maintenance";
import {
  executeHousekeepingTask,
  type CheckResult,
  type HousekeepingTask,
  type HousekeepingTaskResult,
  type PageStats,
} from "./housekeeping-worker";

const DAY_MS = 24 * 60 * 60 * 1000;
const WEEK_MS = 7 * DAY_MS;
const ONE_GIB = 1024 * 1024 * 1024;
const MAX_BACKUP_TOTAL_BYTES = 256 * 1024 * 1024;
const MIN_FREE_DISK_BYTES = 256 * 1024 * 1024;
const DEFAULT_IDLE_MS = 60_000;
const DEFAULT_TICK_MS = 60_000;
const DEFAULT_WAL_CHECK_MS = 10 * 60_000;
const DEFAULT_WAL_THRESHOLD_BYTES = 64 * 1024 * 1024;
const DEFAULT_VACUUM_TIMEOUT_MS = 60_000;
const DEFAULT_TASK_TIMEOUT_MS = 120_000;
const VACUUM_MIN_FREELIST_RATIO = 0.3;
const VACUUM_MIN_RECLAIM_BYTES = 100 * 1024 * 1024;

export interface BackupEntry {
  name: string;
  bytes: number;
  modified_at: number;
}

export interface HousekeepingState {
  last_check?: { at: number; ok: boolean; kind: "quick" | "full"; results?: string[] };
  last_full_check_at?: number;
  last_backup?: { at: number; name: string };
  last_optimize?: { at: number };
  last_vacuum?: { at: number };
  db_corrupt: boolean;
  backup_failures: number;
}

export interface DiagnosticsSummary {
  db: { path: string | null; bytes: number };
  last_backup?: { at: number; name: string };
  backups: { name: string; bytes: number; modified_at: number }[];
  db_corrupt: boolean;
  large: boolean;
  backend_db?: BackendDbInfo;
}

export interface HousekeepingOpts {
  dbPath: string | null;
  dir: string;
  isBusy: () => boolean;
  onCorrupt?: (results: string[]) => void;
  onError?: (entry: { code?: string; kind?: "bug" | "env"; error: unknown }) => void;
  idleMs?: number;
  tickMs?: number;
  walCheckMs?: number;
  walThresholdBytes?: number;
  vacuumTimeoutMs?: number;
  taskTimeoutMs?: number;
  /** Override available disk space lookup (bytes) in tests. */
  freeDiskBytes?: (dir: string) => number | undefined;
  /** Override backend DB detection in tests. */
  detectBackendDb?: () => BackendDbInfo | undefined;
  /** Disable spawning a Worker in tests that want synchronous/deterministic execution. */
  useWorker?: boolean;
  /** Disable automatic background timers (for tests that drive ticks manually). */
  autoStart?: boolean;
}

export interface HousekeepingController {
  noteActivity(): void;
  state(): HousekeepingState;
  summary(): DiagnosticsSummary;
  runTick(now?: number): Promise<void>;
  checkWal(): Promise<boolean>;
  backupNow(why?: string, now?: number, opts?: { throwOnError?: boolean }): Promise<string | undefined>;
  pageStats(): Promise<PageStats | undefined>;
  stop(): void;
}

/**
 * Backup retention (local-only backups):
 * - Keep the 2 newest regular backups.
 * - Also keep 1 regular backup that is >= 7 days old (the newest one in that
 *   bucket, giving a sliding weekly safety net against delayed corruption).
 * - Cap total kept regular bytes at `min(2 * dbBytes, 256 MiB)` (or 256 MiB if
 *   dbBytes is unknown), dropping oldest kept backups first, but NEVER dropping
 *   the single newest regular backup.
 * - Pre-migration full snapshots (`pre-migrate-*.db`) sit outside that rotation:
 *   keep the newest 1 so routine backups never erase a migration's safety net
 *   after two runs, and drop older pre-migration snapshots from earlier upgrades.
 *   Their size is excluded from the regular backup cap so a large full snapshot
 *   does not push regular backups out.
 */
export function pickBackupsToDelete<T extends BackupEntry>(
  files: readonly T[],
  dbBytes: number,
  now = Date.now(),
): T[] {
  const sorted = [...files].sort((a, b) => b.modified_at - a.modified_at);
  const preMigrate = sorted.filter((f) => f.name.startsWith("pre-migrate-"));
  const regular = sorted.filter((f) => !f.name.startsWith("pre-migrate-"));
  const stalePreMigrate = preMigrate.slice(1);

  if (regular.length <= 1) return stalePreMigrate;
  const kept: T[] = regular.slice(0, 2);
  const weekly = regular.slice(2).find((f) => now - f.modified_at >= WEEK_MS);
  if (weekly) kept.push(weekly);

  const cap =
    dbBytes > 0 ? Math.min(2 * dbBytes, MAX_BACKUP_TOTAL_BYTES) : MAX_BACKUP_TOTAL_BYTES;
  while (kept.length > 1) {
    const total = kept.reduce((sum, f) => sum + f.bytes, 0);
    if (total <= cap) break;
    kept.pop();
  }

  const keptNames = new Set(kept.map((f) => f.name));
  return [...regular.filter((f) => !keptNames.has(f.name)), ...stalePreMigrate];
}

export function localDateKey(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function defaultState(): HousekeepingState {
  return { db_corrupt: false, backup_failures: 0 };
}

export function readHousekeepingState(file: string): HousekeepingState {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<HousekeepingState>;
    return {
      ...defaultState(),
      ...parsed,
      db_corrupt: parsed.db_corrupt === true,
      backup_failures: typeof parsed.backup_failures === "number" ? parsed.backup_failures : 0,
    };
  } catch {
    return defaultState();
  }
}

function writeHousekeepingState(file: string, state: HousekeepingState): void {
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(state, null, 2));
  } catch {
    // Non-fatal: housekeeping state is advisory metadata.
  }
}

function defaultFreeDiskBytes(dir: string): number | undefined {
  try {
    const stat = statfsSync(dir);
    return Number(stat.bavail) * Number(stat.bsize);
  } catch {
    return undefined;
  }
}

const COMPILED_BUN_URL_RE = /(?:^|[/\\])(?:\$bunfs|~bun)(?:[/\\]|$)/i;

/**
 * Detect whether `import.meta.url` points into Bun's compiled virtual
 * filesystem (`/$bunfs/root/...` on Unix, `B:/~BUN/root/...` on Windows).
 */
export function isCompiledBunUrl(url: string): boolean {
  return COMPILED_BUN_URL_RE.test(url);
}

export function createHousekeeping(opts: HousekeepingOpts): HousekeepingController {
  const stateFile = join(opts.dir, "diagnostics", "housekeeping.json");
  const backupDir = join(opts.dir, "backups");
  const idleMs = opts.idleMs ?? DEFAULT_IDLE_MS;
  const tickMs = opts.tickMs ?? DEFAULT_TICK_MS;
  const walCheckMs = opts.walCheckMs ?? DEFAULT_WAL_CHECK_MS;
  const walThreshold = opts.walThresholdBytes ?? DEFAULT_WAL_THRESHOLD_BYTES;
  const vacuumTimeoutMs = opts.vacuumTimeoutMs ?? DEFAULT_VACUUM_TIMEOUT_MS;
  const taskTimeoutMs = opts.taskTimeoutMs ?? DEFAULT_TASK_TIMEOUT_MS;
  const freeDisk = opts.freeDiskBytes ?? defaultFreeDiskBytes;
  const detectBackend = opts.detectBackendDb ?? detectOpencodeDb;
  const useWorker = opts.useWorker ?? true;

  let state = readHousekeepingState(stateFile);
  let lastActivityAt = Date.now();
  let checkedThisBoot = false;
  let running = false;
  let stopped = false;
  let worker: Worker | undefined;
  let workerBusy = false;
  let nextReqId = 1;

  const persist = () => writeHousekeepingState(stateFile, state);

  const terminateWorker = () => {
    if (!worker) return;
    try {
      worker.terminate();
    } catch {
      // ignore
    }
    worker = undefined;
    workerBusy = false;
  };

  const runTask = async <T extends HousekeepingTaskResult>(
    task: HousekeepingTask,
    timeoutMs = taskTimeoutMs,
  ): Promise<T> => {
    if (!useWorker) {
      return executeHousekeepingTask(task) as T;
    }
    return await new Promise<T>((resolve, reject) => {
      if (stopped) {
        reject(new Error("housekeeping stopped"));
        return;
      }
      // Bun's Worker.terminate() returns void and cannot interrupt an in-flight
      // synchronous native SQLite call (such as VACUUM). Refusing to spawn a
      // second worker until the previous native call actually finishes prevents
      // zombie lock holders from stacking up against the database.
      if (workerBusy) {
        reject(new Error(`housekeeping worker still busy; skipped ${task.type}`));
        return;
      }
      if (!worker) {
        // In `bun build --compile`, `new Worker("./housekeeping-worker.ts")`
        // resolves the bundled worker inside Bun's virtual filesystem
        // (`/$bunfs/root/` on Unix, `B:/~BUN/root/` on Windows); when running
        // uncompiled (`bun` / tests from arbitrary cwd), `import.meta.url`
        // resolves relative to this module.
        worker = isCompiledBunUrl(import.meta.url)
          ? new Worker("./housekeeping-worker.ts")
          : new Worker(new URL("./housekeeping-worker.ts", import.meta.url).href);
        (worker as unknown as { unref?: () => void }).unref?.();
      }
      const w = worker;
      const id = nextReqId++;
      let settled = false;
      workerBusy = true;

      const detach = () => {
        clearTimeout(timer);
        w.removeEventListener("message", onMessage as EventListener);
        w.removeEventListener("error", onError as EventListener);
      };

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        // Intentionally keep `workerBusy = true` and listeners attached so we
        // learn when the native SQLite operation finally finishes and releases
        // its lock before allowing another task onto this worker.
        reject(new Error(`housekeeping task ${task.type} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      (timer as unknown as { unref?: () => void }).unref?.();

      const onMessage = (event: MessageEvent<{ id: number; ok: boolean; result?: T; error?: string }>) => {
        if (event.data?.id !== id) return;
        workerBusy = false;
        detach();
        if (settled) return;
        settled = true;
        if (event.data.ok) resolve(event.data.result as T);
        else reject(new Error(event.data.error ?? `housekeeping task ${task.type} failed`));
      };
      const onError = (event: ErrorEvent) => {
        detach();
        terminateWorker();
        if (settled) return;
        settled = true;
        reject(new Error(event.message || `housekeeping worker error on ${task.type}`));
      };
      w.addEventListener("message", onMessage as EventListener);
      w.addEventListener("error", onError as EventListener);
      w.postMessage({ id, task });
    });
  };

  const dbTotalBytes = (): { db: number; wal: number; shm: number; total: number } => {
    if (!opts.dbPath) return { db: 0, wal: 0, shm: 0, total: 0 };
    const db = fileInfo(opts.dbPath)?.bytes ?? 0;
    const wal = fileInfo(`${opts.dbPath}-wal`)?.bytes ?? 0;
    const shm = fileInfo(`${opts.dbPath}-shm`)?.bytes ?? 0;
    return { db, wal, shm, total: db + wal + shm };
  };

  const isIdle = (now: number) => now - lastActivityAt >= idleMs && !opts.isBusy();

  const applyRetention = (now: number) => {
    const files: FileInfo[] = listBackups(opts.dir);
    const { total } = dbTotalBytes();
    const toDelete = pickBackupsToDelete(files, total, now);
    for (const file of toDelete) {
      try {
        unlinkSync(file.path);
      } catch (error) {
        opts.onError?.({ code: "backup.prune", kind: "env", error });
      }
    }
  };

  const backupNow = async (
    why = "scheduled",
    now = Date.now(),
    opts2?: { throwOnError?: boolean },
  ): Promise<string | undefined> => {
    const fail = (code: string, message: string): never => {
      throw Object.assign(new Error(message), { code });
    };
    if (!opts.dbPath || stopped) {
      if (opts2?.throwOnError) fail("backup_unavailable", "file-backed database backup is unavailable");
      return undefined;
    }
    const free = freeDisk(opts.dir);
    if (free !== undefined && free < MIN_FREE_DISK_BYTES) {
      opts.onError?.({
        code: "disk.low",
        kind: "env",
        error: new Error(
          `insufficient disk space for local backup (${free} bytes free, need at least ${MIN_FREE_DISK_BYTES})`,
        ),
      });
      if (opts2?.throwOnError) fail("backup_disk_low", "insufficient free disk space for a local backup");
      return undefined;
    }
    try {
      mkdirSync(backupDir, { recursive: true });
      const name = availableBackupName(opts.dir, new Date(now));
      await runTask({ type: "backup", dbPath: opts.dbPath, targetPath: join(backupDir, name) });
      state.last_backup = { at: now, name };
      state.backup_failures = 0;
      persist();
      applyRetention(now);
      return name;
    } catch (error) {
      state.backup_failures += 1;
      persist();
      const detail = error instanceof Error ? error.message : String(error);
      opts.onError?.({
        code: "backup.failed",
        kind: "env",
        error: new Error(`backup (${why}) failed: ${detail}`),
      });
      if (opts2?.throwOnError) {
        fail(/still busy/.test(detail) ? "backup_busy" : "backup_failed", detail);
      }
      return undefined;
    }
  };

  const maybeVacuumAfterBackup = async (now: number) => {
    if (!opts.dbPath || stopped || !isIdle(now)) return;
    try {
      const stats = await runTask<PageStats>({ type: "stats", dbPath: opts.dbPath });
      if (stats.page_count <= 0) return;
      const ratio = stats.freelist_count / stats.page_count;
      const reclaimable = stats.freelist_count * stats.page_size;
      if (ratio < VACUUM_MIN_FREELIST_RATIO || reclaimable < VACUUM_MIN_RECLAIM_BYTES) return;
      await runTask({ type: "vacuum", dbPath: opts.dbPath }, vacuumTimeoutMs);
      state.last_vacuum = { at: now };
      persist();
    } catch (error) {
      opts.onError?.({ code: "db.vacuum", kind: "env", error });
    }
  };

  const runCheck = async (now: number) => {
    if (!opts.dbPath || stopped) return;
    const needFull =
      state.last_full_check_at !== undefined && now - state.last_full_check_at >= WEEK_MS;
    const kind: "quick" | "full" = needFull ? "full" : "quick";
    const taskType = kind === "full" ? "integrity_check" : "quick_check";
    try {
      const result = await runTask<CheckResult>({ type: taskType, dbPath: opts.dbPath });
      checkedThisBoot = true;
      state.last_check = {
        at: now,
        ok: result.ok,
        kind,
        ...(result.ok ? {} : { results: result.results.slice(0, 20) }),
      };
      if (kind === "full" || state.last_full_check_at === undefined) {
        state.last_full_check_at = now;
      }
      state.db_corrupt = !result.ok;
      persist();
      if (!result.ok) {
        opts.onError?.({
          code: "db.corrupt",
          kind: "env",
          error: new Error(`database ${taskType} failed: ${result.results.join("; ")}`),
        });
        opts.onCorrupt?.(result.results);
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (/malformed|corrupt|not a database/i.test(msg)) {
        checkedThisBoot = true;
        state.last_check = { at: now, ok: false, kind, results: [msg] };
        state.db_corrupt = true;
        persist();
        opts.onError?.({ code: "db.corrupt", kind: "env", error });
        opts.onCorrupt?.([msg]);
        return;
      }
      opts.onError?.({ code: "db.check", kind: "env", error });
    }
  };

  const runOptimize = async (now: number) => {
    if (!opts.dbPath || stopped) return;
    try {
      await runTask({ type: "optimize", dbPath: opts.dbPath });
      state.last_optimize = { at: now };
      persist();
    } catch (error) {
      opts.onError?.({ code: "db.optimize", kind: "env", error });
    }
  };

  const checkWal = async (): Promise<boolean> => {
    if (!opts.dbPath || stopped || running || state.db_corrupt) return false;
    const wal = fileInfo(`${opts.dbPath}-wal`)?.bytes ?? 0;
    if (wal < walThreshold) return false;
    running = true;
    try {
      await runTask({ type: "checkpoint", dbPath: opts.dbPath });
      return true;
    } catch (error) {
      opts.onError?.({ code: "db.checkpoint", kind: "env", error });
      return false;
    } finally {
      running = false;
    }
  };

  const runTick = async (now = Date.now()): Promise<void> => {
    if (!opts.dbPath || stopped || running || !isIdle(now)) return;
    running = true;
    try {
      // 1. Integrity / quick check once per boot (or when weekly full check is due)
      const fullDue =
        state.last_full_check_at !== undefined && now - state.last_full_check_at >= WEEK_MS;
      if (!checkedThisBoot || fullDue) {
        await runCheck(now);
        if (state.db_corrupt || stopped) return;
      }

      // 2. Daily backup (at most once per local calendar day)
      const backedUpToday =
        state.last_backup !== undefined &&
        localDateKey(state.last_backup.at) === localDateKey(now);
      if (!backedUpToday && isIdle(now)) {
        const created = await backupNow("daily", now);
        if (created && !stopped) {
          await maybeVacuumAfterBackup(now);
        }
      }

      // 3. Optimize every 24 hours
      const optimizeDue = !state.last_optimize || now - state.last_optimize.at >= DAY_MS;
      if (optimizeDue && !stopped && isIdle(now)) {
        await runOptimize(now);
      }
    } finally {
      running = false;
    }
  };

  let tickTimer: ReturnType<typeof setInterval> | undefined;
  let walTimer: ReturnType<typeof setInterval> | undefined;
  if (opts.dbPath && opts.autoStart !== false) {
    tickTimer = setInterval(() => {
      void runTick();
    }, tickMs);
    (tickTimer as unknown as { unref?: () => void }).unref?.();

    walTimer = setInterval(() => {
      void checkWal();
    }, walCheckMs);
    (walTimer as unknown as { unref?: () => void }).unref?.();
  }

  return {
    noteActivity() {
      lastActivityAt = Date.now();
    },
    state() {
      return { ...state };
    },
    summary(): DiagnosticsSummary {
      const { total } = dbTotalBytes();
      const backups = listBackups(opts.dir).map(({ name, bytes, modified_at }) => ({
        name,
        bytes,
        modified_at,
      }));
      const backendDb = detectBackend();
      return {
        db: { path: opts.dbPath, bytes: total },
        ...(state.last_backup ? { last_backup: state.last_backup } : {}),
        backups,
        db_corrupt: state.db_corrupt,
        large: total >= ONE_GIB,
        ...(backendDb ? { backend_db: backendDb } : {}),
      };
    },
    runTick,
    checkWal,
    backupNow,
    async pageStats() {
      if (!opts.dbPath || stopped) return undefined;
      try {
        return await runTask<PageStats>({ type: "stats", dbPath: opts.dbPath });
      } catch {
        return undefined;
      }
    },
    stop() {
      if (stopped) return;
      stopped = true;
      if (tickTimer !== undefined) clearInterval(tickTimer);
      if (walTimer !== undefined) clearInterval(walTimer);
      terminateWorker();
    },
  };
}
