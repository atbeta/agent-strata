import { afterEach, describe, expect, test, vi } from "vitest";
import { createRoot, createSignal } from "solid-js";
import type { Route } from "./routes";
import type { ConnectionsCtl } from "./use-connections";
import type { SessionListCtl } from "./use-session-list";
import type { WorkspaceCtl } from "./use-workspace";

const mocks = vi.hoisted(() => ({
  createWorktree: vi.fn(),
  removeWorktree: vi.fn(),
  apiFetch: vi.fn(),
}));

vi.mock("./api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./api")>();
  return {
    ...actual,
    createWorktree: (...args: unknown[]) => mocks.createWorktree(...args),
    removeWorktree: (...args: unknown[]) => mocks.removeWorktree(...args),
    apiFetch: (...args: unknown[]) => mocks.apiFetch(...args),
  };
});

import { useSessionLifecycle } from "./use-session-lifecycle";

let dispose: (() => void) | undefined;

afterEach(() => {
  dispose?.();
  dispose = undefined;
  mocks.createWorktree.mockReset();
  mocks.removeWorktree.mockReset();
  mocks.apiFetch.mockReset();
});

describe("worktree session creation lifecycle", () => {
  test("tracks worktree -> session stages, clears on finish, and prevents concurrent double creation", async () => {
    let resolveWorktree!: (v: { directory: string; branch: string; repo: string }) => void;
    let resolveSession!: (v: Response) => void;
    mocks.createWorktree.mockImplementation(
      () => new Promise((r) => { resolveWorktree = r; }),
    );
    mocks.apiFetch.mockImplementation(
      () => new Promise((r) => { resolveSession = r; }),
    );

    const [route] = createSignal<Route>({ name: "fleet" });
    const [compareWith, setCompareWith] = createSignal<string | undefined>();
    const [, setFocusSession] = createSignal<string | undefined>();

    const connsData = Object.assign(
      () => ({
        connections: [
          {
            id: "c1",
            backend: "opencode",
            baseUrl: "http://127.0.0.1:4096",
            tier: "local" as const,
            capabilities: { prompt: true, abort: true, models: true, agents: true, import: true },
          },
        ],
      }),
      { loading: false, error: undefined },
    );

    const listData = Object.assign(() => ({ sessions: [], aggregate: { total: { cost_usd: 0, input: 0, output: 0 } } }), {
      loading: false,
      error: undefined,
    });

    const list = {
      data: listData,
      library: () => [],
      archived: () => [],
      sessions: () => [],
      sessionWorkspace: () => undefined,
      setActionErr: vi.fn(),
      refetch: vi.fn(),
    } as unknown as SessionListCtl;

    const ws = {
      lastDir: () => "/repo",
      hiddenDirs: () => new Set<string>(),
      rememberDir: vi.fn(),
      setProjectHidden: vi.fn(),
      refetchWs: vi.fn(),
    } as unknown as WorkspaceCtl;

    const conns = {
      conns: connsData,
      phase: () => "connected",
      newSessionConnection: () => "c1",
      setConnErr: vi.fn(),
    } as unknown as ConnectionsCtl;

    let lifecycle!: ReturnType<typeof useSessionLifecycle>;
    dispose = createRoot((cleanup) => {
      lifecycle = useSessionLifecycle({
        route,
        activeId: () => undefined,
        ready: () => true,
        list,
        ws,
        conns,
        compareWith,
        setCompareWith,
        setFocusSession,
      });
      return cleanup;
    });

    // First click enters "worktree" stage; second click while running is ignored.
    lifecycle.requestNewSession("/repo", true);
    lifecycle.requestNewSession("/repo", true);
    expect(mocks.createWorktree).toHaveBeenCalledTimes(1);
    expect(lifecycle.worktreeJob()).toEqual({ dir: "/repo", stage: "worktree" });

    // Worktree completes -> transitions to "session" stage.
    resolveWorktree({ directory: "/repo-wt-1", branch: "feat/wt", repo: "/repo" });
    await Promise.resolve();
    await Promise.resolve();
    expect(lifecycle.worktreeJob()).toEqual({ dir: "/repo", stage: "session" });

    // Session creation finishes -> clears job state.
    resolveSession(new Response(JSON.stringify({ id: "opencode:ses_1" }), { status: 200 }));
    await new Promise((r) => setTimeout(r, 10));
    expect(lifecycle.worktreeJob()).toBeUndefined();
    expect(ws.refetchWs).toHaveBeenCalledTimes(1);
  });
});
