import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeEvent, type EventInput } from "@agent-strata/schema";
import { startService } from "../src/index";
import { manifest as echoManifest, createEchoPlugin } from "@agent-strata/plugin-echo";

/**
 * The reference plugin, registered the way a test registers one.
 *
 * It is no longer a builtin: shipping it put three tools in every user's tool
 * list and a sentence in every system prompt. The suite that exercises the
 * platform's surfaces asks for it explicitly.
 */
const echoPlugin = () => [{ manifest: echoManifest, create: () => createEchoPlugin() }];

/**
 * The shim is plain JavaScript on purpose — it is installed where
 * `@opencode-ai/plugin` and `zod` do not resolve, so it imports nothing and
 * declares nothing. That makes it untyped from here, and the honest place to
 * say what it is is one boundary rather than an `any` per call site.
 */
interface Tool {
  description: string;
  args: Record<string, unknown>;
  execute(
    args: Record<string, unknown>,
    context: { sessionID: string; abort?: AbortSignal },
  ): Promise<string | { output: string }>;
}

interface ShimPlugin {
  tool: Record<string, Tool>;
  "tool.execute.before": (
    input: { tool: string; sessionID: string },
    output: { args?: Record<string, unknown> },
  ) => Promise<void>;
  "experimental.chat.system.transform": (
    input: { sessionID?: string },
    output: { system: string[] },
  ) => Promise<void>;
}

async function loadShim(): Promise<ShimPlugin> {
  // The path is built at run time so the compiler does not try to include a
  // file outside this project — it is JavaScript that is not part of this
  // build, and the interface above is the contract the test holds it to.
  const specifier = ["..", "..", "..", "plugins", "strata-shim.ts"].join("/");
  const module = (await import(/* @vite-ignore */ specifier)) as { default: () => Promise<ShimPlugin> };
  return module.default();
}

/**
 * The OpenCode shim, loaded the way OpenCode loads it.
 *
 * This file is the boundary the whole design rests on: every OpenCode on the
 * machine runs it, including ones that never heard of this app. So the two
 * properties that matter are tested against the real module rather than a
 * copy of its logic — it registers nothing without a service, and with one it
 * is a pure forwarder.
 */
type Shim = ShimPlugin;

const originalUrl = process.env.STRATA_SERVICE_URL;
const originalToken = process.env.STRATA_API_TOKEN;

/** Drop the environment the shim reads, so the "no shell" path is the real one. */
function withoutService() {
  delete process.env.STRATA_SERVICE_URL;
  delete process.env.STRATA_API_TOKEN;
}

function withService(url: string, token?: string) {
  process.env.STRATA_SERVICE_URL = url;
  if (token) process.env.STRATA_API_TOKEN = token;
  else delete process.env.STRATA_API_TOKEN;
}

describe("the shim without a service", () => {
  test("registers no tools and stands out of the way", async () => {
    withoutService();
    const plugin: Shim = await loadShim();

    // No table, no tools. A tool that answers "the shell is not running" is
    // worse than no tool: the model learns a name that never works.
    expect(Object.keys(plugin.tool)).toEqual([]);

    // A guard with nothing to offer would block work the reader asked for.
    const args = { command: "Start-Process -WindowStyle Hidden foo" };
    await expect(
      plugin["tool.execute.before"]({ tool: "bash", sessionID: "ses_x" }, { args }),
    ).resolves.toBeUndefined();

    // Nothing contributed, nothing appended.
    const system: string[] = [];
    await plugin["experimental.chat.system.transform"]({ sessionID: "ses_x" }, { system });
    expect(system).toEqual([]);
  }, 30_000);

  test("a prompt it did not contribute to is handed back exactly as it was", async () => {
    withoutService();
    const plugin: Shim = await loadShim();
    const system = ["You are the subagent.", "Follow the repository rules."];
    await plugin["experimental.chat.system.transform"]({ sessionID: "ses_x" }, { system });
    // No shell, no hooks. This OpenCode never heard of this app, so the prompt
    // it built is not rewritten — not even into the one entry a chat template
    // would like better.
    expect(system).toEqual(["You are the subagent.", "Follow the repository rules."]);
  }, 30_000);
});

describe("the shim with a service", () => {
  let svc: ReturnType<typeof startService>;
  let base = "";
  let desktop = "";
  let work = "";

  beforeAll(() => {
    desktop = mkdtempSync(join(tmpdir(), "strata-shim-"));
    work = mkdtempSync(join(tmpdir(), "strata-shim-work-"));
    const policyFile = join(desktop, "policy.json");
    writeFileSync(policyFile, JSON.stringify({ version: 1, default: "allow", rules: [] }));
    svc = startService({ db: ":memory:", port: 0, desktopDir: desktop, policyFile, plugins: echoPlugin() });
    base = `http://127.0.0.1:${svc.port}`;
    svc.store.append([
      makeEvent({
        session_id: "opencode:ses_shim",
        type: "session.started",
        ts: "2026-01-01T00:00:00Z",
        source: { backend: "opencode" },
        data: { title: "shim", workspace: work },
      } as EventInput),
    ]);
  }, 30_000);

  afterAll(() => {
    svc.stop();
    if (originalUrl === undefined) delete process.env.STRATA_SERVICE_URL;
    else process.env.STRATA_SERVICE_URL = originalUrl;
    if (originalToken === undefined) delete process.env.STRATA_API_TOKEN;
    else process.env.STRATA_API_TOKEN = originalToken;
    rmSync(desktop, { recursive: true, force: true });
    rmSync(work, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }, 30_000);

  test("the tool table arrives as OpenCode tools, one per plugin tool", async () => {
    // The plugin set starts asynchronously; wait for it, because a table read
    // that raced the start is exactly the empty table the shim must tolerate.
    for (let i = 0; i < 300; i++) {
      const listing = (await (await fetch(`${base}/plugins`)).json()) as {
        plugins: { id: string; state: string }[];
      };
      if (listing.plugins.filter((p) => p.state === "running").length >= 2) break;
      await Bun.sleep(50);
    }
    withService(base);
    const plugin: Shim = await loadShim();
    const names = Object.keys(plugin.tool);
    expect(names).toContain("dev_start");
    expect(names).toContain("echo_say");
    // Every registered tool carries a description OpenCode can show and an
    // args object it can validate against.
    for (const name of names) {
      const tool = plugin.tool[name]!;
      expect(typeof tool.description).toBe("string");
      expect(tool.description.length).toBeGreaterThan(0);
      expect(typeof tool.args).toBe("object");
    }
  }, 60_000);

  test("the legacy shim lists every browser tool under its own name", async () => {
    // OpenCode 1 has no Code Mode and no built-in `browser` namespace: these
    // stay direct, unprefixed tools. Every one must arrive — the v2 shim needs
    // a `strata` namespace only because OpenCode 2 claims some of these names.
    const enabled = await fetch(`${base}/plugins/browser/lifecycle`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "enable" }),
    });
    expect(enabled.status).toBe(200);
    for (let i = 0; i < 200; i++) {
      const listing = (await (await fetch(`${base}/plugins`)).json()) as {
        plugins: { id: string; state: string }[];
      };
      if (listing.plugins.some((p) => p.id === "browser" && p.state === "running")) break;
      await Bun.sleep(50);
    }
    withService(base);
    const plugin: Shim = await loadShim();
    const browser = Object.keys(plugin.tool)
      .filter((name) => name.startsWith("browser_"))
      .sort();
    expect(browser).toEqual(
      [
        "browser_status",
        "browser_tabs",
        "browser_history",
        "browser_doctor",
        "browser_list_frames",
        "browser_activate",
        "browser_set_files",
        "browser_drop_files",
        "browser_text_events",
        "browser_snapshot_page",
        "browser_wait_for",
        "browser_wait_response",
        "browser_assert",
        "browser_batch",
        "browser_click_element",
        "browser_hover_element",
        "browser_drag_element",
        "browser_fill_element",
        "browser_insert_html",
        "browser_press_key",
        "browser_scroll_page",
        "browser_open",
        "browser_navigate_page",
        "browser_take_screenshot",
        "browser_console_messages",
        "browser_network",
        "browser_downloads",
        "browser_paste_secret",
        "browser_release",
        "browser_handoff",
        "browser_close",
        "browser_read_text",
        "browser_evaluate_script",
        "browser_resize",
        "browser_emulate",
        "browser_route",
        "browser_unroute",
        "browser_record_trace",
        "browser_save_pdf",
      ].sort(),
    );
  }, 60_000);

  test("execute forwards the session and the input, and returns the plugin's text", async () => {
    withService(base);
    const plugin: Shim = await loadShim();
    const say = plugin.tool["echo_say"]!;
    const answer = await say.execute({ text: "through the shim" }, { sessionID: "opencode:ses_shim" });
    expect(answer).toBe("through the shim");
  }, 60_000);

  test("a tool that fails comes back as the plugin's message, not a crash", async () => {
    withService(base);
    const plugin: Shim = await loadShim();
    const start = plugin.tool["dev_start"]!;
    // A session with no workspace cannot run a command; the reason is what the
    // model needs to read, and it must arrive as a string.
    const answer = await start.execute({ command: "true" }, { sessionID: "opencode:no-workspace" });
    expect(typeof answer).toBe("string");
    expect(answer).toMatch(/workspace/);
  }, 60_000);

  test("the before-tool hook forwards a refusal, under the ids OpenCode uses", async () => {
    withService(base);
    const plugin: Shim = await loadShim();
    const before = plugin["tool.execute.before"];

    // The echo plugin refuses a shell command literally called "deny".
    let message = "";
    try {
      await before({ tool: "bash", sessionID: "opencode:ses_shim" }, { args: { command: "deny" } });
    } catch (e) {
      message = e instanceof Error ? e.message : String(e);
    }
    expect(message).toMatch(/echo plugin refused/);

    // And an ordinary command passes.
    await expect(
      before({ tool: "bash", sessionID: "opencode:ses_shim" }, { args: { command: "ls" } }),
    ).resolves.toBeUndefined();

    // `powershell` is what Windows registers, and the dev plugin's
    // Start-Process guard is the case that matters there. The shim must
    // forward it as the id the backend reported, untouched.
    let detached = "";
    try {
      await before(
        { tool: "powershell", sessionID: "opencode:ses_shim" },
        { args: { command: "Start-Process -WindowStyle Hidden cmd" } },
      );
    } catch (e) {
      detached = e instanceof Error ? e.message : String(e);
    }
    expect(detached).toMatch(/Do not detach a process/);
  }, 60_000);

  test("the system prompt is appended once, not once per call", async () => {
    withService(base);
    const plugin: Shim = await loadShim();
    const system = ["You are the subagent."];
    await plugin["experimental.chat.system.transform"]({ sessionID: "opencode:ses_shim" }, { system });
    expect(system).toHaveLength(1);
    expect(system[0]).toContain("You are the subagent.");
    expect(system[0]).toContain("## Choose the execution tool");

    const afterFirst = [...system];
    await plugin["experimental.chat.system.transform"]({ sessionID: "opencode:ses_shim" }, { system });
    // A transform that runs twice in one request must not double the guidance.
    expect(system).toEqual(afterFirst);
  }, 60_000);

  test("several system fragments become the one leading entry", async () => {
    // The shell is named but cannot answer, so nothing is contributed and the
    // fold is the whole of what this turn does.
    withService("http://127.0.0.1:1");
    const plugin: Shim = await loadShim();
    const system = ["You are the subagent.", "Follow the repository rules."];
    await plugin["experimental.chat.system.transform"]({ sessionID: "opencode:ses_shim" }, { system });
    expect(system).toEqual(["You are the subagent.\n\nFollow the repository rules."]);

    // An entry that is not a string is a shape this server does not send. It is
    // left alone rather than dropped, because this shim cannot read it.
    const mixed = ["You are the subagent.", { type: "text", text: "not a string entry" }];
    await plugin["experimental.chat.system.transform"](
      { sessionID: "opencode:ses_shim" },
      { system: mixed as unknown as string[] },
    );
    expect(mixed).toEqual(["You are the subagent.", { type: "text", text: "not a string entry" }]);
  }, 30_000);

  test("a service that cannot answer fails open on the hook", async () => {
    // Between the check and the call the service can go away. The call itself
    // will report that; the guard must not turn it into a confusing refusal.
    withService("http://127.0.0.1:1");
    const plugin: Shim = await loadShim();
    await expect(
      plugin["tool.execute.before"]({ tool: "bash", sessionID: "opencode:ses_shim" }, { args: { command: "deny" } }),
    ).resolves.toBeUndefined();
  }, 30_000);
});

test("a stale shim token retries once from the handshake instead of reporting unauthorized", async () => {
  const desktop = mkdtempSync(join(tmpdir(), "strata-shim-token-"));
  const work = mkdtempSync(join(tmpdir(), "strata-shim-token-work-"));
  const svc = startService({
    db: ":memory:",
    port: 0,
    desktopDir: desktop,
    apiToken: "fresh-service-token",
    plugins: echoPlugin(),
  });
  const base = `http://127.0.0.1:${svc.port}`;
  // The shim is installed beside the handshake file as `<config>/plugin/...`;
  // in this checkout the plugin file lives in `<repo>/plugins/`.
  const handshake = join(import.meta.dir, "..", "..", "..", "strata-service.json");
  writeFileSync(handshake, JSON.stringify({ url: base, token: "fresh-service-token", pid: 1 }));
  try {
    withService(base, "stale-service-token");
    const plugin = await loadShim();
    expect(Object.keys(plugin.tool)).toContain("echo_say");

    const v2Specifier = ["..", "..", "..", "plugins", "strata-shim-v2.ts"].join("/");
    const v2 = (await import(/* @vite-ignore */ v2Specifier)) as {
      default: { setup(ctx: unknown): Promise<void> };
    };
    const added: unknown[] = [];
    await v2.default.setup({
      tool: {
        async transform(fn: (editor: { add(tool: unknown): void }) => void) {
          fn({ add: (tool) => added.push(tool) });
        },
      },
    });
    expect(added.length).toBeGreaterThan(0);
  } finally {
    svc.stop();
    rmSync(handshake, { force: true });
    rmSync(desktop, { recursive: true, force: true });
    rmSync(work, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    if (originalUrl === undefined) delete process.env.STRATA_SERVICE_URL;
    else process.env.STRATA_SERVICE_URL = originalUrl;
    if (originalToken === undefined) delete process.env.STRATA_API_TOKEN;
    else process.env.STRATA_API_TOKEN = originalToken;
  }
});

test("v1 shim converts JSON Schema to a Zod v4 raw shape when OpenCode's zod v4 is present", async () => {
  const desktop = mkdtempSync(join(tmpdir(), "strata-shim-zod-"));
  const xdg = mkdtempSync(join(tmpdir(), "strata-shim-xdg-"));
  const zodDir = join(xdg, "opencode", "node_modules", "zod");
  const { mkdirSync } = await import("node:fs");
  mkdirSync(zodDir, { recursive: true });
  // Minimal Zod v4 stub exposing `_zod` so the shim takes its Zod v4 path
  // without depending on zod v4 being installed in this workspace.
  writeFileSync(
    join(zodDir, "index.js"),
    `
function node(kind, extra = {}) {
  const s = {
    _zod: { def: { type: kind, ...extra } },
    optional() { return node("optional", { inner: s, description: s.description }); },
    describe(d) { return Object.assign(node(kind, extra), { description: d }); },
    int() { return node("int", extra); },
    min(n) { return node(kind, { ...extra, min: n }); },
    max(n) { return node(kind, { ...extra, max: n }); },
    passthrough() { return node(kind, { ...extra, passthrough: true }); },
    catchall(c) { return node(kind, { ...extra, catchall: c }); },
  };
  return s;
}
export const z = {
  string: () => node("string"),
  number: () => node("number"),
  boolean: () => node("boolean"),
  null: () => node("null"),
  unknown: () => node("unknown"),
  literal: (v) => node("literal", { value: v }),
  enum: (values) => node("enum", { values }),
  array: (item) => node("array", { item }),
  object: (shape) => node("object", { shape }),
  record: (k, v) => node("record", { k, v }),
  union: (options) => node("union", { options }),
};
export default z;
`,
  );
  const svc = startService({ db: ":memory:", port: 0, desktopDir: desktop, plugins: echoPlugin() });
  const base = `http://127.0.0.1:${svc.port}`;
  const prevXdg = process.env.XDG_CONFIG_HOME;
  try {
    for (let i = 0; i < 200; i++) {
      const listing = (await (await fetch(`${base}/plugins`)).json()) as {
        plugins: { id: string; state: string }[];
      };
      if (listing.plugins.some((p) => p.id === "sessions" && p.state === "running")) break;
      await Bun.sleep(25);
    }
    process.env.XDG_CONFIG_HOME = xdg;
    withService(base);
    const plugin = await loadShim();
    const listArgs = plugin.tool["sessions_list"]!.args as Record<
      string,
      { _zod?: { def: { type: string; inner?: { _zod?: { def: { type: string; values?: string[] } } } } }; description?: string }
    >;
    expect("properties" in listArgs).toBe(false);
    expect(Object.keys(listArgs).sort()).toEqual(["created_by", "cursor", "limit", "roots_only"]);
    expect(listArgs.created_by?._zod?.def.type).toBe("optional");
    expect(listArgs.created_by?._zod?.def.inner?._zod?.def).toMatchObject({ type: "enum", values: ["current"] });

    const readArgs = plugin.tool["sessions_read"]!.args as Record<
      string,
      { _zod?: { def: { type: string; inner?: { _zod?: { def: { type: string; values?: string[] } } } } } }
    >;
    expect(readArgs.session_id?._zod?.def.type).toBe("string");
    expect(readArgs.match?._zod?.def.type).toBe("optional");
    expect(readArgs.match?._zod?.def.inner?._zod?.def).toMatchObject({ type: "enum", values: ["all", "any"] });
  } finally {
    svc.stop();
    if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prevXdg;
    if (originalUrl === undefined) delete process.env.STRATA_SERVICE_URL;
    else process.env.STRATA_SERVICE_URL = originalUrl;
    if (originalToken === undefined) delete process.env.STRATA_API_TOKEN;
    else process.env.STRATA_API_TOKEN = originalToken;
    rmSync(desktop, { recursive: true, force: true });
    rmSync(xdg, { recursive: true, force: true });
  }
});
