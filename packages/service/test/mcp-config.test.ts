import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  deleteMcpInFile,
  readMcpEntriesFromDir,
  resolveTargetConfigFile,
  upsertMcpInFile,
  validateMcpConfig,
} from "../src/mcp-config";
import { mcpManageRoute } from "../src/mcp-routes";
import { renameSyncWithRetry } from "../src/fs-retry";
import type { ConnectionRegistry } from "../src/connection-registry";

describe("mcp-config JSONC lossless editing", () => {
  test("upserts and deletes MCP entries inside opencode.jsonc while preserving all comments and sibling keys", () => {
    const dir = mkdtempSync(join(tmpdir(), "strata-mcp-jsonc-"));
    try {
      const file = join(dir, "opencode.jsonc");
      const original = [
        "{",
        "  // Top-level user comment",
        '  "theme": "dark",',
        "  // Existing MCP comment",
        '  "mcp": {',
        '    "existing": {',
        '      "type": "remote",',
        '      "url": "https://example.com/mcp",',
        '      "enabled": true',
        "    }",
        "  },",
        "  // Trailing plugin comment",
        '  "plugin": ["oh-my-opencode"]',
        "}",
        "",
      ].join("\n");
      writeFileSync(file, original, "utf8");

      expect(resolveTargetConfigFile(dir)).toBe(file);

      // Add a local MCP server with environment variables
      upsertMcpInFile(
        file,
        "local-tools",
        validateMcpConfig({
          type: "local",
          command: "npx -y @modelcontextprotocol/server-filesystem /tmp",
          environment: { NODE_ENV: "production" },
          enabled: true,
        }),
      );

      const afterAdd = readFileSync(file, "utf8");
      expect(afterAdd).toContain("// Top-level user comment");
      expect(afterAdd).toContain("// Existing MCP comment");
      expect(afterAdd).toContain("// Trailing plugin comment");
      expect(afterAdd).toContain('"oh-my-opencode"');

      const entries = readMcpEntriesFromDir(dir, "global");
      expect(entries.map((e) => e.name).sort()).toEqual(["existing", "local-tools"]);
      const added = entries.find((e) => e.name === "local-tools")!;
      expect(added.config).toEqual({
        type: "local",
        command: ["npx", "-y", "@modelcontextprotocol/server-filesystem", "/tmp"],
        environment: { NODE_ENV: "production" },
        enabled: true,
      });

      // Update enabled flag without losing comments
      upsertMcpInFile(file, "local-tools", { ...added.config, enabled: false });
      expect(readMcpEntriesFromDir(dir, "global").find((e) => e.name === "local-tools")?.config.enabled).toBe(false);

      // Delete the added entry and confirm original comments & sibling survive
      expect(deleteMcpInFile(file, "local-tools")).toBe(true);
      const afterDel = readFileSync(file, "utf8");
      expect(afterDel).toContain("// Top-level user comment");
      expect(afterDel).toContain("// Existing MCP comment");
      expect(afterDel).toContain("// Trailing plugin comment");
      expect(readMcpEntriesFromDir(dir, "global").map((e) => e.name)).toEqual(["existing"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("prefers opencode.jsonc over opencode.json when both exist in the same directory", () => {
    const dir = mkdtempSync(join(tmpdir(), "strata-mcp-both-"));
    try {
      writeFileSync(
        join(dir, "opencode.json"),
        JSON.stringify({ mcp: { a: { type: "remote", url: "https://a.example/v1" }, b: { type: "remote", url: "https://b.example/v1" } } }),
      );
      writeFileSync(
        join(dir, "opencode.jsonc"),
        `{\n  // override a\n  "mcp": { "a": { "type": "remote", "url": "https://a.example/v2" } }\n}\n`,
      );
      const entries = readMcpEntriesFromDir(dir, "global");
      const a = entries.find((e) => e.name === "a")!;
      const b = entries.find((e) => e.name === "b")!;
      expect(a.config.url).toBe("https://a.example/v2");
      expect(a.file.endsWith("opencode.jsonc")).toBe(true);
      expect(b.file.endsWith("opencode.json")).toBe(true);
      expect(resolveTargetConfigFile(dir).endsWith("opencode.jsonc")).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("reads config.json as the lowest-precedence MCP config file", () => {
    const dir = mkdtempSync(join(tmpdir(), "strata-mcp-config-json-"));
    try {
      writeFileSync(
        join(dir, "config.json"),
        JSON.stringify({
          mcp: {
            a: { type: "remote", url: "https://a.example/config" },
            c: { type: "remote", url: "https://c.example/config" },
          },
        }),
      );
      writeFileSync(
        join(dir, "opencode.json"),
        JSON.stringify({ mcp: { a: { type: "remote", url: "https://a.example/opencode" } } }),
      );
      const entries = readMcpEntriesFromDir(dir, "global");
      const a = entries.find((e) => e.name === "a")!;
      const c = entries.find((e) => e.name === "c")!;
      expect(a.config.url).toBe("https://a.example/opencode");
      expect(a.file.endsWith("opencode.json")).toBe(true);
      expect(c.config.url).toBe("https://c.example/config");
      expect(c.file.endsWith("config.json")).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("rejects invalid MCP names, URLs, and empty commands", () => {
    expect(() => validateMcpConfig({ type: "local", command: "" })).toThrow();
    expect(() => validateMcpConfig({ type: "remote", url: "ftp://bad.example" })).toThrow();
    expect(() =>
      upsertMcpInFile(join(tmpdir(), "never-written.json"), "../evil", {
        type: "remote",
        url: "https://ok.example",
        enabled: true,
      }),
    ).toThrow();
    expect(() =>
      upsertMcpInFile(join(tmpdir(), "never-written.json"), "__proto__", {
        type: "remote",
        url: "https://ok.example",
        enabled: true,
      }),
    ).toThrow();
  });
});

describe("mcpManageRoute HTTP endpoints", () => {
  test("lists, creates, deletes local MCP servers and rejects writes on remote connections", async () => {
    const configDir = mkdtempSync(join(tmpdir(), "strata-mcp-route-global-"));
    const workspaceDir = mkdtempSync(join(tmpdir(), "strata-mcp-route-ws-"));
    try {
      let reloadCount = 0;
      const disconnected: string[] = [];
      const liveStatuses: Record<string, { status: string }> = {
        runtimeOnly: { status: "connected" },
      };
      const localConn = {
        id: "local-1",
        name: "Local OpenCode",
        backend: "opencode",
        baseUrl: "http://127.0.0.1:4096",
        extension: {
          kind: "opencode",
          get: async () => Response.json(liveStatuses),
          reloadPlugins: async () => {
            reloadCount++;
          },
        },
        mcpDisconnect: async (name: string) => {
          disconnected.push(name);
        },
        mcpAuthStart: async () => ({ url: "https://auth.example.com/login" }),
        mcpAuthFinish: async () => {},
      };
      const remoteConn = {
        id: "remote-1",
        name: "Remote OpenCode",
        backend: "opencode",
        baseUrl: "https://remote.example.com",
        extension: {
          kind: "opencode",
          get: async () => Response.json(liveStatuses),
        },
      };
      const connections = {
        get: (id: string) => (id === "local-1" ? localConn : id === "remote-1" ? remoteConn : undefined),
      } as unknown as ConnectionRegistry;
      const deps = {
        connections,
        opencodeConfigDir: configDir,
        knownDirs: async () => new Map([[workspaceDir, { directory: workspaceDir, name: "demo" }]]),
      };

      // PUT creates global MCP entry and triggers OpenCode reload
      const putRes = await mcpManageRoute(
        new Request("http://localhost/mcp/manage/docs", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            connection: "local-1",
            scope: "global",
            config: { type: "remote", url: "https://docs.example.com/mcp", enabled: true },
          }),
        }),
        "/mcp/manage/docs",
        deps,
      );
      expect(putRes?.status).toBe(200);
      expect(reloadCount).toBe(1);

      // GET lists both configured global entry and runtime-only entry
      const getRes = await mcpManageRoute(
        new Request(`http://localhost/mcp/manage?connection=local-1&workspace=${encodeURIComponent(workspaceDir)}`),
        "/mcp/manage",
        deps,
      );
      expect(getRes?.status).toBe(200);
      const listing = (await getRes!.json()) as {
        servers: { name: string; scope: string; writable: boolean }[];
        globalAvailable: boolean;
      };
      expect(listing.globalAvailable).toBe(true);
      expect(listing.servers.map((s) => `${s.name}:${s.scope}:${s.writable}`)).toEqual([
        "docs:global:true",
        "runtimeOnly:runtime:false",
      ]);

      // OAuth start + callback
      const authStartRes = await mcpManageRoute(
        new Request("http://localhost/mcp/manage/docs/auth", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ connection: "local-1" }),
        }),
        "/mcp/manage/docs/auth",
        deps,
      );
      expect(authStartRes?.status).toBe(200);
      expect(await authStartRes!.json()).toEqual({ url: "https://auth.example.com/login" });

      const authCbRes = await mcpManageRoute(
        new Request("http://localhost/mcp/manage/docs/auth/callback", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ connection: "local-1", code: "abc123" }),
        }),
        "/mcp/manage/docs/auth/callback",
        deps,
      );
      expect(authCbRes?.status).toBe(200);

      // DELETE removes config entry, disconnects, and reloads
      const delRes = await mcpManageRoute(
        new Request("http://localhost/mcp/manage/docs?connection=local-1&scope=global", { method: "DELETE" }),
        "/mcp/manage/docs",
        deps,
      );
      expect(delRes?.status).toBe(200);
      expect(disconnected).toEqual(["docs"]);
      expect(reloadCount).toBe(2);

      // Remote connection rejects PUT with 403 mcp_readonly
      const remotePut = await mcpManageRoute(
        new Request("http://localhost/mcp/manage/docs", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            connection: "remote-1",
            scope: "global",
            config: { type: "remote", url: "https://docs.example.com/mcp", enabled: true },
          }),
        }),
        "/mcp/manage/docs",
        deps,
      );
      expect(remotePut?.status).toBe(403);
      expect(((await remotePut!.json()) as { code: string }).code).toBe("mcp_readonly");
    } finally {
      rmSync(configDir, { recursive: true, force: true });
      rmSync(workspaceDir, { recursive: true, force: true });
    }
  });

  test("applies enabled MCP live via mcpAdd without reload and defers reload when sessions are running", async () => {
    const configDir = mkdtempSync(join(tmpdir(), "strata-mcp-live-"));
    try {
      let reloadCount = 0;
      const added: { name: string; config: unknown }[] = [];
      const disconnected: string[] = [];
      let running = true;

      const localConn = {
        id: "local-live",
        name: "Local OpenCode",
        backend: "opencode",
        baseUrl: "http://127.0.0.1:4096",
        extension: {
          kind: "opencode",
          get: async () => Response.json({ github: { status: "connected" } }),
          reloadPlugins: async () => {
            reloadCount++;
          },
        },
        mcpAdd: async (name: string, config: unknown) => {
          added.push({ name, config });
        },
        mcpDisconnect: async (name: string) => {
          disconnected.push(name);
        },
      };
      const connections = {
        get: (id: string) => (id === "local-live" ? localConn : undefined),
      } as unknown as ConnectionRegistry;
      const deps = {
        connections,
        opencodeConfigDir: configDir,
        knownDirs: async () => new Map(),
        hasRunningSessions: () => running,
      };

      // PUT enabled=true applies live via mcpAdd without triggering reloadPlugins even while running
      const putEnabled = await mcpManageRoute(
        new Request("http://localhost/mcp/manage/github", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            connection: "local-live",
            scope: "global",
            config: {
              type: "local",
              command: "npx -y @modelcontextprotocol/server-github",
              environment: { GITHUB_TOKEN: "abc" },
              enabled: true,
            },
          }),
        }),
        "/mcp/manage/github",
        deps,
      );
      expect(putEnabled?.status).toBe(200);
      expect(await putEnabled!.json()).toMatchObject({ ok: true, reloaded: true });
      expect(reloadCount).toBe(0);
      expect(added).toEqual([
        {
          name: "github",
          config: {
            type: "local",
            command: ["npx", "-y", "@modelcontextprotocol/server-github"],
            environment: { GITHUB_TOKEN: "abc" },
            enabled: true,
          },
        },
      ]);

      // PUT enabled=false disconnects live without calling reloadPlugins
      const putDisabled = await mcpManageRoute(
        new Request("http://localhost/mcp/manage/github", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            connection: "local-live",
            scope: "global",
            config: {
              type: "local",
              command: ["npx", "-y", "@modelcontextprotocol/server-github"],
              enabled: false,
            },
          }),
        }),
        "/mcp/manage/github",
        deps,
      );
      expect(putDisabled?.status).toBe(200);
      expect(await putDisabled!.json()).toMatchObject({ ok: true, reloaded: true });
      expect(disconnected).toEqual(["github"]);
      expect(reloadCount).toBe(0);

      // DELETE while a session is running disconnects immediately and defers global reload
      const delRunning = await mcpManageRoute(
        new Request("http://localhost/mcp/manage/github?connection=local-live&scope=global", { method: "DELETE" }),
        "/mcp/manage/github",
        deps,
      );
      expect(delRunning?.status).toBe(200);
      expect(await delRunning!.json()).toEqual({ ok: true, reloaded: false, deferred: true });
      expect(reloadCount).toBe(0);
      running = false;
    } finally {
      rmSync(configDir, { recursive: true, force: true });
    }
  });
});

describe("renameSyncWithRetry (Windows transient lock handling)", () => {
  test("retries transient EPERM/EBUSY/EACCES errors with backoff and succeeds", () => {
    const codes = ["EPERM", "EBUSY"];
    let attempts = 0;
    const sleeps: number[] = [];

    renameSyncWithRetry("a.tmp", "a.jsonc", {
      retries: 3,
      baseDelayMs: 25,
      rename: () => {
        attempts++;
        const code = codes.shift();
        if (code) {
          const err = new Error(`mock ${code}`) as NodeJS.ErrnoException;
          err.code = code;
          throw err;
        }
      },
      sleep: (ms) => sleeps.push(ms),
    });

    expect(attempts).toBe(3);
    expect(sleeps).toEqual([25, 50]);
  });

  test("rethrows immediately on non-transient errors without sleeping", () => {
    let attempts = 0;
    const sleeps: number[] = [];

    expect(() =>
      renameSyncWithRetry("a.tmp", "a.jsonc", {
        retries: 3,
        baseDelayMs: 25,
        rename: () => {
          attempts++;
          const err = new Error("missing") as NodeJS.ErrnoException;
          err.code = "ENOENT";
          throw err;
        },
        sleep: (ms) => sleeps.push(ms),
      }),
    ).toThrow("missing");

    expect(attempts).toBe(1);
    expect(sleeps).toEqual([]);
  });

  test("rethrows after exhausting retries on persistent EPERM", () => {
    let attempts = 0;
    const sleeps: number[] = [];

    expect(() =>
      renameSyncWithRetry("a.tmp", "a.jsonc", {
        retries: 2,
        baseDelayMs: 10,
        rename: () => {
          attempts++;
          const err = new Error("locked") as NodeJS.ErrnoException;
          err.code = "EPERM";
          throw err;
        },
        sleep: (ms) => sleeps.push(ms),
      }),
    ).toThrow("locked");

    expect(attempts).toBe(3);
    expect(sleeps).toEqual([10, 20]);
  });
});
