export type CompatSignalCode =
  | "api.compat.html"
  | "api.compat.list_shape"
  | "api.compat.item_id"
  | "api.compat.event_shape";

export interface CompatSignal {
  code: CompatSignalCode;
  /** Low-cardinality label (fixed literal or templated route) — safe to use in a log/fingerprint message. */
  probe: string;
  /** Shape-only detail (types, counts, statuses); never response values, key names or bodies. */
  detail: string;
}

export interface CompatWarning extends CompatSignal {
  /** Repeats suppressed since the previous emitted warning for the same signal. */
  suppressed: number;
}

/**
 * Bounded route template so session ids or long segments never turn a warning
 * message into high-cardinality text (which would defeat downstream dedup).
 */
export function normalizeRouteTemplate(pathname: string): string {
  const clean = pathname.replace(/^\/api(?=\/)/, "").slice(0, 80);
  const templated = clean
    .split("/")
    .map((seg) =>
      /^\d+$/.test(seg) || /^(?:ses_|msg_|prt_|req_)/.test(seg) || /^[0-9a-f]{8,}$/i.test(seg) || seg.length > 24
        ? ":id"
        : seg,
    )
    .join("/");
  return templated.slice(0, 60) || "/";
}

/** Non-streaming 2xx JSON endpoints answering text/html (SPA fallback / proxy page). */
export function checkHtmlOnJsonEndpoint(status: number, mime: string, pathname: string): CompatSignal | undefined {
  if (status < 200 || status >= 300 || pathname.endsWith("/event")) return undefined;
  if (!mime.toLowerCase().includes("text/html")) return undefined;
  const mediaType = mime.split(";")[0]!.trim().slice(0, 30);
  return {
    code: "api.compat.html",
    probe: normalizeRouteTemplate(pathname),
    detail: `status=${status} content-type=${mediaType}`,
  };
}

/**
 * A list container that has already been unwrapped by its call site (before
 * any `?? []` fallback). Empty arrays are valid; only non-array containers and
 * non-object / id-less rows are drift signals. Samples at most 33 rows so cost
 * is O(1) even on huge lists.
 */
export function checkRows(probe: string, candidate: unknown): CompatSignal | undefined {
  try {
    if (!Array.isArray(candidate)) {
      if (candidate === null) {
        return { code: "api.compat.list_shape", probe, detail: "expected array, got null" };
      }
      if (typeof candidate === "object") {
        return {
          code: "api.compat.list_shape",
          probe,
          detail: `expected array, got object (top-level keys=${Object.keys(candidate).length})`,
        };
      }
      return { code: "api.compat.list_shape", probe, detail: `expected array, got ${typeof candidate}` };
    }
    const n = candidate.length;
    const limit = Math.min(n, 32);
    for (let i = 0; i < limit; i++) {
      const bad = rowIdProblem(candidate[i]);
      if (bad) return { code: "api.compat.item_id", probe, detail: `rows=${n} badRowAt=${i} ${bad}` };
    }
    if (n > 32) {
      const bad = rowIdProblem(candidate[n - 1]);
      if (bad) return { code: "api.compat.item_id", probe, detail: `rows=${n} badRowAt=${n - 1} ${bad}` };
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function rowIdProblem(row: unknown): string | undefined {
  if (!row || typeof row !== "object" || Array.isArray(row)) {
    return `rowType=${row === null ? "null" : Array.isArray(row) ? "array" : typeof row}`;
  }
  const id = (row as { id?: unknown }).id;
  if (typeof id !== "string" || id.trim().length === 0) {
    return `rowType=object idType=${typeof id}`;
  }
  return undefined;
}

/** Frame envelope `type` as seen by rawEnvelope; checked in O(1) without touching event payloads. */
export function checkEventEnvelope(type: unknown): CompatSignal | undefined {
  if (typeof type === "string" && type.length > 0) return undefined;
  return { code: "api.compat.event_shape", probe: "sse.frame", detail: `envelope.type is ${typeof type}` };
}

/**
 * Process- or connection-scoped warning throttle with NO timers. Each signal
 * emits immediately once per cooldown window and reports how many repeats it
 * coalesced. Holds only timestamps and counters (never payload references).
 */
export class CompatObserver {
  private readonly entries = new Map<string, { lastAt: number; suppressed: number }>();
  private readonly warn: (w: CompatWarning) => void;
  private readonly cooldownMs: number;
  private readonly maxKeys: number;
  private readonly now: () => number;

  constructor(opts: {
    warn: (w: CompatWarning) => void;
    cooldownMs?: number;
    maxKeys?: number;
    now?: () => number;
  }) {
    this.warn = opts.warn;
    this.cooldownMs = opts.cooldownMs ?? 5 * 60_000;
    this.maxKeys = opts.maxKeys ?? 50;
    this.now = opts.now ?? (() => Date.now());
  }

  get trackedSignals(): number {
    return this.entries.size;
  }

  report(signal: CompatSignal | undefined): void {
    if (!signal) return;
    try {
      const key = `${signal.code}|${signal.probe}`;
      const now = this.now();
      const prev = this.entries.get(key);
      if (prev) {
        const delta = now - prev.lastAt;
        if (delta >= 0 && delta < this.cooldownMs) {
          prev.suppressed += 1;
          return;
        }
      }
      const suppressed = prev?.suppressed ?? 0;
      if (!prev && this.entries.size >= this.maxKeys) {
        let oldestKey: string | undefined;
        let oldestAt = Infinity;
        for (const [k, v] of this.entries) {
          if (v.lastAt < oldestAt) {
            oldestAt = v.lastAt;
            oldestKey = k;
          }
        }
        if (oldestKey !== undefined) this.entries.delete(oldestKey);
      }
      this.entries.set(key, { lastAt: now, suppressed: 0 });
      this.warn({ ...signal, suppressed });
    } catch {
      // Observation must never break an adapter call.
    }
  }
}
