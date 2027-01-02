import { afterEach, describe, expect, test, vi } from "vitest";
import { render } from "solid-js/web";
import type { PendingAsk } from "./api";
import { setLocale } from "./i18n";
import { linkedSessions, parseLinks } from "./linked-sessions";
import { AskCard } from "./session-prompts";

let dispose: (() => void) | undefined;

afterEach(() => {
  dispose?.();
  dispose = undefined;
  document.body.innerHTML = "";
});

describe("sessions_send approval card and peer links", () => {
  test("AskCard displays server-resolved target title, workspace, message body, and auto-accept warning with normal permission controls", () => {
    setLocale("zh");
    const host = document.createElement("div");
    document.body.appendChild(host);
    const onRespond = vi.fn();

    const ask: PendingAsk = {
      request_id: "req_1",
      session_id: "opencode:A",
      tool: "sessions_send",
      input: { session_id: "opencode:B", message: "请帮我跑一下集成测试" },
      asked_at: new Date().toISOString(),
      local: true,
      target: {
        session_id: "opencode:B",
        title: "测试会话 B",
        workspace: "/Users/dev/agent-strata",
        auto_accept: true,
      },
    };

    dispose = render(() => <AskCard ask={ask} onRespond={onRespond} />, host);

    expect(host.querySelector("[data-session-send-target]")?.textContent).toBe("测试会话 B");
    expect(host.textContent).toContain("agent-strata");
    expect(host.textContent).toContain("请帮我跑一下集成测试");
    expect(host.querySelector("[data-session-send-auto-warning]")).toBeTruthy();
    expect(host.textContent).toContain("默认允许");
    expect(host.textContent).toContain("新一轮执行");
    expect(host.querySelector("[data-session-send-target]")?.getAttribute("href")).toBe("#/session/opencode%3AB");
    expect(host.textContent).toContain("opencode:B");
    expect(host.textContent).toContain("始终允许此工具");
    expect(host.textContent).toContain("仅允许一次");
  });

  test("AskCard omits auto-accept warning when target session is not auto-accept", () => {
    setLocale("en");
    const host = document.createElement("div");
    document.body.appendChild(host);

    const ask: PendingAsk = {
      request_id: "req_2",
      session_id: "opencode:A",
      tool: "sessions_send",
      input: { session_id: "opencode:B", message: "Check status" },
      asked_at: new Date().toISOString(),
      local: true,
      target: {
        session_id: "opencode:B",
        title: "Backend Review",
        workspace: "/repo/app",
        auto_accept: false,
      },
    };

    dispose = render(() => <AskCard ask={ask} onRespond={() => {}} />, host);

    expect(host.querySelector("[data-session-send-target]")?.textContent).toBe("Backend Review");
    expect(host.querySelector("[data-session-send-auto-warning]")).toBeNull();
  });

  test("parseLinks and linkedSessions include contacted and contacted_by peers", () => {
    const parsed = parseLinks({
      created: [],
      contacted: [{ session_id: "opencode:B" }],
      contacted_by: [{ session_id: "opencode:C" }],
    });
    const resolved = linkedSessions(parsed, [
      { summary: { session_id: "opencode:B", title: "Peer B", workspace: "/repo" }, status: "completed" },
    ]);
    expect(resolved.peers?.map((s) => [s.id, s.title])).toEqual([
      ["opencode:B", "Peer B"],
      ["opencode:C", "opencode:C"],
    ]);
  });
});
