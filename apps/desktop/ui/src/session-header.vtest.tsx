import { afterEach, beforeAll, expect, test, vi } from "vitest";
import { render } from "solid-js/web";
import { SessionHeader } from "./session-header";
import { SkillsPanel, type useMcpTools } from "./session-tools";
import { setLocale, t } from "./i18n";
import type { SessionView } from "./api";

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

function mount(opts: {
  attention?: "error" | "pending";
  width?: number;
  traceOn?: boolean;
  skills?: { name: string; description: string; location: string }[];
} = {}) {
  const host = document.body.appendChild(document.createElement("div"));
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(opts.width ?? 1000);
  const tools = {
    mcpOpen: () => false,
    skillsOpen: () => false,
    toggleMcpPanel() {},
    toggleSkillsPanel() {},
    skills: () => opts.skills,
    attention: () => opts.attention,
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
        traceOn={opts.traceOn ?? false}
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
        bindMcpTrigger={() => {}}
        bindSkillsTrigger={() => {}}
        bindMoreTrigger={() => {}}
        bindPanelTrigger={() => {}}
      />
    ),
    host,
  );
  return host;
}

test("wide header shows MCP, skills, replay, and export directly with no More button", () => {
  setLocale("en");
  const host = mount({
    attention: "error",
    width: 1000,
    skills: [{ name: "review", description: "Code review", location: "/tmp/review" }],
  });
  const mcp = host.querySelector<HTMLButtonElement>(`button[aria-label="${t("mcp.title")}"]`);
  const skills = host.querySelector<HTMLButtonElement>(`button[aria-label="${t("skill.title")}"]`);
  const replay = host.querySelector<HTMLButtonElement>(`button[aria-label="${t("trace.replay")}"]`);
  const exp = host.querySelector<HTMLButtonElement>(`button[aria-label="${t("header.export")}"]`);
  const more = host.querySelector<HTMLButtonElement>(`button[aria-label="${t("header.more")}"]`);
  expect(mcp?.querySelector("span.absolute")).not.toBeNull();
  expect(skills).not.toBeNull();
  expect(replay).not.toBeNull();
  expect(exp).not.toBeNull();
  expect(more).toBeNull();
});

test("header labels the replay toggle as close while the trace panel is open", () => {
  setLocale("zh");
  const host = mount({ width: 1000, traceOn: true });
  const closeReplay = host.querySelector<HTMLButtonElement>(`button[aria-label="${t("trace.close")}"]`);
  expect(closeReplay).not.toBeNull();
  expect(closeReplay?.getAttribute("aria-pressed")).toBe("true");
  expect(host.querySelector(`button[aria-label="${t("trace.live")}"]`)).toBeNull();
});

test("compact header folds secondary controls into More and carries the MCP attention mark there", () => {
  setLocale("en");
  const host = mount({
    attention: "error",
    width: 480,
    skills: [{ name: "review", description: "Code review", location: "/tmp/review" }],
  });
  expect(host.querySelector(`button[aria-label="${t("mcp.title")}"]`)).toBeNull();
  expect(host.querySelector(`button[aria-label="${t("skill.title")}"]`)).toBeNull();
  expect(host.querySelector(`button[aria-label="${t("trace.replay")}"]`)).toBeNull();
  expect(host.querySelector(`button[aria-label="${t("header.export")}"]`)).toBeNull();
  const more = host.querySelector<HTMLButtonElement>(`button[aria-label="${t("header.more")}"]`);
  expect(more).not.toBeNull();
  expect(more?.querySelector("span.absolute")).not.toBeNull();
});

test("SkillsPanel filters by query and invokes onSkill when a skill row is clicked", () => {
  setLocale("en");
  const host = document.body.appendChild(document.createElement("div"));
  const picked: string[] = [];
  const tools = {
    skills: () => [
      { name: "review", description: "Code review", location: "/skills/review" },
      { name: "deploy", description: "Release to prod", location: "/skills/deploy" },
    ],
  } as unknown as ReturnType<typeof useMcpTools>;
  dispose = render(
    () => (
      <SkillsPanel
        tools={tools}
        bindPanel={() => {}}
        onSkill={(name) => picked.push(name)}
      />
    ),
    host,
  );
  const input = host.querySelector<HTMLInputElement>(`input[aria-label="${t("skill.search")}"]`)!;
  expect(input).not.toBeNull();
  expect(host.querySelectorAll("li").length).toBe(2);

  input.value = "prod";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  expect(host.querySelectorAll("li").length).toBe(1);

  host.querySelector<HTMLButtonElement>("li button")!.click();
  expect(picked).toEqual(["deploy"]);
});

test("header keeps location context beside the title and separates cost from toolbar actions", () => {
  setLocale("zh");
  const host = mount({ width: 1000 });
  const headingWrap = host.querySelector("h1")!.parentElement!;
  expect(headingWrap.classList.contains("flex-1")).toBe(false);
  expect(headingWrap.classList.contains("shrink")).toBe(true);
});
