import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { inflateRawSync } from "node:zlib";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRedactor, redactValue } from "../src/diagnostics/redact";
import { fingerprint, firstAppFrame, normalizeMessage } from "../src/diagnostics/fingerprint";
import { classifyError, createErrorCollector } from "../src/diagnostics/collector";
import { SCHEMA_VERSION } from "@agent-strata/store";
import { startService } from "../src/index";
import { summarizeBrowserState } from "../src/diagnostics/bundle";

/** Minimal ZIP reader for test assertions (parses local headers created by makeZip). */
function readZipEntries(buf: Buffer): Map<string, string> {
  const entries = new Map<string, string>();
  let offset = 0;
  while (offset + 30 <= buf.length && buf.readUInt32LE(offset) === 0x04034b50) {
    const compSize = buf.readUInt32LE(offset + 18);
    const nameLen = buf.readUInt16LE(offset + 26);
    const extraLen = buf.readUInt16LE(offset + 28);
    const name = buf.subarray(offset + 30, offset + 30 + nameLen).toString("utf8");
    const dataStart = offset + 30 + nameLen + extraLen;
    const compressed = buf.subarray(dataStart, dataStart + compSize);
    entries.set(name, inflateRawSync(compressed).toString("utf8"));
    offset = dataStart + compSize;
  }
  return entries;
}

describe("diagnostics redact", () => {
  const redact = createRedactor({
    homeDir: "/Users/alice",
    literals: ["super-secret-api-token-12345"],
  });

  test("redacts home dir, literals, headers, query secrets, basic auth URLs, and API keys", () => {
    expect(redact("open /Users/alice/.agent-strata/events.db")).toBe("open ~/.agent-strata/events.db");
    expect(redact("header super-secret-api-token-12345 leaked")).toBe("header [REDACTED] leaked");
    expect(redact("Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.abc")).toBe("Authorization: Bearer [REDACTED]");
    expect(redact("http://opencode:my-pass-99@127.0.0.1:4096/event")).toBe("http://[REDACTED]@127.0.0.1:4096/event");
    expect(redact("url?token=abc123&password=xyz")).toBe("url?token=[REDACTED]&password=[REDACTED]");
    expect(redact("key sk-proj1234567890abcdef123456")).toBe("key [REDACTED_KEY]");
    expect(redact("failed with Bearer eyJhbGciOiJIUzI1NiJ9.payload")).toBe("failed with Bearer [REDACTED]");
    expect(redact('{"clientSecret":"shh","accessKey":"AKIA1234"}')).toBe(
      '{"clientSecret":"[REDACTED]","accessKey":"[REDACTED]"}',
    );
    expect(redact("githubToken: ghp_abcdef123456 maxToken: 4096")).toBe("githubToken: [REDACTED] maxToken: 4096");
    const redactedObj = redactValue(
      {
        clientSecret: "s1",
        accessKey: "k1",
        privateKey: "p1",
        credential: "c1",
        authToken: "t1",
        githubToken: "ghp_abcdef123456",
        stripeToken: "sk_live_123",
        inputTokens: 1234,
        outputTokens: 567,
        tokens: 1801,
        safe: "ok",
      },
      redact,
    );
    expect(redactedObj).toEqual({
      clientSecret: "[REDACTED]",
      accessKey: "[REDACTED]",
      privateKey: "[REDACTED]",
      credential: "[REDACTED]",
      authToken: "[REDACTED]",
      githubToken: "[REDACTED]",
      stripeToken: "[REDACTED]",
      inputTokens: 1234,
      outputTokens: 567,
      tokens: 1801,
      safe: "ok",
    });

    // Double redaction must be idempotent (never produce `[REDACTED]]`) and keep token counters intact.
    const once = redact(JSON.stringify(redactedObj));
    expect(once).not.toContain("[REDACTED]]");
    expect(once).toContain('"inputTokens":1234');
    expect(once).toContain('"outputTokens":567');
    expect(redact(once)).toBe(once);
  });

  test("leaves ordinary diagnostic text untouched", () => {
    const plain = "route GET /sessions took 12ms (status 200)";
    expect(redact(plain)).toBe(plain);
  });
});

describe("diagnostics fingerprint", () => {
  test("normalises ephemeral ports, session IDs, UUIDs, and paths to one fingerprint", () => {
    const a = fingerprint({
      source: "adapter:opencode",
      name: "Error",
      message: "reconnect http://127.0.0.1:64071 failed: session ses_abc123 not found",
      stack: "Error: boom\n    at connect (/Users/alice/agent-strata/packages/service/src/index.ts:110:5)",
    });
    const b = fingerprint({
      source: "adapter:opencode",
      name: "Error",
      message: "reconnect http://127.0.0.1:59869 failed: session ses_xyz999 not found",
      stack: "Error: boom\n    at connect (/Users/bob/agent-strata/packages/service/src/index.ts:110:5)",
    });
    expect(a).toBe(b);
    expect(normalizeMessage("http://localhost:4096 failed")).toBe("http://<host>:<port> failed");
    expect(firstAppFrame("Error\n    at internal (node:internal/foo:1:1)\n    at run (/repo/packages/service/src/a.ts:10:2)")).toBe(
      "packages/service/src/a.ts:10:2",
    );
    expect(firstAppFrame("Error\n    at run (/$bunfs/root/worker.js:42:7)")).toBe("worker.js:42:7");
    expect(firstAppFrame("Error\n    at run (B:\\~BUN\\root\\worker.js:42:7)")).toBe("worker.js:42:7");
    expect(firstAppFrame("Error\n    at run (file:///B:/~BUN/root/sub/worker.js:42:7)")).toBe("sub/worker.js:42:7");
  });
});

describe("diagnostics collector", () => {
  test("classifies expected, env, and bug errors accurately", () => {
    expect(classifyError({ name: "AbortError", message: "The operation was aborted." })).toBe("expected");
    expect(classifyError({ name: "Error", message: "connect ECONNREFUSED 127.0.0.1:4096" })).toBe("env");
    expect(classifyError({ name: "Error", message: "disk space", code: "disk.low" })).toBe("env");
    expect(classifyError({ name: "TypeError", message: "Cannot read properties of undefined" })).toBe("bug");
    expect(classifyError({ name: "ZodError", message: "too_small", code: "schema.drift" })).toBe("bug");
  });

  test("suppresses expected errors, throttles duplicates, rotates shards, and ingests shell errors", () => {
    const dir = mkdtempSync(join(tmpdir(), "strata-col-"));
    try {
      const col = createErrorCollector({ dir, maxShardBytes: 512, maxShards: 3, throttleMs: 60_000 });
      expect(col.record({ source: "service", error: new DOMException("The operation was aborted.", "AbortError") })).toBeUndefined();
      expect(col.expectedCount()).toBe(1);

      const t0 = 1_700_000_000_000;
      for (let i = 0; i < 3; i++) {
        col.record({ source: "service", error: new TypeError("boom"), at: t0 + i * 1_000 });
      }

      const agg = col.aggregate({ kind: "bug" });
      expect(agg).toHaveLength(1);
      expect(agg[0]!.count).toBe(3);

      // Shell error ingestion
      const shellFile = join(dir, "diagnostics", "shell-errors.jsonl");
      mkdirSync(join(dir, "diagnostics"), { recursive: true });
      writeFileSync(
        shellFile,
        `${JSON.stringify({ code: "shell.sidecar_exit", message: "sidecar exited with 1", kind: "env", at: t0 + 5_000 })}\n`,
      );
      expect(col.ingestShellErrors()).toBe(1);
      expect(existsSync(shellFile)).toBe(false);
      expect(col.aggregate({ source: "shell" })).toHaveLength(1);

      // Force rotation with distinct errors
      for (let i = 0; i < 10; i++) {
        col.record({ source: "service", error: new Error(`distinct failure ${"x".repeat(80)} #${i}`), at: t0 + 10_000 + i });
      }
      expect(existsSync(join(dir, "diagnostics", "errors.jsonl.1"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("diagnostics HTTP routes & bundle", () => {
  test("POST/GET /diagnostics/errors and POST/GET /diagnostics/bundle work and redact secrets", async () => {
    const dir = mkdtempSync(join(tmpdir(), "strata-diag-http-"));
    const db = join(dir, "events.db");
    const secret = "tok_very_secret_value_99999";
    const home = process.env.HOME ?? process.env.USERPROFILE ?? "/Users/test";
    writeFileSync(
      join(dir, "service.log"),
      `2026-12-20 12:00:00 | token=${secret} path=${home}/secret-project\n`,
    );
    writeFileSync(
      join(dir, "connections.json"),
      JSON.stringify([{ baseUrl: "http://opencode:hunter2@127.0.0.1:4096", password: "my-db-password" }]),
    );

    const svc = startService({ db, port: 0, desktopDir: dir, apiToken: secret });
    const base = `http://127.0.0.1:${svc.port}`;
    const auth = { authorization: `Bearer ${secret}`, "content-type": "application/json" };

    try {
      // Submit a UI error
      const postRes = await fetch(`${base}/diagnostics/errors`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({
          name: "TypeError",
          message: `failed reading ${home}/file with ${secret}`,
          where: "sidebar",
        }),
      });
      expect(postRes.status).toBe(200);
      expect(await postRes.json()).toEqual({ ok: true, recorded: 1 });

      // Query aggregated errors
      const listRes = await fetch(`${base}/diagnostics/errors?since=24h&kind=bug`, { headers: auth });
      expect(listRes.status).toBe(200);
      const listBody = (await listRes.json()) as { errors: { source: string; sample: { message: string } }[] };
      expect(listBody.errors).toHaveLength(1);
      expect(listBody.errors[0]!.source).toBe("ui");
      expect(listBody.errors[0]!.sample.message).not.toContain(secret);
      expect(listBody.errors[0]!.sample.message).not.toContain(home);

      // Generate bundle
      const bundleRes = await fetch(`${base}/diagnostics/bundle`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ ui_errors: [{ message: `ui leak ${secret}` }] }),
      });
      expect(bundleRes.status).toBe(200);
      const bundle = (await bundleRes.json()) as { name: string; path: string };
      expect(bundle.name.endsWith(".zip")).toBe(true);
      expect(existsSync(bundle.path)).toBe(true);

      // Download bundle via GET
      const dlRes = await fetch(`${base}/diagnostics/bundle/${encodeURIComponent(bundle.name)}`, {
        headers: auth,
      });
      expect(dlRes.status).toBe(200);
      expect(dlRes.headers.get("content-type")).toBe("application/zip");
      const zipBuf = Buffer.from(await dlRes.arrayBuffer());
      const entries = readZipEntries(zipBuf);

      for (const expected of [
        "summary.txt",
        "errors.json",
        "ui-errors.json",
        "service.log.tail",
        "housekeeping.json",
        "db.json",
        "plugins.json",
        "connections.json",
      ]) {
        expect(entries.has(expected)).toBe(true);
      }

      // Verify zero leakage across every entry
      for (const [name, content] of entries) {
        expect(content, `${name} leaked apiToken`).not.toContain(secret);
        expect(content, `${name} leaked basic auth password`).not.toContain("hunter2");
        expect(content, `${name} leaked connection password`).not.toContain("my-db-password");
        if (home.length > 1) {
          expect(content, `${name} leaked HOME`).not.toContain(home);
        }
      }

      // Reject path traversal on bundle download
      const bad = await fetch(`${base}/diagnostics/bundle/..%2Fevents.db`, { headers: auth });
      expect(bad.status).toBe(400);

      // Verify disk copy matches downloaded copy
      expect(readFileSync(bundle.path).equals(zipBuf)).toBe(true);
    } finally {
      svc.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("route 500 logs to console.error and records into the collector", async () => {
    const dir = mkdtempSync(join(tmpdir(), "strata-route500-"));
    const db = join(dir, "events.db");
    const svc = startService({ db, port: 0, desktopDir: dir });
    const base = `http://127.0.0.1:${svc.port}`;
    const logged: unknown[][] = [];
    const origError = console.error;
    console.error = (...args: unknown[]) => {
      logged.push(args);
    };
    try {
      // Closing the store makes /sessions throw inside route(), hitting the 500 catch.
      svc.store.close();
      const res = await fetch(`${base}/sessions`);
      expect(res.status).toBe(500);
      expect(logged.some((args) => String(args[0] ?? "").includes("route GET /sessions failed:"))).toBe(true);

      const errList = (await fetch(`${base}/diagnostics/errors?kind=bug`).then((r) => r.json())) as {
        errors: { source: string; sample: { context?: { route?: string } } }[];
      };
      expect(errList.errors.some((e) => e.source === "service" && e.sample.context?.route === "GET /sessions")).toBe(true);
    } finally {
      console.error = origError;
      svc.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("diagnostic bundle Chrome summary, preview and extended redaction", () => {
  test("summarizeBrowserState keeps only safe scalars and drops pairingCode, tab URLs and client credentials", () => {
    const summary = summarizeBrowserState({
      paired: true,
      connected: true,
      accessMode: "shared",
      pairingCode: { code: "PAIR-CODE-SECRET", expiresAt: Date.now() + 10000 },
      clients: [
        { id: "cred-1", extensionVersion: "1.6.2", connected: true },
        { id: "cred-2", extensionVersion: "1.6.2", connected: false },
      ],
      tabs: [{ title: "Secret internal dashboard", url: "https://internal.secret.example/board?token=abc" }],
      grants: [{ origin: "https://internal.secret.example", url: "https://internal.secret.example/board" }],
    });
    const json = JSON.stringify(summary);
    expect(json).not.toContain("PAIR-CODE-SECRET");
    expect(json).not.toContain("internal.secret.example");
    expect(json).not.toContain("cred-1");
    expect(json).not.toContain("Secret internal dashboard");
    expect(summary).toMatchObject({
      pluginRunning: true,
      paired: true,
      connected: true,
      accessMode: "shared",
      pairedClients: 2,
      connectedClients: 1,
      extensionVersions: ["1.6.2"],
      activeGrants: 1,
    });
  });

  test("redactor catches standalone GitHub/Slack/AWS token shapes without touching git SHAs", () => {
    const redact = createRedactor({ homeDir: "/Users/alice" });
    const sha = "a".repeat(40);
    const text = `ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ123456 github_pat_ABCDEFGHIJKLMNOPQRSTUV_123456 xoxb-1234567890-abcdefghijk AKIAIOSFODNN7EXAMPLE sha=${sha} short=ghp_123`;
    const out = redact(text);
    expect(out).not.toContain("ghp_ABC");
    expect(out).not.toContain("github_pat_ABC");
    expect(out).not.toContain("xoxb-");
    expect(out).not.toContain("AKIAIOSFODNN7EXAMPLE");
    expect(out).toContain(`sha=${sha}`);
    expect(out).toContain("short=ghp_123");
  });

  test("preview returns file list and summary without writing a zip, and real export has the same entries", async () => {
    const dir = mkdtempSync(join(tmpdir(), "strata-preview-"));
    const secret = "preview-secret-token-123456";
    writeFileSync(join(dir, "service.log"), `token=${secret}\n`);
    writeFileSync(
      join(dir, "opencode-runtime.json"),
      JSON.stringify({ source: "path", bin: "/usr/local/bin/opencode", version: "1.18.20", checked_at: 1_700_000_000 }),
    );
    const svc = startService({ db: join(dir, "events.db"), port: 0, desktopDir: dir, apiToken: secret });
    const base = `http://127.0.0.1:${svc.port}`;
    const auth = { authorization: `Bearer ${secret}`, "content-type": "application/json" };
    try {
      const previewRes = await fetch(`${base}/diagnostics/bundle`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ preview: true, ui_errors: [] }),
      });
      expect(previewRes.status).toBe(200);
      const preview = (await previewRes.json()) as {
        files: { name: string; bytes: number }[];
        summaryText: string;
      };
      expect(preview.files.length).toBeGreaterThanOrEqual(8);
      expect(preview.summaryText).toContain("Agent Strata");
      expect(preview.summaryText).toContain("compatibility: outdated (baseline >= 1.18.29)");
      expect(preview.summaryText).not.toContain(secret);
      const reportsDir = join(dir, "diagnostics", "reports");
      const zipsBefore = existsSync(reportsDir)
        ? readdirSync(reportsDir).filter((name) => name.endsWith(".zip"))
        : [];
      expect(zipsBefore).toEqual([]);

      const realRes = await fetch(`${base}/diagnostics/bundle`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ ui_errors: [] }),
      });
      expect(realRes.status).toBe(200);
      const bundle = (await realRes.json()) as { name: string };
      const dl = await fetch(`${base}/diagnostics/bundle/${encodeURIComponent(bundle.name)}`, { headers: auth });
      const zipEntries = readZipEntries(Buffer.from(await dl.arrayBuffer()));
      expect([...zipEntries.keys()]).toEqual(preview.files.map((f) => f.name));

      const chromeJson = JSON.parse(zipEntries.get("chrome-extension.json")!) as { pluginRunning?: boolean };
      expect(typeof chromeJson.pluginRunning).toBe("boolean");
      const dbJson = JSON.parse(zipEntries.get("db.json")!) as { schema: { version: number } };
      expect(dbJson.schema.version).toBe(SCHEMA_VERSION);
    } finally {
      svc.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
