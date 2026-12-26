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

test("directories stored before path normalization read back as one place", () => {
  // What a window that ran before `normalizeDirPath` existed could have left
  // behind: the same directory under both spellings.
  localStorage.setItem("strata.projectDirs", JSON.stringify(["/Users/alice/app/", "/Users/alice/app"]));
  localStorage.setItem("strata.hiddenProjects.v1", JSON.stringify(["/Users/alice/app/"]));
  localStorage.setItem("strata.projectPins.v1", JSON.stringify(["/Users/alice/app/"]));

  let ws: WorkspaceCtl | undefined;
  const dispose = createRoot((d) => {
    ws = useWorkspace();
    return d;
  });

  try {
    expect(ws!.addedDirs()).toEqual(["/Users/alice/app"]);
    expect(ws!.hiddenDirs().has("/Users/alice/app")).toBe(true);
    expect(ws!.projectPins()).toEqual(["/Users/alice/app"]);
    // The other spelling is the same place, so it restores rather than adding
    // a second group for a directory that is already listed.
    expect(ws!.openDir("/Users/alice/app")).toEqual({ dir: "/Users/alice/app", status: "restored" });
    expect(ws!.addedDirs()).toEqual(["/Users/alice/app"]);
  } finally {
    dispose();
  }
});

test("only directories this window added or restored earn the lead", () => {
  let ws: WorkspaceCtl | undefined;
  const dispose = createRoot((d) => {
    ws = useWorkspace();
    return d;
  });

  try {
    expect(ws!.freshDirs()).toEqual([]);
    ws!.openDir("/a");
    expect(ws!.freshDirs()).toEqual(["/a"]);
    // Already listed: nothing to lift.
    ws!.openDir("/a");
    expect(ws!.freshDirs()).toEqual(["/a"]);
    // Known from live sessions: still nothing to lift, and no bookmark either.
    ws!.openDir("/b", new Set(["/b"]));
    expect(ws!.freshDirs()).toEqual(["/a"]);
    // Restoring a hidden place is a lift, but not a second entry for it.
    ws!.setProjectHidden("/a", true);
    ws!.openDir("/a");
    expect(ws!.freshDirs()).toEqual(["/a"]);
    // Taking it off the list drops the lift with it.
    ws!.removeDir("/a");
    expect(ws!.freshDirs()).toEqual([]);
  } finally {
    dispose();
  }
});
