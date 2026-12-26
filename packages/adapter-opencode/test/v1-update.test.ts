import { describe, expect, test } from "bun:test";
import { openStore } from "@agent-strata/store";
import { connectOpencode } from "../src/index";

const sid = "ses_v1";

describe("v1 session update", () => {
  test("archive changes survive repeated writes, sync and reconnect with a fixed transcript clock", async () => {
    const enc = new TextEncoder();
    const server: { title: string; archived?: number } = { title: "v1 smoke" };
    const bodies: Record<string, unknown>[] = [];
    let refuse = false;

    const session = () => ({
      id: sid,
      directory: "/repo",
      title: server.title,
      time: { created: 1, updated: 1, ...(server.archived !== undefined ? { archived: server.archived } : {}) },
    });

    const fakeFetch = async (input: RequestInfo | URL) => {
      const req = input instanceof Request ? input : new Request(input);
      const url = new URL(req.url);
      if (url.pathname === "/event" || url.pathname === "/global/event") {
        return new Response(
          new ReadableStream<Uint8Array>({
            start(ctrl) {
              ctrl.enqueue(enc.encode(`data: ${JSON.stringify({ type: "server.connected", properties: {} })}\n\n`));
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      }
      if (url.pathname === `/session/${sid}` && req.method === "PATCH") {
        if (refuse) return Response.json({ data: { message: "session not found" } }, { status: 404 });
        const body = (await req.json()) as Record<string, unknown>;
        bodies.push(body);
        if (typeof body.title === "string") server.title = body.title;
        // A v1 server reads `time.archived`; 0 is how it records "not archived".
        const time = body.time as { archived?: unknown } | undefined;
        if (typeof time?.archived === "number") server.archived = time.archived > 0 ? time.archived : undefined;
        // v1 answers with the session itself, so there is nothing to read back.
        return Response.json(session());
      }
      if (url.pathname === `/session/${sid}`) return Response.json(session());
      if (url.pathname === "/session" || url.pathname === "/experimental/session") return Response.json([session()]);
      return Response.json([]);
    };

    const store = openStore(":memory:");
    const connect = () => connectOpencode({
      baseUrl: "http://fake",
      apiVersion: "v1",
      directory: "/repo",
      sink: store,
      fetch: fakeFetch as typeof fetch,
      connectTimeoutMs: 5_000,
    });
    let conn = await connect();
    const latest = () =>
      store
        .read({ session_id: `opencode:${sid}` })
        .filter((event) => event.type === "session.updated")
        .at(-1)?.data as { archived?: boolean; title?: string } | undefined;

    try {
      await conn.updateSession(sid, { archived: true });
      // The v1 shape is unchanged, and the v2 boolean must not leak into it.
      expect(typeof (bodies[0]?.time as { archived?: unknown } | undefined)?.archived).toBe("number");
      expect(bodies[0]).not.toHaveProperty("archived");
      expect(latest()).toMatchObject({ archived: true });

      await conn.updateSession(sid, { archived: false });
      expect((bodies[1]?.time as { archived?: unknown } | undefined)?.archived).toBe(0);
      // The second write of one session has to land as well.
      expect(latest()).toMatchObject({ archived: false });

      // Archive again: OpenCode does not bump time.updated for an archive
      // write, so this event must still be distinct from the first archive.
      await conn.updateSession(sid, { archived: true });
      expect(latest()).toMatchObject({ archived: true });
      await conn.updateSession(sid, { archived: false });
      expect(latest()).toMatchObject({ archived: false });

      // A per-connection counter would start at one again and the second
      // write would collide with the earlier restore.
      conn.stop();
      conn = await connect();
      await conn.updateSession(sid, { archived: true });
      expect(latest()).toMatchObject({ archived: true });
      await conn.updateSession(sid, { archived: false });
      expect(latest()).toMatchObject({ archived: false });

      await conn.updateSession(sid, { title: "renamed" });
      expect(bodies.at(-1)).toEqual({ title: "renamed" });
      expect(latest()).toMatchObject({ title: "renamed" });

      // External changes can also arrive solely via the metadata crawl.
      // Neither the transcript clock nor the sync frame id changes.
      await conn.refreshSessions();
      server.archived = 123;
      await conn.refreshSessions();
      expect(latest()).toMatchObject({ archived: true });
      server.archived = undefined;
      await conn.refreshSessions();
      expect(latest()).toMatchObject({ archived: false });

      server.archived = 456;
      await conn.refreshSessions();
      expect(latest()).toMatchObject({ archived: true });
      conn.stop();
      server.archived = undefined;
      conn = await connect();
      await conn.refreshSessions();
      expect(latest()).toMatchObject({ archived: false });
      const count = store.read({ session_id: `opencode:${sid}` }).length;
      conn.stop();
      conn = await connect();
      await conn.refreshSessions();
      expect(store.read({ session_id: `opencode:${sid}` })).toHaveLength(count);

      refuse = true;
      await expect(conn.updateSession(sid, { archived: true })).rejects.toThrow();
      // A refused write says nothing, so the store still holds the rename.
      expect(latest()).toMatchObject({ archived: false, title: "renamed" });
    } finally {
      conn.stop();
      store.close();
    }
  });
});
