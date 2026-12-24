import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const read = (file: string) => readFileSync(join(import.meta.dir, file), "utf8");

/**
 * The session panel opened from a 24px strip on the right edge.
 *
 * That strip was permanently on screen and said one thing: something optional
 * existed on the other side of it. It held the visual weight of the 288px panel
 * it stood for, to advertise 288px — and a reader watching the edge saw a hard
 * edge become a panel rather than a panel arrive, because it was a `<Show>`
 * between two different elements and nothing about it could be transitioned.
 *
 * It is a button in the header row now, where the reader's eye already is, and
 * the reading column got the 24 pixels back. Replay and export live in the
 * header's More menu; terminal and tools keep wide-width buttons and join the
 * menu only when the header is compact.
 */
describe("the side panel is opened from the header, not from a strip on the edge", () => {
  const detail = read("session-detail.tsx");
  const headerFile = read("session-header.tsx");
  const rail = read("session-rail.tsx");

  test("there is no collapsed strip left to find", () => {
    // The rail renders only when open. Nothing stands in for it when it does not.
    const open = rail.slice(rail.indexOf("return ("));
    expect(open).not.toContain("w-6 shrink-0");
    expect(open).not.toContain('class="h-full w-6');
    expect(open).not.toContain("flex-col justify-start");
    // And the rail no longer takes an opener, because it has no collapsed form.
    expect(rail).not.toContain("onOpen: () => void;");
    expect(rail).not.toContain("props.onOpen");
  });

  test("the header row carries the switch, last, next to the other session controls", () => {
    // In the row, so it reads as one of the session's own controls and sits
    // where the reader's eye already is.
    expect(detail).toContain("onTogglePanel={togglePanel}");
    const at = headerFile.indexOf("onClick={props.onTogglePanel}");
    expect(at).toBeGreaterThan(-1);
    // It is the row's last control.
    expect(headerFile.slice(at)).not.toContain("<PanelToggle");
    // Lit state and aria follow actual visibility: trace can borrow the edge
    // without leaving a pressed button that claims the rail is still visible.
    expect(headerFile.slice(at - 400, at)).toContain("pressed={props.panelVisible}");
    expect(headerFile).toContain("on={props.panelVisible}");
    expect(detail).toContain("panelVisible={panelVisible()}");
    expect(detail).toContain("const panelVisible = () => panelOpen() && !traceBlock();");
    // The mark says which side of the window this is: the fold button on the
    // other side draws the same way.
    expect(headerFile).toContain('<Icon name="panel-right" />');
  });

  test("secondary controls stay direct when space allows and fold into More only when compact", () => {
    const header = headerFile.slice(headerFile.indexOf("<header"), headerFile.indexOf("</header>"));
    expect(headerFile).toContain("downloadExport(");
    expect(header).toContain("onClick={exportSession}");
    expect(header).toContain("onSelect={exportSession}");
    expect(headerFile).not.toContain('t("header.newSchedule")');
    expect(headerFile).not.toContain("onCreateSchedule");
    expect(header).toContain("onClick={props.onToggleTrace}");
    expect(header).toContain("onSelect={props.onToggleTrace}");
    // MCP and skills are separate triggers at wide widths and fold into More
    // together with terminal, replay, and export when compact.
    expect(header).toContain("onClick={props.tools.toggleMcpPanel}");
    expect(header).toContain("onSelect={props.tools.toggleMcpPanel}");
    expect(header).toContain("onClick={props.tools.toggleSkillsPanel}");
    expect(header).toContain("onSelect={props.tools.toggleSkillsPanel}");
    expect(header).toContain("<Show when={!compact()}>");
    expect(header).toContain("<Show when={compact()}>");
    // The menu is portaled out of the header's container, so width
    // conditionals use the measured `compact()` signal rather than container
    // queries that never match inside the portal.
    expect(headerFile).toContain("new ResizeObserver(measure)");
    expect(header).toContain("header.more");
    expect(header).toContain("<DropdownMenu");
  });

  test("the panel still opens from the command palette and the keyboard", () => {
    // The strip was never the only way, and moving the button must not have
    // cost the other two.
    expect(detail).toContain('id: "session.panel"');
    expect(detail).toContain("run: () => togglePanel()");
  });

  test("plugin panels join the palette as ordinary session commands", () => {
    // The registry is asynchronous, so registration follows its signal and
    // removes the previous commands before applying a changed set. Opening
    // still goes through the session's own panel action, including trace and
    // persistence; the palette needs no plugin-specific result kind.
    expect(detail).toContain("for (const panel of pluginPanelTabs())");
    expect(detail).toContain("id: `session.pluginPanel.${panel.panel.plugin}`");
    expect(detail).toContain("title: () => panel.label");
    expect(detail).toContain("enabled: () => opencode() && isPluginPanelTab(panel.id)");
    expect(detail).toContain("run: () => openPanel(panel.id)");
    expect(detail).toContain("onCleanup(registerCommand(command))");
    expect(read("palette.tsx")).not.toContain("pluginPanelTabs");
  });

  test("the close button inside the open panel is still there", () => {
    expect(rail).toContain('aria-label={t("panel.hide")}');
    expect(rail).toContain("onClick={props.onClose}");
  });

  test("bottom terminal dock and rail terminal panel are mutually exclusive", () => {
    expect(detail).toContain('if (next && panelOpen() && !traceBlock() && panelTab() === "plugin:terminal")');
    expect(detail).toContain('if (target === "plugin:terminal") setTerminalOn(false);');
    expect(detail).toContain('if (tab === "plugin:terminal" && panelVisible()) setTerminalOn(false);');
    expect(detail).toContain("terminalOn() && terminalEnabled() && !panelShowsTerminal()");
  });
});
