import { beforeEach, expect, test, vi } from "vitest";
import { createSignal } from "solid-js";
import { render } from "solid-js/web";
import { CommandPalette } from "./palette";
import { registerCommand } from "./commands";
import type { GlobalSearchResponse } from "./api";
import { readSearchHistory, rememberSearch } from "./search-history";

beforeEach(() => localStorage.clear());

Element.prototype.scrollIntoView ??= () => {};

const response: GlobalSearchResponse = {
  sessions: [
    {
      summary: {
        session_id: "opencode:s1",
        backend: "opencode",
        title: "定时任务功能设计",
        workspace: "/work/agent-strata",
        started_at: "2026-10-18T09:00:00.000Z",
        last_ts: "2026-10-18T10:00:00.000Z",
        last_seq: 3,
      },
      archived: false,
      title_match: "exact",
      match_count: 4,
      hits: ["第一条\u0001定时任务\u0002片段", "第二条\u0001定时任务\u0002片段", "第三条\u0001定时任务\u0002片段"].map((snippet, i) => ({
        event_id: `e${i}`,
        seq: i + 1,
        ts: "2026-10-18T10:00:00.000Z",
        type: "turn.user",
        turn_id: "t1",
        message_id: null,
        call_id: null,
        snippet,
      })),
      hits_truncated: false,
    },
  ],
  more: false,
  partial: false,
  syncing: false,
};

test("session cards expand server snippets and open the hit with its query", async () => {
  const host = document.body.appendChild(document.createElement("div"));
  const onOpenHit = vi.fn();
  const onClose = vi.fn();
  const dispose = render(
    () => (
      <CommandPalette
        open
        onClose={onClose}
        query="定时任务"
        onQuery={() => {}}
        kind="title"
        onKind={() => {}}
        workspace=""
        workspaces={["/work/agent-strata"]}
        onWorkspace={() => {}}
        archived={false}
        onArchived={() => {}}
        results={response}
        searchFailed={false}
        onRetrySearch={() => {}}
        onLoadMore={() => {}}
        onOpenSession={() => {}}
        onOpenHit={onOpenHit}
      />
    ),
    host,
  );
  try {
    await vi.waitFor(() => expect(document.body.textContent).toContain("定时任务功能设计"));
    expect(document.body.textContent).toContain("第一条定时任务片段");
    expect(document.body.textContent).toContain("第二条定时任务片段");
    expect(document.body.textContent).not.toContain("第三条定时任务片段");
    expect(document.querySelectorAll("mark")).toHaveLength(2);

    const expand = [...document.querySelectorAll("button")].find((button) => button.textContent?.includes("查看另外 1 处匹配"))!;
    expand.click();
    await vi.waitFor(() => expect(document.body.textContent).toContain("第三条定时任务片段"));
    const third = [...document.querySelectorAll("button")].find((button) => button.textContent?.includes("第三条定时任务片段"))!;
    third.click();
    expect(onClose).toHaveBeenCalled();
    expect(onOpenHit).toHaveBeenCalledWith("opencode:s1", "定时任务", response.sessions[0]!.hits[2]);
    expect(readSearchHistory()[0]).toMatchObject({
      query: "定时任务",
      kind: "title",
      workspace: "",
      archived: false,
    });
  } finally {
    dispose();
    host.remove();
  }
});


test("the project scope picker offers the current project by its full path", async () => {
  const host = document.body.appendChild(document.createElement("div"));
  const onWorkspace = vi.fn();
  const dispose = render(
    () => (
      <CommandPalette
        open
        onClose={() => {}}
        query="定时任务"
        onQuery={() => {}}
        kind="title"
        onKind={() => {}}
        workspace=""
        workspaces={["/work/lector"]}
        currentWorkspace="/work/agent-strata"
        onWorkspace={onWorkspace}
        archived={false}
        onArchived={() => {}}
        results={response}
        searchFailed={false}
        onRetrySearch={() => {}}
        onLoadMore={() => {}}
        onOpenSession={() => {}}
      />
    ),
    host,
  );
  try {
    await vi.waitFor(() => expect(document.body.textContent).toContain("全部项目"));
    const trigger = [...document.querySelectorAll("button")].find((button) => button.getAttribute("aria-label") === "全部项目")!;
    trigger.click();
    await vi.waitFor(() => expect(document.body.textContent).toContain("当前项目"));
    expect(document.body.textContent).toContain("/work/agent-strata");
    const current = [...document.querySelectorAll("[role=option]")].find((option) => option.textContent?.includes("当前项目"))!;
    (current as HTMLElement).click();
    expect(onWorkspace).toHaveBeenCalledWith("/work/agent-strata");
  } finally {
    dispose();
    host.remove();
  }
});


test("reopening restores the query, expanded card and result scroll position", async () => {
  const host = document.body.appendChild(document.createElement("div"));
  const [open, setOpen] = createSignal(true);
  const [query, setQuery] = createSignal("定时任务");
  const dispose = render(
    () => (
      <CommandPalette
        open={open()}
        onClose={() => setOpen(false)}
        query={query()}
        onQuery={setQuery}
        kind="title"
        onKind={() => {}}
        workspace=""
        workspaces={["/work/agent-strata"]}
        onWorkspace={() => {}}
        archived={false}
        onArchived={() => {}}
        results={response}
        searchFailed={false}
        onRetrySearch={() => {}}
        onLoadMore={() => {}}
        onOpenSession={() => {}}
      />
    ),
    host,
  );
  try {
    await vi.waitFor(() => expect(document.body.textContent).toContain("定时任务功能设计"));
    const expand = [...document.querySelectorAll("button")].find((button) => button.textContent?.includes("查看另外 1 处匹配"))!;
    expand.click();
    await vi.waitFor(() => expect(document.body.textContent).toContain("第三条定时任务片段"));
    const list = document.querySelector<HTMLElement>("[data-search-results]")!;
    list.scrollTop = 120;
    list.dispatchEvent(new Event("scroll"));

    setOpen(false);
    await Promise.resolve();
    setOpen(true);
    await vi.waitFor(() => {
      expect(document.querySelector("[data-search-results]")).not.toBeNull();
      expect(document.body.textContent).toContain("第三条定时任务片段");
      expect(document.querySelector("input[type=search]")).toHaveProperty("value", "定时任务");
      expect(document.querySelector<HTMLElement>("[data-search-results]")!.scrollTop).toBe(120);
    });
  } finally {
    dispose();
    host.remove();
  }
});

test("an empty query offers recent searches and clearing them", async () => {
  rememberSearch({ query: "定时任务", kind: "message", workspace: "/work/lector", archived: true });
  const host = document.body.appendChild(document.createElement("div"));
  const onQuery = vi.fn();
  const onKind = vi.fn();
  const onWorkspace = vi.fn();
  const onArchived = vi.fn();
  const dispose = render(
    () => (
      <CommandPalette
        open
        onClose={() => {}}
        query=""
        onQuery={onQuery}
        kind="all"
        onKind={onKind}
        workspace=""
        workspaces={["/work/lector"]}
        onWorkspace={onWorkspace}
        archived={false}
        onArchived={onArchived}
        searchFailed={false}
        onRetrySearch={() => {}}
        onLoadMore={() => {}}
        onOpenSession={() => {}}
      />
    ),
    host,
  );
  try {
    await vi.waitFor(() => expect(document.body.textContent).toContain("最近搜索"));
    const recent = [...document.querySelectorAll("button")].find((button) => button.textContent?.includes("定时任务"))!;
    recent.click();
    expect(onQuery).toHaveBeenCalledWith("定时任务");
    expect(onKind).toHaveBeenCalledWith("message");
    expect(onWorkspace).toHaveBeenCalledWith("/work/lector");
    expect(onArchived).toHaveBeenCalledWith(true);

    const clear = [...document.querySelectorAll("button")].find((button) => button.textContent === "清除")!;
    clear.click();
    await vi.waitFor(() => expect(document.body.textContent).not.toContain("最近搜索"));
    expect(readSearchHistory()).toEqual([]);
  } finally {
    dispose();
    host.remove();
  }
});


test("a failed next page keeps the loaded cards and only removes load more", async () => {
  const host = document.body.appendChild(document.createElement("div"));
  const dispose = render(
    () => (
      <CommandPalette
        open
        onClose={() => {}}
        query="定时任务"
        onQuery={() => {}}
        kind="title"
        onKind={() => {}}
        workspace=""
        workspaces={[]}
        onWorkspace={() => {}}
        archived={false}
        onArchived={() => {}}
        results={{ ...response, more: true }}
        searchFailed
        onRetrySearch={() => {}}
        onLoadMore={() => {}}
        onOpenSession={() => {}}
      />
    ),
    host,
  );
  try {
    await vi.waitFor(() => expect(document.body.textContent).toContain("定时任务功能设计"));
    expect(document.body.textContent).toContain("搜索失败");
    expect(document.body.textContent).toContain("重试");
    expect(document.body.textContent).not.toContain("加载更多结果");
  } finally {
    dispose();
    host.remove();
  }
});

test("a failed first search keeps the empty error state", async () => {
  const host = document.body.appendChild(document.createElement("div"));
  const dispose = render(
    () => (
      <CommandPalette
        open
        onClose={() => {}}
        query="定时任务"
        onQuery={() => {}}
        kind="title"
        onKind={() => {}}
        workspace=""
        workspaces={[]}
        onWorkspace={() => {}}
        archived={false}
        onArchived={() => {}}
        searchFailed
        onRetrySearch={() => {}}
        onLoadMore={() => {}}
        onOpenSession={() => {}}
      />
    ),
    host,
  );
  try {
    await vi.waitFor(() => expect(document.body.textContent).toContain("搜索失败"));
    expect(document.body.textContent).not.toContain("定时任务功能设计");
    expect(document.body.textContent).toContain("重试");
  } finally {
    dispose();
    host.remove();
  }
});

test("pressing Enter on a content-only match opens its first hit, while a title match opens the session", async () => {
  const host = document.body.appendChild(document.createElement("div"));
  const onOpenSession = vi.fn();
  const onOpenHit = vi.fn();
  const mixed: GlobalSearchResponse = {
    sessions: [
      { ...response.sessions[0]!, title_match: null },
      {
        ...response.sessions[0]!,
        summary: { ...response.sessions[0]!.summary, session_id: "opencode:s2", title: "定时任务" },
        title_match: "exact",
      },
    ],
    more: false,
    partial: false,
    syncing: false,
  };
  const dispose = render(
    () => (
      <CommandPalette
        open
        onClose={() => {}}
        query="定时任务"
        onQuery={() => {}}
        kind="message"
        onKind={() => {}}
        workspace=""
        workspaces={[]}
        onWorkspace={() => {}}
        archived={false}
        onArchived={() => {}}
        results={mixed}
        searchFailed={false}
        onRetrySearch={() => {}}
        onLoadMore={() => {}}
        onOpenSession={onOpenSession}
        onOpenHit={onOpenHit}
      />
    ),
    host,
  );
  try {
    await vi.waitFor(() => expect(document.querySelector("input[type=search]")).not.toBeNull());
    const input = document.querySelector<HTMLInputElement>("input[type=search]")!;
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(onOpenHit).toHaveBeenCalledWith("opencode:s1", "定时任务", mixed.sessions[0]!.hits[0]);
    expect(onOpenSession).not.toHaveBeenCalled();

    input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(onOpenSession).toHaveBeenCalledWith("opencode:s2");
  } finally {
    dispose();
    host.remove();
  }
});

test("empty command mode hides search filters, shows command icons, and reveals filters on query", async () => {
  const unregister = registerCommand({
    id: "app.testIconCmd",
    title: () => "测试图标命令",
    icon: "gear",
    run: () => {},
  });
  const host = document.body.appendChild(document.createElement("div"));
  const [query, setQuery] = createSignal("");
  const dispose = render(
    () => (
      <CommandPalette
        open
        onClose={() => {}}
        query={query()}
        onQuery={setQuery}
        kind="all"
        onKind={() => {}}
        workspace=""
        workspaces={[]}
        onWorkspace={() => {}}
        archived={false}
        onArchived={() => {}}
        searchFailed={false}
        onRetrySearch={() => {}}
        onLoadMore={() => {}}
        onOpenSession={() => {}}
      />
    ),
    host,
  );
  try {
    await vi.waitFor(() => expect(document.body.textContent).toContain("测试图标命令"));
    expect(document.querySelector('[role="tablist"]')).toBeNull();
    const row = [...document.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("测试图标命令"),
    )!;
    expect(row.querySelector("svg")).not.toBeNull();

    setQuery("定时");
    await vi.waitFor(() => expect(document.querySelector('[role="tablist"]')).not.toBeNull());
  } finally {
    dispose();
    unregister();
    host.remove();
  }
});
