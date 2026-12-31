import { onCleanup, onMount, type Accessor, type Setter } from "solid-js";
import { commandForChord } from "./commands";
import { postDiagnosticErrors } from "./diagnostics-api";
import { probeLocalStorage, setErrorReporter } from "./error-log";
import { installExternalLinkHandler } from "./external-open";
import { applyFonts, readFonts } from "./font";
import { installNotifyActions } from "./notify";
import { installQuitListener } from "./quit-confirm";
import { parseHash, type Route } from "./routes";
import { applyPlatform } from "./shell";
import { applyAppearance, readAppearance, readScheme } from "./theme";
import type { WorkspaceCtl } from "./use-workspace";

export interface AppShortcutsDeps {
  ready: Accessor<boolean>;
  paletteOpen: Accessor<boolean>;
  setPaletteOpen: Setter<boolean>;
  setRoute: Setter<Route>;
  setClock: Setter<number>;
  setQuitAsked: Setter<boolean>;
  ws: WorkspaceCtl;
  switcher: {
    switchOpen: Accessor<boolean>;
    setSwitchOpen: Setter<boolean>;
    commitSwitch: () => void;
  };
  setChordHeld: (held: boolean) => void;
}

/**
 * Installs global window listeners (hash navigation, appearance/fonts, quit
 * confirmation, keyboard shortcuts, file drop guard, context menu suppression).
 */
export function useAppShortcuts(deps: AppShortcutsDeps): void {
  const { ready, paletteOpen, setPaletteOpen, setRoute, setClock, setQuitAsked, ws, switcher, setChordHeld } = deps;

  onMount(() => {
    setErrorReporter(postDiagnosticErrors);
    onCleanup(() => setErrorReporter(undefined));
    probeLocalStorage();

    const onHash = () => setRoute(parseHash());
    window.addEventListener("hashchange", onHash);

    let stopQuitListener: (() => void) | undefined;
    void installQuitListener(() => setQuitAsked(true)).then((stop) => {
      stopQuitListener = stop;
    });

    const removeLinkHandler = installExternalLinkHandler();
    void installNotifyActions();
    applyPlatform();
    applyAppearance(readAppearance());
    applyFonts(readFonts());

    const scheme = window.matchMedia("(prefers-color-scheme: light)");
    const onScheme = () => {
      if (readScheme() !== "system") return;
      applyAppearance(readAppearance());
    };
    scheme.addEventListener("change", onScheme);
    const clockTimer = setInterval(() => setClock(Date.now()), 30_000);

    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing) return;
      if (!ready()) return;
      if (switcher.switchOpen() && e.key === "Escape") {
        switcher.setSwitchOpen(false);
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      if (paletteOpen() && e.key === "Escape") {
        setPaletteOpen(false);
        e.preventDefault();
        return;
      }
      const cmd = commandForChord(e);
      if (cmd) {
        e.preventDefault();
        e.stopPropagation();
        if (cmd.id !== "app.palette") setPaletteOpen(false);
        if (cmd.id !== "app.nextSession" && cmd.id !== "app.prevSession") switcher.setSwitchOpen(false);
        setChordHeld(true);
        cmd.run();
        setChordHeld(false);
        return;
      }
      if (e.key !== "Escape") return;
      if (ws.dirOpen()) {
        ws.setDirOpen(false);
        e.preventDefault();
      }
    };

    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key !== "Control" && e.key !== "Meta") return;
      switcher.commitSwitch();
    };
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("keyup", onKeyUp, true);

    const onFileDrag = (e: DragEvent) => {
      if (e.defaultPrevented || !e.dataTransfer?.types.includes("Files")) return;
      e.preventDefault();
      if (e.type === "dragover") e.dataTransfer.dropEffect = "none";
    };
    window.addEventListener("dragover", onFileDrag);
    window.addEventListener("drop", onFileDrag);

    const onContextMenu = (e: MouseEvent) => {
      const el = e.target as HTMLElement | null;
      if (el?.closest?.("input, textarea, select, [contenteditable='true'], [data-native-contextmenu]")) return;
      e.preventDefault();
    };
    window.addEventListener("contextmenu", onContextMenu);

    onCleanup(() => {
      removeLinkHandler();
      scheme.removeEventListener("change", onScheme);
      window.removeEventListener("hashchange", onHash);
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("keyup", onKeyUp, true);
      window.removeEventListener("dragover", onFileDrag);
      window.removeEventListener("drop", onFileDrag);
      window.removeEventListener("contextmenu", onContextMenu);
      clearInterval(clockTimer);
      stopQuitListener?.();
    });
  });
}
