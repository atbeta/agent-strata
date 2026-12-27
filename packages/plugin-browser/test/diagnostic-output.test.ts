import { expect, test } from "bun:test";
import { formatConsoleMessages, formatNetworkSummary } from "../src/diagnostic-output";

test("console output keeps the cursor and child frame, and flattens multiline text", () => {
  const entries = [
    { seq: 7, level: "info", frame: "f0", text: "first\n   line" },
    { seq: 9, level: "warn", frame: "f2", text: "second" },
  ];
  expect(formatConsoleMessages("p1", { entries }, [])).toBe(
    "Console for page p1 (2):\n#7 [info] first line\n#9 [warn f2] second",
  );
  expect(formatConsoleMessages("p1", {}, ["error", "info"])).toContain("at level error/info");
});

test("only captured requests have detail numbers and both sections redact URLs", () => {
  const url = "https://example.org/item?hidden=1#secret";
  const output = formatNetworkSummary("p2", {
    entries: [
      { seq: 12, method: "POST", url, status: 400, durationMs: 2.7, frame: "f1", type: "Fetch" },
      { seq: 13, url, failed: "timeout" },
      { seq: 14, url },
    ],
    preAttach: [{ url, status: 200, durationMs: 0, type: "Document" }],
  });
  expect(output).toContain("#12 POST https://example.org/item → 400, 3 ms [Fetch] (f1)");
  expect(output).toContain("#13 GET https://example.org/item → failed: timeout");
  expect(output).toContain("#14 GET https://example.org/item → pending");
  expect(output).toEndWith("\nhttps://example.org/item → 200, 0 ms [Document]");
  expect(output).not.toContain("hidden");
  expect(output).not.toContain("secret");
});
