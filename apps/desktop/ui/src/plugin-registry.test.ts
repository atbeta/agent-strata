import { beforeEach, describe, expect, test } from "bun:test";

/**
 * The registry is the only place a plugin's declared UI reaches the app.
 *
 * These cases run the pure parts: what a manifest is allowed to say, and what
 * the transcript does with a name that is not builtin. The fetch and the
 * reactive signal are exercised through `refreshPlugins` with a stubbed
 * `fetch`, which is as far as a unit test can go without mounting the app.
 */

const originalFetch = globalThis.fetch;

function servePlugins(payload: unknown) {
  globalThis.fetch = (async () =>
    Response.json(payload)) as unknown as typeof fetch;
}

describe("the plugin registry", () => {
  beforeEach(() => {
    globalThis.fetch = originalFetch;
  });

  test("a running plugin's renderers are keyed by plugin and tool", async () => {
    const registry = await import("./plugin-registry");
    servePlugins({
      plugins: [
        {
          id: "browser",
          name: "Browser",
          version: "1.0.0",
          state: "running",
          provides: ["tools", "panel"],
          tools: [{ name: "navigate", description: "" }],
          resources: [],
          panel: { id: "browser", title: "Browser", kind: "logs", icon: "globe" },
          ui: { toolRenderers: { navigate: { kind: "web", icon: "globe" } } },
        },
      ],
    });
    await registry.refreshPlugins();
    expect(registry.toolRenderer("browser_navigate")).toEqual({
      kind: "web",
      icon: "globe",
      plugin: "browser",
      tool: "navigate",
    });
    expect(registry.panelContributions()).toHaveLength(1);
    expect(registry.panelContributions()[0]!.kind).toBe("logs");
  });

  test("a disabled plugin contributes nothing but remains in the management list", async () => {
    const registry = await import("./plugin-registry");
    servePlugins({
      plugins: [
        {
          id: "browser",
          name: "Browser",
          version: "1.0.0",
          state: "disabled",
          provides: ["panel"],
          tools: [],
          resources: [],
          panel: { id: "browser", title: "Browser", kind: "logs" },
        },
        {
          id: "broken",
          name: "Broken",
          version: "1.0.0",
          state: "failed",
          error: "could not start",
          provides: ["tools"],
          tools: [],
          resources: [],
        },
      ],
    });
    await registry.refreshPlugins();
    expect(registry.toolRenderer("browser_navigate")).toBeUndefined();
    expect(registry.panelContributions()).toHaveLength(0);
    expect(registry.runningPlugins()).toHaveLength(0);
    expect(registry.pluginSummaries().map((plugin) => plugin.state)).toEqual(["disabled", "failed"]);
    expect(registry.pluginsLoaded()).toBe(true);
    expect(registry.pluginsReadFailed()).toBe(false);
  });

  test("a renderer kind this build does not know falls back instead of drawing nothing", async () => {
    const registry = await import("./plugin-registry");
    servePlugins({
      plugins: [
        {
          id: "odd",
          name: "Odd",
          version: "1",
          state: "running",
          provides: ["tools"],
          tools: [],
          resources: [],
          ui: { toolRenderers: { go: { kind: "hologram", icon: "not-an-icon" } } },
        },
      ],
    });
    await registry.refreshPlugins();
    const renderer = registry.toolRenderer("odd_go");
    expect(renderer?.kind).toBe("generic");
    // An icon name the icon set does not have is dropped, not passed through
    // to a lookup that would render an empty box.
    expect(renderer?.icon).toBeUndefined();
  });

  test("a failed read keeps what was already there", async () => {
    const registry = await import("./plugin-registry");
    servePlugins({
      plugins: [
        {
          id: "keep",
          name: "Keep",
          version: "1",
          state: "running",
          provides: ["tools"],
          tools: [],
          resources: [],
          ui: { toolRenderers: { go: { kind: "read" } } },
        },
      ],
    });
    await registry.refreshPlugins();
    expect(registry.toolRenderer("keep_go")).toBeDefined();

    globalThis.fetch = (async () => {
      throw new Error("service down");
    }) as unknown as typeof fetch;
    await registry.refreshPlugins();
    // A restart that races a read must not blank the transcript's renderers.
    expect(registry.toolRenderer("keep_go")).toBeDefined();
    expect(registry.pluginSummaries().map((plugin) => plugin.id)).toEqual(["keep"]);
    expect(registry.pluginsReadFailed()).toBe(true);
  });

  test("only a running plugin contributes a background", async () => {
    const registry = await import("./plugin-registry");
    servePlugins({
      plugins: [{
        id: "background",
        name: "Background",
        version: "1",
        state: "running",
        provides: ["resources"],
        tools: [],
        resources: [{ key: "background", mime: "application/json", scope: "global" }],
        ui: { background: { resource: "background" }, toolRenderers: {} },
      }],
    });
    await registry.refreshPlugins();
    expect(registry.backgroundContribution()).toEqual({ plugin: "background", resource: "background" });

    servePlugins({
      plugins: [{
        id: "background",
        name: "Background",
        version: "1",
        state: "disabled",
        provides: ["resources"],
        tools: [],
        resources: [],
        ui: { background: { resource: "background" }, toolRenderers: {} },
      }],
    });
    await registry.refreshPlugins();
    expect(registry.backgroundContribution()).toBeUndefined();
  });

  test("an older slow or failed refresh cannot overwrite a newer one", async () => {
    const registry = await import("./plugin-registry");
    let releaseFirst!: (res: Response) => void;
    let rejectStale!: (err: Error) => void;
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      if (calls === 1) {
        return new Promise<Response>((resolve) => {
          releaseFirst = resolve;
        });
      }
      if (calls === 2) {
        return Response.json({
          plugins: [
            {
              id: "terminal",
              name: "Interactive terminals",
              version: "1.0.0",
              state: "running",
              provides: ["tools", "resources", "panel"],
              tools: [],
              resources: [],
              panel: { id: "terminal", title: "Terminal", kind: "component", icon: "terminal" },
            },
          ],
        });
      }
      if (calls === 3) {
        return new Promise<Response>((_resolve, reject) => {
          rejectStale = reject;
        });
      }
      return Response.json({
        plugins: [
          {
            id: "terminal",
            name: "Interactive terminals",
            version: "1.0.0",
            state: "running",
            provides: ["tools", "resources", "panel"],
            tools: [],
            resources: [],
            panel: { id: "terminal", title: "Terminal", kind: "component", icon: "terminal" },
          },
        ],
      });
    }) as unknown as typeof fetch;

    const first = registry.refreshPlugins();
    const second = registry.refreshPlugins();
    await second;
    expect(registry.panelContributions().map((p) => p.plugin)).toEqual(["terminal"]);
    expect(registry.pluginsReadFailed()).toBe(false);

    // Late stale response (e.g. captured while terminal was still disabled) must be ignored.
    releaseFirst(
      Response.json({
        plugins: [
          {
            id: "terminal",
            name: "Interactive terminals",
            version: "1.0.0",
            state: "disabled",
            provides: ["tools", "resources", "panel"],
            tools: [],
            resources: [],
            panel: { id: "terminal", title: "Terminal", kind: "component", icon: "terminal" },
          },
        ],
      }),
    );
    await first;
    expect(registry.panelContributions().map((p) => p.plugin)).toEqual(["terminal"]);

    // Late failure from an older request must not flip readFailed back to true.
    const third = registry.refreshPlugins();
    const fourth = registry.refreshPlugins();
    await fourth;
    rejectStale(new Error("connection refused"));
    await third;
    expect(registry.pluginsReadFailed()).toBe(false);
    expect(registry.panelContributions().map((p) => p.plugin)).toEqual(["terminal"]);
  });
});
