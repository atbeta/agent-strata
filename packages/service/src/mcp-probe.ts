import { createHash } from "node:crypto";
import type { ConnectionRegistry } from "./connection-registry";
import type { ManagedMcpConfig } from "./mcp-config";

export interface McpToolSummary {
  name: string;
  description?: string;
}

export interface McpInventory {
  tools: McpToolSummary[];
  resources: number;
  source: "opencode" | "probe";
  probedAt: number;
}

const PROBE_TIMEOUT_MS = 5_000;
const CACHE_TTL_MS = 5 * 60_000;
const MAX_CACHE_ENTRIES = 64;
const MAX_TOOLS = 500;
const MAX_DESC_LEN = 2_000;

const probeCache = new Map<string, McpInventory>();

function setCachedInventory(key: string, inv: McpInventory): void {
  const now = Date.now();
  for (const [k, v] of probeCache) {
    if (now - v.probedAt > CACHE_TTL_MS) probeCache.delete(k);
  }
  while (probeCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = probeCache.keys().next().value;
    if (oldest === undefined) break;
    probeCache.delete(oldest);
  }
  probeCache.set(key, inv);
}

export function clearMcpProbeCache(): void {
  probeCache.clear();
}

function cacheKey(connectionId: string, name: string, config: ManagedMcpConfig): string {
  const hash = createHash("sha1")
    .update(JSON.stringify({ url: config.url, headers: config.headers ?? null }))
    .digest("hex")
    .slice(0, 12);
  return `${connectionId}:${name}:${hash}`;
}

export function getCachedMcpInventory(
  connectionId: string,
  name: string,
  config?: ManagedMcpConfig,
): McpInventory | undefined {
  if (!config || config.type !== "remote" || !config.url) return undefined;
  const key = cacheKey(connectionId, name, config);
  const hit = probeCache.get(key);
  if (!hit) return undefined;
  if (Date.now() - hit.probedAt > CACHE_TTL_MS) {
    probeCache.delete(key);
    return undefined;
  }
  return hit;
}

function expandEnvTemplates(value: string): string {
  return value.replace(/\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, key: string) => process.env[key] ?? "");
}

function normalizeHeaders(headers?: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headers) return out;
  for (const [k, v] of Object.entries(headers)) {
    const key = k.trim();
    if (!key) continue;
    out[key] = expandEnvTemplates(v);
  }
  return out;
}

function normalizeTools(raw: unknown): McpToolSummary[] {
  if (!Array.isArray(raw)) return [];
  const out: McpToolSummary[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const row = item as { name?: unknown; description?: unknown };
    if (typeof row.name !== "string" || !row.name.trim()) continue;
    const desc =
      typeof row.description === "string" && row.description.trim()
        ? row.description.trim().slice(0, MAX_DESC_LEN)
        : undefined;
    out.push({ name: row.name.trim(), ...(desc ? { description: desc } : {}) });
    if (out.length >= MAX_TOOLS) break;
  }
  return out;
}

function parseRpcPayload(text: string, contentType: string, targetId: number): Record<string, unknown> | undefined {
  if (contentType.includes("text/event-stream")) {
    let fallback: Record<string, unknown> | undefined;
    for (const block of text.split(/\r?\n\r?\n/)) {
      const dataLines = block
        .split(/\r?\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trimStart());
      if (dataLines.length === 0) continue;
      const payload = dataLines.join("\n").trim();
      if (!payload || payload === "[DONE]") continue;
      try {
        const parsed = JSON.parse(payload) as Record<string, unknown>;
        if (parsed && typeof parsed === "object") {
          if (parsed.id === targetId) return parsed;
          if (!fallback && ("result" in parsed || "error" in parsed)) fallback = parsed;
        }
      } catch {
        // skip non-JSON SSE frames
      }
    }
    return fallback;
  }
  try {
    const parsed = JSON.parse(text) as unknown;
    if (Array.isArray(parsed)) {
      const match = parsed.find((x) => x && typeof x === "object" && (x as { id?: unknown }).id === targetId);
      return match && typeof match === "object" ? (match as Record<string, unknown>) : undefined;
    }
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

async function probeStreamableHttp(
  url: string,
  baseHeaders: Record<string, string>,
  signal: AbortSignal,
  fetchFn: typeof fetch,
): Promise<{ tools: McpToolSummary[]; resources: number } | "try-sse" | undefined> {
  const sendRpc = async (
    id: number | undefined,
    method: string,
    params: Record<string, unknown>,
    sessionId?: string,
  ): Promise<{ status: number; sessionId?: string; rpc?: Record<string, unknown> }> => {
    const reqHeaders: Record<string, string> = {
      ...baseHeaders,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(sessionId ? { "mcp-session-id": sessionId } : {}),
    };
    const body =
      id === undefined
        ? { jsonrpc: "2.0", method, params }
        : { jsonrpc: "2.0", id, method, params };
    const res = await fetchFn(url, {
      method: "POST",
      headers: reqHeaders,
      body: JSON.stringify(body),
      redirect: "error",
      signal,
    });
    const nextSession = res.headers.get("mcp-session-id") ?? sessionId;
    if (id === undefined) {
      await res.body?.cancel().catch(() => {});
      return { status: res.status, sessionId: nextSession };
    }
    const ct = (res.headers.get("content-type") ?? "").toLowerCase();
    const text = await res.text().catch(() => "");
    if (!res.ok) return { status: res.status, sessionId: nextSession };
    return { status: res.status, sessionId: nextSession, rpc: parseRpcPayload(text, ct, id) };
  };

  const init = await sendRpc(1, "initialize", {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "agent-strata", version: "1.0.0" },
  });
  if (init.status === 405 || init.status === 404) return "try-sse";
  if (init.status < 200 || init.status >= 300 || !init.rpc || "error" in init.rpc) {
    return undefined;
  }

  const sessionId = init.sessionId;
  try {
    await sendRpc(undefined, "notifications/initialized", {}, sessionId).catch(() => {});
    const [toolsRes, resourcesRes] = await Promise.all([
      sendRpc(2, "tools/list", {}, sessionId).catch(() => undefined),
      sendRpc(3, "resources/list", {}, sessionId).catch(() => undefined),
    ]);
    const toolsResult = toolsRes?.rpc?.result as { tools?: unknown } | undefined;
    const resourcesResult = resourcesRes?.rpc?.result as { resources?: unknown } | undefined;
    if (!toolsResult && !resourcesResult) return undefined;
    return {
      tools: normalizeTools(toolsResult?.tools),
      resources: Array.isArray(resourcesResult?.resources) ? resourcesResult.resources.length : 0,
    };
  } finally {
    if (sessionId) {
      // Politely close temporary session; ignore failures.
      await fetchFn(url, {
        method: "DELETE",
        headers: { ...baseHeaders, "mcp-session-id": sessionId },
        redirect: "error",
        signal: AbortSignal.timeout(1_000),
      })
        .then((r) => r.body?.cancel())
        .catch(() => {});
    }
  }
}

async function probeLegacySse(
  url: string,
  baseHeaders: Record<string, string>,
  signal: AbortSignal,
  fetchFn: typeof fetch,
): Promise<{ tools: McpToolSummary[]; resources: number } | undefined> {
  const ctl = new AbortController();
  const onAbort = () => ctl.abort();
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    const res = await fetchFn(url, {
      method: "GET",
      headers: { ...baseHeaders, accept: "text/event-stream" },
      redirect: "error",
      signal: ctl.signal,
    });
    if (!res.ok || !res.body) return undefined;

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    const pending = new Map<number, (rpc: Record<string, unknown>) => void>();
    let resolveEndpoint: ((ep: string) => void) | undefined;
    const endpointPromise = new Promise<string>((resolve) => {
      resolveEndpoint = resolve;
    });

    const pump = (async () => {
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const frames = buffer.split(/\r?\n\r?\n/);
          buffer = frames.pop() ?? "";
          for (const frame of frames) {
            let eventType = "message";
            const dataLines: string[] = [];
            for (const line of frame.split(/\r?\n/)) {
              if (line.startsWith("event:")) eventType = line.slice(6).trim();
              else if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
            }
            const data = dataLines.join("\n").trim();
            if (!data) continue;
            if (eventType === "endpoint" && resolveEndpoint) {
              resolveEndpoint(data);
              resolveEndpoint = undefined;
              continue;
            }
            try {
              const parsed = JSON.parse(data) as Record<string, unknown>;
              if (parsed && typeof parsed === "object" && typeof parsed.id === "number") {
                const cb = pending.get(parsed.id);
                if (cb) {
                  pending.delete(parsed.id);
                  cb(parsed);
                }
              }
            } catch {
              // ignore non-JSON frames
            }
          }
        }
      } catch {
        // stream closed or aborted
      }
    })();

    const rawEndpoint = await Promise.race([
      endpointPromise,
      new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 2_500)),
    ]);
    if (!rawEndpoint) return undefined;
    const baseOrigin = new URL(url).origin;
    let resolvedEndpoint: URL;
    try {
      resolvedEndpoint = new URL(rawEndpoint, url);
    } catch {
      return undefined;
    }
    // Never forward configured auth/custom headers to a different origin (SSRF / token leak guard).
    if (resolvedEndpoint.origin !== baseOrigin) return undefined;
    const postUrl = resolvedEndpoint.toString();

    const callSse = async (id: number, method: string, params: Record<string, unknown>) => {
      const wait = new Promise<Record<string, unknown> | undefined>((resolve) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          resolve(undefined);
        }, 3_000);
        pending.set(id, (rpc) => {
          clearTimeout(timer);
          resolve(rpc);
        });
      });
      const postRes = await fetchFn(postUrl, {
        method: "POST",
        headers: { ...baseHeaders, "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
        redirect: "error",
        signal: ctl.signal,
      });
      await postRes.body?.cancel().catch(() => {});
      if (!postRes.ok) {
        pending.delete(id);
        return undefined;
      }
      return wait;
    };

    const init = await callSse(1, "initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "agent-strata", version: "1.0.0" },
    });
    if (!init || "error" in init) return undefined;

    await fetchFn(postUrl, {
      method: "POST",
      headers: { ...baseHeaders, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} }),
      redirect: "error",
      signal: ctl.signal,
    })
      .then((r) => r.body?.cancel())
      .catch(() => {});

    const [toolsRpc, resourcesRpc] = await Promise.all([
      callSse(2, "tools/list", {}),
      callSse(3, "resources/list", {}),
    ]);
    const toolsResult = toolsRpc?.result as { tools?: unknown } | undefined;
    const resourcesResult = resourcesRpc?.result as { resources?: unknown } | undefined;
    if (!toolsResult && !resourcesResult) return undefined;
    ctl.abort();
    await pump.catch(() => {});
    return {
      tools: normalizeTools(toolsResult?.tools),
      resources: Array.isArray(resourcesResult?.resources) ? resourcesResult.resources.length : 0,
    };
  } catch {
    return undefined;
  } finally {
    signal.removeEventListener("abort", onAbort);
    ctl.abort();
  }
}

export async function probeRemoteMcp(
  connectionId: string,
  name: string,
  config: ManagedMcpConfig,
  opts?: { force?: boolean; fetch?: typeof fetch; timeoutMs?: number },
): Promise<McpInventory | undefined> {
  if (config.type !== "remote" || !config.url) return undefined;
  if (!opts?.force) {
    const cached = getCachedMcpInventory(connectionId, name, config);
    if (cached) return cached;
  }
  const fetchFn = opts?.fetch ?? fetch;
  const headers = normalizeHeaders(config.headers);
  const signal = AbortSignal.timeout(opts?.timeoutMs ?? PROBE_TIMEOUT_MS);
  try {
    let preferSse = false;
    try {
      preferSse = new URL(config.url).pathname.replace(/\/+$/, "").toLowerCase().endsWith("/sse");
    } catch {
      preferSse = false;
    }
    let result: { tools: McpToolSummary[]; resources: number } | undefined;
    if (preferSse) {
      result = await probeLegacySse(config.url, headers, signal, fetchFn);
      if (!result) {
        const httpRes = await probeStreamableHttp(config.url, headers, signal, fetchFn);
        if (httpRes && httpRes !== "try-sse") result = httpRes;
      }
    } else {
      const httpRes = await probeStreamableHttp(config.url, headers, signal, fetchFn);
      if (httpRes === "try-sse") {
        result = await probeLegacySse(config.url, headers, signal, fetchFn);
      } else if (httpRes) {
        result = httpRes;
      }
    }
    if (!result) return undefined;
    const inv: McpInventory = {
      tools: result.tools,
      resources: result.resources,
      source: "probe",
      probedAt: Date.now(),
    };
    setCachedInventory(cacheKey(connectionId, name, config), inv);
    return inv;
  } catch {
    return undefined;
  }
}

function sanitizeToolPrefix(name: string): string {
  return name.replace(/[^a-zA-Z0-9_-]/g, "_");
}

/**
 * Read tool & resource counts directly from OpenCode v1 endpoints (zero extra MCP connections).
 * OpenCode v2 removed `/experimental/tool/ids`, so this returns an empty map on v2.
 */
export async function readV1McpInventory(
  connection: NonNullable<ReturnType<ConnectionRegistry["get"]>>,
  workspace: string | undefined,
  serverNames: string[],
): Promise<Map<string, McpInventory>> {
  const out = new Map<string, McpInventory>();
  if (serverNames.length === 0) return out;
  const ext = connection.extension;
  if (!ext || ext.kind !== "opencode" || ext.apiVersion === "v2") return out;

  const [idsRes, resRes] = await Promise.all([
    ext.get("/experimental/tool/ids", new URLSearchParams(), workspace).catch(() => undefined),
    ext.get("/experimental/resource", new URLSearchParams(), workspace).catch(() => undefined),
  ]);

  const toolIds: string[] = [];
  if (idsRes?.ok) {
    const raw = (await idsRes.json().catch(() => null)) as unknown;
    if (Array.isArray(raw)) {
      for (const id of raw) if (typeof id === "string") toolIds.push(id);
    }
  }

  const resourcesByServer = new Map<string, number>();
  if (resRes?.ok) {
    const raw = (await resRes.json().catch(() => null)) as unknown;
    const list = Array.isArray(raw)
      ? raw
      : raw && typeof raw === "object"
        ? Object.values(raw as Record<string, unknown>)
        : [];
    for (const item of list) {
      if (!item || typeof item !== "object") continue;
      const client = (item as { client?: unknown }).client;
      if (typeof client === "string" && client) {
        resourcesByServer.set(client, (resourcesByServer.get(client) ?? 0) + 1);
      }
    }
  }

  if (toolIds.length === 0 && resourcesByServer.size === 0) return out;

  // Match longest server prefix first so `mcp-gateway-intl` wins over `mcp-gateway`.
  const prefixes = serverNames
    .map((name) => ({ name, raw: `${name}_`, sanitized: `${sanitizeToolPrefix(name)}_` }))
    .sort((a, b) => b.sanitized.length - a.sanitized.length);

  const toolsByServer = new Map<string, McpToolSummary[]>();
  for (const id of toolIds) {
    const hit = prefixes.find((p) => id.startsWith(p.raw) || id.startsWith(p.sanitized));
    if (!hit) continue;
    const prefixLen = id.startsWith(hit.raw) ? hit.raw.length : hit.sanitized.length;
    const shortName = id.slice(prefixLen) || id;
    const bucket = toolsByServer.get(hit.name) ?? [];
    bucket.push({ name: shortName });
    toolsByServer.set(hit.name, bucket);
  }

  const now = Date.now();
  for (const name of serverNames) {
    const tools = toolsByServer.get(name) ?? [];
    const resources = resourcesByServer.get(name) ?? 0;
    if (tools.length > 0 || resources > 0) {
      out.set(name, { tools, resources, source: "opencode", probedAt: now });
    }
  }
  return out;
}
