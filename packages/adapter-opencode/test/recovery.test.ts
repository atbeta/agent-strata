import { describe, expect, test } from "bun:test";
import { projectSession } from "@agent-strata/projector";
import { openStore } from "@agent-strata/store";
import { connectOpencode } from "../src/index";

type Recorded = { method: string; path: string; body?: unknown };

function makeFake(
  options: {
    existingMessages?: Set<string>;
    failPromptOnCall?: number;
  } = {},
) {
  const enc = new TextEncoder();
  const requests: Recorded[] = [];
  let promptCalls = 0;
  let send: ((frame: unknown) => void) | undefined;
  const fakeFetch = async (input: Request | URL | string, init?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(input, init);
    const url = new URL(req.url);
    let body: unknown;
    if (req.method !== "GET" && req.method !== "HEAD") {
      try {
        body = await req.clone().json();
      } catch {
        body = undefined;
      }
    }
    requests.push({ method: req.method, path: url.pathname, body });
    if (url.pathname === "/global/event" || url.pathname === "/event") {
      return new Response(
        new ReadableStream<Uint8Array>({
          start(ctrl) {
            send = (frame) => ctrl.enqueue(enc.encode(`data: ${JSON.stringify(frame)}\n\n`));
            send({ id: "connected", type: "server.connected", properties: {} });
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    }
    if (url.pathname === "/session/ses/prompt_async") {
      promptCalls += 1;
      if (options.failPromptOnCall === promptCalls) {
        return Response.json({ message: "retry rejected" }, { status: 500 });
      }
      return Response.json({});
    }
    if (url.pathname.startsWith("/session/ses/message/")) {
      const id = url.pathname.split("/").pop() ?? "";
      if (options.existingMessages?.has(id)) return Response.json({ info: { id }, parts: [] });
      return Response.json({ error: "not found" }, { status: 404 });
    }
    if (url.pathname === "/session/status") return Response.json({ ses: { type: "busy" } });
    if (url.pathname === "/session/ses/abort") return Response.json(true);
    return Response.json([]);
  };
  return { fakeFetch, requests, push: (frame: unknown) => send?.(frame) };
}

function assistantUpdated(id: string, parentID: string, created = 1) {
  return {
    id: `evt-${id}-created`,
    type: "message.updated",
    properties: {
      sessionID: "ses",
      info: {
        id,
        sessionID: "ses",
        role: "assistant",
        parentID,
        mode: "build",
        agent: "build",
        path: { cwd: "/repo", root: "/repo" },
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        modelID: "m",
        providerID: "p",
        time: { created },
      },
    },
  };
}

function abortedError(id: string) {
  return {
    id,
    type: "session.error",
    properties: {
      sessionID: "ses",
      error: { name: "MessageAbortedError", data: { message: "Aborted" } },
    },
  };
}

async function until(check: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check() && Date.now() < deadline) await Bun.sleep(10);
  expect(check()).toBe(true);
}

describe("zero-output abort recovery", () => {
  test("an unexpected early abort resets the directory and retries the same prompt once", async () => {
    const fake = makeFake();
    const store = openStore(":memory:");
    const disposed: (string | undefined)[] = [];
    const conn = await connectOpencode({
      baseUrl: "http://fake",
      directory: "/repo",
      sink: store,
      fetch: fake.fakeFetch as typeof fetch,
      connectTimeoutMs: 5_000,
      resetInstance: async (dir) => {
        disposed.push(dir);
      },
    });
    try {
      // First message is stopped before producing any output: that is the
      // early-cancel shape that can poison a 1.x directory instance.
      await conn.prompt("ses", [{ type: "text", text: "first" }], { messageId: "msg_user0" });
      fake.push(assistantUpdated("msg_assist0", "msg_user0", 0));
      await conn.abort("ses", "/repo");
      fake.push(abortedError("evt-error0"));
      await until(() =>
        store
          .read({ session_id: "opencode:ses" })
          .some(
            (event) =>
              event.type === "turn.assistant" &&
              event.data.turn_id === "msg_user0" &&
              event.data.stop_reason === "stopped",
          ),
      );
      expect(disposed).toHaveLength(0);

      await conn.prompt("ses", [{ type: "text", text: "hello" }], { messageId: "msg_user1" });
      fake.push(assistantUpdated("msg_assist1", "msg_user1"));
      fake.push(abortedError("evt-error1"));

      await until(() => disposed.length === 1 && fake.requests.filter((r) => r.path === "/session/ses/prompt_async").length === 3);
      expect(disposed).toEqual(["/repo"]);
      const posts = fake.requests.filter((r) => r.method === "POST" && r.path === "/session/ses/prompt_async");
      expect(posts.map((p) => (p.body as { messageID?: string }).messageID)).toEqual([
        "msg_user0",
        "msg_user1",
        "msg_user1",
      ]);
      expect((posts[2]!.body as { parts?: { id?: string }[] }).parts?.[0]?.id).toBe("prt_user1");

      // The first zero-output reply was held back; nothing stopped is visible.
      const stored = store.read({ session_id: "opencode:ses" });
      expect(
        stored.some(
          (event) =>
            event.type === "turn.assistant" &&
            event.data.turn_id === "msg_user1" &&
            event.data.stop_reason === "stopped",
        ),
      ).toBe(false);

      // A second zero-output abort on the retry is no longer recovered.
      fake.push(assistantUpdated("msg_assist2", "msg_user1", 2));
      fake.push(abortedError("evt-error2"));
      await until(() =>
        store
          .read({ session_id: "opencode:ses" })
          .some(
            (event) =>
              event.type === "turn.assistant" &&
              event.data.turn_id === "msg_user1" &&
              event.data.stop_reason === "stopped",
          ),
      );
      expect(disposed).toHaveLength(1);
      expect(fake.requests.filter((r) => r.method === "POST" && r.path === "/session/ses/prompt_async")).toHaveLength(3);
    } finally {
      conn.stop();
      store.close();
    }
  });

  test("an ordinary directory's zero-output abort is left untouched", async () => {
    const fake = makeFake();
    const store = openStore(":memory:");
    const disposed: (string | undefined)[] = [];
    const conn = await connectOpencode({
      baseUrl: "http://fake",
      directory: "/repo",
      sink: store,
      fetch: fake.fakeFetch as typeof fetch,
      connectTimeoutMs: 5_000,
      resetInstance: async (dir) => {
        disposed.push(dir);
      },
    });
    try {
      await conn.prompt("ses", [{ type: "text", text: "hello" }], { messageId: "msg_userN" });
      fake.push(assistantUpdated("msg_assistN", "msg_userN"));
      fake.push(abortedError("evt-errorN"));
      await until(() =>
        store
          .read({ session_id: "opencode:ses" })
          .some(
            (event) =>
              event.type === "turn.assistant" &&
              event.data.turn_id === "msg_userN" &&
              event.data.stop_reason === "stopped",
          ),
      );
      expect(disposed).toHaveLength(0);
      expect(fake.requests.filter((r) => r.method === "POST" && r.path === "/session/ses/prompt_async")).toHaveLength(1);
    } finally {
      conn.stop();
      store.close();
    }
  });

  test("a duplicate prompt with an existing message does not arm a later recovery", async () => {
    const fake = makeFake({ existingMessages: new Set(["msg_userDup"]) });
    const store = openStore(":memory:");
    const disposed: (string | undefined)[] = [];
    const conn = await connectOpencode({
      baseUrl: "http://fake",
      directory: "/repo",
      sink: store,
      fetch: fake.fakeFetch as typeof fetch,
      connectTimeoutMs: 5_000,
      resetInstance: async (dir) => {
        disposed.push(dir);
      },
    });
    try {
      await conn.prompt("ses", [{ type: "text", text: "already sent" }], { messageId: "msg_userDup" });
      await conn.abort("ses", "/repo");
      await conn.prompt("ses", [{ type: "text", text: "next" }], { messageId: "msg_userE" });
      fake.push(assistantUpdated("msg_assistE", "msg_userE"));
      fake.push(abortedError("evt-errorE"));
      await until(() =>
        store
          .read({ session_id: "opencode:ses" })
          .some(
            (event) =>
              event.type === "turn.assistant" &&
              event.data.turn_id === "msg_userE" &&
              event.data.stop_reason === "stopped",
          ),
      );
      expect(disposed).toHaveLength(0);
      expect(fake.requests.filter((r) => r.method === "POST" && r.path === "/session/ses/prompt_async")).toHaveLength(1);
    } finally {
      conn.stop();
      store.close();
    }
  });

  test("an early abort on a prompt without messageId still arms recovery for the next prompt", async () => {
    const fake = makeFake();
    const store = openStore(":memory:");
    const disposed: (string | undefined)[] = [];
    const conn = await connectOpencode({
      baseUrl: "http://fake",
      directory: "/repo",
      sink: store,
      fetch: fake.fakeFetch as typeof fetch,
      connectTimeoutMs: 5_000,
      resetInstance: async (dir) => {
        disposed.push(dir);
      },
    });
    try {
      await conn.prompt("ses", [{ type: "text", text: "goal continuation" }]);
      await conn.abort("ses", "/repo");
      await conn.prompt("ses", [{ type: "text", text: "hello" }], { messageId: "msg_userG" });
      fake.push(assistantUpdated("msg_assistG", "msg_userG"));
      fake.push(abortedError("evt-errorG"));
      await until(() => disposed.length === 1);
      expect(disposed).toEqual(["/repo"]);
      const posts = fake.requests.filter((r) => r.method === "POST" && r.path === "/session/ses/prompt_async");
      expect(posts.map((p) => (p.body as { messageID?: string }).messageID)).toEqual([
        undefined,
        "msg_userG",
        "msg_userG",
      ]);
    } finally {
      conn.stop();
      store.close();
    }
  });

  test("a stop the reader asked for is not mistaken for a poisoned instance", async () => {
    const fake = makeFake();
    const store = openStore(":memory:");
    const disposed: (string | undefined)[] = [];
    const conn = await connectOpencode({
      baseUrl: "http://fake",
      directory: "/repo",
      sink: store,
      fetch: fake.fakeFetch as typeof fetch,
      connectTimeoutMs: 5_000,
      resetInstance: async (dir) => {
        disposed.push(dir);
      },
    });
    try {
      await conn.prompt("ses", [{ type: "text", text: "hello" }], { messageId: "msg_user2" });
      await conn.abort("ses", "/repo");
      fake.push(assistantUpdated("msg_assist3", "msg_user2"));
      fake.push(abortedError("evt-error3"));
      await until(() => store.read({ session_id: "opencode:ses" }).some((event) => event.type === "turn.assistant" && event.data.stop_reason === "stopped"));
      expect(disposed).toHaveLength(0);
      expect(fake.requests.filter((r) => r.method === "POST" && r.path === "/session/ses/prompt_async")).toHaveLength(1);
    } finally {
      conn.stop();
      store.close();
    }
  });

  test("recovery holds aborted close events so the session stays busy, and restores them if the retry fails", async () => {
    const fake = makeFake({ failPromptOnCall: 3 });
    const store = openStore(":memory:");
    let releaseReset: (() => void) | undefined;
    let resetStarted = false;
    const conn = await connectOpencode({
      baseUrl: "http://fake",
      directory: "/repo",
      sink: store,
      fetch: fake.fakeFetch as typeof fetch,
      connectTimeoutMs: 5_000,
      resetInstance: () =>
        new Promise<void>((resolve) => {
          resetStarted = true;
          releaseReset = resolve;
        }),
    });
    try {
      // Arm /repo with an early abort.
      await conn.prompt("ses", [{ type: "text", text: "first" }], { messageId: "msg_user0" });
      fake.push(assistantUpdated("msg_assist0", "msg_user0", 0));
      await conn.abort("ses", "/repo");
      fake.push(abortedError("evt-error0"));
      await until(() =>
        store
          .read({ session_id: "opencode:ses" })
          .some((event) => event.type === "turn.assistant" && event.data.turn_id === "msg_user0"),
      );

      // Next prompt hits a poisoned abort + idle close while reset is pending.
      await conn.prompt("ses", [{ type: "text", text: "hello" }], { messageId: "msg_user1" });
      fake.push(assistantUpdated("msg_assist1", "msg_user1", 1));
      await until(() => projectSession(store.read({ session_id: "opencode:ses" })).busy === true);

      fake.push(abortedError("evt-error1"));
      fake.push({ id: "evt-idle1", type: "session.idle", properties: { sessionID: "ses" } });
      await until(() => resetStarted);
      // Give the stream loop a tick to drain both the error and idle frames.
      await Bun.sleep(30);

      const duringRecovery = projectSession(store.read({ session_id: "opencode:ses" }));
      expect(duringRecovery.busy).toBe(true);
      expect(duringRecovery.settled_turn_id).not.toBe("msg_user1");

      // Let reset finish; the retry POST returns 500, so held events must be restored.
      releaseReset?.();
      await until(() =>
        store
          .read({ session_id: "opencode:ses" })
          .some(
            (event) =>
              event.type === "turn.assistant" &&
              event.data.turn_id === "msg_user1" &&
              event.data.stop_reason === "stopped",
          ),
      );
      const afterFailure = projectSession(store.read({ session_id: "opencode:ses" }));
      expect(afterFailure.busy).toBe(false);
    } finally {
      releaseReset?.();
      conn.stop();
      store.close();
    }
  });

  test("live output on an untracked prompt clears suspect state even when the remote server clock lags", async () => {
    const fake = makeFake();
    const store = openStore(":memory:");
    const disposed: (string | undefined)[] = [];
    const conn = await connectOpencode({
      baseUrl: "http://fake",
      directory: "/repo",
      sink: store,
      fetch: fake.fakeFetch as typeof fetch,
      connectTimeoutMs: 5_000,
      resetInstance: async (dir) => {
        disposed.push(dir);
      },
    });
    try {
      // Arm /repo with an early abort so msg_assist0 is already known to the mapper.
      await conn.prompt("ses", [{ type: "text", text: "first" }], { messageId: "msg_user0" });
      fake.push(assistantUpdated("msg_assist0", "msg_user0", Date.now() - 180_000));
      await conn.abort("ses", "/repo");
      fake.push(abortedError("evt-error0"));
      await until(() =>
        store
          .read({ session_id: "opencode:ses" })
          .some((event) => event.type === "turn.assistant" && event.data.turn_id === "msg_user0"),
      );

      // Start an untracked prompt (no messageId). Remote clock is 2 minutes behind local Date.now().
      await conn.prompt("ses", [{ type: "text", text: "goal continuation" }]);
      fake.push(assistantUpdated("msg_assist_remote", "msg_user_remote", Date.now() - 120_000));
      fake.push({
        id: "evt-delta-remote",
        type: "message.part.delta",
        properties: {
          sessionID: "ses",
          messageID: "msg_assist_remote",
          partID: "prt_remote",
          field: "text",
          delta: "real output",
        },
      });
      await until(() =>
        store
          .read({ session_id: "opencode:ses" })
          .some((event) => event.type === "session.status" && event.data.state === "busy"),
      );
      // Give noteLooseLiveOutput a tick to process the delta frame.
      await Bun.sleep(30);

      // Aborting after output arrived must not re-arm /repo as suspect.
      await conn.abort("ses", "/repo");
      await conn.prompt("ses", [{ type: "text", text: "after" }], { messageId: "msg_userAfter" });
      fake.push(assistantUpdated("msg_assistAfter", "msg_userAfter", Date.now() - 120_000));
      fake.push(abortedError("evt-errorAfter"));
      await until(() =>
        store
          .read({ session_id: "opencode:ses" })
          .some(
            (event) =>
              event.type === "turn.assistant" &&
              event.data.turn_id === "msg_userAfter" &&
              event.data.stop_reason === "stopped",
          ),
      );
      expect(disposed).toHaveLength(0);
    } finally {
      conn.stop();
      store.close();
    }
  });
});
