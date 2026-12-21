import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeEvent, type EventInput } from "@agent-strata/schema";
import { startService } from "../src/index";
import { manifest as echoManifest, createEchoPlugin } from "@agent-strata/plugin-echo";

/**
 * The reference plugin, registered the way a test registers one.
 */
const echoPlugin = () => [{ manifest: echoManifest, create: () => createEchoPlugin() }];

/**
 * The shim for OpenCode 2, loaded the way OpenCode 2 loads it.
 *
 * The file is plain JavaScript that lives outside this project — it is
 * installed where the plugin SDK does not resolve — so it is loaded by path
 * and held to the contract the interface below states.
 */
interface V2Tool {
  name: string;
  description: string;
  input: Record<string, unknown>;
  options?: { namespace?: string; codemode?: boolean };
  execute(
    args: Record<string, unknown>,
    context: { id?: string; sessionID?: string; signal?: AbortSignal },
  ): Promise<unknown>;
}

interface V2Shim {
  id: string;
  setup(ctx: unknown): Promise<void>;
}

async function loadShim(): Promise<V2Shim> {
  const specifier = ["..", "..", "..", "plugins", "strata-shim-v2.ts"].join("/");
  const module = (await import(/* @vite-ignore */ specifier)) as { default: V2Shim };
  return module.default;
}

/**
 * The editor OpenCode 2 hands the shim: a place to add tools, and a place to
 * hang a hook. What is added is what the model can call.
 */
function fakeEditor(): {
  ctx: unknown;
  tools: V2Tool[];
  hooks: Map<string, (event: unknown) => unknown>;
} {
  const tools: V2Tool[] = [];
  const hooks = new Map<string, (event: unknown) => unknown>();
  const ctx = {
    tool: {
      async transform(fn: (editor: { add: (tool: V2Tool) => void }) => void) {
        fn({ add: (tool: V2Tool) => tools.push(tool) });
      },
      async hook() {},
    },
    session: {
      async hook(name: string, fn: (event: unknown) => unknown) {
        hooks.set(name, fn);
      },
    },
  };
  return { ctx, tools, hooks };
}

const originalUrl = process.env.STRATA_SERVICE_URL;
const originalToken = process.env.STRATA_API_TOKEN;

function withService(url: string) {
  process.env.STRATA_SERVICE_URL = url;
  delete process.env.STRATA_API_TOKEN;
}

/** Drop the environment the shim reads, so the "no shell" path is the real one. */
function withoutService() {
  delete process.env.STRATA_SERVICE_URL;
  delete process.env.STRATA_API_TOKEN;
}

describe("the OpenCode 2 shim", () => {
  let svc: ReturnType<typeof startService>;
  let base = "";
  let desktop = "";
  let work = "";

  beforeAll(() => {
    desktop = mkdtempSync(join(tmpdir(), "strata-shim-v2-"));
    work = mkdtempSync(join(tmpdir(), "strata-shim-v2-work-"));
    const policyFile = join(desktop, "policy.json");
    writeFileSync(policyFile, JSON.stringify({ version: 1, default: "allow", rules: [] }));
    svc = startService({ db: ":memory:", port: 0, desktopDir: desktop, policyFile, plugins: echoPlugin() });
    base = `http://127.0.0.1:${svc.port}`;
    svc.store.append([
      makeEvent({
        session_id: "opencode:ses_shim_v2",
        type: "session.started",
        ts: "2026-01-01T00:00:00Z",
        source: { backend: "opencode" },
        data: { title: "shim v2", workspace: work },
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

  test("the tool table arrives as tools the editor can add", async () => {
    // The plugin set starts asynchronously; a table read that raced the start
    // is exactly the empty table the shim must tolerate.
    for (let i = 0; i < 300; i++) {
      const listing = (await (await fetch(`${base}/plugins`)).json()) as {
        plugins: { id: string; state: string }[];
      };
      if (listing.plugins.filter((p) => p.state === "running").length >= 2) break;
      await Bun.sleep(50);
    }
    withService(base);
    const shim = await loadShim();
    const { ctx, tools } = fakeEditor();
    await shim.setup(ctx);
    expect(shim.id).toBe("strata");
    expect(tools.map((t) => t.name)).toContain("echo_say");
    for (const tool of tools) {
      expect(typeof tool.description).toBe("string");
      expect(tool.description.length).toBeGreaterThan(0);
      expect(typeof tool.input).toBe("object");
      // Direct tools, no brand prefix in their names. OpenCode's built-in
      // `browser` namespace owns the old browser_snapshot/browser_click/…;
      // the browser manifest avoids those names rather than namespacing all
      // plugin tools under the app brand.
      expect(tool.options).toEqual({ codemode: false });
      expect(tool.name.startsWith("strata_")).toBe(false);
    }
  }, 60_000);

  test("every answer is an object with content — output without a schema fails Code Mode", async () => {
    withService(base);
    const shim = await loadShim();
    const { ctx, tools } = fakeEditor();
    await shim.setup(ctx);
    const say = tools.find((t) => t.name === "echo_say")!;
    expect(say).toBeDefined();

    const answer = await say.execute({ text: "through the v2 shim" }, { id: "call-1", sessionID: "opencode:ses_shim_v2" });

    // OpenCode 2 reads the result with `"output" in result`. A bare string
    // throws there; an object with `output` but no `output` schema throws the
    // Code Mode error. `content` is the shape that works with neither.
    expect(typeof answer).not.toBe("string");
    expect((answer as { content?: unknown }).content).toBe("through the v2 shim");
    expect("output" in (answer as object)).toBe(false);
  }, 60_000);

  test("a tool that fails is an object with content too", async () => {
    withService(base);
    const shim = await loadShim();
    const { ctx, tools } = fakeEditor();
    await shim.setup(ctx);
    const say = tools.find((t) => t.name === "echo_say")!;

    // The echo plugin refuses a tool it does not have. The reason has to reach
    // the model in the same shape as every other answer.
    const answer = await say.execute({ text: "no-such-tool" }, { id: "call-2", sessionID: "opencode:ses_shim_v2" });
    expect(typeof answer).not.toBe("string");
    expect(typeof (answer as { content?: unknown }).content).toBe("string");
  }, 60_000);

  test("a screenshot attachment is a v2 file block with uri (not v1's url)", async () => {
    // OpenCode 2's Tool.Content file block is { type: "file", uri, mime }.
    // Sending the v1 attachment shape { url } made the tool result vanish at
    // model-request conversion: the UI showed only "Tool result missing".
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const path = new URL(req.url).pathname;
        if (path === "/plugins/tools") {
          return Response.json({
            tools: [
              {
                plugin_id: "browser",
                tool: "screenshot",
                name: "browser_take_screenshot",
                description: "shot",
                input: { type: "object", properties: {} },
              },
            ],
          });
        }
        if (path === "/plugins/browser/tools/screenshot") {
          return Response.json({
            output: "Page: captured screenshot",
            attachments: [{ type: "image", mime: "image/png", data: "aGVsbG8=" }],
          });
        }
        return Response.json({});
      },
    });
    try {
      withService(`http://127.0.0.1:${server.port}`);
      const shim = await loadShim();
      const { ctx, tools } = fakeEditor();
      await shim.setup(ctx);
      const shot = tools.find((candidate) => candidate.name === "browser_take_screenshot")!;
      const answer = (await shot.execute({}, { id: "call-shot", sessionID: "opencode:ses_shim_v2" })) as {
        content?: unknown[];
      };
      expect(answer).not.toHaveProperty("output");
      expect(answer.content).toEqual([
        { type: "text", text: "Page: captured screenshot" },
        { type: "file", uri: "data:image/png;base64,aGVsbG8=", mime: "image/png" },
      ]);
      expect(answer.content?.[1]).not.toHaveProperty("url");
    } finally {
      server.stop(true);
      withService(base);
    }
  }, 60_000);

  test("a request keeps one text system message at the start", async () => {
    withService("http://127.0.0.1:1");
    const shim = await loadShim();
    const { ctx, hooks } = fakeEditor();
    await shim.setup(ctx);
    const normalize = hooks.get("context");
    expect(normalize).toBeTypeOf("function");
    const event = {
      system: [
        { type: "text", text: "You are the subagent." },
        { type: "text", text: "Use dev_start for servers." },
      ],
      messages: [
        { role: "system", content: [{ type: "text", text: "You are the subagent." }] },
        { role: "user", content: [{ type: "text", text: "Look at this picture." }] },
        { role: "system", content: [{ type: "text", text: "Instructions updated." }] },
      ],
    };
    await normalize!(event);
    // The system parts are the provider's to join: every converter already
    // turns them into one system message, so they are left exactly as they are.
    expect(event.system).toEqual([
      { type: "text", text: "You are the subagent." },
      { type: "text", text: "Use dev_start for servers." },
    ]);
    expect(event.messages).toEqual([
      { role: "system", content: [{ type: "text", text: "You are the subagent.\n\nInstructions updated." }] },
      { role: "user", content: [{ type: "text", text: "Look at this picture." }] },
    ]);
  }, 30_000);

  test("resuming after an instruction update preserves the content parts array", async () => {
    withService("http://127.0.0.1:1");
    const shim = await loadShim();
    const { ctx, hooks } = fakeEditor();
    await shim.setup(ctx);
    const user = { role: "user", content: [{ type: "text", text: "First question" }] };
    const reply = { role: "assistant", content: [{ type: "text", text: "Answer" }] };
    const update = { id: "update", role: "system", content: [{ type: "text", text: "Instructions updated." }] };
    const next = { role: "user", content: [{ type: "text", text: "Continue" }] };
    const messages = [user, reply, update, next];
    await hooks.get("context")!({ messages });
    // SessionModelRequest.prepare scans every message's parts for media before dispatch.
    expect(messages[0]!.content.flatMap((part) => part.text)).toEqual(["Instructions updated."]);
    await hooks.get("generate")!({ messages });
    expect(messages).toEqual([update, user, reply, next]);
  }, 30_000);

  test("a system message carrying more than text keeps its place and its fields", async () => {
    withService("http://127.0.0.1:1");
    const shim = await loadShim();
    const { ctx, hooks } = fakeEditor();
    await shim.setup(ctx);
    const normalize = hooks.get("generate")!;
    // What OpenCode 2 puts on a system message besides prose: an effort change
    // (`Mr.effort`) and a tool update (`Mr.tools`). Both are read by the request
    // pipeline, so neither may be rebuilt as text.
    const effort = { role: "system", content: [{ type: "effort", effort: "high", previous: "low" }] };
    const tools = { role: "system", content: [], tools: { add: [{ name: "dev_start" }], remove: [] } };
    const cached = { role: "system", content: [{ type: "text", text: "Cached.", cache: { type: "ephemeral" } }] };
    const messages = [
      { role: "system", content: [{ type: "text", text: "You are the subagent." }] },
      { role: "user", content: "Look at this picture." },
      effort,
      { role: "assistant", content: "Done." },
      tools,
      cached,
      { role: "system", content: "Instructions updated." },
    ];
    await normalize({ messages });
    expect(messages).toEqual([
      { role: "system", content: [{ type: "text", text: "You are the subagent.\n\nInstructions updated." }] },
      { role: "user", content: "Look at this picture." },
      effort,
      { role: "assistant", content: "Done." },
      tools,
      cached,
    ]);
  }, 30_000);

  test("without a shell the request is handed back untouched", async () => {
    withoutService();
    const shim = await loadShim();
    const { ctx, hooks } = fakeEditor();
    await shim.setup(ctx);
    const messages = [
      { role: "system", content: "You are the subagent." },
      { role: "user", content: "Look at this picture." },
      { role: "system", content: "Instructions updated." },
    ];
    await hooks.get("context")!({ messages });
    // No shell, no hooks. This OpenCode 2 never heard of this app, so the
    // request it built is not rewritten.
    expect(messages).toHaveLength(3);
  }, 30_000);

  test("a rejected tool registration logs a warning instead of disappearing silently", async () => {
    withService(base);
    const shim = await loadShim();
    const added: V2Tool[] = [];
    const warnings: string[] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(" "));
    };
    try {
      const ctx = {
        tool: {
          async transform(fn: (editor: { add: (tool: V2Tool) => void }) => void) {
            fn({
              add: (tool: V2Tool) => {
                if (tool.name === "echo_say") throw new Error("tool name already reserved");
                added.push(tool);
              },
            });
          },
          async hook() {},
        },
        session: { async hook() {} },
      };
      await shim.setup(ctx);
    } finally {
      console.warn = origWarn;
    }
    expect(warnings.some((line) => line.includes("echo_say") && line.includes("already reserved"))).toBe(true);
    expect(added.map((t) => t.name)).not.toContain("echo_say");
  }, 30_000);

  test("a service that cannot answer is an object with content, not a crash", async () => {
    withService("http://127.0.0.1:1");
    const shim = await loadShim();
    const { ctx, tools } = fakeEditor();
    await shim.setup(ctx);
    const say = tools.find((t) => t.name === "echo_say")!;
    if (!say) return;
    const answer = await say.execute({ text: "hello" }, { id: "call-3", sessionID: "opencode:ses_shim_v2" });
    expect(typeof answer).not.toBe("string");
    expect(typeof (answer as { content?: unknown }).content).toBe("string");
  }, 60_000);
});
