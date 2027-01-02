import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PluginContext, PluginEvent } from "@agent-strata/plugin-sdk";
import { emptySessionView, type SessionView } from "@agent-strata/projector";
import {
  ContactsFile,
  MAX_RELAY_HOPS,
  PAIR_RATE_LIMIT,
  createSessionsPlugin,
  type SessionsControl,
  type SessionsHost,
} from "../src/index";

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "strata-contact-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function makeView(id: string, overrides: Partial<SessionView> = {}): SessionView {
  return {
    ...emptySessionView(id, "opencode"),
    workspace: "/repo",
    title: `Title ${id}`,
    ...overrides,
  };
}

function makeHarness(opts: {
  contactScope?: "created" | "workspace";
  scope?: "workspace" | "global";
  dataDir?: string;
} = {}) {
  const dataDir = opts.dataDir ?? tempDir();
  const views = new Map<string, SessionView>([
    ["opencode:A", makeView("opencode:A", { title: "Session A" })],
    ["opencode:B", makeView("opencode:B", { title: "Session B" })],
    ["opencode:C", makeView("opencode:C", { title: "Session C" })],
  ]);
  const connections = new Map<string, string>([
    ["opencode:A", "conn1"],
    ["opencode:B", "conn1"],
    ["opencode:C", "conn1"],
  ]);
  const online = new Set<string>(["conn1", "conn2"]);
  const autonomous = new Set<string>();
  const prompts: { target: string; text: string; messageId: string; connectionId: string; directory: string }[] = [];
  const emitted: PluginEvent[] = [];
  let createdSeq = 0;

  const control: SessionsControl = {
    connectionOf: (id) => connections.get(id),
    connectionOnline: (connId) => online.has(connId),
    canPrompt: () => true,
    create: async ({ connectionId, title, directory }) => {
      const id = `opencode:created_${++createdSeq}`;
      views.set(id, makeView(id, { workspace: directory, title }));
      connections.set(id, connectionId);
      return { sessionId: id };
    },
    prompt: async (sessionId, text, pOpts) => {
      prompts.push({
        target: sessionId,
        text,
        messageId: pOpts.messageId,
        connectionId: pOpts.connectionId,
        directory: pOpts.directory,
      });
      const existing = views.get(sessionId);
      if (existing) {
        existing.turns.push({
          turn_id: pOpts.messageId,
          user: { text, ts: new Date().toISOString() },
          assistant: [],
          tool_calls: [],
          steps: [],
        } as unknown as SessionView["turns"][number]);
      }
    },
    archive: async (sessionId, archived) => {
      const existing = views.get(sessionId);
      if (existing) existing.archived = archived;
    },
  };

  const host: SessionsHost = {
    list: () => [],
    searchSessions: async () => ({ sessions: [], more: false }),
    view: (id) => {
      const v = views.get(id);
      if (!v) throw new Error("no events");
      return v;
    },
    workspaceOf: (id) => views.get(id)?.workspace,
    control,
    isAutonomousSession: (id) => autonomous.has(id),
  };

  const plugin = createSessionsPlugin(host);
  const ctx: PluginContext = {
    pluginId: "sessions",
    dataDir,
    config: {
      scope: opts.scope ?? "workspace",
      contactScope: opts.contactScope ?? "created",
    },
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    emit: (ev) => emitted.push(ev),
    resolveSession: (given) => (given.includes(":") ? given : `opencode:${given}`),
    signal: new AbortController().signal,
  };

  return {
    dataDir,
    views,
    connections,
    online,
    autonomous,
    prompts,
    emitted,
    plugin,
    init: () => plugin.initialize(ctx),
    call: async (sessionId: string, tool: string, input: Record<string, unknown>, callId?: string) => {
      const res = await plugin.callTool({
        sessionId,
        tool,
        input,
        callId,
        signal: new AbortController().signal,
      });
      return { res, body: JSON.parse(res.output) as Record<string, unknown> };
    },
    preflight: (sessionId: string, input: Record<string, unknown>, callId?: string) =>
      plugin.preflightTool?.({ sessionId, tool: "send", input, callId }),
  };
}

describe("authorized peer session contact (Tier 1)", () => {
  test("default contactScope=created keeps non-created peers unreachable and does not prompt", async () => {
    const h = makeHarness({ contactScope: "created" });
    await h.init();

    expect(JSON.parse(h.preflight("opencode:A", { session_id: "opencode:B", message: "hello" })!.output).error).toBe("not_found");
    const { res, body } = await h.call("opencode:A", "send", { session_id: "opencode:B", message: "hello" });
    expect(res.isError).toBe(true);
    expect(body.error).toBe("not_found");
    expect(h.prompts).toHaveLength(0);
  });

  test("contactScope=workspace leaves approval to policy and records contacts", async () => {
    const h = makeHarness({ contactScope: "workspace" });
    await h.init();

    // A valid peer send follows the same authorization path as a created session.
    expect(h.preflight("opencode:A", { session_id: "opencode:B", message: "check build" })).toBeUndefined();

    const sent = await h.call("opencode:A", "send", { session_id: "opencode:B", message: "check build" }, "call-1");
    expect(sent.res.isError).toBeFalsy();
    expect(sent.body.delivery).toBe("submitted");
    expect(sent.body.hop).toBe(1);
    expect(h.prompts[0]?.text).toBe("[from session: opencode:A]\n\ncheck build");

    // Idempotent replay with same callId does not re-send.
    const replay = await h.call("opencode:A", "send", { session_id: "opencode:B", message: "check build" }, "call-1");
    expect(replay.body.repeated).toBe(true);
    const prior = h.preflight("opencode:A", { session_id: "opencode:B", message: "check build" }, "call-1");
    expect(JSON.parse(prior!.output)).toEqual(replay.body);
    expect(h.prompts).toHaveLength(1);

    // Links resource shows contacted / contacted_by on both sides.
    const resA = JSON.parse((await h.plugin.readResource!({ key: "links", sessionId: "opencode:A" })).body as string);
    const resB = JSON.parse((await h.plugin.readResource!({ key: "links", sessionId: "opencode:B" })).body as string);
    expect(resA.contacted).toEqual([{ session_id: "opencode:B" }]);
    expect(resB.contacted_by).toEqual([{ session_id: "opencode:A" }]);

    // sessions_status exposes last_delivery for contacted peers too.
    const status = await h.call("opencode:A", "status", { session_ids: ["opencode:B"] });
    const rowB = (status.body.sessions as Record<string, unknown>[])[0]!;
    expect(rowB.created_by_you).toBe(false);
    expect((rowB.last_delivery as Record<string, unknown>).delivery).toBe("submitted");
    expect((rowB.last_delivery as Record<string, unknown>).landed).toBe(true);

    // A created session follows the same policy.
    const created = await h.call("opencode:A", "create", { title: "Child" });
    const childId = created.body.session_id as string;
    expect(h.preflight("opencode:A", { session_id: childId, message: "follow up" })).toBeUndefined();

    // sessions_archive remains locked to self-created sessions only.
    const archPeer = await h.call("opencode:A", "archive", { session_id: "opencode:B" });
    expect(archPeer.res.isError).toBe(true);
    expect(archPeer.body.error).toBe("not_found");
  });

  test("target and caller refusal matrix rejects cleanly without popping approval cards", async () => {
    const h = makeHarness({ contactScope: "workspace", scope: "global" });
    h.views.set("opencode:otherWs", makeView("opencode:otherWs", { workspace: "/other-repo" }));
    h.connections.set("opencode:otherWs", "conn1");

    h.views.set("opencode:otherConn", makeView("opencode:otherConn", { workspace: "/repo" }));
    h.connections.set("opencode:otherConn", "conn2");

    h.views.set("opencode:sub", makeView("opencode:sub", { parent_session_id: "opencode:A" }));
    h.connections.set("opencode:sub", "conn1");

    h.views.set("opencode:auto", makeView("opencode:auto"));
    h.connections.set("opencode:auto", "conn1");
    h.autonomous.add("opencode:auto");

    h.views.set("opencode:busy", makeView("opencode:busy", { busy: true }));
    h.connections.set("opencode:busy", "conn1");

    h.views.set("opencode:archived", makeView("opencode:archived", { archived: true }));
    h.connections.set("opencode:archived", "conn1");

    h.views.set(
      "opencode:perm",
      makeView("opencode:perm", {
        pending_permissions: [{ request_id: "r1" }],
      }),
    );
    h.connections.set("opencode:perm", "conn1");

    await h.init();

    const cases: [string, string, string][] = [
      // Even under scope=global, Tier 1 peer contact stays strictly within the same workspace.
      ["opencode:A", "opencode:otherWs", "not_found"],
      ["opencode:A", "opencode:otherConn", "different_connection"],
      ["opencode:A", "opencode:sub", "not_root"],
      ["opencode:A", "opencode:auto", "autonomous_target"],
      ["opencode:A", "opencode:busy", "busy"],
      ["opencode:A", "opencode:archived", "archived"],
      ["opencode:A", "opencode:perm", "awaiting_permission"],
      ["opencode:A", "opencode:A", "invalid"],
      ["opencode:sub", "opencode:B", "not_root"],
      ["opencode:auto", "opencode:B", "autonomous"],
    ];

    for (const [source, target, expectedError] of cases) {
      expect(JSON.parse(h.preflight(source, { session_id: target, message: "hi" })!.output).error).toBe(expectedError);
      const { res, body } = await h.call(source, "send", { session_id: target, message: "hi" });
      expect(res.isError).toBe(true);
      expect(body.error).toBe(expectedError);
    }
  });

  test("anti-loop enforces MAX_RELAY_HOPS across unbroken relays and resets on a human turn", async () => {
    const h = makeHarness({ contactScope: "workspace" });
    await h.init();

    // Hop 1: A -> B
    const hop1 = await h.call("opencode:A", "send", { session_id: "opencode:B", message: "step 1" });
    expect(hop1.body.hop).toBe(1);

    // Hop 2: B replies back to A (B's latest turn is A's relayed message)
    expect(h.preflight("opencode:B", { session_id: "opencode:A", message: "step 2" })).toBeUndefined();
    const hop2 = await h.call("opencode:B", "send", { session_id: "opencode:A", message: "step 2" });
    expect(hop2.body.hop).toBe(2);

    // Hop 3: A tries to bounce back to B in the same cascade -> blocked before approval card!
    expect(JSON.parse(h.preflight("opencode:A", { session_id: "opencode:B", message: "step 3" })!.output).error).toBe("hop_limit");
    const hop3 = await h.call("opencode:A", "send", { session_id: "opencode:B", message: "step 3" });
    expect(hop3.res.isError).toBe(true);
    expect(hop3.body.error).toBe("hop_limit");
    expect(hop3.body.max_hops).toBe(MAX_RELAY_HOPS);

    // A fresh human turn on A resets the hop counter back to 1.
    h.views.get("opencode:A")!.turns.push({
      turn_id: "human_turn_1",
      user: { text: "now check B again", ts: new Date().toISOString() },
      assistant: [],
      tool_calls: [],
      steps: [],
    } as unknown as SessionView["turns"][number]);
    expect(h.preflight("opencode:A", { session_id: "opencode:B", message: "after human" })).toBeUndefined();
    const reset = await h.call("opencode:A", "send", { session_id: "opencode:B", message: "after human" });
    expect(reset.body.hop).toBe(1);
  });

  test("a relay cannot reset the hop limit by passing through a created session", async () => {
    const h = makeHarness({ contactScope: "workspace" });
    await h.init();
    const send = (from: string, to: string) => h.call(from, "send", { session_id: to, message: "follow up" });
    const child = (await h.call("opencode:A", "create", { prompt: "start" })).body.session_id as string;
    expect((await send(child, "opencode:A")).body.hop).toBe(2);
    expect((await send("opencode:A", child)).body.error).toBe("hop_limit");
    expect((await h.call("opencode:A", "create", { prompt: "another task" })).body.error).toBe("hop_limit");
    expect(h.prompts).toHaveLength(2);
  });

  test("a created session inherits the incoming peer relay depth", async () => {
    const h = makeHarness({ contactScope: "workspace" });
    await h.init();
    await h.call("opencode:A", "send", { session_id: "opencode:B", message: "check" });
    const child = (await h.call("opencode:B", "create", { prompt: "continue" })).body.session_id as string;
    const next = await h.call(child, "send", { session_id: "opencode:C", message: "finish" });
    expect(next.body.error).toBe("hop_limit");
    expect(h.prompts).toHaveLength(2);
  });

  test("per-pair rate limit caps bursts and rejects without popping approval cards", async () => {
    const h = makeHarness({ contactScope: "workspace" });
    await h.init();

    for (let i = 0; i < PAIR_RATE_LIMIT; i++) {
      // Simulate fresh human turn on A each time so hop limit does not trip before rate limit.
      h.views.get("opencode:A")!.turns.push({
        turn_id: `human_${i}`,
        user: { text: `msg ${i}`, ts: new Date().toISOString() },
        assistant: [],
        tool_calls: [],
        steps: [],
      } as unknown as SessionView["turns"][number]);
      const sent = await h.call("opencode:A", "send", { session_id: "opencode:B", message: `ping ${i}` });
      expect(sent.res.isError).toBeFalsy();
    }

    expect(JSON.parse(h.preflight("opencode:A", { session_id: "opencode:B", message: "too many" })!.output).error).toBe("rate_limited");
    const limited = await h.call("opencode:A", "send", { session_id: "opencode:B", message: "too many" });
    expect(limited.res.isError).toBe(true);
    expect(limited.body.error).toBe("rate_limited");
  });

  test("ContactsFile recovers in-flight sending records and isolates corrupt JSON", () => {
    const dir = tempDir();
    const path = join(dir, "contacts.json");
    writeFileSync(
      path,
      JSON.stringify({
        version: 1,
        deliveries: [
          {
            id: "d1",
            source: "opencode:A",
            target: "opencode:B",
            connection_id: "c1",
            workspace: "/repo",
            message_id: "m_landed",
            hop: 1,
            chain: ["opencode:A"],
            state: "sending",
            at: new Date().toISOString(),
          },
          {
            id: "d2",
            source: "opencode:A",
            target: "opencode:B",
            connection_id: "c1",
            workspace: "/repo",
            message_id: "m_lost",
            hop: 1,
            chain: ["opencode:A"],
            state: "sending",
            at: new Date().toISOString(),
          },
        ],
      }),
    );

    const file = new ContactsFile(path);
    file.recover((_target, messageId) => messageId === "m_landed");
    const rows = file.all();
    expect(rows.find((r) => r.id === "d1")?.state).toBe("submitted");
    expect(rows.find((r) => r.id === "d2")?.state).toBe("unknown");

    expect(file.peersOf("opencode:C").contacted_by).toEqual([]);
    expect(file.peersOf("opencode:A").contacted).toEqual(["opencode:B"]);

    // Corrupt contacts.json is moved aside cleanly.
    writeFileSync(path, "{broken json");
    const recovered = new ContactsFile(path);
    expect(recovered.all()).toEqual([]);
    // Verify saved JSON stays readable after next mutation.
    recovered.mutate((list) => {
      list.push(rows[0]!);
    });
    expect(JSON.parse(readFileSync(path, "utf8")).deliveries).toHaveLength(1);
  });
});
