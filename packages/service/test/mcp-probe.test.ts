import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { clearMcpProbeCache, probeMcp, probeRemoteMcp } from "../src/mcp-probe";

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
          expect(req.headers.get("mcp-protocol-version")).toBe("2025-03-26");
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
          expect(req.headers.get("mcp-protocol-version")).toBe("2025-03-26");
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

  test("probes a local stdio MCP server, following tools/list pages", async () => {
    const fixture = join(import.meta.dir, "mcp-stdio-fixture.mjs");
    const inv = await probeMcp(
      "conn-local",
      "probe-local",
      {
        type: "local",
        command: [process.execPath, fixture],
        environment: { PROBE_GREETING: "hi" },
        enabled: true,
      },
      { timeoutMs: 5_000 },
    );
    expect(inv).toMatchObject({
      source: "probe",
      resources: 1,
      tools: [
        { name: "alpha", description: "Alpha tool" },
        { name: "beta", description: "Beta tool" },
      ],
    });
  });

  test("returns nothing when a local MCP server never answers", async () => {
    const inv = await probeMcp(
      "conn-hang",
      "hanging",
      { type: "local", command: [process.execPath, "-e", "setInterval(() => {}, 1000)"], enabled: true },
      { timeoutMs: 300 },
    );
    expect(inv).toBeUndefined();
  });
});
