import { describe, expect, test } from "bun:test";
import { openStore } from "@agent-strata/store";
import { connectOpencode } from "../src/index";

const sid = "ses_v1";

function signal() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

// Freeze exactly one response after reading the data. Writes made while it is
// in flight must not change what the delayed request returns.
function nextResponse() {
  let hold: (() => Promise<void>) | undefined;
  return {
    pause() {
      const started = signal();
      const released = signal();
      hold = () => {
        hold = undefined;
        started.resolve();
        return released.promise;
      };
      return { started: started.promise, release: released.resolve };
    },
    async send(data: unknown) {
      const response = Response.json(data);
      if (hold) await hold();
      return response;
    },
  };
}

function userMessage(n: number, text: string) {
  const id = `m${n}`;
  return {
    info: { id, sessionID: sid, role: "user", time: { created: n } },
    parts: [{ id: `p${n}`, sessionID: sid, messageID: id, type: "text", text }],
  };
}

function v1Session(title: string, updated = 1) {
  const server = {
    title,
    updated,
    archived: undefined as number | undefined,
    refuse: false,
    bodies: [] as Record<string, unknown>[],
    messages: [] as ReturnType<typeof userMessage>[],
    listRead: nextResponse(),
    messageRead: nextResponse(),
  };
  const session = () => ({
    id: sid,
    directory: "/repo",
    title: server.title,
    time: { created: 1, updated: server.updated, ...(server.archived ? { archived: server.archived } : {}) },
  });
  const fakeFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(input, init);
    const { pathname } = new URL(req.url);
    if (pathname === "/event" || pathname === "/global/event") {
      const stream = new ReadableStream<Uint8Array>({
        start(ctrl) {
          ctrl.enqueue(new TextEncoder().encode('data: {"type":"server.connected","properties":{}}\n\n'));
        },
      });
      return new Response(stream, { headers: { "content-type": "text/event-stream" } });
    }
    if (pathname === "/session" || pathname === "/experimental/session") return server.listRead.send([session()]);
    if (pathname === `/session/${sid}/message`) return server.messageRead.send(server.messages);
    if (pathname !== `/session/${sid}`) return Response.json([]);
    if (req.method === "PATCH") {
      if (server.refuse) return Response.json({ data: { message: "session not found" } }, { status: 404 });
      const body = (await req.json()) as Record<string, unknown>;
      server.bodies.push(body);
      if (typeof body.title === "string") server.title = body.title;
      // v1 clears an archive with time.archived = 0.
      const time = body.time as { archived?: unknown } | undefined;
      if (typeof time?.archived === "number") server.archived = time.archived > 0 ? time.archived : undefined;
    }
    return Response.json(session());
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
  const events = () => store.read({ session_id: `opencode:${sid}` });
  const latest = () => events().filter((event) => event.type === "session.updated").at(-1)?.data;
  return { server, connect, events, latest, store };
}

describe("v1 session update", () => {
  test("archive changes survive repeated writes, sync and reconnect with a fixed transcript clock", async () => {
    const { server, connect, events, latest, store } = v1Session("v1 smoke");
    const { bodies } = server;
    let conn = await connect();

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
      const count = events().length;
      conn.stop();
      conn = await connect();
      await conn.refreshSessions();
      expect(events()).toHaveLength(count);

      server.refuse = true;
      await expect(conn.updateSession(sid, { archived: true })).rejects.toThrow();
      // A refused write says nothing, so the store still holds the rename.
      expect(latest()).toMatchObject({ archived: false, title: "renamed" });
    } finally {
      conn.stop();
      store.close();
    }
  });

  test("a delayed sync snapshot that started before a local archive does not roll it back", async () => {
    const { server, connect, latest, store } = v1Session("race");
    const conn = await connect();

    try {
      await conn.refreshSessions();
      expect(latest()).toMatchObject({ archived: false });

      // Start a sync crawl that captures the old unarchived snapshot and pauses.
      const delayed = server.listRead.pause();
      const slowSync = conn.refreshSessions();
      await delayed.started;

      // User archives the session while the old sync is still in flight.
      await conn.updateSession(sid, { archived: true });
      expect(latest()).toMatchObject({ archived: true });

      // The delayed sync returns its pre-archive snapshot; it must not roll back the archive.
      delayed.release();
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
    const { server, connect, latest, store } = v1Session("rebuild-race");
    const conn = await connect();

    try {
      await conn.refreshSessions();
      expect(latest()).toMatchObject({ archived: false });

      // Start a full rebuild whose messages read pauses after fetching unarchived info.
      const delayed = server.messageRead.pause();
      const slowRebuild = conn.rebuildSession(sid, "/repo");
      await delayed.started;

      // User archives while the rebuild's message fetch is still in flight.
      await conn.updateSession(sid, { archived: true });
      expect(latest()).toMatchObject({ archived: true });

      // Rebuild finishes: it must re-fetch sessionInfo and keep archived: true in SQLite.
      delayed.release();
      await slowRebuild;
      expect(latest()).toMatchObject({ archived: true });
    } finally {
      conn.stop();
      store.close();
    }
  });

  test("refreshing metadata mid-import does not advance the transcript revision past fetched messages", async () => {
    const { server, connect, events, store } = v1Session("import-race", 2);
    server.messages = [userMessage(1, "first"), userMessage(2, "second")];
    const conn = await connect();
    const userTurns = () => events().filter((event) => event.type === "turn.user").map((event) => event.data.turn_id);

    try {
      // Begin importing at rev 2 (2 messages); pause before the message response lands.
      const delayed = server.messageRead.pause();
      const importing = conn.importSession(sid, "/repo");
      await delayed.started;

      // While messages are in flight, a 3rd message lands (rev 3) and the user archives.
      server.messages.push(userMessage(3, "third"));
      server.updated = 3;
      await conn.updateSession(sid, { archived: true });

      delayed.release();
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
