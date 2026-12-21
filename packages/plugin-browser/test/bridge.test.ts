import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PluginSocket } from "@agent-strata/plugin-sdk";
import { BrowserBridge, isLoopbackHostHeader, isLoopbackPeer } from "../src/bridge";

const ORIGIN = `chrome-extension://${"a".repeat(32)}`;
let dir: string | undefined;

afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  dir = undefined;
});

function fakeSocket() {
  const sent: string[] = [];
  let closed = false;
  return {
    sent,
    get closed() {
      return closed;
    },
    send(data: string | Uint8Array) {
      sent.push(String(data));
    },
    close() {
      closed = true;
    },
  };
}

function makeBridge() {
  let now = 1_000_000_000;
  if (!dir) dir = mkdtempSync(join(tmpdir(), "strata-browser-bridge-"));
  const bridge = new BrowserBridge({
    dataDir: dir,
    now: () => now,
    pairingTtlMs: 100,
  });
  return { bridge, advance: (ms: number) => (now += ms), dir: dir! };
}

function upgradeRequest(): Request {
  return new Request("http://127.0.0.1:7700/plugins/browser/bridge", {
    headers: { host: "127.0.0.1:7700", origin: ORIGIN, upgrade: "websocket" },
  });
}

async function codeOf(bridge: BrowserBridge): Promise<string> {
  const res = await bridge.handleRoute(new Request("http://x/pairing-code", { method: "POST" }), "/pairing-code");
  expect(res?.status).toBe(200);
  return ((await res!.json()) as { code: string }).code;
}

test("the upgrade gate insists on loopback peer and host and a real extension origin", async () => {
  const { bridge } = makeBridge();
  // Helpers, directly.
  expect(isLoopbackPeer("127.0.0.1")).toBe(true);
  expect(isLoopbackPeer("::ffff:127.0.0.1")).toBe(true);
  expect(isLoopbackPeer("::1")).toBe(true);
  expect(isLoopbackPeer("192.168.5.9")).toBe(false);
  expect(isLoopbackPeer(undefined)).toBe(false);
  expect(isLoopbackHostHeader("127.0.0.1:7700")).toBe(true);
  expect(isLoopbackHostHeader("localhost:7700")).toBe(true);
  expect(isLoopbackHostHeader("evil.example:7700")).toBe(false);
  expect(isLoopbackHostHeader("[::1]:7700")).toBe(true);

  // The gate itself answers with a Response instead of handlers.
  const noPeer = await bridge.upgrade(upgradeRequest(), "/bridge", { peer: "192.168.5.9" });
  expect(noPeer).toBeInstanceOf(Response);
  expect((noPeer as Response).status).toBe(403);
  const badOrigin = new Request("http://127.0.0.1:7700/plugins/browser/bridge", {
    headers: { host: "127.0.0.1:7700", origin: "https://evil.example", upgrade: "websocket" },
  });
  expect(await bridge.upgrade(badOrigin, "/bridge", { peer: "127.0.0.1" })).toBeInstanceOf(Response);
  const badHost = new Request("http://127.0.0.1:7700/plugins/browser/bridge", {
    headers: { host: "evil.example:7700", origin: ORIGIN, upgrade: "websocket" },
  });
  expect(await bridge.upgrade(badHost, "/bridge", { peer: "127.0.0.1" })).toBeInstanceOf(Response);
  // Not our subpath at all.
  expect(await bridge.upgrade(upgradeRequest(), "/other", { peer: "127.0.0.1" })).toBeUndefined();
  expect(
    await bridge.upgrade(upgradeRequest(), "/bridge", { peer: "::ffff:127.0.0.1" }),
  ).not.toBeInstanceOf(Response);
});

test("a pairing code expires; a fresh one pairs once and its token reconnects", async () => {
  const { bridge, advance } = makeBridge();
  const expired = await codeOf(bridge);
  const handlers = (await bridge.upgrade(upgradeRequest(), "/bridge", { peer: "::ffff:127.0.0.1" })) as {
    handlers: { open(ws: PluginSocket): void; message(ws: PluginSocket, raw: string): void; close(ws: PluginSocket): void };
  };
  const first = fakeSocket() as unknown as PluginSocket & { sent: string[] };
  handlers.handlers.open(first);
  advance(200); // past the 100 ms ttl
  handlers.handlers.message(
    first,
    JSON.stringify({ t: "hello", protocol: 1, extensionVersion: "x", clientId: "client_one", code: expired }),
  );
  expect(first.sent.join("")).toContain('"pairing_code"');
  handlers.handlers.close(first);

  // A fresh code, spent at once.
  const code = await codeOf(bridge);
  const socket = fakeSocket();
  handlers.handlers.open(socket as unknown as PluginSocket);
  handlers.handlers.message(
    socket as unknown as PluginSocket,
    JSON.stringify({ t: "hello", protocol: 1, extensionVersion: "x", clientId: "client_one", code }),
  );
  const frames = socket.sent.map((line) => JSON.parse(line) as Record<string, unknown>);
  const welcome = frames.find((frame) => frame.t === "welcome");
  expect(welcome?.protocol).toBe(1);
  expect(typeof welcome?.token).toBe("string");
  const token = welcome!.token as string;
  expect(frames.some((frame) => frame.t === "state")).toBe(true);

  // The same code cannot be spent again.
  const second = fakeSocket();
  handlers.handlers.open(second as unknown as PluginSocket);
  handlers.handlers.message(
    second as unknown as PluginSocket,
    JSON.stringify({ t: "hello", protocol: 1, extensionVersion: "x", clientId: "client_two", code }),
  );
  expect(second.sent.join("")).toContain('"pairing_code"');

  // The token reconnects the same extension and is not accepted from another id.
  const reconnect = fakeSocket();
  handlers.handlers.open(reconnect as unknown as PluginSocket);
  handlers.handlers.message(
    reconnect as unknown as PluginSocket,
    JSON.stringify({ t: "hello", protocol: 1, extensionVersion: "x", clientId: "client_one", token }),
  );
  expect(reconnect.sent.join("")).toContain('"welcome"');

  const otherOrigin = `chrome-extension://${"b".repeat(32)}`;
  const otherReq = new Request("http://127.0.0.1:7700/plugins/browser/bridge", {
    headers: { host: "127.0.0.1:7700", origin: otherOrigin, upgrade: "websocket" },
  });
  const otherHandlers = (await bridge.upgrade(otherReq, "/bridge", { peer: "127.0.0.1" })) as {
    handlers: { open(ws: PluginSocket): void; message(ws: PluginSocket, raw: string): void; close(ws: PluginSocket): void };
  };
  const intruder = fakeSocket();
  otherHandlers.handlers.open(intruder as unknown as PluginSocket);
  otherHandlers.handlers.message(
    intruder as unknown as PluginSocket,
    JSON.stringify({ t: "hello", protocol: 1, extensionVersion: "x", clientId: "client_one", token }),
  );
  expect(intruder.sent.join("")).toContain('"unauthorized"');
});

type UpgradeHandlers = {
  open(ws: PluginSocket): void;
  message(ws: PluginSocket, raw: string): void;
  close(ws: PluginSocket): void;
};

async function openSocket(bridge: BrowserBridge) {
  const upgraded = (await bridge.upgrade(upgradeRequest(), "/bridge", { peer: "127.0.0.1" })) as {
    handlers: UpgradeHandlers;
  };
  const socket = fakeSocket();
  upgraded.handlers.open(socket as unknown as PluginSocket);
  return { socket, handlers: upgraded.handlers };
}

function framesOf(socket: { sent: string[] }): Record<string, unknown>[] {
  return socket.sent.map((line) => JSON.parse(line) as Record<string, unknown>);
}

function lastState(socket: { sent: string[] }): { mode?: string; grants: { id: string; tabId: number; createdBy: string }[] } {
  const states = framesOf(socket).filter((frame) => frame.t === "state");
  return (states.at(-1) ?? { grants: [] }) as { mode?: string; grants: { id: string; tabId: number; createdBy: string }[] };
}

async function pairClient(
  bridge: BrowserBridge,
  clientId: string,
  browserSessionId: string,
  extensionVersion = "t",
): Promise<{ socket: { sent: string[] }; handlers: UpgradeHandlers; token: string }> {
  const code = await codeOf(bridge);
  const { socket, handlers } = await openSocket(bridge);
  handlers.message(
    socket as unknown as PluginSocket,
    JSON.stringify({ t: "hello", protocol: 1, extensionVersion, clientId, code, browserSessionId }),
  );
  const welcome = framesOf(socket).find((frame) => frame.t === "welcome");
  return { socket, handlers, token: String(welcome?.token ?? "") };
}

test("shared mode makes every normal tab usable; a tab stopped alone stays out until granted again", async () => {
  const { bridge } = makeBridge();
  expect(bridge.store.accessMode()).toBe("shared");
  const { socket, handlers } = await pairClient(bridge, "client_shared", "bs_shared_1");
  const tabs = [
    { tabId: 1, title: "One", url: "https://one.example/" },
    { tabId: 2, title: "Two", url: "https://two.example/" },
  ];
  handlers.message(socket as unknown as PluginSocket, JSON.stringify({ t: "event", event: { type: "tabs", tabs } }));
  expect(lastState(socket)).toMatchObject({ mode: "shared" });
  const shared = lastState(socket).grants;
  expect(shared.map((grant) => grant.tabId).sort()).toEqual([1, 2]);
  expect(shared.every((grant) => grant.createdBy === "shared")).toBe(true);

  const listed = await bridge.callTool("tabs", {}, "ses_one");
  expect(listed.output).toContain("One");
  expect(listed.output).toContain(shared[0]!.id);

  // The reader stops one tab from the extension: it leaves until granted again.
  handlers.message(
    socket as unknown as PluginSocket,
    JSON.stringify({ t: "req", id: "u1", method: "grant.revoke", params: { tabId: 1 } }),
  );
  handlers.message(socket as unknown as PluginSocket, JSON.stringify({ t: "event", event: { type: "tabs", tabs } }));
  expect(lastState(socket).grants.map((grant) => grant.tabId)).toEqual([2]);

  handlers.message(
    socket as unknown as PluginSocket,
    JSON.stringify({ t: "req", id: "u2", method: "grant.create", params: { tabId: 1 } }),
  );
  const regranted = lastState(socket).grants.find((grant) => grant.tabId === 1);
  expect(regranted?.createdBy).toBe("user");

  // Switching back to handoff-only drops the automatic grant and keeps the
  // tab the reader explicitly handed over.
  const res = await bridge.handleRoute(
    new Request("http://x/access-mode", { method: "PATCH", body: JSON.stringify({ mode: "strict" }) }),
    "/access-mode",
  );
  expect(res?.status).toBe(200);
  expect(lastState(socket)).toMatchObject({ mode: "strict" });
  expect(lastState(socket).grants.map((grant) => grant.tabId)).toEqual([1]);
});

test("saved grants survive a bridge restart for the same Chrome session, not for a new one", async () => {
  const first = makeBridge();
  const { token, handlers, socket } = await pairClient(first.bridge, "client_keep", "bs_keep_1");
  expect(token.length).toBeGreaterThan(10);
  handlers.message(
    socket as unknown as PluginSocket,
    JSON.stringify({
      t: "event",
      event: { type: "tabs", tabs: [{ tabId: 1, title: "Saved", url: "https://saved.example/" }] },
    }),
  );
  const originalId = lastState(socket).grants[0]!.id;
  handlers.close(socket as unknown as PluginSocket);

  // A service/plugin restart: a new bridge reads the same data directory.
  const second = new BrowserBridge({ dataDir: first.dir, now: () => 1_000_000_000 });
  const resumed = await openSocket(second);
  resumed.handlers.message(
    resumed.socket as unknown as PluginSocket,
    JSON.stringify({
      t: "hello",
      protocol: 1,
      extensionVersion: "t",
      clientId: "client_keep",
      token,
      browserSessionId: "bs_keep_1",
    }),
  );
  expect(framesOf(resumed.socket).some((frame) => frame.t === "welcome")).toBe(true);
  expect(lastState(resumed.socket).grants.map((grant) => grant.id)).toEqual([originalId]);

  // Same paired extension, but Chrome restarted (a new browser session):
  // old tab ids cannot be trusted, so the list starts empty.
  const restarted = await openSocket(second);
  restarted.handlers.message(
    restarted.socket as unknown as PluginSocket,
    JSON.stringify({
      t: "hello",
      protocol: 1,
      extensionVersion: "t",
      clientId: "client_keep",
      token,
      browserSessionId: "bs_keep_2",
    }),
  );
  expect(framesOf(restarted.socket).some((frame) => frame.t === "welcome")).toBe(true);
  expect(lastState(restarted.socket).grants).toEqual([]);
});

test("revoking a pairing drops its saved grant list so re-pairing does not restore it", async () => {
  const { bridge } = makeBridge();
  const { socket, handlers } = await pairClient(bridge, "client_revoke", "bs_revoke_1");
  handlers.message(
    socket as unknown as PluginSocket,
    JSON.stringify({ t: "event", event: { type: "tabs", tabs: [{ tabId: 1, title: "One", url: "https://one.example/" }] } }),
  );
  const oldId = lastState(socket).grants[0]!.id;
  expect(bridge.store.resumeFor("client_revoke")).toBeDefined();
  const credential = bridge.store.clients()[0]!;
  const res = await bridge.handleRoute(
    new Request(`http://x/clients/${credential.id}`, { method: "DELETE" }),
    `/clients/${credential.id}`,
  );
  expect(res?.status).toBe(200);
  expect(bridge.store.resumeFor("client_revoke")).toBeUndefined();

  // Same extension install and Chrome session pair again: old grants stay gone.
  const again = await pairClient(bridge, "client_revoke", "bs_revoke_1");
  expect(lastState(again.socket).grants.map((grant) => grant.id)).not.toContain(oldId);
  expect(lastState(again.socket).grants).toEqual([]);
});

test("a shared tab stopped before the bridge saw it stays excluded on reconnect", async () => {
  const { bridge } = makeBridge();
  const code = await codeOf(bridge);
  const { socket, handlers } = await openSocket(bridge);
  handlers.message(
    socket as unknown as PluginSocket,
    JSON.stringify({
      t: "hello",
      protocol: 1,
      extensionVersion: "1.2.0",
      clientId: "client_stop",
      code,
      browserSessionId: "bs_stop_1",
      stoppedTabs: { "1": 9_999_999_999_999 },
    }),
  );
  handlers.message(
    socket as unknown as PluginSocket,
    JSON.stringify({
      t: "event",
      event: {
        type: "tabs",
        tabs: [
          { tabId: 1, title: "One", url: "https://one.example/" },
          { tabId: 2, title: "Two", url: "https://two.example/" },
        ],
      },
    }),
  );
  expect(lastState(socket).grants.map((grant) => grant.tabId)).toEqual([2]);
});

test("new click options are refused for an extension older than 1.2", async () => {
  const { bridge } = makeBridge();
  const code = await codeOf(bridge);
  const { socket, handlers } = await openSocket(bridge);
  handlers.message(
    socket as unknown as PluginSocket,
    JSON.stringify({
      t: "hello",
      protocol: 1,
      extensionVersion: "1.1.0",
      clientId: "client_old",
      code,
      browserSessionId: "bs_old_1",
    }),
  );
  handlers.message(
    socket as unknown as PluginSocket,
    JSON.stringify({ t: "event", event: { type: "tabs", tabs: [{ tabId: 1, title: "One", url: "https://one.example/" }] } }),
  );
  const grant = lastState(socket).grants[0]!;
  const result = await bridge.callTool("click_element", { page: grant.id, ref: "e1", button: "right" }, "ses_old");
  expect(result.isError).toBe(true);
  expect(result.output).toContain("Reload it in chrome://extensions");
  const invalid = await bridge.callTool("click_element", { page: grant.id, ref: "e1", button: "primary" }, "ses_old");
  expect(invalid.isError).toBe(true);
  expect(invalid.output).toContain('button must be "left", "right" or "middle"');
  const oldDetail = await bridge.callTool("network", { page: grant.id, seq: 1 }, "ses_old");
  expect(oldDetail.isError).toBe(true);
  expect(oldDetail.output).toContain("network request detail needs the current Agent Handoff extension");
});

test("a paused grant on a non-web tab survives reconnect when the tab still exists", async () => {
  const first = makeBridge();
  const mode = await first.bridge.handleRoute(
    new Request("http://x/access-mode", { method: "PATCH", body: JSON.stringify({ mode: "strict" }) }),
    "/access-mode",
  );
  expect(mode?.status).toBe(200);
  const { socket, handlers, token } = await pairClient(first.bridge, "client_paused", "bs_paused_1");
  handlers.message(
    socket as unknown as PluginSocket,
    JSON.stringify({
      t: "event",
      event: {
        type: "tabs",
        tabs: [
          { tabId: 1, title: "One", url: "https://one.example/" },
          { tabId: 2, title: "Two", url: "https://two.example/" },
        ],
      },
    }),
  );
  handlers.message(
    socket as unknown as PluginSocket,
    JSON.stringify({ t: "req", id: "g1", method: "grant.create", params: { tabId: 1 } }),
  );
  handlers.message(
    socket as unknown as PluginSocket,
    JSON.stringify({ t: "req", id: "g2", method: "grant.create", params: { tabId: 2 } }),
  );
  handlers.message(
    socket as unknown as PluginSocket,
    JSON.stringify({ t: "event", event: { type: "navigated", tabId: 1, url: "chrome://settings/" } }),
  );
  expect(lastState(socket).grants.map((grant) => grant.tabId).sort()).toEqual([1, 2]);
  handlers.close(socket as unknown as PluginSocket);

  const second = new BrowserBridge({ dataDir: first.dir, now: () => 1_000_000_000 });
  const resumed = await openSocket(second);
  resumed.handlers.message(
    resumed.socket as unknown as PluginSocket,
    JSON.stringify({
      t: "hello",
      protocol: 1,
      extensionVersion: "1.2.0",
      clientId: "client_paused",
      token,
      browserSessionId: "bs_paused_1",
    }),
  );
  const request = framesOf(resumed.socket).find((frame) => frame.t === "req" && frame.method === "tabs.list") as
    | { id?: string }
    | undefined;
  expect(typeof request?.id).toBe("string");
  resumed.handlers.message(
    resumed.socket as unknown as PluginSocket,
    JSON.stringify({ t: "res", id: String(request?.id), ok: true, value: { tabs: [], existingTabIds: [1] } }),
  );
  await Bun.sleep(10);
  // Tab 2 is gone; tab 1 still exists on a non-web page and stays paused.
  expect(lastState(resumed.socket).grants.map((grant) => grant.tabId)).toEqual([1]);
  expect((lastState(resumed.socket).grants[0] as { status?: string } | undefined)?.status).toBe("paused");
});

test("navigate_page recovers a page detached on an error page, but still refuses user-canceled detach", async () => {
  const { bridge } = makeBridge();
  const { socket, handlers } = await pairClient(bridge, "client_recover", "bs_recover");
  handlers.message(
    socket as unknown as PluginSocket,
    JSON.stringify({
      t: "event",
      event: { type: "tabs", tabs: [{ tabId: 7, title: "Docs", url: "https://docs.example/" }] },
    }),
  );
  const pageId = (lastState(socket).grants[0] as { id: string }).id;

  // Non-user detach (e.g. Chrome dropped the debugger on an error page) can recover via navigate_page.
  handlers.message(
    socket as unknown as PluginSocket,
    JSON.stringify({
      t: "event",
      event: { type: "detached", tabId: 7, reason: "target_crashed", code: "target_crashed" },
    }),
  );
  expect((lastState(socket).grants[0] as { status?: string }).status).toBe("blocked");

  const navPromise = bridge.callTool("navigate_page", { page: pageId, url: "https://docs.example/ok" }, "ses_1");
  await Bun.sleep(5);
  const navReq = [...framesOf(socket)]
    .reverse()
    .find((frame) => frame.t === "req" && frame.method === "page.navigate") as { id: string } | undefined;
  expect(navReq).toBeTruthy();
  handlers.message(
    socket as unknown as PluginSocket,
    JSON.stringify({
      t: "res",
      id: navReq!.id,
      ok: true,
      value: { url: "https://docs.example/ok", arrived: true, reattached: true },
    }),
  );
  const recovered = await navPromise;
  expect(recovered.isError).toBeUndefined();
  expect(recovered.output).toContain("https://docs.example/ok");
  expect((lastState(socket).grants[0] as { status?: string }).status).toBe("active");

  // User canceling Chrome's debugging prompt stays blocked even for navigate_page.
  handlers.message(
    socket as unknown as PluginSocket,
    JSON.stringify({
      t: "event",
      event: { type: "detached", tabId: 7, reason: "canceled by user", code: "canceled_by_user" },
    }),
  );
  const refused = await bridge.callTool("navigate_page", { page: pageId, url: "https://docs.example/again" }, "ses_1");
  expect(refused.isError).toBe(true);
  expect(refused.output).toMatch(/stopped debugging|canceled/i);
});

test("browser_network surfaces redacted pre-attach timing summaries before reload", async () => {
  const { bridge } = makeBridge();
  const { socket, handlers } = await pairClient(bridge, "client_net", "bs_net");
  handlers.message(
    socket as unknown as PluginSocket,
    JSON.stringify({
      t: "event",
      event: { type: "tabs", tabs: [{ tabId: 9, title: "App", url: "https://app.example/dashboard" }] },
    }),
  );
  const pageId = (lastState(socket).grants[0] as { id: string }).id;

  const netPromise = bridge.callTool("network", { page: pageId }, "ses_1");
  await Bun.sleep(5);
  const netReq = [...framesOf(socket)]
    .reverse()
    .find((frame) => frame.t === "req" && frame.method === "page.network") as { id: string } | undefined;
  expect(netReq).toBeTruthy();
  handlers.message(
    socket as unknown as PluginSocket,
    JSON.stringify({
      t: "res",
      id: netReq!.id,
      ok: true,
      value: {
        entries: [],
        preAttach: [
          { url: "https://app.example/dashboard?token=secret", type: "document", status: 200, durationMs: 42 },
          { url: "https://app.example/api/user?key=123", type: "fetch", status: 404, durationMs: 18 },
        ],
      },
    }),
  );
  const reply = await netPromise;
  expect(reply.output).toContain("Loaded before Agent attached");
  expect(reply.output).toContain("https://app.example/dashboard → 200, 42 ms [document]");
  expect(reply.output).toContain("https://app.example/api/user → 404, 18 ms [fetch]");
  expect(reply.output).not.toContain("secret");
  expect(reply.output).not.toContain("key=123");
});

test("Phase 1 tools enforce extension 1.4+, validate upload paths, and surface throttling warnings", async () => {
  const { bridge, dir: workDir } = makeBridge();
  // Old extension (<1.4) gets a clear upgrade message for list_frames / activate / set_files.
  const old = await pairClient(bridge, "client_old13", "bs_old13", "1.3.0");
  old.handlers.message(
    old.socket as unknown as PluginSocket,
    JSON.stringify({ t: "event", event: { type: "tabs", tabs: [{ tabId: 3, title: "Old", url: "https://old.example/" }] } }),
  );
  const oldPage = (lastState(old.socket).grants[0] as { id: string }).id;
  const oldFrames = await bridge.callTool("list_frames", { page: oldPage }, "ses_1");
  expect(oldFrames.isError).toBe(true);
  expect(oldFrames.output).toContain("v1.4");

  // Modern extension (1.4.0) supports list_frames, set_files, activate, and throttling warnings.
  const { socket, handlers } = await pairClient(bridge, "client_v14", "bs_v14", "1.4.0");
  handlers.message(
    socket as unknown as PluginSocket,
    JSON.stringify({ t: "event", event: { type: "tabs", tabs: [{ tabId: 11, title: "Modern", url: "https://mod.example/" }] } }),
  );
  const pageId = (lastState(socket).grants[0] as { id: string }).id;

  // Missing file is rejected before crossing the WebSocket bridge.
  const missing = await bridge.callTool("set_files", { page: pageId, selector: "#f", paths: [join(workDir, "nope.txt")] }, "ses_1");
  expect(missing.isError).toBe(true);
  expect(missing.output).toContain("File not found");

  // Directory is rejected as not a regular file.
  const isDir = await bridge.callTool("set_files", { page: pageId, selector: "#f", paths: [workDir] }, "ses_1");
  expect(isDir.isError).toBe(true);
  expect(isDir.output).toContain("Not a regular file");

  // Existing regular file forwards absolute path to page.set_files.
  const fileA = join(workDir, "doc.txt");
  writeFileSync(fileA, "abc");
  const uploadPromise = bridge.callTool("set_files", { page: pageId, ref: "f1:e4", paths: [fileA] }, "ses_1");
  await Bun.sleep(5);
  const uploadReq = [...framesOf(socket)]
    .reverse()
    .find((frame) => frame.t === "req" && frame.method === "page.set_files") as { id: string; params: Record<string, unknown> } | undefined;
  expect(uploadReq).toBeTruthy();
  expect(uploadReq!.params.files).toEqual([fileA]);
  expect(uploadReq!.params.ref).toBe("f1:e4");
  handlers.message(
    socket as unknown as PluginSocket,
    JSON.stringify({ t: "res", id: uploadReq!.id, ok: true, value: { ok: true, frame: "f1", files: [{ name: "doc.txt", size: 3 }] } }),
  );
  const uploaded = await uploadPromise;
  expect(uploaded.isError).toBeUndefined();
  expect(uploaded.output).toContain("frame f1");
  expect(uploaded.output).toContain("doc.txt (3 bytes)");

  // Snapshot with throttled=true surfaces the activation warning.
  const snapPromise = bridge.callTool("snapshot_page", { page: pageId }, "ses_1");
  await Bun.sleep(5);
  const snapReq = [...framesOf(socket)]
    .reverse()
    .find((frame) => frame.t === "req" && frame.method === "page.snapshot") as { id: string } | undefined;
  handlers.message(
    socket as unknown as PluginSocket,
    JSON.stringify({
      t: "res",
      id: snapReq!.id,
      ok: true,
      value: { url: "https://mod.example/", title: "Modern", doc: "d1", elements: [], throttled: true, tabActive: false, visibilityState: "visible" },
    }),
  );
  const snap = await snapPromise;
  expect(snap.output).toContain("browser_activate");
  expect(snap.output).toContain("document.visibilityState=visible, focus-emulated");

  // Legacy extension sending synthetic visibilityState="background" never renders
  // as an invalid `document.visibilityState=background` string.
  const legacySnapPromise = bridge.callTool("snapshot_page", { page: pageId }, "ses_1");
  await Bun.sleep(5);
  const legacySnapReq = [...framesOf(socket)]
    .reverse()
    .find((frame) => frame.t === "req" && frame.method === "page.snapshot") as { id: string } | undefined;
  handlers.message(
    socket as unknown as PluginSocket,
    JSON.stringify({
      t: "res",
      id: legacySnapReq!.id,
      ok: true,
      value: { url: "https://mod.example/", title: "Modern", doc: "d2", elements: [], throttled: true, visibilityState: "background" },
    }),
  );
  const legacySnap = await legacySnapPromise;
  expect(legacySnap.output).toContain("browser_activate");
  expect(legacySnap.output).not.toContain("visibilityState=background");
});
