import { createHash } from "node:crypto";
import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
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
/** Local servers (often launched through npx) may need longer to start. */
const LOCAL_PROBE_TIMEOUT_MS = 10_000;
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

function cacheKey(
  connectionId: string,
  name: string,
  config: ManagedMcpConfig,
  directory?: string,
): string {
  const hash = createHash("sha1")
    .update(
      JSON.stringify({
        type: config.type,
        url: config.url ?? null,
        headers: config.headers ?? null,
        command: config.command ?? null,
        environment: config.environment ?? null,
        directory: directory ?? null,
      }),
    )
    .digest("hex")
    .slice(0, 12);
  return `${connectionId}:${name}:${hash}`;
}

export function getCachedMcpInventory(
  connectionId: string,
  name: string,
  config?: ManagedMcpConfig,
  directory?: string,
): McpInventory | undefined {
  if (!config) return undefined;
  if (config.type === "remote" && !config.url) return undefined;
  if (config.type === "local" && (!config.command || config.command.length === 0)) return undefined;
  const key = cacheKey(connectionId, name, config, directory);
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
    protocolVersion?: string,
  ): Promise<{ status: number; sessionId?: string; rpc?: Record<string, unknown> }> => {
    const reqHeaders: Record<string, string> = {
      ...baseHeaders,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(sessionId ? { "mcp-session-id": sessionId } : {}),
      // Streamable HTTP requires the negotiated protocol version on every
      // request after initialize; servers that enforce it reject tools/list
      // without this header.
      ...(protocolVersion ? { "mcp-protocol-version": protocolVersion } : {}),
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

  const PROTOCOL_VERSION = "2025-03-26";
  const init = await sendRpc(1, "initialize", {
    protocolVersion: PROTOCOL_VERSION,
    capabilities: {},
    clientInfo: { name: "agent-strata", version: "1.0.0" },
  });
  if (init.status === 405 || init.status === 404) return "try-sse";
  if (init.status < 200 || init.status >= 300 || !init.rpc || "error" in init.rpc) {
    return undefined;
  }
  const initResult = (init.rpc.result ?? {}) as { protocolVersion?: unknown };
  const protocolVersion =
    typeof initResult.protocolVersion === "string" && initResult.protocolVersion
      ? initResult.protocolVersion
      : PROTOCOL_VERSION;
  const sessionId = init.sessionId;

  const listAll = async (
    startId: number,
    method: string,
    field: "tools" | "resources",
  ): Promise<unknown[] | undefined> => {
    const rows: unknown[] = [];
    let cursor: string | undefined;
    let any = false;
    for (let page = 0; page < 10; page++) {
      const res = await sendRpc(
        startId + page,
        method,
        cursor ? { cursor } : {},
        sessionId,
        protocolVersion,
      ).catch(() => undefined);
      const result = res?.rpc?.result as Record<string, unknown> | undefined;
      if (!result) break;
      any = true;
      const batch = result[field];
      if (Array.isArray(batch)) rows.push(...batch);
      const next = result.nextCursor;
      if (typeof next !== "string" || !next) break;
      cursor = next;
    }
    return any ? rows : undefined;
  };

  try {
    await sendRpc(undefined, "notifications/initialized", {}, sessionId, protocolVersion).catch(() => {});
    const [toolsRows, resourceRows] = await Promise.all([
      listAll(2, "tools/list", "tools"),
      listAll(100, "resources/list", "resources"),
    ]);
    if (toolsRows === undefined && resourceRows === undefined) return undefined;
    return {
      tools: normalizeTools(toolsRows ?? []),
      resources: (resourceRows ?? []).length,
    };
  } finally {
    if (sessionId) {
      // Politely close temporary session; ignore failures.
      await fetchFn(url, {
        method: "DELETE",
        headers: { ...baseHeaders, "mcp-session-id": sessionId, "mcp-protocol-version": protocolVersion },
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

interface ProbeOptions {
  force?: boolean;
  fetch?: typeof fetch;
  timeoutMs?: number;
  /** The directory instance the MCP server runs for (local servers use it as cwd). */
  directory?: string;
}

interface ProbeResult {
  tools: McpToolSummary[];
  resources: number;
}

export async function probeRemoteMcp(
  connectionId: string,
  name: string,
  config: ManagedMcpConfig,
  opts?: ProbeOptions,
): Promise<McpInventory | undefined> {
  if (config.type !== "remote" || !config.url) return undefined;
  if (!opts?.force) {
    const cached = getCachedMcpInventory(connectionId, name, config, opts?.directory);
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
    let result: ProbeResult | undefined;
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
    setCachedInventory(cacheKey(connectionId, name, config, opts?.directory), inv);
    return inv;
  } catch {
    return undefined;
  }
}

function terminateProcessTree(child: ChildProcess): void {
  if (child.exitCode !== null || child.killed) return;
  if (process.platform !== "win32" && child.pid) {
    try {
      process.kill(-child.pid, "SIGTERM");
    } catch {
      // already gone
    }
  } else {
    try {
      child.kill();
    } catch {
      // already gone
    }
  }
  const timer = setTimeout(() => {
    if (child.exitCode !== null) return;
    if (process.platform !== "win32" && child.pid) {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        // already gone
      }
    } else {
      try {
        child.kill("SIGKILL");
      } catch {
        // already gone
      }
    }
  }, 500);
  (timer as { unref?: () => void }).unref?.();
}

/**
 * Probe a local (stdio) MCP server the way OpenCode connects to it: spawn the
 * configured command in the workspace directory, do one initialize handshake,
 * list tools/resources, then stop it. OpenCode's own HTTP API does not expose
 * MCP tool names, so this is the only accurate source for local servers.
 */
async function probeLocalStdio(
  config: ManagedMcpConfig,
  directory: string | undefined,
  signal: AbortSignal,
): Promise<ProbeResult | undefined> {
  const command = (config.command ?? []).map((part) => expandEnvTemplates(part));
  const [bin, ...args] = command;
  if (!bin) return undefined;
  const env: Record<string, string | undefined> = { ...process.env };
  for (const [key, value] of Object.entries(config.environment ?? {})) {
    env[expandEnvTemplates(key)] = expandEnvTemplates(value);
  }
  let child: ChildProcess;
  try {
    const options: SpawnOptions = {
      ...(directory ? { cwd: directory } : {}),
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      detached: process.platform !== "win32",
    };
    if (process.platform === "win32") {
      // `npx`, `bunx` and many local servers are `.cmd` shims; Node's spawn
      // does not resolve `.cmd` without a shell, so run through cmd.exe.
      const quote = (value: string): string =>
        /[\s"&|<>^()]/.test(value) ? `"${value.replace(/"/g, '\\"')}"` : value;
      const line = [bin, ...args].map(quote).join(" ");
      child = spawn(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", line], options);
    } else {
      child = spawn(bin, args, options);
    }
  } catch {
    return undefined;
  }
  const stdin = child.stdin;
  const stdout = child.stdout;
  if (!stdin || !stdout) {
    try {
      child.kill();
    } catch {
      // already gone
    }
    return undefined;
  }
  return await new Promise<ProbeResult | undefined>((resolve) => {
    let settled = false;
    let buffer = "";
    const pending = new Map<number, (msg: Record<string, unknown> | undefined) => void>();
    const finish = (value: ProbeResult | undefined): void => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      for (const cb of [...pending.values()]) cb(undefined);
      pending.clear();
      try {
        stdin.end();
      } catch {
        // closed
      }
      terminateProcessTree(child);
      resolve(value);
    };
    const onAbort = (): void => finish(undefined);
    if (signal.aborted) {
      finish(undefined);
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
    child.on("error", () => finish(undefined));
    child.on("close", () => finish(undefined));
    child.stderr?.on("data", () => {});
    stdin.on("error", () => finish(undefined));
    stdout.setEncoding("utf8");
    stdout.on("data", (chunk: string) => {
      buffer += chunk;
      if (buffer.length > 4 * 1024 * 1024) {
        finish(undefined);
        return;
      }
      for (;;) {
        const newline = buffer.indexOf("\n");
        if (newline < 0) break;
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (!line) continue;
        let msg: unknown;
        try {
          msg = JSON.parse(line);
        } catch {
          continue; // non-JSON noise on stdout is not a protocol reply
        }
        if (!msg || typeof msg !== "object") continue;
        const id = (msg as { id?: unknown }).id;
        if (typeof id !== "number") continue;
        const cb = pending.get(id);
        if (cb) {
          pending.delete(id);
          cb(msg as Record<string, unknown>);
        }
      }
    });
    const request = (
      id: number,
      method: string,
      params: Record<string, unknown>,
    ): Promise<Record<string, unknown> | undefined> =>
      new Promise((resolveRequest) => {
        pending.set(id, (msg) => resolveRequest(msg));
        try {
          stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
        } catch {
          pending.delete(id);
          resolveRequest(undefined);
        }
      });
    const notify = (method: string, params: Record<string, unknown> = {}): void => {
      try {
        stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
      } catch {
        // closed
      }
    };
    const listAll = async (
      startId: number,
      method: string,
      field: "tools" | "resources",
    ): Promise<unknown[] | undefined> => {
      const rows: unknown[] = [];
      let cursor: string | undefined;
      let any = false;
      for (let page = 0; page < 10; page++) {
        const msg = await request(startId + page, method, cursor ? { cursor } : {});
        const result = msg?.result as Record<string, unknown> | undefined;
        if (!result) break;
        any = true;
        const batch = result[field];
        if (Array.isArray(batch)) rows.push(...batch);
        const next = result.nextCursor;
        if (typeof next !== "string" || !next) break;
        cursor = next;
      }
      return any ? rows : undefined;
    };
    void (async () => {
      const init = await request(1, "initialize", {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "agent-strata", version: "1.0.0" },
      });
      if (!init || "error" in init || !init.result) {
        finish(undefined);
        return;
      }
      notify("notifications/initialized");
      const [toolsRows, resourceRows] = await Promise.all([
        listAll(2, "tools/list", "tools"),
        listAll(100, "resources/list", "resources"),
      ]);
      if (toolsRows === undefined && resourceRows === undefined) {
        finish(undefined);
        return;
      }
      finish({
        tools: normalizeTools(toolsRows ?? []),
        resources: (resourceRows ?? []).length,
      });
    })();
  });
}

export async function probeLocalMcp(
  connectionId: string,
  name: string,
  config: ManagedMcpConfig,
  opts?: ProbeOptions,
): Promise<McpInventory | undefined> {
  if (config.type !== "local" || !config.command || config.command.length === 0) return undefined;
  if (!opts?.force) {
    const cached = getCachedMcpInventory(connectionId, name, config, opts?.directory);
    if (cached) return cached;
  }
  const signal = AbortSignal.timeout(opts?.timeoutMs ?? LOCAL_PROBE_TIMEOUT_MS);
  try {
    const result = await probeLocalStdio(config, opts?.directory, signal);
    if (!result) return undefined;
    const inv: McpInventory = {
      tools: result.tools,
      resources: result.resources,
      source: "probe",
      probedAt: Date.now(),
    };
    setCachedInventory(cacheKey(connectionId, name, config, opts?.directory), inv);
    return inv;
  } catch {
    return undefined;
  }
}

export async function probeMcp(
  connectionId: string,
  name: string,
  config: ManagedMcpConfig,
  opts?: ProbeOptions,
): Promise<McpInventory | undefined> {
  if (config.type === "local") return probeLocalMcp(connectionId, name, config, opts);
  return probeRemoteMcp(connectionId, name, config, opts);
}
