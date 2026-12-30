import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStore, SCHEMA_VERSION } from "@agent-strata/store";
import { startService, type RunningService } from "../src/index";
import { diagnosticsRoute } from "../src/diagnostics/routes";
import { ev } from "./service-harness";

describe("store and diagnostics summary", () => {
  const withFileStore = async (
    run: (ctx: { dir: string; db: string; base: string; svc: RunningService }) => Promise<void>,
  ) => {
    const dir = mkdtempSync(join(tmpdir(), "strata-maintenance-"));
    const db = join(dir, "events.db");
    const desktopDir = join(dir, "profile");
    const svc = startService({ db, port: 0, desktopDir });
    const base = `http://127.0.0.1:${svc.port}`;
    try {
      await run({ dir, db, base, svc });
    } finally {
      svc.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  };

  const fact = (sessionId: string) =>
    ev(sessionId, "permission.requested", { request_id: "p1", tool: "bash", input: { command: "ls" } }, "2026-01-01T00:00:03Z");

  test("a session page reports whether more rows were left behind", async () => {
    const svc = startService({ db: ":memory:", port: 0 });
    const base = `http://127.0.0.1:${svc.port}`;
    for (const id of ["a", "b", "c"]) {
      svc.store.append([
        ev(`opencode:${id}`, "session.started", { title: id, workspace: `/tmp/${id}` }, `2026-01-0${id === "a" ? 1 : id === "b" ? 2 : 3}T00:00:00Z`),
      ]);
    }
    const first = await fetch(`${base}/sessions?limit=2`).then((r) => r.json());
    expect(first.sessions).toHaveLength(2);
    expect(first.more).toBe(true);
    const all = await fetch(`${base}/sessions?limit=5`).then((r) => r.json());
    expect(all.sessions).toHaveLength(3);
    expect(all.more).toBe(false);
    svc.stop();
  });

  test("archive summaries page through roots without projecting transcripts", async () => {
    await withFileStore(async ({ base, svc }) => {
      for (const id of ["a", "b"]) {
        svc.store.append([
          ev(id, "session.started", { title: id, workspace: "/repo" }, "2026-01-01T00:00:00Z"),
          ev(id, "session.updated", { archived: true }, "2026-01-01T00:00:01Z"),
        ]);
      }
      const url = `${base}/sessions?roots=1&archived=1&limit=1`;
      const first = await fetch(url + "&summary=1").then((r) => r.json());
      expect(first.sessions[0]).toMatchObject({ summary: { session_id: "b", title: "b" }, archived: true });
      expect(first.sessions[0]).not.toHaveProperty("totals");
      expect(first.more).toBe(true);
      expect(first.nextOffset).toBe(1);
      const next = await fetch(url + "&summary=1&offset=1").then((r) => r.json());
      expect(next.sessions[0].summary.session_id).toBe("a");
      expect(next.more).toBe(false);
      expect(next.nextOffset).toBeUndefined();
      const full = await fetch(url).then((r) => r.json());
      expect(full.sessions[0]).toHaveProperty("totals");
    });
  });

  test("a directory keeps its count when its sessions fall off the page", async () => {
    const dir = mkdtempSync(join(tmpdir(), "strata-dirs-"));
    const svc = startService({ db: ":memory:", port: 0, desktopDir: dir });
    const base = `http://127.0.0.1:${svc.port}`;
    try {
      svc.store.append([
        ev("opencode:live", "session.started", { title: "live", workspace: "/repo" }, "2026-01-01T00:00:00Z"),
        ev("opencode:old", "session.started", { title: "old", workspace: "/repo" }, "2026-01-02T00:00:00Z"),
        ev("opencode:boxed", "session.started", { title: "boxed", workspace: "/archived" }, "2026-01-03T00:00:00Z"),
        ev("opencode:boxed", "session.updated", { archived: true, workspace: "/archived" }, "2026-01-03T00:00:01Z"),
        ev("opencode:gone", "session.started", { title: "gone", workspace: "/gone" }, "2026-01-04T00:00:00Z"),
        ev("opencode:gone", "session.deleted", {}, "2026-01-04T00:00:01Z"),
        ev(
          "opencode:child",
          "session.started",
          { title: "child", workspace: "/repo", parent_session_id: "opencode:live" },
          "2026-01-05T00:00:00Z",
        ),
      ]);
      const body = (await fetch(`${base}/workspaces`).then((r) => r.json())) as {
        workspaces: { directory: string; sessions: number; last_ts?: string; dormant?: boolean }[];
      };
      const row = (directory: string) => body.workspaces.find((w) => w.directory === directory);
      expect(row("/repo")).toMatchObject({ sessions: 2, last_ts: "2026-01-02T00:00:00Z" });
      expect(row("/repo")?.dormant).toBeUndefined();
      expect(row("/archived")).toMatchObject({ sessions: 0, dormant: true });
      expect(row("/archived")?.last_ts).toBeUndefined();
      expect(row("/gone")).toMatchObject({ sessions: 0, dormant: true });
      expect(row("/gone")?.last_ts).toBeUndefined();
      const page = (await fetch(
        `${base}/sessions?roots=1&limit=50&workspace=${encodeURIComponent("/repo")}`,
      ).then((r) => r.json())) as { sessions: { summary: { session_id: string } }[] };
      expect(page.sessions.map((s) => s.summary.session_id).sort()).toEqual(["opencode:live", "opencode:old"]);
    } finally {
      svc.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("GET /diagnostics/summary reports db size, backups, and corruption state; legacy /maintenance routes are gone", async () => {
    await withFileStore(async ({ db, base, svc }) => {
      svc.store.append([
        ev("opencode:a", "session.started", { title: "A", workspace: "/a" }, "2026-01-01T00:00:00Z"),
        ev("opencode:a", "turn.user", { turn_id: "t1", content: [{ type: "text", text: "hello" }] }, "2026-01-01T00:00:01Z"),
        fact("opencode:a"),
      ]);
      const got = (await fetch(`${base}/diagnostics/summary`).then((r) => r.json())) as {
        db: { path: string; bytes: number };
        backups: unknown[];
        db_corrupt: boolean;
        large: boolean;
      };
      expect(got.db.path).toBe(db);
      expect(got.db.bytes).toBeGreaterThan(0);
      expect(got.backups).toEqual([]);
      expect(got.db_corrupt).toBe(false);
      expect(got.large).toBe(false);

      const old = await fetch(`${base}/maintenance`);
      expect(old.status).toBe(404);
      const oldClean = await fetch(`${base}/maintenance/clean`, { method: "POST" });
      expect(oldClean.status).toBe(404);
    });
  });

  test("POST /diagnostics/backup creates a restorable snapshot and updates summary", async () => {
    await withFileStore(async ({ dir, base, svc }) => {
      svc.store.append([
        ev("opencode:b", "session.started", { title: "Before backup", workspace: "/b" }, "2026-01-01T00:00:00Z"),
      ]);
      const res = await fetch(`${base}/diagnostics/backup`, { method: "POST" });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { ok: boolean; name: string };
      expect(body.ok).toBe(true);
      expect(body.name.endsWith(".db")).toBe(true);
      const backupPath = join(dir, "backups", body.name);
      expect(existsSync(backupPath)).toBe(true);

      const checkDb = new Database(backupPath, { readonly: true });
      try {
        expect(checkDb.query("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
      } finally {
        checkDb.close();
      }

      const summary = (await fetch(`${base}/diagnostics/summary`).then((r) => r.json())) as {
        backups: { name: string }[];
      };
      expect(summary.backups.some((b) => b.name === body.name)).toBe(true);
    });
  });

  test("POST /diagnostics/backup returns 400 for an in-memory database", async () => {
    const memDir = mkdtempSync(join(tmpdir(), "strata-mem-backup-"));
    const svc = startService({ db: ":memory:", port: 0, desktopDir: memDir });
    try {
      const res = await fetch(`http://127.0.0.1:${svc.port}/diagnostics/backup`, { method: "POST" });
      expect(res.status).toBe(400);
      expect(((await res.json()) as { code?: string }).code).toBe("backup_unavailable");
    } finally {
      svc.stop();
      rmSync(memDir, { recursive: true, force: true });
    }
  });

  test("diagnosticsRoute maps backup_busy to 409 and redacts error text", async () => {
    const req = new Request("http://127.0.0.1/diagnostics/backup", { method: "POST" });
    const url = new URL(req.url);
    const res = await diagnosticsRoute(req, url, {
      dir: "/tmp",
      desktopDir: "/tmp",
      collector: { redact: (s: string) => s.replaceAll("secret-token", "[REDACTED]") } as never,
      housekeeping: {
        backupNow: async () => {
          throw Object.assign(new Error("worker busy secret-token"), { code: "backup_busy" });
        },
      } as never,
      connections: () => [],
    });
    expect(res?.status).toBe(409);
    expect(await res?.json()).toEqual({ error: "worker busy [REDACTED]", code: "backup_busy" });
  });

  test("service startup snapshots an unstamped legacy DB before stamping and reports schema info", async () => {
    const dir = mkdtempSync(join(tmpdir(), "strata-svc-mig-"));
    const db = join(dir, "events.db");
    try {
      const seed = openStore(db);
      seed.append([
        ev("opencode:legacy", "session.started", { title: "Legacy", workspace: "/a" }, "2026-01-01T00:00:00Z"),
      ]);
      seed.close();
      const raw = new Database(db);
      raw.exec("DELETE FROM store_meta WHERE k='schema_version'");
      raw.close();

      const svc = startService({ db, port: 0, desktopDir: join(dir, "profile") });
      try {
        const summary = (await fetch(`http://127.0.0.1:${svc.port}/diagnostics/summary`).then((r) => r.json())) as {
          schema: { version: number; newerThanSupported: boolean; migrationBackup?: string };
        };
        expect(summary.schema.version).toBe(SCHEMA_VERSION);
        expect(summary.schema.newerThanSupported).toBe(false);
        expect(summary.schema.migrationBackup?.startsWith("pre-migrate-")).toBe(true);
        expect(existsSync(join(dir, "backups", summary.schema.migrationBackup!))).toBe(true);
      } finally {
        svc.stop();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("service startup on a newer schema_version stays available and warns instead of exiting", async () => {
    const dir = mkdtempSync(join(tmpdir(), "strata-svc-future-"));
    const db = join(dir, "events.db");
    try {
      const seed = openStore(db);
      seed.close();
      const raw = new Database(db);
      raw.query("UPDATE store_meta SET v=? WHERE k='schema_version'").run(String(SCHEMA_VERSION + 5));
      raw.close();

      const svc = startService({ db, port: 0, desktopDir: join(dir, "profile") });
      try {
        const summary = (await fetch(`http://127.0.0.1:${svc.port}/diagnostics/summary`).then((r) => r.json())) as {
          schema: { version: number; supported: number; newerThanSupported: boolean };
        };
        expect(summary.schema).toMatchObject({
          version: SCHEMA_VERSION + 5,
          supported: SCHEMA_VERSION,
          newerThanSupported: true,
        });
        const rawAfter = new Database(db, { readonly: true });
        try {
          expect(rawAfter.query("SELECT v FROM store_meta WHERE k='schema_version'").get()).toEqual({
            v: String(SCHEMA_VERSION + 5),
          });
        } finally {
          rawAfter.close();
        }
      } finally {
        svc.stop();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("session data names the two classes, and local delete needs no backend", async () => {
    await withFileStore(async ({ base, svc }) => {
      svc.store.append([
        ev("opencode:a", "session.started", { title: "A", workspace: "/a" }, "2026-01-01T00:00:00Z"),
        ev("opencode:a", "turn.user", { turn_id: "t1", content: [{ type: "text", text: "hello" }] }, "2026-01-01T00:00:01Z"),
        fact("opencode:a"),
      ]);
      const data = await fetch(`${base}/sessions/${encodeURIComponent("opencode:a")}/data`).then((r) => r.json());
      expect(data).toMatchObject({ session_id: "opencode:a", rebuildable: 2, local: 1, backend: false, can_delete: false });

      const refused = await fetch(`${base}/sessions/${encodeURIComponent("opencode:a")}`, { method: "DELETE" });
      expect(refused.status).toBe(409);
      const body = await refused.json();
      expect(body).toMatchObject({ local_only: true, local: 1 });

      const removed = await fetch(`${base}/sessions/${encodeURIComponent("opencode:a")}?local=1`, { method: "DELETE" });
      expect(removed.status).toBe(200);
      expect(await removed.json()).toMatchObject({ ok: true, backend: false, local: 1 });
      expect(svc.store.read({ session_id: "opencode:a" })).toHaveLength(0);
    });
  });
});
