import { renameSync } from "node:fs";

const RETRYABLE_RENAME_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);

export interface RenameRetryOptions {
  /** Number of retries after the initial attempt (default 3 -> up to 4 tries). */
  retries?: number;
  /** Base delay in ms; attempt `i` sleeps `baseDelayMs * (i + 1)` (default 30ms). */
  baseDelayMs?: number;
  /** Injectable rename implementation for unit tests. */
  rename?: (from: string, to: string) => void;
  /** Injectable sleep implementation for unit tests. */
  sleep?: (ms: number) => void;
}

function defaultSleepSync(ms: number): void {
  if (typeof Bun !== "undefined" && typeof Bun.sleepSync === "function") {
    Bun.sleepSync(ms);
    return;
  }
  const end = Date.now() + ms;
  while (Date.now() < end) {
    // Fallback when running outside Bun.
  }
}

/**
 * Wrapper around `renameSync` that retries briefly on Windows transient
 * file-locking errors (`EPERM`, `EBUSY`, `EACCES`), which occur when antivirus,
 * search indexers, or external processes (e.g. OpenCode reading `opencode.jsonc`)
 * briefly hold a handle on the target file.
 */
export function renameSyncWithRetry(from: string, to: string, opts: RenameRetryOptions = {}): void {
  const retries = opts.retries ?? 3;
  const baseDelayMs = opts.baseDelayMs ?? 30;
  const rename = opts.rename ?? renameSync;
  const sleep = opts.sleep ?? defaultSleepSync;

  for (let attempt = 0; ; attempt++) {
    try {
      rename(from, to);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (attempt >= retries || !code || !RETRYABLE_RENAME_CODES.has(code)) {
        throw error;
      }
      sleep(baseDelayMs * (attempt + 1));
    }
  }
}
