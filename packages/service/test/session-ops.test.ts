import { describe, expect, test } from "bun:test";
import { openStore } from "@agent-strata/store";
import { ConnectionRegistry } from "../src/connection-registry";
import type { BackendDriver, PromptOpts, PromptPart } from "../src/driver";
import { GoalRunner } from "../src/goal-runner";
import { SessionClaims } from "../src/identity";
import { makeSessionControl } from "../src/session-ops";

const CAPS = { prompt: true, abort: false, models: false, agents: false, import: false, manage: false };

function fakeDriver(overrides: Partial<BackendDriver> = {}): BackendDriver {
  return {
    id: "conn1",
    backend: "opencode",
    agent: "opencode",
    baseUrl: "http://127.0.0.1:1",
    capabilities: { ...CAPS },
    stop: () => {},
    createSession: async () => ({ casfId: "opencode:ses_new", nativeId: "ses_new" }),
    prompt: async () => {},
    abort: async () => {},
    listModels: async () => [],
    listAgents: async () => [],
    listWorkspaces: async () => [],
    indexSessions: async () => [],
    sync: async () => 0,
    rebuild: async () => 0,
    importSession: async () => {},
    rename: async () => {},
    archive: async () => {},
    deleteSession: async () => {},
    nativeId: (casfId) => (casfId === "opencode:ses_new" ? "ses_new" : undefined),
    ...overrides,
  };
}

function harness(driver?: BackendDriver, directoryOf?: (sessionId: string) => string | undefined) {
  const store = openStore(":memory:");
  const connections = new ConnectionRegistry();
  if (driver) connections.add(driver, () => undefined, undefined);
  const claims = new SessionClaims();
  const createdDirs = new Map<string, string>();
  const touched = new Set<string>();
  const control = makeSessionControl({
    connections,
    claims,
    createdDirs,
    touched,
    goalRunner: new GoalRunner({
      store,
      sessionView: () => {
        throw new Error("no events");
      },
      driverFor: (sessionId) => connections.driverFor(sessionId),
      directoryOf: () => undefined,
      hasPending: () => false,
    }),
    directoryOf: directoryOf ?? (() => "/repo"),
    driverFor: (sessionId) => connections.driverFor(sessionId),
  });
  return { store, connections, claims, createdDirs, touched, control };
}

describe("sessionControl", () => {
  test("create adopts the session and prompt marks it touched", async () => {
    const prompts: { native: string; parts: PromptPart[]; opts?: PromptOpts }[] = [];
    const driver = fakeDriver({
      prompt: async (native, parts, opts) => {
        prompts.push({ native, parts, opts });
      },
    });
    const h = harness(driver);

    expect(h.control.connections()).toEqual([{ id: "conn1", agent: "opencode", canPrompt: true }]);
    expect(h.control.connectionOf("opencode:ses_new")).toBeUndefined();

    const { sessionId } = await h.control.create({ connectionId: "conn1", title: "t", directory: "/repo" });
    expect(sessionId).toBe("opencode:ses_new");
    // owned by the connection that created it, claimed under the backend identity
    expect(h.connections.owns(sessionId)).toBe(true);
    expect(h.connections.connectionOf(sessionId)).toBe("conn1");
    expect(h.control.connectionOf(sessionId)).toBe("conn1");
    expect(h.claims.shadowed({ backend: "opencode", native_id: "ses_new" }, "opencode:other")).toBe(true);
    expect(h.createdDirs.get(sessionId)).toBe("/repo");

    await h.control.prompt(sessionId, "hello");
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toMatchObject({
      native: "ses_new",
      parts: [{ type: "text", text: "hello" }],
      opts: { directory: "/repo" },
    });
    // the mark the if_empty delete reads: the session counts as used until its turn lands
    expect(h.touched.has(sessionId)).toBe(true);
  });

  test("a refused prompt takes the touched mark back", async () => {
    const driver = fakeDriver({
      prompt: async () => {
        throw new Error("backend said no");
      },
    });
    const h = harness(driver);
    const { sessionId } = await h.control.create({ connectionId: "conn1" });
    await expect(h.control.prompt(sessionId, "hi")).rejects.toThrow("backend said no");
    expect(h.touched.has(sessionId)).toBe(false);
  });

  test("prompt passes the message id and the session's directory to the driver", async () => {
    const prompts: { native: string; opts?: PromptOpts }[] = [];
    const h = harness(fakeDriver({ prompt: async (native, _parts, opts) => void prompts.push({ native, opts }) }));
    const { sessionId } = await h.control.create({ connectionId: "conn1", directory: "/repo" });
    await h.control.prompt(sessionId, "hi", { messageId: "msg_0001abc" });
    expect(prompts[0]).toMatchObject({ native: "ses_new", opts: { messageId: "msg_0001abc", directory: "/repo" } });
  });

  test("archive passes the directory and restore flag, and refuses a backend without manage", async () => {
    const calls: { native: string; directory?: string; archived?: boolean }[] = [];
    const h = harness(
      fakeDriver({
        capabilities: { ...CAPS, manage: true },
        archive: async (native, directory, archived) => void calls.push({ native, directory, archived }),
      }),
    );
    const { sessionId } = await h.control.create({ connectionId: "conn1", directory: "/repo" });
    await h.control.archive(sessionId, true);
    await h.control.archive(sessionId, false);
    expect(calls).toEqual([
      { native: "ses_new", directory: "/repo", archived: true },
      { native: "ses_new", directory: "/repo", archived: false },
    ]);

    const plain = harness(fakeDriver());
    const created = await plain.control.create({ connectionId: "conn1", directory: "/repo" });
    await expect(plain.control.archive(created.sessionId, true)).rejects.toThrow("cannot archive");
  });

  test("a pinned connection adopts an unowned session again with the recorded directory", async () => {
    const prompts: PromptOpts[] = [];
    const h = harness(fakeDriver({ prompt: async (_native, _parts, opts) => void prompts.push(opts ?? {}) }));
    // what a restart leaves behind: the session exists upstream, nothing here owns it
    expect(h.connections.owns("opencode:ses_new")).toBe(false);
    await h.control.prompt("opencode:ses_new", "hi", { connectionId: "conn1", directory: "/elsewhere" });
    expect(h.connections.connectionOf("opencode:ses_new")).toBe("conn1");
    expect(h.claims.shadowed({ backend: "opencode", native_id: "ses_new" }, "opencode:other")).toBe(true);
    // the harness's directoryOf already knows /repo, so the recorded one is not forced over it
    expect(h.createdDirs.has("opencode:ses_new")).toBe(false);
    expect(prompts[0]?.directory).toBe("/repo");

    // an empty session has no events to name its directory: the recorded one is it
    const dirs = new Map<string, string>();
    const empty = harness(
      fakeDriver({ prompt: async (_native, _parts, opts) => void prompts.push(opts ?? {}) }),
      (id) => dirs.get(id),
    );
    const realSet = empty.createdDirs.set.bind(empty.createdDirs);
    empty.createdDirs.set = (k, v) => (dirs.set(k, v), realSet(k, v));
    await empty.control.prompt("opencode:ses_new", "hi", { connectionId: "conn1", directory: "/elsewhere" });
    expect(empty.createdDirs.get("opencode:ses_new")).toBe("/elsewhere");
    expect(prompts[1]?.directory).toBe("/elsewhere");
  });

  test("a pinned connection refuses a session another connection owns, or one that is gone", async () => {
    const h = harness(fakeDriver());
    h.connections.own("opencode:ses_new", "conn2");
    await expect(h.control.prompt("opencode:ses_new", "hi", { connectionId: "conn1" })).rejects.toThrow(
      "belongs to connection conn2",
    );
    const gone = harness(fakeDriver());
    await expect(gone.control.prompt("opencode:ses_new", "hi", { connectionId: "conn9" })).rejects.toThrow(
      "conn9 is not connected",
    );
  });

  test("create and prompt refuse what they cannot do", async () => {
    const h = harness(fakeDriver());
    await expect(h.control.create({ connectionId: "nope" })).rejects.toThrow("no such connection");
    const mute = harness(
      fakeDriver({
        capabilities: { ...CAPS, prompt: false },
      }),
    );
    await expect(mute.control.create({ connectionId: "conn1" })).rejects.toThrow("cannot create sessions");
    // a session no backend claims
    await expect(h.control.prompt("opencode:ghost", "hi")).rejects.toThrow("not owned by a connected backend");
    // and with nothing connected at all
    const empty = harness();
    await expect(empty.control.prompt("opencode:ghost", "hi")).rejects.toThrow("no backend connected");
  });
});
