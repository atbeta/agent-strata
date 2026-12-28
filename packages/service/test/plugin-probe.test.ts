import { describe, expect, test } from "bun:test";
import type { BackendExtension } from "../src/driver";
import { createPluginProbes, probeV2Plugin, v2PluginActive } from "../src/plugin-probe";

const active = { id: "strata", source: { path: "/config/strata-shim-v2.ts" }, state: { status: "active" } };

describe("the v2 plugin capability probe", () => {
  test("recognizes the active shim and ignores the failed v1 sibling", () => {
    expect(v2PluginActive([
      { source: { path: "/config/strata-shim.ts" }, state: { status: "failed" } },
      active,
    ])).toBe(true);
    expect(v2PluginActive([{ id: "strata", state: { status: "loading" } }])).toBe(false);
  });

  test("waits through a cold catalog and stops when the shim becomes active", async () => {
    const snapshots = [[], [], [active]];
    const applied: boolean[] = [];
    const delays: number[] = [];
    let reads = 0;
    await probeV2Plugin(
      async () => snapshots[reads++],
      (value) => applied.push(value),
      { sleep: async (ms) => { delays.push(ms); } },
    );
    expect(reads).toBe(3);
    expect(applied).toEqual([true]);
    expect(delays).toEqual([250, 250]);
  });

  test("keeps a definite negative answer after the bounded wait", async () => {
    const applied: boolean[] = [];
    let reads = 0;
    await probeV2Plugin(
      async () => { reads++; return []; },
      (value) => applied.push(value),
      { attempts: 2, sleep: async () => {} },
    );
    expect(reads).toBe(2);
    expect(applied).toEqual([false]);
  });

  test("an unavailable catalog stays inconclusive and is not retried forever", async () => {
    const applied: boolean[] = [];
    let reads = 0;
    await probeV2Plugin(
      async () => { reads++; return undefined; },
      (value) => applied.push(value),
    );
    expect(reads).toBe(1);
    expect(applied).toEqual([]);
  });
});

describe("plugin capability and reload", () => {
  function backend(baseUrl: string, get: BackendExtension["get"], reloadPlugins?: () => Promise<void>) {
    const extension: BackendExtension = { kind: "opencode", paths: new Set(), get, reloadPlugins };
    return {
      backend: "opencode",
      id: baseUrl,
      baseUrl,
      extension,
    };
  }

  test("reload respects both positive and negative probes even when locality disagrees", async () => {
    const reloaded: string[] = [];
    const probes = createPluginProbes(Promise.resolve(), () => [{ name: "memory_write" }]);
    const local = backend("http://localhost:7722", async () => Response.json(["bash"]), async () => {
      reloaded.push("local");
    });
    const remote = backend("https://remote.example", async () => Response.json(["memory_write"]), async () => {
      reloaded.push("remote");
    });
    expect(probes.capable(local)).toBe(true);
    expect(probes.capable(remote)).toBe(false);
    await Promise.all([probes.probe(local), probes.probe(remote)]);
    expect(probes.capable(local)).toBe(false);
    expect(probes.capable(remote)).toBe(true);
    await probes.reload([local, remote]);
    expect(reloaded).toEqual(["remote"]);
  });

  test("v2 waits for startup and uses its plugin catalog even without a v1 tool table", async () => {
    let start!: () => void;
    const ready = new Promise<void>((resolve) => { start = resolve; });
    const probes = createPluginProbes(ready, () => []);
    const paths: string[] = [];
    const v2 = backend("https://remote.example", async (path) => {
      paths.push(path);
      return Response.json([active]);
    });
    v2.extension.apiVersion = "v2";
    const pending = probes.probe(v2);
    expect(paths).toEqual([]);
    start();
    await pending;
    expect(paths).toEqual(["/plugin"]);
    expect(probes.capable(v2)).toBe(true);
  });

  for (const version of ["v1", "v2"] as const) {
    test(`${version} ignores a late reply after a new probe on the same connection`, async () => {
      const probes = createPluginProbes(Promise.resolve(), () => [{ name: "memory_write" }]);
      let finish!: (response: Response) => void;
      const initial = new Promise<Response>((resolve) => { finish = resolve; });
      let calls = 0;
      const driver = backend("https://remote.example", async () => {
        if (++calls === 1) return initial;
        return Response.json(version === "v2" ? [active] : ["memory_write"]);
      });
      driver.extension.apiVersion = version;
      const older = probes.probe(driver);
      await Promise.resolve();
      expect(calls).toBe(1);
      await probes.probe(driver);
      expect(probes.capable(driver)).toBe(true);
      finish(Response.json([]));
      await older;
      expect(probes.capable(driver)).toBe(true);
      expect(calls).toBe(2);
    });
  }

  test("an inconclusive reply preserves the last answer only for that connection", async () => {
    const probes = createPluginProbes(Promise.resolve(), () => [{ name: "memory_write" }]);
    let reply = Response.json([]);
    const first = backend("http://localhost:7722", async () => reply);
    await probes.probe(first);
    reply = new Response(null, { status: 404 });
    await probes.probe(first);
    expect(probes.capable(first)).toBe(false);
    const replacement = backend(first.baseUrl, async () => reply);
    expect(probes.capable(replacement)).toBe(true);
  });
});
