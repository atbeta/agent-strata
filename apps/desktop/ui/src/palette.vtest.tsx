import { expect, test, vi } from "vitest";
import { render } from "solid-js/web";
import { CommandPalette } from "./palette";
import type { GlobalSearchResponse } from "./api";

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
