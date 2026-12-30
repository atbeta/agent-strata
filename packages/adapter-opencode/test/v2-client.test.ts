import { describe, expect, test } from "bun:test";
import { projectSession } from "@agent-strata/projector";
import { openStore } from "@agent-strata/store";
import { connectOpencode } from "../src/index";
import { withHeldUserTurns } from "../src/import";
import { OpencodeMapper } from "../src/map";
import { snapshotEvents } from "../src/mapping/snapshot";
import { createVersionedOpencodeClient, legacyMessage, normalizeV2Event, normalizeV2Events } from "../src/v2-client";

const info = {
  id: "ses_v2",
  projectID: "p1",
  title: "v2 smoke",
  location: { directory: "/repo" },
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: 1, updated: 1 },
};
const user = {
  id: "msg_user",
  type: "user",
  text: "Reply with OK",
  time: { created: 2 },
};

function requestOf(input: Request | URL | string): Request {
  return input instanceof Request ? input : new Request(input);
}

describe("v2 stored tool metadata", () => {
  test("a Code Mode execute part keeps its nested toolCalls for the mapper", () => {
    const mapped = legacyMessage(
      {
        id: "msg_exec",
        type: "assistant",
        time: { created: 1, completed: 2 },
        model: { providerID: "p", id: "m" },
        content: [
          {
            type: "tool",
            id: "part_exec",
            name: "execute",
            state: {
              status: "completed",
              input: { code: "await tools.browser_open({ url })" },
              content: [{ type: "text", text: "opened" }],
              metadata: {
                toolCalls: [
                  { tool: "browser_open", status: "completed", input: { url: "https://example.com" } },
                  { tool: "browser_tabs", status: "completed" },
                ],
                truncated: false,
              },
            },
          },
        ],
      },
      "ses_v2",
      "msg_user",
    ) as { parts: Array<{ type: string; state?: { metadata?: Record<string, unknown> } }> };
    const tool = mapped.parts[0]!;
    expect(tool.type).toBe("tool");
    expect(tool.state?.metadata?.toolCalls).toEqual([
      { tool: "browser_open", status: "completed", input: { url: "https://example.com" } },
      { tool: "browser_tabs", status: "completed" },
    ]);
  });
});

describe("v2 stored tool file content", () => {
  test("a screenshot file block in state.content becomes a legacy attachment for the mapper", () => {
    const mapped = legacyMessage(
      {
        id: "msg_shot",
        type: "assistant",
        time: { created: 1, completed: 2 },
        model: { providerID: "p", id: "m" },
        content: [
          {
            type: "tool",
            id: "part_shot",
            name: "browser_take_screenshot",
            callID: "call_shot",
            state: {
              status: "completed",
              input: { page: "p_1" },
              content: [
                { type: "text", text: "Page p_1: captured screenshot." },
                { type: "file", mime: "image/png", uri: "data:image/png;base64,aGVsbG8=" },
              ],
            },
          },
        ],
      },
      "ses_v2",
      "msg_user",
    ) as {
      parts: Array<{
        type: string;
        state?: {
          output?: string;
          attachments?: Array<{ type: string; mime: string; url: string }>;
        };
      }>;
    };
    const state = mapped.parts[0]!.state!;
    expect(state.output).toBe("Page p_1: captured screenshot.");
    expect(state.attachments).toEqual([
      { type: "file", mime: "image/png", url: "data:image/png;base64,aGVsbG8=" },
    ]);
  });
});

describe("OpenCode client versions", () => {
  test("an omitted API version keeps the v1 routes", async () => {
    const paths: string[] = [];
    const client = createVersionedOpencodeClient({
      baseUrl: "http://fake",
      fetch: (async (input: Request | URL | string) => {
        const req = requestOf(input);
        paths.push(new URL(req.url).pathname);
        return Response.json(info);
      }) as typeof fetch,
    });
    await client.session.create({ title: "v1", directory: "/repo" });
    expect(paths).toEqual(["/session"]);
  });

  test("a switched agent is the session's own", () => {
    // The backend switches the agent for the whole conversation; the frame
    // comes through as it is, and the mapper turns it into the session's fact.
    const event = normalizeV2Event(
      {
        id: "sw1",
        type: "session.next.agent.switched",
        created: 3,
        properties: { timestamp: 3, sessionID: "ses_1", messageID: "msg_1", agent: "plan" },
      },
      new Map(),
    );
    expect(event?.type).toBe("session.next.agent.switched");
    const mapper = new OpencodeMapper({ directory: "/repo" });
    const out = mapper.handle(event!);
    expect(out.find((row) => row.type === "session.agent")?.data).toMatchObject({ agent: "plan" });
  });

  test("v2 prompt and message responses map into a user turn", async () => {
    let promptBody: Record<string, unknown> | undefined;
    let agentBody: Record<string, unknown> | undefined;
    const client = createVersionedOpencodeClient({
      baseUrl: "http://fake",
      apiVersion: "v2",
      fetch: (async (input: Request | URL | string) => {
        const req = requestOf(input);
        const path = new URL(req.url).pathname;
        if (path === "/api/session" && req.method === "POST") return Response.json({ data: info });
        if (path === `/api/session/${info.id}` && req.method === "PATCH") return Response.json({ data: info });
        if (path === `/api/session/${info.id}/agent`) {
          agentBody = (await req.json()) as Record<string, unknown>;
          return Response.json({});
        }
        if (path === `/api/session/${info.id}/prompt`) {
          promptBody = (await req.json()) as Record<string, unknown>;
          return Response.json({ data: user });
        }
        if (path === `/api/session/${info.id}/message`) {
          return Response.json({ data: [user], cursor: { previous: null, next: null } });
        }
        return new Response("not found", { status: 404 });
      }) as typeof fetch,
    });
    const created = await client.session.create({ title: "v2", directory: "/repo" });
    await client.session.promptAsync({
      sessionID: info.id,
      agent: "Build",
      parts: [{ type: "text", text: "Reply with OK" }],
    });
    const messages = await client.session.messages({ sessionID: info.id });
    expect(agentBody?.agent).toBe("build");
    expect(promptBody?.text).toBe("Reply with OK");
    expect(created.data?.directory).toBe("/repo");
    expect(messages.data?.[0]?.info.role).toBe("user");
    expect(messages.data?.[0]?.parts[0]).toMatchObject({ type: "text", text: "Reply with OK" });
  });

  test("a limited read is one newest page, returned oldest first", async () => {
    const urls: string[] = [];
    const assistant = {
      id: "msg_assistant",
      type: "assistant",
      agent: "build",
      model: { id: "m", providerID: "p" },
      content: [{ type: "text", text: "OK" }],
      finish: "stop",
      cost: 0,
      tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
      time: { created: 4, completed: 5 },
    };
    const client = createVersionedOpencodeClient({
      baseUrl: "http://fake",
      apiVersion: "v2",
      fetch: (async (input: Request | URL | string) => {
        const req = requestOf(input);
        const url = new URL(req.url);
        urls.push(`${url.pathname}?${url.searchParams}`);
        return Response.json({
          data: [assistant, user],
          cursor: { next: "older-page" },
        });
      }) as typeof fetch,
    });
    const messages = await client.session.messages({ sessionID: info.id, limit: 2 });
    expect(urls).toHaveLength(1);
    const asked = new URL(`http://fake${urls[0]}`);
    expect(asked.pathname).toBe("/api/session/ses_v2/message");
    expect(asked.searchParams.get("limit")).toBe("2");
    expect(asked.searchParams.get("order")).toBe("desc");
    expect(asked.searchParams.get("cursor")).toBeNull();
    expect(messages.data?.map((row) => row.info.id)).toEqual(["msg_user", "msg_assistant"]);
    expect(messages.data?.[1]?.info).toMatchObject({ role: "assistant", parentID: "msg_user" });
  });

  test("a limited read of an assistant with no content reads the whole session", async () => {
    const urls: string[] = [];
    const assistant = {
      id: "msg_assistant",
      type: "assistant",
      agent: "build",
      model: { id: "m", providerID: "p" },
      content: [],
      finish: "stop",
      cost: 0,
      tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
      time: { created: 4, completed: 5 },
    };
    const client = createVersionedOpencodeClient({
      baseUrl: "http://fake",
      apiVersion: "v2",
      fetch: (async (input: Request | URL | string) => {
        const req = requestOf(input);
        const url = new URL(req.url);
        urls.push(`${url.pathname}?${url.searchParams}`);
        if (url.pathname.endsWith("/history")) return new Response("{}", { status: 404 });
        const order = url.searchParams.get("order");
        return Response.json({
          data: order === "desc" ? [assistant, user] : [user, { ...assistant, content: [{ type: "text", text: "OK" }] }],
          cursor: { next: order === "desc" ? "older-page" : null },
        });
      }) as typeof fetch,
    });
    const messages = await client.session.messages({ sessionID: info.id, limit: 2 });
    expect(urls.some((url) => url.includes("order=desc"))).toBe(true);
    expect(urls.some((url) => url.includes("order=asc"))).toBe(true);
    expect(urls.some((url) => url.includes("cursor="))).toBe(false);
    expect(messages.data?.[1]?.parts[0]).toMatchObject({ type: "text", text: "OK" });
  });

  test("a v2 prompt carries the id the composer minted", async () => {
    let promptBody: Record<string, unknown> | undefined;
    const client = createVersionedOpencodeClient({
      baseUrl: "http://fake",
      apiVersion: "v2",
      fetch: (async (input: Request | URL | string) => {
        const req = requestOf(input);
        const path = new URL(req.url).pathname;
        if (path === `/api/session/${info.id}/prompt`) {
          promptBody = (await req.json()) as Record<string, unknown>;
          return Response.json({ data: { ...user, id: "msg_minted" } });
        }
        return new Response("not found", { status: 404 });
      }) as typeof fetch,
    });
    await client.session.promptAsync({
      sessionID: info.id,
      messageID: "msg_minted",
      parts: [{ type: "text", text: "Reply with OK" }],
    });
    // This server takes the id as `id`, not as the `messageID` the v1 route
    // uses. A prompt without it cannot be recognised as the same message.
    expect(promptBody?.id).toBe("msg_minted");
    expect(promptBody?.messageID).toBeUndefined();
  });

  test("an assistant with empty content is rebuilt from durable text history", async () => {
    const assistant = {
      id: "msg_assistant",
      type: "assistant",
      agent: "build",
      model: { id: "m", providerID: "p" },
      content: [],
      finish: "stop",
      cost: 0,
      tokens: { input: 1, output: 2, reasoning: 0, cache: { read: 0, write: 0 } },
      time: { created: 3, completed: 4 },
    };
    const client = createVersionedOpencodeClient({
      baseUrl: "http://fake",
      apiVersion: "v2",
      fetch: (async (input: Request | URL | string) => {
        const req = requestOf(input);
        const path = new URL(req.url).pathname;
        if (path === `/api/session/${info.id}/message`) {
          return Response.json({ data: [user, assistant], cursor: { next: null } });
        }
        if (path === `/api/session/${info.id}/history`) {
          const event = (id: string, type: string, data: Record<string, unknown>) => ({
            id,
            type,
            created: 4,
            data: { sessionID: info.id, assistantMessageID: assistant.id, ordinal: 0, ...data },
          });
          return Response.json({
            data: [
              event("t0", "session.text.started", {}),
              event("t1", "session.text.delta", { delta: "OK" }),
              event("t2", "session.text.ended", { text: "OK" }),
            ],
            hasMore: false,
          });
        }
        return new Response("not found", { status: 404 });
      }) as typeof fetch,
    });
    const messages = await client.session.messages({ sessionID: info.id });
    const mapper = new OpencodeMapper({ directory: "/repo" });
    const events = snapshotEvents(info.id, { ...info, directory: "/repo" }, messages.data!).flatMap((event) => mapper.handle(event));
    const turns = events.filter((event) => event.type === "turn.assistant");
    expect(turns).toHaveLength(1);
    expect(turns[0]!.data).toMatchObject({
      turn_id: user.id,
      msg_id: assistant.id,
      content: [{ type: "text", text: "OK" }],
    });
  });

  test("a prompt the v2 server admits produces the reader's own turn", async () => {
    const enc = new TextEncoder();
    const fakeFetch = async (input: Request | URL | string) => {
      const path = new URL(requestOf(input).url).pathname;
      if (path === "/api/event") {
        const frames = [
          { id: "connected", type: "server.connected", data: {} },
          {
            id: "enqueued",
            type: "session.next.prompt.admitted",
            created: 2,
            data: {
              sessionID: info.id,
              messageID: user.id,
              prompt: { text: user.text }, delivery: "steer",
            },
          },
          {
            id: "delivered",
            type: "session.next.prompted",
            created: 3,
            data: { sessionID: info.id, messageID: user.id },
          },
        ];
        return new Response(
          new ReadableStream<Uint8Array>({
            start(ctrl) {
              for (const frame of frames) ctrl.enqueue(enc.encode(`data: ${JSON.stringify(frame)}\n\n`));
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      }
      if (path === `/api/session/${info.id}/message`) {
        return Response.json({ data: [user], cursor: { previous: null, next: null } });
      }
      if (path === `/api/session/${info.id}`) return Response.json({ data: info });
      if (path === "/api/session") return Response.json({ data: [info], cursor: { next: null } });
      return Response.json({ data: [] });
    };
    const store = openStore(":memory:");
    const conn = await connectOpencode({
      baseUrl: "http://fake",
      apiVersion: "v2",
      directory: "/repo",
      sink: store,
      fetch: fakeFetch as typeof fetch,
      connectTimeoutMs: 5_000,
    });
    try {
      const deadline = Date.now() + 2_000;
      let turns = store.read({ session_id: `opencode:${info.id}` }).filter((event) => event.type === "turn.user");
      while (turns.length === 0 && Date.now() < deadline) {
        await Bun.sleep(20);
        turns = store.read({ session_id: `opencode:${info.id}` }).filter((event) => event.type === "turn.user");
      }
      expect(turns.length).toBe(1);
      expect(turns[0]!.data).toMatchObject({ turn_id: user.id });
    } finally {
      conn.stop();
      store.close();
    }
  });

  test("a terminal event rereads the settled assistant projection", async () => {
    const enc = new TextEncoder();
    const assistant = {
      id: "msg_late_assistant",
      type: "assistant",
      agent: "build",
      model: { id: "m", providerID: "p" },
      content: [],
      finish: "stop",
      cost: 0,
      tokens: { input: 1, output: 2, reasoning: 0, cache: { read: 0, write: 0 } },
      time: { created: 3, completed: 4 },
    };
    const availableAt = Date.now() + 400;
    const fakeFetch = async (input: Request | URL | string) => {
      const path = new URL(requestOf(input).url).pathname;
      if (path === "/api/event") {
        const frames = [
          { id: "connected", type: "server.connected", data: {} },
          {
            id: "enqueued",
            type: "session.next.prompt.admitted",
            created: 2,
            data: {
              sessionID: info.id,
              messageID: user.id,
              prompt: { text: user.text }, delivery: "steer",
            },
          },
          { id: "delivered", type: "session.next.prompted", created: 3, data: { sessionID: info.id, messageID: user.id } },
          {
            id: "step",
            type: "session.step.ended",
            created: 4,
            data: {
              sessionID: info.id,
              assistantMessageID: assistant.id,
              finish: "stop",
              cost: 0,
              tokens: assistant.tokens,
            },
          },
          { id: "done", type: "session.execution.succeeded", created: 5, data: { sessionID: info.id } },
        ];
        return new Response(
          new ReadableStream<Uint8Array>({
            start(ctrl) {
              for (const frame of frames) ctrl.enqueue(enc.encode(`data: ${JSON.stringify(frame)}\n\n`));
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      }
      if (path === `/api/session/${info.id}/message`) {
        return Response.json({ data: Date.now() < availableAt ? [user] : [user, assistant], cursor: { next: null } });
      }
      if (path === `/api/session/${info.id}/history`) {
        return Response.json({
          data: [
            { id: "t0", type: "session.text.started", created: 4, data: { sessionID: info.id, assistantMessageID: assistant.id, ordinal: 0 } },
            { id: "t1", type: "session.text.ended", created: 4, data: { sessionID: info.id, assistantMessageID: assistant.id, ordinal: 0, text: "OK" } },
          ],
          hasMore: false,
        });
      }
      if (path === `/api/session/${info.id}`) return Response.json({ data: info });
      if (path === "/api/session") return Response.json({ data: [info], cursor: { next: null } });
      return Response.json({ data: [] });
    };
    const store = openStore(":memory:");
    const conn = await connectOpencode({
      baseUrl: "http://fake",
      apiVersion: "v2",
      directory: "/repo",
      sink: store,
      fetch: fakeFetch as typeof fetch,
      connectTimeoutMs: 5_000,
    });
    try {
      const deadline = Date.now() + 2_500;
      let turns = store.read({ session_id: `opencode:${info.id}` }).filter((event) => event.type === "turn.assistant");
      while (turns.length === 0 && Date.now() < deadline) {
        await Bun.sleep(25);
        turns = store.read({ session_id: `opencode:${info.id}` }).filter((event) => event.type === "turn.assistant");
      }
      expect(turns).toHaveLength(1);
      expect(turns[0]!.data).toMatchObject({ msg_id: assistant.id, content: [{ type: "text", text: "OK" }], stop_reason: "stop" });
      const all = store.read({ session_id: `opencode:${info.id}` });
      expect(all.some((event) => event.id.endsWith(":turn.assistant:idle"))).toBe(false);
    } finally {
      conn.stop();
      store.close();
    }
  });

  test("a run after the first in one session is marked busy", async () => {
    const user2 = { ...user, id: "msg_user2", text: "again" };
    const enc2 = new TextEncoder();
    const frame2 = (id: string, type: string, created: number, data: unknown) => ({ id, type, created, data });
    const fakeFetch = async (input: Request | URL | string) => {
      const path = new URL(requestOf(input).url).pathname;
      if (path === "/api/event") {
        const frames = [
          frame2("connected", "server.connected", 1, {}),
          frame2("admitted1", "session.next.prompt.admitted", 2, {
            sessionID: info.id,
            messageID: user.id,
            prompt: { text: user.text },
            delivery: "steer",
          }),
          frame2("prompted1", "session.next.prompted", 3, {
            sessionID: info.id,
            messageID: user.id,
            prompt: { text: user.text },
            delivery: "steer",
          }),
          frame2("done1", "session.execution.succeeded", 4, { sessionID: info.id }),
          frame2("admitted2", "session.next.prompt.admitted", 5, {
            sessionID: info.id,
            messageID: user2.id,
            prompt: { text: user2.text },
            delivery: "steer",
          }),
          frame2("prompted2", "session.next.prompted", 6, {
            sessionID: info.id,
            messageID: user2.id,
            prompt: { text: user2.text },
            delivery: "steer",
          }),
        ];
        return new Response(
          new ReadableStream<Uint8Array>({
            start(ctrl) {
              for (const frame of frames) ctrl.enqueue(enc2.encode(`data: ${JSON.stringify(frame)}\n\n`));
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      }
      if (path === `/api/session/${info.id}/message`) return Response.json({ data: [user], cursor: { next: null } });
      if (path === `/api/session/${info.id}/history`) return Response.json({ data: [], hasMore: false });
      if (path === `/api/session/${info.id}`) return Response.json({ data: info });
      if (path === "/api/session") return Response.json({ data: [info], cursor: { next: null } });
      return Response.json({ data: [] });
    };
    const store = openStore(":memory:");
    const conn = await connectOpencode({
      baseUrl: "http://fake",
      apiVersion: "v2",
      directory: "/repo",
      sink: store,
      fetch: fakeFetch as typeof fetch,
      connectTimeoutMs: 5_000,
    });
    try {
      const deadline = Date.now() + 2_500;
      const busyFor = (msgID: string) =>
        store
          .read({ session_id: `opencode:${info.id}` })
          .some((event) => event.type === "session.status" && event.data.state === "busy" && event.id.includes(msgID));
      while (!busyFor(user2.id) && Date.now() < deadline) {
        await Bun.sleep(25);
      }
      expect(busyFor(user.id)).toBe(true);
      expect(busyFor(user2.id)).toBe(true);
    } finally {
      conn.stop();
      store.close();
    }
  });

  test("a v2 permission reply posts decision and a 204 counts as answered", async () => {
    const calls: { path: string; method: string; body?: unknown }[] = [];
    const client = createVersionedOpencodeClient({
      baseUrl: "http://fake",
      apiVersion: "v2",
      fetch: (async (input: Request | URL | string) => {
        const req = requestOf(input);
        const path = new URL(req.url).pathname;
        const body = req.method === "POST" ? ((await req.json()) as unknown) : undefined;
        calls.push({ path, method: req.method, body });
        if (path === "/api/permission/request") {
          return Response.json({
            data: [
              {
                id: "per_1",
                sessionID: "ses_1",
                action: "shell",
                resources: ["ls", "head -40"],
                source: { type: "tool", messageID: "msg_1", id: "call_1" },
              },
            ],
          });
        }
        if (path === "/api/session/ses_1/permission/per_1/reply") return new Response(null, { status: 204 });
        return new Response("not found", { status: 404 });
      }) as typeof fetch,
    });
    const listed = await client.permission.list({ directory: "/repo" });
    expect(listed.data?.[0]).toMatchObject({
      permission: "shell",
      patterns: ["ls", "head -40"],
      tool: { messageID: "msg_1", callID: "call_1" },
    });
    const replied = await client.permission.reply({ requestID: "per_1", reply: "once", directory: "/repo" });
    expect(replied.data).toBe(true);
    expect(replied.error).toBeUndefined();
    const post = calls.find((call) => call.path.endsWith("/reply"));
    expect(post?.method).toBe("POST");
    expect(post?.body).toEqual({ decision: "once" });
  });
});

describe("v2 message shape", () => {
  test("assistant content without part ids keeps every part", async () => {
    const assistant = {
      id: "msg_assistant",
      type: "assistant",
      agent: "build",
      model: { id: "m", providerID: "p" },
      content: [
        { type: "reasoning", text: "thinking it through" },
        { type: "text", text: "Hello" },
        { type: "text", text: "Again" },
      ],
      finish: "stop",
      cost: 0,
      tokens: { input: 1, output: 2, reasoning: 0, cache: { read: 0, write: 0 } },
      time: { created: 3, completed: 4 },
    };
    const client = createVersionedOpencodeClient({
      baseUrl: "http://fake",
      apiVersion: "v2",
      fetch: (async (input: Request | URL | string) => {
        const path = new URL(requestOf(input).url).pathname;
        if (path === `/api/session/${info.id}/message`) {
          return Response.json({ data: [user, assistant], cursor: { next: null } });
        }
        return new Response("not found", { status: 404 });
      }) as typeof fetch,
    });
    const messages = await client.session.messages({ sessionID: info.id });
    const parts = messages.data?.find((message) => message.info.role === "assistant")?.parts ?? [];
    expect(parts.map((part) => part.id)).toEqual([
      "msg_assistant:reasoning:0",
      "msg_assistant:text:0",
      "msg_assistant:text:1",
    ]);
    const mapper = new OpencodeMapper({ directory: "/repo" });
    const events = snapshotEvents(info.id, { ...info, directory: "/repo" }, messages.data!).flatMap((event) =>
      mapper.handle(event),
    );
    const reply = events.find((event) => event.type === "turn.assistant");
    expect(JSON.stringify(reply?.data)).toContain("thinking it through");
    expect(JSON.stringify(reply?.data)).toContain("Hello");
    expect(JSON.stringify(reply?.data)).toContain("Again");
  });

  test("a missing history route does not fail the import", async () => {
    const assistant = {
      id: "msg_assistant",
      type: "assistant",
      agent: "build",
      model: { id: "m", providerID: "p" },
      content: [],
      finish: "error",
      cost: 0,
      tokens: { input: 1, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      time: { created: 3, completed: 4 },
    };
    const client = createVersionedOpencodeClient({
      baseUrl: "http://fake",
      apiVersion: "v2",
      fetch: (async (input: Request | URL | string) => {
        const path = new URL(requestOf(input).url).pathname;
        if (path === `/api/session/${info.id}/message`) {
          return Response.json({ data: [user, assistant], cursor: { next: null } });
        }
        if (path === `/api/session/${info.id}/history`) return Response.json({}, { status: 404 });
        return new Response("not found", { status: 404 });
      }) as typeof fetch,
    });
    const messages = await client.session.messages({ sessionID: info.id });
    expect(messages.data).toHaveLength(2);
    expect(messages.data?.[1]?.parts).toEqual([]);
  });

  test("a user attachment is read from source.uri", async () => {
    const client = createVersionedOpencodeClient({
      baseUrl: "http://fake",
      apiVersion: "v2",
      fetch: (async (input: Request | URL | string) => {
        const path = new URL(requestOf(input).url).pathname;
        if (path === `/api/session/${info.id}/message`) {
          return Response.json({
            data: [{ ...user, files: [{ name: "real.png", mime: "image/png", source: { uri: "file:///repo/real.png" } }] }],
            cursor: { next: null },
          });
        }
        return new Response("not found", { status: 404 });
      }) as typeof fetch,
    });
    const messages = await client.session.messages({ sessionID: info.id });
    const file = messages.data?.[0]?.parts.find((part) => part.type === "file");
    expect(file).toMatchObject({ filename: "real.png", url: "file:///repo/real.png", source: { path: "/repo/real.png" } });
  });

  test("an inline user attachment keeps its bytes as a data url", async () => {
    const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
    const client = createVersionedOpencodeClient({
      baseUrl: "http://fake",
      apiVersion: "v2",
      fetch: (async (input: Request | URL | string) => {
        const path = new URL(requestOf(input).url).pathname;
        if (path === `/api/session/${info.id}/message`) {
          return Response.json({
            data: [
              {
                ...user,
                files: [
                  { data: "aGVsbG8gd29ybGQK", mime: "text/plain", source: { type: "inline" }, name: "notes.ts" },
                  { data: png, mime: "image/png", source: { type: "inline" }, name: "dot.png" },
                ],
              },
            ],
            cursor: { next: null },
          });
        }
        return new Response("not found", { status: 404 });
      }) as typeof fetch,
    });
    const messages = await client.session.messages({ sessionID: info.id });
    const files = messages.data?.[0]?.parts.filter((part) => part.type === "file") ?? [];
    expect(files).toHaveLength(2);
    expect(files[0]).toMatchObject({ filename: "notes.ts", url: "data:text/plain;base64,aGVsbG8gd29ybGQK" });
    expect(files[0]).not.toHaveProperty("source");
    expect(files[1]).toMatchObject({ filename: "dot.png", url: `data:image/png;base64,${png}` });
    expect(files[1]).not.toHaveProperty("source");
  });
});

describe("v2 inbox text", () => {
  test("an enqueued user message carries its text before delivery", () => {
    const events = normalizeV2Events(
      {
        id: "enqueued",
        type: "session.next.prompt.admitted",
        created: 2,
        data: {
          sessionID: info.id,
          messageID: user.id,
          prompt: { text: user.text }, delivery: "steer",
        },
      },
      new Map(),
    );
    expect(events.map((event) => event.type)).toEqual(["message.updated", "message.part.updated"]);
    const mapper = new OpencodeMapper({ directory: "/repo" });
    const out = events.flatMap((event) => mapper.handle(event));
    expect(out.find((event) => event.type === "turn.user")?.data).toMatchObject({
      turn_id: user.id,
      content: [{ type: "text", text: user.text }],
      held: true,
    });
  });

  test("an enqueued attachment is part of the user turn", () => {
    const events = normalizeV2Events(
      {
        id: "enqueued",
        type: "session.next.prompt.admitted",
        created: 2,
        data: {
          sessionID: info.id,
          messageID: user.id,
          prompt: {
            text: "",
            files: [{ name: "real.png", mime: "image/png", uri: "file:///repo/real.png" }],
          },
          delivery: "steer",
        },
      },
      new Map(),
    );
    expect(events.map((event) => event.type)).toEqual(["message.updated", "message.part.updated"]);
    const mapper = new OpencodeMapper({ directory: "/repo" });
    const out = events.flatMap((event) => mapper.handle(event));
    expect(out.find((event) => event.type === "turn.user")?.data).toMatchObject({
      turn_id: user.id,
      content: [{ type: "file_ref", path: "/repo/real.png" }],
      held: true,
    });
  });

  test("an enqueued inline attachment keeps its bytes through the mapper", () => {
    const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
    const events = normalizeV2Events(
      {
        id: "enqueued",
        type: "session.inbox.enqueued",
        created: 2,
        data: {
          sessionID: info.id,
          inboxID: user.id,
          item: {
            type: "user",
            payload: {
              text: user.text,
              files: [
                { data: "aGVsbG8gd29ybGQK", mime: "text/plain", source: { type: "inline" }, name: "notes.ts" },
                { data: png, mime: "image/png", source: { type: "inline" }, name: "dot.png" },
              ],
            },
          },
        },
      },
      new Map(),
    );
    const mapper = new OpencodeMapper({ directory: "/repo" });
    const out = events.flatMap((event) => mapper.handle(event));
    // One inbox frame is one whole message, so its last part carries the whole
    // turn — picture included — and no run has to end first. A queued message
    // is the case that used to wait for ever: the agent has not reached it, so
    // there is no run of its own to settle.
    expect(out.filter((event) => event.type === "turn.user").at(-1)?.data).toMatchObject({
      turn_id: user.id,
      content: [
        { type: "text", text: user.text },
        { type: "file_ref", path: "notes.ts", mime: "text/plain" },
        { type: "image", mime: "image/png", data: png },
      ],
    });
    // The run in front of it ending changes nothing: the turn is already out.
    const before = out.filter((event) => event.type === "turn.user").length;
    const close = normalizeV2Events(
      { id: "done", type: "session.execution.succeeded", created: 3, data: { sessionID: info.id } },
      new Map(),
    );
    const after = close.flatMap((event) => mapper.handle(event));
    expect(after.filter((event) => event.type === "turn.user")).toEqual([]);
    expect(before).toBeGreaterThan(0);
  });

  test("a committed busy edit retires the original held turn on rebuild, staging alone does not", () => {
    const pending: Parameters<typeof normalizeV2Events>[1] = new Map();
    const mapper = new OpencodeMapper({ directory: "/repo" });
    const frame = (type: string, data: object) =>
      normalizeV2Events({ id: type, type, data: { sessionID: info.id, ...data } }, pending)
        .flatMap((event) => mapper.handle(event));
    const prior = [
      ...frame("session.inbox.enqueued", { inboxID: user.id, item: { type: "user", payload: { text: user.text } } }),
      ...frame("session.inbox.delivered", { inboxID: user.id }),
      ...frame("session.revert.staged", { revert: { messageID: user.id, files: [] } }),
    ];
    expect(withHeldUserTurns([], prior).length).toBeGreaterThan(0);
    prior.push(...frame("session.revert.committed", { to: user.id }));
    expect(withHeldUserTurns([], prior)).toEqual([]);
    expect(pending.has(user.id)).toBe(false);
  });

  test("a committed revert retires later held turns in the same session and leaves other sessions alone", () => {
    const pending: Parameters<typeof normalizeV2Events>[1] = new Map();
    const mapper = new OpencodeMapper({ directory: "/repo" });
    let seq = 0;
    const frame = (sessionID: string, type: string, data: object) =>
      normalizeV2Events({ id: `${type}:${++seq}`, type, data: { sessionID, ...data } }, pending)
        .flatMap((event) => mapper.handle(event));
    const prior = [
      ...frame(info.id, "session.next.prompt.admitted", { messageID: "u1", prompt: { text: "first" } }),
      ...frame("ses_other", "session.next.prompt.admitted", { messageID: "other_u1", prompt: { text: "keep" } }),
      ...frame(info.id, "session.next.prompt.admitted", { messageID: "u2", prompt: { text: "follow-up" } }),
      ...frame(info.id, "session.revert.staged", { messageID: "u1" }),
      ...frame(info.id, "session.revert.committed", { to: "u1" }),
      ...frame(info.id, "session.next.prompt.admitted", { messageID: "u3", prompt: { text: "replacement" } }),
    ];
    const onlyTarget = prior.filter((event) => event.session_id === `opencode:${info.id}`);
    expect(
      withHeldUserTurns([], onlyTarget)
        .filter((event) => event.type === "turn.user")
        .map((event) => event.data.turn_id),
    ).toEqual(["u3"]);
    expect([...pending.keys()]).toEqual(["other_u1", "u3"]);
  });

  test("a committed revert over history turns removes later turns immediately without flashing them live", async () => {
    const encoder = new TextEncoder();
    let push!: (frame: object) => void;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        push = (frame) => controller.enqueue(encoder.encode(`data: ${JSON.stringify(frame)}\n\n`));
        push({ id: "open", type: "server.connected", data: {} });
      },
    });
    const history = [
      { id: "u0", type: "user", text: "keep", time: { created: 1 } },
      { id: "u1", type: "user", text: "edit me", time: { created: 2 } },
      { id: "u2", type: "user", text: "after", time: { created: 3 } },
    ];
    let serverMessages = history;
    let serverInfo: Record<string, unknown> = info;
    const fakeFetch = async (input: string | URL | Request) => {
      const req = input instanceof Request ? input : new Request(input);
      const path = new URL(req.url).pathname;
      if (path === "/api/event") return new Response(stream, { headers: { "content-type": "text/event-stream" } });
      if (path === `/api/session/${info.id}`) return Response.json({ data: serverInfo });
      if (path === `/api/session/${info.id}/message`) return Response.json({ data: serverMessages });
      if (path === "/api/session") return Response.json({ data: [serverInfo], cursor: { next: null } });
      return Response.json({ data: [] });
    };
    const store = openStore(":memory:");
    const conn = await connectOpencode({
      baseUrl: "http://fake",
      apiVersion: "v2",
      directory: "/repo",
      sink: { ...store, readEvents: (sessionId) => store.read({ session_id: sessionId }) },
      fetch: fakeFetch as typeof fetch,
      connectTimeoutMs: 5_000,
    });
    try {
      await conn.importSession(info.id);
      const casfId = `opencode:${info.id}`;
      expect(projectSession(store.read({ session_id: casfId })).turns.map((turn) => turn.turn_id)).toEqual([
        "u0",
        "u1",
        "u2",
      ]);
      serverInfo = { ...info, revert: { messageID: "u1" } };
      push({ id: "ev1", type: "session.revert.staged", data: { sessionID: info.id, messageID: "u1" } });
      await Bun.sleep(20);
      const staged = projectSession(store.read({ session_id: casfId }));
      expect(staged.turns.map((turn) => [turn.turn_id, !!turn.reverted])).toEqual([
        ["u0", false],
        ["u1", true],
        ["u2", true],
      ]);

      serverInfo = { ...info, time: { created: 1, updated: 10 } };
      serverMessages = [
        history[0]!,
        { id: "u3", type: "user", text: "replacement", time: { created: 4 } },
      ];
      push({ id: "ev2", type: "session.revert.committed", data: { sessionID: info.id, to: "u1" } });
      push({ id: "ev3", type: "session.next.prompt.admitted", data: { sessionID: info.id, messageID: "u3", prompt: { text: "replacement" } } });
      await Bun.sleep(20);
      // Even before the debounced rebuild finishes, u1 and u2 are gone and revert is cleared.
      const immediate = projectSession(store.read({ session_id: casfId }));
      expect(immediate.revert_turn_id).toBeUndefined();
      expect(immediate.turns.map((turn) => [turn.turn_id, !!turn.reverted])).toEqual([
        ["u0", false],
        ["u3", false],
      ]);

      // After the rebuild settles, only u0 and u3 remain in the store.
      await Bun.sleep(250);
      const rebuilt = projectSession(store.read({ session_id: casfId }));
      expect(rebuilt.revert_turn_id).toBeUndefined();
      expect(rebuilt.turns.map((turn) => turn.turn_id)).toEqual(["u0", "u3"]);
    } finally {
      conn.stop();
      store.close();
    }
  });

  test("a cancelled inbox item takes its turn with it", () => {
    const pending = new Map<string, { id: string; messageID: string; sessionID: string; type: string; text: string }[]>();
    const enqueued = normalizeV2Events(
      {
        id: "enqueued",
        type: "session.inbox.enqueued",
        created: 2,
        data: {
          sessionID: info.id,
          inboxID: user.id,
          item: { type: "user", payload: { text: user.text } },
        },
      },
      pending as never,
    );
    expect(pending.get(user.id)?.[0]?.text).toBe(user.text);
    const mapper = new OpencodeMapper({ directory: "/repo" });
    const out = enqueued.flatMap((event) => mapper.handle(event));
    expect(out.some((event) => event.type === "turn.user")).toBe(true);
    const cancelled = normalizeV2Events(
      { id: "cancelled", type: "session.inbox.cancelled", created: 3, data: { sessionID: info.id, inboxID: user.id } },
      pending as never,
    );
    expect(cancelled.map((event) => event.type)).toEqual(["message.removed"]);
    // The payload goes too: a delivery frame that was already on its way must
    // not put a withdrawn sentence back on screen.
    expect(pending.has(user.id)).toBe(false);
    const removed = cancelled.flatMap((event) => mapper.handle(event));
    expect(removed.some((event) => event.type === "message.removed")).toBe(true);
    // And a delivery for the cancelled item has nothing left to say.
    const delivered = normalizeV2Events(
      { id: "delivered", type: "session.inbox.delivered", created: 4, data: { sessionID: info.id, inboxID: user.id } },
      pending as never,
    );
    expect(delivered.flatMap((event) => mapper.handle(event)).some((event) => event.type === "turn.user")).toBe(false);
  });

  test("a delivered message lets its text go, and keeps the id the reply is attributed to", () => {
    const pending = new Map<string, { id: string; messageID: string; sessionID: string; type: string; text: string }[]>();
    normalizeV2Events(
      {
        id: "enqueued",
        type: "session.next.prompt.admitted",
        created: 2,
        data: {
          sessionID: info.id,
          messageID: user.id,
          prompt: { text: user.text }, delivery: "steer",
        },
      },
      pending as never,
    );
    expect(pending.get(user.id)?.[0]?.text).toBe(user.text);
    const delivered = normalizeV2Events(
      { id: "delivered", type: "session.next.prompted", created: 3, data: { sessionID: info.id, messageID: user.id } },
      pending as never,
    );
    // Nothing is emitted at the delivery: the text is already on screen from
    // the admission, and emitting the part again would blank the reader's own
    // sentence.
    expect(delivered.map((event) => event.type)).toEqual(["session.next.prompted"]);
    // And the payload is gone afterwards: a connection that lives for days
    // must not keep every prompt it ever carried. The id stays, because the
    // assistant's reply is attributed through it.
    expect(pending.get(user.id)?.[0]?.text).toBe("");
    expect(pending.get(user.id)?.[0]?.messageID).toBe(user.id);
    expect(pending.get(user.id)?.[0]?.sessionID).toBe(info.id);
  });
});

describe("withdrawing a queued message", () => {
  /** A connection whose server answers the inbox routes the way `inbox` says. */
  async function connect(
    inbox: (path: string, method: string) => Response,
    calls: string[],
  ): Promise<{ conn: Awaited<ReturnType<typeof connectOpencode>>; store: ReturnType<typeof openStore> }> {
    const enc = new TextEncoder();
    const fakeFetch = async (input: Request | URL | string) => {
      const req = requestOf(input);
      const path = new URL(req.url).pathname;
      if (path === "/api/event") {
        return new Response(
          new ReadableStream<Uint8Array>({
            start(ctrl) {
              ctrl.enqueue(enc.encode(`data: ${JSON.stringify({ id: "connected", type: "server.connected", data: {} })}\n\n`));
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      }
      if (path.startsWith(`/api/session/${info.id}/inbox`)) {
        calls.push(`${req.method} ${path}`);
        return inbox(path, req.method);
      }
      if (path === `/api/session/${info.id}/message`) {
        return Response.json({ data: [user], cursor: { previous: null, next: null } });
      }
      if (path === `/api/session/${info.id}`) return Response.json({ data: info });
      if (path === "/api/session") return Response.json({ data: [info], cursor: { next: null } });
      return Response.json({ data: [] });
    };
    const store = openStore(":memory:");
    const conn = await connectOpencode({
      baseUrl: "http://fake",
      apiVersion: "v2",
      directory: "/repo",
      sink: store,
      fetch: fakeFetch as typeof fetch,
      connectTimeoutMs: 5_000,
    });
    return { conn, store };
  }

  test("a message still in the inbox is deleted and its turn retired", async () => {
    const calls: string[] = [];
    const { conn, store } = await connect((path, method) => {
      if (method === "GET") {
        return Response.json({ data: [{ id: user.id, type: "user", payload: { text: user.text }, delivery: "steer" }] });
      }
      return new Response(null, { status: 204 });
    }, calls);
    try {
      await conn.cancelInbox(info.id, user.id);
      expect(calls).toEqual([`GET /api/session/${info.id}/inbox`, `DELETE /api/session/${info.id}/inbox/${user.id}`]);
      const removed = store.read({ session_id: `opencode:${info.id}` }).filter((event) => event.type === "message.removed");
      expect(removed).toHaveLength(1);
      expect(removed[0]!.data).toMatchObject({ message_id: user.id });
    } finally {
      conn.stop();
      store.close();
    }
  });

  test("a message the agent already reached is refused, and nothing is deleted", async () => {
    const calls: string[] = [];
    const { conn, store } = await connect((_path, method) => {
      // The server answers a delete of an absent item as if it had worked, so
      // the list is the only thing that can tell the two apart.
      if (method === "GET") return Response.json({ data: [] });
      return new Response(null, { status: 204 });
    }, calls);
    try {
      await expect(conn.cancelInbox(info.id, user.id)).rejects.toMatchObject({ code: "inbox-gone" });
      expect(calls).toEqual([`GET /api/session/${info.id}/inbox`]);
      expect(store.read({ session_id: `opencode:${info.id}` }).some((event) => event.type === "message.removed")).toBe(false);
    } finally {
      conn.stop();
      store.close();
    }
  });

  test("a server without an inbox says so instead of claiming a withdrawal", async () => {
    const calls: string[] = [];
    const { conn, store } = await connect(() => new Response("not found", { status: 404 }), calls);
    try {
      await expect(conn.cancelInbox(info.id, user.id)).rejects.toThrow("cannot withdraw");
      expect(store.read({ session_id: `opencode:${info.id}` }).some((event) => event.type === "message.removed")).toBe(false);
    } finally {
      conn.stop();
      store.close();
    }
  });
});

describe("v2 permission events", () => {
  test("permission.v2.asked becomes a shell permission with the call id", () => {
    const event = normalizeV2Event(
      {
        type: "permission.v2.asked",
        properties: {
          id: "per_1",
          sessionID: "ses_1",
          action: "shell",
          resources: ["ls", "head -40"],
          source: { type: "tool", messageID: "msg_1", id: "call_1" },
        },
      },
      new Map(),
    );
    expect(event?.type).toBe("permission.asked");
    expect(event?.properties).toMatchObject({
      permission: "shell",
      patterns: ["ls", "head -40"],
      tool: { messageID: "msg_1", callID: "call_1" },
    });
  });

  test("permission.v2.replied carries decision as the reply", () => {
    const event = normalizeV2Event(
      {
        type: "permission.v2.replied",
        properties: { sessionID: "ses_1", requestID: "per_1", decision: "reject" },
      },
      new Map(),
    );
    expect(event?.type).toBe("permission.replied");
    expect(event?.properties).toMatchObject({ requestID: "per_1", reply: "reject" });
  });
});

describe("a v2 server without a question API", () => {
  test("answering a question says the server has none, not that the request is unknown", async () => {
    const client = createVersionedOpencodeClient({
      baseUrl: "http://fake",
      apiVersion: "v2",
      // v2.4.1 has no /api/question/request at all.
      fetch: (async () => new Response("not found", { status: 404 })) as unknown as typeof fetch,
    });
    await expect(
      client.question.reply({ requestID: "qst_1", answers: [["yes"]], directory: "/repo" }),
    ).rejects.toThrow(/no question API/);
  });

  test("one 404 answers for the connection — the list is not asked again", async () => {
    let calls = 0;
    const client = createVersionedOpencodeClient({
      baseUrl: "http://fake",
      apiVersion: "v2",
      fetch: (async () => {
        calls += 1;
        return new Response("not found", { status: 404 });
      }) as unknown as typeof fetch,
    });
    const silence = console.error;
    console.error = () => {};
    try {
      expect((await client.question.list({ directory: "/repo" })).data).toEqual([]);
      expect((await client.question.list({ directory: "/repo" })).data).toEqual([]);
      expect(calls).toBe(1);
    } finally {
      console.error = silence;
    }
  });
});

describe("v2 events the mapper does not know", () => {
  test("a mapped pass-through frame like session.created logs nothing", async () => {
    const enc = new TextEncoder();
    const client = createVersionedOpencodeClient({
      baseUrl: "http://fake",
      apiVersion: "v2",
      fetch: (async () => {
        const frames = [
          { id: "one", type: "session.created", data: { sessionID: info.id, info } },
        ];
        return new Response(
          new ReadableStream<Uint8Array>({
            start(ctrl) {
              for (const frame of frames) ctrl.enqueue(enc.encode(`data: ${JSON.stringify(frame)}\n\n`));
              ctrl.close();
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      }) as unknown as typeof fetch,
    });
    const lines: string[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => {
      lines.push(args.map((arg) => String(arg)).join(" "));
    };
    try {
      const opened = await client.event.subscribe();
      for await (const _event of opened.stream) {
        // drain
      }
    } finally {
      console.error = original;
    }
    expect(lines.filter((line) => line.includes("no mapping"))).toEqual([]);
  });

  test("a dropped event is named in the log, once", async () => {
    const enc = new TextEncoder();
    const client = createVersionedOpencodeClient({
      baseUrl: "http://fake",
      apiVersion: "v2",
      fetch: (async () => {
        const frames = [
          { id: "one", type: "session.step.streamed", data: { sessionID: info.id } },
          { id: "two", type: "session.step.streamed", data: { sessionID: info.id } },
        ];
        return new Response(
          new ReadableStream<Uint8Array>({
            start(ctrl) {
              for (const frame of frames) ctrl.enqueue(enc.encode(`data: ${JSON.stringify(frame)}\n\n`));
              ctrl.close();
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      }) as unknown as typeof fetch,
    });
    const lines: string[] = [];
    const errorLines: string[] = [];
    const originalWarn = console.warn;
    const originalError = console.error;
    console.warn = (...args: unknown[]) => {
      lines.push(args.map((arg) => String(arg)).join(" "));
    };
    console.error = (...args: unknown[]) => {
      errorLines.push(args.map((arg) => String(arg)).join(" "));
    };
    try {
      const opened = await client.event.subscribe();
      for await (const _event of opened.stream) {
        // drain
      }
    } finally {
      console.warn = originalWarn;
      console.error = originalError;
    }
    expect(errorLines).toEqual([]);
    const named = lines.filter((line) => line.includes("session.step.streamed"));
    // The frame is dropped, but it is named: a dropped event the log never
    // mentions leaves the next question with no answer to work from.
    expect(named.length).toBe(1);
    expect(named[0]).toContain("no mapping");
  });
});

describe("v2 session compaction", () => {
  test("summarize sends a JSON object body to /api/session/:id/compact", async () => {
    const calls: { url: string; method: string; contentType: string | null; body: string }[] = [];
    const client = createVersionedOpencodeClient({
      baseUrl: "http://fake",
      apiVersion: "v2",
      fetch: (async (input: RequestInfo | URL) => {
        const req = input instanceof Request ? input : new Request(input);
        calls.push({
          url: new URL(req.url).pathname,
          method: req.method,
          contentType: req.headers.get("content-type"),
          body: await req.text(),
        });
        return new Response(JSON.stringify({ data: { id: "msg_c1" } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }) as unknown as typeof fetch,
    });

    const result = await client.session.summarize({
      sessionID: "ses_1",
      providerID: "openai",
      modelID: "gpt-5",
    });
    expect(result.error).toBeUndefined();
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      "POST /api/session/ses_1/model",
      "POST /api/session/ses_1/compact",
    ]);
    const compact = calls[1]!;
    expect(compact.contentType).toContain("application/json");
    expect(JSON.parse(compact.body)).toEqual({});
  });

  test("compaction lifecycle frames drive live compacting state and session.compacted", () => {
    const mapper = new OpencodeMapper();
    const pending = new Map();
    const started = normalizeV2Event(
      {
        id: "ev_start",
        created: 1_700_000_001_000,
        type: "session.compaction.started",
        data: { sessionID: "ses_1", reason: "manual" },
      },
      pending,
    )!;
    const ended = normalizeV2Event(
      {
        id: "ev_end",
        created: 1_700_000_002_000,
        type: "session.compaction.ended",
        data: { sessionID: "ses_1", reason: "manual", text: "summary" },
      },
      pending,
    )!;
    const startEvs = mapper.handle(started);
    expect(startEvs.some((e) => e.type === "session.status" && (e.data as { state?: string }).state === "compacting")).toBe(true);

    const endEvs = mapper.handle(ended);
    expect(endEvs.some((e) => e.type === "session.compacted" && (e.data as { auto?: boolean }).auto === false)).toBe(true);
    expect(endEvs.some((e) => e.type === "session.status" && (e.data as { state?: string }).state === "busy")).toBe(true);
  });

  test("v1 summarize resolves the server default model when the caller omits model", async () => {
    const store = openStore(":memory:");
    const enc = new TextEncoder();
    const summarizeBodies: unknown[] = [];
    const fakeFetch = async (input: RequestInfo | URL) => {
      const req = input instanceof Request ? input : new Request(input);
      const url = new URL(req.url);
      if (url.pathname === "/global/event" || url.pathname === "/event") {
        return new Response(
          new ReadableStream<Uint8Array>({
            start(ctrl) {
              ctrl.enqueue(enc.encode(`data: ${JSON.stringify({ type: "server.connected", properties: {} })}\n\n`));
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      }
      if (url.pathname === "/provider") {
        return Response.json({
          all: [{ id: "openai", models: { "gpt-5": { id: "gpt-5" } } }],
          connected: ["openai"],
          default: { openai: "gpt-5" },
        });
      }
      if (url.pathname === "/session/ses_v1/summarize" && req.method === "POST") {
        summarizeBodies.push(await req.json());
        return Response.json(true);
      }
      return Response.json([]);
    };
    const conn = await connectOpencode({
      baseUrl: "http://fake",
      apiVersion: "v1",
      directory: "/repo",
      sink: store,
      fetch: fakeFetch as typeof fetch,
      connectTimeoutMs: 5_000,
    });
    try {
      await conn.summarize("ses_v1");
      expect(summarizeBodies).toEqual([{ providerID: "openai", modelID: "gpt-5" }]);
    } finally {
      conn.stop();
      store.close();
    }
  });

  test.each(["basic", "anonymous"])("v2 MCP preserves directory and connection auth (%s)", async (mode) => {
    const authenticated = mode === "basic";
    const store = openStore(":memory:");
    const enc = new TextEncoder();
    const seen: string[] = [];
    const auth = new Map<string, string | null>();
    const fakeFetch = async (input: RequestInfo | URL) => {
      const req = input instanceof Request ? input : new Request(input);
      const url = new URL(req.url);
      auth.set(url.pathname, req.headers.get("authorization"));
      if (url.pathname === "/api/event") {
        return new Response(
          new ReadableStream<Uint8Array>({
            start(ctrl) {
              ctrl.enqueue(enc.encode(`data: ${JSON.stringify({ id: "1", type: "server.connected", data: {} })}\n\n`));
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      }
      if (url.pathname.includes("/mcp")) {
        seen.push(`${req.method} ${url.pathname}${url.search}`);
        if (url.pathname.endsWith("/auth")) {
          return Response.json({ authorizationUrl: "https://auth.example.com" });
        }
        return Response.json({ ok: true });
      }
      return Response.json({ data: [] });
    };
    const conn = await connectOpencode({
      baseUrl: "http://fake",
      apiVersion: "v2",
      ...(authenticated ? { username: "alice", password: "test" } : {}),
      directory: "/repo",
      sink: store,
      fetch: fakeFetch as typeof fetch,
      connectTimeoutMs: 5_000,
    });
    try {
      await conn.indexSessions();
      await conn.mcpAdd("docs", { type: "remote", url: "https://docs.example/mcp" }, "/ws/app");
      await conn.mcpConnect("docs", "/ws/app");
      await conn.mcpDisconnect("docs", "/ws/app");
      await conn.mcpAuthStart("docs", "/ws/app", new AbortController().signal);
      // Stream, background reads, SDK commands and direct HTTP requests share credentials.
      const expected = authenticated ? "Basic " + btoa("alice:test") : null;
      for (const path of ["/api/event", "/api/session", "/api/mcp", "/api/mcp/docs/auth"]) {
        expect(auth.get(path)).toBe(expected);
      }
      expect(seen).toEqual([
        "POST /api/mcp?location%5Bdirectory%5D=%2Fws%2Fapp",
        "POST /api/experimental/mcp/docs/connect?location%5Bdirectory%5D=%2Fws%2Fapp",
        "POST /api/experimental/mcp/docs/disconnect?location%5Bdirectory%5D=%2Fws%2Fapp",
        "POST /api/mcp/docs/auth?location%5Bdirectory%5D=%2Fws%2Fapp",
      ]);
    } finally {
      conn.stop();
      store.close();
    }
  });
});

describe("v2 session update", () => {
  const ARCHIVED_AT = 1_700_000_000_000;

  /** A v2 server as it answers: the write is a 204 with no body at all. */
  function updateFetch(record: { bodies: Record<string, unknown>[]; paths: string[] }, server: { title: string; archived?: number }) {
    return (async (input: Request | URL | string) => {
      const req = requestOf(input);
      const path = new URL(req.url).pathname;
      record.paths.push(`${req.method} ${path}`);
      if (path === `/api/session/${info.id}` && req.method === "PATCH") {
        const body = (await req.json()) as Record<string, unknown>;
        record.bodies.push(body);
        if (typeof body.title === "string") server.title = body.title;
        // `time` is not in the payload: the server reads `archived` alone, so
        // a v1-shaped archive must leave the session exactly as it was.
        if (typeof body.archived === "boolean") server.archived = body.archived ? ARCHIVED_AT : undefined;
        return new Response(null, { status: 204 });
      }
      if (path === `/api/session/${info.id}`) {
        return Response.json({
          data: {
            ...info,
            title: server.title,
            time: { ...info.time, ...(server.archived !== undefined ? { archived: server.archived } : {}) },
          },
        });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;
  }

  test("an archive is the boolean v2 reads, and the empty 204 is read back into a session", async () => {
    const record = { bodies: [] as Record<string, unknown>[], paths: [] as string[] };
    const server: { title: string; archived?: number } = { title: info.title };
    const client = createVersionedOpencodeClient({
      baseUrl: "http://fake",
      apiVersion: "v2",
      fetch: updateFetch(record, server),
    });

    const archived = await client.session.update({ sessionID: info.id, time: { archived: ARCHIVED_AT } });
    expect(record.bodies[0]).toEqual({ archived: true });
    expect(record.bodies[0]).not.toHaveProperty("time");
    expect(archived.error).toBeUndefined();
    expect(archived.data?.time?.archived).toBe(ARCHIVED_AT);

    const restored = await client.session.update({ sessionID: info.id, time: { archived: 0 } });
    expect(record.bodies[1]).toEqual({ archived: false });
    expect(restored.data).toBeDefined();
    expect(restored.data?.time?.archived).toBeUndefined();

    const renamed = await client.session.update({ sessionID: info.id, title: "renamed" });
    expect(record.bodies[2]).toEqual({ title: "renamed" });
    expect(renamed.data?.title).toBe("renamed");
  });

  test("a refused write is an error even when the answer carries no body", async () => {
    const paths: string[] = [];
    const client = createVersionedOpencodeClient({
      baseUrl: "http://fake",
      apiVersion: "v2",
      fetch: (async (input: Request | URL | string) => {
        const req = requestOf(input);
        paths.push(`${req.method} ${new URL(req.url).pathname}`);
        return new Response(null, { status: 404 });
      }) as typeof fetch,
    });
    const result = await client.session.update({ sessionID: info.id, time: { archived: ARCHIVED_AT } });
    expect(result.data).toBeUndefined();
    expect(result.error).toBeDefined();
    // A refusal is not followed by a read-back.
    expect(paths).toEqual([`PATCH /api/session/${info.id}`]);
  });

  test("an archive through the connection reaches the store, and a refusal throws", async () => {
    const enc = new TextEncoder();
    const server: { title: string; archived?: number } = { title: info.title };
    const record = { bodies: [] as Record<string, unknown>[], paths: [] as string[] };
    let refuse = false;
    const fakeFetch = async (input: Request | URL | string) => {
      const req = requestOf(input);
      const path = new URL(req.url).pathname;
      if (path === "/api/event") {
        return new Response(
          new ReadableStream<Uint8Array>({
            start(ctrl) {
              ctrl.enqueue(enc.encode(`data: ${JSON.stringify({ id: "connected", type: "server.connected", data: {} })}\n\n`));
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      }
      if (path === `/api/session/${info.id}`) {
        if (req.method === "PATCH" && refuse) return new Response(null, { status: 404 });
        return updateFetch(record, server)(input);
      }
      if (path === `/api/session/${info.id}/message`) {
        return Response.json({ data: [user], cursor: { previous: null, next: null } });
      }
      if (path === "/api/session") return Response.json({ data: [info], cursor: { next: null } });
      return Response.json({ data: [] });
    };
    const store = openStore(":memory:");
    const conn = await connectOpencode({
      baseUrl: "http://fake",
      apiVersion: "v2",
      directory: "/repo",
      sink: store,
      fetch: fakeFetch as typeof fetch,
      connectTimeoutMs: 5_000,
    });
    const latest = () =>
      store
        .read({ session_id: `opencode:${info.id}` })
        .filter((event) => event.type === "session.updated")
        .at(-1)?.data;
    try {
      await conn.updateSession(info.id, { archived: true });
      expect(latest()).toMatchObject({ archived: true });
      await conn.updateSession(info.id, { archived: false });
      expect(latest()).toMatchObject({ archived: false });
      refuse = true;
      await expect(conn.updateSession(info.id, { archived: true })).rejects.toThrow();
      // A refused write says nothing, so the last thing the store knows is
      // still the restore.
      expect(latest()).toMatchObject({ archived: false });
    } finally {
      conn.stop();
      store.close();
    }
  });

  test("a landed write whose read-back fails is reconciled from the server", async () => {
    const enc = new TextEncoder();
    const server: { title: string; archived?: number } = { title: info.title };
    let failReadback = false;
    let readbacks = 0;
    const fakeFetch = async (input: Request | URL | string) => {
      const req = requestOf(input);
      const path = new URL(req.url).pathname;
      if (path === "/api/event") {
        return new Response(
          new ReadableStream<Uint8Array>({
            start(ctrl) {
              ctrl.enqueue(enc.encode(`data: ${JSON.stringify({ id: "connected", type: "server.connected", data: {} })}\n\n`));
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      }
      if (path === `/api/session/${info.id}`) {
        if (req.method === "PATCH") {
          const body = (await req.json()) as Record<string, unknown>;
          if (typeof body.title === "string") server.title = body.title;
          if (typeof body.archived === "boolean") server.archived = body.archived ? ARCHIVED_AT : undefined;
          failReadback = true;
          return new Response(null, { status: 204 });
        }
        if (req.method === "GET") {
          if (failReadback) {
            failReadback = false;
            readbacks += 1;
            return new Response(null, { status: 503 });
          }
          return Response.json({
            data: {
              ...info,
              title: server.title,
              time: { ...info.time, ...(server.archived !== undefined ? { archived: server.archived } : {}) },
            },
          });
        }
      }
      if (path === `/api/session/${info.id}/message`) {
        return Response.json({ data: [user], cursor: { previous: null, next: null } });
      }
      if (path === "/api/session") return Response.json({ data: [info], cursor: { next: null } });
      return Response.json({ data: [] });
    };
    const store = openStore(":memory:");
    const conn = await connectOpencode({
      baseUrl: "http://fake",
      apiVersion: "v2",
      directory: "/repo",
      sink: store,
      fetch: fakeFetch as typeof fetch,
      connectTimeoutMs: 5_000,
    });
    const latest = () =>
      store
        .read({ session_id: `opencode:${info.id}` })
        .filter((event) => event.type === "session.updated")
        .at(-1)?.data;
    try {
      await conn.updateSession(info.id, { archived: true });
      expect(readbacks).toBe(1);
      expect(latest()).toMatchObject({ archived: true });
    } finally {
      conn.stop();
      store.close();
    }
  });

  test("a new v2 run inside the idle debounce window cancels the stale idle callback", async () => {
    const enc = new TextEncoder();
    let streamCtrl: ReadableStreamDefaultController<Uint8Array> | undefined;
    const fakeFetch = async (input: Request | URL | string) => {
      const req = requestOf(input);
      const path = new URL(req.url).pathname;
      if (path === "/api/event") {
        return new Response(
          new ReadableStream<Uint8Array>({
            start(ctrl) {
              streamCtrl = ctrl;
              ctrl.enqueue(enc.encode(`data: ${JSON.stringify({ id: "connected", type: "server.connected", data: {} })}\n\n`));
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      }
      if (path === `/api/session/${info.id}/message`) {
        return Response.json({ data: [user], cursor: { previous: null, next: null } });
      }
      if (path === "/api/session") return Response.json({ data: [info], cursor: { next: null } });
      return Response.json({ data: [] });
    };
    const store = openStore(":memory:");
    const conn = await connectOpencode({
      baseUrl: "http://fake",
      apiVersion: "v2",
      directory: "/repo",
      sink: store,
      fetch: fakeFetch as typeof fetch,
      connectTimeoutMs: 5_000,
    });
    const push = (payload: unknown) => {
      streamCtrl?.enqueue(enc.encode(`data: ${JSON.stringify(payload)}\n\n`));
    };
    try {
      await conn.refreshSessions();
      // First run ends -> schedules 1s debounced idle rebuild + idle status callback.
      push({ id: "e_idle", type: "session.idle", data: { sessionID: info.id } });
      await Bun.sleep(100);
      // Before the 1s debounce completes, a new prompt starts running.
      push({
        id: "e_new_user",
        type: "message.updated",
        data: {
          sessionID: info.id,
          info: { id: "msg_user_2", role: "user", sessionID: info.id, time: { created: 10 } },
        },
      });
      push({
        id: "e_new_asst",
        type: "message.updated",
        data: {
          sessionID: info.id,
          info: {
            id: "msg_asst_2",
            role: "assistant",
            parentID: "msg_user_2",
            sessionID: info.id,
            time: { created: 11 },
            providerID: "p",
            modelID: "m",
          },
        },
      });
      // Wait past the 1s idle debounce + rebuild completion.
      await Bun.sleep(1_250);
      const events = store.read({ session_id: `opencode:${info.id}` });
      const view = projectSession(events);
      expect(view.busy).toBe(true);
    } finally {
      conn.stop();
      store.close();
    }
  });
});
