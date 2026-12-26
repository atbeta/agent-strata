import { afterAll, describe, expect, test } from "bun:test";
import { OPENCODE_EXTENSION_PATHS, opencodeExtension } from "../src/opencode-extension";

describe("opencode extension", () => {
  const seen: { path: string; query: string; auth: string | null }[] = [];
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      seen.push({ path: url.pathname, query: url.search, auth: req.headers.get("authorization") });
      if (url.pathname === "/find/file" && !url.searchParams.get("query"))
        return Response.json({ error: "query required" }, { status: 400 });
      if (url.pathname === "/lsp") return Response.redirect(new URL("/path", req.url).href, 302);
      if (url.pathname === "/mcp") return new Promise<Response>(() => {});
      return Response.json({ path: url.pathname, directory: url.searchParams.get("directory") });
    },
  });
  afterAll(() => upstream.stop(true));
  const baseUrl = `http://127.0.0.1:${upstream.port}`;

  test("a read goes to the same path with the caller's query and strata's directory", async () => {
    const ext = opencodeExtension({ baseUrl, directory: "/conn" });
    const res = await ext.get(
      "/find/file",
      new URLSearchParams({ query: "driver", limit: "5", directory: "/elsewhere" }),
      "/repo",
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ path: "/find/file", directory: "/repo" });
    const q = new URLSearchParams(seen.at(-1)!.query);
    expect(q.get("query")).toBe("driver");
    expect(q.get("limit")).toBe("5");
    expect(q.getAll("directory")).toEqual(["/repo"]);
  });

  test("a v2 list response is unwrapped to the v1 array shape", async () => {
    const ext = opencodeExtension({
      baseUrl: "http://fake",
      apiVersion: "v2",
      fetch: (async () => Response.json({ location: { directory: "/repo" }, data: [{ name: "init" }] })) as unknown as typeof fetch,
    });
    const res = await ext.get("/command", new URLSearchParams());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([{ name: "init" }]);
  });

  test("without a session directory the connection's own is used, and none at all is fine", async () => {
    await opencodeExtension({ baseUrl, directory: "/conn" }).get("/vcs", new URLSearchParams());
    expect(new URLSearchParams(seen.at(-1)!.query).get("directory")).toBe("/conn");
    await opencodeExtension({ baseUrl, directory: "/conn" }).get("/vcs", new URLSearchParams(), "");
    expect(new URLSearchParams(seen.at(-1)!.query).get("directory")).toBe("/conn");
    await opencodeExtension({ baseUrl: `${baseUrl}/` }).get(
      "/vcs",
      new URLSearchParams({ directory: "/sneaky", workspace: "wrk_other" }),
    );
    expect(seen.at(-1)).toMatchObject({ path: "/vcs", query: "" });
  });

  test("the server's basic auth pair rides along", async () => {
    await opencodeExtension({ baseUrl, username: "opencode", password: "pw" }).get("/path", new URLSearchParams());
    expect(seen.at(-1)!.auth).toBe(`Basic ${btoa("opencode:pw")}`);
    await opencodeExtension({ baseUrl }).get("/path", new URLSearchParams());
    expect(seen.at(-1)!.auth).toBeNull();
  });

  test("the server's own error status comes back as is", async () => {
    const res = await opencodeExtension({ baseUrl }).get("/find/file", new URLSearchParams());
    expect(res.status).toBe(400);
  });

  test("a redirect is not followed with the server's credentials", async () => {
    const ext = opencodeExtension({ baseUrl, username: "opencode", password: "pw" });
    await expect(ext.get("/lsp", new URLSearchParams())).rejects.toThrow();
  });

  test("a caller that goes away cancels the read", async () => {
    const gone = new AbortController();
    const read = opencodeExtension({ baseUrl }).get("/mcp", new URLSearchParams(), undefined, gone.signal);
    gone.abort();
    await expect(read).rejects.toThrow();
  });

  test("a path off the list never leaves strata", async () => {
    const before = seen.length;
    const res = await opencodeExtension({ baseUrl }).get("/config", new URLSearchParams());
    expect(res.status).toBe(404);
    expect(seen.length).toBe(before);
    expect(OPENCODE_EXTENSION_PATHS.has("/config")).toBe(false);
    expect(OPENCODE_EXTENSION_PATHS.has("/command")).toBe(true);
  });

  test("a terminal server that refuses the request says why", async () => {
    const ext = opencodeExtension({
      baseUrl: "http://fake",
      fetch: (async () => new Response("no", { status: 401 })) as unknown as typeof fetch,
    });
    // A wrong password used to read as "terminal failed" — a broken server.
    await expect(ext.terminal?.list("/repo")).rejects.toThrow(/password/);
  });

  test("v2 file routes use the fs api and the shapes the file browser reads", async () => {
    const hits: string[] = [];
    const ext = opencodeExtension({
      baseUrl: "http://fake",
      apiVersion: "v2",
      directory: "/repo",
      fetch: (async (input: Request | URL | string) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        hits.push(`${url.pathname}${url.search}`);
        if (url.pathname === "/api/fs/list") {
          return Response.json({
            location: { directory: "/repo" },
            data: [
              { path: "src/", type: "directory" },
              { path: "readme.md", type: "file" },
            ],
          });
        }
        if (url.pathname === "/api/fs/read/readme.md") {
          return new Response("# hi\n", { headers: { "content-type": "text/markdown" } });
        }
        if (url.pathname === "/api/fs/find") {
          return Response.json({ location: { directory: "/repo" }, data: [{ path: "readme.md", type: "file" }] });
        }
        return new Response("no", { status: 404 });
      }) as typeof fetch,
    });
    const listed = await ext.get("/file", new URLSearchParams({ path: "" }), "/repo");
    expect(await listed.json()).toEqual([
      { name: "src", path: "src", absolute: "/repo/src", type: "directory", ignored: false },
      { name: "readme.md", path: "readme.md", absolute: "/repo/readme.md", type: "file", ignored: false },
    ]);
    expect(hits[0]).toContain("/api/fs/list");
    expect(decodeURIComponent(hits[0]!)).toContain("location[directory]=/repo");
    const body = await ext.get("/file/content", new URLSearchParams({ path: "readme.md" }), "/repo");
    expect(await body.json()).toEqual({ type: "text", content: "# hi\n", mimeType: "text/markdown" });
    const found = await ext.get("/find/file", new URLSearchParams({ query: "readme", limit: "20" }), "/repo");
    expect(await found.json()).toEqual(["readme.md"]);
    const blocked = await ext.get("/file/content", new URLSearchParams({ path: "../secrets" }), "/repo");
    expect(blocked.status).toBe(404);
    expect(hits.some((hit) => hit.includes("secrets"))).toBe(false);
  });

  test("v2 workspace reads use location and the shapes the panels already read", async () => {
    const hits: string[] = [];
    const ext = opencodeExtension({
      baseUrl: "http://fake",
      apiVersion: "v2",
      fetch: (async (input: Request | URL | string) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        hits.push(`${url.pathname}${url.search}`);
        if (url.pathname === "/api/vcs") {
          return Response.json({ location: { directory: "/repo" }, data: { branch: { current: "main", default: "main" } } });
        }
        if (url.pathname === "/api/vcs/diff") {
          return Response.json({ location: { directory: "/repo" }, data: [] });
        }
        if (url.pathname === "/api/mcp") {
          return Response.json({
            location: { directory: "/repo" },
            data: [{ name: "mcp-gateway", status: { status: "connected" } }],
          });
        }
        if (url.pathname === "/api/skill") {
          return Response.json({
            location: { directory: "/repo" },
            data: [{ name: "OpenCode", path: "/repo/.opencode/skill/opencode/SKILL.md", content: "hi" }],
          });
        }
        if (url.pathname === "/api/config/shell") {
          return Response.json([{ name: "zsh", path: "/bin/zsh", acceptable: true }]);
        }
        return new Response("no", { status: 404 });
      }) as typeof fetch,
    });
    expect(await (await ext.get("/vcs", new URLSearchParams(), "/repo")).json()).toEqual({
      branch: "main",
      default_branch: "main",
    });
    expect(decodeURIComponent(hits[0]!)).toContain("location[directory]=/repo");
    await ext.get("/vcs/diff", new URLSearchParams({ mode: "git" }), "/repo");
    expect(hits[1]).toContain("mode=working");
    expect(await (await ext.get("/mcp", new URLSearchParams(), "/repo")).json()).toEqual({
      "mcp-gateway": { status: "connected" },
    });
    expect(await (await ext.get("/skill", new URLSearchParams(), "/repo")).json()).toEqual([
      { name: "OpenCode", path: "/repo/.opencode/skill/opencode/SKILL.md", content: "hi", location: "/repo/.opencode/skill/opencode/SKILL.md" },
    ]);
    expect(await ext.terminal?.shells("/repo")).toEqual([{ name: "zsh", path: "/bin/zsh", acceptable: true }]);
    expect(hits.at(-1)).toContain("/api/config/shell");
  });

  test("v2 providers use integrations for methods and credentials", async () => {
    const bodies: Record<string, unknown>[] = [];
    const ext = opencodeExtension({
      baseUrl: "http://fake",
      apiVersion: "v2",
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
        if (init?.body) bodies.push(JSON.parse(String(init.body)));
        if (url.pathname === "/api/provider") {
          return Response.json({ all: [{ id: "anthropic", name: "Anthropic" }], connected: ["anthropic"] });
        }
        if (url.pathname === "/api/integration") {
          return Response.json([
            {
              id: "anthropic",
              name: "Anthropic",
              methods: [
                { type: "key", label: "API key" },
                { id: "claude", type: "oauth", label: "Claude Max" },
              ],
              connections: [{ type: "credential", id: "cred_1", method: "key", label: "main" }],
            },
          ]);
        }
        if (url.pathname === "/api/integration/oauth/connect") {
          return Response.json({
            attemptID: "attempt_1",
            url: "https://auth.example/start",
            mode: "code",
            instructions: "paste the code",
          });
        }
        if (url.pathname === "/api/integration/oauth/status") return Response.json({ status: "complete" });
        if (url.pathname === "/api/integration/oauth/complete") return Response.json(true);
        if (url.pathname === "/api/integration/connect/key") return Response.json(true);
        if (url.pathname === "/api/credential/remove") return Response.json(true);
        return new Response("no", { status: 404 });
      }) as typeof fetch,
    });
    const providers = ext.providers!;
    expect(await providers.list()).toEqual([
      {
        id: "anthropic",
        name: "Anthropic",
        connected: true,
        methods: [
          { index: 0, type: "api", label: "API key" },
          { index: 1, type: "oauth", label: "Claude Max" },
        ],
        canKey: true,
      },
    ]);
    expect(await providers.authorize("anthropic", 1, undefined)).toEqual({
      url: "https://auth.example/start",
      method: "code",
      instructions: "paste the code",
      attempt: "attempt_1",
    });
    await providers.callback("anthropic", 1, undefined, undefined, "attempt_1");
    await providers.callback("anthropic", 1, "code", undefined, "attempt_1");
    await providers.setKey("anthropic", "secret");
    await providers.remove("anthropic");
    expect(bodies).toContainEqual({ attemptID: "attempt_1", code: "code" });
    expect(bodies).toContainEqual({ key: "secret" });
    expect(bodies).toContainEqual({ credentialID: "cred_1" });
  });

  test("reloadPlugins calls location/reload on v2 and global/dispose on v1", async () => {
    const calls: { method: string; path: string }[] = [];
    const mockFetch = (status = 204): typeof fetch =>
      (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
        calls.push({ method: init?.method ?? "GET", path: `${url.pathname}${url.search}` });
        return new Response(status === 204 ? null : "true", { status });
      }) as typeof fetch;

    await opencodeExtension({ baseUrl: "http://fake", apiVersion: "v2", fetch: mockFetch(204) }).reloadPlugins?.();
    await opencodeExtension({ baseUrl: "http://fake", apiVersion: "v1", fetch: mockFetch(200) }).reloadPlugins?.();
    expect(calls).toEqual([
      { method: "POST", path: "/api/location/reload" },
      { method: "POST", path: "/global/dispose" },
    ]);

    await expect(
      opencodeExtension({ baseUrl: "http://fake", apiVersion: "v2", fetch: mockFetch(500) }).reloadPlugins?.(),
    ).rejects.toThrow(/reload failed \(500\)/);
  });

  test("v1 vcs, mcp, and skill responses pass through verbatim", async () => {
    const ext = opencodeExtension({
      baseUrl: "http://fake",
      apiVersion: "v1",
      fetch: (async (input: Request | URL | string) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        if (url.pathname === "/vcs") return Response.json({ branch: "main", default_branch: "main" });
        if (url.pathname === "/mcp") return Response.json({ gateway: { status: "connected" } });
        if (url.pathname === "/skill") {
          return Response.json([{ name: "OpenCode", location: "/repo/.opencode/skill/SKILL.md" }]);
        }
        return new Response("no", { status: 404 });
      }) as typeof fetch,
    });
    expect(await (await ext.get("/vcs", new URLSearchParams(), "/repo")).json()).toEqual({
      branch: "main",
      default_branch: "main",
    });
    expect(await (await ext.get("/mcp", new URLSearchParams(), "/repo")).json()).toEqual({
      gateway: { status: "connected" },
    });
    expect(await (await ext.get("/skill", new URLSearchParams(), "/repo")).json()).toEqual([
      { name: "OpenCode", location: "/repo/.opencode/skill/SKILL.md" },
    ]);
  });

  test("v2 reshaped JSON responses do not forward stale content-length or content-encoding headers", async () => {
    const ext = opencodeExtension({
      baseUrl: "http://fake",
      apiVersion: "v2",
      fetch: (async () =>
        new Response(JSON.stringify({ location: { directory: "/repo" }, data: [{ name: "init" }] }), {
          status: 200,
          headers: {
            "content-type": "application/json",
            "content-length": "9999",
            "content-encoding": "gzip",
          },
        })) as unknown as typeof fetch,
    });
    const res = await ext.get("/command", new URLSearchParams());
    expect(res.status).toBe(200);
    expect(res.headers.get("content-encoding")).toBeNull();
    expect(res.headers.get("content-length")).toBeNull();
    expect(await res.json()).toEqual([{ name: "init" }]);
  });
});
