import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startService, type RunningService } from "../src/index";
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
        workspaces: { directory: string; sessions: number; dormant?: boolean }[];
      };
      const row = (directory: string) => body.workspaces.find((w) => w.directory === directory);
      expect(row("/repo")).toMatchObject({ sessions: 2 });
      expect(row("/repo")?.dormant).toBeUndefined();
      expect(row("/archived")).toMatchObject({ sessions: 0, dormant: true });
      expect(row("/gone")).toMatchObject({ sessions: 0, dormant: true });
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
