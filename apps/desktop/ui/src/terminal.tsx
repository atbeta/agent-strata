import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { createEffect, createSignal, For, onCleanup, onMount, Show } from "solid-js";
import "@xterm/xterm/css/xterm.css";
import {
  closeTerminal,
  setTerminalMode,
  listTerminals,
  openTerminal,
  resizeTerminal,
  streamUrlFor,
  terminalSocket,
  type PtySession,
  type PtyShell,
} from "./api";
import {
  markShellWarned,
  readTerminalShell,
  readWarnedShell,
  resolveShell,
  shellChoices,
  shouldWarnFallback,
} from "./terminal-shell";
import { terminalFontSize } from "./font";
import { t } from "./i18n";
import { osPlatform } from "./shell";
import { Icon } from "./icons";
import { Tip } from "@/tip";
import { explain, fadeSignal } from "./errors";
import { createRequestOwner } from "./request-owner";
import { EmptyState } from "@/components/ui/empty-state";

const DOCK_HEIGHT_KEY = "strata.terminal-dock-height";
const DEFAULT_DOCK_HEIGHT = 256;
const MIN_DOCK_HEIGHT = 140;
const MAX_DOCK_HEIGHT = 560;
const RESIZE_DEBOUNCE_MS = 80;
const MAX_WS_RECONNECTS = 4;

function clampDockHeight(px: number): number {
  return Math.round(Math.min(MAX_DOCK_HEIGHT, Math.max(MIN_DOCK_HEIGHT, px)));
}

function readDockHeight(): number {
  try {
    const raw = Number(localStorage.getItem(DOCK_HEIGHT_KEY));
    return Number.isFinite(raw) && raw > 0 ? clampDockHeight(raw) : DEFAULT_DOCK_HEIGHT;
  } catch {
    return DEFAULT_DOCK_HEIGHT;
  }
}

function writeDockHeight(px: number): void {
  try {
    localStorage.setItem(DOCK_HEIGHT_KEY, String(clampDockHeight(px)));
  } catch {
    // Private storage mode still gets a working default height.
  }
}

export function TerminalPane(props: { sessionId: string; onEmpty?: () => void; layout?: "dock" | "panel" }) {
  const [tabs, setTabs] = createSignal<PtySession[]>([]);
  const [active, setActive] = createSignal<string | undefined>();
  const [shells, setShells] = createSignal<PtyShell[]>([]);
  const [err, setErr] = fadeSignal("");
  const [notice, setNotice] = fadeSignal("");
  const [hostEl, setHostEl] = createSignal<HTMLDivElement | undefined>();
  const [dockHeight, setDockHeight] = createSignal(readDockHeight());
  let activeTerm: Terminal | undefined;
  let opening = false;
  let pendingRefresh = false;
  const requests = createRequestOwner();
  const sockets = createRequestOwner();
  onCleanup(() => {
    requests.invalidate();
    sockets.invalidate();
  });

  const fail = (e: unknown) => setErr(explain(e, "error.terminal"));

  const load = async (sessionId: string) => {
    const token = requests.begin(sessionId);
    try {
      const listed = await listTerminals(sessionId);
      if (!requests.isCurrent(token)) return undefined;
      setTabs(listed.sessions);
      setShells(listed.shells ?? []);
      applyFallback(listed.shells ?? []);
      return listed.sessions;
    } catch (e) {
      if (requests.isCurrent(token)) fail(e);
      return undefined;
    }
  };

  const syncTabs = (sessionId: string) => {
    void listTerminals(sessionId)
      .then((listed) => {
        if (sessionId !== props.sessionId) return;
        setTabs(listed.sessions);
        setShells(listed.shells ?? []);
        if (listed.sessions.some((row) => row.id === active())) return;
        setActive(listed.sessions[0]?.id);
      })
      .catch(() => {});
  };

  /**
   * The lowest free number among our own tab names. Backend-assigned titles
   * (random suffixes) and externally created shells keep theirs — the number
   * only answers "which tab is this" for the ones the pane itself made.
   */
  const nextTitle = () => {
    let n = 1;
    const titles = new Set(tabs().map((row) => row.title));
    while (titles.has(t("terminal.tab", { n }))) n++;
    return t("terminal.tab", { n });
  };

  /**
   * The standing preference, checked against what this backend will actually
   * run. A preference that has quietly stopped applying is the one case worth a
   * word: say it once, then stay out of the way. The terminal still opens.
   */
  const applyFallback = (available: readonly PtyShell[]) => {
    const stored = readTerminalShell();
    if (!resolveShell(stored, available).fellBack) return;
    if (!shouldWarnFallback(stored, readWarnedShell())) return;
    markShellWarned(stored);
    setNotice(t("terminal.shellFallback", { name: stored }));
  };

  /** What a plain "+" press should use. */
  const defaultShell = () => resolveShell(readTerminalShell(), shells()).shell;

  const create = async (shell?: string) => {
    if (opening) return;
    const sessionId = props.sessionId;
    const token = requests.begin(sessionId);
    opening = true;
    pendingRefresh = false;
    setErr("");
    try {
      const created = await openTerminal(sessionId, { title: nextTitle(), shell });
      if (!requests.isCurrent(token)) return;
      setTabs((rows) => [...rows.filter((row) => row.id !== created.id), created]);
      setActive(created.id);
    } catch (e) {
      if (requests.isCurrent(token)) setErr(explain(e, "terminal.failed"));
    } finally {
      if (requests.isCurrent(token)) {
        opening = false;
        if (pendingRefresh) {
          pendingRefresh = false;
          syncTabs(sessionId);
        }
      }
    }
  };

  const close = async (id: string) => {
    const sessionId = props.sessionId;
    const token = requests.begin(sessionId);
    opening = false;
    setErr("");
    const next = tabs().filter((row) => row.id !== id);
    setTabs(next);
    if (active() === id) setActive(next[0]?.id);
    // Nothing left to show — an empty shell pane is chrome without content,
    // so the panel folds itself away rather than waiting for a new tab.
    if (next.length === 0) props.onEmpty?.();
    try {
      await closeTerminal(sessionId, id);
    } catch (e) {
      if (requests.isCurrent(token)) fail(e);
    }
  };

  const toggleMode = async (id: string, mode: PtySession["mode"]) => {
    const sessionId = props.sessionId;
    const token = requests.begin(sessionId);
    setErr("");
    const next = mode === "shared" ? "user" : "shared";
    try {
      const updated = await setTerminalMode(sessionId, id, next);
      if (!requests.isCurrent(token)) return;
      setTabs((rows) => rows.map((row) => row.id === id ? updated : row));
    } catch (e) {
      if (requests.isCurrent(token)) fail(e);
    }
  };

  const clearActive = () => {
    activeTerm?.clear?.();
    activeTerm?.focus?.();
  };

  const startDockResize = (e: PointerEvent & { currentTarget: HTMLDivElement }) => {
    e.preventDefault();
    const handle = e.currentTarget;
    const startY = e.clientY;
    const initial = dockHeight();
    handle.setPointerCapture(e.pointerId);
    const move = (ev: PointerEvent) => {
      setDockHeight(clampDockHeight(initial + (startY - ev.clientY)));
    };
    const done = () => {
      handle.removeEventListener("pointermove", move);
      handle.removeEventListener("pointerup", done);
      handle.removeEventListener("pointercancel", done);
      writeDockHeight(dockHeight());
    };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", done);
    handle.addEventListener("pointercancel", done);
  };

  createEffect(() => {
    const session = props.sessionId;
    requests.invalidate();
    sockets.invalidate();
    opening = false;
    pendingRefresh = false;
    setErr("");
    void load(session).then((rows) => {
      if (!rows || session !== props.sessionId) return;
      const current = rows.find((row) => row.id === active());
      if (current) return;
      if (rows[0]) setActive(rows[0].id);
      // The rail tab is a place to look, not a request for a shell. Creating
      // one on arrival would make "a terminal is open" true of every glance,
      // and the composer capsule would then stay on. The dock toggle is that
      // request, so only it starts a shell when the list is empty.
      else if (props.layout !== "panel") void create(defaultShell());
    });
  });

  createEffect(() => {
    const session = props.sessionId;
    let source: EventSource | undefined;
    let closed = false;
    let opened = false;
    void streamUrlFor(`/plugins/terminal/events?session=${encodeURIComponent(session)}`).then((url) => {
      if (closed) return;
      source = new EventSource(url);
      source.onopen = () => {
        if (closed) return;
        if (opened) syncTabs(session);
        opened = true;
      };
      source.onmessage = (event) => {
        if (closed) return;
        let data: { type?: string } | undefined;
        try {
          data = JSON.parse(String(event.data)) as { type?: string };
        } catch {
          return;
        }
        if (data.type !== "terminal.changed") return;
        if (opening) {
          pendingRefresh = true;
          return;
        }
        syncTabs(session);
      };
    }).catch(() => {});
    onCleanup(() => {
      closed = true;
      source?.close();
    });
  });

  createEffect(() => {
    const id = active();
    const el = hostEl();
    if (!id || !el) return;
    const sessionId = props.sessionId;
    const token = sockets.begin(sessionId);
    const term = new Terminal({
      cursorBlink: true,
      fontFamily: termFont(),
      fontSize: contentSize(),
      theme: termTheme(),
      scrollback: 2000,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(el);
    fit.fit();
    term.focus?.();
    activeTerm = term;
    // Cmd+K clears the screen on macOS only; on Windows metaKey is the Win key.
    term.attachCustomKeyEventHandler?.((ev) => {
      if (
        osPlatform() === "macos" &&
        ev.type === "keydown" &&
        ev.metaKey &&
        !ev.ctrlKey &&
        !ev.shiftKey &&
        !ev.altKey &&
        ev.key.toLowerCase() === "k"
      ) {
        term.clear?.();
        return false;
      }
      return true;
    });
    // The socket's address carries the token the service expects, and a
    // WebSocket cannot carry a header — so the address is only known once the
    // shell has handed the token over.
    let ws: WebSocket | undefined;
    let wsClosed = false;
    let fitted = false;
    let reconnects = 0;
    let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
    let resizeTimer: ReturnType<typeof setTimeout> | undefined;
    const socketCurrent = () => !wsClosed && sockets.isCurrent(token);
    const applySize = () => {
      if (!socketCurrent()) return;
      fit.fit();
      if (term.cols < 1 || term.rows < 1) return;
      void resizeTerminal(sessionId, id, term.rows, term.cols).catch(() => {});
    };
    const scheduleResize = () => {
      if (!fitted) return;
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(applySize, RESIZE_DEBOUNCE_MS);
    };
    term.onData((data) => {
      if (socketCurrent() && ws && ws.readyState === WebSocket.OPEN) ws.send(data);
    });
    const connectSocket = (isReconnect: boolean) => {
      void terminalSocket(sessionId, id).then((url) => {
        if (!socketCurrent()) return;
        const socket = new WebSocket(url);
        ws = socket;
        socket.binaryType = "arraybuffer";
        socket.onopen = () => {
          if (!socketCurrent()) return;
          reconnects = 0;
          // Fresh server replay follows open; reset first on reconnect so the
          // ring buffer is not appended on top of what is already on screen.
          if (isReconnect) term.reset?.();
          fitted = true;
          applySize();
        };
        socket.onmessage = (ev) => {
          if (!socketCurrent()) return;
          if (typeof ev.data === "string") term.write(ev.data);
          else term.write(new Uint8Array(ev.data as ArrayBuffer));
        };
        socket.onclose = () => {
          if (!socketCurrent()) return;
          const row = tabs().find((item) => item.id === id);
          if (row?.status === "exited") {
            term.write(`\r\n${t("terminal.exited")}\r\n`);
            return;
          }
          if (reconnects < MAX_WS_RECONNECTS) {
            reconnects += 1;
            const delay = 400 * 2 ** (reconnects - 1);
            reconnectTimer = setTimeout(() => {
              if (!socketCurrent()) return;
              const latest = tabs().find((item) => item.id === id);
              if (latest?.status === "exited") {
                term.write(`\r\n${t("terminal.exited")}\r\n`);
                return;
              }
              connectSocket(true);
            }, delay);
            return;
          }
          term.write(`\r\n${t("terminal.closed")}\r\n`);
        };
      }).catch((e) => {
        if (socketCurrent()) fail(e);
      });
    };
    connectSocket(false);
    const observer = new ResizeObserver(scheduleResize);
    observer.observe(el);
    // Bundled webfonts (OpenMono + OpenMono Nerd PUA glyphs) may resolve after
    // xterm's initial canvas paint; flush the atlas and refit once ready.
    if (typeof document !== "undefined" && "fonts" in document && document.fonts) {
      const px = contentSize();
      void Promise.allSettled([
        document.fonts.load(`${px}px "OpenMono"`),
        document.fonts.load(`${px}px "OpenMono Nerd"`, "\uE0B0"),
      ]).then(() => {
        if (!socketCurrent()) return;
        term.clearTextureAtlas?.();
        if (fitted) applySize();
        else fit.fit();
      });
    }
    const onFonts = () => {
      term.options.fontFamily = termFont();
      term.options.fontSize = contentSize();
      term.clearTextureAtlas?.();
      if (fitted) applySize();
    };
    // The terminal palette is read from the document's tokens, and xterm keeps
    // its colours in the renderer rather than in CSS. A scheme or theme change
    // therefore has to hand it a new palette.
    const onAppearance = () => {
      term.options.theme = termTheme();
    };
    window.addEventListener("strata-fonts", onFonts);
    window.addEventListener("strata-appearance", onAppearance);
    onCleanup(() => {
      sockets.invalidate();
      clearTimeout(reconnectTimer);
      clearTimeout(resizeTimer);
      window.removeEventListener("strata-fonts", onFonts);
      window.removeEventListener("strata-appearance", onAppearance);
      observer.disconnect();
      wsClosed = true;
      if (ws) {
        ws.onclose = null;
        ws.close();
      }
      if (activeTerm === term) activeTerm = undefined;
      term.dispose();
    });
  });

  return (
    <div
      class={`relative flex min-h-0 flex-col border-border bg-background ${
        props.layout === "panel" ? "flex-1" : "shrink-0 border-t"
      }`}
      style={props.layout === "panel" ? undefined : { height: `${dockHeight()}px` }}
    >
      <Show when={props.layout !== "panel"}>
        <div
          role="separator"
          aria-orientation="horizontal"
          aria-label={t("terminal.resize")}
          class="absolute inset-x-0 -top-1 z-10 h-2 cursor-row-resize"
          onPointerDown={startDockResize}
        />
      </Show>
      <Show when={props.layout !== "panel" || tabs().length > 0}>
        <div
          class={`flex h-8 shrink-0 items-center gap-1 border-b px-2 ${
            props.layout === "panel" ? "border-border/50 bg-muted/20" : "border-border"
          }`}
        >
          <div class="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
            <For each={tabs()}>
              {(tab) => {
                const exited = () => tab.status === "exited";
                const exitLabel = () =>
                  tab.exit_code !== null && tab.exit_code !== undefined
                    ? t("terminal.exitedCode", { code: tab.exit_code })
                    : t("terminal.exited");
                return (
                  <div
                    data-terminal-status={tab.status}
                    class={`flex max-w-44 shrink-0 items-center rounded-md ${
                      active() === tab.id ? "bg-secondary text-foreground" : "text-muted-foreground"
                    } ${exited() ? "opacity-65" : ""}`}
                  >
                    <Tip label={t(tab.mode === "shared" ? "terminal.mode.sharedHint" : "terminal.mode.userHint")}>
                      <Button
                        type="button"
                        variant="icon"
                        size="icon-2xs"
                        data-terminal-mode={tab.mode}
                        aria-label={t(tab.mode === "shared" ? "terminal.mode.sharedHint" : "terminal.mode.userHint")}
                        onClick={() => void toggleMode(tab.id, tab.mode)}
                      >
                        <Icon name={tab.mode === "shared" ? "bot" : "bot-off"} class="h-3.5 w-3.5" />
                      </Button>
                    </Tip>
                    <Button
                      type="button"
                      variant="quiet"
                      size="xs"
                      class="min-w-0 flex-1 gap-1 px-1 text-xs"
                      onClick={() => setActive(tab.id)}
                    >
                      <Show when={exited()}>
                        <Tip label={exitLabel()}>
                          <span
                            aria-label={exitLabel()}
                            class="size-1.5 shrink-0 rounded-full bg-muted-foreground/60"
                          />
                        </Tip>
                      </Show>
                      <TerminalTitle text={tab.title} />
                    </Button>
                    <Tip label={t("terminal.close")}>
                      <Button
                        type="button"
                        variant="icon"
                        size="icon-xs"
                        aria-label={t("terminal.close")}
                        onClick={() => void close(tab.id)}
                      >
                        <Icon name="x" />
                      </Button>
                    </Tip>
                  </div>
                );
              }}
            </For>
            <DropdownMenu>
              <Tip label={t("terminal.new")}>
                <DropdownMenuTrigger
                  variant="icon"
                  size="icon-xs"
                  class="shrink-0"
                  aria-label={t("terminal.new")}
                >
                  <Icon name="plus" />
                </DropdownMenuTrigger>
              </Tip>
              <DropdownMenuContent>
                <DropdownMenuItem onSelect={() => void create(defaultShell())}>
                  {defaultShell()
                    ? t("terminal.shellDefault", { name: defaultShell()! })
                    : t("terminal.shellBackend")}
                </DropdownMenuItem>
                <Show when={shellChoices(shells()).length > 0}>
                  <DropdownMenuSeparator />
                  <For each={shellChoices(shells())}>
                    {(shell) => (
                      <DropdownMenuItem
                        class="font-mono text-xs"
                        onSelect={() => void create(shell.name)}
                      >
                        {shell.name}
                      </DropdownMenuItem>
                    )}
                  </For>
                </Show>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
          <Show when={err()}>
            <p class="max-w-48 shrink-0 truncate px-1 text-2xs text-destructive">{err()}</p>
          </Show>
          <Show when={active()}>
            <Tip label={t("terminal.clear")}>
              <Button
                type="button"
                variant="icon"
                size="icon-xs"
                class="shrink-0"
                aria-label={t("terminal.clear")}
                onClick={clearActive}
              >
                <Icon name="eraser" />
              </Button>
            </Tip>
          </Show>
        </div>
      </Show>
      <Show when={notice()}>
        <div class="flex shrink-0 items-center gap-2 border-b border-border px-2 py-1">
          <p class="min-w-0 flex-1 truncate text-2xs text-muted-foreground">{notice()}</p>
          <Tip label={t("terminal.shellDismiss")}>
            <Button
              type="button"
              variant="icon"
              size="icon-2xs"
              class="shrink-0"
              aria-label={t("terminal.shellDismiss")}
              onClick={() => setNotice("")}
            >
              <Icon name="x" />
            </Button>
          </Tip>
        </div>
      </Show>
      <Show
        when={props.layout === "panel" && tabs().length === 0}
        fallback={<TerminalHost onMountEl={setHostEl} />}
      >
        <EmptyState
          icon="terminal"
          class="flex-1"
          title={t("terminal.empty")}
          description={err() || undefined}
          tone={err() ? "danger" : undefined}
          action={
            <div class="flex items-center gap-1">
              <Button type="button" variant="outline" size="sm" onClick={() => void create(defaultShell())}>
                <Icon name="plus" class="size-3.5" />
                {t("terminal.new")}
              </Button>
              <Show when={shellChoices(shells()).length > 0}>
                <DropdownMenu placement="bottom-end">
                  <DropdownMenuTrigger
                    variant="outline"
                    size="icon-sm"
                    aria-label={t("terminal.new")}
                  >
                    <Icon name="chevron" class="size-3.5" />
                  </DropdownMenuTrigger>
                  <DropdownMenuContent>
                    <DropdownMenuItem onSelect={() => void create(defaultShell())}>
                      {defaultShell()
                        ? t("terminal.shellDefault", { name: defaultShell()! })
                        : t("terminal.shellBackend")}
                    </DropdownMenuItem>
                    <DropdownMenuSeparator />
                    <For each={shellChoices(shells())}>
                      {(shell) => (
                        <DropdownMenuItem
                          class="font-mono text-xs"
                          onSelect={() => void create(shell.name)}
                        >
                          {shell.name}
                        </DropdownMenuItem>
                      )}
                    </For>
                  </DropdownMenuContent>
                </DropdownMenu>
              </Show>
            </div>
          }
        />
      </Show>
    </div>
  );
}

/**
 * Keeps the xterm container ref reactive across EmptyState <-> terminal mounts
 * so closing the last tab in panel layout and creating another never opens
 * xterm onto a detached DOM node.
 */
function TerminalHost(props: { onMountEl: (el: HTMLDivElement | undefined) => void }) {
  onCleanup(() => props.onMountEl(undefined));
  return <div ref={(el) => props.onMountEl(el)} class="min-h-0 flex-1 px-1 py-1" />;
}

function TerminalTitle(props: { text: string }) {
  let el: HTMLSpanElement | undefined;
  const [cut, setCut] = createSignal(false);
  onMount(() => {
    const measure = () => {
      if (el) setCut(el.scrollWidth > el.clientWidth + 1);
    };
    measure();
    const observer = new ResizeObserver(measure);
    if (el) observer.observe(el);
    onCleanup(() => observer.disconnect());
  });
  return (
    <Tip label={props.text} disabled={!cut()} class="min-w-0 flex-1">
      <span ref={el} data-terminal-title={props.text} class="block w-full truncate text-left">
        {props.text}
      </span>
    </Tip>
  );
}

function termFont(): string {
  const css = getComputedStyle(document.documentElement);
  const terminal = css.getPropertyValue("--font-terminal").trim();
  const mono = css.getPropertyValue("--font-mono").trim();
  return terminal || mono || "ui-monospace, monospace";
}

function contentSize(): number {
  return terminalFontSize(document.documentElement.dataset.contentSize);
}

const ANSI_DARK = {
  black: "#1e2129",
  red: "#f0757d",
  green: "#45c486",
  yellow: "#e5a94c",
  blue: "#82a2f2",
  magenta: "#bf9df2",
  cyan: "#4ec2d6",
  white: "#d5d9e2",
  brightBlack: "#6c7385",
  brightRed: "#f5949a",
  brightGreen: "#6cd4a0",
  brightYellow: "#f0c274",
  brightBlue: "#a3bbf7",
  brightMagenta: "#d2b8f7",
  brightCyan: "#73d2e2",
  brightWhite: "#f2f4f8",
};

const ANSI_LIGHT = {
  black: "#24292f",
  red: "#c93842",
  green: "#1f7a4c",
  yellow: "#9a6700",
  blue: "#2563eb",
  magenta: "#7c3aed",
  cyan: "#0e7490",
  white: "#6e7781",
  brightBlack: "#57606a",
  brightRed: "#dc2626",
  brightGreen: "#15803d",
  brightYellow: "#b45309",
  brightBlue: "#1d4ed8",
  brightMagenta: "#6d28d9",
  brightCyan: "#0891b2",
  brightWhite: "#1f2328",
};

function termTheme() {
  const light = document.documentElement.dataset.scheme === "light";
  const css = getComputedStyle(document.documentElement);
  const pick = (name: string, fallback: string) => css.getPropertyValue(name).trim() || fallback;
  return {
    ...(light ? ANSI_LIGHT : ANSI_DARK),
    background: pick("--background", light ? "#ffffff" : "#121318"),
    foreground: pick("--foreground", light ? "#1f2328" : "#e8eaf0"),
    cursor: pick("--foreground", light ? "#1f2328" : "#e8eaf0"),
    selectionBackground: pick("--muted", light ? "#dbe4f0" : "#2d3340"),
  };
}
