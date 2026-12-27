import { expect, test } from "bun:test";
import { consoleMessages, networkSummary, type NetworkEntry } from "../extension/src/page-diagnostics";

const logs = ["warn", "ASSERT", "trace", "verbose", "info", "warning", "table"].map((level, i) => ({
  seq: i + 1, level, text: "line",
}));

test("console filters group aliases, exclude the cursor and take the latest matches in order", () => {
  const seq = (params: Record<string, unknown>) => consoleMessages(logs, params).map((row) => row.seq);
  expect(seq({ level: "WARNING", after: 1 })).toEqual([6]);
  expect(seq({ level: ["error", "debug"] })).toEqual([2, 3, 4]);
  expect(seq({ level: ["warning", "debug"], limit: 2 })).toEqual([4, 6]);
  expect(seq({ level: "log" })).toEqual([7]);
  expect(seq({ after: 7 })).toEqual([]);
  expect(consoleMessages(logs, {})).toEqual(logs);
});

function request(seq: number, extra: Partial<NetworkEntry> = {}): NetworkEntry {
  return { seq, requestId: String(seq), method: "GET", url: "https://example.org/", startedAt: seq, ...extra };
}

test("failed requests include network failures and HTTP 400+, even when a newer request succeeded", () => {
  const records = [
    request(1, { type: "Document", status: 200 }),
    request(2, { status: 399 }),
    request(3, { status: 400 }),
    request(4, { failed: "timeout" }),
    request(5),
  ];
  const result = networkSummary(records, { failed_only: true, limit: 2 });
  expect(result.entries.map((entry) => entry.seq)).toEqual([3, 4]);
  // Pre-attach timings are only needed if the full buffer lacks a document.
  expect(result.hasDocument).toBe(true);
  expect(networkSummary(records.slice(1), {}).hasDocument).toBe(false);
});

test("network summaries omit private detail fields and preserve zero duration", () => {
  const record = request(42, {
    requestHeaders: { Authorization: "private" }, responseHeaders: { "Set-Cookie": "private" },
    postData: "private", sessionId: "internal", status: 201, durationMs: 0, type: "Fetch", frame: "f1",
  });
  expect(networkSummary([record], {}).entries).toEqual([
    { seq: 42, method: "GET", url: record.url, status: 201, durationMs: 0, type: "Fetch", frame: "f1" },
  ]);
});

test("console and network queries keep their separate defaults and caps", () => {
  const records = Array.from({ length: 250 }, (_, i) => request(i + 1));
  const lines = records.map(({ seq }) => ({ seq, level: "info", text: "" }));
  expect(consoleMessages(lines, {})).toHaveLength(50);
  expect(consoleMessages(lines, { limit: 999 })).toHaveLength(200);
  expect(networkSummary(records, {}).entries).toHaveLength(30);
  expect(networkSummary(records, { limit: 999 }).entries).toHaveLength(100);
  expect(networkSummary(records, { limit: 0 }).entries.map((r) => r.seq)).toEqual([250]);
});
