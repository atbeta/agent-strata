import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { startService } from "../src/index";
import { fakeOpencode } from "./fake-opencode";
import { ev } from "./service-harness";

describe("sessions plugin over the service", () => {
  test("sessions_create asks in the caller, then creates beside it on the same connection and directory", async () => {
    let created = 0;
    const upstream = fakeOpencode({
      "/session": (_url, req) =>
        req.method === "POST" ? Response.json({ id: created++ === 0 ? "ses_a" : "ses_b" }) : Response.json([]),
      "/session/ses_b/prompt_async": () => new Response(null, { status: 204 }),
    });
    const desktop = mkdtempSync(join(tmpdir(), "strata-sessions-plugin-"));
    const svc = startService({ db: ":memory:", port: 0, desktopDir: desktop });
    const base = `http://127.0.0.1:${svc.port}`;
    const post = (path: string, body: unknown) =>
      fetch(`${base}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    try {
      const connected = (await post("/connect", { baseUrl: upstream.baseUrl, directory: "/conn" }).then((r) =>
        r.json(),
      )) as { id: string };
      const a = (await post("/sessions", { connection_id: connected.id, directory: "/repo" }).then((r) => r.json())) as {
        id: string;
      };
      expect(a.id).toBe("opencode:ses_a");
      // a session calling a tool is mid-turn: its start is already recorded
      svc.store.append([
        ev(a.id, "session.started", { title: "architecture", workspace: "/repo" }, "2026-01-01T00:00:00Z"),
        ev(a.id, "turn.user", { turn_id: "t1", content: [{ type: "text", text: "open another session" }] }, "2026-01-01T00:00:01Z"),
      ]);

      const call = post("/plugins/sessions/tools/create", {
        session_id: a.id,
        call_id: "call_1",
        input: { title: "scroll perf", prompt: "analyse scrolling" },
      });
      let ask: { request_id: string; session_id: string } | undefined;
      for (let i = 0; i < 100 && !ask; i++) {
        const pending = (await (await fetch(`${base}/permissions`)).json()) as {
          pending: { request_id: string; session_id: string; tool: string }[];
        };
        ask = pending.pending.find((p) => p.tool === "sessions_create");
        if (!ask) await Bun.sleep(20);
      }
      // the card is in the session that asked, not the one about to exist
      expect(ask?.session_id).toBe(a.id);
      await post(`/permissions/${ask!.request_id}/respond`, { decision: "allow" });
      const reply = (await (await call).json()) as { output: string; is_error: boolean };
      expect(reply.is_error).toBe(false);
      const result = JSON.parse(reply.output) as { session_id: string; delivery: string; message_id: string };
      expect(result).toMatchObject({ session_id: "opencode:ses_b", delivery: "submitted" });

      const sent = upstream.seen.find((s) => s.path === "/session/ses_b/prompt_async");
      expect(sent?.query.get("directory")).toBe("/repo");
      const body = JSON.parse(sent!.body) as { messageID: string; parts: { text: string }[] };
      expect(body.messageID).toBe(result.message_id);
      expect(body.parts[0]!.text).toBe(`[from session: ${a.id}]\n\nanalyse scrolling`);

      const links = (await (
        await fetch(`${base}/plugins/sessions/resources/links?session=${encodeURIComponent(a.id)}`)
      ).json()) as { created: { session_id: string }[] };
      expect(links.created.map((l) => l.session_id)).toEqual(["opencode:ses_b"]);
      const back = (await (
        await fetch(`${base}/plugins/sessions/resources/links?session=${encodeURIComponent("opencode:ses_b")}`)
      ).json()) as { created_by?: { session_id: string } };
      expect(back.created_by?.session_id).toBe(a.id);
    } finally {
      svc.stop();
      upstream.stop();
      rmSync(desktop, { recursive: true, force: true });
    }
  }, 30_000);

  test("sessions_create reaches another workspace when the operation scope is every workspace", async () => {
    let created = 0;
    const upstream = fakeOpencode({
      "/session": (_url, req) =>
        req.method === "POST" ? Response.json({ id: created++ === 0 ? "ses_a" : "ses_b" }) : Response.json([]),
      "/session/ses_b/prompt_async": () => new Response(null, { status: 204 }),
    });
    const desktop = mkdtempSync(join(tmpdir(), "strata-sessions-scope-"));
    writeFileSync(
      join(desktop, "policy.json"),
      JSON.stringify({ version: 1, default: "ask", rules: [{ id: "scope", effect: "allow", tool: "sessions_create" }] }),
    );
    const svc = startService({
      db: ":memory:",
      port: 0,
      desktopDir: desktop,
      policyFile: join(desktop, "policy.json"),
    });
    const base = `http://127.0.0.1:${svc.port}`;
    const post = (path: string, body: unknown) =>
      fetch(`${base}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    try {
      const connected = (await post("/connect", { baseUrl: upstream.baseUrl, directory: "/conn" }).then((r) =>
        r.json(),
      )) as { id: string };
      const a = (await post("/sessions", { connection_id: connected.id, directory: "/repo" }).then((r) => r.json())) as {
        id: string;
      };
      expect(a.id).toBe("opencode:ses_a");
      svc.store.append([
        ev(a.id, "session.started", { title: "caller", workspace: "/repo" }, "2026-01-01T00:00:00Z"),
      ]);
      const creates = () => upstream.seen.filter((s) => s.path === "/session" && s.method === "POST");
      const before = creates().length;
      const refused = (await (
        await post("/plugins/sessions/tools/create", {
          session_id: a.id,
          input: { prompt: "x", workspace: "/other" },
        })
      ).json()) as { output: string; is_error: boolean };
      expect(refused.is_error).toBe(true);
      expect(JSON.parse(refused.output)).toMatchObject({ error: "out_of_scope" });
      expect(creates().length).toBe(before);

      const saved = await post("/plugins/sessions/settings", { values: { scope: "global" } });
      expect(saved.status).toBe(200);
      const reply = (await (
        await post("/plugins/sessions/tools/create", {
          session_id: a.id,
          call_id: "call_other",
          input: { title: "elsewhere", prompt: "look there", workspace: "/other" },
        })
      ).json()) as { output: string; is_error: boolean };
      expect(reply.is_error).toBe(false);
      expect(JSON.parse(reply.output)).toMatchObject({
        session_id: "opencode:ses_b",
        workspace: normalize("/other"),
        delivery: "submitted",
      });
      const createCall = creates().at(-1)!;
      expect(createCall.query.get("directory") ?? JSON.parse(createCall.body || "{}").directory).toBe(normalize("/other"));
      const sent = upstream.seen.find((s) => s.path === "/session/ses_b/prompt_async");
      expect(sent?.query.get("directory")).toBe(normalize("/other"));
    } finally {
      svc.stop();
      upstream.stop();
      rmSync(desktop, { recursive: true, force: true });
    }
  }, 30_000);

  test("an ACP turn that fails after the prompt returned leaves a session error", async () => {
    const MOCK = fileURLToPath(new URL("../../adapter-acp/test/fixtures/mock-agent.ts", import.meta.url));
    const svc = startService({ db: ":memory:", port: 0 });
    const base = `http://127.0.0.1:${svc.port}`;
    const post = (path: string, body: unknown) =>
      fetch(`${base}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    try {
      const conn = (await post("/connect", {
        backend: "acp",
        command: process.execPath,
        args: [MOCK],
        agentName: "mock",
        cwd: tmpdir(),
      }).then((r) => r.json())) as { id: string };
      const session = (await post("/sessions", { connection_id: conn.id, directory: tmpdir() }).then((r) => r.json())) as {
        id: string;
      };
      expect((await post(`/sessions/${encodeURIComponent(session.id)}/prompt`, { text: "fail" })).status).toBe(200);
      let error: { message: string } | undefined;
      for (let i = 0; i < 150 && !error; i++) {
        const view = (await (await fetch(`${base}/sessions/${encodeURIComponent(session.id)}/view`)).json()) as {
          session_error?: { message: string };
        };
        error = view.session_error;
        if (!error) await Bun.sleep(20);
      }
      expect(error?.message).toContain("model refused the request");
    } finally {
      svc.stop();
    }
  }, 30_000);

  test("an empty created session is still found and reachable after a restart", async () => {
    let created = 0;
    const upstream = fakeOpencode({
      "/session": (_url, req) =>
        req.method === "POST" ? Response.json({ id: created++ === 0 ? "ses_a" : "ses_b" }) : Response.json([]),
      "/session/ses_b/prompt_async": () => new Response(null, { status: 204 }),
    });
    const desktop = mkdtempSync(join(tmpdir(), "strata-sessions-restart-"));
    const policyFile = join(desktop, "policy.json");
    writeFileSync(policyFile, JSON.stringify({ version: 1, default: "ask", rules: [{ id: "s", effect: "allow", tool: "sessions_*" }] }));
    const opts = { db: join(desktop, "events.db"), port: 0, desktopDir: desktop, policyFile };
    const boot = async () => {
      const svc = startService(opts);
      const base = `http://127.0.0.1:${svc.port}`;
      const post = (path: string, body: unknown) =>
        fetch(`${base}${path}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        });
      const conn = (await post("/connect", { baseUrl: upstream.baseUrl, directory: "/conn" }).then((r) => r.json())) as {
        id: string;
      };
      const tool = async (name: string, input: Record<string, unknown>) =>
        JSON.parse(
          ((await (await post(`/plugins/sessions/tools/${name}`, { session_id: "opencode:ses_a", input })).json()) as {
            output: string;
          }).output,
        ) as Record<string, unknown>;
      return { svc, post, conn, tool };
    };
    try {
      const first = await boot();
      await first.post("/sessions", { connection_id: first.conn.id, directory: "/repo" });
      first.svc.store.append([
        ev("opencode:ses_a", "session.started", { title: "architecture", workspace: "/repo" }, "2026-01-01T00:00:00Z"),
      ]);
      expect(await first.tool("create", { title: "later" })).toMatchObject({
        session_id: "opencode:ses_b",
        delivery: "not_requested",
      });
      first.svc.stop();

      const second = await boot();
      try {
        const listed = (
          (await (
            await second.post("/plugins/sessions/tools/list", {
              session_id: "opencode:ses_a",
              input: { created_by: "current" },
            })
          ).json()) as { output: string }
        ).output;
        expect(listed).toContain("opencode:ses_b | opencode |");
        expect(listed).toContain("later (nothing sent yet)");
        expect(await second.tool("send", { session_id: "opencode:ses_b", message: "start now" })).toMatchObject({
          session_id: "opencode:ses_b",
          delivery: "submitted",
        });
        const sent = upstream.seen.find((s) => s.path === "/session/ses_b/prompt_async");
        expect(sent?.query.get("directory")).toBe("/repo");
      } finally {
        second.svc.stop();
      }
    } finally {
      upstream.stop();
      rmSync(desktop, { recursive: true, force: true });
    }
  }, 30_000);
  test("sessions_search ranks titles and messages over tool noise and hides archived sessions", async () => {
    const desktop = mkdtempSync(join(tmpdir(), "strata-sessions-search-"));
    const policyFile = join(desktop, "policy.json");
    writeFileSync(policyFile, JSON.stringify({ version: 1, default: "allow", rules: [] }));
    const svc = startService({ db: ":memory:", port: 0, desktopDir: desktop, policyFile });
    const base = `http://127.0.0.1:${svc.port}`;
    const call = async (input: Record<string, unknown>) => {
      const res = await fetch(`${base}/plugins/sessions/tools/search`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ session_id: "opencode:caller", input }),
      });
      return (await res.json()) as { output: string; is_error?: boolean };
    };
    try {
      svc.store.append([
        ev("opencode:caller", "session.started", { title: "caller", workspace: "/repo" }, "2026-01-01T00:00:00Z"),
        ev("opencode:s-title", "session.started", { title: "detect_me", workspace: "/repo" }, "2026-01-02T00:00:00Z"),
        ev("opencode:s-msg", "session.started", { title: "message session", workspace: "/repo" }, "2026-01-03T00:00:00Z"),
        ev(
          "opencode:s-msg",
          "turn.user",
          { turn_id: "t1", content: [{ type: "text", text: "find detect_me in the message" }] },
          "2026-01-03T00:00:01Z",
        ),
        ev("opencode:s-tool", "session.started", { title: "tool session", workspace: "/repo" }, "2026-01-04T00:00:00Z"),
        ev(
          "opencode:s-tool",
          "tool.call",
          { turn_id: "t1", call_id: "c1", tool: "dev_start", input: { command: "echo detect_me" } },
          "2026-01-04T00:00:01Z",
        ),
        ev(
          "opencode:s-tool",
          "tool.result",
          { call_id: "c1", status: "ok", output: "detect_me in tool output" },
          "2026-01-04T00:00:02Z",
        ),
        ev("opencode:s-arch", "session.started", { title: "detect_me archived", workspace: "/repo" }, "2026-01-05T00:00:00Z"),
        ev("opencode:s-arch", "session.updated", { archived: true, workspace: "/repo" }, "2026-01-05T00:00:01Z"),
      ]);

      const all = await call({ query: "detect_me" });
      expect(all.is_error).toBe(false);
      expect(all.output).toContain('hits for "detect_me" in /repo:');
      expect(all.output).toContain("opencode:s-title | detect_me |");
      expect(all.output).toContain("title exact");
      expect(all.output).toContain("opencode:s-msg");
      expect(all.output).toContain("[user]");
      expect(all.output).toContain("find [detect_me] in the message");
      expect(all.output).toContain("opencode:s-tool");
      expect(all.output).not.toContain("opencode:s-arch");

      const archived = await call({ query: "detect_me", archived: true });
      expect(archived.output).toContain("opencode:s-arch | detect_me archived |");
      expect(archived.output).toMatch(/title (prefix|contains)/);
      expect(archived.output).toContain("archived");

      const messages = await call({ query: "detect_me", kind: "message" });
      expect(messages.output).toContain("(message)");
      expect(messages.output).toContain("opencode:s-msg");
      expect(messages.output).not.toContain("opencode:s-title");
      expect(messages.output).not.toContain("opencode:s-tool");

      const titles = await call({ query: "detect_me", kind: "title" });
      expect(titles.output).toContain("(title)");
      expect(titles.output).toContain("opencode:s-title");
      expect(titles.output).not.toContain("opencode:s-msg");

      const tools = await call({ query: "detect_me", kind: "tool" });
      expect(tools.output).toContain("(tool)");
      expect(tools.output).toContain("opencode:s-tool");
      expect(tools.output).toContain("[tool]");
      expect(tools.output).not.toContain("opencode:s-msg");

      const paged = await call({ query: "detect_me", limit: 1 });
      expect(paged.output).toContain("opencode:s-title");
      expect(paged.output).not.toContain("opencode:s-msg");
      expect(paged.output).toContain("next_cursor: 1");
    } finally {
      svc.stop();
      rmSync(desktop, { recursive: true, force: true });
    }
  }, 30_000);

});
