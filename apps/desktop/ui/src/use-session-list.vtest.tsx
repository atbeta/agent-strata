import type { ArchiveSummaryPage } from "@agent-strata/api";
import { afterEach, expect, test, vi } from "vitest";
import { createSignal } from "solid-js";
import { render } from "solid-js/web";
import { emptySessionView, type Turn } from "@agent-strata/projector";
import type { SessionRow } from "./api";
import { ArchivedSection } from "./archived-section";
import { t } from "./i18n";
import { useSessionList, type SessionListCtl } from "./use-session-list";
import { filesKeyOf, peekView, rememberView } from "./view-cache";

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

function archiveResponse(page: ArchiveSummaryPage) {
  return Promise.resolve(Response.json(page));
}

function mountController(
  activeId?: string,
  leave?: () => void,
): { ctl: SessionListCtl; requests: () => number } {
  let requests = 0;
  vi.stubGlobal("fetch", (input: RequestInfo | URL) => {
    const url = String(input);
    // The archive band has its own read; the tests here count page requests.
    if (url.includes("archived=1")) return archiveResponse({ sessions: [], more: false });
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
  expect(ctl.actionErr()).toContain("无法删除会话");
  expect(ctl.actionErr()).not.toContain("backend refused");
  expect(requests()).toBe(1);
});

test("the lens range asks for the recent or the wide page, and reset returns to recent", async () => {
  const urls: string[] = [];
  vi.stubGlobal("fetch", (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("archived=1")) return archiveResponse({ sessions: [], more: false });
    urls.push(url);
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
  await vi.waitFor(() => expect(ctl!.scopeCapped()).toBe(true));

  ctl!.clearLens();
  await vi.waitFor(() => expect(urls).toHaveLength(3));
  expect(urls[2]).toContain("limit=200&roots=1");
  expect(ctl!.scopeCapped()).toBe(false);
});

test("archived roots come from their own read, not the sidebar page", async () => {
  const urls: string[] = [];
  const archivedRow: ArchiveSummaryPage["sessions"][number] = {
    archived: true,
    summary: {
      ...row.summary,
      session_id: "opencode:z",
      workspace: "/elsewhere",
      title: "old archive",
      last_ts: "2024-01-01T00:00:00Z",
    },
  };
  vi.stubGlobal("fetch", (input: RequestInfo | URL) => {
    const url = String(input);
    urls.push(url);
    if (url.includes("archived=1")) return archiveResponse({ sessions: [archivedRow], more: false });
    return Promise.resolve(
      Response.json({
        sessions: [row],
        aggregate: { total: { cost_usd: 0, input: 0, output: 0 } },
        more: false,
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
  await vi.waitFor(() => expect(ctl!.archived()).toHaveLength(1));
  expect(ctl!.archived()[0]!.summary.session_id).toBe("opencode:z");
  expect(ctl!.archived()[0]!.summary.workspace).toBe("/elsewhere");
  expect(urls.some((url) => url.includes("archived=1") && url.includes("roots=1") && url.includes("summary=1"))).toBe(true);
});

test("the archive loads older summaries on demand and skips activity refreshes", async () => {
  const offsets: number[] = [];
  let pageReads = 0;
  let restored = false;
  let offline = false;
  vi.stubGlobal("fetch", (input: RequestInfo | URL) => {
    const query = new URL(String(input), "http://localhost").searchParams;
    if (query.get("archived") !== "1") {
      pageReads++;
      return Promise.resolve(Response.json({ sessions: [row] }));
    }
    const offset = Number(query.get("offset"));
    offsets.push(offset);
    if (offline) return Promise.resolve(new Response(null, { status: 503 }));
    const more = !restored && offset === 0;
    const title = more ? "Recent archive" : "Older archive";
    return archiveResponse({
      sessions: [{ summary: { ...row.summary, title, session_id: title }, archived: true }],
      more,
      nextOffset: more ? 1 : undefined,
    });
  });
  const host = document.createElement("div");
  document.body.appendChild(host);
  let ctl: SessionListCtl;
  dispose = render(() => {
    ctl = useSessionList({ extraDirs: () => [], clock: () => 0, activeId: () => undefined });
    return <ArchivedSection list={ctl} now={() => 0} onOpen={() => {}} />;
  }, host);
  await vi.waitFor(() => expect(host.textContent).toContain("1+"));
  host.querySelector<HTMLButtonElement>("button[aria-expanded]")!.click();
  expect(host.textContent).toContain("Recent archive");
  const more = [...host.querySelectorAll("button")].find((b) => b.textContent === t("sidebar.archived.more"));
  more!.click();
  await vi.waitFor(() => expect(host.textContent).toContain("Older archive"));
  expect(host.textContent).toContain("Recent archive");
  expect(host.textContent).not.toContain(t("sidebar.archived.more"));
  ctl!.refetch({ activityOnly: true });
  await vi.waitFor(() => expect(pageReads).toBe(2));
  expect(offsets).toEqual([0, 1]);
  // A failed refresh keeps the last good rows. Activity refreshes do not
  // hammer the failing archive endpoint; retrying after a restore replaces
  // the loaded range, including the row that moved up a page.
  offline = true;
  ctl!.refetch();
  await vi.waitFor(() => expect(host.textContent).toContain(t("error.sessionList")));
  expect(host.textContent).toContain("Older archive");
  ctl!.refetch({ activityOnly: true });
  await vi.waitFor(() => expect(pageReads).toBe(4));
  expect(offsets).toEqual([0, 1, 0]);
  offline = false;
  restored = true;
  const retry = [...host.querySelectorAll("button")].find((b) => b.textContent?.includes(t("common.retry")));
  retry!.click();
  await vi.waitFor(() => expect(host.textContent).not.toContain("Recent archive"));
  expect(host.textContent).toContain("Older archive");
  expect(offsets).toEqual([0, 1, 0, 0]);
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
  expect(ctl!.groups()[0]).toMatchObject({ loaded: 2, total: 2 });
});

test("a pinned root counts as loaded for its directory's tally", async () => {
  const second: SessionRow = {
    ...row,
    summary: { ...row.summary, session_id: "opencode:b", title: "B" },
  };
  vi.stubGlobal("fetch", () =>
    Promise.resolve(
      Response.json({
        sessions: [row, second],
        aggregate: { total: { cost_usd: 0, input: 0, output: 0 } },
        more: false,
      }),
    ),
  );
  const host = document.createElement("div");
  document.body.appendChild(host);
  let ctl: SessionListCtl | undefined;
  dispose = render(() => {
    ctl = useSessionList({
      extraDirs: () => [],
      dirSessions: () => new Map([["/repo", 2]]),
      clock: () => 0,
      activeId: () => undefined,
    });
    return <></>;
  }, host);
  await vi.waitFor(() => expect(ctl!.groups()).toHaveLength(1));
  expect(ctl!.groups()[0]).toMatchObject({ count: 2, loaded: 2, total: 2 });

  ctl!.togglePinned("opencode:b");
  await vi.waitFor(() => expect(ctl!.groups().some((group) => group.key === "__pinned__")).toBe(true));
  const project = ctl!.groups().find((group) => group.key === "/repo")!;
  expect(project).toMatchObject({ count: 2, loaded: 2, total: 1 });
});

test("a group's tally count follows a later workspace count", async () => {
  const [tally, setTally] = createSignal(2);
  vi.stubGlobal("fetch", () =>
    Promise.resolve(
      Response.json({
        sessions: [row],
        aggregate: { total: { cost_usd: 0, input: 0, output: 0 } },
        more: false,
      }),
    ),
  );
  const host = document.createElement("div");
  document.body.appendChild(host);
  let ctl: SessionListCtl | undefined;
  dispose = render(() => {
    ctl = useSessionList({
      extraDirs: () => [],
      dirSessions: () => new Map([["/repo", tally()]]),
      clock: () => 0,
      activeId: () => undefined,
    });
    return <></>;
  }, host);
  await vi.waitFor(() => expect(ctl!.groups()[0]?.count).toBe(2));
  setTally(5);
  await vi.waitFor(() => expect(ctl!.groups()[0]?.count).toBe(5));
});

test("a failed directory read returns its button and a retry succeeds", async () => {
  const older: SessionRow = {
    ...row,
    summary: { ...row.summary, session_id: "opencode:b", title: "B" },
  };
  let offline = true;
  vi.stubGlobal("fetch", (input: RequestInfo | URL) => {
    if (String(input).includes("workspace=")) {
      return offline
        ? Promise.reject(new TypeError("offline"))
        : Promise.resolve(Response.json({ sessions: [row, older], more: false }));
    }
    return Promise.resolve(
      Response.json({
        sessions: [row],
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
      dirSessions: () => new Map([["/repo", 2]]),
      clock: () => 0,
      activeId: () => undefined,
    });
    return <></>;
  }, host);
  await vi.waitFor(() => expect(ctl!.groups()).toHaveLength(1));

  await ctl!.loadDirectory("/repo");
  expect(ctl!.dirLoaded("/repo")).toBe(false);
  expect(ctl!.dirLoading("/repo")).toBe(false);
  offline = false;
  await ctl!.loadDirectory("/repo");
  expect(ctl!.dirLoaded("/repo")).toBe(true);
  expect(ctl!.dirLoading("/repo")).toBe(false);
  expect(ctl!.groups()[0]!.rows).toHaveLength(2);
});

test("directory loading stays separate from loaded while in flight and deduplicates concurrent calls", async () => {
  const older: SessionRow = {
    ...row,
    summary: { ...row.summary, session_id: "opencode:b", title: "B" },
  };
  let release!: (res: Response) => void;
  let dirFetches = 0;
  vi.stubGlobal("fetch", (input: RequestInfo | URL) => {
    if (String(input).includes("workspace=")) {
      dirFetches += 1;
      return new Promise<Response>((resolve) => {
        release = resolve;
      });
    }
    return Promise.resolve(
      Response.json({
        sessions: [row],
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
      dirSessions: () => new Map([["/repo", 2]]),
      clock: () => 0,
      activeId: () => undefined,
    });
    return <></>;
  }, host);
  await vi.waitFor(() => expect(ctl!.groups()).toHaveLength(1));

  const first = ctl!.loadDirectory("/repo");
  const second = ctl!.loadDirectory("/repo");
  expect(ctl!.dirLoading("/repo")).toBe(true);
  expect(ctl!.dirLoaded("/repo")).toBe(false);
  await vi.waitFor(() => expect(dirFetches).toBe(1));

  release(Response.json({ sessions: [row, older], more: false }));
  await Promise.all([first, second]);
  expect(ctl!.dirLoading("/repo")).toBe(false);
  expect(ctl!.dirLoaded("/repo")).toBe(true);
  expect(ctl!.groups()[0]!.rows).toHaveLength(2);
});


test("project pins lead in pin order without changing the ordinary activity order", async () => {
  const recent: SessionRow = {
    ...row,
    summary: { ...row.summary, session_id: "opencode:recent", workspace: "/recent", last_ts: "2026-02-01T00:00:00Z" },
  };
  const older: SessionRow = {
    ...row,
    summary: { ...row.summary, session_id: "opencode:older", workspace: "/older", last_ts: "2026-01-01T00:00:00Z" },
  };
  vi.stubGlobal("fetch", () => Promise.resolve(Response.json({
    sessions: [recent, older],
    aggregate: { total: { cost_usd: 0, input: 0, output: 0 } },
  })));
  const [pins, setPins] = createSignal<string[]>(["/empty"]);
  const host = document.createElement("div");
  document.body.appendChild(host);
  let ctl: SessionListCtl | undefined;
  dispose = render(() => {
    ctl = useSessionList({
      extraDirs: () => ["/empty"],
      projectPins: pins,
      clock: () => 0,
      activeId: () => undefined,
    });
    return <></>;
  }, host);
  await vi.waitFor(() => expect(ctl!.groups()).toHaveLength(3));
  expect(ctl!.groups().map((group) => group.key)).toEqual(["/empty", "/recent", "/older"]);
  expect(ctl!.groups()[0]).toMatchObject({ pinned: true, total: 0 });

  setPins(["/older", "/empty"]);
  expect(ctl!.groups().map((group) => group.key)).toEqual(["/older", "/empty", "/recent"]);
  expect(ctl!.groups().map((group) => group.pinned)).toEqual([true, true, false]);

  setPins(["/empty"]);
  expect(ctl!.groups().map((group) => group.key)).toEqual(["/empty", "/recent", "/older"]);
  expect(ctl!.groups().map((group) => group.pinned)).toEqual([true, false, false]);

  // Pinning the first project can change only its mark, with no reorder.
  setPins([]);
  setPins(["/recent"]);
  expect(ctl!.groups()[0]).toMatchObject({ key: "/recent", pinned: true });
  setPins([]);
  expect(ctl!.groups()[0]).toMatchObject({ key: "/recent", pinned: false });
});

test("directories this window opened lead unpinned projects below pins, newest first", async () => {
  const active: SessionRow = {
    ...row,
    summary: { ...row.summary, session_id: "opencode:active", workspace: "/active", last_ts: "2026-02-01T00:00:00Z" },
  };
  const pinned: SessionRow = {
    ...row,
    summary: { ...row.summary, session_id: "opencode:pinned", workspace: "/pinned", last_ts: "2026-01-01T00:00:00Z" },
  };
  vi.stubGlobal("fetch", () =>
    Promise.resolve(
      Response.json({
        sessions: [active, pinned],
        aggregate: { total: { cost_usd: 0, input: 0, output: 0 } },
      }),
    ),
  );
  const [added, setAdded] = createSignal<string[]>(["/fresh-a"]);
  const host = document.createElement("div");
  document.body.appendChild(host);
  let ctl: SessionListCtl | undefined;
  dispose = render(() => {
    ctl = useSessionList({
      extraDirs: () => ["/off-page", ...added()],
      freshDirs: added,
      dirSessions: () => new Map([["/off-page", 6]]),
      projectPins: () => ["/pinned"],
      clock: () => 0,
      activeId: () => undefined,
    });
    return <></>;
  }, host);
  await vi.waitFor(() => expect(ctl!.groups().map((g) => g.key)).toEqual([
    "/pinned",
    "/fresh-a",
    "/active",
    "/off-page",
  ]));

  setAdded(["/fresh-a", "/fresh-b"]);
  expect(ctl!.groups().map((g) => g.key)).toEqual([
    "/pinned",
    "/fresh-b",
    "/fresh-a",
    "/active",
    "/off-page",
  ]);
});

test("an empty bookmark from an earlier window keeps its ordinary place", async () => {
  const active: SessionRow = {
    ...row,
    summary: { ...row.summary, session_id: "opencode:active", workspace: "/active", last_ts: "2026-02-01T00:00:00Z" },
  };
  vi.stubGlobal("fetch", () =>
    Promise.resolve(
      Response.json({
        sessions: [active],
        aggregate: { total: { cost_usd: 0, input: 0, output: 0 } },
      }),
    ),
  );
  const host = document.createElement("div");
  document.body.appendChild(host);
  let ctl: SessionListCtl | undefined;
  dispose = render(() => {
    ctl = useSessionList({
      extraDirs: () => ["/old-bookmark"],
      // Nothing was opened in this window, so nothing earns the lift: an old
      // empty bookmark must not sit above a project with live sessions.
      freshDirs: () => [],
      dirSessions: () => new Map(),
      clock: () => 0,
      activeId: () => undefined,
    });
    return <></>;
  }, host);
  await vi.waitFor(() => expect(ctl!.groups().map((g) => g.key)).toEqual(["/active", "/old-bookmark"]));
});

test("a background session that finishes revalidates its cached view", async () => {
  const id = "opencode:bg-cache-finish";
  const stale = emptySessionView(id, "opencode");
  stale.busy = true;
  stale.turns = [
    {
      turn_id: "t0",
      user: [{ type: "text", text: "hello" }],
      assistant: [],
      tool_calls: [],
    } as Turn,
  ];
  rememberView(id, stale, filesKeyOf(stale));
  let busy = true;
  const urls: string[] = [];
  vi.stubGlobal("fetch", (input: RequestInfo | URL) => {
    const url = String(input);
    urls.push(url);
    if (url.includes("/view?tail=")) {
      const fresh = { ...stale, busy: false };
      const { files_changed, ...rest } = fresh;
      return Promise.resolve(
        Response.json({
          ...rest,
          turn_offset: 0,
          prev_turn_id: null,
          files_key: "1:1",
          files_changed,
        }),
      );
    }
    return Promise.resolve(
      Response.json({
        sessions: [{ ...row, summary: { ...row.summary, session_id: id }, busy, status: busy ? "active" : "error" }],
        aggregate: { total: { cost_usd: 0, input: 0, output: 0 } },
        more: false,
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

  await vi.waitFor(() => expect(ctl!.sessions()).toHaveLength(1));
  expect(peekView(id)?.view.busy).toBe(true);

  busy = false;
  await ctl!.refetch();
  await vi.waitFor(() => expect(peekView(id)?.view.busy).toBe(false));
  expect(urls.some((url) => url.includes("/sessions/opencode%3Abg-cache-finish/view?tail=3"))).toBe(true);
});

test("expanding the last off-page directory keeps the project order stable", async () => {
  const recent: SessionRow = {
    ...row,
    summary: { ...row.summary, session_id: "opencode:recent", workspace: "/recent", last_ts: "2026-03-01T00:00:00Z" },
  };
  const midRow: SessionRow = {
    ...row,
    summary: { ...row.summary, session_id: "opencode:mid", workspace: "/mid", last_ts: "2026-02-01T00:00:00Z" },
  };
  const oldestRow: SessionRow = {
    ...row,
    summary: { ...row.summary, session_id: "opencode:oldest", workspace: "/oldest", last_ts: "2026-01-01T00:00:00Z" },
  };
  vi.stubGlobal("fetch", (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("workspace=%2Foldest")) return Promise.resolve(Response.json({ sessions: [oldestRow], more: false }));
    if (url.includes("workspace=%2Fmid")) return Promise.resolve(Response.json({ sessions: [midRow], more: false }));
    return Promise.resolve(
      Response.json({
        sessions: [recent],
        aggregate: { total: { cost_usd: 0, input: 0, output: 0 } },
        more: true,
      }),
    );
  });
  const host = document.createElement("div");
  document.body.appendChild(host);
  let ctl: SessionListCtl | undefined;
  dispose = render(() => {
    ctl = useSessionList({
      extraDirs: () => ["/oldest", "/empty", "/mid"],
      dirSessions: () => new Map([["/recent", 1], ["/mid", 2], ["/oldest", 3]]),
      dirLastTs: () =>
        new Map([
          ["/recent", "2026-03-01T00:00:00Z"],
          ["/mid", "2026-02-01T00:00:00Z"],
          ["/oldest", "2026-01-01T00:00:00Z"],
        ]),
      clock: () => 0,
      activeId: () => undefined,
    });
    return <></>;
  }, host);
  await vi.waitFor(() =>
    expect(ctl!.groups().map((g) => g.key)).toEqual(["/recent", "/mid", "/oldest", "/empty"]),
  );

  await ctl!.loadDirectory("/oldest");
  expect(ctl!.groups().map((g) => g.key)).toEqual(["/recent", "/mid", "/oldest", "/empty"]);
  expect(ctl!.groups().find((g) => g.key === "/oldest")?.rows.map((r) => r.summary.session_id)).toEqual([
    "opencode:oldest",
  ]);

  await ctl!.loadDirectory("/mid");
  expect(ctl!.groups().map((g) => g.key)).toEqual(["/recent", "/mid", "/oldest", "/empty"]);
});

test("expanding an off-page directory whose newest session is pinned does not move it", async () => {
  const pinnedInA: SessionRow = {
    ...row,
    summary: { ...row.summary, session_id: "opencode:a-pin", workspace: "/proj-a", last_ts: "2026-03-01T00:00:00Z" },
  };
  const olderInA: SessionRow = {
    ...row,
    summary: { ...row.summary, session_id: "opencode:a-old", workspace: "/proj-a", last_ts: "2026-01-01T00:00:00Z" },
  };
  vi.stubGlobal("fetch", (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("workspace=%2Fproj-a")) {
      return Promise.resolve(Response.json({ sessions: [pinnedInA, olderInA], more: false }));
    }
    return Promise.resolve(
      Response.json({
        sessions: [pinnedInA],
        aggregate: { total: { cost_usd: 0, input: 0, output: 0 } },
        more: true,
      }),
    );
  });
  const host = document.createElement("div");
  document.body.appendChild(host);
  let ctl: SessionListCtl | undefined;
  dispose = render(() => {
    ctl = useSessionList({
      extraDirs: () => ["/proj-a", "/proj-b"],
      dirSessions: () => new Map([["/proj-a", 2], ["/proj-b", 1]]),
      dirLastTs: () =>
        new Map([
          ["/proj-a", "2026-03-01T00:00:00Z"],
          ["/proj-b", "2026-02-01T00:00:00Z"],
        ]),
      clock: () => 0,
      activeId: () => undefined,
    });
    return <></>;
  }, host);
  await vi.waitFor(() => expect(ctl!.groups().map((g) => g.key)).toEqual(["/proj-a", "/proj-b"]));

  ctl!.togglePinned("opencode:a-pin");
  await vi.waitFor(() =>
    expect(ctl!.groups().map((g) => g.key)).toEqual(["__pinned__", "/proj-a", "/proj-b"]),
  );

  await ctl!.loadDirectory("/proj-a");
  expect(ctl!.groups().map((g) => g.key)).toEqual(["__pinned__", "/proj-a", "/proj-b"]);
  expect(ctl!.groups().find((g) => g.key === "/proj-a")?.rows.map((r) => r.summary.session_id)).toEqual([
    "opencode:a-old",
  ]);
});
