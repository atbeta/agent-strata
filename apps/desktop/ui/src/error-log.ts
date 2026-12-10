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
 * catch all land in the console and in one bounded ring in storage, so the
 * record outlives the window that produced it.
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

/** Newest wins; the ring is a record of recent failures, not a journal. */
const KEEP = 20;

type ErrorStorage = Pick<Storage, "getItem" | "setItem">;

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

/** The ring, oldest first. Unreadable storage reads as no record at all. */
export function readLoggedErrors(storage?: ErrorStorage): LoggedError[] {
  try {
    const raw = (storage ?? localStorage).getItem(ERROR_LOG_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as LoggedError[]) : [];
  } catch {
    return [];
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
  try {
    const store = storage ?? localStorage;
    const next = [...readLoggedErrors(store), logged].slice(-KEEP);
    store.setItem(ERROR_LOG_KEY, JSON.stringify(next));
  } catch {
    // Private mode, a full quota, a disabled store — the console line is the
    // whole record then, and nothing here may take the window down with it.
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
