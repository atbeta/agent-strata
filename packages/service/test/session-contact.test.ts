import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { PendingAsk, Policy } from "@agent-strata/api";
import { fakeOpencode } from "./fake-opencode";
import { ev, serviceHarness } from "./service-harness";

function contactHarness() {
  const desktopDir = mkdtempSync(join(tmpdir(), "strata-peer-"));
  const { svc, base, post, put } = serviceHarness({ desktopDir });
  const pending = async () =>
    ((await (await fetch(base + "/permissions")).json()) as { pending: PendingAsk[] }).pending;
  return {
    svc, base, post, put, pending,
    async policy(fallback: "ask" | "allow", effect?: "allow" | "ask" | "deny") {
      const rules = effect ? [{ id: "send", tool: "sessions_send", effect }] : [];
      expect((await put("/policy", { version: 1, default: fallback, rules })).status).toBe(200);
    },
    async enable() {
      expect((await post("/plugins/sessions/settings", { values: { contactScope: "workspace" } })).status).toBe(200);
    },
    async create(connection_id: string, directory: string) {
      const res = await post("/sessions", { connection_id, directory });
      return ((await res.json()) as { id: string }).id;
    },
    async send(source: string, target: string, call_id: string) {
      const res = await post("/plugins/sessions/tools/send", {
        session_id: source, call_id, input: { session_id: target, message: "check build" },
      });
      if (res.status === 403) return { denied: true };
      expect(res.status).toBe(200);
      return JSON.parse(((await res.json()) as { output: string }).output) as Record<string, unknown>;
    },
    async waitForAsk() {
      for (let i = 0; i < 100; i++) {
        const [ask] = await pending();
        if (ask) return ask;
        await Bun.sleep(10);
      }
      throw new Error("expected a pending sessions_send request");
    },
    stop() {
      svc.stop();
      rmSync(desktopDir, { recursive: true, force: true });
    },
  };
}

test("peer sends honor the shared permission policy, preflight, and recheck before dispatch", async () => {
  let n = 0;
  const upstream = fakeOpencode({
    "/session": (_url, req) => req.method === "POST" ? Response.json({ id: "ses_" + ++n }) : Response.json([]),
    "/session/ses_2/prompt_async": () => new Response(null, { status: 204 }),
  });
  const h = contactHarness();
  try {
    const conn = await (await h.post("/connect", { baseUrl: upstream.baseUrl, directory: "/repo" })).json() as { id: string };
    const a = await h.create(conn.id, "/repo");
    const b = await h.create(conn.id, "/repo");
    for (const id of [a, b]) {
      h.svc.store.append([ev(id, "session.started", { title: "Review", workspace: "/repo" }, "2026-01-01T00:00:00Z")]);
    }
    const activity = (state: "busy" | "idle", t: number) =>
      h.svc.store.append([ev(b, "session.status", { state }, new Date(1767225600000 + t).toISOString())]);
    const setAuto = (id: string) => h.put("/sessions/" + encodeURIComponent(id) + "/policy", { mode: "auto" });
    const count = () => upstream.seen.filter((r) => r.path.endsWith("/prompt_async")).length;
    const send = (id: string) => h.send(a, b, id);
    const allow = (ask: PendingAsk, scope: "once" | "always") =>
      h.post("/permissions/" + ask.request_id + "/respond", { decision: "allow", scope });

    await h.policy("ask");
    expect(await send("outside")).toMatchObject({ error: "not_found" });
    await h.enable();
    activity("busy", 1);
    expect(await send("busy")).toMatchObject({ error: "busy" });
    expect(await h.pending()).toHaveLength(0);
    activity("idle", 2);

    const changed = send("changed");
    const first = await h.waitForAsk();
    expect(first.fresh).toBeUndefined();
    expect(first.target).toMatchObject({ session_id: b, title: "Review", auto_accept: false });
    await setAuto(b);
    expect((await h.pending())[0]?.target?.auto_accept).toBe(true);
    activity("busy", 3);
    await allow(first, "once");
    expect(await changed).toMatchObject({ error: "busy" });
    expect(count()).toBe(0);
    activity("idle", 4);

    const initial = send("first");
    await allow(await h.waitForAsk(), "once");
    expect(await initial).toMatchObject({ delivery: "submitted" });
    expect(await send("first")).toMatchObject({ repeated: true });
    expect(count()).toBe(1);
    const remember = send("remember");
    await allow(await h.waitForAsk(), "always");
    expect(await remember).toMatchObject({ delivery: "submitted" });
    const saved = await (await fetch(h.base + "/policy")).json() as { policy: Policy };
    expect(saved.policy.rules).toContainEqual(expect.objectContaining({ tool: "sessions_send", effect: "allow" }));
    expect(await send("allowed")).toMatchObject({ delivery: "submitted" });
    await h.policy("ask");
    await setAuto(a);
    expect(await send("auto")).toMatchObject({ delivery: "submitted" });
    await h.policy("ask", "ask");
    const explicit = send("explicit");
    await allow(await h.waitForAsk(), "once");
    expect(await explicit).toMatchObject({ delivery: "submitted" });
    await h.policy("allow", "deny");
    expect(await send("denied")).toMatchObject({ denied: true });
    expect(await send("first")).toMatchObject({ denied: true });
    expect(count()).toBe(5);
  } finally {
    h.stop();
    upstream.stop();
  }
}, 15_000);

test("ACP keeps the relay message id across turns and blocks the third hop under default allow", async () => {
  const h = contactHarness();
  try {
    const mock = fileURLToPath(new URL("../../adapter-acp/test/fixtures/mock-agent.ts", import.meta.url));
    const conn = await (await h.post("/connect", {
      backend: "acp", command: process.execPath, args: [mock], agentName: "mock", cwd: tmpdir(),
    })).json() as { id: string };
    const a = await h.create(conn.id, tmpdir());
    const b = await h.create(conn.id, tmpdir());
    await h.enable();
    await h.policy("allow");
    const waitForIdle = async (id: string, messageId: unknown) => {
      if (typeof messageId !== "string") throw new Error("missing relay message id");
      for (let i = 0; i < 100; i++) {
        const view = await (await fetch(h.base + "/sessions/" + encodeURIComponent(id) + "/view")).json() as {
          busy: boolean; turns: { turn_id: string }[];
        };
        if (!view.busy && view.turns.length) {
          expect(view.turns.at(-1)?.turn_id).toBe(messageId);
          return;
        }
        await Bun.sleep(10);
      }
      throw new Error("ACP turn did not settle");
    };
    const first = await h.send(a, b, "first");
    expect(first.hop).toBe(1);
    await waitForIdle(b, first.message_id);
    const second = await h.send(b, a, "second");
    expect(second.hop).toBe(2);
    await waitForIdle(a, second.message_id);
    expect(await h.send(a, b, "third")).toMatchObject({ error: "hop_limit" });
  } finally {
    h.stop();
  }
}, 15_000);
