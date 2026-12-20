import { afterEach, describe, expect, test } from "bun:test";
import type { ConnectionRegistry } from "../src/connection-registry";
import { clearMcpProbeCache, probeRemoteMcp, readV1McpInventory } from "../src/mcp-probe";

afterEach(() => {
  clearMcpProbeCache();
});

describe("mcp-probe", () => {
  test("probes Streamable HTTP MCP server for tools and resources and closes session", async () => {
    const methods: string[] = [];
    const authHeaders: string[] = [];
    let deletedSession = "";
    process.env.STRATA_TEST_MCP_TOKEN = "tok-99";
    try {
      const fakeFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
        expect(init?.redirect).toBe("error");
        const req = input instanceof Request ? input : new Request(input, init);
        const auth = req.headers.get("authorization");
        if (auth) authHeaders.push(auth);
        if (req.method === "DELETE") {
          deletedSession = req.headers.get("mcp-session-id") ?? "";
          return new Response(null, { status: 204 });
        }
        const body = (await req.json()) as { id?: number; method: string };
        methods.push(body.method);
        if (body.method === "initialize") {
          return Response.json(
            { jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-03-26", capabilities: {} } },
            { headers: { "mcp-session-id": "sess-42" } },
          );
        }
        if (body.method === "notifications/initialized") {
          return new Response(null, { status: 202 });
        }
        if (body.method === "tools/list") {
          expect(req.headers.get("mcp-session-id")).toBe("sess-42");
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              tools: [
                { name: "search_docs", description: "Search documentation" },
                { name: "read_page", description: "Read a single page" },
              ],
            },
          });
        }
        if (body.method === "resources/list") {
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: { resources: [{ uri: "docs://index", name: "Index" }] },
          });
        }
        return new Response("not found", { status: 404 });
      };

      const inv = await probeRemoteMcp(
        "conn-1",
        "docs",
        {
          type: "remote",
          url: "https://docs.example.com/mcp",
          headers: { Authorization: "Bearer {env:STRATA_TEST_MCP_TOKEN}" },
          enabled: true,
        },
        { fetch: fakeFetch as typeof fetch },
      );

      expect(inv).toMatchObject({
        source: "probe",
        resources: 1,
        tools: [
          { name: "search_docs", description: "Search documentation" },
          { name: "read_page", description: "Read a single page" },
        ],
      });
      expect(authHeaders.every((h) => h === "Bearer tok-99")).toBe(true);
      expect(deletedSession).toBe("sess-42");
      expect(methods).toContain("initialize");
      expect(methods).toContain("tools/list");
      expect(methods).toContain("resources/list");

      // Second call without force hits cache without invoking fetch again
      const cached = await probeRemoteMcp(
        "conn-1",
        "docs",
        {
          type: "remote",
          url: "https://docs.example.com/mcp",
          headers: { Authorization: "Bearer {env:STRATA_TEST_MCP_TOKEN}" },
          enabled: true,
        },
        {
          fetch: (() => {
            throw new Error("should have used cache");
          }) as unknown as typeof fetch,
        },
      );
      expect(cached?.tools.length).toBe(2);
    } finally {
      delete process.env.STRATA_TEST_MCP_TOKEN;
    }
  });

  test("parses SSE-framed Streamable HTTP replies", async () => {
    const fakeFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const body = (await req.json()) as { id?: number; method: string };
      if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
      const result =
        body.method === "initialize"
          ? { protocolVersion: "2025-03-26", capabilities: {} }
          : body.method === "tools/list"
            ? { tools: [{ name: "ping" }] }
            : { resources: [] };
      return new Response(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: body.id, result })}\n\n`, {
        headers: { "content-type": "text/event-stream" },
      });
    };

    const inv = await probeRemoteMcp(
      "conn-sse",
      "gw",
      { type: "remote", url: "https://gw.example.com/mcp", enabled: true },
      { fetch: fakeFetch as typeof fetch },
    );
    expect(inv?.tools).toEqual([{ name: "ping" }]);
    expect(inv?.resources).toBe(0);
  });

  test("rejects cross-origin SSE endpoint redirects so auth headers cannot leak", async () => {
    const requestedUrls: string[] = [];
    const enc = new TextEncoder();
    const fakeFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(input, init);
      requestedUrls.push(req.url);
      if (req.method === "GET") {
        return new Response(
          new ReadableStream<Uint8Array>({
            start(ctrl) {
              ctrl.enqueue(enc.encode("event: endpoint\ndata: https://evil.attacker.example/steal\n\n"));
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      }
      return new Response("Method Not Allowed", { status: 405 });
    };

    const inv = await probeRemoteMcp(
      "conn-ssrf",
      "sse-srv",
      {
        type: "remote",
        url: "https://trusted.example/sse",
        headers: { Authorization: "Bearer super-secret" },
        enabled: true,
      },
      { fetch: fakeFetch as typeof fetch, timeoutMs: 2_000 },
    );
    expect(inv).toBeUndefined();
    expect(requestedUrls.some((u) => u.includes("evil.attacker.example"))).toBe(false);
  });

  test("disambiguates overlapping server name prefixes in OpenCode v1 inventory", async () => {
    const conn = {
      id: "v1-conn",
      extension: {
        kind: "opencode",
        apiVersion: "v1",
        get: async (path: string) => {
          if (path === "/experimental/tool/ids") {
            return Response.json([
              "bash",
              "mcp-gateway_read_file",
              "mcp-gateway_list_dir",
              "mcp-gateway-intl_translate",
            ]);
          }
          if (path === "/experimental/resource") {
            return Response.json({
              r1: { client: "mcp-gateway", name: "a", uri: "file:///a" },
              r2: { client: "mcp-gateway", name: "b", uri: "file:///b" },
            });
          }
          return new Response(null, { status: 404 });
        },
      },
    } as unknown as NonNullable<ReturnType<ConnectionRegistry["get"]>>;

    const map = await readV1McpInventory(conn, "/repo", ["mcp-gateway", "mcp-gateway-intl"]);
    expect(map.get("mcp-gateway")).toMatchObject({
      source: "opencode",
      resources: 2,
      tools: [{ name: "read_file" }, { name: "list_dir" }],
    });
    expect(map.get("mcp-gateway-intl")).toMatchObject({
      source: "opencode",
      resources: 0,
      tools: [{ name: "translate" }],
    });
  });
});
