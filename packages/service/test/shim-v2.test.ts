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
    }
  }, 60_000);

  test("every answer is an object with an output, because code mode reads it that way", async () => {
    withService(base);
    const shim = await loadShim();
    const { ctx, tools } = fakeEditor();
    await shim.setup(ctx);
    const say = tools.find((t) => t.name === "echo_say")!;
    expect(say).toBeDefined();

    const answer = await say.execute({ text: "through the v2 shim" }, { id: "call-1", sessionID: "opencode:ses_shim_v2" });

    // OpenCode 2 reads the answer with `"output" in result`. A bare string
    // throws there, and the turn dies on a TypeError instead of on the tool.
    expect(typeof answer).not.toBe("string");
    expect(typeof (answer as { output?: unknown }).output).toBe("string");
    expect((answer as { output: string }).output).toBe("through the v2 shim");
    expect(() => "output" in (answer as object)).not.toThrow();
  }, 60_000);

  test("a tool that fails is an object with an output too", async () => {
    withService(base);
    const shim = await loadShim();
    const { ctx, tools } = fakeEditor();
    await shim.setup(ctx);
    const say = tools.find((t) => t.name === "echo_say")!;

    // The echo plugin refuses a tool it does not have. The reason has to reach
    // the model in the same shape as every other answer.
    const answer = await say.execute({ text: "no-such-tool" }, { id: "call-2", sessionID: "opencode:ses_shim_v2" });
    expect(typeof answer).not.toBe("string");
    expect(typeof (answer as { output?: unknown }).output).toBe("string");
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

  test("a service that cannot answer is an object with an output, not a crash", async () => {
    withService("http://127.0.0.1:1");
    const shim = await loadShim();
    const { ctx, tools } = fakeEditor();
    await shim.setup(ctx);
    const say = tools.find((t) => t.name === "echo_say")!;
    if (!say) return;
    const answer = await say.execute({ text: "hello" }, { id: "call-3", sessionID: "opencode:ses_shim_v2" });
    expect(typeof answer).not.toBe("string");
    expect(typeof (answer as { output?: unknown }).output).toBe("string");
  }, 60_000);
});
