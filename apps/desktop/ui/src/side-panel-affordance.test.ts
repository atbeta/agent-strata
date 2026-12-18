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

  test("tools stays a wide-width button, replay and export live in More", () => {
    const header = headerFile.slice(headerFile.indexOf("<header"), headerFile.indexOf("</header>"));
    expect(headerFile).toContain("downloadExport(");
    expect(header).not.toContain("onClick={exportSession}");
    expect(headerFile).toContain("onSelect={exportSession}");
    expect(headerFile).not.toContain('t("header.newSchedule")');
    expect(headerFile).not.toContain("onCreateSchedule");
    expect(header).not.toContain('aria-label={t("header.export")}');
    // Replay has no header button at any width — it is menu-only.
    expect(header).not.toContain("onClick={props.onToggleTrace}");
    expect(header).toContain("onSelect={props.onToggleTrace}");
    // Tools is a direct button (its panel anchors to it) at wide widths, and
    // joins the menu only when the header is compact.
    expect(header).toContain("onClick={props.tools.toggleTools}");
    expect(header).toContain("onSelect={props.tools.toggleTools}");
    expect(header).toContain("props.opencode && compact()");
    expect(header).toContain("props.terminalAvailable && compact()");
    // The menu is portaled out of the header's container, so width
    // conditionals inside it cannot be container queries — they never match
    // there, and the menu row drew beside the button it duplicates. The
    // measured `compact()` signal is the only source for them.
    expect(headerFile).not.toContain('@min-[720px]:hidden"');
    expect(headerFile).toContain("new ResizeObserver(measure)");
    expect(header.match(/@max-\[720px\]:hidden/g)).toHaveLength(1);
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
});
