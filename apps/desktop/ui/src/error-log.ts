/**
 * What the window keeps of a failure nobody handled.
 *
 * Solid 1.9 drops the rest of an update batch when a computation throws and no
 * ErrorBoundary owns it: `runUpdates` nulls the effects queue, and
 * `writeSignal` only ever re-queues nodes that are clean — so every binding
 * queued behind the thrower stays stale and never runs again. The screen then
 * reads as frozen while its data keeps moving, and the only trace of why is an
 * uncaught error in a console this window does not let the reader open (the
 * webview's own menu is suppressed).
 *
 * This is that trace. An uncaught error, an unhandled rejection and a boundary
 * catch all land in the console, in one bounded ring in storage, and are
 * forwarded to the local service (`POST /diagnostics/errors`). If the service
 * is unreachable when a failure occurs, it stays in the pending queue in
 * localStorage and is flushed on reconnect.
 */

/** Where a record came from. */
export type LoggedErrorKind = "error" | "unhandledrejection" | "boundary";

export type LoggedError = {
  /** Epoch milliseconds. */
  at: number;
  kind: LoggedErrorKind;
  message: string;
  stack?: string;
  /** `file:line:column` for an ErrorEvent, the guarded scope for a boundary. */
  where?: string;
};

export const ERROR_LOG_KEY = "strata.errors";
const PENDING_ERROR_KEY = "strata.errors.pending";

/** Newest wins; the ring is a record of recent failures, not a journal. */
const KEEP = 20;

type ErrorStorage = Pick<Storage, "getItem" | "setItem">;

type ErrorReporter = (entries: readonly LoggedError[]) => Promise<boolean>;

let reporter: ErrorReporter | undefined;
const REPORT_DEDUPE_MS = 5_000;
const recentReports = new Map<string, number>();
/**
 * In-memory fallback for pending diagnostic errors: if WebView localStorage
 * itself is broken or read-only, errors recorded before the service is up must
 * still reach `POST /diagnostics/errors` once the app connects.
 */
let pendingMemory: LoggedError[] = [];

function shouldReportNow(logged: LoggedError): boolean {
  const key = `${logged.kind}|${logged.where ?? ""}|${logged.message}`;
  const prev = recentReports.get(key);
  if (prev !== undefined && logged.at - prev < REPORT_DEDUPE_MS) return false;
  recentReports.set(key, logged.at);
  if (recentReports.size > 64) {
    for (const [k, ts] of recentReports) {
      if (logged.at - ts >= REPORT_DEDUPE_MS) recentReports.delete(k);
    }
  }
  return true;
}

/** Register the local-service reporter (`POST /diagnostics/errors`). */
export function setErrorReporter(fn: ErrorReporter | undefined): void {
  reporter = fn;
}

/** A failure as one line and, when there is one, its stack. Never throws. */
export function describeError(err: unknown): { message: string; stack?: string } {
  if (err instanceof Error) {
    return { message: `${err.name}: ${err.message}`, stack: err.stack };
  }
  if (typeof err === "string") return { message: err };
  try {
    return { message: JSON.stringify(err) ?? String(err) };
  } catch {
    // A payload with a cycle or a throwing getter still has to say something.
    return { message: String(err) };
  }
}

function readRing(key: string, storage?: ErrorStorage): LoggedError[] {
  try {
    const raw = (storage ?? localStorage).getItem(key);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as LoggedError[]) : [];
  } catch {
    return [];
  }
}

function writeRing(key: string, entries: LoggedError[], storage?: ErrorStorage): void {
  try {
    (storage ?? localStorage).setItem(key, JSON.stringify(entries.slice(-KEEP)));
  } catch {
    // Private mode, a full quota, a disabled store — nothing here may throw.
  }
}

/** The ring, oldest first. Unreadable storage reads as no record at all. */
export function readLoggedErrors(storage?: ErrorStorage): LoggedError[] {
  return readRing(ERROR_LOG_KEY, storage);
}

function queuePending(logged: LoggedError, storage?: ErrorStorage): void {
  if (!storage) {
    pendingMemory = [...pendingMemory, logged].slice(-KEEP);
  }
  writeRing(PENDING_ERROR_KEY, [...readRing(PENDING_ERROR_KEY, storage), logged], storage);
}

/** Flush any UI errors queued while the local service was unavailable. */
export async function flushPendingErrors(storage?: ErrorStorage): Promise<void> {
  if (!reporter) return;
  const fromStorage = readRing(PENDING_ERROR_KEY, storage);
  const fromMemory = storage ? [] : pendingMemory;
  const seen = new Set<string>();
  const pending: LoggedError[] = [];
  for (const item of [...fromStorage, ...fromMemory]) {
    const key = `${item.at}|${item.kind}|${item.where ?? ""}|${item.message}`;
    if (seen.has(key)) continue;
    seen.add(key);
    pending.push(item);
  }
  if (pending.length === 0) return;
  try {
    const ok = await reporter(pending);
    if (ok) {
      writeRing(PENDING_ERROR_KEY, [], storage);
      if (!storage) pendingMemory = [];
    }
  } catch {
    // Never re-record a failure of the error reporter itself.
  }
}

/**
 * Verify that `localStorage` can read, write, and delete a tiny key.
 *
 * When a user's OS profile or WebView data directory has broken permissions or
 * a full quota, recording this once at startup ensures the exported diagnostic
 * bundle immediately names storage failure instead of showing silent symptoms.
 */
export function probeLocalStorage(
  storage?: Pick<Storage, "getItem" | "setItem" | "removeItem">,
): boolean {
  const probeKey = "strata.__storage_probe__";
  try {
    const target = storage ?? localStorage;
    target.setItem(probeKey, "1");
    const got = target.getItem(probeKey);
    target.removeItem(probeKey);
    if (got !== "1") {
      throw new Error(`localStorage probe read back ${JSON.stringify(got)}`);
    }
    return true;
  } catch (err) {
    recordError({ kind: "error", error: err, where: "startup:localStorage" });
    return false;
  }
}

/**
 * Record a failure. This is the last line of defence, so nothing in it may
 * throw: a storage that refuses, a console that is gone, a payload that cannot
 * be serialised — each leaves whatever it managed to write.
 */
export function recordError(
  entry: { kind: LoggedErrorKind; error: unknown; where?: string },
  storage?: ErrorStorage,
): LoggedError {
  const { message, stack } = describeError(entry.error);
  const logged: LoggedError = {
    at: Date.now(),
    kind: entry.kind,
    message,
    ...(stack ? { stack } : {}),
    ...(entry.where ? { where: entry.where } : {}),
  };
  try {
    console.error(`strata: ${entry.kind}${entry.where ? ` (${entry.where})` : ""}`, entry.error);
  } catch {
    // A window with no console still gets the storage record below.
  }
  // Always keep the local fallback ring so diagnostic bundles include recent
  // UI errors even if the service was restarted.
  writeRing(ERROR_LOG_KEY, [...readRing(ERROR_LOG_KEY, storage), logged], storage);

  // When an explicit custom storage is passed (unit tests), skip network reporting.
  if (!storage && shouldReportNow(logged)) {
    if (reporter) {
      const send = reporter;
      void send([logged])
        .then((ok) => {
          if (!ok) queuePending(logged);
        })
        .catch(() => {
          queuePending(logged);
        });
    } else {
      queuePending(logged);
    }
  }
  return logged;
}

/**
 * The two events a boundary cannot see: an error that escaped to its caller
 * (an event handler, a timer) and a promise nobody answered.
 */
export function installErrorLog(): () => void {
  if (typeof window === "undefined") return () => undefined;
  const onError = (event: ErrorEvent) => {
    recordError({
      kind: "error",
      error: event.error ?? event.message,
      where: event.filename ? `${event.filename}:${event.lineno}:${event.colno}` : undefined,
    });
  };
  const onRejection = (event: PromiseRejectionEvent) => {
    recordError({ kind: "unhandledrejection", error: event.reason });
  };
  window.addEventListener("error", onError);
  window.addEventListener("unhandledrejection", onRejection);
  return () => {
    window.removeEventListener("error", onError);
    window.removeEventListener("unhandledrejection", onRejection);
  };
}
