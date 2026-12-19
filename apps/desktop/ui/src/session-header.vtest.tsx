import { afterEach, beforeAll, expect, test, vi } from "vitest";
import { render } from "solid-js/web";
import { SessionHeader } from "./session-header";
import { setLocale, t } from "./i18n";
import type { SessionView } from "./api";
import type { useMcpTools } from "./session-tools";

let dispose: (() => void) | undefined;

beforeAll(() => {
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
});

afterEach(() => {
  dispose?.();
  dispose = undefined;
  vi.restoreAllMocks();
  document.body.innerHTML = "";
});

function mount(attention: "error" | undefined) {
  const host = document.body.appendChild(document.createElement("div"));
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1000);
  const tools = {
    toolsOpen: () => false,
    toggleTools() {},
    attention: () => attention,
  } as unknown as ReturnType<typeof useMcpTools>;
  const search = {
    searchOpen: () => false,
    closeSearch() {},
    openSearch() {},
  } as unknown as Parameters<typeof SessionHeader>[0]["search"];
  const view = {
    session_id: "ses_1",
    title: "Header",
    workspace: "/tmp/header-test",
    totals: { cost_usd: 0 },
  } as unknown as SessionView;
  dispose = render(
    () => (
      <SessionHeader
        view={view}
        sessions={[]}
        branch={undefined}
        opencode
        search={search}
        tools={tools}
        terminalAvailable={false}
        terminalOn={false}
        onToggleTerminal={() => {}}
        traceOn={false}
        onToggleTrace={() => {}}
        panelVisible={false}
        onTogglePanel={() => {}}
        workspace={{
          mode: "single",
          root: { kind: "leaf", id: "pane-1", sessionId: "ses_1" },
          focusedPaneId: "pane-1",
          zoomedPaneId: null,
        }}
        onPreset={() => {}}
        onSplit={() => {}}
        onToggleZoom={() => {}}
        onError={() => {}}
        bindSearchTrigger={() => {}}
        bindToolsTrigger={() => {}}
        bindMoreTrigger={() => {}}
        bindPanelTrigger={() => {}}
      />
    ),
    host,
  );
  return host;
}

test("the More button does not repeat the tools button's attention mark in the wide header", () => {
  setLocale("en");
  const host = mount("error");
  const tools = host.querySelector<HTMLButtonElement>(`button[aria-label="${t("header.tools")}"]`);
  const more = host.querySelector<HTMLButtonElement>(`button[aria-label="${t("header.more")}"]`);
  expect(tools?.querySelector("span.absolute")).not.toBeNull();
  expect(more?.querySelector("span.absolute")).toBeNull();
});
