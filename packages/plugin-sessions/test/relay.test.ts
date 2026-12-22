import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, normalize } from "node:path";
import type { ContentBlock } from "@agent-strata/schema";
import type { PluginContext, PluginEvent, StrataPlugin, ToolCallRequest } from "@agent-strata/plugin-sdk";
import type { SessionView, Turn } from "@agent-strata/projector";
import type { SessionSummary } from "@agent-strata/store";
import { createSessionsPlugin, type SessionsHost } from "../src/index";
import { LinksFile, type Link } from "../src/links";
import { MAX_OPEN_CREATED, MAX_TEXT, SessionRelay, type SessionsControl } from "../src/relay";

const A = "opencode:ses_a";
const WS = "/repo";

function view(id: string, over: Partial<SessionView> = {}): SessionView {
  return {
    session_id: id,
    backend: "opencode",
    workspace: WS,
    title: `title of ${id}`,
    status: "active",
    busy: false,
    turns: [],
    orphans: [],
    pending_permissions: [],
    pending_questions: [],
    files_changed: [],
    totals: {} as SessionView["totals"],
    ...over,
  } as SessionView;
}

function turn(id: string, answer?: string): Turn {
  return {
    turn_id: id,
    user: [{ type: "text", text: "task" } as ContentBlock],
    assistant: answer ? [{ content: [{ type: "text", text: answer } as ContentBlock] }] : [],
    tool_calls: [],
  };
}

interface World {
  views: Map<string, SessionView>;
  online: Set<string>;
  owners: Map<string, string>;
  autonomous: Set<string>;
  toolAsks: Set<string>;
  creates: { connectionId: string; title?: string; directory: string }[];
  prompts: { sessionId: string; text: string; opts: Parameters<SessionsControl["prompt"]>[2] }[];
  archives: { sessionId: string; archived: boolean }[];
  createImpl?: (signal?: AbortSignal) => Promise<{ sessionId: string }>;
  promptImpl?: (sessionId: string, opts: Parameters<SessionsControl["prompt"]>[2]) => Promise<void>;
  events: PluginEvent[];
  dataDir: string;
  next: number;
}

function world(): World {
  const w: World = {
    views: new Map([[A, view(A)]]),
    online: new Set(["conn1"]),
    owners: new Map([[A, "conn1"]]),
    autonomous: new Set(),
    toolAsks: new Set(),
    creates: [],
    prompts: [],
    archives: [],
    events: [],
    dataDir: mkdtempSync(join(tmpdir(), "sessions-relay-")),
    next: 0,
  };
  return w;
}

function hostOf(w: World): SessionsHost {
  return {
    list: (opts) => {
      if (opts.sessionId) {
        const v = w.views.get(opts.sessionId);
        return v
          ? [
              {
                session_id: v.session_id,
                backend: v.backend,
                workspace: v.workspace,
                title: v.title,
                last_ts: "2026-12-19T01:00:00Z",
              } as SessionSummary,
            ]
          : [];
      }
      return [];
    },
    searchSessions: async () => ({ sessions: [], more: false }),
    view: (id) => {
      const v = w.views.get(id);
      if (!v) throw new Error("no events");
      return v;
    },
    workspaceOf: (id) => w.views.get(id)?.workspace,
    isAutonomousSession: (id) => w.autonomous.has(id),
    pendingToolAsk: (id) => (w.toolAsks.has(id) ? { request_id: "r1", tool: "dev_start" } : undefined),
    control: {
      connectionOf: (id) => w.owners.get(id),
      connectionOnline: (id) => w.online.has(id),
      canPrompt: (id) => id === "conn1",
      create: async (opts, signal) => {
        w.creates.push(opts);
        if (w.createImpl) return w.createImpl(signal);
        const sessionId = `opencode:ses_b${w.next++}`;
        w.owners.set(sessionId, opts.connectionId);
        return { sessionId };
      },
      prompt: async (sessionId, text, opts) => {
        w.prompts.push({ sessionId, text, opts });
        if (w.promptImpl) return w.promptImpl(sessionId, opts);
      },
      archive: async (sessionId, archived) => {
        w.archives.push({ sessionId, archived });
      },
    },
  };
}

function ctxOf(w: World, config: Record<string, unknown> = {}): PluginContext {
  return {
    pluginId: "sessions",
    resolveSession: (id: string) => (id.includes(":") ? id : `opencode:${id}`),
    dataDir: w.dataDir,
    config,
    logger: { info() {}, warn() {}, error() {} },
    emit: (event: PluginEvent) => void w.events.push(event),
  };
}

async function pluginOf(w: World, config: Record<string, unknown> = {}): Promise<StrataPlugin> {
  const p = createSessionsPlugin(hostOf(w));
  await p.initialize(ctxOf(w, config));
  return p;
}

function req(
  tool: string,
  input: Record<string, unknown> = {},
  over: Partial<ToolCallRequest> = {},
): ToolCallRequest {
  return { tool, sessionId: A, input, signal: new AbortController().signal, ...over };
}

const parse = (output: string) => JSON.parse(output) as Record<string, unknown>;

async function resource(p: StrataPlugin, sessionId: string) {
  const out = await p.readResource!({ key: "links", sessionId });
  return JSON.parse(String(out.body)) as {
    created: { session_id: string; title?: string }[];
    created_by?: { session_id: string };
  };
}

describe("sessions_create", () => {
  test("creates beside the caller and hands over the task with its sender", async () => {
    const w = world();
    const p = await pluginOf(w);
    const out = await p.callTool(req("create", { title: "scroll perf", prompt: "analyse scrolling" }, { callId: "call_1" }));
    expect(out.isError).toBeUndefined();
    const body = parse(out.output);
    expect(body).toMatchObject({ session_id: "opencode:ses_b0", created: true, delivery: "submitted" });
    expect(body.message_id).toMatch(/^msg_[A-Za-z0-9_-]{1,64}$/);
    expect(w.creates).toEqual([{ connectionId: "conn1", title: "scroll perf", directory: WS }]);
    expect(w.prompts).toHaveLength(1);
    expect(w.prompts[0]!.text).toBe(`[from session: ${A}]\n\nanalyse scrolling`);
    expect(w.prompts[0]!.opts).toMatchObject({ messageId: body.message_id, connectionId: "conn1", directory: WS });
    expect(w.events.filter((e) => e.type === "links.changed").map((e) => e.data)).toEqual([
      { session_id: A },
      { session_id: "opencode:ses_b0" },
    ]);
    expect(w.events.filter((e) => e.type === "stream").map((e) => e.data)).toEqual([
      { type: "sessions.links.changed", session_id: A },
      { type: "sessions.links.changed", session_id: "opencode:ses_b0" },
    ]);
    expect(await resource(p, A)).toEqual({ created: [{ session_id: "opencode:ses_b0", title: "scroll perf" }] });
    expect(await resource(p, "opencode:ses_b0")).toEqual({ created: [], created_by: { session_id: A } });
  });

  test("without a prompt the session is created empty", async () => {
    const w = world();
    const p = await pluginOf(w);
    const body = parse((await p.callTool(req("create", {}))).output);
    expect(body).toMatchObject({ created: true, delivery: "not_requested" });
    expect(w.prompts).toHaveLength(0);
  });

  test("the default scope keeps creation in this workspace; another workspace is out_of_scope", async () => {
    const w = world();
    const p = await pluginOf(w);
    const refused = parse((await p.callTool(req("create", { workspace: "/elsewhere" }))).output);
    expect(refused.error).toBe("out_of_scope");
    expect(w.creates).toHaveLength(0);
    for (const bad of ["relative/path", "", "   ", 42 as unknown as string]) {
      const out = parse((await p.callTool(req("create", { workspace: bad }))).output);
      expect(out.error).toBe("invalid");
    }
    const own = await p.callTool(req("create", { workspace: "/repo" }));
    expect(own.isError).toBeUndefined();
    expect(w.creates).toMatchObject([{ connectionId: "conn1", directory: WS }]);
  });

  test("the global scope creates in a named workspace, normalizes it, and keeps sending there", async () => {
    const w = world();
    const other = normalize("/other-repo");
    const p = await pluginOf(w, { scope: "global" });
    const body = parse(
      (await p.callTool(req("create", { title: "elsewhere", prompt: "look", workspace: "/other-repo/" }, { callId: "call_g" })))
        .output,
    );
    expect(body).toMatchObject({ workspace: other, created: true, delivery: "submitted" });
    expect(w.creates).toMatchObject([{ connectionId: "conn1", title: "elsewhere", directory: other }]);
    expect(w.prompts[0]!.opts).toMatchObject({ connectionId: "conn1", directory: other });
    const id = body.session_id as string;
    const status = parse((await p.callTool(req("status", { session_ids: [id] }))).output);
    expect((status.sessions as Record<string, unknown>[])[0]).toMatchObject({ session_id: id, created_by_you: true });
    const sent = parse((await p.callTool(req("send", { session_id: id, message: "again" }))).output);
    expect(sent).toMatchObject({ session_id: id, delivery: "submitted" });
    expect(w.prompts.at(-1)!.opts).toMatchObject({ connectionId: "conn1", directory: other });
    // Without workspace, create still uses the caller's own workspace.
    const own = parse((await p.callTool(req("create", { title: "here" }))).output);
    expect(own).toMatchObject({ workspace: WS });
    expect(w.creates.at(-1)).toMatchObject({ directory: WS });
  });

  test("switching the scope back to this workspace hides a session created elsewhere", async () => {
    const w = world();
    const wide = await pluginOf(w, { scope: "global" });
    const id = parse((await wide.callTool(req("create", { title: "far", workspace: "/other-repo" }))).output)
      .session_id as string;
    const narrow = await pluginOf(w, { scope: "workspace" });
    expect(parse((await narrow.callTool(req("send", { session_id: id, message: "x" }))).output).error).toBe("not_found");
    expect(parse((await narrow.callTool(req("status", { session_ids: [id] }))).output).sessions).toEqual([
      { session_id: id, error: "not_found" },
    ]);
    expect((await narrow.callTool(req("list", { created_by: "current" }))).output).not.toContain(id);
    expect(w.prompts).toHaveLength(0);
  });

  test("refuses, before asking the backend, everything outside its limits", async () => {
    const cases: [string, (w: World) => void, Record<string, unknown>?][] = [
      ["no_workspace", (w) => w.views.set(A, view(A, { workspace: undefined }))],
      ["no_connection", (w) => w.owners.delete(A)],
      ["no_connection", (w) => w.online.delete("conn1")],
      ["cannot_create", (w) => (w.online.add("conn2"), w.owners.set(A, "conn2"))],
      ["not_root", (w) => w.views.set(A, view(A, { parent_session_id: "opencode:parent" }))],
      ["autonomous", (w) => w.autonomous.add(A)],
      ["too_long", () => {}, { prompt: "x".repeat(MAX_TEXT + 1) }],
    ];
    for (const [code, arrange, input] of cases) {
      const w = world();
      arrange(w);
      const p = await pluginOf(w);
      const out = await p.callTool(req("create", input ?? { prompt: "hi" }));
      expect(out.isError).toBe(true);
      expect(parse(out.output).error).toBe(code);
      expect(w.creates).toHaveLength(0);
    }
  });

  test("a created session cannot create another, even after the reader takes it over", async () => {
    const w = world();
    const p = await pluginOf(w);
    const b = parse((await p.callTool(req("create", {}))).output).session_id as string;
    w.views.set(b, view(b, { turns: [turn("msg_reader", "sure")] }));
    const out = await p.callTool(req("create", {}, { sessionId: b }));
    expect(parse(out.output).error).toBe("recursive");
  });

  test(`stops at ${MAX_OPEN_CREATED} unarchived sessions, and archiving one makes room`, async () => {
    const w = world();
    const p = await pluginOf(w);
    for (let i = 0; i < MAX_OPEN_CREATED; i++) {
      expect((await p.callTool(req("create", {}))).isError).toBeUndefined();
    }
    expect(parse((await p.callTool(req("create", {}))).output).error).toBe("limit");
    w.views.set("opencode:ses_b0", view("opencode:ses_b0", { archived: true }));
    expect((await p.callTool(req("create", {}))).isError).toBeUndefined();
  });

  test("a second create while the first is still running is refused", async () => {
    const w = world();
    let release!: () => void;
    w.createImpl = () => new Promise((resolve) => (release = () => resolve({ sessionId: "opencode:ses_slow" })));
    const p = await pluginOf(w);
    const first = p.callTool(req("create", {}));
    await Bun.sleep(0);
    expect(parse((await p.callTool(req("create", {}))).output).error).toBe("limit");
    release();
    expect(parse((await first).output).session_id).toBe("opencode:ses_slow");
  });

  test("the same call id answers the first result without creating again", async () => {
    const w = world();
    const p = await pluginOf(w);
    const first = parse((await p.callTool(req("create", { prompt: "go" }, { callId: "call_x" }))).output);
    const again = parse((await p.callTool(req("create", { prompt: "go" }, { callId: "call_x" }))).output);
    expect(w.creates).toHaveLength(1);
    expect(w.prompts).toHaveLength(1);
    expect(again).toMatchObject({ session_id: first.session_id, delivery: "submitted", message_id: first.message_id, repeated: true });
  });

  test("a backend refusal is create_failed and is recorded", async () => {
    const w = world();
    w.createImpl = async () => {
      throw new Error("directory does not exist");
    };
    const p = await pluginOf(w);
    const out = parse((await p.callTool(req("create", { prompt: "go" }, { callId: "c" }))).output);
    expect(out.error).toBe("create_failed");
    expect(String(out.message)).toContain("directory does not exist");
    const links = JSON.parse(readFileSync(join(w.dataDir, "links.json"), "utf8")).links as Link[];
    expect(links[0]).toMatchObject({ state: "create_failed", error: "directory does not exist" });
  });

  test("a create stopped before the backend answered is create_unknown", async () => {
    const w = world();
    w.createImpl = () => new Promise(() => {});
    const p = await pluginOf(w);
    const abort = new AbortController();
    const pending = p.callTool(req("create", { prompt: "go" }, { signal: abort.signal }));
    await Bun.sleep(0);
    abort.abort();
    expect(parse((await pending).output).error).toBe("create_unknown");
    expect(w.prompts).toHaveLength(0);
  });

  test("a session created but not recorded is named, and nothing is sent to it", async () => {
    const w = world();
    let writes = 0;
    const links = new LinksFile(join(w.dataDir, "links.json"), undefined, {
      writeFileSync: (path, data, options) => writeFileSync(path, data, options),
      renameSync: (from, to) => {
        if (++writes === 2) throw new Error("disk full");
        renameSync(from, to);
      },
    });
    const relay = new SessionRelay(hostOf(w), links, () => ctxOf(w));
    const out = await relay.create(req("create", { prompt: "go" }));
    expect(parse(out.output)).toMatchObject({ error: "relation_failed", session_id: "opencode:ses_b0" });
    expect(w.prompts).toHaveLength(0);
  });

  test("a refused first message keeps the session and says so", async () => {
    const w = world();
    w.promptImpl = async () => {
      throw new Error("model not available");
    };
    const p = await pluginOf(w);
    const body = parse((await p.callTool(req("create", { prompt: "go" }))).output);
    expect(body).toMatchObject({ created: true, delivery: "failed", delivery_error: "model not available" });
  });

  test("a send that timed out is unknown, unless its turn landed after all", async () => {
    const timeout = () => {
      const cause = new Error("timed out");
      cause.name = "TimeoutError";
      return new Error("prompt was not accepted", { cause });
    };
    const w = world();
    w.promptImpl = async () => {
      throw timeout();
    };
    const p = await pluginOf(w);
    expect(parse((await p.callTool(req("create", { prompt: "go" }))).output).delivery).toBe("unknown");

    const landed = world();
    landed.promptImpl = async (sessionId, opts) => {
      landed.views.set(sessionId, view(sessionId, { turns: [turn(opts.messageId)] }));
      throw timeout();
    };
    const q = await pluginOf(landed);
    expect(parse((await q.callTool(req("create", { prompt: "go" }))).output).delivery).toBe("submitted");
  });

  test("a caller stopped mid-send leaves the delivery unknown, not resent", async () => {
    const w = world();
    w.promptImpl = () => new Promise(() => {});
    const p = await pluginOf(w);
    const abort = new AbortController();
    const pending = p.callTool(req("create", { prompt: "go" }, { signal: abort.signal }));
    await Bun.sleep(5);
    abort.abort();
    expect(parse((await pending).output).delivery).toBe("unknown");
    expect(w.prompts).toHaveLength(1);
  });
});

describe("sessions_send", () => {
  async function withChild() {
    const w = world();
    const p = await pluginOf(w);
    const b = parse((await p.callTool(req("create", {}))).output).session_id as string;
    w.views.set(b, view(b));
    return { w, p, b };
  }

  test("sends to an idle session it created, pinned to the recorded connection and directory", async () => {
    const { w, p, b } = await withChild();
    const body = parse((await p.callTool(req("send", { session_id: b, message: "and also" }))).output);
    expect(body).toMatchObject({ session_id: b, delivery: "submitted" });
    expect(w.prompts[0]).toMatchObject({
      sessionId: b,
      text: `[from session: ${A}]\n\nand also`,
      opts: { connectionId: "conn1", directory: WS },
    });
  });

  test("an empty session the service forgot after a restart is still reachable", async () => {
    const { w, p, b } = await withChild();
    w.views.delete(b);
    w.owners.delete(b);
    const body = parse((await p.callTool(req("send", { session_id: b, message: "start" }))).output);
    expect(body.delivery).toBe("submitted");
  });

  test("anything it did not create directly is not found, all alike", async () => {
    const { w, p, b } = await withChild();
    w.views.set("opencode:child", view("opencode:child", { parent_session_id: A }));
    w.views.set("opencode:other", view("opencode:other"));
    for (const target of [A, "opencode:child", "opencode:other", "opencode:missing"]) {
      const out = await p.callTool(req("send", { session_id: target, message: "x" }));
      expect(parse(out.output).error).toBe("not_found");
    }
    // a session another session created is not this one's to message
    w.views.set("opencode:ses_z", view("opencode:ses_z"));
    const other = await p.callTool(req("send", { session_id: b, message: "x" }, { sessionId: "opencode:ses_z" }));
    expect(parse(other.output).error).toBe("not_found");
    expect(w.prompts).toHaveLength(0);
  });

  test("refuses a target that is busy or waiting, naming the state", async () => {
    const cases: [string, Partial<SessionView>, boolean?][] = [
      ["busy", { busy: true }],
      ["awaiting_permission", { pending_permissions: [{ request_id: "p1" }] }],
      ["awaiting_permission", {}, true],
      ["awaiting_answer", { pending_questions: [{ request_id: "q1", questions: [] }] }],
      ["archived", { archived: true }],
      ["moved", { workspace: "/elsewhere" }],
    ];
    for (const [code, over, toolAsk] of cases) {
      const { w, p, b } = await withChild();
      w.views.set(b, view(b, over));
      if (toolAsk) w.toolAsks.add(b);
      const out = parse((await p.callTool(req("send", { session_id: b, message: "x" }))).output);
      expect(out.error).toBe(code);
      expect(w.prompts).toHaveLength(0);
    }
  });

  test("a target that changed connection is moved; one whose connection is gone is disconnected", async () => {
    const moved = await withChild();
    moved.w.owners.set(moved.b, "conn2");
    expect(parse((await moved.p.callTool(req("send", { session_id: moved.b, message: "x" }))).output).error).toBe("moved");
    const gone = await withChild();
    gone.w.online.delete("conn1");
    expect(parse((await gone.p.callTool(req("send", { session_id: gone.b, message: "x" }))).output).error).toBe(
      "disconnected",
    );
  });

  test("a refused send is send_failed and the same call id is not sent twice", async () => {
    const { w, p, b } = await withChild();
    w.promptImpl = async () => {
      throw new Error("this ACP session belongs to an earlier run of the agent and cannot be continued");
    };
    const out = await p.callTool(req("send", { session_id: b, message: "x" }, { callId: "call_s" }));
    expect(parse(out.output)).toMatchObject({ error: "send_failed", delivery: "failed" });
    expect(String(parse(out.output).message)).toContain("earlier run");
    const again = parse((await p.callTool(req("send", { session_id: b, message: "x" }, { callId: "call_s" }))).output);
    expect(again).toMatchObject({ delivery: "failed", repeated: true });
    expect(w.prompts).toHaveLength(1);
  });
});

describe("sessions_status", () => {
  test("reports state, waiting, and whether the last send landed and was answered", async () => {
    const w = world();
    const p = await pluginOf(w);
    const b = parse((await p.callTool(req("create", { prompt: "go" }))).output);
    const id = b.session_id as string;
    w.views.set(id, view(id, { turns: [turn(b.message_id as string, "done: three findings")] }));
    w.views.set("opencode:neighbour", view("opencode:neighbour", { busy: true, pending_questions: [{ request_id: "q", questions: [] }] }));
    w.views.set("opencode:far", view("opencode:far", { workspace: "/other" }));
    const out = parse(
      (await p.callTool(req("status", { session_ids: [id, "opencode:neighbour", "opencode:far", "opencode:none"] }))).output,
    );
    const [mine, neighbour, far, none] = out.sessions as Record<string, unknown>[];
    expect(mine).toMatchObject({
      session_id: id,
      created_by_you: true,
      connection: "connected",
      activity: "idle",
      waiting: [],
      error: null,
      last_delivery: { message_id: b.message_id, delivery: "submitted", landed: true, replied: true },
    });
    expect(neighbour).toMatchObject({ created_by_you: false, activity: "running", waiting: ["question"] });
    expect(neighbour).not.toHaveProperty("last_delivery");
    expect(far).toEqual({ session_id: "opencode:far", error: "not_found" });
    expect(none).toEqual({ session_id: "opencode:none", error: "not_found" });
  });

  test("a running turn has not replied yet; an empty created session still answers", async () => {
    const w = world();
    const p = await pluginOf(w);
    const b = parse((await p.callTool(req("create", { prompt: "go" }))).output);
    const id = b.session_id as string;
    // nothing written yet and nothing in the store: the record answers
    const empty = parse((await p.callTool(req("status", { session_ids: [id] }))).output).sessions as Record<string, unknown>[];
    expect(empty[0]).toMatchObject({ activity: "idle", last_delivery: { landed: false, replied: null } });
    w.views.set(id, view(id, { busy: true, turns: [turn(b.message_id as string, "working on it")] }));
    const running = parse((await p.callTool(req("status", { session_ids: [id] }))).output).sessions as Record<string, unknown>[];
    expect(running[0]).toMatchObject({ activity: "running", last_delivery: { landed: true, replied: false } });
  });

  test("asks for between one and twenty ids", async () => {
    const p = await pluginOf(world());
    expect(parse((await p.callTool(req("status", { session_ids: [] }))).output).error).toBe("invalid");
    const many = Array.from({ length: 21 }, (_, i) => `opencode:s${i}`);
    expect(parse((await p.callTool(req("status", { session_ids: many }))).output).error).toBe("invalid");
  });
});

describe("sessions_list created_by", () => {
  test("lists what this session created, empty ones included, scoped and then paged", async () => {
    const w = world();
    const p = await pluginOf(w);
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      ids.push(parse((await p.callTool(req("create", { title: `t${i}` }))).output).session_id as string);
      await Bun.sleep(2);
    }
    // one has a transcript, one moved to another workspace, one is still empty
    w.views.set(ids[0]!, view(ids[0]!, { title: "stored title" }));
    w.views.set(ids[1]!, view(ids[1]!, { workspace: "/other" }));
    const out = (await p.callTool(req("list", { created_by: "current", limit: 1 }))).output;
    expect(out).toContain("sessions created by this session:");
    expect(out).toContain(`${ids[2]} | opencode |`);
    expect(out).toContain("t2 (nothing sent yet)");
    expect(out).toContain("next_cursor: 1");
    const page2 = (await p.callTool(req("list", { created_by: "current", limit: 1, cursor: 1 }))).output;
    expect(page2).toContain(`${ids[0]} | opencode | 2026-12-19T01:00:00Z | stored title`);
    expect(page2).not.toContain(ids[1]!);
    expect(page2).not.toContain("next_cursor");
  });
});

describe("restart", () => {
  test("in-flight records are settled when the plugin starts", async () => {
    const w = world();
    const seeded: Link[] = [
      { id: "l1", source: A, connection_id: "conn1", workspace: WS, state: "creating", created_at: "t", deliveries: [] },
      {
        id: "l2",
        source: A,
        target: "opencode:ses_b",
        connection_id: "conn1",
        workspace: WS,
        state: "created",
        created_at: "t",
        deliveries: [
          { message_id: "msg_landed", tool: "create", state: "sending", at: "t" },
          { message_id: "msg_lost", tool: "send", state: "sending", at: "t" },
        ],
      },
    ];
    writeFileSync(join(w.dataDir, "links.json"), JSON.stringify({ version: 1, links: seeded }));
    w.views.set("opencode:ses_b", view("opencode:ses_b", { turns: [turn("msg_landed", "ok")] }));
    await pluginOf(w);
    const links = JSON.parse(readFileSync(join(w.dataDir, "links.json"), "utf8")).links as Link[];
    expect(links[0]!.state).toBe("create_unknown");
    expect(links[1]!.deliveries.map((d) => d.state)).toEqual(["submitted", "unknown"]);
  });
});

describe("without the acting surface", () => {
  test("the write tools say unsupported and the reads still work", async () => {
    const w = world();
    const { control: _control, ...readOnly } = hostOf(w);
    const p = createSessionsPlugin(readOnly);
    await p.initialize(ctxOf(w));
    expect(parse((await p.callTool(req("create", {}))).output).error).toBe("unsupported");
    expect(parse((await p.callTool(req("send", { session_id: "x", message: "y" }))).output).error).toBe("unsupported");
    expect(parse((await p.callTool(req("archive", { session_id: "x" }))).output).error).toBe("unsupported");
    expect((await p.callTool(req("list", {}))).isError).toBeUndefined();
  });
});

describe("sessions_archive", () => {
  test("archives a created session, is idempotent, and restores with archived: false", async () => {
    const w = world();
    const p = await pluginOf(w);
    const b = parse((await p.callTool(req("create", {}))).output).session_id as string;
    const first = parse((await p.callTool(req("archive", { session_id: b }))).output);
    expect(first).toMatchObject({ session_id: b, archived: true, changed: true });
    expect(w.archives).toEqual([{ sessionId: b, archived: true }]);

    w.views.set(b, view(b, { archived: true }));
    const again = parse((await p.callTool(req("archive", { session_id: b }))).output);
    expect(again).toMatchObject({ session_id: b, archived: true, changed: false });
    expect(w.archives).toHaveLength(1);

    const restored = parse((await p.callTool(req("archive", { session_id: b, archived: false }))).output);
    expect(restored).toMatchObject({ session_id: b, archived: false, changed: true });
    expect(w.archives.at(-1)).toEqual({ sessionId: b, archived: false });
  });

  test("refuses sessions it did not create and validates inputs", async () => {
    const w = world();
    const p = await pluginOf(w);
    const b = parse((await p.callTool(req("create", {}))).output).session_id as string;
    expect(parse((await p.callTool(req("archive", { session_id: A }))).output).error).toBe("not_found");
    expect(parse((await p.callTool(req("archive", { session_id: b, archived: "yes" }))).output).error).toBe("invalid");
    expect(parse((await p.callTool(req("archive", {}))).output).error).toBe("invalid");
    expect(w.archives).toHaveLength(0);
  });
});
