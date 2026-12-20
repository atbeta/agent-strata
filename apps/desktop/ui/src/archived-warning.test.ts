import { describe, expect, test } from "bun:test";
import { archivedDeleteWarning } from "./archived-warning";
import type { SessionData } from "./session-data-api";

const data = (over: Partial<SessionData> = {}): SessionData => ({
  session_id: "a",
  title: null,
  workspace: null,
  last_ts: null,
  rebuildable: 12,
  local: 0,
  rebuildable_bytes: 1000,
  local_bytes: 0,
  backend: true,
  can_delete: true,
  ...over,
});

/**
 * Deleting one session used to quote the store's local-row tally — status
 * ticks plus both halves of every permission — so one session read as
 * "85 items will be deleted". The line is about that one session.
 */
describe("the delete line says what the delete takes", () => {
  test("a session with nothing only this machine knows names the one session", () => {
    const text = archivedDeleteWarning(data({ local: 0, rebuildable: 85 }));
    expect(text).toBe("将同时删除后端会话和本地记录。此操作无法撤销。");
    expect(text).not.toContain("85");
    expect(text).not.toContain("条");
  });

  test("a session with dozens of local-only rows still names the one session", () => {
    const text = archivedDeleteWarning(data({ local: 85, rebuildable: 1254 }));
    expect(text).toBe("将同时删除后端会话和本地记录。此操作无法撤销。");
    expect(text).not.toContain("85");
    expect(text).not.toContain("条");
  });

  test("a session the backend cannot delete says the backend keeps its copy", () => {
    const text = archivedDeleteWarning(data({ local: 2, can_delete: false }));
    expect(text).toBe("后端未连接或不支持删除。仅删除本地记录，后端会话将保留。仅存于本机的数据无法恢复。");
    expect(text).not.toContain("2 条");
  });
});
