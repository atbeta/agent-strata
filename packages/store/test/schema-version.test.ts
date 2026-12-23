import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeEvent } from "@agent-strata/schema";
import { openStore, SCHEMA_VERSION } from "../src/index";

const dirs: string[] = [];
const tempDir = () => {
  const d = mkdtempSync(join(tmpdir(), "strata-schema-ver-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const ev = (sessionId: string, title: string) =>
  makeEvent({
    session_id: sessionId,
    type: "session.started",
    ts: "2026-01-01T00:00:00.000Z",
    source: { backend: "opencode" },
    data: { title, workspace: "/repo" },
  });

const listDbFiles = (dir: string) =>
  existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".db")) : [];

describe("schema_version and pre-migration snapshots", () => {
  test("a fresh store stamps schema_version and creates no migration backup", () => {
    const dir = tempDir();
    const dbPath = join(dir, "events.db");
    const backupDir = join(dir, "backups");
    const s = openStore(dbPath, { migrationBackupDir: backupDir });
    try {
      expect(s.schemaInfo?.()).toEqual({
        version: SCHEMA_VERSION,
        supported: SCHEMA_VERSION,
        newerThanSupported: false,
      });
      expect(s.reindexPending()).toBe(false);
    } finally {
      s.close();
    }
    expect(listDbFiles(backupDir)).toEqual([]);

    const s2 = openStore(dbPath, { migrationBackupDir: backupDir });
    try {
      expect(s2.schemaInfo?.()?.migrationBackup).toBeUndefined();
    } finally {
      s2.close();
    }
    expect(listDbFiles(backupDir)).toEqual([]);
  });

  test("an unstamped legacy DB gets a full pre-migration snapshot before column DDL, and stamps once", () => {
    const dir = tempDir();
    const dbPath = join(dir, "events.db");
    const backupDir = join(dir, "backups");

    const seed = openStore(dbPath);
    seed.append([ev("opencode:one", "kept event")]);
    seed.close();

    // Simulate a legacy schema: remove the version stamp, drop a later-added column
    // and its migration marker so reopening genuinely runs ALTER TABLE + backfill.
    const raw = new Database(dbPath);
    raw.exec("DELETE FROM store_meta WHERE k IN ('schema_version', 'parent_seg')");
    raw.exec("DROP INDEX IF EXISTS sessions_parent");
    raw.exec("ALTER TABLE sessions DROP COLUMN parent_session_id");
    raw.close();

    let expectedBackup = "";
    const migrated = openStore(dbPath, { migrationBackupDir: backupDir });
    try {
      const info = migrated.schemaInfo?.();
      expect(info?.version).toBe(SCHEMA_VERSION);
      expect(info?.newerThanSupported).toBe(false);
      expect(info?.migrationBackup?.startsWith("pre-migrate-")).toBe(true);
      expect(info?.migrationBackup?.endsWith(".db")).toBe(true);
      expectedBackup = info?.migrationBackup ?? "";
      expect(migrated.read({ session_id: "opencode:one" }).length).toBeGreaterThan(0);
    } finally {
      migrated.close();
    }

    const files = listDbFiles(backupDir);
    expect(files).toHaveLength(1);
    expect(files[0]).toBe(expectedBackup);

    // The snapshot was taken BEFORE the ALTER: its copy has no parent_session_id yet.
    const snap = new Database(join(backupDir, files[0]!), { readonly: true });
    try {
      const cols = snap.query("PRAGMA table_info(sessions)").all() as { name: string }[];
      expect(cols.some((c) => c.name === "parent_session_id")).toBe(false);
      expect(cols.some((c) => c.name === "origin")).toBe(true);
      expect(snap.query("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
      expect((snap.query("SELECT COUNT(*) AS n FROM events").get() as { n: number }).n).toBeGreaterThan(0);
    } finally {
      snap.close();
    }

    // Reopening at the current version creates no second snapshot.
    const again = openStore(dbPath, { migrationBackupDir: backupDir });
    try {
      expect(again.schemaInfo?.()?.migrationBackup).toBeUndefined();
      expect(again.schemaInfo?.()?.version).toBe(SCHEMA_VERSION);
    } finally {
      again.close();
    }
    expect(listDbFiles(backupDir)).toHaveLength(1);
  });

  test("a pre-migration snapshot failure aborts before running any DDL or version stamp", () => {
    const dir = tempDir();
    const dbPath = join(dir, "events.db");
    const seed = openStore(dbPath);
    seed.close();
    const raw = new Database(dbPath);
    raw.exec("DELETE FROM store_meta WHERE k='schema_version'");
    raw.close();

    // Occupy the intended backup directory path with a regular file -> mkdir fails.
    const blockedDir = join(dir, "blocked");
    writeFileSync(blockedDir, "not a directory");
    expect(() => openStore(dbPath, { migrationBackupDir: blockedDir })).toThrow();

    const check = new Database(dbPath, { readonly: true });
    try {
      const row = check.query("SELECT v FROM store_meta WHERE k='schema_version'").get();
      expect(row).toBeNull();
    } finally {
      check.close();
    }
  });

  test("a higher schema_version opens without DDL/backfills and never overwrites its version stamp", async () => {
    const dir = tempDir();
    const dbPath = join(dir, "events.db");
    const seed = openStore(dbPath);
    seed.append([ev("opencode:keep", "from future")]);
    seed.close();

    const raw = new Database(dbPath);
    raw.exec("INSERT INTO sessions(session_id, title) VALUES('orphan-no-events', 'orphan')");
    raw.query("INSERT INTO store_meta(k, v) VALUES('schema_version', '99') ON CONFLICT(k) DO UPDATE SET v=excluded.v").run();
    raw.close();

    const backupDir = join(dir, "backups");
    const future = openStore(dbPath, { migrationBackupDir: backupDir });
    try {
      const info = future.schemaInfo?.();
      expect(info).toEqual({
        version: 99,
        supported: SCHEMA_VERSION,
        newerThanSupported: true,
      });
      expect(future.reindexPending()).toBe(false);
      await future.reindex();
      expect(future.read({ session_id: "opencode:keep" })).toHaveLength(1);
    } finally {
      future.close();
    }

    expect(listDbFiles(backupDir)).toEqual([]);
    const check = new Database(dbPath, { readonly: true });
    try {
      expect(check.query("SELECT v FROM store_meta WHERE k='schema_version'").get()).toEqual({ v: "99" });
      expect(check.query("SELECT 1 FROM sessions WHERE session_id='orphan-no-events'").get()).not.toBeNull();
    } finally {
      check.close();
    }
  });

  test("an in-memory store stamps its schema in memory without touching backupDir", () => {
    const dir = tempDir();
    const backupDir = join(dir, "backups");
    mkdirSync(backupDir);
    const s = openStore(":memory:", { migrationBackupDir: backupDir });
    try {
      expect(s.schemaInfo?.()?.version).toBe(SCHEMA_VERSION);
    } finally {
      s.close();
    }
    expect(readdirSync(backupDir)).toEqual([]);
  });
});
