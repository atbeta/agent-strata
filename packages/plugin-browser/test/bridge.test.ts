import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PluginSocket } from "@agent-strata/plugin-sdk";
import { BrowserBridge, isLoopbackHostHeader, isLoopbackPeer } from "../src/bridge";
import { normalizeBrowserToolInput, validateBrowserToolInput } from "../src/input-check";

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

function makeBridge(protectedOrigins?: string) {
  let now = 1_000_000_000;
  if (!dir) dir = mkdtempSync(join(tmpdir(), "strata-browser-bridge-"));
  const bridge = new BrowserBridge({
    dataDir: dir,
    now: () => now,
    pairingTtlMs: 100,
    protectedOrigins,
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

function latestRequest(socket: { sent: string[] }, method: string): { id: string; params: Record<string, unknown> } {
  const request = [...framesOf(socket)].reverse().find((frame) => frame.t === "req" && frame.method === method);
  if (!request) throw new Error(`missing ${method} request`);
  return request as unknown as { id: string; params: Record<string, unknown> };
}

function answerRequest(
  handlers: UpgradeHandlers,
  socket: { sent: string[] },
  request: { id: string },
  value: unknown,
): void {
  handlers.message(socket as unknown as PluginSocket, JSON.stringify({ t: "res", id: request.id, ok: true, value }));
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
  expect(invalid.output).toContain('Invalid value for button of browser_click_element: "primary"');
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

test("snapshot root/offset require extension 1.5, forward scoping, and render paging hints", async () => {
  const { bridge } = makeBridge();
  const old = await pairClient(bridge, "client_v14_snap", "bs_snap_14", "1.4.0");
  old.handlers.message(
    old.socket as unknown as PluginSocket,
    JSON.stringify({ t: "event", event: { type: "tabs", tabs: [{ tabId: 1, title: "Old Snapshot", url: "https://snap.example/" }] } }),
  );
  const oldPage = (lastState(old.socket).grants[0] as { id: string }).id;
  for (const input of [{ root: "#pager" }, { offset: 200 }]) {
    const refused = await bridge.callTool("snapshot_page", { page: oldPage, ...input }, "ses_snap_old");
    expect(refused.isError).toBe(true);
    expect(refused.output).toContain("v1.5");
  }

  const { socket, handlers } = await pairClient(bridge, "client_v15_snap", "bs_snap_15", "1.5.0");
  handlers.message(
    socket as unknown as PluginSocket,
    JSON.stringify({ t: "event", event: { type: "tabs", tabs: [{ tabId: 12, title: "Paged Snapshot", url: "https://snap.example/list" }] } }),
  );
  const pageId = (lastState(socket).grants[0] as { id: string }).id;

  const badRoot = await bridge.callTool("snapshot_page", { page: pageId, root: 42 }, "ses_snap_new");
  expect(badRoot.isError).toBe(true);
  expect(badRoot.output).toContain("Wrong type for root of browser_snapshot_page");
  const badOffset = await bridge.callTool("snapshot_page", { page: pageId, offset: -1 }, "ses_snap_new");
  expect(badOffset.isError).toBe(true);
  expect(badOffset.output).toContain("offset must be an integer from 0 to 10000");

  const latestSnapshotRequest = () =>
    [...framesOf(socket)]
      .reverse()
      .find((frame) => frame.t === "req" && frame.method === "page.snapshot") as
      | { id: string; params: Record<string, unknown> }
      | undefined;

  const pagedPromise = bridge.callTool(
    "snapshot_page",
    { page: pageId, root: "#pager", offset: 200, max_elements: 50 },
    "ses_snap_new",
  );
  await Bun.sleep(5);
  const pagedReq = latestSnapshotRequest();
  expect(pagedReq?.params.root).toBe("#pager");
  expect(pagedReq?.params.offset).toBe(200);
  expect(pagedReq?.params.max_elements).toBe(50);
  handlers.message(
    socket as unknown as PluginSocket,
    JSON.stringify({
      t: "res",
      id: pagedReq!.id,
      ok: true,
      value: {
        url: "https://snap.example/list",
        title: "Paged Snapshot",
        doc: "d-page",
        offset: 200,
        more: true,
        remaining: 150,
        truncated: 150,
        elements: Array.from({ length: 50 }, (_, i) => ({
          ref: `e${201 + i}`,
          role: "button",
          name: `Row ${201 + i}`,
          tag: "button",
        })),
      },
    }),
  );
  const paged = await pagedPromise;
  expect(paged.isError).toBeUndefined();
  expect(paged.output).toContain('Interactive elements in "#pager" (201–250, 150 more):');
  expect(paged.output).toContain('[e201] button "Row 201"');
  expect(paged.output).toContain('offset=250, root="#pager"');
  expect(paged.output).toContain("controls not listed can still be targeted with selector or visible text");

  const rootedPromise = bridge.callTool("snapshot_page", { page: pageId, root: "#pager" }, "ses_snap_new");
  await Bun.sleep(5);
  const rootedReq = latestSnapshotRequest();
  expect(rootedReq?.params.root).toBe("#pager");
  expect(rootedReq?.params.offset).toBeUndefined();
  handlers.message(
    socket as unknown as PluginSocket,
    JSON.stringify({
      t: "res",
      id: rootedReq!.id,
      ok: true,
      value: {
        url: "https://snap.example/list",
        title: "Paged Snapshot",
        doc: "d-page",
        offset: 0,
        total: 2,
        more: false,
        remaining: 0,
        truncated: 0,
        elements: [
          { ref: "e1", role: "button", name: "Prev", tag: "button" },
          { ref: "e2", role: "button", name: "Next", tag: "button" },
        ],
      },
    }),
  );
  const rooted = await rootedPromise;
  expect(rooted.isError).toBeUndefined();
  expect(rooted.output).toContain('Interactive elements in "#pager" (2 shown):');
  expect(rooted.output).toContain('[e2] button "Next"');
  expect(rooted.output).not.toContain("More elements:");

  // A 1.4 extension still renders the legacy truncation warning without promising offset paging.
  const legacyPromise = bridge.callTool("snapshot_page", { page: oldPage, max_elements: 5 }, "ses_snap_old");
  await Bun.sleep(5);
  const legacyReq = [...framesOf(old.socket)]
    .reverse()
    .find((frame) => frame.t === "req" && frame.method === "page.snapshot") as { id: string } | undefined;
  old.handlers.message(
    old.socket as unknown as PluginSocket,
    JSON.stringify({
      t: "res",
      id: legacyReq!.id,
      ok: true,
      value: { url: "https://snap.example/", title: "Old", doc: "d-old", truncated: 596, elements: [{ ref: "e1", role: "button", name: "One", tag: "button" }] },
    }),
  );
  const legacy = await legacyPromise;
  expect(legacy.isError).toBeUndefined();
  expect(legacy.output).toContain("Interactive elements (1 shown, 596 more):");
  expect(legacy.output).toContain("More elements exist; controls not listed can still be targeted with selector or visible text.");
  expect(legacy.output).not.toContain("offset=");
});

test("press_key text typing and text_events wait/filter require 1.5 and forward parameters", async () => {
  const { bridge } = makeBridge();
  const old = await pairClient(bridge, "client_v14_gap", "bs_gap_14", "1.4.0");
  old.handlers.message(
    old.socket as unknown as PluginSocket,
    JSON.stringify({ t: "event", event: { type: "tabs", tabs: [{ tabId: 1, title: "Old Gap", url: "https://gap.example/" }] } }),
  );
  const oldPage = (lastState(old.socket).grants[0] as { id: string }).id;
  const oldType = await bridge.callTool("press_key", { page: oldPage, selector: "#q", text: "abc" }, "ses_gap_old");
  expect(oldType.isError).toBe(true);
  expect(oldType.output).toContain("v1.5");
  const oldWait = await bridge.callTool("text_events", { page: oldPage, text: "失败", wait_ms: 1000 }, "ses_gap_old");
  expect(oldWait.isError).toBe(true);
  expect(oldWait.output).toContain("v1.5");

  const { socket, handlers } = await pairClient(bridge, "client_v15_gap", "bs_gap_15", "1.5.0");
  handlers.message(
    socket as unknown as PluginSocket,
    JSON.stringify({ t: "event", event: { type: "tabs", tabs: [{ tabId: 12, title: "Gap", url: "https://gap.example/form" }] } }),
  );
  const pageId = (lastState(socket).grants[0] as { id: string }).id;
  const latestRequest = (method: string) =>
    [...framesOf(socket)]
      .reverse()
      .find((frame) => frame.t === "req" && frame.method === method) as
      | { id: string; params: Record<string, unknown> }
      | undefined;

  const both = await bridge.callTool("press_key", { page: pageId, key: "Enter", text: "abc" }, "ses_gap_new");
  expect(both.isError).toBe(true);
  expect(both.output).toContain("Give key or text, not both.");
  const badDelay = await bridge.callTool("press_key", { page: pageId, selector: "#q", text: "abc", delay_ms: 501 }, "ses_gap_new");
  expect(badDelay.isError).toBe(true);
  expect(badDelay.output).toContain("delay_ms must be an integer from 0 to 500");
  const tooSlow = await bridge.callTool(
    "press_key",
    { page: pageId, selector: "#q", text: "a".repeat(1000), delay_ms: 500 },
    "ses_gap_new",
  );
  expect(tooSlow.isError).toBe(true);
  expect(tooSlow.output).toContain("would take too long");

  const typingPromise = bridge.callTool("press_key", { page: pageId, selector: "#q", text: "张ab", delay_ms: 25 }, "ses_gap_new");
  await Bun.sleep(5);
  const typingReq = latestRequest("page.press");
  expect(typingReq?.params.text).toBe("张ab");
  expect(typingReq?.params.delay_ms).toBe(25);
  expect(typingReq?.params.selector).toBe("#q");
  expect(typingReq?.params.key).toBeUndefined();
  handlers.message(
    socket as unknown as PluginSocket,
    JSON.stringify({ t: "res", id: typingReq!.id, ok: true, value: { ok: true, typed: 3 } }),
  );
  const typing = await typingPromise;
  expect(typing.isError).toBeUndefined();
  expect(typing.output).toContain('typed 3 characters "张ab"');
  expect(typing.output).toContain("(25 ms between keys)");

  const waitPromise = bridge.callTool("text_events", { page: pageId, text: "保存失败", wait_ms: 1200 }, "ses_gap_new");
  await Bun.sleep(5);
  const waitReq = latestRequest("page.text_events");
  expect(waitReq?.params.text).toBe("保存失败");
  expect(waitReq?.params.wait_ms).toBe(1200);
  handlers.message(
    socket as unknown as PluginSocket,
    JSON.stringify({
      t: "res",
      id: waitReq!.id,
      ok: true,
      value: {
        entries: [{ seq: 9, kind: "aria-live", text: "保存失败：无处理人", ts: Date.now() }],
        waitedMs: 830,
      },
    }),
  );
  const waited = await waitPromise;
  expect(waited.isError).toBeUndefined();
  expect(waited.output).toContain("waited 830 ms");
  expect(waited.output).toContain("保存失败：无处理人");

  const timeoutPromise = bridge.callTool("text_events", { page: pageId, text: "不存在", wait_ms: 100 }, "ses_gap_new");
  await Bun.sleep(5);
  const timeoutReq = latestRequest("page.text_events");
  expect(timeoutReq?.params.wait_ms).toBe(100);
  handlers.message(
    socket as unknown as PluginSocket,
    JSON.stringify({ t: "res", id: timeoutReq!.id, ok: true, value: { entries: [], waitedMs: 100 } }),
  );
  const timedOut = await timeoutPromise;
  expect(timedOut.isError).toBeUndefined();
  expect(timedOut.output).toContain("no matching text events within 100 ms");
});

test("console_messages level filtering requires 1.5, normalizes levels, and rejects unknown ones", async () => {
  const { bridge } = makeBridge();
  const old = await pairClient(bridge, "client_v14_console", "bs_console_14", "1.4.0");
  old.handlers.message(
    old.socket as unknown as PluginSocket,
    JSON.stringify({ t: "event", event: { type: "tabs", tabs: [{ tabId: 1, title: "Old Console", url: "https://console.example/" }] } }),
  );
  const oldPage = (lastState(old.socket).grants[0] as { id: string }).id;
  const oldFiltered = await bridge.callTool("console_messages", { page: oldPage, level: "error" }, "ses_console_old");
  expect(oldFiltered.isError).toBe(true);
  expect(oldFiltered.output).toContain("v1.5");

  const { socket, handlers } = await pairClient(bridge, "client_v15_console", "bs_console_15", "1.5.0");
  handlers.message(
    socket as unknown as PluginSocket,
    JSON.stringify({ t: "event", event: { type: "tabs", tabs: [{ tabId: 12, title: "Console", url: "https://console.example/" }] } }),
  );
  const pageId = (lastState(socket).grants[0] as { id: string }).id;
  const latestConsoleRequest = () =>
    [...framesOf(socket)]
      .reverse()
      .find((frame) => frame.t === "req" && frame.method === "page.console") as
      | { id: string; params: Record<string, unknown> }
      | undefined;

  const bad = await bridge.callTool("console_messages", { page: pageId, level: "fatal" }, "ses_console_new");
  expect(bad.isError).toBe(true);
  expect(bad.output).toContain("Invalid value for level of browser_console_messages");
  const empty = await bridge.callTool("console_messages", { page: pageId, level: [] }, "ses_console_new");
  expect(empty.isError).toBe(true);
  expect(empty.output).toContain("Invalid value for level");

  const filteredPromise = bridge.callTool(
    "console_messages",
    { page: pageId, level: ["warn", "error", "warning"], limit: 10 },
    "ses_console_new",
  );
  await Bun.sleep(5);
  const req = latestConsoleRequest();
  expect(req?.params.level).toEqual(["warning", "error"]);
  expect(req?.params.limit).toBe(10);
  handlers.message(
    socket as unknown as PluginSocket,
    JSON.stringify({
      t: "res",
      id: req!.id,
      ok: true,
      value: {
        entries: [
          { seq: 3, level: "warning", text: "warn one" },
          { seq: 4, level: "error", text: "error one" },
        ],
      },
    }),
  );
  const filtered = await filteredPromise;
  expect(filtered.isError).toBeUndefined();
  expect(filtered.output).toContain("[warning] warn one");
  expect(filtered.output).toContain("[error] error one");

  const nonePromise = bridge.callTool("console_messages", { page: pageId, level: "error" }, "ses_console_new");
  await Bun.sleep(5);
  const noneReq = latestConsoleRequest();
  expect(noneReq?.params.level).toEqual(["error"]);
  handlers.message(
    socket as unknown as PluginSocket,
    JSON.stringify({ t: "res", id: noneReq!.id, ok: true, value: { entries: [] } }),
  );
  const none = await nonePromise;
  expect(none.isError).toBeUndefined();
  expect(none.output).toContain("no console messages at level error since it was granted");
});

test("insert_html requires 1.5, validates input, forwards paste params, and fill_element flags contenteditable flattening", async () => {
  const { bridge } = makeBridge();
  const old = await pairClient(bridge, "client_v14_rich", "bs_rich_14", "1.4.0");
  old.handlers.message(
    old.socket as unknown as PluginSocket,
    JSON.stringify({ t: "event", event: { type: "tabs", tabs: [{ tabId: 1, title: "Old Rich", url: "https://rich.example/" }] } }),
  );
  const oldPage = (lastState(old.socket).grants[0] as { id: string }).id;
  const oldInsert = await bridge.callTool("insert_html", { page: oldPage, selector: "#editor", html: "<p>x</p>" }, "ses_rich_old");
  expect(oldInsert.isError).toBe(true);
  expect(oldInsert.output).toContain("v1.5");

  const { socket, handlers } = await pairClient(bridge, "client_v15_rich", "bs_rich_15", "1.5.0");
  handlers.message(
    socket as unknown as PluginSocket,
    JSON.stringify({ t: "event", event: { type: "tabs", tabs: [{ tabId: 12, title: "Rich", url: "https://rich.example/edit" }] } }),
  );
  const pageId = (lastState(socket).grants[0] as { id: string }).id;
  const latestRequest = (method: string) =>
    [...framesOf(socket)]
      .reverse()
      .find((frame) => frame.t === "req" && frame.method === method) as
      | { id: string; params: Record<string, unknown> }
      | undefined;

  const missing = await bridge.callTool("insert_html", { page: pageId, selector: "#editor" }, "ses_rich_new");
  expect(missing.isError).toBe(true);
  expect(missing.output).toContain("Missing required parameter(s) in browser_insert_html: html");
  const badReplace = await bridge.callTool("insert_html", { page: pageId, selector: "#editor", html: "<p>x</p>", replace: "yes" }, "ses_rich_new");
  expect(badReplace.isError).toBe(true);
  expect(badReplace.output).toContain("Wrong type for replace of browser_insert_html");
  const badWait = await bridge.callTool("insert_html", { page: pageId, selector: "#editor", html: "<p>x</p>", wait_ms: -1 }, "ses_rich_new");
  expect(badWait.isError).toBe(true);
  expect(badWait.output).toContain("wait_ms must be an integer from 0 to 5000");

  const insertPromise = bridge.callTool(
    "insert_html",
    { page: pageId, selector: "#editor", html: "<p>one</p><p>two</p>", replace: false, wait_ms: 700 },
    "ses_rich_new",
  );
  await Bun.sleep(5);
  const insertReq = latestRequest("page.insert_html");
  expect(insertReq?.params.selector).toBe("#editor");
  expect(insertReq?.params.html).toBe("<p>one</p><p>two</p>");
  expect(insertReq?.params.replace).toBe(false);
  expect(insertReq?.params.wait_ms).toBe(700);
  handlers.message(
    socket as unknown as PluginSocket,
    JSON.stringify({
      t: "res",
      id: insertReq!.id,
      ok: true,
      value: {
        ok: true,
        paragraphs: 2,
        lists: 0,
        html: "<p>one</p><p>two</p>",
        htmlChars: 22,
        handled: true,
        changed: true,
      },
    }),
  );
  const inserted = await insertPromise;
  expect(inserted.isError).toBeUndefined();
  expect(inserted.output).toContain("pasted HTML into #editor (22 chars, 2 paragraph blocks)");
  expect(inserted.output).toContain("HTML: <p>one</p><p>two</p>");

  const fillPromise = bridge.callTool("fill_element", { page: pageId, selector: "#editor", text: "one\ntwo" }, "ses_rich_new");
  await Bun.sleep(5);
  const fillReq = latestRequest("page.fill");
  handlers.message(
    socket as unknown as PluginSocket,
    JSON.stringify({ t: "res", id: fillReq!.id, ok: true, value: { ok: true, contenteditable: true, paragraphs: 1 } }),
  );
  const filled = await fillPromise;
  expect(filled.isError).toBeUndefined();
  expect(filled.output).toContain("filled #editor (7 characters)");
  expect(filled.output).toContain("contenteditable was filled as plain text (1 paragraph block)");
  expect(filled.output).toContain("newlines/lists are flattened");
  expect(filled.output).toContain("browser_insert_html");
});

test("fill_element fields batch requires 1.5, normalizes text/paste/keys modes, and reports per-field results", async () => {
  const { bridge, dir: workDir } = makeBridge();
  const upload = join(workDir, "upload.txt");
  writeFileSync(upload, "ok");

  const old = await pairClient(bridge, "client_v14_batch", "bs_batch_14", "1.4.0");
  old.handlers.message(
    old.socket as unknown as PluginSocket,
    JSON.stringify({ t: "event", event: { type: "tabs", tabs: [{ tabId: 1, title: "Old Batch", url: "https://batch.example/" }] } }),
  );
  const oldPage = (lastState(old.socket).grants[0] as { id: string }).id;
  const oldBatch = await bridge.callTool(
    "fill_element",
    { page: oldPage, fields: [{ selector: "#name", value: "Ada" }] },
    "ses_batch_old",
  );
  expect(oldBatch.isError).toBe(true);
  expect(oldBatch.output).toContain("v1.5");

  const { socket, handlers } = await pairClient(bridge, "client_v15_batch", "bs_batch_15", "1.5.0");
  handlers.message(
    socket as unknown as PluginSocket,
    JSON.stringify({ t: "event", event: { type: "tabs", tabs: [{ tabId: 12, title: "Batch", url: "https://batch.example/form" }] } }),
  );
  const pageId = (lastState(socket).grants[0] as { id: string }).id;
  const latestRequest = (method: string) =>
    [...framesOf(socket)]
      .reverse()
      .find((frame) => frame.t === "req" && frame.method === method) as
      | { id: string; params: Record<string, unknown> }
      | undefined;

  const mixed = await bridge.callTool(
    "fill_element",
    { page: pageId, selector: "#name", text: "Ada", fields: [{ selector: "#name", value: "Ada" }] },
    "ses_batch_new",
  );
  expect(mixed.isError).toBe(true);
  expect(mixed.output).toContain("Give fields for a batch, or ref/selector + text for one field, not both.");
  const badMode = await bridge.callTool(
    "fill_element",
    { page: pageId, fields: [{ selector: "#name", value: "Ada", mode: "magic" }] },
    "ses_batch_new",
  );
  expect(badMode.isError).toBe(true);
  expect(badMode.output).toContain('Invalid value for fields[0].mode of browser_fill_element: "magic"');
  const conflict = await bridge.callTool(
    "fill_element",
    { page: pageId, fields: [{ selector: "#rich", value: "<p>x</p>", mode: "text", html: true }] },
    "ses_batch_new",
  );
  expect(conflict.isError).toBe(true);
  expect(conflict.output).toContain("conflicts with html: true");
  const badDelay = await bridge.callTool(
    "fill_element",
    { page: pageId, fields: [{ selector: "#keys", value: "1", delay_ms: 5 }] },
    "ses_batch_new",
  );
  expect(badDelay.isError).toBe(true);
  expect(badDelay.output).toContain('delay_ms is only valid with mode "keys"');
  const tabKey = await bridge.callTool(
    "fill_element",
    { page: pageId, fields: [{ selector: "#keys", value: "a\tb", mode: "keys" }] },
    "ses_batch_new",
  );
  expect(tabKey.isError).toBe(true);
  expect(tabKey.output).toContain("would press Tab");
  const bothPaths = await bridge.callTool(
    "fill_element",
    { page: pageId, fields: [{ selector: "#file", value: "x", paths: [upload] }] },
    "ses_batch_new",
  );
  expect(bothPaths.isError).toBe(true);
  expect(bothPaths.output).toContain("give paths or value, not both");
  const withDialog = await bridge.callTool(
    "fill_element",
    { page: pageId, dialog: { action: "accept" }, fields: [{ selector: "#name", value: "Ada" }] },
    "ses_batch_new",
  );
  expect(withDialog.isError).toBe(true);
  expect(withDialog.output).toContain("dialog is only supported for a single-field fill_element");

  const batchPromise = bridge.callTool(
    "fill_element",
    {
      page: pageId,
      fields: [
        { selector: "#name", value: "Ada" },
        { selector: "#rich", value: "<p>one</p><p>two</p>", html: true },
        { selector: "#keys", value: "123", mode: "keys", delay_ms: 5 },
        { selector: "#cb", value: true },
        { selector: "#file", paths: [upload] },
      ],
    },
    "ses_batch_new",
  );
  await Bun.sleep(5);
  const req = latestRequest("page.fill_form");
  const sent = req?.params.fields as Record<string, unknown>[];
  expect(sent).toHaveLength(5);
  expect(sent[0]).toMatchObject({ selector: "#name", kind: "text", mode: "text", text: "Ada" });
  expect(sent[1]).toMatchObject({ selector: "#rich", kind: "paste", mode: "paste", text: "<p>one</p><p>two</p>" });
  expect(sent[2]).toMatchObject({ selector: "#keys", kind: "keys", mode: "keys", text: "123", delay_ms: 5 });
  expect(sent[3]).toMatchObject({ selector: "#cb", kind: "checked", mode: "text", checked: true });
  expect(sent[4]).toMatchObject({ selector: "#file", kind: "file", mode: "files", files: [upload] });
  handlers.message(
    socket as unknown as PluginSocket,
    JSON.stringify({
      t: "res",
      id: req!.id,
      ok: true,
      value: {
        ok: true,
        filled: 4,
        results: [
          { label: "#name", ok: true, mode: "text" },
          { label: "#rich", ok: true, mode: "paste", paragraphs: 2, lists: 1, listItems: 2 },
          { label: "#keys", ok: true, mode: "keys", typed: 3 },
          { label: "#cb", ok: false, mode: "text", error: "the target is not a checkbox" },
          { label: "#file", ok: true, mode: "files" },
        ],
      },
    }),
  );
  const batch = await batchPromise;
  expect(batch.isError).toBe(true);
  expect(batch.output).toContain("filled 4/5 fields:");
  expect(batch.output).toContain('{"selector":"#name","ok":true,"mode":"text"}');
  expect(batch.output).toContain('{"selector":"#rich","ok":true,"mode":"paste","paragraphs":2,"lists":1,"listItems":2}');
  expect(batch.output).toContain('{"selector":"#keys","ok":true,"mode":"keys"}');
  expect(batch.output).toContain('{"selector":"#cb","ok":false,"mode":"text","error":"the target is not a checkbox"}');
  expect(batch.output).toContain('{"selector":"#file","ok":true,"mode":"files"}');
});

test("unsaved changes: navigate and close stay put and say so, and discard_unsaved needs 1.5", async () => {
  const { bridge } = makeBridge();
  const old = await pairClient(bridge, "client_v14_unsaved", "bs_unsaved_14", "1.4.0");
  old.handlers.message(
    old.socket as unknown as PluginSocket,
    JSON.stringify({ t: "event", event: { type: "tabs", tabs: [{ tabId: 1, title: "Old", url: "https://form.example/" }] } }),
  );
  const oldPage = lastState(old.socket).grants[0]!.id;
  const gated = await bridge.callTool("navigate_page", { page: oldPage, url: "https://form.example/next", discard_unsaved: true }, "ses_1");
  expect(gated.isError).toBe(true);
  expect(gated.output).toContain("v1.5");
  old.handlers.close(old.socket as unknown as PluginSocket);

  const { socket, handlers } = await pairClient(bridge, "client_v15_unsaved", "bs_unsaved_15", "1.5.0");
  const answer = async (method: string, value: unknown): Promise<Record<string, unknown>> => {
    await Bun.sleep(5);
    const req = [...framesOf(socket)].reverse().find((frame) => frame.t === "req" && frame.method === method) as
      | { id: string; params: Record<string, unknown> }
      | undefined;
    handlers.message(socket as unknown as PluginSocket, JSON.stringify({ t: "res", id: req!.id, ok: true, value }));
    return req!.params;
  };
  const opening = bridge.callTool("open", { url: "https://form.example/edit" }, "ses_1");
  await answer("page.open", { tabId: 9, url: "https://form.example/edit", title: "Edit", status: 200 });
  const page = /page (p_[0-9a-f]+)/.exec((await opening).output)![1]!;

  const staying = bridge.callTool("navigate_page", { page, url: "https://form.example/next" }, "ses_1");
  expect(await answer("page.navigate", { url: "https://form.example/edit", arrived: false, unloadBlocked: true })).not.toHaveProperty("discard_unsaved");
  const stayed = await staying;
  expect(stayed.isError).toBe(true);
  expect(stayed.output).toContain("stayed on https://form.example/edit");
  expect(stayed.output).toContain("discard_unsaved: true");

  const downloading = bridge.callTool("navigate_page", { page, url: "https://form.example/file.zip" }, "ses_1");
  await answer("page.navigate", { url: "https://form.example/edit", arrived: false, errorText: "net::ERR_ABORTED" });
  const downloaded = await downloading;
  expect(downloaded.isError).toBe(true);
  expect(downloaded.output).toContain("still on https://form.example/edit");

  const leaving = bridge.callTool("navigate_page", { page, url: "https://form.example/next", discard_unsaved: true }, "ses_1");
  expect(await answer("page.navigate", { url: "https://form.example/next", arrived: true, status: 200 })).toMatchObject({ discard_unsaved: true });
  expect((await leaving).isError).toBeUndefined();

  const refusing = bridge.callTool("close", { page }, "ses_1");
  await answer("page.close", { ok: false, unloadBlocked: true });
  const refused = await refusing;
  expect(refused.isError).toBe(true);
  expect(refused.output).toContain(`Still open: ${page}`);
  expect(refused.output).not.toContain("Closed page");
  expect(lastState(socket).grants.map((grant) => grant.id)).toContain(page);

  const closing = bridge.callTool("close", { page, discard_unsaved: true }, "ses_1");
  expect(await answer("page.close", { ok: true })).toMatchObject({ discard_unsaved: true });
  const closed = await closing;
  expect(closed.isError).toBeUndefined();
  expect(closed.output).toContain(`Closed page ${page}`);
  expect(lastState(socket).grants.map((grant) => grant.id)).not.toContain(page);
});

test("a tab opened by a session's action is reported to it, stays unshared, and only it can take it over", async () => {
  const { bridge, advance } = makeBridge();
  await bridge.handleRoute(new Request("http://x/access-mode", { method: "PATCH", body: JSON.stringify({ mode: "strict" }) }), "/access-mode");
  const { socket, handlers } = await pairClient(bridge, "client_v15_open", "bs_open_15", "1.5.0");
  const event = (value: unknown) => handlers.message(socket as unknown as PluginSocket, JSON.stringify({ t: "event", event: value }));
  const answer = async (method: string, value: unknown) => {
    await Bun.sleep(5);
    const req = [...framesOf(socket)].reverse().find((frame) => frame.t === "req" && frame.method === method) as { id: string; params: unknown };
    handlers.message(socket as unknown as PluginSocket, JSON.stringify({ t: "res", id: req.id, ok: true, value }));
    return req.params;
  };
  event({ type: "tabs", tabs: [{ tabId: 1, title: "App", url: "https://app.example/" }] });
  await bridge.handleRoute(new Request("http://x/grants", { method: "POST", body: JSON.stringify({ tabId: 1 }) }), "/grants");
  const page = lastState(socket).grants[0]!.id;

  // Nobody acted on the page yet: a tab it opens is the reader's business.
  event({ type: "opened", tabId: 2, openerTabId: 1, url: "https://other.example/" });
  expect((await bridge.callTool("tabs", {}, "ses_1")).output).not.toContain("opened a new tab");

  const clickThatOpens = async (tabId: number) => {
    const click = bridge.callTool("click_element", { page, selector: "#link" }, "ses_1");
    await Bun.sleep(5);
    event({ type: "opened", tabId, openerTabId: 1, url: "https://login.example/start?token=secret" });
    await answer("page.click", { ok: true });
    return (await click).output;
  };
  const clicked = await clickThatOpens(3);
  expect(clicked).toContain("opened a new tab at https://login.example.");
  expect(clicked).not.toContain("secret");
  expect(lastState(socket).grants).toHaveLength(1);
  const id = /"tab": "(t_[0-9a-f]+)"/.exec(clicked)![1]!;
  expect((await bridge.callTool("tabs", {}, "ses_1")).output).not.toContain("opened a new tab");

  const stranger = await bridge.callTool("open", { tab: id }, "ses_2");
  expect(stranger.isError).toBe(true);
  expect(stranger.output).toContain("No such new tab");
  expect((await bridge.callTool("open", { tab: id, url: "https://x.example/" }, "ses_1")).output).toContain("not both");

  const adopting = bridge.callTool("open", { tab: id }, "ses_1");
  expect(await answer("page.adopt", { tabId: 3, url: "https://login.example/form", title: "Login" })).toMatchObject({ tabId: 3 });
  const adopted = await adopting;
  expect(adopted.isError).toBeUndefined();
  expect(adopted.output).toContain("https://login.example/form");
  expect(lastState(socket).grants.find((grant) => grant.tabId === 3)).toMatchObject({ createdBy: "agent" });

  const expiring = /"tab": "(t_[0-9a-f]+)"/.exec(await clickThatOpens(4))![1]!;
  advance(11 * 60_000);
  expect((await bridge.callTool("open", { tab: expiring }, "ses_1")).output).toContain("No such new tab");
});

test("in shared mode a new tab is announced with the page id it already has", async () => {
  const { bridge } = makeBridge();
  const { socket, handlers } = await pairClient(bridge, "client_v15_shared", "bs_shared_15", "1.5.0");
  const event = (value: unknown) => handlers.message(socket as unknown as PluginSocket, JSON.stringify({ t: "event", event: value }));
  const app = { tabId: 1, title: "App", url: "https://app.example/" };
  event({ type: "tabs", tabs: [app] });
  const page = lastState(socket).grants[0]!.id;
  const click = bridge.callTool("click_element", { page, selector: "#link" }, "ses_1");
  await Bun.sleep(5);
  event({ type: "opened", tabId: 2, openerTabId: 1, url: "https://app.example/next" });
  const req = framesOf(socket).find((frame) => frame.t === "req" && frame.method === "page.click") as { id: string };
  handlers.message(socket as unknown as PluginSocket, JSON.stringify({ t: "res", id: req.id, ok: true, value: { ok: true } }));
  await Bun.sleep(20);
  event({ type: "tabs", tabs: [app, { tabId: 2, title: "Next", url: "https://app.example/next" }] });
  const output = (await click).output;
  const next = lastState(socket).grants.find((grant) => grant.tabId === 2)!.id;
  expect(output).toContain(`opened a new tab: page ${next} (https://app.example/next)`);
});

test("fill_element single html, insert_html at:end, and snapshot filter share 1.5.1 semantics", async () => {
  const { bridge } = makeBridge();
  const old = await pairClient(bridge, "client_v15_rich2", "bs_rich2_15", "1.5.0");
  old.handlers.message(
    old.socket as unknown as PluginSocket,
    JSON.stringify({ t: "event", event: { type: "tabs", tabs: [{ tabId: 1, title: "Old 1.5", url: "https://rich2.example/" }] } }),
  );
  const oldPage = (lastState(old.socket).grants[0] as { id: string }).id;
  const oldFilter = await bridge.callTool("snapshot_page", { page: oldPage, filter: "button" }, "ses_rich2_old");
  expect(oldFilter.isError).toBe(true);
  expect(oldFilter.output).toContain("v1.5.1");
  const oldAt = await bridge.callTool("insert_html", { page: oldPage, selector: "#e", replace: false, at: "end", html: "<p>a</p>" }, "ses_rich2_old");
  expect(oldAt.isError).toBe(true);
  expect(oldAt.output).toContain("v1.5.1");

  const { socket, handlers } = await pairClient(bridge, "client_v151_rich2", "bs_rich2_151", "1.5.1");
  handlers.message(
    socket as unknown as PluginSocket,
    JSON.stringify({ t: "event", event: { type: "tabs", tabs: [{ tabId: 12, title: "Rich 1.6", url: "https://rich2.example/edit" }] } }),
  );
  const pageId = (lastState(socket).grants[0] as { id: string }).id;
  const latestRequest = (method: string) =>
    [...framesOf(socket)]
      .reverse()
      .find((frame) => frame.t === "req" && frame.method === method) as
      | { id: string; params: Record<string, unknown> }
      | undefined;

  const batchHtml = await bridge.callTool(
    "fill_element",
    { page: pageId, fields: [{ selector: "#e", value: "<p>x</p>", html: true }], html: true },
    "ses_rich2_new",
  );
  expect(batchHtml.isError).toBe(true);
  expect(batchHtml.output).toContain("Set html on each field when using fields");
  const badHtml = await bridge.callTool(
    "fill_element",
    { page: pageId, selector: "#e", text: "<p>x</p>", html: "yes" },
    "ses_rich2_new",
  );
  expect(badHtml.isError).toBe(true);
  expect(badHtml.output).toContain("Wrong type for html of browser_fill_element");
  const htmlDialog = await bridge.callTool(
    "fill_element",
    { page: pageId, selector: "#e", text: "<p>x</p>", html: true, dialog: { action: "accept" } },
    "ses_rich2_new",
  );
  expect(htmlDialog.isError).toBe(true);
  expect(htmlDialog.output).toContain("dialog is only supported for plain-text fill_element");

  const singleHtmlPromise = bridge.callTool(
    "fill_element",
    { page: pageId, selector: "#e", text: "<p>一</p><p>二</p>", html: true },
    "ses_rich2_new",
  );
  await Bun.sleep(5);
  const singleHtmlReq = latestRequest("page.insert_html");
  expect(singleHtmlReq?.params.selector).toBe("#e");
  expect(singleHtmlReq?.params.html).toBe("<p>一</p><p>二</p>");
  expect(singleHtmlReq?.params.replace).toBe(true);
  handlers.message(
    socket as unknown as PluginSocket,
    JSON.stringify({
      t: "res",
      id: singleHtmlReq!.id,
      ok: true,
      value: { ok: true, paragraphs: 2, lists: 0, listItems: 0, html: "<p>一</p><p>二</p>", htmlChars: 22, handled: true, changed: true },
    }),
  );
  const singleHtml = await singleHtmlPromise;
  expect(singleHtml.isError).toBeUndefined();
  expect(singleHtml.output).toContain("pasted HTML into #e");
  expect(singleHtml.output).toContain("2 paragraph blocks");
  expect(singleHtml.output).toContain("HTML: <p>一</p><p>二</p>");

  const badAt = await bridge.callTool("insert_html", { page: pageId, selector: "#e", html: "<p>x</p>", at: "somewhere" }, "ses_rich2_new");
  expect(badAt.isError).toBe(true);
  expect(badAt.output).toContain("Invalid value for at of browser_insert_html");
  const endNeedsReplaceFalse = await bridge.callTool("insert_html", { page: pageId, selector: "#e", html: "<p>x</p>", at: "end" }, "ses_rich2_new");
  expect(endNeedsReplaceFalse.isError).toBe(true);
  expect(endNeedsReplaceFalse.output).toContain('at:"end" is only valid with replace:false');

  const atEndPromise = bridge.callTool(
    "insert_html",
    { page: pageId, selector: "#e", html: "<p>尾</p>", replace: false, at: "end" },
    "ses_rich2_new",
  );
  await Bun.sleep(5);
  const atEndReq = latestRequest("page.insert_html");
  expect(atEndReq?.params.at).toBe("end");
  expect(atEndReq?.params.replace).toBe(false);
  handlers.message(
    socket as unknown as PluginSocket,
    JSON.stringify({
      t: "res",
      id: atEndReq!.id,
      ok: true,
      value: { ok: true, paragraphs: 1, lists: 0, listItems: 0, html: "<p>尾</p>", htmlChars: 10, handled: true, fallback: false, changed: true },
    }),
  );
  const atEnd = await atEndPromise;
  expect(atEnd.isError).toBeUndefined();
  expect(atEnd.output).toContain("pasted HTML into #e");

  const badFilter = await bridge.callTool("snapshot_page", { page: pageId, filter: [] }, "ses_rich2_new");
  expect(badFilter.isError).toBe(true);
  expect(badFilter.output).toContain("filter must be a non-empty string or an array");

  const filterPromise = bridge.callTool(
    "snapshot_page",
    { page: pageId, filter: ["Button", "下一页"] },
    "ses_rich2_new",
  );
  await Bun.sleep(5);
  const filterReq = latestRequest("page.snapshot");
  expect(filterReq?.params.filter).toEqual(["button", "下一页"]);
  handlers.message(
    socket as unknown as PluginSocket,
    JSON.stringify({
      t: "res",
      id: filterReq!.id,
      ok: true,
      value: {
        url: "https://rich2.example/edit",
        title: "Rich 1.6",
        doc: "d-filter",
        offset: 0,
        total: 3,
        more: true,
        remaining: 2,
        truncated: 2,
        elements: [{ ref: "e1", role: "button", name: "下一页", tag: "button" }],
      },
    }),
  );
  const filtered = await filterPromise;
  expect(filtered.isError).toBeUndefined();
  expect(filtered.output).toContain('Interactive elements matching "button | 下一页" (1 shown of 3):');
  expect(filtered.output).toContain('offset=1, filter=["button","下一页"]');
});


test("structured failures and per-session history omit sensitive action inputs", async () => {
  const { bridge } = makeBridge();
  const { socket, handlers } = await pairClient(bridge, "client_failure", "bs_failure", "1.6.0");
  handlers.message(
    socket as unknown as PluginSocket,
    JSON.stringify({ t: "event", event: { type: "tabs", tabs: [{ tabId: 31, title: "Form", url: "https://form.example/" }] } }),
  );
  const page = lastState(socket).grants[0]!.id;
  const result = await bridge.callTool(
    "click_element",
    { page, selector: '[data-secret="do-not-record"]', button: "sideways" },
    "ses_failure",
  );
  expect(result.isError).toBe(true);
  expect(result.output).toContain('"code":"bad_request"');
  expect(result.output).toContain('"actionSent":false');
  expect(result.output).toContain('"outcome":"not_sent"');
  expect(result.output).toContain('"retryable":false');

  const history = await bridge.callTool("history", { failed_only: true }, "ses_failure");
  expect(history.output).toContain("click_element");
  expect(history.output).toContain("not_sent");
  expect(history.output).toContain("code=bad_request");
  expect(history.output).not.toContain("do-not-record");
  expect(history.output).not.toContain("Sensitive label");
  const other = await bridge.callTool("history", {}, "ses_other");
  expect(other.output).toContain("No matching");
});

test("wait_response filters by sequence and redacts the matched URL", async () => {
  const { bridge } = makeBridge();
  const { socket, handlers } = await pairClient(bridge, "client_response", "bs_response", "1.6.0");
  handlers.message(
    socket as unknown as PluginSocket,
    JSON.stringify({ t: "event", event: { type: "tabs", tabs: [{ tabId: 32, title: "API", url: "https://api.example/" }] } }),
  );
  const page = lastState(socket).grants[0]!.id;
  const pending = bridge.callTool(
    "wait_response",
    { page, url: "*://*/api/save*", method: "post", status: 201, after: 40, timeout_ms: 1000 },
    "ses_response",
  );
  await Bun.sleep(5);
  const request = latestRequest(socket, "page.wait_response");
  expect(request.params).toMatchObject({ url: "*://*/api/save*", method: "POST", status: 201, after: 40 });
  answerRequest(handlers, socket, request, {
    met: true,
    waitedMs: 12,
    entry: { seq: 42, method: "POST", url: "https://api.example/api/save?token=secret", status: 201, durationMs: 18 },
  });
  const result = await pending;
  expect(result.output).toContain("#42 POST https://api.example/api/save → HTTP 201");
  expect(result.output).not.toContain("token=secret");
});

test("expect captures a response baseline before the action and checks all conditions", async () => {
  const { bridge } = makeBridge();
  const { socket, handlers } = await pairClient(bridge, "client_expect", "bs_expect", "1.6.0");
  handlers.message(
    socket as unknown as PluginSocket,
    JSON.stringify({ t: "event", event: { type: "tabs", tabs: [{ tabId: 33, title: "Save", url: "https://save.example/" }] } }),
  );
  const page = lastState(socket).grants[0]!.id;
  const pending = bridge.callTool(
    "click_element",
    {
      page,
      ref: "e7",
      expect: { response: { url: "*://*/api/save*", method: "POST", status: 200 }, text: "Saved", timeout_ms: 1000 },
    },
    "ses_expect",
  );
  await Bun.sleep(5);
  const baseline = latestRequest(socket, "page.network");
  answerRequest(handlers, socket, baseline, { entries: [{ seq: 41 }] });
  await Bun.sleep(5);
  const click = latestRequest(socket, "page.click");
  const frames = framesOf(socket);
  expect(frames.findIndex((frame) => frame.id === baseline.id)).toBeLessThan(frames.findIndex((frame) => frame.id === click.id));
  answerRequest(handlers, socket, click, { ok: true });
  await Bun.sleep(5);
  const response = latestRequest(socket, "page.wait_response");
  const dom = latestRequest(socket, "page.wait");
  expect(response.params.after).toBe(41);
  expect(dom.params.text).toBe("Saved");
  answerRequest(handlers, socket, response, {
    met: true,
    entry: { seq: 42, method: "POST", url: "https://save.example/api/save?key=hidden", status: 200 },
  });
  answerRequest(handlers, socket, dom, { met: false, waitedMs: 1000 });
  const result = await pending;
  expect(result.isError).toBe(true);
  expect(result.output).toContain("PASS Response: #42");
  expect(result.output).toContain("FAIL Page conditions not met");
  expect(result.output).toContain("The action ran, but its expectation failed");
  expect(result.output).toContain("Do not retry the action automatically");
  expect(result.output).not.toContain("key=hidden");
  const history = await bridge.callTool("history", { failed_only: true }, "ses_expect");
  expect(history.output).toContain("click_element");
  expect(history.output).toContain("unverified");
  expect(history.output).toContain("code=expectation_failed");
  expect(history.output).toContain("retryable=false");
});

test("a failed write is unknown once sent and does not run its expectation", async () => {
  const { bridge } = makeBridge();
  const { socket, handlers } = await pairClient(bridge, "client_unknown", "bs_unknown", "1.6.0");
  handlers.message(
    socket as unknown as PluginSocket,
    JSON.stringify({ t: "event", event: { type: "tabs", tabs: [{ tabId: 34, title: "Unknown", url: "https://unknown.example/" }] } }),
  );
  const page = lastState(socket).grants[0]!.id;
  const pending = bridge.callTool(
    "press_key",
    { page, key: "Enter", expect: { response: { url: "*://*/submit*" } } },
    "ses_unknown",
  );
  await Bun.sleep(5);
  answerRequest(handlers, socket, latestRequest(socket, "page.network"), { entries: [{ seq: 8 }] });
  await Bun.sleep(5);
  const press = latestRequest(socket, "page.press");
  handlers.message(
    socket as unknown as PluginSocket,
    JSON.stringify({ t: "res", id: press.id, ok: false, error: { code: "PAGE_ERROR", message: "target crashed" } }),
  );
  const result = await pending;
  expect(result.isError).toBe(true);
  expect(result.output).toContain('"outcome":"unknown"');
  expect(result.output).toContain('"retryable":false');
  expect(result.output).toContain("Do not retry automatically");
  expect(framesOf(socket).some((frame) => frame.method === "page.wait_response")).toBe(false);
  const history = await bridge.callTool("history", {}, "ses_unknown");
  expect(history.output).toContain("unknown");
  expect(history.output).toContain("code=page_error");

  const stalePending = bridge.callTool("click_element", { page, ref: "e99" }, "ses_unknown");
  await Bun.sleep(5);
  const stale = latestRequest(socket, "page.click");
  handlers.message(
    socket as unknown as PluginSocket,
    JSON.stringify({ t: "res", id: stale.id, ok: false, error: { code: "STALE_REF", message: "stale ref" } }),
  );
  const staleResult = await stalePending;
  expect(staleResult.output).toContain('"outcome":"not_sent"');
  expect(staleResult.output).toContain('"actionSent":false');
});

test("assert reports a failed condition without turning it into an unknown action", async () => {
  const { bridge } = makeBridge();
  const { socket, handlers } = await pairClient(bridge, "client_assert", "bs_assert", "1.6.0");
  handlers.message(
    socket as unknown as PluginSocket,
    JSON.stringify({ t: "event", event: { type: "tabs", tabs: [{ tabId: 35, title: "Assert", url: "https://assert.example/" }] } }),
  );
  const page = lastState(socket).grants[0]!.id;
  const pending = bridge.callTool("assert", { page, selector: "#saved", state: "visible" }, "ses_assert");
  await Bun.sleep(5);
  answerRequest(handlers, socket, latestRequest(socket, "page.wait"), { met: false, waitedMs: 5000 });
  const result = await pending;
  expect(result.isError).toBe(true);
  expect(result.output).toContain("Assertion failed");
  expect(result.output).toContain("FAIL Page conditions not met");
  expect(result.output).not.toContain("Failure:");
  const history = await bridge.callTool("history", {}, "ses_assert");
  expect(history.output).toContain("assert");
  expect(history.output).toContain("failed");
  expect(history.output).not.toContain("#saved");
});

test("assert response conditions default to after the last action and accept an explicit after", async () => {
  const { bridge } = makeBridge();
  const { socket, handlers } = await pairClient(bridge, "client_assert_resp", "bs_assert_resp", "1.6.0");
  handlers.message(
    socket as unknown as PluginSocket,
    JSON.stringify({ t: "event", event: { type: "tabs", tabs: [{ tabId: 36, title: "Assert API", url: "https://assert.example/" }] } }),
  );
  const page = lastState(socket).grants[0]!.id;

  const pending = bridge.callTool(
    "assert",
    { page, response: { url: "*/api", status: 200 }, timeout_ms: 100 },
    "ses_assert_resp",
  );
  await Bun.sleep(5);
  const check = latestRequest(socket, "page.wait_response");
  expect(check.params.since_action).toBe(true);
  expect(check.params.after).toBeUndefined();
  answerRequest(handlers, socket, check, {
    met: true,
    entry: { seq: 12, method: "GET", url: "https://assert.example/api", status: 200 },
  });
  expect((await pending).isError).toBeUndefined();

  const explicit = bridge.callTool(
    "assert",
    { page, response: { url: "*/api", status: 200 }, after: 0, timeout_ms: 100 },
    "ses_assert_resp",
  );
  await Bun.sleep(5);
  const replay = latestRequest(socket, "page.wait_response");
  expect(replay.params.after).toBe(0);
  expect(replay.params.since_action).toBeUndefined();
  answerRequest(handlers, socket, replay, { met: false, waitedMs: 100 });
  expect((await explicit).isError).toBe(true);
});


test("doctor diagnoses a blocked page and redacts request URLs", async () => {
  const { bridge } = makeBridge();
  const { socket, handlers } = await pairClient(bridge, "client_doctor", "bs_doctor", "1.6.0");
  handlers.message(
    socket as unknown as PluginSocket,
    JSON.stringify({ t: "event", event: { type: "tabs", tabs: [{ tabId: 41, title: "Doctor", url: "https://doctor.example/" }] } }),
  );
  const page = lastState(socket).grants[0]!.id;
  handlers.message(
    socket as unknown as PluginSocket,
    JSON.stringify({
      t: "event",
      event: { type: "detached", tabId: 41, reason: "DevTools opened", code: "replaced_with_devtools" },
    }),
  );
  const pending = bridge.callTool("doctor", { page }, "ses_doctor");
  await Bun.sleep(5);
  const request = latestRequest(socket, "page.doctor");
  answerRequest(handlers, socket, request, {
    attached: false,
    failedRequests: [{ seq: 9, method: "POST", url: "https://doctor.example/api?token=secret", status: 500 }],
    consoleErrors: [{ seq: 4, text: "save failed" }],
    pendingRequests: 0,
    routeCount: 0,
    emulated: false,
    tracing: false,
  });
  const result = await pending;
  expect(result.isError).toBeUndefined();
  expect(result.output).toContain("grant blocked");
  expect(result.output).toContain("debugger not attached");
  expect(result.output).toContain("#9 POST https://doctor.example/api → HTTP 500");
  expect(result.output).toContain("save failed");
  expect(result.output).not.toContain("token=secret");
  expect(result.output).toContain("No repair action was taken");
});

test("handoff stops a shared tab until the reader explicitly grants it again", async () => {
  const { bridge } = makeBridge();
  const { socket, handlers } = await pairClient(bridge, "client_handoff", "bs_handoff", "1.6.0");
  const tabs = [{ tabId: 42, title: "Login", url: "https://login.example/" }];
  handlers.message(socket as unknown as PluginSocket, JSON.stringify({ t: "event", event: { type: "tabs", tabs } }));
  const page = lastState(socket).grants[0]!.id;
  const pending = bridge.callTool("handoff", { page, reason: "Complete the CAPTCHA" }, "ses_handoff");
  await Bun.sleep(5);
  const request = latestRequest(socket, "page.handoff");
  expect(request.params.reason).toBe("Complete the CAPTCHA");
  handlers.message(
    socket as unknown as PluginSocket,
    JSON.stringify({ t: "req", id: "local_handoff_revoke", method: "grant.revoke", params: { tabId: 42 } }),
  );
  answerRequest(handlers, socket, request, { ok: true, banner: true });
  const result = await pending;
  expect(result.isError).toBeUndefined();
  expect(result.output).toContain("stays excluded");
  expect(result.output).toContain("Complete the CAPTCHA");
  expect(lastState(socket).grants).toEqual([]);

  handlers.message(socket as unknown as PluginSocket, JSON.stringify({ t: "event", event: { type: "tabs", tabs } }));
  expect(lastState(socket).grants).toEqual([]);
  const refused = await bridge.callTool("snapshot_page", { page }, "ses_handoff");
  expect(refused.isError).toBe(true);
  expect(refused.output).toContain("Failure:");

  handlers.message(
    socket as unknown as PluginSocket,
    JSON.stringify({ t: "req", id: "local_handoff_grant", method: "grant.create", params: { tabId: 42 } }),
  );
  const restored = lastState(socket).grants.find((grant) => grant.tabId === 42);
  expect(restored?.createdBy).toBe("user");
});

test("handoff releases a paused or blocked page instead of demanding an active one", async () => {
  const { bridge } = makeBridge();
  const { socket, handlers } = await pairClient(bridge, "client_handoff_blocked", "bs_handoff_blocked", "1.6.0");
  handlers.message(
    socket as unknown as PluginSocket,
    JSON.stringify({ t: "event", event: { type: "tabs", tabs: [{ tabId: 43, title: "Blocked", url: "https://blocked.example/" }] } }),
  );
  const page = lastState(socket).grants[0]!.id;
  handlers.message(
    socket as unknown as PluginSocket,
    JSON.stringify({ t: "event", event: { type: "detached", tabId: 43, reason: "target_crashed", code: "target_crashed" } }),
  );
  expect((lastState(socket).grants[0] as { status?: string } | undefined)?.status).toBe("blocked");

  const pending = bridge.callTool("handoff", { page, reason: "Take over" }, "ses_handoff_blocked");
  await Bun.sleep(5);
  const request = latestRequest(socket, "page.handoff");
  answerRequest(handlers, socket, request, { ok: true, banner: false });
  const result = await pending;
  expect(result.isError).toBeUndefined();
  expect(result.output).toContain("handed back to the reader");
  expect(lastState(socket).grants).toEqual([]);
});


test("protected writes need a one-use approval credential bound to the tool", async () => {
  const { bridge } = makeBridge("https://protected.example");
  const { socket, handlers } = await pairClient(bridge, "client_protected", "bs_protected", "1.6.0");
  handlers.message(
    socket as unknown as PluginSocket,
    JSON.stringify({ t: "event", event: { type: "tabs", tabs: [{ tabId: 51, title: "Protected", url: "https://protected.example/form" }] } }),
  );
  expect(framesOf(socket).some((frame) => frame.t === "state" && JSON.stringify(frame).includes("protected.example"))).toBe(true);
  const page = lastState(socket).grants[0]!.id;
  const refused = await bridge.callTool("click_element", { page, ref: "e1" }, "ses_protected");
  expect(refused.output).toContain('"code":"confirmation_required"');
  expect(framesOf(socket).some((frame) => frame.method === "page.click")).toBe(false);

  const approving = bridge.approved("click_element", { page, ref: "e1" }, "ses_protected");
  await Bun.sleep(5);
  answerRequest(handlers, socket, latestRequest(socket, "page.approve"), { ok: true });
  const extra = await approving;
  expect(typeof extra?.__browserApproval).toBe("string");
  const pending = bridge.callTool("click_element", { page, ref: "e1", ...extra }, "ses_protected");
  await Bun.sleep(5);
  const click = latestRequest(socket, "page.click");
  expect(click.params.approval).toBe(extra!.__browserApproval);
  expect(click.params.approvalTool).toBe("click_element");
  answerRequest(handlers, socket, click, { ok: true });
  expect((await pending).isError).toBeUndefined();

  const replay = bridge.callTool("click_element", { page, ref: "e1", ...extra }, "ses_protected");
  await Bun.sleep(5);
  const replayed = latestRequest(socket, "page.click");
  handlers.message(
    socket as unknown as PluginSocket,
    JSON.stringify({ t: "res", id: replayed.id, ok: false, error: { code: "PROTECTED_CONFIRM", message: "approval already consumed" } }),
  );
  const replayedResult = await replay;
  expect(replayedResult.isError).toBe(true);
  expect(replayedResult.output).toContain('"outcome":"not_sent"');
});

test("paste_secret always needs approval and never carries or reports the secret", async () => {
  const { bridge } = makeBridge();
  const { socket, handlers } = await pairClient(bridge, "client_secret", "bs_secret", "1.6.0");
  handlers.message(
    socket as unknown as PluginSocket,
    JSON.stringify({ t: "event", event: { type: "tabs", tabs: [{ tabId: 52, title: "Secret", url: "https://secret.example/" }] } }),
  );
  const page = lastState(socket).grants[0]!.id;
  const refused = await bridge.callTool("paste_secret", { page, selector: "#password" }, "ses_secret");
  expect(refused.output).toContain('"code":"confirmation_required"');

  const approving = bridge.approved("paste_secret", { page, selector: "#password" }, "ses_secret");
  await Bun.sleep(5);
  answerRequest(handlers, socket, latestRequest(socket, "page.approve"), { ok: true });
  const extra = await approving;
  const pending = bridge.callTool("paste_secret", { page, selector: "#password", ...extra }, "ses_secret");
  await Bun.sleep(5);
  const request = latestRequest(socket, "page.paste_secret");
  expect(request.params.selector).toBe("#password");
  expect(request.params.text).toBeUndefined();
  expect(request.params.value).toBeUndefined();
  answerRequest(handlers, socket, request, { ok: true, handled: false, fallback: true });
  const result = await pending;
  expect(result.output).toContain("insertText fallback");
  expect(result.output).toContain("value and its length were not returned");
  expect(result.output).not.toContain("#password");
  const history = await bridge.callTool("history", {}, "ses_secret");
  expect(history.output).not.toContain("#password");
});

test("emulate and downloads forward narrow parameters and redact download URLs and paths", async () => {
  const { bridge } = makeBridge();
  const { socket, handlers } = await pairClient(bridge, "client_scenarios", "bs_scenarios", "1.6.0");
  handlers.message(
    socket as unknown as PluginSocket,
    JSON.stringify({ t: "event", event: { type: "tabs", tabs: [{ tabId: 53, title: "Scenarios", url: "https://scenario.example/" }] } }),
  );
  const page = lastState(socket).grants[0]!.id;
  const emulating = bridge.callTool(
    "emulate",
    { page, color_scheme: "dark", reduced_motion: "reduce", network: "offline", cpu_rate: 4 },
    "ses_scenarios",
  );
  await Bun.sleep(5);
  const emulation = latestRequest(socket, "page.emulate");
  expect(emulation.params).toMatchObject({ color_scheme: "dark", reduced_motion: "reduce", network: "offline", cpu_rate: 4 });
  answerRequest(handlers, socket, emulation, { active: { network: "offline", cpuRate: 4 } });
  expect((await emulating).output).toContain("emulation updated");

  const downloading = bridge.callTool("downloads", { page, wait_ms: 1000 }, "ses_scenarios");
  await Bun.sleep(5);
  const downloads = latestRequest(socket, "page.downloads");
  answerRequest(handlers, socket, downloads, {
    entries: [{
      id: "d_abc-123",
      url: "https://scenario.example/report.csv?token=secret",
      state: "complete",
      bytesReceived: 12,
      totalBytes: 12,
      filename: "/home/alice/Downloads/report.csv",
      exists: true,
    }],
  });
  const result = await downloading;
  expect(result.output).toContain("d_abc-123 · complete · 12/12 bytes");
  expect(result.output).toContain("https://scenario.example/report.csv");
  expect(result.output).toContain("~/Downloads/report.csv");
  expect(result.output).not.toContain("alice");
  expect(result.output).not.toContain("token=secret");
});

test("batch reissues each protected step's approval just before dispatch", async () => {
  const { bridge } = makeBridge("https://protected.example");
  const { socket, handlers } = await pairClient(bridge, "client_batch_approval", "bs_batch_approval", "1.6.0");
  handlers.message(
    socket as unknown as PluginSocket,
    JSON.stringify({ t: "event", event: { type: "tabs", tabs: [{ tabId: 55, title: "Protected batch", url: "https://protected.example/" }] } }),
  );
  const page = lastState(socket).grants[0]!.id;
  const input = {
    page,
    steps: [
      { tool: "snapshot_page", input: {} },
      { tool: "click_element", input: { ref: "e1" } },
      { tool: "press_key", input: { key: "Enter" } },
    ],
  };
  const expanded = bridge.nestedToolCalls("batch", input, "ses_batch_approval")!;
  expanded[1]!.input.__browserApproval = "ba_initial_click_token_123456";
  expanded[2]!.input.__browserApproval = "ba_initial_press_token_123456";

  let settled = false;
  const pending = bridge.callTool("batch", input, "ses_batch_approval").finally(() => {
    settled = true;
  });
  const answered = new Set<string>();
  const approvals: { approvalTool: string; approval: string }[] = [];
  const dispatched: { method: string; approval?: string }[] = [];
  for (let i = 0; i < 100 && !settled; i++) {
    await Bun.sleep(5);
    for (const frame of framesOf(socket)) {
      if (frame.t !== "req" || typeof frame.id !== "string" || answered.has(frame.id)) continue;
      answered.add(frame.id);
      const method = String(frame.method);
      const params = (frame.params ?? {}) as Record<string, unknown>;
      if (method === "page.approve") {
        approvals.push({ approvalTool: String(params.approvalTool), approval: String(params.approval) });
        answerRequest(handlers, socket, { id: frame.id }, { ok: true });
      } else if (method === "page.click" || method === "page.press") {
        dispatched.push({ method, approval: typeof params.approval === "string" ? params.approval : undefined });
        answerRequest(handlers, socket, { id: frame.id }, { ok: true });
      } else if (method === "page.doctor") {
        answerRequest(handlers, socket, { id: frame.id }, { navEpoch: 0 });
      } else if (method === "page.snapshot") {
        answerRequest(handlers, socket, { id: frame.id }, { elements: [] });
      } else {
        answerRequest(handlers, socket, { id: frame.id }, { ok: true });
      }
    }
  }
  const result = await pending;

  expect(result.isError).toBeUndefined();
  expect(approvals.map((entry) => entry.approvalTool)).toEqual(["click_element", "press_key"]);
  expect(dispatched).toHaveLength(2);
  expect(dispatched[0]?.approval).toBe(approvals[0]?.approval);
  expect(dispatched[1]?.approval).toBe(approvals[1]?.approval);
  expect(dispatched[0]?.approval).not.toBe("ba_initial_click_token_123456");
  expect(dispatched[1]?.approval).not.toBe("ba_initial_press_token_123456");
});

test("batch reuses the authorized plan and stops on navigation", async () => {
  const { bridge } = makeBridge();
  const { socket, handlers } = await pairClient(bridge, "client_batch", "bs_batch", "1.6.0");
  handlers.message(
    socket as unknown as PluginSocket,
    JSON.stringify({ t: "event", event: { type: "tabs", tabs: [{ tabId: 54, title: "Batch", url: "https://batch.example/" }] } }),
  );
  const page = lastState(socket).grants[0]!.id;
  const input = {
    page,
    steps: [
      { tool: "snapshot_page", input: { max_elements: 1 } },
      { tool: "click_element", input: { ref: "e1" } },
      { tool: "press_key", input: { key: "Enter" } },
    ],
  };
  const expanded = bridge.nestedToolCalls("batch", input, "ses_batch");
  expect(expanded?.map((step) => step.tool)).toEqual(["snapshot_page", "click_element", "press_key"]);
  expect(expanded?.every((step) => step.input.page === page)).toBe(true);

  const pending = bridge.callTool("batch", input, "ses_batch");
  await Bun.sleep(5);
  answerRequest(handlers, socket, latestRequest(socket, "page.doctor"), { navEpoch: 0 });
  await Bun.sleep(5);
  answerRequest(handlers, socket, latestRequest(socket, "page.snapshot"), { elements: [] });
  await Bun.sleep(5);
  answerRequest(handlers, socket, latestRequest(socket, "page.doctor"), { navEpoch: 0 });
  await Bun.sleep(5);
  answerRequest(handlers, socket, latestRequest(socket, "page.doctor"), { navEpoch: 0 });
  await Bun.sleep(5);
  answerRequest(handlers, socket, latestRequest(socket, "page.click"), { ok: true });
  await Bun.sleep(5);
  answerRequest(handlers, socket, latestRequest(socket, "page.doctor"), { navEpoch: 1 });
  const result = await pending;
  expect(result.isError).toBe(true);
  expect(result.output).toContain("Stopped after step 2: the page navigated");
  expect(framesOf(socket).some((frame) => frame.method === "page.press")).toBe(false);
  const history = await bridge.callTool("history", {}, "ses_batch");
  expect(history.output).toContain("snapshot_page");
  expect(history.output).toContain("click_element");
  expect(history.output).toContain("batch");
});


test("every new 1.6 capability refuses a 1.5.1 extension before dispatch", async () => {
  const { bridge } = makeBridge();
  const { socket, handlers } = await pairClient(bridge, "client_151", "bs_151", "1.5.1");
  handlers.message(
    socket as unknown as PluginSocket,
    JSON.stringify({ t: "event", event: { type: "tabs", tabs: [{ tabId: 61, title: "Old", url: "https://old.example/" }] } }),
  );
  const page = lastState(socket).grants[0]!.id;
  const calls: [string, Record<string, unknown>][] = [
    ["wait_response", { page, url: "*/api" }],
    ["assert", { page, text: "Ready" }],
    ["click_element", { page, ref: "e1", expect: { text: "Done" } }],
    ["doctor", { page }],
    ["handoff", { page, reason: "manual step" }],
    ["emulate", { page, color_scheme: "dark" }],
    ["downloads", { page }],
    ["batch", { page, steps: [{ tool: "snapshot_page", input: {} }] }],
  ];
  for (const [tool, input] of calls) {
    const result = await bridge.callTool(tool, input, "ses_151");
    expect(result.isError).toBe(true);
    expect(result.output).toContain('"code":"extension_outdated"');
    expect(result.output).toContain("v1.6");
  }
  await expect(bridge.approved("paste_secret", { page, selector: "#pass" }, "ses_151")).rejects.toThrow("v1.6");
  expect(framesOf(socket).some((frame) => typeof frame.method === "string" && frame.method.startsWith("page."))).toBe(false);
});

test("unknown parameters are rejected with allowed keys and actionable hints instead of being silently ignored", async () => {
  const { bridge } = makeBridge();
  const { socket, handlers } = await pairClient(bridge, "client_strict", "bs_strict", "1.6.1");
  handlers.message(
    socket as unknown as PluginSocket,
    JSON.stringify({ t: "event", event: { type: "tabs", tabs: [{ tabId: 71, title: "Strict", url: "https://strict.example/" }] } }),
  );
  const page = lastState(socket).grants[0]!.id;

  // Misplaced at/replace on fill_element used to be silently swallowed and wipe the editor.
  const badFillAt = await bridge.callTool(
    "fill_element",
    { page, selector: "#ed", text: "<p>x</p>", html: true, replace: false, at: "end" },
    "ses_strict",
  );
  expect(badFillAt.isError).toBe(true);
  expect(badFillAt.output).toContain("Unexpected parameter(s) in browser_fill_element: replace, at");
  expect(badFillAt.output).toContain("browser_insert_html");
  expect(badFillAt.output).toContain('"actionSent":false');

  // Batch fields[] item using "text" instead of "value" explains the right key.
  const badBatchField = await bridge.callTool(
    "fill_element",
    { page, fields: [{ selector: "#name", text: "Alice" }] },
    "ses_strict",
  );
  expect(badBatchField.isError).toBe(true);
  expect(badBatchField.output).toContain("Unexpected parameter(s) in fields[0] of browser_fill_element: text");
  expect(badBatchField.output).toContain('use "value"');

  // Single-field fill_element given "value" instead of "text".
  const badFillValue = await bridge.callTool(
    "fill_element",
    { page, selector: "#name", value: "Alice" },
    "ses_strict",
  );
  expect(badFillValue.isError).toBe(true);
  expect(badFillValue.output).toContain('Single-field fill_element uses "text"');

  // Passing HTML string to fill_element.html teaches both valid shapes.
  const badHtmlType = await bridge.callTool(
    "fill_element",
    { page, selector: "#ed", html: "<p>x</p>" },
    "ses_strict",
  );
  expect(badHtmlType.isError).toBe(true);
  expect(badHtmlType.output).toContain("browser_insert_html");
  expect(badHtmlType.output).toContain("Wrong type for html");

  // Unknown parameter inside a batch step fails before execution.
  const badBatchStep = await bridge.callTool(
    "batch",
    { page, steps: [{ tool: "snapshot_page", input: { bogus: 1 } }] },
    "ses_strict",
  );
  expect(badBatchStep.isError).toBe(true);
  expect(badBatchStep.output).toContain("Step 1: Unexpected parameter(s) in browser_snapshot_page: bogus");

  // Nothing reached Chrome for any rejected call.
  expect(framesOf(socket).some((frame) => typeof frame.method === "string" && frame.method.startsWith("page."))).toBe(false);
});

test("insert_html at:'new-block' requires 1.6.1 + replace:false and batch allows insert_html, hover_element, scroll_page", async () => {
  const { bridge } = makeBridge();
  const { socket: oldSock, handlers: oldH } = await pairClient(bridge, "client_nb_160", "bs_nb_160", "1.6.0");
  oldH.message(
    oldSock as unknown as PluginSocket,
    JSON.stringify({ t: "event", event: { type: "tabs", tabs: [{ tabId: 80, title: "Old160", url: "https://nb.example/old" }] } }),
  );
  const oldPage = lastState(oldSock).grants[0]!.id;
  const oldNewBlock = await bridge.callTool(
    "insert_html",
    { page: oldPage, selector: "#ed", html: "<p>after</p>", replace: false, at: "new-block" },
    "ses_nb",
  );
  expect(oldNewBlock.isError).toBe(true);
  expect(oldNewBlock.output).toContain("v1.6.1");

  const { socket, handlers } = await pairClient(bridge, "client_nb_161", "bs_nb_161", "1.6.1");
  handlers.message(
    socket as unknown as PluginSocket,
    JSON.stringify({ t: "event", event: { type: "tabs", tabs: [{ tabId: 81, title: "New161", url: "https://nb.example/new" }] } }),
  );
  const page = lastState(socket).grants[0]!.id;

  const replaceConflict = await bridge.callTool(
    "insert_html",
    { page, selector: "#ed", html: "<p>after</p>", at: "new-block" },
    "ses_nb",
  );
  expect(replaceConflict.isError).toBe(true);
  expect(replaceConflict.output).toContain('at:"new-block" is only valid with replace:false');

  const reqPromise = bridge.callTool(
    "insert_html",
    { page, selector: "#ed", html: "<p>after</p>", replace: false, at: "new-block" },
    "ses_nb",
  );
  await Bun.sleep(5);
  const sent = latestRequest(socket, "page.insert_html");
  expect(sent?.params.at).toBe("new-block");
  expect(sent?.params.replace).toBe(false);
  answerRequest(handlers, socket, sent, {
    ok: true,
    paragraphs: 1,
    lists: 1,
    listItems: 2,
    html: "<ul><li>1</li><li>2</li></ul><p>after</p>",
    htmlChars: 42,
    handled: false,
    fallback: true,
    changed: true,
  });
  const res = await reqPromise;
  expect(res.isError).toBeUndefined();
  expect(res.output).toContain("<p>after</p>");

  const expanded = bridge.nestedToolCalls(
    "batch",
    {
      page,
      steps: [
        { tool: "scroll_page", input: { direction: "down", amount: 300 } },
        { tool: "hover_element", input: { selector: "#row" } },
        { tool: "insert_html", input: { selector: "#ed", html: "<p>hi</p>", replace: false, at: "new-block" } },
      ],
    },
    "ses_nb",
  );
  expect(expanded?.map((s) => s.tool)).toEqual(["scroll_page", "hover_element", "insert_html"]);
});


async function pairedPage(
  bridge: BrowserBridge,
  tag: string,
  version: string,
): Promise<{ socket: { sent: string[] }; handlers: UpgradeHandlers; page: string }> {
  const { socket, handlers } = await pairClient(bridge, `client_${tag}`, `bs_${tag}`, version);
  handlers.message(
    socket as unknown as PluginSocket,
    JSON.stringify({ t: "event", event: { type: "tabs", tabs: [{ tabId: 400, title: tag, url: `https://${tag}.example/` }] } }),
  );
  return { socket, handlers, page: lastState(socket).grants[0]!.id };
}

test("console_messages accepts 'all' without a version gate and matches its manifest schema", async () => {
  const { bridge } = makeBridge();
  const { socket, handlers, page } = await pairedPage(bridge, "console-all", "1.4.0");
  const levels = ["all", "error", "warning", "info", "log", "debug", "warn", "verbose"];
  for (const level of [...levels, ...levels.map((l) => [l])]) {
    expect(validateBrowserToolInput("console_messages", { page, level })).toBeUndefined();
  }
  expect(validateBrowserToolInput("console_messages", { page, level: [] })).toBeDefined();
  expect(validateBrowserToolInput("console_messages", { page, level: 123 })).toBeDefined();

  for (const level of ["all", ["all", "log"]]) {
    const pending = bridge.callTool("console_messages", { page, level }, "ses_console_all");
    await Bun.sleep(5);
    const req = latestRequest(socket, "page.console");
    expect(req.params.level).toBeUndefined();
    answerRequest(handlers, socket, req, { entries: [{ seq: 1, level: "info", text: "all works" }] });
    const res = await pending;
    expect(res.isError).toBeUndefined();
    expect(res.output).toContain("all works");
  }
});

test("route json never double-encodes pre-serialized strings and method filters with 1.6.2 gate", async () => {
  const { bridge } = makeBridge();
  const { socket, handlers, page } = await pairedPage(bridge, "route-json", "1.6.2");

  const sendRoute = async (input: Record<string, unknown>) => {
    const before = framesOf(socket).filter((frame) => frame.method === "page.route").length;
    const pending = bridge.callTool("route", { page, action: "fulfill", ...input }, "ses_route");
    await Bun.sleep(5);
    const reqs = framesOf(socket).filter((frame) => frame.method === "page.route");
    const req = reqs[reqs.length - 1]! as unknown as { id: string; params: Record<string, unknown> };
    const params = { ...req.params };
    answerRequest(handlers, socket, req, {
      id: "r1",
      routes: [{ id: "r1", url: input.url, action: "fulfill", status: 200, hits: 0, ...(params.method ? { method: params.method } : {}) }],
    });
    const result = await pending;
    expect(framesOf(socket).filter((frame) => frame.method === "page.route").length).toBe(before + 1);
    return { params, result };
  };

  const fromObj = await sendRoute({ url: "*/api/r1*", json: { source: "mocked" } });
  expect(fromObj.params.body).toBe('{"source":"mocked"}');
  expect(fromObj.params.content_type).toBe("application/json");

  const fromRawString = await sendRoute({ url: "*/api/r2*", json: '{"source": "mocked"}' });
  expect(fromRawString.params.body).toBe('{"source": "mocked"}');

  const fromPadded = await sendRoute({ url: "*/api/r3*", json: '  {"n": 1}\n' });
  expect(fromPadded.params.body).toBe('{"n": 1}');

  const fromPlain = await sendRoute({ url: "*/api/r4*", json: "plain string" });
  expect(fromPlain.params.body).toBe('"plain string"');

  const fromBody = await sendRoute({ url: "*/api/r5*", body: '{"raw":1}' });
  expect(fromBody.params.body).toBe('{"raw":1}');
  expect(fromBody.params.content_type).toBe("text/plain");

  const withMethod = await sendRoute({ url: "*/api/r6*", method: "post", json: { ok: true } });
  expect(withMethod.params.method).toBe("POST");
  expect(withMethod.result.output).toContain("POST */api/r6*");

  const beforeConflict = framesOf(socket).filter((frame) => frame.method === "page.route").length;
  const conflict = await bridge.callTool(
    "route",
    { page, url: "*/api/conflict*", action: "fulfill", json: { a: 1 }, body: '{"a":1}' },
    "ses_route",
  );
  expect(conflict.isError).toBe(true);
  expect(conflict.output).toContain("not both");
  expect(framesOf(socket).filter((frame) => frame.method === "page.route").length).toBe(beforeConflict);

  const { bridge: oldBridge } = makeBridge();
  const old = await pairedPage(oldBridge, "route-method-old", "1.6.1");
  const refused = await oldBridge.callTool(
    "route",
    { page: old.page, url: "*/api*", action: "abort", method: "POST" },
    "ses_route_old",
  );
  expect(refused.isError).toBe(true);
  expect(refused.output).toContain("v1.6.2");
  expect(framesOf(old.socket).some((frame) => frame.method === "page.route")).toBe(false);
});

test("press_key maps standard editing chords to CDP commands with a 1.6.2 gate", async () => {
  const { bridge } = makeBridge();
  const { socket, handlers, page } = await pairedPage(bridge, "press-cmd", "1.6.2");

  const cases: [string, string | undefined][] = [
    ["ctrl+a", "selectAll"],
    ["meta+a", "selectAll"],
    ["cmd+z", "undo"],
    ["meta+shift+z", "redo"],
    ["ctrl+y", "redo"],
    ["meta+c", "copy"],
    ["ctrl+x", "cut"],
    ["meta+v", "paste"],
    ["ctrl+alt+a", undefined],
    ["Enter", undefined],
  ];
  for (const [key, command] of cases) {
    const pending = bridge.callTool("press_key", { page, key }, "ses_press_cmd");
    await Bun.sleep(5);
    const req = latestRequest(socket, "page.press");
    expect(req.params.key).toBe(key);
    expect(req.params.command).toBe(command);
    answerRequest(handlers, socket, req, { ok: true });
    const result = await pending;
    expect(result.isError).toBeUndefined();
  }

  const { bridge: oldBridge } = makeBridge();
  const old = await pairedPage(oldBridge, "press-cmd-old", "1.6.1");
  const refused = await oldBridge.callTool("press_key", { page: old.page, key: "ctrl+a" }, "ses_press_old");
  expect(refused.isError).toBe(true);
  expect(refused.output).toContain("v1.6.2");
  expect(framesOf(old.socket).some((frame) => frame.method === "page.press")).toBe(false);
});

test("batch preflights action step inputs before any step runs", async () => {
  const { bridge } = makeBridge();
  const { socket, handlers, page } = await pairedPage(bridge, "batch-pre", "1.6.2");

  expect(
    bridge.nestedToolCalls(
      "batch",
      { page, steps: [{ tool: "snapshot_page" }, { tool: "click_element" }] },
      "ses_batch_pre",
    )?.length,
  ).toBe(2);

  const failed = await bridge.callTool(
    "batch",
    { page, steps: [{ tool: "snapshot_page" }, { tool: "click_element" }] },
    "ses_batch_pre",
  );
  expect(failed.isError).toBe(true);
  expect(failed.output).toContain("bad_batch");
  expect(failed.output).toContain("step.input");
  expect(framesOf(socket).some((frame) => frame.method === "page.snapshot" || frame.method === "page.click")).toBe(false);

  const keyless = await bridge.callTool(
    "batch",
    { page, steps: [{ tool: "press_key", input: {} }] },
    "ses_batch_pre",
  );
  expect(keyless.isError).toBe(true);
  expect(keyless.output).toContain("needs key or text");

  const okBatch = bridge.callTool(
    "batch",
    { page, steps: [{ tool: "click_element", input: { selector: "#btn" } }] },
    "ses_batch_pre",
  );
  await Bun.sleep(5);
  answerRequest(handlers, socket, latestRequest(socket, "page.doctor"), { navEpoch: 0 });
  await Bun.sleep(5);
  const click = latestRequest(socket, "page.click");
  expect(click.params.selector).toBe("#btn");
  answerRequest(handlers, socket, click, { ok: true });
  await Bun.sleep(5);
  answerRequest(handlers, socket, latestRequest(socket, "page.doctor"), { navEpoch: 0 });
  const okResult = await okBatch;
  expect(okResult.isError).toBeUndefined();
  expect(okResult.output).toContain("Batch completed: 1/1");
});

test("drag_element supports expect and reports whether a drop event fired", async () => {
  const { bridge } = makeBridge();
  const { socket, handlers, page } = await pairedPage(bridge, "drag-drop", "1.6.2");
  expect(validateBrowserToolInput("drag_element", { page, selector: "#a", to_selector: "#b", expect: { text: "Done" } })).toBeUndefined();

  const first = bridge.callTool("drag_element", { page, selector: "#a", to_selector: "#b", expect: { text: "Done" } }, "ses_drag");
  await Bun.sleep(5);
  answerRequest(handlers, socket, latestRequest(socket, "page.drag"), { ok: true, docChanged: false, drops: 1 });
  await Bun.sleep(5);
  const wait = latestRequest(socket, "page.wait");
  answerRequest(handlers, socket, wait, { met: true, waitedMs: 20 });
  const res1 = await first;
  expect(res1.isError).toBeUndefined();
  expect(res1.output).toContain("(drop event fired)");
  expect(res1.output).toContain("Page conditions met");

  const second = bridge.callTool("drag_element", { page, selector: "#a", to_selector: "#b" }, "ses_drag");
  await Bun.sleep(5);
  answerRequest(handlers, socket, latestRequest(socket, "page.drag"), { ok: true, docChanged: false, drops: 0 });
  const res2 = await second;
  expect(res2.isError).toBeUndefined();
  expect(res2.output).toContain("no DOM drop event fired");
});

test("batch step inputs quoted by the model have integers, numbers and booleans restored from the step schema before validation", () => {
  const rawStep = {
    selector: "400",
    timeout_ms: "8000",
    force: "true",
    expect: { response: { url: "*api*", status: "200" }, timeout_ms: "5000" },
  };
  const normalized = normalizeBrowserToolInput("click_element", rawStep);
  expect(normalized).toMatchObject({
    selector: "400",
    timeout_ms: 8000,
    force: true,
    expect: { response: { url: "*api*", status: 200 }, timeout_ms: 5000 },
  });
  expect(validateBrowserToolInput("click_element", normalized)).toBeUndefined();
  // Caller's object and nested objects are never mutated.
  expect(rawStep.timeout_ms).toBe("8000");
  expect(rawStep.expect.response.status).toBe("200");

  expect(normalizeBrowserToolInput("scroll_page", { amount: "400" }).amount).toBe(400);
  // Genuine type errors stay untouched and still fail strict pre-validation.
  for (const bad of ["abc", "4.5", "9007199254740993"]) {
    const out = normalizeBrowserToolInput("scroll_page", { amount: bad });
    expect(out.amount).toBe(bad);
    expect(validateBrowserToolInput("scroll_page", out)).toContain("expected integer, got string");
  }
});

test("browser_batch executes with model-quoted integer fields while keeping approval and execution on the same normalized plan, and still rejects non-numeric strings without dispatch", async () => {
  const { bridge } = makeBridge();
  const { socket, handlers } = await pairClient(bridge, "client_batch_ints", "bs_batch_ints", "1.6.2");
  handlers.message(
    socket as unknown as PluginSocket,
    JSON.stringify({ t: "event", event: { type: "tabs", tabs: [{ tabId: 77, title: "BatchInts", url: "https://batch-ints.example/" }] } }),
  );
  const page = lastState(socket).grants[0]!.id;
  const input = {
    page,
    steps: [
      { tool: "scroll_page", input: { direction: "down", amount: "400" } },
      { tool: "click_element", input: { selector: "#save", timeout_ms: "8000", force: "true" } },
    ],
  };

  const expanded = bridge.nestedToolCalls("batch", input, "ses_batch_ints")!;
  expect(expanded[0]!.input.amount).toBe(400);
  expect(expanded[1]!.input.timeout_ms).toBe(8000);
  expect(expanded[1]!.input.force).toBe(true);
  expect((input.steps[0]!.input as Record<string, unknown>).amount).toBe("400");

  const pending = bridge.callTool("batch", input, "ses_batch_ints");
  await Bun.sleep(5);
  answerRequest(handlers, socket, latestRequest(socket, "page.doctor"), { navEpoch: 0 });
  await Bun.sleep(5);
  answerRequest(handlers, socket, latestRequest(socket, "page.scroll"), { ok: true });
  await Bun.sleep(5);
  answerRequest(handlers, socket, latestRequest(socket, "page.doctor"), { navEpoch: 0 });
  await Bun.sleep(5);
  answerRequest(handlers, socket, latestRequest(socket, "page.doctor"), { navEpoch: 0 });
  await Bun.sleep(5);
  answerRequest(handlers, socket, latestRequest(socket, "page.click"), { ok: true });
  await Bun.sleep(5);
  answerRequest(handlers, socket, latestRequest(socket, "page.doctor"), { navEpoch: 0 });

  const result = await pending;
  expect(result.isError).toBeUndefined();
  expect(result.output).toContain("Batch completed: 2/2 steps succeeded.");
  expect(latestRequest(socket, "page.scroll").params.amount).toBe(400);

  const bad = await bridge.callTool(
    "batch",
    { page, steps: [{ tool: "scroll_page", input: { direction: "down", amount: "4.5" } }] },
    "ses_batch_ints",
  );
  expect(bad.isError).toBe(true);
  expect(bad.output).toContain("Step 1: Wrong type for amount of browser_scroll_page: expected integer, got string");
  expect(framesOf(socket).filter((frame) => frame.method === "page.scroll")).toHaveLength(1);
});

test("oneOf schemas reject invalid values at preflight without coercion ambiguity on string|boolean fields", async () => {
  // Valid disjoint branches pass.
  for (const value of ["true", true, false, "hello"]) {
    expect(validateBrowserToolInput("fill_element", { fields: [{ selector: "#x", value }] })).toBeUndefined();
  }
  expect(validateBrowserToolInput("snapshot_page", { filter: "btn" })).toBeUndefined();
  expect(validateBrowserToolInput("snapshot_page", { filter: ["btn", "input"] })).toBeUndefined();

  // Non-member types are rejected instead of silently falling through oneOf.
  expect(validateBrowserToolInput("fill_element", { fields: [{ selector: "#x", value: 42 }] })).toContain("value");
  expect(validateBrowserToolInput("snapshot_page", { filter: 123 })).toContain("filter");

  // string|boolean ambiguity: "true" stays a string so a text field never gets coerced.
  expect(
    normalizeBrowserToolInput("fill_element", { fields: [{ selector: "#x", value: "true" }] }),
  ).toEqual({ fields: [{ selector: "#x", value: "true" }] });
  // Branch order in oneOf/anyOf must not change that guarantee.
  const { normalizeSchemaValue } = await import("../src/input-check");
  expect(normalizeSchemaValue({ oneOf: [{ type: "boolean" }, { type: "string" }] }, "true")).toBe("true");
  expect(normalizeSchemaValue({ anyOf: [{ type: "integer" }, { type: "string" }] }, "42")).toBe("42");
  expect(normalizeSchemaValue({ oneOf: [{ type: "boolean" }, { type: "integer" }] }, "42")).toBe(42);

  // Inside browser_batch a non-string/boolean field value is caught BEFORE any earlier step executes.
  const { bridge } = makeBridge();
  const { socket, handlers } = await pairClient(bridge, "client_oneof", "bs_oneof", "1.6.2");
  handlers.message(
    socket as unknown as PluginSocket,
    JSON.stringify({ t: "event", event: { type: "tabs", tabs: [{ tabId: 88, title: "OneOf", url: "https://oneof.example/" }] } }),
  );
  const page = lastState(socket).grants[0]!.id;
  const result = await bridge.callTool(
    "batch",
    {
      page,
      steps: [
        { tool: "click_element", input: { selector: "#first" } },
        { tool: "fill_element", input: { fields: [{ selector: "#x", value: 42 }] } },
      ],
    },
    "ses_oneof",
  );
  expect(result.isError).toBe(true);
  expect(result.output).toContain("Step 2:");
  expect(framesOf(socket).some((frame) => typeof frame.method === "string" && frame.method.startsWith("page."))).toBe(false);
});
