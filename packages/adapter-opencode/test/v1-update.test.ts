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

  test("a delayed sync snapshot that started before a local archive does not roll it back", async () => {
    const enc = new TextEncoder();
    const server: { title: string; archived?: number } = { title: "race" };
    let holdList = false;
    let releaseList: (() => void) | undefined;
    const listHeld = new Promise<void>((resolve) => {
      releaseList = resolve;
    });
    let listWaiting: (() => void) | undefined;
    const listStarted = new Promise<void>((resolve) => {
      listWaiting = resolve;
    });
    const session = () => ({
      id: sid,
      directory: "/repo",
      title: server.title,
      time: { created: 1, updated: 1, ...(server.archived ? { archived: server.archived } : {}) },
    });
    const fakeFetch = async (input: string | URL | Request, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const url = new URL(req.url);
      if (url.pathname === "/global/event" || url.pathname === "/event") {
        const body = new ReadableStream({
          start(c) {
            c.enqueue(enc.encode('data: {"type":"server.connected"}\n\n'));
          },
        });
        return new Response(body, { headers: { "content-type": "text/event-stream" } });
      }
      if (url.pathname === `/session/${sid}` && req.method === "PATCH") {
        const patch = (await req.json()) as { title?: string; time?: { archived?: number } };
        if (patch.title !== undefined) server.title = patch.title;
        if (patch.time && "archived" in patch.time) {
          server.archived = patch.time.archived || undefined;
        }
        return Response.json(session());
      }
      if (url.pathname === "/session" || url.pathname === "/experimental/session") {
        const snapshot = session();
        if (holdList) {
          listWaiting?.();
          await listHeld;
        }
        return Response.json([snapshot]);
      }
      if (url.pathname === `/session/${sid}`) return Response.json(session());
      return Response.json([]);
    };

    const store = openStore(":memory:");
    const conn = await connectOpencode({
      baseUrl: "http://fake",
      apiVersion: "v1",
      directory: "/repo",
      sink: store,
      fetch: fakeFetch as typeof fetch,
      connectTimeoutMs: 5_000,
    });
    const latest = () =>
      store
        .read({ session_id: `opencode:${sid}` })
        .filter((event) => event.type === "session.updated")
        .at(-1)?.data;

    try {
      await conn.refreshSessions();
      expect(latest()).toMatchObject({ archived: false });

      // Start a sync crawl that captures the old unarchived snapshot and pauses.
      holdList = true;
      const slowSync = conn.refreshSessions();
      await listStarted;

      // User archives the session while the old sync is still in flight.
      await conn.updateSession(sid, { archived: true });
      expect(latest()).toMatchObject({ archived: true });

      // The delayed sync returns its pre-archive snapshot; it must not roll back the archive.
      holdList = false;
      releaseList?.();
      await slowSync;
      expect(latest()).toMatchObject({ archived: true });

      // A subsequent sync started after the write still picks up external changes.
      server.archived = undefined;
      await conn.refreshSessions();
      expect(latest()).toMatchObject({ archived: false });
    } finally {
      conn.stop();
      store.close();
    }
  });

  test("a slow rebuild refreshes session metadata when a local archive lands mid-read", async () => {
    const enc = new TextEncoder();
    const server: { title: string; archived?: number } = { title: "rebuild-race" };
    let holdMessages = false;
    let releaseMessages: (() => void) | undefined;
    const messagesHeld = new Promise<void>((resolve) => {
      releaseMessages = resolve;
    });
    let messagesWaiting: (() => void) | undefined;
    const messagesStarted = new Promise<void>((resolve) => {
      messagesWaiting = resolve;
    });
    const session = () => ({
      id: sid,
      directory: "/repo",
      title: server.title,
      time: { created: 1, updated: 1, ...(server.archived ? { archived: server.archived } : {}) },
    });
    const fakeFetch = async (input: string | URL | Request, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const url = new URL(req.url);
      if (url.pathname === "/global/event" || url.pathname === "/event") {
        const body = new ReadableStream({
          start(c) {
            c.enqueue(enc.encode('data: {"type":"server.connected"}\n\n'));
          },
        });
        return new Response(body, { headers: { "content-type": "text/event-stream" } });
      }
      if (url.pathname === `/session/${sid}` && req.method === "PATCH") {
        const patch = (await req.json()) as { time?: { archived?: number } };
        if (patch.time && "archived" in patch.time) {
          server.archived = patch.time.archived || undefined;
        }
        return Response.json(session());
      }
      if (url.pathname === `/session/${sid}/message`) {
        if (holdMessages) {
          messagesWaiting?.();
          await messagesHeld;
        }
        return Response.json([]);
      }
      if (url.pathname === `/session/${sid}`) return Response.json(session());
      if (url.pathname === "/session" || url.pathname === "/experimental/session") return Response.json([session()]);
      return Response.json([]);
    };

    const store = openStore(":memory:");
    const conn = await connectOpencode({
      baseUrl: "http://fake",
      apiVersion: "v1",
      directory: "/repo",
      sink: store,
      fetch: fakeFetch as typeof fetch,
      connectTimeoutMs: 5_000,
    });
    const latest = () =>
      store
        .read({ session_id: `opencode:${sid}` })
        .filter((event) => event.type === "session.updated")
        .at(-1)?.data;

    try {
      await conn.refreshSessions();
      expect(latest()).toMatchObject({ archived: false });

      // Start a full rebuild whose messages read pauses after fetching unarchived info.
      holdMessages = true;
      const slowRebuild = conn.rebuildSession(sid, "/repo");
      await messagesStarted;

      // User archives while the rebuild's message fetch is still in flight.
      await conn.updateSession(sid, { archived: true });
      expect(latest()).toMatchObject({ archived: true });

      // Rebuild finishes: it must re-fetch sessionInfo and keep archived: true in SQLite.
      holdMessages = false;
      releaseMessages?.();
      await slowRebuild;
      expect(latest()).toMatchObject({ archived: true });
    } finally {
      conn.stop();
      store.close();
    }
  });

  test("refreshing metadata mid-import does not advance the transcript revision past fetched messages", async () => {
    const enc = new TextEncoder();
    const server: { title: string; updated: number; archived?: number } = { title: "v2", updated: 2 };
    const messages = [
      {
        info: { id: "m1", sessionID: sid, role: "user", time: { created: 1 } },
        parts: [{ id: "p1", sessionID: sid, messageID: "m1", type: "text", text: "first" }],
      },
      {
        info: { id: "m2", sessionID: sid, role: "user", time: { created: 2 } },
        parts: [{ id: "p2", sessionID: sid, messageID: "m2", type: "text", text: "second" }],
      },
    ];
    let holdMessages = false;
    let releaseMessages: (() => void) | undefined;
    const messagesHeld = new Promise<void>((resolve) => {
      releaseMessages = resolve;
    });
    let messagesWaiting: (() => void) | undefined;
    const messagesStarted = new Promise<void>((resolve) => {
      messagesWaiting = resolve;
    });
    const session = () => ({
      id: sid,
      directory: "/repo",
      title: server.title,
      time: { created: 1, updated: server.updated, ...(server.archived ? { archived: server.archived } : {}) },
    });
    const fakeFetch = async (input: string | URL | Request, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const url = new URL(req.url);
      if (url.pathname === "/global/event" || url.pathname === "/event") {
        const body = new ReadableStream({
          start(c) {
            c.enqueue(enc.encode('data: {"type":"server.connected"}\n\n'));
          },
        });
        return new Response(body, { headers: { "content-type": "text/event-stream" } });
      }
      if (url.pathname === `/session/${sid}` && req.method === "PATCH") {
        const patch = (await req.json()) as { time?: { archived?: number } };
        if (patch.time && "archived" in patch.time) {
          server.archived = patch.time.archived || undefined;
        }
        return Response.json(session());
      }
      if (url.pathname === `/session/${sid}/message`) {
        const snap = messages.slice();
        if (holdMessages) {
          messagesWaiting?.();
          await messagesHeld;
        }
        return Response.json(snap);
      }
      if (url.pathname === `/session/${sid}`) return Response.json(session());
      if (url.pathname === "/session" || url.pathname === "/experimental/session") return Response.json([session()]);
      return Response.json([]);
    };

    const store = openStore(":memory:");
    const conn = await connectOpencode({
      baseUrl: "http://fake",
      apiVersion: "v1",
      directory: "/repo",
      sink: store,
      fetch: fakeFetch as typeof fetch,
      connectTimeoutMs: 5_000,
    });
    const userTurns = () =>
      store
        .read({ session_id: `opencode:${sid}` })
        .filter((event) => event.type === "turn.user")
        .map((event) => event.data.turn_id);

    try {
      // Begin importing at rev 2 (2 messages); pause before the message response lands.
      holdMessages = true;
      const importing = conn.importSession(sid, "/repo");
      await messagesStarted;

      // While messages are in flight, a 3rd message lands (rev 3) and the user archives.
      messages.push({
        info: { id: "m3", sessionID: sid, role: "user", time: { created: 3 } },
        parts: [{ id: "p3", sessionID: sid, messageID: "m3", type: "text", text: "third" }],
      });
      server.updated = 3;
      await conn.updateSession(sid, { archived: true });

      holdMessages = false;
      releaseMessages?.();
      await importing;
      expect(userTurns()).toEqual(["m1", "m2"]);

      // Because the watermark stayed at rev 2, the next sync sees rev 3 and imports m3.
      await conn.refreshSessions();
      expect(userTurns()).toEqual(["m1", "m2", "m3"]);
    } finally {
      conn.stop();
      store.close();
    }
  });
});
