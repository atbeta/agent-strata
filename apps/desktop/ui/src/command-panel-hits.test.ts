import { describe, expect, test } from "bun:test";
import {
  actionable,
  actionableIndexAt,
  buildPanelHits,
  displaySnippetParts,
  snippetParts,
  type PanelHit,
} from "./command-panel-hits";
import type { AppCommand } from "./commands";
import type { GlobalSearchSession } from "./api";

const cmd = (id: string, title: string): AppCommand => ({
  id,
  title: () => title,
  run: () => {},
});

const commands = [
  cmd("app.newSession", "新建会话"),
  cmd("app.settings", "打开设置"),
  cmd("session.panel", "改动与文件"),
  cmd("pane.splitRight", "向右拆分窗格"),
];

const results: GlobalSearchSession[] = [
  {
    summary: {
      session_id: "opencode:s1",
      backend: "opencode",
      title: "定时任务功能设计",
      workspace: "/work/agent-strata",
      started_at: "2026-10-18T09:00:00.000Z",
      last_ts: "2026-10-18T10:00:00.000Z",
      last_seq: 52,
    },
    archived: false,
    title_match: "exact",
    match_count: 13,
    hits: [
      {
        event_id: "e1",
        seq: 1,
        ts: "2026-10-18T10:00:00.000Z",
        type: "turn.user",
        turn_id: "t1",
        message_id: null,
        call_id: null,
        snippet: "我们需要增加一个\u0001定时任务\u0002的入口",
      },
    ],
    hits_truncated: false,
  },
  {
    summary: {
      session_id: "opencode:s2",
      backend: "opencode",
      title: "自动化管理界面优化",
      workspace: "/work/lector",
      started_at: "2026-10-17T09:00:00.000Z",
      last_ts: "2026-10-17T10:00:00.000Z",
      last_seq: 5,
    },
    archived: false,
    title_match: null,
    match_count: 5,
    hits: [],
    hits_truncated: false,
  },
];

const build = (query: string, rows: GlobalSearchSession[] | undefined = results, more = false) =>
  buildPanelHits({
    query,
    commands,
    results: rows,
    more,
    label: (g) => g,
    commandGroupLabel: (id) => id.split(".")[0] ?? "command",
  });

const kinds = (hits: PanelHit[]) => hits.map((h) => (h.kind === "heading" ? `#${h.key}` : h.kind));

describe("the panel combines commands and server-side session results", () => {
  test("an empty query shows the commands and nothing else", () => {
    const hits = build("");
    expect(kinds(hits)).toEqual([
      "#app",
      "command",
      "command",
      "#session",
      "command",
      "#pane",
      "command",
    ]);
  });

  test("a query keeps matching commands and one card per returned session", () => {
    const hits = build("定时任务");
    expect(kinds(hits)).toEqual(["#sessions", "result", "result"]);
    const cards = hits.filter((h) => h.kind === "result");
    expect(cards.map((h) => h.result.summary.session_id)).toEqual(["opencode:s1", "opencode:s2"]);
  });

  test("results are already ranked and filtered by the service", () => {
    const hits = build("a different local string");
    expect(hits.filter((h) => h.kind === "result")).toHaveLength(2);
  });

  test("load more is actionable only when the service has another page", () => {
    expect(kinds(build("定时任务", results, true))).toContain("more");
    expect(kinds(build("定时任务", results, false))).not.toContain("more");
    expect(kinds(build("", results, true))).not.toContain("more");
  });

  test("a group with nothing in it contributes no heading", () => {
    const hits = buildPanelHits({
      query: "向右拆分",
      commands,
      results: [],
      label: (g) => g,
      commandGroupLabel: (id) => id.split(".")[0] ?? "command",
    });
    expect(kinds(hits)).toEqual(["#pane", "command"]);
  });
});

describe("server snippets retain their match ranges", () => {
  test("marked ranges become highlighted parts", () => {
    expect(snippetParts("前文\u0001定时任务\u0002后文")).toEqual([
      { text: "前文", match: false },
      { text: "定时任务", match: true },
      { text: "后文", match: false },
    ]);
  });

  test("ordinary brackets in tool output are not treated as highlights", () => {
    expect(snippetParts("[json]\u0001needle\u0002")).toEqual([
      { text: "[json]", match: false },
      { text: "needle", match: true },
    ]);
  });

  test("a snippet without a marked range stays intact", () => {
    expect(snippetParts("plain text")).toEqual([{ text: "plain text", match: false }]);
  });
});

describe("snippet display cleanup", () => {
  test("collapses whitespace and normalises ellipses without changing marked text", () => {
    expect(displaySnippetParts("...  前文\n\u0001定 时\u0002   后文...")).toEqual([
      { text: "…前文 ", match: false },
      { text: "定 时", match: true },
      { text: " 后文…", match: false },
    ]);
  });

  test("drops only leading markdown noise and preserves meaningful punctuation", () => {
    expect(displaySnippetParts(" `|  \"quoted\" \u0001needle\u0002 ")).toEqual([
      { text: "\"quoted\" ", match: false },
      { text: "needle", match: true },
    ]);
  });
});

describe("the cursor never lands on a heading", () => {
  test("headings are not actionable", () => {
    const hits = build("");
    expect(actionable(hits)).toHaveLength(hits.length - 3);
    expect(actionable(hits).every((h) => h.kind !== "heading")).toBe(true);
  });

  test("the highlight counts the rows the cursor counts", () => {
    const hits = build("");
    const rows = actionable(hits);
    const firstRowIndex = hits.findIndex((h) => h.kind !== "heading");
    expect(actionableIndexAt(hits, firstRowIndex)).toBe(0);
    const second = hits.findIndex((h, i) => i > firstRowIndex && h.kind !== "heading");
    expect(actionableIndexAt(hits, second)).toBe(1);
    expect(rows).toHaveLength(4);
  });
});
