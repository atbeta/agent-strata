import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PluginContext, PluginManifest, StrataPlugin } from "@agent-strata/plugin-sdk";
import { PluginHost } from "../src/plugins/host";
import { startService } from "../src/index";

const dirs: string[] = [];
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "strata-host-life-"));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function deferred() {
  let resolve!: () => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function manifestOf(id: string, defaultState: "enabled" | "disabled" = "enabled"): PluginManifest {
  return {
    id,
    name: id,
    version: "1.0.0",
    entry: { kind: "builtin" },
    provides: ["tools"],
    default: defaultState,
    permissions: {},
    tools: [{ name: "ping", description: "ping", input: { type: "object" } }],
    resources: [],
  } as unknown as PluginManifest;
}

function makeHost(dataDir: string, extra: { initTimeoutMs?: number; shutdownTimeoutMs?: number } = {}) {
  return new PluginHost({
    dataDir,
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    workspaceOf: () => undefined,
    resolveSession: (id) => id,
    ...extra,
  });
}

function basePlugin(init: (ctx: PluginContext) => Promise<void>, shutdown: () => Promise<void>): StrataPlugin {
  return {
    initialize: init,
    shutdown,
    listTools: () => [{ name: "ping", description: "ping", input: { type: "object" } }],
    callTool: async () => ({ output: "pong" }),
  };
}

describe("PluginHost lifecycle hardening", () => {
  test("a hung initialize times out, marks failed, aborts signal, cleans now and cleans again if init settles late", async () => {
    const dir = tempDir();
    const initDef = deferred();
    let signalSeen: AbortSignal | undefined;
    let shutdowns = 0;
    const host = makeHost(dir, { initTimeoutMs: 40, shutdownTimeoutMs: 100 });
    host.register({
      manifest: manifestOf("hang"),
      create: () =>
        basePlugin(
          (ctx) => {
            signalSeen = ctx.signal;
            return initDef.promise;
          },
          async () => {
            shutdowns += 1;
          },
        ),
    });

    await expect(host.enable("hang")).rejects.toThrow(/initialize timed out after 40ms/);
    expect(host.get("hang")?.state).toBe("failed");
    expect(host.get("hang")?.error).toContain("initialize timed out");
    expect(signalSeen?.aborted).toBe(true);
    expect(host.toolTable()).toEqual([]);
    expect(existsSync(join(dir, "plugins-state.json"))).toBe(false);

    const shutdownsAfterImmediateCleanup = shutdowns;
    expect(shutdownsAfterImmediateCleanup).toBeGreaterThanOrEqual(1);

    // The hung initialize eventually resolves AFTER the timeout already won:
    // it must not flip the state back to running, and must clean its resources.
    initDef.resolve();
    await sleep(40);
    expect(host.get("hang")?.state).toBe("failed");
    expect(host.toolTable()).toEqual([]);
    expect(shutdowns).toBeGreaterThan(shutdownsAfterImmediateCleanup);
  });

  test("a normal initialize failure still reports failed and runs best-effort cleanup even if shutdown throws", async () => {
    const dir = tempDir();
    const host = makeHost(dir, { initTimeoutMs: 200 });
    host.register({
      manifest: manifestOf("broken"),
      create: () =>
        basePlugin(
          async () => {
            throw new Error("init boom");
          },
          async () => {
            throw new Error("shutdown boom");
          },
        ),
    });
    await expect(host.enable("broken")).rejects.toThrow("init boom");
    expect(host.get("broken")?.state).toBe("failed");
    expect(host.get("broken")?.error).toBe("init boom");
  });

  test("disable while starting aborts immediately and a late initialize resolution cannot resurrect the plugin", async () => {
    const dir = tempDir();
    const initDef = deferred();
    let signalSeen: AbortSignal | undefined;
    const host = makeHost(dir, { initTimeoutMs: 5_000, shutdownTimeoutMs: 100 });
    host.register({
      manifest: manifestOf("slow"),
      create: () =>
        basePlugin(
          (ctx) => {
            signalSeen = ctx.signal;
            return initDef.promise;
          },
          async () => {},
        ),
    });

    const enabling = host.enable("slow");
    expect(host.get("slow")?.state).toBe("starting");
    await host.disable("slow");
    expect(host.get("slow")?.state).toBe("disabled");
    expect(signalSeen?.aborted).toBe(true);

    initDef.resolve();
    await enabling;
    await sleep(20);
    expect(host.get("slow")?.state).toBe("disabled");
    const saved = JSON.parse(readFileSync(join(dir, "plugins-state.json"), "utf8")) as { disabled: string[] };
    expect(saved.disabled).toContain("slow");
  });

  test("a hanging shutdown is bounded by shutdownTimeoutMs for both disable and restart", async () => {
    const dir = tempDir();
    let initCalls = 0;
    const host = makeHost(dir, { initTimeoutMs: 200, shutdownTimeoutMs: 40 });
    host.register({
      manifest: manifestOf("sticky"),
      create: () =>
        basePlugin(
          async () => {
            initCalls += 1;
          },
          () => new Promise<void>(() => {}),
        ),
    });
    await host.enable("sticky");
    const t0 = Date.now();
    await host.disable("sticky");
    expect(Date.now() - t0).toBeLessThan(1_000);
    expect(host.get("sticky")?.state).toBe("disabled");

    await host.enable("sticky");
    expect(host.get("sticky")?.state).toBe("running");
    await host.restart("sticky");
    expect(initCalls).toBe(3);
    expect(host.get("sticky")?.state).toBe("running");
    await host.stopAll();
  });

  test("a disable during a restart's starting phase wins over the restart", async () => {
    const dir = tempDir();
    let initCalls = 0;
    const secondInit = deferred();
    const host = makeHost(dir, { initTimeoutMs: 5_000, shutdownTimeoutMs: 50 });
    host.register({
      manifest: manifestOf("race"),
      create: () =>
        basePlugin(
          () => {
            initCalls += 1;
            return initCalls === 1 ? Promise.resolve() : secondInit.promise;
          },
          async () => {},
        ),
    });
    await host.enable("race");
    const restarting = host.restart("race");
    await sleep(10);
    expect(host.get("race")?.state).toBe("starting");
    await host.disable("race");
    secondInit.resolve();
    await restarting;
    expect(host.get("race")?.state).toBe("disabled");
  });

  test("concurrent disable/stopAll while stopping waits for shutdown and forgets tools", async () => {
    const dir = tempDir();
    const stopDef = deferred();
    let shutdownCalls = 0;
    let secondSettled = false;
    const host = makeHost(dir, { initTimeoutMs: 200, shutdownTimeoutMs: 2_000 });
    host.register({
      manifest: manifestOf("slowstop"),
      create: () =>
        basePlugin(
          async () => {},
          () => {
            shutdownCalls += 1;
            return stopDef.promise;
          },
        ),
    });
    await host.enable("slowstop");
    expect(host.toolTable().map((t) => t.name)).toContain("slowstop_ping");

    const first = host.disable("slowstop");
    expect(host.get("slowstop")?.state).toBe("stopping");
    expect(host.toolTable()).toEqual([]);

    const second = host.disable("slowstop").then(() => {
      secondSettled = true;
    });
    await sleep(20);
    expect(secondSettled).toBe(false);
    expect(host.get("slowstop")?.state).toBe("stopping");
    expect(shutdownCalls).toBe(1);

    stopDef.resolve();
    await Promise.all([first, second]);
    expect(secondSettled).toBe(true);
    expect(host.get("slowstop")?.state).toBe("disabled");
    expect(host.toolTable()).toEqual([]);
  });

  test("enable while stopping waits for old shutdown before initializing fresh instance, and disable during restart's stopping phase wins", async () => {
    const dir = tempDir();
    const stopDef = deferred();
    const events: string[] = [];
    let runSeq = 0;
    const host = makeHost(dir, { initTimeoutMs: 200, shutdownTimeoutMs: 2_000 });
    host.register({
      manifest: manifestOf("serial"),
      create: () => {
        let n = 0;
        return basePlugin(
          async () => {
            n = ++runSeq;
            events.push(`init:${n}`);
          },
          async () => {
            events.push(`shutdown-start:${n}`);
            if (n === 1) await stopDef.promise;
            events.push(`shutdown-end:${n}`);
          },
        );
      },
    });
    await host.enable("serial");

    const disabling = host.disable("serial");
    expect(host.get("serial")?.state).toBe("stopping");
    const enabling = host.enable("serial");
    await sleep(20);
    expect(events).toEqual(["init:1", "shutdown-start:1"]);

    stopDef.resolve();
    await Promise.all([disabling, enabling]);
    expect(events).toEqual(["init:1", "shutdown-start:1", "shutdown-end:1", "init:2"]);
    expect(host.get("serial")?.state).toBe("running");

    // Disable arriving during restart's stopping phase must prevent restart from re-enabling.
    const stopDef2 = deferred();
    const host2 = makeHost(tempDir(), { initTimeoutMs: 200, shutdownTimeoutMs: 2_000 });
    let inits2 = 0;
    host2.register({
      manifest: manifestOf("rstop"),
      create: () =>
        basePlugin(
          async () => {
            inits2 += 1;
          },
          () => stopDef2.promise,
        ),
    });
    await host2.enable("rstop");
    const restarting = host2.restart("rstop");
    await sleep(10);
    expect(host2.get("rstop")?.state).toBe("stopping");
    const dis = host2.disable("rstop");
    stopDef2.resolve();
    await Promise.all([restarting, dis]);
    expect(inits2).toBe(1);
    expect(host2.get("rstop")?.state).toBe("disabled");
  });

  test("safe mode skips autostart without touching persisted choices and allows manual enable", async () => {
    const dir = tempDir();
    const regA = { manifest: manifestOf("alpha", "enabled"), create: () => basePlugin(async () => {}, async () => {}) };
    const regB = { manifest: manifestOf("beta", "disabled"), create: () => basePlugin(async () => {}, async () => {}) };
    const host1 = makeHost(dir);
    host1.register(regA);
    host1.register(regB);
    await host1.startAll();
    await host1.enable("beta");
    expect(host1.get("alpha")?.state).toBe("running");
    expect(host1.get("beta")?.state).toBe("running");
    await host1.stopAll();

    const stateFile = join(dir, "plugins-state.json");
    const beforeBytes = readFileSync(stateFile, "utf8");
    const host2 = makeHost(dir);
    host2.register(regA);
    host2.register(regB);
    await host2.startAll({ safeMode: true });
    expect(host2.get("alpha")?.state).toBe("disabled");
    expect(host2.get("beta")?.state).toBe("disabled");
    expect(host2.toolTable()).toEqual([]);
    expect(readFileSync(stateFile, "utf8")).toBe(beforeBytes);

    await host2.enable("alpha");
    expect(host2.get("alpha")?.state).toBe("running");
    expect(host2.toolTable().map((t) => t.name)).toContain("alpha_ping");
    await host2.stopAll();
  });

  test("startAll and stopAll run concurrently without losing registration order or isolating hung siblings", async () => {
    const dir = tempDir();
    const slowGate = deferred();
    const fastRunning = deferred();
    const bothStopping = deferred();
    const releaseStop = deferred();
    let inFlightStops = 0;
    let maxConcurrentStops = 0;
    const host = makeHost(dir, { initTimeoutMs: 2_000, shutdownTimeoutMs: 2_000 });

    const concurrentShutdown = async () => {
      inFlightStops += 1;
      maxConcurrentStops = Math.max(maxConcurrentStops, inFlightStops);
      if (inFlightStops === 2) bothStopping.resolve();
      await releaseStop.promise;
      inFlightStops -= 1;
    };

    host.register({
      manifest: manifestOf("slowfirst"),
      create: () => basePlugin(() => slowGate.promise, concurrentShutdown),
    });
    host.register({
      manifest: manifestOf("fastsecond"),
      create: () => basePlugin(async () => {}, concurrentShutdown),
    });

    const unsub = host.onChange(() => {
      if (host.get("fastsecond")?.state === "running") fastRunning.resolve();
    });

    const booting = host.startAll();
    await fastRunning.promise;
    unsub();
    expect(host.get("slowfirst")?.state).toBe("starting");
    expect(host.get("fastsecond")?.state).toBe("running");
    expect(host.toolTable().map((t) => t.name)).toEqual(["fastsecond_ping"]);

    slowGate.resolve();
    await booting;
    expect(host.get("slowfirst")?.state).toBe("running");
    expect(host.get("fastsecond")?.state).toBe("running");
    // Registration order (slowfirst, then fastsecond) is preserved even though fastsecond finished first.
    expect(host.toolTable().map((t) => t.name)).toEqual(["slowfirst_ping", "fastsecond_ping"]);

    const stopping = host.stopAll();
    await bothStopping.promise;
    expect(maxConcurrentStops).toBe(2);
    releaseStop.resolve();
    await stopping;
    expect(host.get("slowfirst")?.state).toBe("disabled");
    expect(host.get("fastsecond")?.state).toBe("disabled");
  });

  test("capability and peer access enforce manifest permissions and clean peer subscriptions on stop", async () => {
    const dir = tempDir();
    const host = new PluginHost({
      dataDir: dir,
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      workspaceOf: () => undefined,
      resolveSession: (id) => id,
      capabilities: { "workspace.info": { root: "/repo" } },
    });

    let emitFromProducer!: (type: string, data?: unknown) => void;
    host.register({
      manifest: {
        ...manifestOf("producer"),
        provides: ["tools", "resources"],
        resources: [{ key: "status", mime: "application/json", scope: "global" }],
      } as unknown as PluginManifest,
      create: () => ({
        initialize: async (ctx) => {
          emitFromProducer = (type, data) => ctx.emit({ type, data });
        },
        shutdown: async () => {},
        listTools: () => [{ name: "ping", description: "ping", input: { type: "object" } }],
        callTool: async () => ({ output: "pong" }),
        readResource: async () => ({ mime: "application/json", body: '{"ok":true}' }),
      }),
    });

    let consumerCtx!: PluginContext;
    const seenEvents: unknown[] = [];
    host.register({
      manifest: {
        ...manifestOf("consumer"),
        permissions: {
          capabilities: ["workspace.info"],
          peers: ["producer"],
        },
      } as unknown as PluginManifest,
      create: () =>
        basePlugin(
          async (ctx) => {
            consumerCtx = ctx;
            ctx.peers?.subscribe("producer", (ev) => seenEvents.push(ev));
          },
          async () => {},
        ),
    });

    await host.startAll();
    expect(consumerCtx.capability?.<{ root: string }>("workspace.info")).toEqual({ root: "/repo" });
    expect(() => consumerCtx.capability?.("undeclared.cap")).toThrow(/did not declare capability/);

    expect(consumerCtx.peers?.isRunning("producer")).toBe(true);
    expect(() => consumerCtx.peers?.isRunning("other")).toThrow(/did not declare peer/);
    expect(await consumerCtx.peers?.readResource("producer", "status")).toEqual({
      mime: "application/json",
      body: '{"ok":true}',
    });

    emitFromProducer("tick", 1);
    expect(seenEvents).toEqual([{ type: "tick", data: 1 }]);

    // Disabling the producer makes peer resource reads fail cleanly rather than reading stale state.
    await host.disable("producer");
    expect(consumerCtx.peers?.isRunning("producer")).toBe(false);
    await expect(consumerCtx.peers?.readResource("producer", "status")).rejects.toThrow(/no plugin "producer"/);

    // Re-enabling producer still delivers to running consumer, until consumer itself is disabled.
    await host.enable("producer");
    emitFromProducer("tick", 2);
    expect(seenEvents).toEqual([
      { type: "tick", data: 1 },
      { type: "tick", data: 2 },
    ]);

    await host.disable("consumer");
    emitFromProducer("tick", 3);
    expect(seenEvents).toHaveLength(2);
    expect(consumerCtx.peers?.isRunning("producer")).toBe(false);
    await expect(consumerCtx.peers?.readResource("producer", "status")).rejects.toThrow(
      /no longer running/,
    );
    await host.stopAll();
  });

  test("host.preflightTool degrades to undefined when a plugin preflight throws", async () => {
    const warnings: string[] = [];
    const host = new PluginHost({
      dataDir: tempDir(),
      logger: {
        info: () => {},
        warn: (msg) => warnings.push(msg),
        error: () => {},
      },
      workspaceOf: () => undefined,
      resolveSession: (id) => id,
    });
    host.register({
      manifest: {
        ...manifestOf("flaky"),
        tools: [{ name: "ping", description: "ping", input: { type: "object" } }],
      } as unknown as PluginManifest,
      create: () => ({
        ...basePlugin(
          async () => {},
          async () => {},
        ),
        preflightTool() {
          throw new Error("boom");
        },
      }),
    });
    await host.startAll();
    expect(host.preflightTool("flaky", "ping", { sessionId: "opencode:s1", input: {} })).toBeUndefined();
    expect(warnings.some((w) => w.includes("preflightTool(ping) failed"))).toBe(true);
    await host.stopAll();
  });
});

describe("service safe-mode entry", () => {
  for (const trigger of ["option", "marker"] as const) {
    test(`safe mode via ${trigger} skips autostart and lets Settings enable a plugin over HTTP`, async () => {
      const dir = tempDir();
      let inits = 0;
      if (trigger === "marker") writeFileSync(join(dir, "safe-mode"), "enabled\n");
      const reg = {
        manifest: manifestOf("safecheck", "enabled"),
        create: () =>
          basePlugin(
            async () => {
              inits += 1;
            },
            async () => {},
          ),
      };
      const svc = startService({
        db: ":memory:",
        port: 0,
        desktopDir: dir,
        plugins: [reg],
        ...(trigger === "option" ? { safeMode: true } : {}),
      });
      const base = `http://127.0.0.1:${svc.port}`;
      try {
        const initialTools = (await (await fetch(`${base}/plugins/tools`)).json()) as { tools: unknown[] };
        expect(initialTools.tools).toEqual([]);
        expect(inits).toBe(0);
        expect(existsSync(join(dir, "plugins-state.json"))).toBe(false);

        const enabled = await fetch(`${base}/plugins/safecheck/lifecycle`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ action: "enable" }),
        });
        expect(enabled.status).toBe(200);
        expect(inits).toBe(1);
        const afterTools = (await (await fetch(`${base}/plugins/tools`)).json()) as { tools: { name: string }[] };
        expect(afterTools.tools.map((t) => t.name)).toContain("safecheck_ping");
      } finally {
        svc.stop();
      }
    });
  }
});
