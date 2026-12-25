import { afterEach, expect, test, vi } from "vitest";
import { render } from "solid-js/web";
import { setLocale } from "./i18n";
import { closeTerminal, listTerminals, openTerminal, setTerminalMode } from "./api";
import { TerminalPane } from "./terminal";

const openedContainers: HTMLElement[] = [];
const clearedCalls = { count: 0 };
const lastTheme: { value?: Record<string, unknown> } = {};
let lastKeyHandler: ((ev: KeyboardEvent) => boolean) | undefined;

vi.mock("@xterm/xterm", () => ({
  Terminal: class {
    cols = 80;
    rows = 24;
    options: Record<string, unknown>;
    constructor(opts: Record<string, unknown> = {}) {
      this.options = opts;
      lastTheme.value = opts.theme as Record<string, unknown> | undefined;
    }
    loadAddon() {}
    open(el: HTMLElement) {
      openedContainers.push(el);
    }
    focus() {}
    clear() {
      clearedCalls.count += 1;
    }
    reset() {}
    clearTextureAtlas() {}
    attachCustomKeyEventHandler(handler: (ev: KeyboardEvent) => boolean) {
      lastKeyHandler = handler;
    }
    write() {}
    onData() {}
    dispose() {}
  },
}));

vi.mock("@xterm/addon-fit", () => ({
  FitAddon: class {
    fit() {}
  },
}));

vi.mock("./api", () => ({
  listTerminals: vi.fn(async () => ({
    shells: [],
    sessions: [
      { id: "shared", title: "构建", command: "", cwd: "", status: "running", mode: "shared" },
      { id: "user", title: "本地", command: "", cwd: "", status: "running", mode: "user" },
    ],
  })),
  openTerminal: vi.fn(),
  closeTerminal: vi.fn(),
  setTerminalMode: vi.fn(),
  resizeTerminal: vi.fn(),
  streamUrlFor: () => new Promise<string>(() => {}),
  terminalSocket: () => new Promise<string>(() => {}),
}));

let dispose: (() => void) | undefined;
let host: HTMLDivElement | undefined;

afterEach(() => {
  dispose?.();
  dispose = undefined;
  host?.remove();
  host = undefined;
  openedContainers.length = 0;
  clearedCalls.count = 0;
  lastTheme.value = undefined;
  lastKeyHandler = undefined;
  delete document.documentElement.dataset.scheme;
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

test("terminal tabs have compact mode icons, sharing toggles, and cut-title tips", async () => {
  setLocale("zh");
  const observers: (() => void)[] = [];
  vi.stubGlobal("ResizeObserver", class {
    constructor(measure: () => void) {
      observers.push(measure);
    }
    observe() {}
    disconnect() {}
  });
  vi.mocked(setTerminalMode).mockImplementation(async (_session, id, mode) => ({
    id, title: "本地", command: "", cwd: "", status: "running", mode,
  }));
  host = document.createElement("div");
  document.body.append(host);
  dispose = render(() => <TerminalPane sessionId="opencode:s" />, host);

  await vi.waitFor(() => {
    expect(host?.querySelector('[data-terminal-mode="shared"] svg')).not.toBeNull();
    expect(host?.querySelector('[data-terminal-mode="user"] svg')).not.toBeNull();
  });
  const mode = host?.querySelector('[data-terminal-mode="user"]');
  expect(mode?.textContent).toBe("");
  expect(mode?.getAttribute("aria-label")).toContain("仅自己可见");
  expect(mode?.className).toContain("size-[var(--control-icon-xs)]");
  expect(mode?.querySelector("svg")?.getAttribute("class")).toContain("h-3.5");
  expect(host?.querySelector('[data-terminal-mode="shared"]')?.getAttribute("aria-label")).toContain("智能体可查看并操作终端");

  mode?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  await vi.waitFor(() => {
    expect(setTerminalMode).toHaveBeenCalledWith("opencode:s", "user", "shared");
    expect(host?.querySelector('[data-terminal-mode="user"]')).toBeNull();
  });

  const title = host?.querySelector('[data-terminal-title="本地"]') as HTMLElement;
  Object.defineProperties(title, {
    scrollWidth: { value: 200 },
    clientWidth: { value: 60 },
  });
  for (const measure of observers) measure();
  title.parentElement?.dispatchEvent(new MouseEvent("mouseenter"));
  await vi.waitFor(() => {
    expect(document.body.querySelector('[role="tooltip"]')?.textContent).toBe("本地");
  });
});

test("opening the rail tab does not start a terminal", async () => {
  setLocale("zh");
  vi.mocked(listTerminals).mockResolvedValue({ shells: [], sessions: [] });
  host = document.createElement("div");
  document.body.append(host);
  dispose = render(() => <TerminalPane sessionId="opencode:s" layout="panel" />, host);

  await vi.waitFor(() => {
    expect(host?.textContent).toContain("暂无终端");
  });
  expect(openTerminal).not.toHaveBeenCalled();
  // No lonely top "+" bar while empty; creation lives in the empty state itself.
  expect(host.querySelector('button[aria-label="新建终端"]')).toBeNull();
});

test("panel empty -> create -> close all -> create again mounts xterm on a connected container", async () => {
  setLocale("zh");
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    disconnect() {}
  });
  vi.mocked(listTerminals).mockResolvedValue({ shells: [], sessions: [] });
  vi.mocked(closeTerminal).mockResolvedValue(undefined);
  let seq = 0;
  vi.mocked(openTerminal).mockImplementation(async () => {
    seq += 1;
    return { id: `pty_${seq}`, title: `终端 ${seq}`, command: "/bin/zsh", cwd: "/tmp", status: "running", mode: "user" };
  });

  host = document.createElement("div");
  document.body.append(host);
  dispose = render(() => <TerminalPane sessionId="opencode:s" layout="panel" />, host);

  await vi.waitFor(() => {
    expect(host?.textContent).toContain("暂无终端");
  });

  // First creation from EmptyState
  const firstBtn = Array.from(host.querySelectorAll("button")).find((b) => b.textContent?.includes("新建终端"));
  firstBtn?.click();
  await vi.waitFor(() => {
    expect(openedContainers).toHaveLength(1);
  });
  expect(openedContainers[0]!.isConnected).toBe(true);
  // Once a terminal exists, the tab bar appears with "+" right after the last tab and clear at the right end.
  const barButtons = Array.from(host.querySelectorAll("button"));
  const labels = barButtons.map((b) => b.getAttribute("aria-label"));
  expect(labels.indexOf("新建终端")).toBe(labels.indexOf("关闭终端") + 1);
  expect(labels.at(-1)).toBe("清空屏幕");

  // Close the only tab -> returns to EmptyState and unmounts old host container
  const closeBtn = host.querySelector('button[aria-label="关闭终端"]') as HTMLButtonElement | null;
  closeBtn?.click();
  await vi.waitFor(() => {
    expect(host?.textContent).toContain("暂无终端");
  });
  expect(openedContainers[0]!.isConnected).toBe(false);
  expect(host.querySelector('button[aria-label="新建终端"]')).toBeNull();

  // Second creation must open on the newly mounted, connected DOM element
  const secondBtn = Array.from(host.querySelectorAll("button")).find((b) => b.textContent?.includes("新建终端"));
  secondBtn?.click();
  await vi.waitFor(() => {
    expect(openedContainers).toHaveLength(2);
  });
  expect(openedContainers[1]!.isConnected).toBe(true);
  expect(openedContainers[1]).not.toBe(openedContainers[0]);
});

test("exited tabs show exited status, clear button clears xterm, and light theme applies readable ANSI palette", async () => {
  setLocale("zh");
  document.documentElement.dataset.scheme = "light";
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    disconnect() {}
  });
  vi.mocked(listTerminals).mockResolvedValue({
    shells: [],
    sessions: [
      { id: "done", title: "已完成", command: "", cwd: "", status: "exited", exit_code: 0, mode: "user" },
    ],
  });

  host = document.createElement("div");
  document.body.append(host);
  dispose = render(() => <TerminalPane sessionId="opencode:s" />, host);

  await vi.waitFor(() => {
    expect(host?.querySelector('[data-terminal-status="exited"]')).not.toBeNull();
  });
  expect(host.querySelector('[aria-label="已退出（0）"]')).not.toBeNull();
  expect(lastTheme.value?.yellow).toBe("#9a6700");

  const clearBtn = host.querySelector('button[aria-label="清空屏幕"]') as HTMLButtonElement | null;
  expect(clearBtn).not.toBeNull();
  clearBtn?.click();
  expect(clearedCalls.count).toBe(1);
});

test("Cmd+K clears xterm only on macOS and leaves Windows Win+K untouched", async () => {
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    disconnect() {}
  });
  vi.mocked(listTerminals).mockResolvedValue({
    shells: [],
    sessions: [{ id: "t1", title: "终端 1", command: "", cwd: "", status: "running", mode: "user" }],
  });
  const ua = vi.spyOn(navigator, "userAgent", "get");
  try {
    ua.mockReturnValue("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)");
    host = document.createElement("div");
    document.body.append(host);
    dispose = render(() => <TerminalPane sessionId="opencode:s" />, host);
    await vi.waitFor(() => expect(lastKeyHandler).toBeDefined());
    const beforeMac = clearedCalls.count;
    expect(lastKeyHandler!(new KeyboardEvent("keydown", { key: "k", metaKey: true }))).toBe(false);
    expect(clearedCalls.count).toBe(beforeMac + 1);
    dispose();
    dispose = undefined;
    host.remove();

    ua.mockReturnValue("Mozilla/5.0 (Windows NT 10.0; Win64; x64)");
    lastKeyHandler = undefined;
    host = document.createElement("div");
    document.body.append(host);
    dispose = render(() => <TerminalPane sessionId="opencode:s" />, host);
    await vi.waitFor(() => expect(lastKeyHandler).toBeDefined());
    const beforeWin = clearedCalls.count;
    expect(lastKeyHandler!(new KeyboardEvent("keydown", { key: "k", metaKey: true }))).toBe(true);
    expect(clearedCalls.count).toBe(beforeWin);
  } finally {
    ua.mockRestore();
  }
});
