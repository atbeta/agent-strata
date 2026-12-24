import { afterEach, expect, test, vi } from "vitest";
import { createRoot } from "solid-js";
import { flushPendingErrors, setErrorReporter, type LoggedError } from "./error-log";
import { useWorkspace, type WorkspaceCtl } from "./use-workspace";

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
