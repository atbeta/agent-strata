import { afterEach, expect, test, vi } from "vitest";
import { createRoot, createSignal } from "solid-js";
import { readVcs } from "./api";
import { useSessionVcs } from "./use-session-vcs";

vi.mock("./api", () => ({ readVcs: vi.fn() }));

let dispose: () => void;
function mount() {
  vi.useFakeTimers();
  const [id, select] = createSignal<string | undefined>("a");
  const vcs = createRoot((cleanup) => {
    dispose = cleanup;
    return useSessionVcs(id);
  });
  return { vcs, select };
}

afterEach(() => {
  dispose();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

test("a checkout updates without a focus event and a transient error keeps the last branch", async () => {
  vi.mocked(readVcs)
    .mockResolvedValueOnce({ branch: "main" })
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce({ branch: "feature" });
  const { vcs } = mount();
  await vi.advanceTimersByTimeAsync(0);
  expect(vcs()?.branch).toBe("main");
  await vi.advanceTimersByTimeAsync(14_999);
  expect(readVcs).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(vcs()?.branch).toBe("main");
  expect(readVcs).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(15_000);
  expect(vcs()?.branch).toBe("feature");
  dispose();
  await vi.advanceTimersByTimeAsync(15_000);
  expect(readVcs).toHaveBeenCalledTimes(3);
});

test("hidden windows pause polling and a late checkout cannot cross sessions", async () => {
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  let finish!: (value: { branch: string }) => void;
  vi.mocked(readVcs)
    .mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }))
    .mockResolvedValue({ branch: "other" });
  const { vcs, select } = mount();
  await vi.advanceTimersByTimeAsync(15_000);
  expect(readVcs).not.toHaveBeenCalled();
  hidden.mockReturnValue(false);
  document.dispatchEvent(new Event("visibilitychange"));
  await vi.advanceTimersByTimeAsync(15_000);
  expect(readVcs).toHaveBeenCalledTimes(1);
  select("b");
  await vi.advanceTimersByTimeAsync(0);
  expect(vcs()?.branch).toBe("other");
  finish({ branch: "late" });
  await vi.advanceTimersByTimeAsync(0);
  expect(vcs()?.branch).toBe("other");
  select(undefined);
  expect(vcs()).toBeUndefined();
  window.dispatchEvent(new Event("focus"));
  await vi.advanceTimersByTimeAsync(15_000);
  expect(readVcs).toHaveBeenCalledTimes(2);
});

test("switching sessions in the same workspace keeps the branch chip steady", async () => {
  vi.useFakeTimers();
  let resolveSecond!: (value: { branch: string }) => void;
  vi.mocked(readVcs)
    .mockResolvedValueOnce({ branch: "main" })
    .mockImplementationOnce(() => new Promise((resolve) => { resolveSecond = resolve; }))
    .mockResolvedValueOnce({ branch: "dev" });
  const [id, select] = createSignal<string | undefined>("a");
  const [ws, setWs] = createSignal<string | undefined>("/repo/lector");
  const vcs = createRoot((cleanup) => {
    dispose = cleanup;
    return useSessionVcs(id, ws);
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(vcs()?.branch).toBe("main");

  // Same workspace: keep showing "main" while the new session's read is in flight.
  select("b");
  expect(vcs()?.branch).toBe("main");
  resolveSecond({ branch: "main" });
  await vi.advanceTimersByTimeAsync(0);
  expect(vcs()?.branch).toBe("main");

  // Different workspace: clear immediately so the old repo's branch does not leak.
  setWs("/repo/other");
  select("c");
  expect(vcs()).toBeUndefined();
  await vi.advanceTimersByTimeAsync(0);
  expect(vcs()?.branch).toBe("dev");
});
