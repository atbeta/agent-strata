import { describe, expect, test } from "bun:test";
import { setLocale } from "./i18n";
import { linkedSessions, parseLinks } from "./linked-sessions";
import type { SessionRowSummary } from "./pane-stage";

const row = (id: string, over: Partial<SessionRowSummary> = {}): SessionRowSummary => ({
  summary: { session_id: id, title: `stored ${id}` },
  status: "active",
  ...over,
});

describe("parseLinks", () => {
  test("keeps what is well formed and drops the rest", () => {
    expect(
      parseLinks({
        created: [{ session_id: "opencode:b", title: "perf" }, { session_id: 7 }, "nope", { session_id: "opencode:c" }],
        created_by: { session_id: "opencode:a" },
      }),
    ).toEqual({
      created: [{ session_id: "opencode:b", title: "perf" }, { session_id: "opencode:c" }],
      created_by: { session_id: "opencode:a" },
    });
    expect(parseLinks(undefined)).toEqual({ created: [] });
    expect(parseLinks({ created: "x", created_by: { session_id: 1 } })).toEqual({ created: [] });
  });
});

describe("linkedSessions", () => {
  test("titles and rows come from the page's sessions; the record only fills a gap", () => {
    setLocale("zh");
    const rows = [row("opencode:b", { title: "live title", busy: true }), row("opencode:a")];
    const out = linkedSessions(
      {
        created: [
          { session_id: "opencode:b", title: "requested" },
          { session_id: "opencode:c", title: "requested c" },
          { session_id: "opencode:d" },
        ],
        created_by: { session_id: "opencode:a" },
      },
      rows,
    );
    expect(out.created.map((s) => s.title)).toEqual(["live title", "requested c", "未命名会话"]);
    expect(out.created[0]!.row?.busy).toBe(true);
    expect(out.created[1]!.row).toBeUndefined();
    expect(out.createdBy).toMatchObject({ id: "opencode:a", title: "stored opencode:a" });
  });

  test("nothing read yet is nothing to show", () => {
    expect(linkedSessions(undefined, [row("opencode:b")])).toEqual({ created: [] });
  });
});
