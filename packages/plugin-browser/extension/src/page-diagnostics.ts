// Read-only queries over the extension's bounded buffers. CDP and tab access
// stay in the service worker so these rules can run without Chrome.
export interface ConsoleEntry {
  seq: number;
  level: string;
  text: string;
  frame?: string;
}

export interface NetworkEntry {
  seq: number;
  requestId: string;
  sessionId?: string;
  frame?: string;
  method: string;
  url: string;
  status?: number;
  statusText?: string;
  type?: string;
  mimeType?: string;
  startedAt: number;
  durationMs?: number;
  failed?: string;
  requestHeaders?: Record<string, string>;
  responseHeaders?: Record<string, string>;
  postData?: string;
  postDataTruncated?: boolean;
  hasPostData?: boolean;
}

function consoleGroup(level: string): string {
  switch (level.toLowerCase()) {
    case "error":
    case "assert":
      return "error";
    case "warning":
    case "warn":
      return "warning";
    case "info":
      return "info";
    case "debug":
    case "verbose":
    case "trace":
      return "debug";
    default:
      return "log";
  }
}

export function consoleMessages(records: readonly ConsoleEntry[], params: Record<string, unknown>) {
  const limit = Math.min(200, Math.max(1, typeof params.limit === "number" ? Math.floor(params.limit) : 50));
  const after = typeof params.after === "number" ? params.after : 0;
  const rawLevels = Array.isArray(params.level)
    ? params.level
    : typeof params.level === "string"
      ? [params.level]
      : [];
  const wanted = new Set(
    rawLevels.filter((value): value is string => typeof value === "string").map((value) => value.toLowerCase()),
  );
  return records
    .filter((entry) => entry.seq > after && (!wanted.size || wanted.has(consoleGroup(entry.level))))
    .slice(-limit);
}

// Only the summary fields may cross this boundary. Headers and bodies are
// available through the separate request-detail path.
export function networkSummary(records: readonly NetworkEntry[], params: Record<string, unknown>) {
  const limit = Math.min(100, Math.max(1, typeof params.limit === "number" ? Math.floor(params.limit) : 30));
  const failedOnly = params.failed_only === true;
  const entries = records
    .filter((entry) => !failedOnly || entry.failed !== undefined || (entry.status ?? 0) >= 400)
    .slice(-limit)
    .map((entry) => ({
      seq: entry.seq,
      method: entry.method,
      url: entry.url,
      ...(entry.frame ? { frame: entry.frame } : {}),
      ...(entry.status !== undefined ? { status: entry.status } : {}),
      ...(entry.type !== undefined ? { type: entry.type } : {}),
      ...(entry.durationMs !== undefined ? { durationMs: entry.durationMs } : {}),
      ...(entry.failed !== undefined ? { failed: entry.failed } : {}),
    }));
  const hasDocument = records.some((entry) => entry.type === "Document");
  return { entries, hasDocument, failedOnly, limit };
}
