import { afterEach, expect, test, vi } from "vitest";
import { createSignal } from "solid-js";
import { render } from "solid-js/web";
import { setLocale } from "./i18n";
import { MemorySettings } from "./memory-settings";

/**
 * The page that lets the reader correct what the agent remembered.
 *
 * Two decisions only exist here: a memory that is off is still on the page
 * (a wrong fact you cannot see is a fact you cannot fix), and forgetting one
 * asks first.
 */

interface Row {
  id: string;
  text: string;
  enabled: boolean;
  key?: string;
  source: "agent" | "user";
  created_at: string;
  updated_at: string;
}

const memories: Row[] = [
  {
    id: "m_one",
    text: "User prefers Traditional Chinese.",
    enabled: true,
    source: "agent",
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
  },
  {
    id: "m_two",
    text: "This repo deploys with make deploy.",
    enabled: false,
    key: "deploy",
    source: "agent",
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
  },
];

let dispose: (() => void) | undefined;

afterEach(() => {
  dispose?.();
  dispose = undefined;
  vi.unstubAllGlobals();
});

function stubApi(
  seen: string[] = [],
  workspaces: { key: string; path: string; last_used: string }[] = [
    { key: "w1", path: "/work/one", last_used: "2026-01-01T00:00:00.000Z" },
  ],
) {
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    seen.push(`${method} ${url}`);
    if (url.includes("/plugins/memory/workspaces")) {
      return Promise.resolve(
        new Response(
          JSON.stringify({
            version: 1,
            workspaces,
          }),
          { status: 200 },
        ),
      );
    }
    if (url.includes("/plugins/memory/memories") && method === "GET") {
      return Promise.resolve(new Response(JSON.stringify({ scope: "global", memories }), { status: 200 }));
    }
    if (method === "PATCH") {
      return Promise.resolve(
        new Response(JSON.stringify({ memory: { ...memories[0]!, enabled: false } }), { status: 200 }),
      );
    }
    if (method === "POST") {
      return Promise.resolve(
        new Response(
          JSON.stringify({
            memory: {
              id: "m_new",
              text: "A new fact.",
              enabled: true,
              source: "user",
              created_at: "2026-01-01T00:00:00.000Z",
              updated_at: "2026-01-01T00:00:00.000Z",
            },
          }),
          { status: 200 },
        ),
      );
    }
    if (method === "DELETE") return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    return Promise.reject(new Error(`unexpected ${method} ${url}`));
  });
}

test("what the agent remembered is on the page, including the ones that are off", async () => {
  setLocale("zh");
  stubApi();
  const host = document.createElement("div");
  document.body.appendChild(host);
  dispose = render(() => <MemorySettings />, host);

  await vi.waitFor(() => {
    expect(host.textContent).toContain("User prefers Traditional Chinese.");
  });
  const text = host.textContent ?? "";
  expect(text).toContain("This repo deploys with make deploy.");
  expect(text).toContain("deploy");
  // The scope switcher carries the workspaces the agent has used.
  expect(text).toContain("全局");
  expect(text).toContain("one");
});

test("an entry that is off is still visible, so a wrong fact can be found", async () => {
  setLocale("zh");
  stubApi();
  const host = document.createElement("div");
  document.body.appendChild(host);
  dispose = render(() => <MemorySettings />, host);

  await vi.waitFor(() => expect(host.textContent).toContain("make deploy"));
  const off = [...host.querySelectorAll("p")].find((p) => p.textContent?.includes("make deploy"));
  expect(off?.className).toContain("line-through");
});

test("turning one off goes through the plugin, not through the page's own state", async () => {
  setLocale("zh");
  const seen: string[] = [];
  stubApi(seen);
  const host = document.createElement("div");
  document.body.appendChild(host);
  dispose = render(() => <MemorySettings />, host);

  await vi.waitFor(() => expect(host.textContent).toContain("Traditional Chinese"));
  // The switch's accessible name sits on the checkbox behind the control.
  const switches = [...host.querySelectorAll<HTMLInputElement>("input[aria-label='注入到提示词']")];
  expect(switches.length).toBe(2);
  switches[0]!.click();
  await vi.waitFor(() => {
    expect(seen.some((line) => line.startsWith("PATCH"))).toBe(true);
  });
});

test("a fact the reader adds is saved and shows up on the page", async () => {
  setLocale("zh");
  const seen: string[] = [];
  stubApi(seen);
  const host = document.createElement("div");
  document.body.appendChild(host);
  dispose = render(() => <MemorySettings />, host);

  await vi.waitFor(() => expect(host.textContent).toContain("Traditional Chinese"));
  const add = [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("添加记忆"));
  expect(add).toBeTruthy();
  add!.click();

  const input = host.querySelector<HTMLTextAreaElement>("textarea[aria-label='添加记忆']");
  expect(input).toBeTruthy();
  input!.value = "A new fact.";
  input!.dispatchEvent(new InputEvent("input", { bubbles: true }));

  const save = [...host.querySelectorAll("button")].find((b) => b.textContent === "保存");
  expect(save).toBeTruthy();
  save!.click();

  await vi.waitFor(() => expect(host.textContent).toContain("A new fact."));
  expect(seen.some((line) => line.startsWith("POST"))).toBe(true);
});

test("forgetting one asks first", async () => {
  setLocale("zh");
  const seen: string[] = [];
  stubApi(seen);
  const host = document.createElement("div");
  document.body.appendChild(host);
  dispose = render(() => <MemorySettings />, host);

  await vi.waitFor(() => expect(host.textContent).toContain("Traditional Chinese"));
  const forget = host.querySelector<HTMLButtonElement>("button[aria-label='删除']");
  expect(forget).toBeTruthy();
  forget!.click();

  await vi.waitFor(() => expect(document.body.textContent).toContain("删除此条记忆？"));
  // Nothing has been deleted yet: the reader has not answered.
  expect(seen.some((line) => line.startsWith("DELETE"))).toBe(false);
});

test("a disabled plugin says so instead of showing a list that cannot load", async () => {
  // A disabled plugin answers no route. The page must say that, rather than
  // showing controls whose every action would fail with "not found".
  setLocale("zh");
  const seen: string[] = [];
  stubApi(seen);
  const host = document.createElement("div");
  document.body.appendChild(host);
  dispose = render(() => <MemorySettings disabled onEnable={() => {}} />, host);

  await vi.waitFor(() => expect(host.textContent).toContain("插件已停用"));
  // The page asked the plugin nothing, and offered no control that would fail.
  expect(seen).toHaveLength(0);
  expect(host.textContent).not.toContain("User prefers Traditional Chinese.");
  expect(host.textContent).not.toContain("添加记忆");
});

test("a disabled plugin offers a way back", async () => {
  setLocale("zh");
  stubApi();
  const host = document.createElement("div");
  document.body.appendChild(host);
  let turnedOn = false;
  dispose = render(
    () => <MemorySettings disabled onEnable={() => { turnedOn = true; }} />,
    host,
  );

  await vi.waitFor(() => expect(host.textContent).toContain("重新启用"));
  const button = [...host.querySelectorAll("button")].find((b) => b.textContent === "重新启用");
  expect(button).toBeTruthy();
  button!.click();
  expect(turnedOn).toBe(true);
});

test("turning the plugin on loads the workspaces it has seen", async () => {
  // A page that was opened while the plugin was off must catch up when the
  // reader turns it on: the workspace memories live behind a tab, and a tab
  // that never appears is a memory the reader cannot reach.
  setLocale("zh");
  const seen: string[] = [];
  stubApi(seen);
  const host = document.createElement("div");
  document.body.appendChild(host);
  const [disabled, setDisabled] = createSignal(true);
  dispose = render(
    () => <MemorySettings disabled={disabled()} onEnable={() => setDisabled(false)} />,
    host,
  );

  await vi.waitFor(() => expect(host.textContent).toContain("插件已停用"));
  // The plugin was off, so the page asked it nothing.
  expect(seen).toHaveLength(0);

  const button = [...host.querySelectorAll("button")].find((b) => b.textContent === "重新启用");
  expect(button).toBeTruthy();
  button!.click();

  await vi.waitFor(() => expect(host.textContent).toContain("one"));
  expect(seen.some((line) => line.includes("/plugins/memory/workspaces"))).toBe(true);
});

test("a workspace read that lands after the plugin was turned off paints no error", async () => {
  // A plugin that is off answers no route, so a read still in flight fails.
  // That failure must not show up next to the "the plugin is not running"
  // notice — the reader turned it off on purpose.
  setLocale("zh");
  let release: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  vi.stubGlobal("fetch", (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/plugins/memory/workspaces")) {
      return gate.then(
        () => new Response(JSON.stringify({ error: "not found" }), { status: 404 }),
      );
    }
    if (url.includes("/plugins/memory/memories")) {
      return Promise.resolve(new Response(JSON.stringify({ scope: "global", memories }), { status: 200 }));
    }
    return Promise.reject(new Error(`unexpected ${url}`));
  });

  const host = document.createElement("div");
  document.body.appendChild(host);
  const [disabled, setDisabled] = createSignal(false);
  dispose = render(() => <MemorySettings disabled={disabled()} />, host);

  await vi.waitFor(() => expect(host.textContent).toContain("Traditional Chinese"));
  setDisabled(true);
  await vi.waitFor(() => expect(host.textContent).toContain("插件已停用"));

  // The read comes back now, failing the way a plugin that is off would.
  release!();
  await new Promise((resolve) => setTimeout(resolve, 50));

  expect(host.querySelector("p[role='alert']")).toBeNull();
});

test("forgetting everything asks first, and names what it will do", async () => {
  setLocale("zh");
  const seen: string[] = [];
  stubApi(seen);
  const host = document.createElement("div");
  document.body.appendChild(host);
  dispose = render(() => <MemorySettings />, host);

  await vi.waitFor(() => expect(host.textContent).toContain("Traditional Chinese"));
  const forgetAll = [...host.querySelectorAll("button")].find((b) => b.textContent === "全部删除");
  expect(forgetAll).toBeTruthy();
  forgetAll!.click();

  await vi.waitFor(() => expect(document.body.textContent).toContain("删除「全局」中的全部记忆？"));
  // Nothing is cleared until the reader answers.
  expect(seen.some((line) => line.startsWith("DELETE"))).toBe(false);
  const dialog = document.body.querySelector(`[aria-label='删除「全局」中的全部记忆？']`)!;
  const confirm = [...dialog.querySelectorAll("button")].find((button) => button.textContent === "全部删除");
  confirm!.click();
  await vi.waitFor(() => expect(seen.some((line) => line.startsWith("DELETE"))).toBe(true));
  const deletes = seen.filter((line) => line.startsWith("DELETE"));
  expect(deletes).toHaveLength(1);
  expect(deletes[0]).toContain("scope=global");
  expect(deletes[0]).not.toContain("scope=all");
});

test("a few workspaces stay on the row, and the path is on the tab", async () => {
  setLocale("zh");
  stubApi();
  const host = document.createElement("div");
  document.body.appendChild(host);
  dispose = render(() => <MemorySettings />, host);

  await vi.waitFor(() => expect(host.textContent).toContain("one"));
  const tab = [...host.querySelectorAll("button")].find((button) => button.textContent === "one");
  expect(tab?.getAttribute("title")).toBe("/work/one");
  expect(host.querySelector("[aria-label='记忆范围'][aria-haspopup]")).toBeNull();
});

test("many workspaces collapse to a menu that names each path", async () => {
  setLocale("zh");
  const seen: string[] = [];
  stubApi(
    seen,
    ["alpha", "beta", "gamma", "delta", "epsilon"].map((name, index) => ({
      key: `w${index}`,
      path: `/repos/${name}/web`,
      last_used: `2026-01-0${index + 1}T00:00:00.000Z`,
    })),
  );
  const host = document.createElement("div");
  document.body.appendChild(host);
  window.scrollTo = () => {};
  Element.prototype.scrollTo = () => {};
  Element.prototype.scrollIntoView = () => {};
  dispose = render(() => <MemorySettings />, host);

  await vi.waitFor(() => {
    expect(host.querySelector("[role='tablist']")).toBeNull();
    expect(host.querySelector("button[aria-label='记忆范围']")).toBeTruthy();
  });
  // Closed, the row is the current scope. The other projects are not painted
  // across the page.
  expect(host.textContent).toContain("全局");
  expect(host.textContent).not.toContain("alpha");
  expect(host.textContent).not.toContain("/repos/epsilon/web");

  const trigger = host.querySelector<HTMLButtonElement>("button[aria-label='记忆范围']");
  trigger!.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0 }));
  await vi.waitFor(() => expect(document.body.textContent).toContain("/repos/alpha/web"));
  expect(document.body.textContent).toContain("/repos/epsilon/web");

  const row = [...document.body.querySelectorAll("[role='menuitem']")].find((item) =>
    item.textContent?.includes("/repos/delta/web"),
  );
  expect(row).toBeTruthy();
  row!.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, button: 0 }));
  await vi.waitFor(() => expect(seen.some((line) => line.includes("workspace=w3"))).toBe(true));
  expect(host.textContent).toContain("web");
  expect(host.textContent).not.toContain("alpha");
});

test("switching scopes waits for the workspace read, retries a failure, and only confirmed deletion writes", async () => {
  setLocale("zh");
  const seen: string[] = [];
  const workspaceMemory = {
    id: "m_workspace",
    text: "Workspace-only preference.",
    enabled: true,
    source: "agent" as const,
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
  };
  let workspaceReads = 0;
  let releaseFirst: ((value: Response) => void) | undefined;
  const firstWorkspaceRead = new Promise<Response>((resolve) => {
    releaseFirst = resolve;
  });
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    seen.push(`${method} ${url}`);
    if (url.includes("/plugins/memory/workspaces")) {
      return Promise.resolve(Response.json({
        version: 1,
        workspaces: [{ key: "w1", path: "/work/one", last_used: "2026-01-01T00:00:00.000Z" }],
      }));
    }
    if (url.includes("/plugins/memory/memories") && method === "GET") {
      if (url.includes("scope=workspace")) {
        workspaceReads += 1;
        if (workspaceReads === 1) return firstWorkspaceRead;
        return Promise.resolve(Response.json({ scope: "workspace", memories: [workspaceMemory] }));
      }
      return Promise.resolve(Response.json({ scope: "global", memories }));
    }
    if (method === "DELETE") return Promise.resolve(Response.json({ ok: true }));
    return Promise.reject(new Error(`unexpected ${method} ${url}`));
  });
  const host = document.createElement("div");
  document.body.appendChild(host);
  dispose = render(() => <MemorySettings />, host);
  await vi.waitFor(() => expect(host.textContent).toContain("Traditional Chinese"));

  const workspaceTab = [...host.querySelectorAll("button")].find((button) => button.textContent === "one");
  workspaceTab!.click();
  await vi.waitFor(() => expect(host.textContent).toContain("正在读取记忆"));
  expect(host.textContent).not.toContain("Traditional Chinese");
  expect(host.textContent).not.toContain("此范围内暂无记忆");
  expect(host.querySelector("button[aria-label='删除']")).toBeNull();
  expect([...host.querySelectorAll("button")].some((button) => button.textContent === "全部删除")).toBe(false);

  releaseFirst!(Response.json({ error: "private memory failure" }, { status: 500 }));
  await vi.waitFor(() => expect(host.querySelector("[role='alert']")?.textContent).toContain("无法读取记忆"));
  expect(host.textContent).not.toContain("private memory failure");
  const retry = [...host.querySelectorAll("button")].find((button) => button.textContent === "重试");
  retry!.click();
  await vi.waitFor(() => expect(host.textContent).toContain("Workspace-only preference."));

  const beforeDelete = seen.filter((line) => line.startsWith("DELETE"));
  expect(beforeDelete).toHaveLength(0);
  const forget = host.querySelector<HTMLButtonElement>("button[aria-label='删除']");
  forget!.click();
  const dialog = await vi.waitFor(() => {
    const value = document.body.querySelector(`[aria-label='删除此条记忆？']`);
    expect(value).toBeTruthy();
    return value!;
  });
  expect(dialog.textContent).toContain("/work/one");
  expect(dialog.textContent).toContain("Workspace-only preference.");
  expect(seen.filter((line) => line.startsWith("DELETE"))).toHaveLength(0);
  const confirm = [...dialog.querySelectorAll("button")].find((button) => button.textContent === "删除");
  confirm!.click();
  await vi.waitFor(() =>
    expect(seen.some((line) =>
      line.startsWith("DELETE") && line.includes("scope=workspace") && line.includes("workspace=w1"),
    )).toBe(true),
  );
  expect(seen.filter((line) => line.startsWith("DELETE")).every((line) => line.includes("scope=workspace"))).toBe(true);
});

test("a stale workspace write cannot land after disabling resets the scope", async () => {
  setLocale("zh");
  const seen: string[] = [];
  const workspaceRow = { key: "w1", path: "/work/one", last_used: "2026-01-01T00:00:00.000Z" };
  const workspaceMemory = {
    id: "m_workspace_write",
    text: "Workspace-only deferred fact.",
    enabled: true,
    source: "user" as const,
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
  };
  let workspaceReads = 0;
  let releasePost: ((response: Response) => void) | undefined;
  const postResponse = new Promise<Response>((resolve) => {
    releasePost = resolve;
  });
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    seen.push(`${method} ${url}`);
    if (url.includes("/plugins/memory/workspaces")) {
      workspaceReads += 1;
      if (workspaceReads === 1) {
        return Promise.resolve(Response.json({ version: 1, workspaces: [workspaceRow] }));
      }
      return Promise.resolve(Response.json({ error: "workspace discovery unavailable" }, { status: 500 }));
    }
    if (url.includes("/plugins/memory/memories") && method === "GET") {
      if (url.includes("scope=workspace")) {
        return Promise.resolve(Response.json({ scope: "workspace", memories: [] }));
      }
      return Promise.resolve(Response.json({ scope: "global", memories }));
    }
    if (url.includes("/plugins/memory/memories") && method === "POST") {
      return postResponse;
    }
    return Promise.reject(new Error(`unexpected ${method} ${url}`));
  });
  const host = document.createElement("div");
  document.body.appendChild(host);
  const [disabled, setDisabled] = createSignal(false);
  dispose = render(() => <MemorySettings disabled={disabled()} />, host);
  await vi.waitFor(() => expect(host.textContent).toContain("Traditional Chinese"));

  const workspaceTab = [...host.querySelectorAll("button")].find((button) => button.textContent === "one");
  workspaceTab!.click();
  await vi.waitFor(() => expect(host.textContent).toContain("此范围内暂无记忆"));
  const add = [...host.querySelectorAll("button")].find((button) => button.textContent === "添加记忆");
  add!.click();
  const input = host.querySelector<HTMLTextAreaElement>("textarea[aria-label='添加记忆']")!;
  input.value = workspaceMemory.text;
  input.dispatchEvent(new InputEvent("input", { bubbles: true }));
  const save = [...host.querySelectorAll("button")].find((button) => button.textContent === "保存");
  save!.click();
  await vi.waitFor(() => expect(seen.some((line) => line.startsWith("POST") && line.includes("workspace=w1"))).toBe(true));

  setDisabled(true);
  await vi.waitFor(() => expect(host.textContent).toContain("插件已停用"));
  setDisabled(false);
  await vi.waitFor(() => {
    expect(host.textContent).toContain("Traditional Chinese");
    expect(host.textContent).toContain("无法读取记忆的工作区列表");
  });
  const memoryReads = seen.filter((line) => line.startsWith("GET") && line.includes("/plugins/memory/memories?"));
  expect(memoryReads.at(-1)).toContain("scope=global");
  expect(memoryReads.at(-1)).not.toContain("workspace=w1");
  const globalTab = [...host.querySelectorAll("button")].find((button) => button.textContent === "全局");
  expect(globalTab?.getAttribute("aria-checked")).toBe("true");
  expect(host.querySelector("[role='alert']")?.textContent).toContain("无法读取记忆的工作区列表");

  releasePost!(Response.json({ memory: workspaceMemory }));
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(host.textContent).not.toContain(workspaceMemory.text);
});

test("search filters entries by text or key, and metadata shows source and count", async () => {
  setLocale("zh");
  stubApi();
  const host = document.createElement("div");
  document.body.appendChild(host);
  dispose = render(() => <MemorySettings />, host);

  await vi.waitFor(() => expect(host.textContent).toContain("Traditional Chinese"));
  expect(host.textContent).toContain("智能体");
  expect(host.textContent).toContain("已启用 1 / 2 条");

  const search = host.querySelector<HTMLInputElement>("input[type='search']");
  expect(search).toBeTruthy();
  search!.value = "deploy";
  search!.dispatchEvent(new InputEvent("input", { bubbles: true }));

  await vi.waitFor(() => expect(host.textContent).not.toContain("Traditional Chinese"));
  expect(host.textContent).toContain("make deploy");
  expect(host.textContent).toContain("显示 1 / 2 条");

  search!.value = "nonexistent";
  search!.dispatchEvent(new InputEvent("input", { bubbles: true }));
  await vi.waitFor(() => expect(host.textContent).toContain("没有匹配「nonexistent」的记忆"));
});

test("inline edit supports updating text and key via Enter and cancelling via Escape", async () => {
  setLocale("zh");
  const bodies: Record<string, unknown>[] = [];
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    if (url.includes("/plugins/memory/workspaces")) {
      return Promise.resolve(Response.json({ version: 1, workspaces: [] }));
    }
    if (url.includes("/plugins/memory/memories") && method === "GET") {
      return Promise.resolve(Response.json({ scope: "global", memories }));
    }
    if (method === "PATCH") {
      const payload = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      bodies.push(payload);
      return Promise.resolve(
        Response.json({
          memory: {
            ...memories[1]!,
            text: String(payload.text ?? memories[1]!.text),
            key: typeof payload.key === "string" ? payload.key || undefined : memories[1]!.key,
            source: "user",
          },
        }),
      );
    }
    return Promise.reject(new Error(`unexpected ${method} ${url}`));
  });
  const host = document.createElement("div");
  document.body.appendChild(host);
  dispose = render(() => <MemorySettings />, host);

  await vi.waitFor(() => expect(host.textContent).toContain("make deploy"));
  const editButtons = host.querySelectorAll<HTMLButtonElement>("button[aria-label='编辑']");
  expect(editButtons.length).toBe(2);
  editButtons[0]!.click();

  const textarea = host.querySelector<HTMLTextAreaElement>("textarea[aria-label='编辑']");
  expect(textarea).toBeTruthy();
  textarea!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  await vi.waitFor(() => expect(host.querySelector("textarea[aria-label='编辑']")).toBeNull());

  host.querySelector<HTMLButtonElement>("button[aria-label='编辑']")!.click();
  const editBox = host.querySelector<HTMLTextAreaElement>("textarea[aria-label='编辑']")!;
  editBox.value = "Updated deploy command.";
  editBox.dispatchEvent(new InputEvent("input", { bubbles: true }));
  const keyInput = host.querySelector<HTMLInputElement>("input[aria-label='键名']")!;
  keyInput.value = "deploy.prod";
  keyInput.dispatchEvent(new InputEvent("input", { bubbles: true }));
  editBox.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));

  await vi.waitFor(() => expect(bodies.length).toBe(1));
  expect(bodies[0]).toEqual({ text: "Updated deploy command.", key: "deploy.prod" });
  expect(host.textContent).toContain("Updated deploy command.");
  expect(host.textContent).toContain("deploy.prod");
});
