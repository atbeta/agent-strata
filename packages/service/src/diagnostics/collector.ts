import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { renameSyncWithRetry } from "../fs-retry";
import { fingerprint } from "./fingerprint";
import { createRedactor } from "./redact";

export type ErrorSource =
  | "ui"
  | "service"
  | "shell"
  | `plugin:${string}`
  | `adapter:${string}`;

export type ErrorKind = "bug" | "env" | "expected";

export interface ErrorContext {
  route?: string;
  backend?: string;
  backendVersion?: string;
  plugin?: string;
  where?: string;
}

export interface ErrorRecord {
  fp: string;
  source: ErrorSource;
  kind: ErrorKind;
  code?: string;
  name: string;
  message: string;
  stack?: string;
  context?: ErrorContext;
  app: { version: string; os: string; build: "dev" | "release" };
  at: number;
  count?: number;
}

export interface AggregatedError {
  fp: string;
  kind: ErrorKind;
  source: ErrorSource;
  code?: string;
  count: number;
  first_at: number;
  last_at: number;
  sample: ErrorRecord;
}

export interface RecordInput {
  source: ErrorSource;
  error: unknown;
  kind?: ErrorKind;
  code?: string;
  context?: ErrorContext;
  at?: number;
}

export interface CollectorOptions {
  dir: string;
  version?: string;
  os?: string;
  build?: "dev" | "release";
  redact?: (text: string) => string;
  maxShardBytes?: number;
  maxShards?: number;
  throttleMs?: number;
}

export interface ErrorCollector {
  record(input: RecordInput): ErrorRecord | undefined;
  flush(): void;
  aggregate(opts?: {
    sinceMs?: number;
    kind?: ErrorKind | readonly ErrorKind[];
    source?: string;
    code?: string;
  }): AggregatedError[];
  ingestShellErrors(): number;
  expectedCount(): number;
  redact(text: string): string;
}

const DEFAULT_MAX_SHARD_BYTES = 1 * 1024 * 1024;
const DEFAULT_MAX_SHARDS = 3;
const DEFAULT_THROTTLE_MS = 60_000;
const MAX_STACK_LINES = 40;
const MAX_MESSAGE_LEN = 1000;

function extractError(err: unknown): { name: string; message: string; stack?: string; errCode?: string } {
  if (err instanceof Error) {
    const rawCode = (err as Error & { code?: unknown }).code;
    const errCode = typeof rawCode === "string" ? rawCode : undefined;
    return {
      name: err.name || "Error",
      message: err.message || err.name || "Error",
      stack: err.stack,
      errCode,
    };
  }
  if (err && typeof err === "object") {
    const obj = err as Record<string, unknown>;
    const name = typeof obj.name === "string" && obj.name ? obj.name : "Error";
    const message =
      typeof obj.message === "string" && obj.message
        ? obj.message
        : (() => {
            try {
              return JSON.stringify(err);
            } catch {
              return String(err);
            }
          })();
    const stack = typeof obj.stack === "string" ? obj.stack : undefined;
    const errCode = typeof obj.code === "string" ? obj.code : undefined;
    return { name, message, stack, errCode };
  }
  return { name: "Error", message: String(err) };
}

function trimStack(stack: string | undefined): string | undefined {
  if (!stack) return undefined;
  const lines = stack.split(/\r?\n/);
  if (lines.length <= MAX_STACK_LINES) return stack;
  return lines.slice(0, MAX_STACK_LINES).join("\n");
}

const ENV_CODE_PREFIXES = ["backend.", "disk.", "db.", "backup.", "network."];
const ENV_ERR_RE =
  /\b(ECONNREFUSED|ETIMEDOUT|EADDRINUSE|ENOSPC|EACCES|EPERM|ECONNRESET|ENOTFOUND|EPIPE|EHOSTUNREACH|timed out|connection refused|port .* in use|disk full|no space left)\b/i;

export function classifyError(input: {
  name: string;
  message: string;
  code?: string;
  errCode?: string;
  kind?: ErrorKind;
}): ErrorKind {
  if (input.kind) return input.kind;
  if (
    input.name === "AbortError" ||
    input.errCode === "ABORT_ERR" ||
    /\b(The operation was aborted|operation was aborted|user cancelled|request aborted)\b/i.test(
      input.message,
    )
  ) {
    return "expected";
  }
  if (
    input.name === "TimeoutError" ||
    (input.code && ENV_CODE_PREFIXES.some((p) => input.code!.startsWith(p))) ||
    (input.errCode && ENV_ERR_RE.test(input.errCode)) ||
    ENV_ERR_RE.test(input.message)
  ) {
    return "env";
  }
  return "bug";
}

function rotateShards(baseFile: string, maxBytes: number, maxShards: number): void {
  try {
    const stat = statSync(baseFile);
    if (stat.size < maxBytes) return;
    // Shift `.1 -> .2`, etc., keeping at most `maxShards` files total (base + .1 .. .(maxShards-1)).
    for (let i = maxShards - 1; i >= 1; i--) {
      const dst = `${baseFile}.${i}`;
      const src = i === 1 ? baseFile : `${baseFile}.${i - 1}`;
      if (!existsSync(src)) continue;
      try {
        if (existsSync(dst)) unlinkSync(dst);
      } catch {
        // ignore
      }
      try {
        renameSyncWithRetry(src, dst);
      } catch {
        // ignore
      }
    }
  } catch {
    // Missing file or stat failure — nothing to rotate.
  }
}

export function createErrorCollector(opts: CollectorOptions): ErrorCollector {
  const diagDir = join(opts.dir, "diagnostics");
  const baseFile = join(diagDir, "errors.jsonl");
  const shellFile = join(diagDir, "shell-errors.jsonl");
  const redact = opts.redact ?? createRedactor();
  const maxShardBytes = opts.maxShardBytes ?? DEFAULT_MAX_SHARD_BYTES;
  const maxShards = Math.max(1, opts.maxShards ?? DEFAULT_MAX_SHARDS);
  const throttleMs = opts.throttleMs ?? DEFAULT_THROTTLE_MS;
  const app = {
    version: opts.version ?? process.env.STRATA_APP_VERSION ?? "unknown",
    os: opts.os ?? `${process.platform}-${process.arch}`,
    build:
      opts.build ??
      (process.env.STRATA_BUILD === "release" ||
      process.execPath.includes("strata-service")
        ? "release"
        : "dev"),
  } as const;

  let expectedTotal = 0;
  /** Per-fingerprint throttle window: tracks last disk write & coalesced records not yet flushed. */
  const throttled = new Map<
    string,
    { lastWriteAt: number; pendingCount: number; lastRecord?: ErrorRecord }
  >();

  const writeRecord = (record: ErrorRecord) => {
    try {
      mkdirSync(dirname(baseFile), { recursive: true });
      rotateShards(baseFile, maxShardBytes, maxShards);
      appendFileSync(baseFile, `${JSON.stringify(record)}\n`, "utf8");
    } catch (err) {
      // Never throw out of the collector.
      try {
        console.error("diagnostics collector write failed:", err);
      } catch {
        // ignore
      }
    }
  };

  const flush = () => {
    for (const [fp, entry] of throttled) {
      if (entry.pendingCount > 0 && entry.lastRecord) {
        writeRecord({ ...entry.lastRecord, count: entry.pendingCount });
        entry.pendingCount = 0;
        entry.lastWriteAt = entry.lastRecord.at;
        entry.lastRecord = undefined;
      }
      if (Date.now() - entry.lastWriteAt > throttleMs * 5 && entry.pendingCount === 0) {
        throttled.delete(fp);
      }
    }
  };

  const record = (input: RecordInput): ErrorRecord | undefined => {
    try {
      const extracted = extractError(input.error);
      const kind = classifyError({
        name: extracted.name,
        message: extracted.message,
        code: input.code,
        errCode: extracted.errCode,
        kind: input.kind,
      });
      if (kind === "expected") {
        expectedTotal += 1;
        return undefined;
      }

      const message = redact(extracted.message).slice(0, MAX_MESSAGE_LEN);
      const stack = extracted.stack ? redact(trimStack(extracted.stack)!) : undefined;
      const context: ErrorContext | undefined = input.context
        ? {
            ...(input.context.route ? { route: redact(input.context.route) } : {}),
            ...(input.context.backend ? { backend: input.context.backend } : {}),
            ...(input.context.backendVersion ? { backendVersion: input.context.backendVersion } : {}),
            ...(input.context.plugin ? { plugin: input.context.plugin } : {}),
            ...(input.context.where ? { where: redact(input.context.where) } : {}),
          }
        : undefined;
      const fp = fingerprint({ source: input.source, name: extracted.name, message, stack });
      const at = input.at ?? Date.now();
      const rec: ErrorRecord = {
        fp,
        source: input.source,
        kind,
        ...(input.code ? { code: input.code } : {}),
        name: extracted.name,
        message,
        ...(stack ? { stack } : {}),
        ...(context && Object.keys(context).length > 0 ? { context } : {}),
        app: { ...app },
        at,
      };

      const state = throttled.get(fp);
      if (state && throttleMs > 0 && at - state.lastWriteAt < throttleMs) {
        state.pendingCount += 1;
        state.lastRecord = rec;
        return rec;
      }

      const coalesced = (state?.pendingCount ?? 0) + 1;
      const toWrite = coalesced > 1 ? { ...rec, count: coalesced } : rec;
      writeRecord(toWrite);
      throttled.set(fp, { lastWriteAt: at, pendingCount: 0 });
      return toWrite;
    } catch (err) {
      try {
        console.error("diagnostics collector record failed:", err);
      } catch {
        // ignore
      }
      return undefined;
    }
  };

  const readAllRecords = (): ErrorRecord[] => {
    flush();
    const shards: string[] = [];
    for (let i = maxShards - 1; i >= 1; i--) {
      shards.push(`${baseFile}.${i}`);
    }
    shards.push(baseFile);

    const out: ErrorRecord[] = [];
    for (const file of shards) {
      let raw: string;
      try {
        raw = readFileSync(file, "utf8");
      } catch {
        continue;
      }
      for (const line of raw.split(/\r?\n/)) {
        if (!line.trim()) continue;
        try {
          const parsed = JSON.parse(line) as ErrorRecord;
          if (parsed && typeof parsed.fp === "string" && typeof parsed.at === "number") {
            out.push(parsed);
          }
        } catch {
          // Ignore malformed line (e.g. partial write during a crash).
        }
      }
    }
    return out;
  };

  const aggregate: ErrorCollector["aggregate"] = (filter = {}) => {
    const records = readAllRecords();
    const allowedKinds = filter.kind
      ? new Set(Array.isArray(filter.kind) ? filter.kind : [filter.kind])
      : undefined;

    const map = new Map<string, AggregatedError>();
    for (const rec of records) {
      if (filter.sinceMs !== undefined && rec.at < filter.sinceMs) continue;
      if (allowedKinds && !allowedKinds.has(rec.kind)) continue;
      if (filter.source && rec.source !== filter.source) continue;
      if (filter.code && rec.code !== filter.code) continue;

      const inc = typeof rec.count === "number" && rec.count > 0 ? rec.count : 1;
      const existing = map.get(rec.fp);
      if (!existing) {
        map.set(rec.fp, {
          fp: rec.fp,
          kind: rec.kind,
          source: rec.source,
          ...(rec.code ? { code: rec.code } : {}),
          count: inc,
          first_at: rec.at,
          last_at: rec.at,
          sample: rec,
        });
      } else {
        existing.count += inc;
        if (rec.at < existing.first_at) existing.first_at = rec.at;
        if (rec.at >= existing.last_at) {
          existing.last_at = rec.at;
          existing.sample = rec;
          if (rec.code) existing.code = rec.code;
        }
      }
    }

    return [...map.values()].sort((a, b) => b.last_at - a.last_at);
  };

  const ingestShellErrors = (): number => {
    let count = 0;
    try {
      if (existsSync(shellFile)) {
        const raw = readFileSync(shellFile, "utf8");
        try {
          unlinkSync(shellFile);
        } catch {
          // ignore
        }
        for (const line of raw.split(/\r?\n/)) {
          if (!line.trim()) continue;
          try {
            const parsed = JSON.parse(line) as {
              code?: string;
              message?: string;
              kind?: ErrorKind;
              at?: number;
            };
            record({
              source: "shell",
              error: new Error(parsed.message ?? parsed.code ?? "shell error"),
              code: parsed.code,
              kind: parsed.kind,
              at: typeof parsed.at === "number" ? parsed.at : undefined,
            });
            count += 1;
          } catch {
            // skip bad line
          }
        }
      }
    } catch {
      // ignore
    }
    return count;
  };

  return {
    record,
    flush,
    aggregate,
    ingestShellErrors,
    expectedCount: () => expectedTotal,
    redact,
  };
}
