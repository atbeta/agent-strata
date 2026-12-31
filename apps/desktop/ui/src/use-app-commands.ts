import { onCleanup } from "solid-js";
import { registerCommand } from "./commands";
import { t } from "./i18n";
import { canCollapseSidebar } from "./shell";

export function registerAppCommands(deps: {
  setPaletteOpen: (updater: (open: boolean) => boolean) => void;
  requestNewSession: () => void;
  toggleSidebar: () => void;
  openFleet: () => void;
  sessionCount: () => number;
  moveSession: (delta: 1 | -1) => void;
}) {
  const { setPaletteOpen } = deps;
  onCleanup(
    registerCommand({
      id: "app.palette",
      title: () => t("palette.title"),
      chord: { key: "p", shift: true },
      listed: false,
      run: () => setPaletteOpen((open) => !open),
    }),
  );
  onCleanup(
    registerCommand({
      id: "app.newSession",
      title: () => t("action.newSession"),
      icon: "plus",
      run: deps.requestNewSession,
    }),
  );
  onCleanup(
    registerCommand({
      id: "app.search",
      // Both Ctrl/Cmd+K and Ctrl/Cmd+Shift+P open the unified command/search list.
      title: () => t("palette.title"),
      icon: "search",
      chord: { key: "k" },
      run: () => setPaletteOpen((open) => !open),
    }),
  );
  onCleanup(
    registerCommand({
      id: "app.sidebar",
      title: () => t("sidebar.toggle"),
      icon: "panel-left",
      enabled: () => canCollapseSidebar(),
      run: deps.toggleSidebar,
    }),
  );
  onCleanup(
    registerCommand({
      id: "app.fleet",
      title: () => t("fleet.nav"),
      icon: "overview",
      run: deps.openFleet,
    }),
  );
  onCleanup(
    registerCommand({
      id: "app.settings",
      title: () => t("settings.title"),
      icon: "gear",
      run: () => {
        location.hash = "/settings";
      },
    }),
  );
  onCleanup(
    registerCommand({
      id: "app.permission",
      title: () => t("settings.permission.title"),
      icon: "shield",
      run: () => {
        location.hash = "/settings/permission";
      },
    }),
  );
  onCleanup(
    registerCommand({
      id: "app.nextSession",
      title: () => t("switcher.next"),
      icon: "arrow-right",
      chord: { key: "Tab", repeat: true },
      enabled: () => deps.sessionCount() >= 2,
      run: () => deps.moveSession(1),
    }),
  );
  onCleanup(
    registerCommand({
      id: "app.prevSession",
      title: () => t("switcher.prev"),
      icon: "arrow-left",
      chord: { key: "Tab", shift: true, repeat: true },
      enabled: () => deps.sessionCount() >= 2,
      run: () => deps.moveSession(-1),
    }),
  );
}
