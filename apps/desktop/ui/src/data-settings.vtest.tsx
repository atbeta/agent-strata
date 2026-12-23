import { afterEach, describe, expect, test, vi } from "vitest";
import { render } from "solid-js/web";
import { setLocale } from "./i18n";
import { ServiceError } from "./errors";
import type { DiagnosticsSummary } from "./diagnostics-api";

const mocks = vi.hoisted(() => ({
  desktop: true,
  summary: {
    db: { path: "/Users/test/.agent-strata/events.db", bytes: 188 * 1024 * 1024 },
    last_backup: { at: Date.UTC(2026, 11, 20, 9, 12), name: "events-20261220-091200.db" },
    backups: [{ name: "events-20261220-091200.db", bytes: 180 * 1024 * 1024, modified_at: Date.UTC(2026, 11, 20, 9, 12) }],
    db_corrupt: false,
    large: false,
  } as DiagnosticsSummary,
  diskErrors: [] as { code?: string }[],
  runManualBackup: undefined as undefined | (() => Promise<{ ok: true; name: string }>),
}));

vi.mock("./shell", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./shell")>();
  return { ...actual, inDesktopShell: () => mocks.desktop };
});

vi.mock("./diagnostics-api", () => ({
  readDiagnosticsSummary: async () => mocks.summary,
  readDiagnosticErrors: async () => ({ errors: mocks.diskErrors }),
  restoreBackup: async () => ({ ok: true as const, moved_aside: "events.db.broken-1" }),
  runManualBackup: () =>
    mocks.runManualBackup
      ? mocks.runManualBackup()
      : Promise.resolve({ ok: true as const, name: "events-20261224-101010.db" }),
}));

import { DataSettings } from "./data-settings";

let dispose: (() => void) | undefined;

const flush = () => new Promise((r) => setTimeout(r, 10));

afterEach(() => {
  dispose?.();
  dispose = undefined;
  document.body.innerHTML = "";
  mocks.desktop = true;
  mocks.diskErrors = [];
  mocks.runManualBackup = undefined;
  mocks.summary = {
    db: { path: "/Users/test/.agent-strata/events.db", bytes: 188 * 1024 * 1024 },
    last_backup: { at: Date.UTC(2026, 11, 20, 9, 12), name: "events-20261220-091200.db" },
    backups: [{ name: "events-20261220-091200.db", bytes: 180 * 1024 * 1024, modified_at: Date.UTC(2026, 11, 20, 9, 12) }],
    db_corrupt: false,
    large: false,
  };
});

describe("DataSettings", () => {
  test("normal desktop state shows size, last backup, reveal, and restore", async () => {
    setLocale("zh");
    const host = document.createElement("div");
    document.body.appendChild(host);
    dispose = render(() => <DataSettings />, host);
    await flush();

    expect(host.textContent).toContain("188");
    expect(host.textContent).toContain("上次备份");
    expect(host.textContent).toContain("在文件夹中显示");
    expect(host.textContent).toContain("选择备份…");
    expect(host.textContent).not.toContain("本地数据较大");
  });

  test("large database shows a passive hint without any cleanup button", async () => {
    setLocale("zh");
    mocks.summary = { ...mocks.summary, large: true };
    const host = document.createElement("div");
    document.body.appendChild(host);
    dispose = render(() => <DataSettings />, host);
    await flush();

    expect(host.textContent).toContain("本地数据较大，会话列表与搜索响应可能变慢。");
  });

  test("web mode hides reveal and restore controls", async () => {
    setLocale("zh");
    mocks.desktop = false;
    const host = document.createElement("div");
    document.body.appendChild(host);
    dispose = render(() => <DataSettings />, host);
    await flush();

    expect(host.textContent).toContain("188");
    expect(host.textContent).not.toContain("在文件夹中显示");
    expect(host.textContent).not.toContain("选择备份…");
  });

  test("no backups disables restore and shows no-backups hint; disk.low shows notice", async () => {
    setLocale("zh");
    mocks.summary = { ...mocks.summary, backups: [], last_backup: undefined };
    mocks.diskErrors = [{ code: "disk.low" }];
    const host = document.createElement("div");
    document.body.appendChild(host);
    dispose = render(() => <DataSettings />, host);
    await flush();

    expect(host.textContent).toContain("暂无可用备份");
    expect(host.textContent).toContain("磁盘空间不足，已跳过自动备份。");
    const btn = [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("选择备份"));
    expect(btn?.disabled).toBe(true);
  });

  test("detected OpenCode backend DB shows size, backup advice, and reveal button in desktop mode", async () => {
    setLocale("zh");
    mocks.summary = {
      ...mocks.summary,
      backend_db: {
        backend: "opencode",
        path: "/Users/test/.local/share/opencode/opencode.db",
        bytes: 307 * 1024 * 1024,
      },
    };
    const host = document.createElement("div");
    document.body.appendChild(host);
    dispose = render(() => <DataSettings />, host);
    await flush();

    expect(host.textContent).toContain("OpenCode 数据库");
    expect(host.textContent).toContain("307");
    expect(host.textContent).toContain("不纳入自动备份");
    const revealBtns = [...host.querySelectorAll("button")].filter((b) =>
      b.textContent?.includes("在文件夹中显示"),
    );
    expect(revealBtns).toHaveLength(2);
  });

  test("manual backup runs on demand and shows a confirmation note", async () => {
    setLocale("zh");
    let calls = 0;
    mocks.runManualBackup = async () => {
      calls += 1;
      return { ok: true as const, name: "events-20261224-101010.db" };
    };
    const host = document.createElement("div");
    document.body.appendChild(host);
    dispose = render(() => <DataSettings />, host);
    await flush();

    const btn = [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("立即备份"))!;
    expect(btn).toBeTruthy();
    btn.click();
    expect(btn.disabled).toBe(true);
    await flush();
    await flush();

    expect(calls).toBe(1);
    expect(host.textContent).toContain("已创建备份 events-20261224-101010.db");
  });

  test("a busy manual backup shows the localized busy hint instead of raw backend text", async () => {
    setLocale("zh");
    mocks.runManualBackup = async () => {
      throw ServiceError.http(409, "housekeeping worker still busy; skipped backup", "backup_busy");
    };
    const host = document.createElement("div");
    document.body.appendChild(host);
    dispose = render(() => <DataSettings />, host);
    await flush();

    const btn = [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("立即备份"))!;
    btn.click();
    await flush();
    await flush();

    expect(host.textContent).toContain("已有备份正在进行，请稍后重试。");
    expect(host.textContent).not.toContain("housekeeping worker still busy");
  });
});
