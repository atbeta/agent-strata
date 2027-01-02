import { afterEach, expect, test, vi } from "vitest";
import { render } from "solid-js/web";
import type { Turn } from "./api";
import { setLocale } from "./i18n";
import { LinkedSessionStrip, noteLinksChanged } from "./linked-session-strip";
import type { SessionRowSummary } from "./pane-stage";
import { refreshPlugins } from "./plugin-registry";
import { TurnBlock } from "./transcript";

let dispose: (() => void) | undefined;

afterEach(() => {
  dispose?.();
  dispose = undefined;
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
  setLocale("zh");
});

const A = "opencode:ses_a";
const B = "opencode:ses_b";

const rows: SessionRowSummary[] = [
  { summary: { session_id: A, title: "架构讨论" }, status: "active" },
  { summary: { session_id: B, title: "滚动性能" }, status: "active", busy: true },
];

function stubService(links: Record<string, unknown>, sessionsRunning = true) {
  const reads: string[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/plugins/sessions/resources/links")) {
      const session = decodeURIComponent(new URL(url, "http://x").searchParams.get("session") ?? "");
      reads.push(session);
      return Response.json(links[session] ?? { created: [] });
    }
    if (url.endsWith("/plugins")) {
      return Response.json({
        plugins: sessionsRunning
          ? [
              {
                id: "sessions",
                name: "Session management",
                version: "1.1.0",
                state: "running",
                provides: ["tools", "resources"],
                tools: [],
                resources: [{ key: "links", mime: "application/json", scope: "session" }],
              },
            ]
          : [],
      });
    }
    return new Response("not found", { status: 404 });
  });
  return reads;
}

async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0));
}

test("the creating session links to what it created, with the live status", async () => {
  const reads = stubService({ [A]: { created: [{ session_id: B, title: "requested title" }] } });
  await refreshPlugins();
  const host = document.createElement("div");
  document.body.append(host);
  dispose = render(() => <LinkedSessionStrip sessionId={A} sessions={rows} />, host);
  await settle();
  const strip = host.querySelector("[data-linked-sessions]");
  expect(strip?.textContent).toContain("已创建 1 个会话");
  const link = strip?.querySelector("a");
  expect(link?.getAttribute("href")).toBe(`#/session/${encodeURIComponent(B)}`);
  expect(link?.textContent).toContain("滚动性能");
  // the row is running, so its mark is the busy one rather than nothing
  expect(link?.querySelector("svg")).not.toBeNull();
  // the reader stays where they are
  expect(location.hash).toBe("");

  noteLinksChanged();
  await settle();
  expect(reads.filter((id) => id === A).length).toBe(2);
});

test("the created session links back to the one that created it", async () => {
  stubService({ [B]: { created: [], created_by: { session_id: A } } });
  await refreshPlugins();
  const host = document.createElement("div");
  document.body.append(host);
  dispose = render(() => <LinkedSessionStrip sessionId={B} sessions={rows} />, host);
  await settle();
  const by = host.querySelector("[data-linked-created-by]");
  expect(by?.textContent).toContain("来源会话");
  expect(by?.querySelector("a")?.getAttribute("href")).toBe(`#/session/${encodeURIComponent(A)}`);
  expect(by?.textContent).toContain("架构讨论");
});

test("nothing is drawn while the plugin is off", async () => {
  const reads = stubService({ [A]: { created: [{ session_id: B }] } }, false);
  await refreshPlugins();
  const host = document.createElement("div");
  document.body.append(host);
  dispose = render(() => <LinkedSessionStrip sessionId={A} sessions={rows} />, host);
  await settle();
  expect(host.querySelector("[data-linked-sessions]")).toBeNull();
  expect(reads).toEqual([]);
});

test("a relayed message shows who sent it instead of the transport line", () => {
  const turn: Turn = {
    turn_id: "msg_1",
    user: [{ type: "text", text: `[from session: ${A}]\n\n分析长会话滚动卡顿` }],
    assistant: [],
    tool_calls: [],
  } as unknown as Turn;
  const host = document.createElement("div");
  document.body.append(host);
  dispose = render(
    () => (
      <TurnBlock
        turn={turn}
        childOf={(id) => (id === A ? { title: "架构讨论", status: "active" } : undefined)}
      />
    ),
    host,
  );
  const source = host.querySelector("[data-message-source='relayed']");
  expect(source?.textContent).toContain("来自 架构讨论");
  expect(source?.querySelector("a")?.getAttribute("href")).toBe(`#/session/${encodeURIComponent(A)}`);
  const bubble = host.querySelector("[data-message-role='user']");
  expect(bubble?.textContent).toContain("分析长会话滚动卡顿");
  expect(bubble?.textContent).not.toContain("[from session:");
});

test("two-way peers appear once, with an expandable preview of three", async () => {
  stubService({
    [A]: {
      created: [],
      contacted: [{ session_id: B }, { session_id: "c" }, { session_id: "d" }],
      contacted_by: [{ session_id: B }, { session_id: "e" }],
    },
  });
  await refreshPlugins();
  const host = document.createElement("div");
  document.body.append(host);
  dispose = render(() => <LinkedSessionStrip sessionId={A} sessions={rows} />, host);
  await settle();
  expect(host.querySelectorAll("a")).toHaveLength(3);
  const button = host.querySelector("button")!;
  expect(button.textContent).toBe("+1");
  button.click();
  expect(button.getAttribute("aria-expanded")).toBe("true");
  expect(host.querySelectorAll("a")).toHaveLength(4);
  expect(host.querySelectorAll(`a[href="#/session/${encodeURIComponent(B)}"]`)).toHaveLength(1);
  button.click();
  expect(host.querySelectorAll("a")).toHaveLength(3);
});
