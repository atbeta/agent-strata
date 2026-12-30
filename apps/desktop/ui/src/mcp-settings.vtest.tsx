import { afterEach, expect, test, vi } from "vitest";
import { render } from "solid-js/web";
import type { Connection } from "./api";
import { setLocale } from "./i18n";
import type { ManagedMcpListing } from "./mcp-manage-api";
import { McpSettings } from "./mcp-settings";
import type { ConnectionsCtl } from "./use-connections";

let dispose: (() => void) | undefined;

afterEach(() => {
  dispose?.();
  dispose = undefined;
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

function makeConns(connections: Partial<Connection>[]): ConnectionsCtl {
  return {
    conns: Object.assign(() => ({ connections }), {
      latest: { connections },
      state: "ready",
      loading: false,
      error: undefined,
    }),
  } as unknown as ConnectionsCtl;
}

function stubFetch(
  listing: ManagedMcpListing,
  calls: { url: string; method: string; body?: unknown }[] = [],
) {
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    calls.push({ url, method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (url.includes("/mcp/manage?") && method === "GET") {
      return Promise.resolve(Response.json(listing));
    }
    if (url.endsWith("/mcp/manage/inspect") && method === "POST") {
      return Promise.resolve(
        Response.json({
          inventory: {
            docs: {
              source: "probe",
              probedAt: Date.now(),
              resources: 2,
              tools: [
                { name: "search_docs", description: "Search docs by keyword" },
                { name: "read_doc", description: "Read full markdown doc" },
              ],
            },
            "local-docs": {
              source: "probe",
              probedAt: Date.now(),
              resources: 0,
              tools: [{ name: "local_search", description: "Search local docs" }],
            },
          },
        }),
      );
    }
    if (url.includes("/mcp/manage/") && method === "PUT") {
      return Promise.resolve(
        Response.json({ ok: true, name: "github", scope: "global", file: "/tmp/opencode.jsonc", reloaded: true }),
      );
    }
    if (url.includes("/mcp/manage/") && method === "DELETE") {
      return Promise.resolve(Response.json({ ok: true, reloaded: true }));
    }
    if (url.includes("/connect") || url.includes("/disconnect")) {
      return Promise.resolve(Response.json({ ok: true }));
    }
    return Promise.reject(new Error(`unexpected ${method} ${url}`));
  });
  return calls;
}

function mount(connections: Partial<Connection>[], listing?: ManagedMcpListing) {
  const calls = listing ? stubFetch(listing) : [];
  const host = document.createElement("div");
  document.body.appendChild(host);
  dispose = render(() => <McpSettings conns={makeConns(connections)} />, host);
  return { host, calls };
}

test("shows empty state when no OpenCode connection exists", async () => {
  setLocale("zh");
  const { host } = mount([]);
  await vi.waitFor(() => expect(host.textContent).toContain("未连接 OpenCode"));
});

test("lists global and runtime MCP servers and supports creating a server", async () => {
  setLocale("zh");
  const listing: ManagedMcpListing = {
    connection: { id: "local-1", name: "Local OpenCode", local: true },
    globalAvailable: true,
    workspace: null,
    workspaces: [],
    servers: [
      {
        name: "docs",
        scope: "global",
        file: "/Users/test/.config/opencode/opencode.jsonc",
        writable: true,
        config: {
          type: "remote",
          url: "https://docs.example.com/mcp",
          enabled: true,
        },
        status: { status: "connected" },
      },
      {
        name: "temp-live",
        scope: "runtime",
        file: null,
        writable: false,
        status: { status: "connected" },
      },
    ],
  };

  const { host, calls } = mount(
    [{ id: "local-1", backend: "opencode", baseUrl: "http://127.0.0.1:4096" }],
    listing,
  );

  await vi.waitFor(() => expect(host.textContent).toContain("docs"));
  expect(host.textContent).toContain("http");
  expect(host.textContent).toContain("https://docs.example.com/mcp");
  expect(host.textContent).toContain("temp-live");
  expect(host.textContent).toContain("仅运行时");
  expect(host.textContent).not.toContain("已连接");

  // Background remote inspect populates tool & resource counts and expands on click
  await vi.waitFor(() => expect(host.textContent).toContain("2 个工具 · 2 个资源"));
  const invBtn = [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("2 个工具 · 2 个资源"));
  expect(invBtn).toBeDefined();
  invBtn!.click();
  await vi.waitFor(() => expect(host.textContent).toContain("search_docs"));
  expect(host.textContent).toContain("Search docs by keyword");

  // Open add form and save a new local server
  const addBtn = [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("添加服务器"));
  expect(addBtn).toBeDefined();
  addBtn!.click();

  const nameInput = host.querySelector("#mcp-name") as HTMLInputElement;
  const cmdInput = host.querySelector("#mcp-command") as HTMLInputElement;
  expect(nameInput).toBeTruthy();
  expect(cmdInput).toBeTruthy();

  nameInput.value = "github";
  nameInput.dispatchEvent(new Event("input", { bubbles: true }));
  cmdInput.value = "npx -y @modelcontextprotocol/server-github";
  cmdInput.dispatchEvent(new Event("input", { bubbles: true }));

  // Adding a key-value pair and typing continuously must keep focus on the same input DOM node
  const addPairBtn = [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === "添加");
  expect(addPairBtn).toBeDefined();
  addPairBtn!.click();

  const keyInput = host.querySelector('input[placeholder="API_KEY"]') as HTMLInputElement;
  expect(keyInput).toBeTruthy();
  keyInput.focus();
  expect(document.activeElement).toBe(keyInput);
  keyInput.value = "T";
  keyInput.dispatchEvent(new Event("input", { bubbles: true }));
  expect(document.activeElement).toBe(keyInput);
  keyInput.value = "TOKEN";
  keyInput.dispatchEvent(new Event("input", { bubbles: true }));
  expect(document.activeElement).toBe(keyInput);

  const valInput = host.querySelector('input[placeholder="{env:API_KEY}"]') as HTMLInputElement;
  valInput.focus();
  valInput.value = "secret-1";
  valInput.dispatchEvent(new Event("input", { bubbles: true }));
  expect(document.activeElement).toBe(valInput);

  const mcpChanged = vi.fn();
  window.addEventListener("strata-mcp-changed", mcpChanged);
  try {
    const saveBtn = [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === "保存");
    expect(saveBtn).toBeDefined();
    saveBtn!.click();

    await vi.waitFor(() =>
      expect(calls.some((c) => c.method === "PUT" && c.url.endsWith("/mcp/manage/github"))).toBe(true),
    );
    await vi.waitFor(() => expect(mcpChanged).toHaveBeenCalled());
  } finally {
    window.removeEventListener("strata-mcp-changed", mcpChanged);
  }
  const putCall = calls.find((c) => c.method === "PUT")!;
  expect(putCall.body).toEqual({
    connection: "local-1",
    scope: "global",
    config: {
      type: "local",
      command: "npx -y @modelcontextprotocol/server-github",
      environment: { TOKEN: "secret-1" },
      enabled: true,
    },
  });
});

test("shows read-only notice and hides add button for remote OpenCode connections", async () => {
  setLocale("zh");
  const listing: ManagedMcpListing = {
    connection: { id: "remote-1", name: "Remote Box", local: false },
    globalAvailable: false,
    workspace: null,
    workspaces: [],
    servers: [
      {
        name: "remote-srv",
        scope: "runtime",
        file: null,
        writable: false,
        status: { status: "connected" },
      },
    ],
  };

  const { host } = mount(
    [{ id: "remote-1", backend: "opencode", baseUrl: "https://remote.example.com" }],
    listing,
  );

  await vi.waitFor(() => expect(host.textContent).toContain("远程 OpenCode 的配置文件为只读"));
  expect([...host.querySelectorAll("button")].some((b) => b.textContent?.includes("添加服务器"))).toBe(false);
});

test("a local server without inventory also triggers probing", async () => {
  setLocale("zh");
  const listing: ManagedMcpListing = {
    connection: { id: "local-1", name: "Local OpenCode", local: true },
    globalAvailable: true,
    workspace: null,
    workspaces: [],
    servers: [
      {
        name: "local-docs",
        scope: "global",
        file: "/Users/test/.config/opencode/opencode.json",
        writable: true,
        config: { type: "local", command: ["npx", "-y", "mcp-docs"], enabled: true },
        status: { status: "connected" },
      },
    ],
  };
  const { host, calls } = mount(
    [{ id: "local-1", backend: "opencode", baseUrl: "http://127.0.0.1:4096" }],
    listing,
  );
  await vi.waitFor(() =>
    expect(calls.some((c) => c.method === "POST" && c.url.endsWith("/mcp/manage/inspect"))).toBe(true),
  );
  await vi.waitFor(() => expect(host.textContent).toContain("1 个工具"));
});

test("clicking refresh spins while reloading and shows a brief checkmark when done", async () => {
  setLocale("zh");
  const listing: ManagedMcpListing = {
    connection: { id: "local-1", name: "Local OpenCode", local: true },
    globalAvailable: true,
    workspace: null,
    workspaces: [],
    servers: [],
  };
  const { host } = mount(
    [{ id: "local-1", backend: "opencode", baseUrl: "http://127.0.0.1:4096" }],
    listing,
  );
  const btn = () =>
    host.querySelector<HTMLButtonElement>("button[aria-busy]")!;
  await vi.waitFor(() => {
    expect(btn()).toBeTruthy();
    expect(btn().getAttribute("aria-label")).toBe("刷新 MCP");
    expect(btn().disabled).toBe(false);
  });

  btn().click();
  expect(btn().getAttribute("aria-busy")).toBe("true");
  expect(btn().getAttribute("aria-label")).toBe("刷新中…");
  expect(btn().querySelector("svg")?.getAttribute("class")).toContain("animate-spin");

  await vi.waitFor(() => {
    expect(btn().getAttribute("aria-busy")).toBe("false");
    expect(btn().getAttribute("aria-label")).toBe("已刷新");
  }, { timeout: 2_000 });
});
