import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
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
  return { bridge, advance: (ms: number) => (now += ms) };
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
