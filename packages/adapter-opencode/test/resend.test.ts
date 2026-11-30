import { describe, expect, test } from "bun:test";
import { openStore } from "@agent-strata/store";
import { connectOpencode } from "../src/index";

type Recorded = { method: string; path: string; body?: unknown };

function requestOf(input: Request | URL | string): Request {
  return input instanceof Request ? input : new Request(input);
}

async function connectFake(opts: {
  existingMessage?: boolean;
  apiVersion?: "v1" | "v2";
}) {
  const requests: Recorded[] = [];
  const enc = new TextEncoder();
  const v2 = opts.apiVersion === "v2";
  const fakeFetch = async (input: Request | URL | string) => {
    const req = requestOf(input);
    const url = new URL(req.url);
    const path = url.pathname;
    let body: unknown;
    if (req.method !== "GET" && req.method !== "HEAD") {
      try {
        body = await req.clone().json();
      } catch {
        body = undefined;
      }
    }
    requests.push({ method: req.method, path, body });
    if ((!v2 && (path === "/global/event" || path === "/event")) || (v2 && path === "/api/event")) {
      const frame = v2
        ? { id: "connected", type: "server.connected", data: {} }
        : { id: "connected", type: "server.connected", properties: {} };
      return new Response(
        new ReadableStream<Uint8Array>({
          start(ctrl) {
            ctrl.enqueue(enc.encode(`data: ${JSON.stringify(frame)}\n\n`));
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    }
    if (!v2 && path === "/session/ses/message/msg_retry") {
      if (opts.existingMessage) return Response.json({ info: { id: "msg_retry" }, parts: [] });
      return Response.json({ error: "not found" }, { status: 404 });
    }
    if (!v2 && path === "/session/ses/prompt_async") return Response.json({});
    if (v2 && path === "/api/session/ses/prompt") return Response.json({ data: {} });
    return Response.json(v2 ? { data: [] } : []);
  };
  const store = openStore(":memory:");
  const conn = await connectOpencode({
    baseUrl: "http://fake",
    apiVersion: opts.apiVersion,
    sink: store,
    fetch: fakeFetch as typeof fetch,
    connectTimeoutMs: 5_000,
  });
  return { conn, store, requests };
}

describe("a v1 prompt retried under one message id", () => {
  test("an existing message is not posted again", async () => {
    const { conn, store, requests } = await connectFake({ existingMessage: true });
    try {
      await conn.prompt("ses", [{ type: "text", text: "hello" }], { messageId: "msg_retry" });
      expect(requests.some((r) => r.method === "GET" && r.path === "/session/ses/message/msg_retry")).toBe(true);
      expect(requests.some((r) => r.method === "POST" && r.path === "/session/ses/prompt_async")).toBe(false);
    } finally {
      conn.stop();
      store.close();
    }
  });

  test("a missing message posts with the message id and a deterministic first text part id", async () => {
    const { conn, store, requests } = await connectFake({ existingMessage: false });
    try {
      await conn.prompt(
        "ses",
        [
          { type: "file", mime: "text/plain", url: "file:///tmp/a", filename: "a" },
          { type: "text", text: "hello" },
          { type: "text", text: "second" },
        ],
        { messageId: "msg_retry" },
      );
      const post = requests.find((r) => r.method === "POST" && r.path === "/session/ses/prompt_async");
      expect(post).toBeDefined();
      const body = post?.body as { messageID?: string; parts?: { type: string; id?: string }[] };
      expect(body.messageID).toBe("msg_retry");
      expect(body.parts?.map((part) => part.id)).toEqual([undefined, "prt_retry", undefined]);
    } finally {
      conn.stop();
      store.close();
    }
  });

  test("without a message id nothing is read or stamped", async () => {
    const { conn, store, requests } = await connectFake({ existingMessage: false });
    try {
      await conn.prompt("ses", [{ type: "text", text: "hello" }]);
      expect(requests.some((r) => r.method === "GET" && r.path.includes("/message/msg_"))).toBe(false);
      const post = requests.find((r) => r.method === "POST" && r.path === "/session/ses/prompt_async");
      const body = post?.body as { messageID?: string; parts?: { id?: string }[] };
      expect(body.messageID).toBeUndefined();
      expect(body.parts?.[0]?.id).toBeUndefined();
    } finally {
      conn.stop();
      store.close();
    }
  });

  test("the v2 prompt path sends the id without the v1 message read", async () => {
    const { conn, store, requests } = await connectFake({ apiVersion: "v2" });
    try {
      await conn.prompt("ses", [{ type: "text", text: "hello" }], { messageId: "msg_retry" });
      expect(requests.some((r) => r.method === "GET" && r.path.includes("/message/msg_retry"))).toBe(false);
      const post = requests.find((r) => r.method === "POST" && r.path === "/api/session/ses/prompt");
      expect(post).toBeDefined();
      expect((post!.body as { id?: string }).id).toBe("msg_retry");
    } finally {
      conn.stop();
      store.close();
    }
  });
});
