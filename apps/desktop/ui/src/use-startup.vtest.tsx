import { render } from "solid-js/web";
import { createSignal } from "solid-js";
import { afterEach, expect, test, vi } from "vitest";
import { isPluginPanelTab } from "./plugin-panel";
import { pluginsLoaded, pluginsReadFailed, refreshPlugins } from "./plugin-registry";
import { useStartup } from "./use-startup";
import type { ConnectionsCtl } from "./use-connections";
import type { SessionListCtl } from "./use-session-list";
import type { WorkspaceCtl } from "./use-workspace";

vi.mock("./terminal", () => ({
  TerminalPane: () => {
    const el = document.createElement("div");
    el.dataset.pane = "terminal";
    return el;
  },
}));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

test("useStartup refreshes the plugin registry once /health answers after an early boot miss", async () => {
  vi.useFakeTimers();
  let serviceUp = false;
  let pluginCalls = 0;

  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (!serviceUp) throw new Error("ECONNREFUSED");
    if (url.endsWith("/health")) return Response.json({ ok: true, conns: 1 });
    if (url.endsWith("/plugins")) {
      pluginCalls += 1;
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
    return Response.json({});
  });

  // Simulate App.tsx's initial onMount refreshPlugins() losing the race against
  // an off-thread sidecar boot.
  await refreshPlugins();
  expect(pluginsReadFailed()).toBe(true);
  expect(isPluginPanelTab("plugin:terminal")).toBe(false);

  const [phase] = createSignal<"connected">("connected");
  const listData = Object.assign(() => ({ sessions: [] }), {
    loading: false,
    error: undefined,
    latest: { sessions: [] },
    state: "ready" as const,
  });

  const conns = {
    phase,
    refetchConns: vi.fn(),
  } as unknown as ConnectionsCtl;
  const list = {
    data: listData,
    refetch: vi.fn(),
  } as unknown as SessionListCtl;
  const ws = {
    refetchWs: vi.fn(),
  } as unknown as WorkspaceCtl;

  const host = document.createElement("div");
  document.body.appendChild(host);
  const dispose = render(() => {
    const boot = useStartup({ conns, list, ws });
    return <div data-stage={boot.stage()} />;
  }, host);

  try {
    // First probe fails while the service is still coming up.
    await vi.advanceTimersByTimeAsync(50);
    expect(pluginCalls).toBe(0);

    // Service comes up; the next health probe succeeds and triggers refreshPlugins().
    serviceUp = true;
    await vi.advanceTimersByTimeAsync(350);

    expect(pluginCalls).toBeGreaterThanOrEqual(1);
    expect(pluginsLoaded()).toBe(true);
    expect(pluginsReadFailed()).toBe(false);
    expect(isPluginPanelTab("plugin:terminal")).toBe(true);
  } finally {
    dispose();
    host.remove();
  }
});
