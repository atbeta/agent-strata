import { describe, expect, test } from "bun:test";
import { homedir } from "node:os";
import {
  BrowserError,
  batchStepProblem,
  dialogIn,
  editingCommandForChord,
  expectationIn,
  failureHintFor,
  formatNetworkRequestOutput,
  formatSnapshotOutput,
  isLoopbackHostHeader,
  isLoopbackPeer,
  isRetryableError,
  parseProtectedOrigins,
  redactLocalPath,
  type BrowserGrant,
} from "../src/bridge-types";

const sampleGrant: BrowserGrant = {
  id: "p1",
  clientId: "c1",
  tabId: 10,
  origin: "https://example.com",
  url: "https://example.com/app",
  title: "Example App",
  createdBy: "user",
  createdAt: 1,
  lastUsedAt: 1,
  status: "active",
};

describe("bridge-types pure helpers", () => {
  test("editingCommandForChord maps standard Ctrl/Cmd editing chords and rejects ambiguous combos", () => {
    expect(editingCommandForChord("Cmd+A")).toBe("selectAll");
    expect(editingCommandForChord("ctrl+c")).toBe("copy");
    expect(editingCommandForChord("Control+Shift+Z")).toBe("redo");
    expect(editingCommandForChord("Meta+z")).toBe("undo");
    expect(editingCommandForChord("Ctrl+Meta+C")).toBeUndefined();
    expect(editingCommandForChord("Alt+A")).toBeUndefined();
    expect(editingCommandForChord("Shift+A")).toBeUndefined();
    expect(editingCommandForChord("Enter")).toBeUndefined();
  });

  test("batchStepProblem validates required arguments per batchable tool", () => {
    expect(batchStepProblem("click_element", {})).toContain("needs a target");
    expect(batchStepProblem("click_element", { ref: "e1" })).toBeUndefined();
    expect(batchStepProblem("click_element", { position: { x: 1, y: 2 } })).toBeUndefined();
    expect(batchStepProblem("fill_element", { selector: "#a" })).toContain("needs either fields");
    expect(batchStepProblem("fill_element", { selector: "#a", text: "hi" })).toBeUndefined();
    expect(batchStepProblem("fill_element", { fields: [{ selector: "#a", value: "hi" }] })).toBeUndefined();
    expect(batchStepProblem("insert_html", { ref: "e1" })).toContain("html");
    expect(batchStepProblem("press_key", {})).toContain("key or text");
    expect(batchStepProblem("press_key", { key: "Enter" })).toBeUndefined();
  });

  test("parseProtectedOrigins accepts exact http(s) origins and rejects paths or non-http", () => {
    const origins = parseProtectedOrigins("https://bank.example.com,\nhttp://localhost:3000/");
    expect([...origins]).toEqual(["https://bank.example.com", "http://localhost:3000"]);
    expect(() => parseProtectedOrigins("https://bank.example.com/login")).toThrow("exact http(s) origins");
    expect(() => parseProtectedOrigins("file:///etc/passwd")).toThrow("exact http(s) origins");
  });

  test("redactLocalPath replaces home directory prefixes across platforms", () => {
    const home = homedir().replace(/\\/g, "/").replace(/\/+$/, "");
    expect(redactLocalPath(`${home}/Downloads/report.pdf`)).toBe("~/Downloads/report.pdf");
    expect(redactLocalPath("/Users/alice/Downloads/a.csv")).toBe("~/Downloads/a.csv");
    expect(redactLocalPath("C:\\Users\\bob\\file.txt")).toBe("~/file.txt");
    expect(redactLocalPath("/tmp/public.txt")).toBe("/tmp/public.txt");
  });

  test("loopback host and peer checks accept IPv4/IPv6 loopback only", () => {
    expect(isLoopbackHostHeader("127.0.0.1:7700")).toBe(true);
    expect(isLoopbackHostHeader("localhost:7700")).toBe(true);
    expect(isLoopbackHostHeader("[::1]:7700")).toBe(true);
    expect(isLoopbackHostHeader("example.com")).toBe(false);
    expect(isLoopbackPeer("::ffff:127.0.0.1")).toBe(true);
    expect(isLoopbackPeer("192.168.1.10")).toBe(false);
  });

  test("isRetryableError and failureHintFor distinguish sent writes from read failures", () => {
    const sentWrite = new BrowserError("Timed out", "timeout", 504, true);
    expect(isRetryableError("click_element", sentWrite)).toBe(false);
    expect(failureHintFor("click_element", sentWrite, false)).toContain("Do not retry automatically");

    const unsentDisconnect = new BrowserError("Disconnected", "not_connected", 503, false);
    expect(isRetryableError("click_element", unsentDisconnect)).toBe(true);

    const readTimeout = new BrowserError("Timed out", "timeout", 504, false);
    expect(isRetryableError("snapshot_page", readTimeout)).toBe(true);

    const staleRef = new BrowserError("Stale", "stale_ref", 400, false);
    expect(failureHintFor("click_element", staleRef, false)).toContain("browser_snapshot_page");
  });

  test("expectationIn and dialogIn validate structured tool options", () => {
    const exp = expectationIn({
      selector: "#done",
      state: "visible",
      response: { url: "https://example.com/api/*", method: "post", status: 201 },
      timeout_ms: 8000,
    });
    expect(exp.timeoutMs).toBe(8000);
    expect(exp.wait).toEqual({ selector: "#done", state: "visible" });
    expect(exp.response).toEqual({ url: "https://example.com/api/*", method: "POST", status: 201 });
    expect(() => expectationIn({ state: "visible" })).toThrow("state requires selector");
    expect(() => dialogIn({ dialog: { action: "dismiss", prompt_text: "x" } })).toThrow("dialog.action accept");
  });

  test("formatSnapshotOutput renders pagination hints and throttling warnings", () => {
    const text = formatSnapshotOutput(
      sampleGrant,
      {
        doc: "d1",
        url: sampleGrant.url,
        title: sampleGrant.title,
        offset: 0,
        total: 3,
        more: true,
        visibilityState: "hidden",
        elements: [{ ref: "e1", role: "button", name: "Submit", disabled: false }],
      },
      "#main",
      ["Submit"],
    );
    expect(text).toContain('Interactive elements in "#main" matching "Submit" (1 shown of 3):');
    expect(text).toContain('[e1] button "Submit"');
    expect(text).toContain("offset=1");
    expect(text).toContain("document.visibilityState=hidden");
  });

  test("formatNetworkRequestOutput formats headers, bodies, and binary responses", () => {
    const text = formatNetworkRequestOutput(
      sampleGrant,
      {
        seq: 7,
        method: "POST",
        url: "https://example.com/api/items",
        status: 200,
        statusText: "OK",
        durationMs: 42.4,
        type: "Fetch",
        mimeType: "application/json",
        requestHeaders: { "content-type": "application/json" },
        requestBody: '{"a":1}',
        responseHeaders: { "x-req-id": "r1" },
        responseBodyEncoding: "base64",
        responseBodyBytes: 128,
      },
      1000,
    );
    expect(text).toContain("Page p1: request #7");
    expect(text).toContain("POST https://example.com/api/items → 200 OK · 42 ms [Fetch] · application/json");
    expect(text).toContain("Request body (7 chars):");
    expect(text).toContain("Response body: binary, 128 bytes (not shown)");
  });
});
