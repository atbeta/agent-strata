import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStore } from "@agent-strata/store";
import { detectOpencodeDb } from "../src/maintenance";
import {
  createHousekeeping,
  isCompiledBunUrl,
  pickBackupsToDelete,
  readHousekeepingState,
  type BackupEntry,
} from "../src/housekeeping";
import { ev } from "./service-harness";

const DAY = 24 * 60 * 60 * 1000;

describe("pickBackupsToDelete (D4 retention)", () => {
  const now = Date.UTC(2026, 11, 20, 12, 0, 0);
  const b = (name: string, daysAgo: number, bytes = 100): BackupEntry => ({
    name,
    bytes,
    modified_at: now - daysAgo * DAY,
  });

  test("0 or 1 backup deletes nothing", () => {
    expect(pickBackupsToDelete([], 100, now)).toEqual([]);
    expect(pickBackupsToDelete([b("a.db", 1, 500)], 100, now)).toEqual([]);
  });

  test("2 backups within size cap are both kept", () => {
    const files = [b("d1.db", 1, 90), b("d2.db", 2, 90)];
    expect(pickBackupsToDelete(files, 100, now)).toEqual([]);
  });

  test("keeps 2 newest plus 1 weekly (>= 7d old) and drops the rest", () => {
    const files = [
      b("d0.db", 0, 50),
      b("d1.db", 1, 50),
      b("d3.db", 3, 50),
      b("d5.db", 5, 50),
      b("d8.db", 8, 50),
      b("d15.db", 15, 50),
    ];
    const dropped = pickBackupsToDelete(files, 100, now).map((f) => f.name);
    expect(dropped).toEqual(["d3.db", "d5.db", "d15.db"]);
  });

  test("keeps the newest pre-migrate snapshot outside regular rotation and caps without its bytes", () => {
    const files = [
      b("events-3.db", 0, 100),
      b("events-2.db", 1, 100),
      b("events-1.db", 2, 100),
      b("pre-migrate-20261220.db", 0.5, 50_000),
      b("pre-migrate-20260101.db", 30, 50_000),
    ];
    // dbBytes is tiny so regular cap is tight: only pre-migrate bytes are excluded from the cap.
    const dropped = pickBackupsToDelete(files, 60, now).map((f) => f.name);
    expect(dropped).not.toContain("pre-migrate-20261220.db");
    expect(dropped).toContain("pre-migrate-20260101.db");
    // Regular backups still follow the 2-newest + size-cap policy.
    expect(dropped).toContain("events-1.db");
  });

  test("drops all extras when every backup is under 7 days old", () => {
    const files = [b("d0.db", 0, 50), b("d1.db", 1, 50), b("d2.db", 2, 50), b("d4.db", 4, 50)];
    expect(pickBackupsToDelete(files, 100, now).map((f) => f.name)).toEqual(["d2.db", "d4.db"]);
  });

  test("enforces 2x dbBytes cap by dropping oldest kept backups first", () => {
    const files = [b("d0.db", 0, 90), b("d1.db", 1, 90), b("d8.db", 8, 90)];
    // Cap = 200; total of 3 = 270 -> drops d8.db (total 180 <= 200)
    expect(pickBackupsToDelete(files, 100, now).map((f) => f.name)).toEqual(["d8.db"]);
  });

  test("never drops the single newest backup even if it alone exceeds 2x dbBytes", () => {
    const files = [b("huge-newest.db", 0, 300), b("older.db", 1, 50)];
    expect(pickBackupsToDelete(files, 100, now).map((f) => f.name)).toEqual(["older.db"]);
  });
});

describe("housekeeping scheduler", () => {
  test("runs quick_check, local-only daily backup, and optimize on idle via Bun Worker", async () => {
    const dir = mkdtempSync(join(tmpdir(), "strata-hk-"));
    const dbPath = join(dir, "events.db");
    const store = openStore(dbPath);
    store.append([
      ev("opencode:a", "session.started", { title: "Important", workspace: "/repo" }, "2026-01-01T00:00:00Z"),
      ev("opencode:a", "turn.user", { turn_id: "t1", content: [{ type: "text", text: "huge transcript" }] }, "2026-01-01T00:00:01Z"),
      ev("opencode:a", "permission.requested", { request_id: "p1", tool: "bash", input: { command: "ls" } }, "2026-01-01T00:00:02Z"),
      {
        id: "acp-start-1",
        session_id: "acp:b",
        ts: "2026-01-01T00:00:03Z",
        source: { backend: "acp", native_id: "b" },
        type: "session.started",
        data: { title: "ACP Session", workspace: "/repo" },
      },
      {
        id: "acp-turn-1",
        session_id: "acp:b",
        ts: "2026-01-01T00:00:04Z",
        source: { backend: "acp", native_id: "b" },
        type: "turn.user",
        data: { turn_id: "t2", content: [{ type: "text", text: "keep my ACP transcript" }] },
      },
    ], { origin: "http://127.0.0.1:4096" });
    store.markRevision("opencode:a", 42);
    store.markMapper("opencode:a", "v1");

    const errors: unknown[] = [];
    const hk = createHousekeeping({
      dbPath,
      dir,
      isBusy: () => false,
      idleMs: 10,
      autoStart: false,
      useWorker: true,
      onError: (e) => errors.push(e),
    });

    try {
      const now = Date.now() + 1_000;
      await hk.runTick(now);
      expect(errors).toEqual([]);

      const st = readHousekeepingState(join(dir, "diagnostics", "housekeeping.json"));
      expect(st.last_check?.ok).toBe(true);
      expect(st.last_check?.kind).toBe("quick");
      expect(st.last_backup?.name).toBeDefined();
      expect(st.last_optimize?.at).toBe(now);
      const backupFile = join(dir, "backups", st.last_backup!.name);
      expect(existsSync(backupFile)).toBe(true);

      // Verify OpenCode sessions keep only local-only events (transcripts rebuild
      // from OpenCode's DB) while non-rebuildable ACP sessions keep their full
      // transcript events intact.
      const raw = new Database(backupFile, { readonly: true });
      const ocTypes = (
        raw.query("SELECT type FROM events WHERE session_id = 'opencode:a'").all() as { type: string }[]
      ).map((r) => r.type);
      expect(ocTypes).toEqual(["permission.requested"]);
      const acpTypes = (
        raw.query("SELECT type FROM events WHERE session_id = 'acp:b' ORDER BY seq").all() as { type: string }[]
      ).map((r) => r.type);
      expect(acpTypes).toEqual(["session.started", "turn.user"]);
      const revs = raw.query("SELECT * FROM session_rev").all();
      expect(revs).toEqual([]);
      const ftsCount = (raw.query("SELECT COUNT(*) AS n FROM events_fts").get() as { n: number }).n;
      expect(ftsCount).toBe(0);
      raw.close();

      // Restored backup must open cleanly with openStore and preserve both sessions.
      const restored = openStore(backupFile);
      const sessions = restored.listSessions();
      expect(sessions).toHaveLength(2);
      expect(sessions.find((s) => s.session_id === "opencode:a")).toMatchObject({
        session_id: "opencode:a",
        title: "Important",
        workspace: "/repo",
        mapper: null,
        origin: "http://127.0.0.1:4096",
      });
      expect(restored.originOrder()).toEqual(["http://127.0.0.1:4096"]);
      expect(restored.read({ session_id: "opencode:a" }).map((e) => e.type)).toEqual(["permission.requested"]);
      expect(restored.read({ session_id: "acp:b" }).map((e) => e.type)).toEqual(["session.started", "turn.user"]);
      restored.close();

      const summary = hk.summary();
      expect(summary.db_corrupt).toBe(false);
      expect(summary.backups).toHaveLength(1);
      expect(summary.last_backup?.name).toBe(st.last_backup!.name);
    } finally {
      hk.stop();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("detectOpencodeDb finds XDG_DATA_HOME/opencode/opencode.db and sums db+wal+shm", () => {
    const dir = mkdtempSync(join(tmpdir(), "strata-xdg-"));
    try {
      const ocDir = join(dir, "opencode");
      mkdirSync(ocDir, { recursive: true });
      writeFileSync(join(ocDir, "opencode.db"), "x".repeat(100));
      writeFileSync(join(ocDir, "opencode.db-wal"), "y".repeat(40));
      const found = detectOpencodeDb({ env: { XDG_DATA_HOME: dir }, home: "/nonexistent" });
      expect(found).toEqual({
        backend: "opencode",
        path: join(ocDir, "opencode.db"),
        bytes: 140,
      });
      expect(detectOpencodeDb({ env: {}, home: join(dir, "empty-home") })).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("skips backup and emits disk.low when free space is below 2x db size", async () => {
    const dir = mkdtempSync(join(tmpdir(), "strata-hk-disk-"));
    const dbPath = join(dir, "events.db");
    const store = openStore(dbPath);
    store.append([ev("opencode:a", "session.started", { title: "A", workspace: "/a" }, "2026-01-01T00:00:00Z")]);

    const errors: { code?: string; kind?: string }[] = [];
    const hk = createHousekeeping({
      dbPath,
      dir,
      isBusy: () => false,
      idleMs: 0,
      autoStart: false,
      useWorker: false,
      freeDiskBytes: () => 1024, // far below 2x db size
      onError: (e) => errors.push(e),
    });

    try {
      const created = await hk.backupNow("daily");
      expect(created).toBeUndefined();
      expect(errors.some((e) => e.code === "disk.low" && e.kind === "env")).toBe(true);
    } finally {
      hk.stop();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("detects database corruption and fires onCorrupt", async () => {
    const dir = mkdtempSync(join(tmpdir(), "strata-hk-corrupt-"));
    const dbPath = join(dir, "events.db");
    writeFileSync(dbPath, "not a sqlite database at all, totally broken bytes".repeat(200));

    let corruptCalled = false;
    const hk = createHousekeeping({
      dbPath,
      dir,
      isBusy: () => false,
      idleMs: 0,
      autoStart: false,
      useWorker: false,
      onCorrupt: () => {
        corruptCalled = true;
      },
    });

    try {
      await hk.runTick(Date.now() + 1_000);
      // Either PRAGMA quick_check returns non-ok or opening/checking reports an error;
      // verify that a real malformed SQLite file (valid header, corrupt page) triggers onCorrupt.
      const validHeaderDb = join(dir, "corrupt2.db");
      const s = openStore(validHeaderDb);
      for (let i = 0; i < 30; i++) {
        s.append([
          ev(`opencode:s${i}`, "session.started", { title: `S${i}`, workspace: "/w" }, "2026-01-01T00:00:00Z"),
        ]);
      }
      s.close();
      // Corrupt a page in the middle of the SQLite file while keeping the 100-byte header intact.
      const buf = Buffer.from(await Bun.file(validHeaderDb).arrayBuffer());
      buf.fill(0xff, 4096, Math.min(buf.length, 8192));
      writeFileSync(validHeaderDb, buf);

      const hk2 = createHousekeeping({
        dbPath: validHeaderDb,
        dir,
        isBusy: () => false,
        idleMs: 0,
        autoStart: false,
        useWorker: false,
        onCorrupt: () => {
          corruptCalled = true;
        },
      });
      await hk2.runTick(Date.now() + 1_000);
      expect(corruptCalled).toBe(true);
      expect(hk2.summary().db_corrupt).toBe(true);
      hk2.stop();
    } finally {
      hk.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("isCompiledBunUrl recognises Unix /$bunfs/ and Windows /~BUN/ compiled paths", () => {
    expect(isCompiledBunUrl("file:///$bunfs/root/packages/service/src/housekeeping.ts")).toBe(true);
    expect(isCompiledBunUrl("file:///B:/~BUN/root/packages/service/src/housekeeping.ts")).toBe(true);
    expect(isCompiledBunUrl("B:\\~BUN\\root\\packages\\service\\src\\housekeeping.ts")).toBe(true);
    expect(isCompiledBunUrl("file:///Users/alice/agent-strata/packages/service/src/housekeeping.ts")).toBe(false);
    expect(isCompiledBunUrl("file:///C:/Users/alice/my~bundle/src/housekeeping.ts")).toBe(false);
  });
});
