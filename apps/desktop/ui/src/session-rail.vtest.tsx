import { afterEach, expect, test, vi } from "vitest";
import { createSignal } from "solid-js";
import { render } from "solid-js/web";
import type { SessionView } from "./api";
import type { DevProcesses } from "./dev-processes";
import { Guarded } from "./error-boundary";
import { FileBrowser } from "./files";
import { setLocale } from "./i18n";
import { SessionRail } from "./session-rail";

let dispose: (() => void) | undefined;

afterEach(() => {
  dispose?.();
  dispose = undefined;
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

const emptyView: SessionView = {
  session_id: "opencode:s1",
  backend: "opencode",
  title: "Demo",
  workspace: "/repo",
  turns: [],
  files_changed: [],
  busy: false,
  status: "completed",
  orphans: [],
  pending_permissions: [],
  pending_questions: [],
  totals: {
    input: 0,
    output: 0,
    reasoning: 0,
    cache_read: 0,
    cache_write: 0,
    cost_usd: 0,
    tool_calls: 0,
    tool_errors: 0,
    permissions_denied: 0,
  },
};

const emptyDev = {
  processes: Object.assign(() => [], { error: undefined, loading: false }),
  running: () => [],
  count: () => 0,
  commands: () => [],
  stop: async () => {},
  forget: async () => {},
  refetch: async () => [],
} as unknown as DevProcesses;

test("SessionRail does not crash the main error boundary when readVcsDiff throws Failed to fetch", async () => {
  setLocale("zh");
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.stubGlobal("fetch", () => Promise.reject(new TypeError("Failed to fetch")));
  const host = document.createElement("div");
  document.body.appendChild(host);
  dispose = render(
    () => (
      <Guarded scope="main">
        <SessionRail
          sessionId={() => "opencode:s1"}
          view={() => emptyView}
          opencode={() => true}
          open={() => true}
          tab={() => "changes"}
          onSelectTab={() => {}}
          onClose={() => {}}
          onJumpToTurn={() => {}}
          onCite={() => {}}
          vcs={() => ({ branch: "main" })}
          dev={emptyDev}
        />
      </Guarded>
    ),
    host,
  );

  // With a git branch present, SessionRail defaults to uncommitted git diff and handles fetch failure cleanly.
  await vi.waitFor(() => expect(host.textContent).toContain("重试"));
  expect(host.textContent).not.toContain("这一块出错了");
});

test("FileBrowser does not crash the main error boundary when listFiles throws Failed to fetch", async () => {
  setLocale("zh");
  vi.stubGlobal("fetch", () => Promise.reject(new TypeError("Failed to fetch")));
  const host = document.createElement("div");
  document.body.appendChild(host);
  dispose = render(
    () => (
      <Guarded scope="main">
        <FileBrowser sessionId="opencode:s1" />
      </Guarded>
    ),
    host,
  );

  await vi.waitFor(() => expect(host.textContent).toContain("无法读取"));
  expect(host.textContent).not.toContain("这一块出错了");
});

test("SessionRail refreshes git diff on demand from the secondary bar", async () => {
  setLocale("zh");
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  let calls = 0;
  vi.stubGlobal("fetch", () => {
    calls += 1;
    return Promise.resolve(
      Response.json([{ file: "src/app.ts", status: "modified", additions: calls, deletions: 0, patch: "+line" }]),
    );
  });
  const host = document.createElement("div");
  document.body.appendChild(host);
  dispose = render(
    () => (
      <SessionRail
        sessionId={() => "opencode:s1"}
        view={() => emptyView}
        opencode={() => true}
        open={() => true}
        tab={() => "changes"}
        onSelectTab={() => {}}
        onClose={() => {}}
        onJumpToTurn={() => {}}
        onCite={() => {}}
        vcs={() => ({ branch: "main" })}
        dev={emptyDev}
      />
    ),
    host,
  );

  await vi.waitFor(() => expect(calls).toBe(1));
  await vi.waitFor(() => expect(host.textContent).toContain("app.ts"));

  const refresh = host.querySelector<HTMLButtonElement>('button[aria-label="刷新改动"]');
  expect(refresh).toBeTruthy();
  refresh!.click();
  await vi.waitFor(() => expect(calls).toBe(2));
});

test("SessionRail reads no working-tree diff while the panel is closed", async () => {
  setLocale("zh");
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  let calls = 0;
  vi.stubGlobal("fetch", () => {
    calls += 1;
    return Promise.resolve(Response.json([]));
  });
  const [open, setOpen] = createSignal(false);
  const host = document.createElement("div");
  document.body.appendChild(host);
  dispose = render(
    () => (
      <SessionRail
        sessionId={() => "opencode:s1"}
        view={() => emptyView}
        opencode={() => true}
        open={open}
        tab={() => "changes"}
        onSelectTab={() => {}}
        onClose={() => {}}
        onJumpToTurn={() => {}}
        onCite={() => {}}
        vcs={() => ({ branch: "main" })}
        dev={emptyDev}
      />
    ),
    host,
  );

  // The rail mounts with the session whether or not the reader asked for it;
  // the read waits for the panel.
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(calls).toBe(0);

  setOpen(true);
  await vi.waitFor(() => expect(calls).toBe(1));
});
