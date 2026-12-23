import { afterEach, describe, expect, test, vi } from "vitest";
import { render } from "solid-js/web";
import { setLocale } from "./i18n";
import { ServiceError } from "./errors";

const mocks = vi.hoisted(() => ({
  previewCalls: [] as unknown[][],
  exportCalls: [] as unknown[][],
  previewImpl: undefined as undefined | ((ui?: unknown[]) => Promise<{ files: { name: string; bytes: number }[]; summaryText: string }>),
  exportImpl: undefined as undefined | ((ui?: unknown[]) => Promise<{ name: string; path: string }>),
}));

vi.mock("./diagnostics-api", () => ({
  previewDiagnosticBundle: (ui?: unknown[]) => {
    mocks.previewCalls.push(ui ?? []);
    return mocks.previewImpl
      ? mocks.previewImpl(ui)
      : Promise.resolve({
          files: [{ name: "summary.txt", bytes: 120 }, { name: "db.json", bytes: 80 }],
          summaryText: "Agent Strata v1.0.0\nos: darwin-arm64",
        });
  },
  exportDiagnosticBundle: (ui?: unknown[]) => {
    mocks.exportCalls.push(ui ?? []);
    return mocks.exportImpl
      ? mocks.exportImpl(ui)
      : Promise.resolve({ name: "strata-report-test.zip", path: "/tmp/strata-report-test.zip" });
  },
}));

vi.mock("./error-log", () => ({
  readLoggedErrors: () => [{ message: "logged ui error" }],
}));

import { BundleExportRow } from "./bundle-export";

let dispose: (() => void) | undefined;
const flush = () => new Promise((r) => setTimeout(r, 15));
const openDialog = () => document.querySelector('[role="dialog"]:not([data-closed])');

afterEach(() => {
  dispose?.();
  dispose = undefined;
  document.body.innerHTML = "";
  mocks.previewCalls = [];
  mocks.exportCalls = [];
  mocks.previewImpl = undefined;
  mocks.exportImpl = undefined;
});

describe("BundleExportRow", () => {
  test("clicking export previews first without exporting, and confirm exports the same UI error snapshot", async () => {
    setLocale("zh");
    const host = document.createElement("div");
    document.body.appendChild(host);
    dispose = render(() => <BundleExportRow />, host);

    const openBtn = [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("导出诊断包"))!;
    expect(openBtn).toBeTruthy();
    openBtn.click();
    await vi.waitFor(() => expect(openDialog()?.textContent).toContain("summary.txt"));

    expect(mocks.previewCalls).toHaveLength(1);
    expect(mocks.exportCalls).toHaveLength(0);
    expect(openDialog()?.textContent).toContain("os: darwin-arm64");

    const confirmBtn = [...openDialog()!.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("确认导出 zip"),
    )!;
    expect(confirmBtn).toBeTruthy();
    confirmBtn.click();
    await vi.waitFor(() => expect(openDialog()).toBeNull());
    await flush();

    expect(mocks.exportCalls).toHaveLength(1);
    expect(mocks.exportCalls[0]).toEqual([{ message: "logged ui error" }]);
    expect(document.querySelector('[role="dialog"][data-closed]')).toBeTruthy();
    expect(host.textContent).toContain("已导出 strata-report-test.zip");
  });

  test("a preview failure shows an alert and opens no dialog", async () => {
    setLocale("zh");
    mocks.previewImpl = async () => {
      throw ServiceError.http(500, "preview failed", undefined);
    };
    const host = document.createElement("div");
    document.body.appendChild(host);
    dispose = render(() => <BundleExportRow />, host);

    const openBtn = [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("导出诊断包"))!;
    openBtn.click();
    await flush();

    expect(mocks.exportCalls).toHaveLength(0);
    expect(openDialog()).toBeNull();
    expect(host.querySelector('[role="alert"]')).toBeTruthy();
  });

  test("an export failure on confirm shows an alert and closes the dialog", async () => {
    setLocale("zh");
    mocks.exportImpl = async () => {
      throw ServiceError.http(500, "disk full", undefined);
    };
    const host = document.createElement("div");
    document.body.appendChild(host);
    dispose = render(() => <BundleExportRow />, host);

    const openBtn = [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("导出诊断包"))!;
    openBtn.click();
    await vi.waitFor(() => expect(openDialog()).not.toBeNull());
    const confirmBtn = [...openDialog()!.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("确认导出 zip"),
    )!;
    confirmBtn.click();
    await vi.waitFor(() => expect(openDialog()).toBeNull());

    expect(mocks.exportCalls).toHaveLength(1);
    expect(host.querySelector('[role="alert"]')).toBeTruthy();
  });
});
