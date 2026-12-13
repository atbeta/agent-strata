import { afterEach, expect, test, vi } from "vitest";
import { setLocale } from "./i18n";
import { isPluginPanelTab, pluginPanelTabs } from "./plugin-panel";
import { refreshPlugins } from "./plugin-registry";

vi.mock("./terminal", () => ({
  TerminalPane: () => {
    const el = document.createElement("div");
    el.dataset.pane = "terminal";
    return el;
  },
}));

afterEach(() => {
  vi.unstubAllGlobals();
  setLocale("zh");
});

test("the native terminal component is offered while its plugin is running", async () => {
  vi.stubGlobal("fetch", async () =>
    Response.json({
      plugins: [{
        id: "terminal",
        name: "Interactive terminals",
        version: "1.0.0",
        state: "running",
        provides: ["tools", "resources", "panel"],
        tools: [],
        resources: [],
        panel: { id: "terminal", title: "Terminal", kind: "component", icon: "terminal" },
      }],
    }),
  );
  await refreshPlugins();
  expect(isPluginPanelTab("plugin:terminal")).toBe(true);
  expect(pluginPanelTabs()[0]?.label).toBe("交互终端");
  setLocale("en");
  expect(pluginPanelTabs()[0]?.label).toBe("Interactive Terminals");
});
