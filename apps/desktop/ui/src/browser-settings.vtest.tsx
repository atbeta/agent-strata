import { afterEach, expect, test, vi } from "vitest";
import { render } from "solid-js/web";
import { BrowserSettings } from "./browser-settings";
import type { BrowserState } from "./browser-api";
import { setLocale } from "./i18n";

/**
 * The reader's Chrome page.
 *
 * What matters here: the bridge's state is what is on screen (a shared page
 * and its state), and every button goes through the plugin's routes rather
 * than quietly changing local state. Choosing a tab is the whole permission.
 */

let dispose: (() => void) | undefined;

afterEach(() => {
  dispose?.();
  dispose = undefined;
  vi.unstubAllGlobals();
});

function initialState(over: Partial<BrowserState> = {}): BrowserState {
  const now = Date.now();
  return {
    paired: true,
    connected: true,
    accessMode: "strict",
    pairingCode: null,
    clients: [
      {
        id: "c_one",
        extensionId: "a".repeat(32),
        extensionVersion: "1.0.0",
        pairedAt: now - 60_000,
        lastSeenAt: now,
        connected: true,
      },
    ],
    tabs: [
      { clientId: "cl_one", tabId: 1, title: "Example page", url: "https://example.com/page", page: "p_ab12cd" },
      { clientId: "cl_one", tabId: 2, title: "Second page", url: "https://example.org/second" },
    ],
    grants: [
      {
        id: "p_ab12cd",
        tabId: 1,
        clientId: "cl_one",
        origin: "https://example.com",
        url: "https://example.com/page",
        title: "Example page",
        status: "active",
        createdBy: "user",
        createdAt: now - 1000,
        lastUsedAt: now,
      },
    ],
    ...over,
  };
}

function stub(initial: BrowserState) {
  let current = structuredClone(initial) as BrowserState;
  const seen: { method: string; url: string; body?: unknown }[] = [];
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    seen.push({ method, url, body });
    const json = (data: unknown) => Promise.resolve(new Response(JSON.stringify(data), { status: 200 }));
    if (url.includes("/plugins/browser/state")) return json(current);
    if (url.includes("/plugins/browser/access-mode") && method === "PATCH") {
      const mode = (body as { mode?: string })?.mode === "shared" ? "shared" : "strict";
      current = { ...current, accessMode: mode };
      return json({ mode });
    }
    if (url.includes("/plugins/browser/pairing-code")) {
      if (method === "POST") {
        current = { ...current, pairingCode: { code: "ABCDEFGH", expiresAt: Date.now() + 300_000 } };
        return json(current.pairingCode);
      }
      current = { ...current, pairingCode: null };
      return json({ ok: true });
    }
    if (url.includes("/plugins/browser/grants") && method === "POST") {
      const newGrant = {
        id: "p_newgrant",
        tabId: 2,
        clientId: "cl_one",
        origin: "https://example.org",
        url: "https://example.org/second",
        title: "Second page",
        status: "active",
        createdBy: "user",
        createdAt: Date.now(),
        lastUsedAt: Date.now(),
      } as BrowserState["grants"][number];
      current = { ...current, grants: [...current.grants, newGrant] };
      return json({ grant: newGrant });
    }
    if (url.includes("/plugins/browser/grants/")) {
      const id = url.split("/grants/")[1]!.split("?")[0]!;
      const grant = current.grants.find((entry) => entry.id === id);
      if (method === "DELETE") {
        current = { ...current, grants: current.grants.filter((entry) => entry.id !== id) };
        return json({ ok: true });
      }
      if (method === "PATCH") {
        const change = body as Partial<typeof grant>;
        current = {
          ...current,
          grants: current.grants.map((entry) => (entry.id === id ? { ...entry, ...change } : entry)),
        };
        return json({ grant: current.grants.find((entry) => entry.id === id) });
      }
    }
    if (url.includes("/plugins/browser/stop-all")) {
      current = { ...current, grants: [] };
      return json({ revoked: 1 });
    }
    return Promise.reject(new Error(`unexpected ${method} ${url}`));
  });
  return { seen, state: () => current, set: (next: BrowserState) => (current = next) };
}

async function mount(initial: BrowserState) {
  setLocale("zh");
  const api = stub(initial);
  const host = document.createElement("div");
  document.body.appendChild(host);
  dispose = render(() => <BrowserSettings />, host);
  return { host, api };
}

test("the connection, its client and the authorized page are on the page", async () => {
  const { host } = await mount(initialState());
  await vi.waitFor(() => expect(host.textContent).toContain("Chrome 扩展已连接"));
  const text = host.textContent ?? "";
  expect(text).toContain("Example page");
  expect(text).toContain("所有会话可用");
  expect(text).not.toContain("只读");
  expect(text).not.toContain("可操作");
  expect(text).toContain("v1.0.0");
});

test("a pairing code shown by the service is rendered in its grouped form", async () => {
  const { host, api } = await mount(
    initialState({ paired: false, connected: false, clients: [], grants: [], tabs: [], pairingCode: null }),
  );
  await vi.waitFor(() => expect(host.textContent).toContain("尚未配对 Chrome 扩展"));
  const generate = [...host.querySelectorAll("button")].find((button) => button.textContent?.includes("生成配对码"));
  expect(generate).toBeTruthy();
  generate!.click();
  await vi.waitFor(() => expect(host.textContent).toContain("ABCD-EFGH"));
  expect(api.seen.some((entry) => entry.method === "POST" && entry.url.includes("/pairing-code"))).toBe(true);
});

test("authorizing a tab sends only the tab — no session, mode or permission checkboxes", async () => {
  const { host, api } = await mount(initialState());
  await vi.waitFor(() => expect(host.textContent).toContain("Example page"));
  expect(host.querySelectorAll('input[type="checkbox"]').length).toBe(0);
  expect(host.querySelector('input[type="radio"]')).toBeNull();
  const authorize = [...host.querySelectorAll("button")].find((button) => button.textContent === "授权");
  expect(authorize).toBeTruthy();
  authorize!.click();
  await vi.waitFor(() =>
    expect(
      api.seen.some(
        (entry) =>
          entry.method === "POST" &&
          entry.url.includes("/plugins/browser/grants") &&
          entry.body &&
          Object.keys(entry.body as object).sort().join(",") === "clientId,tabId",
      ),
    ).toBe(true),
  );
  const post = api.seen.find((entry) => entry.method === "POST" && entry.url.includes("/plugins/browser/grants"));
  expect(post?.body).toEqual({ clientId: "cl_one", tabId: 2 });
});

test("switching to the shared all-tabs mode saves the mode and explains what it covers", async () => {
  const { host, api } = await mount(initialState());
  await vi.waitFor(() => expect(host.textContent).toContain("Example page"));
  const shared = [...host.querySelectorAll("button")].find((button) => button.textContent === "共享所有标签页");
  expect(shared).toBeTruthy();
  shared!.click();
  await vi.waitFor(() =>
    expect(
      api.seen.some(
        (entry) =>
          entry.method === "PATCH" &&
          entry.url.includes("/plugins/browser/access-mode") &&
          (entry.body as { mode?: string } | undefined)?.mode === "shared",
      ),
    ).toBe(true),
  );
  await vi.waitFor(() => expect(host.textContent).toContain("共享模式已开启"));
});

test("a blocked shared grant stays visible with its Retry button", async () => {
  const base = initialState();
  const { host, api } = await mount(
    initialState({
      accessMode: "shared",
      grants: [{ ...base.grants[0]!, createdBy: "shared", status: "blocked", reason: "DevTools is attached" }],
    }),
  );
  await vi.waitFor(() => expect(host.textContent).toContain("暂停：需要重试"));
  const retry = [...host.querySelectorAll("button")].find((button) => button.textContent === "重试");
  expect(retry).toBeTruthy();
  retry!.click();
  await vi.waitFor(() =>
    expect(
      api.seen.some(
        (entry) =>
          entry.method === "PATCH" &&
          entry.url.includes("/plugins/browser/grants/p_ab12cd") &&
          (entry.body as { retry?: boolean } | undefined)?.retry === true,
      ),
    ).toBe(true),
  );
});

test("releasing a page calls the plugin and the page leaves the list", async () => {
  const { host, api } = await mount(initialState());
  await vi.waitFor(() => expect(host.textContent).toContain("Example page"));
  const release = [...host.querySelectorAll("button")].find((button) => button.textContent === "释放");
  expect(release).toBeTruthy();
  release!.click();
  await vi.waitFor(() =>
    expect(api.seen.some((entry) => entry.method === "DELETE" && entry.url.includes("/grants/p_ab12cd"))).toBe(true),
  );
  await vi.waitFor(() => expect(host.textContent).toContain("还没有交给 Agent 的页面"));
});

test("a disabled plugin does not fetch", async () => {
  const seen: string[] = [];
  vi.stubGlobal("fetch", (...args: unknown[]) => {
    seen.push(String(args[0]));
    return Promise.resolve(new Response(JSON.stringify(initialState()), { status: 200 }));
  });
  const host = document.createElement("div");
  dispose = render(() => <BrowserSettings disabled onEnable={() => {}} />, host);
  await Promise.resolve();
  expect(host.textContent).toContain("插件已停用");
  expect(host.textContent).toContain("重新启用");
  expect(seen).toEqual([]);
});

test("the bundled-extension install guide is open when unpaired and collapsed once connected", async () => {
  const unconnected = await mount(
    initialState({ paired: false, connected: false, clients: [], grants: [], tabs: [] }),
  );
  await vi.waitFor(() => expect(unconnected.host.textContent).toContain("安装 Chrome 扩展"));
  expect(unconnected.host.querySelector("details")?.open).toBe(true);
  const text = unconnected.host.textContent ?? "";
  expect(text).toContain("chrome://extensions");
  expect(text).toContain("加载已解压的扩展程序");
  expect(text).toContain("扩展目录只在桌面应用中可用");
  dispose?.();
  dispose = undefined;

  const connected = await mount(initialState({ connected: true }));
  await vi.waitFor(() => expect(connected.host.textContent).toContain("Chrome 扩展已连接"));
  expect(connected.host.querySelector("details")?.open).toBe(false);
});

test("expanding the install guide survives 2-second polling and unchanged list rows stay mounted", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  try {
    const { host, api } = await mount(initialState({ connected: true }));
    await vi.waitFor(() => expect(host.textContent).toContain("Chrome 扩展已连接"));

    const details = host.querySelector("details")!;
    const summary = details.querySelector("summary")!;
    const clientRow = host.querySelector("li")!;
    expect(details.open).toBe(false);

    summary.click();
    expect(details.open).toBe(true);

    // Advance through several 2s poll cycles with identical state.
    const beforePolls = api.seen.length;
    vi.advanceTimersByTime(4_100);
    await vi.waitFor(() => expect(api.seen.length).toBeGreaterThanOrEqual(beforePolls + 2));
    expect(details.open).toBe(true);
    expect(host.querySelector("li")).toBe(clientRow);

    // Even when a real state update arrives on a later poll, the user's expanded state stays put.
    api.set({ ...api.state(), accessMode: "shared" });
    vi.advanceTimersByTime(2_100);
    await vi.waitFor(() => expect(host.textContent).toContain("共享模式已开启"));
    expect(details.open).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});

test("clicking the pairing code copies it to the clipboard and shows feedback", async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText },
  });
  const { host } = await mount(
    initialState({ pairingCode: { code: "ABCD1234", expiresAt: Date.now() + 60_000 } }),
  );
  await vi.waitFor(() => expect(host.textContent).toContain("ABCD-1234"));
  const copyButton = [...host.querySelectorAll("button")].find((button) => button.textContent?.includes("ABCD-1234"));
  expect(copyButton).toBeTruthy();
  copyButton!.click();
  await vi.waitFor(() => expect(writeText).toHaveBeenCalledWith("ABCD-1234"));
  await vi.waitFor(() => expect(host.textContent).toContain("已复制"));
});
