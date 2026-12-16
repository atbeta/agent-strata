import { afterEach, expect, test, vi } from "vitest";
import { render } from "solid-js/web";
import type { SessionRow } from "./api";
import { useSessionList, type SessionListCtl } from "./use-session-list";

let dispose: (() => void) | undefined;

afterEach(() => {
  dispose?.();
  dispose = undefined;
  vi.unstubAllGlobals();
  localStorage.clear();
  location.hash = "";
  document.body.innerHTML = "";
});

const row: SessionRow = {
  summary: {
    session_id: "opencode:a",
    backend: "opencode",
    workspace: "/repo",
    title: "A",
    started_at: "2026-01-01T00:00:00Z",
    last_ts: "2026-01-01T00:00:00Z",
    last_seq: 1,
  },
  status: "idle",
  totals: { input: 0, output: 0, cost_usd: 0, tool_calls: 0, cache_read: 0, cache_write: 0 },
};

function mountController(
  activeId?: string,
  leave?: () => void,
): { ctl: SessionListCtl; requests: () => number } {
  let requests = 0;
  vi.stubGlobal("fetch", () => {
    requests += 1;
    return Promise.resolve(
      Response.json({ sessions: [row], aggregate: { total: { cost_usd: 0, input: 0, output: 0 } } }),
    );
  });
  const host = document.createElement("div");
  document.body.appendChild(host);
  let ctl: SessionListCtl | undefined;
  dispose = render(() => {
    ctl = useSessionList({ extraDirs: () => [], clock: () => 0, activeId: () => activeId, leave });
    return <></>;
  }, host);
  return { ctl: ctl!, requests: () => requests };
}

test("a background delete keeps the pending row visible until it succeeds", async () => {
  const { ctl, requests } = mountController("opencode:a");
  await vi.waitFor(() => expect(ctl.sessions()).toHaveLength(1));
  let finish: (() => void) | undefined;
  const pending = ctl.runDelete("opencode:a", () => new Promise<void>((resolve) => {
    finish = resolve;
  }));

  expect(ctl.isDeleting("opencode:a")).toBe(true);
  expect(ctl.sessions()).toHaveLength(1);
  expect(location.hash).toBe("#/");

  finish!();
  await pending;
  expect(ctl.isDeleting("opencode:a")).toBe(false);
  expect(ctl.sessions()).toHaveLength(0);
  expect(requests()).toBe(1);
});

test("deleting the open session leaves through the window, in the same frame as the confirm", async () => {
  const leave = vi.fn();
  const { ctl } = mountController("opencode:a", leave);
  await vi.waitFor(() => expect(ctl.sessions()).toHaveLength(1));
  const pending = ctl.runDelete("opencode:a", () => new Promise<void>(() => {}));
  // Before the delete is even sent: the screen moves now, not on the next hashchange.
  expect(leave).toHaveBeenCalledTimes(1);
  void pending;
});

test("a failed background delete restores the row without another list request", async () => {
  const { ctl, requests } = mountController();
  await vi.waitFor(() => expect(ctl.sessions()).toHaveLength(1));

  await ctl.runDelete("opencode:a", () => Promise.reject(new Error("backend refused")));

  expect(ctl.isDeleting("opencode:a")).toBe(false);
  expect(ctl.sessions()).toHaveLength(1);
  expect(ctl.actionErr()).toBe("backend refused");
  expect(requests()).toBe(1);
});

test("the lens range asks for the recent or the wide page, and reset returns to recent", async () => {
  const urls: string[] = [];
  vi.stubGlobal("fetch", (input: RequestInfo | URL) => {
    urls.push(String(input));
    return Promise.resolve(
      Response.json({
        sessions: [],
        aggregate: { total: { cost_usd: 0, input: 0, output: 0 } },
        more: true,
      }),
    );
  });
  const host = document.createElement("div");
  document.body.appendChild(host);
  let ctl: SessionListCtl | undefined;
  dispose = render(() => {
    ctl = useSessionList({ extraDirs: () => [], clock: () => 0, activeId: () => undefined });
    return <></>;
  }, host);
  await vi.waitFor(() => expect(urls).toHaveLength(1));
  expect(urls[0]).toContain("limit=200&roots=1");
  expect(ctl!.scopeCapped()).toBe(false);

  ctl!.setScope("all");
  await vi.waitFor(() => expect(urls).toHaveLength(2));
  expect(urls[1]).toContain("limit=2000&roots=1");
  expect(ctl!.scopeCapped()).toBe(true);

  ctl!.clearLens();
  await vi.waitFor(() => expect(urls).toHaveLength(3));
  expect(urls[2]).toContain("limit=200&roots=1");
  expect(ctl!.scopeCapped()).toBe(false);
});

test("a project's older sessions load on demand and fill its group", async () => {
  const urls: string[] = [];
  const older: SessionRow = {
    ...row,
    summary: { ...row.summary, session_id: "opencode:b", last_ts: "2025-12-31T00:00:00Z", title: "B" },
  };
  vi.stubGlobal("fetch", (input: RequestInfo | URL) => {
    const url = String(input);
    urls.push(url);
    return Promise.resolve(
      Response.json({
        sessions: url.includes("workspace=") ? [row, older] : [row],
        aggregate: { total: { cost_usd: 0, input: 0, output: 0 } },
        more: false,
      }),
    );
  });
  const host = document.createElement("div");
  document.body.appendChild(host);
  let ctl: SessionListCtl | undefined;
  dispose = render(() => {
    ctl = useSessionList({
      extraDirs: () => [],
      dirSessions: () => new Map([["/repo", 5]]),
      clock: () => 0,
      activeId: () => undefined,
    });
    return <></>;
  }, host);
  await vi.waitFor(() => expect(ctl!.groups()).toHaveLength(1));
  expect(ctl!.groups()[0]).toMatchObject({ count: 5, total: 1 });
  expect(ctl!.groups()[0]!.rows).toHaveLength(1);
  expect(ctl!.dirLoaded("/repo")).toBe(false);

  await ctl!.loadDirectory("/repo");
  expect(urls.at(-1)).toContain("limit=2000&roots=1&workspace=%2Frepo");
  expect(ctl!.dirLoaded("/repo")).toBe(true);
  expect(ctl!.groups()[0]!.rows).toHaveLength(2);
});
