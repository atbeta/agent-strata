import { afterEach, expect, test, vi } from "vitest";
import { createRoot } from "solid-js";
import { flushPendingErrors, setErrorReporter, type LoggedError } from "./error-log";
import { normalizeDirPath, useWorkspace, type WorkspaceCtl } from "./use-workspace";

vi.mock("./api", () => ({
  getJson: vi.fn(async () => ({ workspaces: [] })),
}));

afterEach(() => {
  vi.restoreAllMocks();
  setErrorReporter(undefined);
  localStorage.clear();
});

test("addDir still updates projectDirs and lastDir when localStorage throws", async () => {
  const reported: LoggedError[] = [];
  setErrorReporter(async (entries) => {
    reported.push(...entries);
    return true;
  });

  vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
    throw new DOMException("Access is denied for this document.", "SecurityError");
  });
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new DOMException("Access is denied for this document.", "SecurityError");
  });

  let ws: WorkspaceCtl | undefined;
  const dispose = createRoot((d) => {
    ws = useWorkspace();
    return d;
  });

  try {
    expect(ws!.addDir("D:\\Users\\alice\\project")).toBe(true);
    expect(ws!.projectDirs()).toContain("D:\\Users\\alice\\project");
    expect(ws!.lastDir()).toBe("D:\\Users\\alice\\project");
    await flushPendingErrors();
    expect(reported.some((e) => e.where === "workspace:addDir")).toBe(true);
  } finally {
    dispose();
  }
});

test("openDir normalizes trailing slashes and reports added, exists, and restored", () => {
  expect(normalizeDirPath("/")).toBe("/");
  expect(normalizeDirPath("C:\\")).toBe("C:\\");
  expect(normalizeDirPath("/Users/alice/app///")).toBe("/Users/alice/app");

  let ws: WorkspaceCtl | undefined;
  const dispose = createRoot((d) => {
    ws = useWorkspace();
    return d;
  });

  try {
    expect(ws!.openDir("   ")).toBeUndefined();
    expect(ws!.openDir("/Users/alice/app/")).toEqual({ dir: "/Users/alice/app", status: "added" });
    expect(ws!.addedDirs()).toEqual(["/Users/alice/app"]);

    // Opening the same directory again (even with trailing slash) reports exists without duplicating.
    expect(ws!.openDir("/Users/alice/app")).toEqual({ dir: "/Users/alice/app", status: "exists" });
    expect(ws!.addedDirs()).toEqual(["/Users/alice/app"]);

    // Opening a directory already known from live sessions also reports exists without polluting bookmarks.
    expect(ws!.openDir("/Users/alice/existing/", new Set(["/Users/alice/existing"]))).toEqual({
      dir: "/Users/alice/existing",
      status: "exists",
    });
    expect(ws!.addedDirs()).toEqual(["/Users/alice/app"]);

    // Opening a hidden project restores it.
    ws!.setProjectHidden("/Users/alice/app", true);
    expect(ws!.openDir("/Users/alice/app")).toEqual({ dir: "/Users/alice/app", status: "restored" });
    expect(ws!.hiddenDirs().has("/Users/alice/app")).toBe(false);
  } finally {
    dispose();
  }
});
