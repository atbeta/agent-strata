import type { OpencodeClient } from "@opencode-ai/sdk/v2";
import { errorMessage } from "./prompt-dispatch";

export function mcpAuthFailure(text: string, secret = ""): string {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 200 || (secret.length >= 8 && trimmed.includes(secret))) return "mcp auth failed";
  return trimmed;
}

export interface McpOpsDeps {
  client: OpencodeClient;
  rawFetch: typeof fetch;
  authHeaders?: Record<string, string>;
  baseUrl: string;
  apiVersion?: "v1" | "v2";
  defaultDirectory?: string;
  abortSignal: AbortSignal;
}

export function createMcpOps(deps: McpOpsDeps) {
  const { client, rawFetch, authHeaders, baseUrl, apiVersion, defaultDirectory, abortSignal } = deps;

  const mcpAuthFetch = (path: string, directory: string | undefined, signal: AbortSignal, body?: unknown) => {
    const q = new URLSearchParams();
    const dir = directory ?? defaultDirectory;
    if (dir) q.set(apiVersion === "v2" ? "location[directory]" : "directory", dir);
    const timeout = AbortSignal.timeout(300_000);
    const qs = q.toString();
    return rawFetch(
      new Request(`${baseUrl.replace(/\/+$/, "")}${apiVersion === "v2" ? "/api" : ""}${path}${qs ? `?${qs}` : ""}`, {
        method: "POST",
        headers: {
          ...authHeaders,
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.any([signal, timeout, abortSignal]),
      }),
      { timeout: false } as RequestInit,
    );
  };

  return {
    async mcpConnect(name: string, directory?: string) {
      const res = await client.mcp.connect({ name, directory: directory ?? defaultDirectory });
      if (res?.error) throw new Error(errorMessage(res.error));
    },
    async mcpDisconnect(name: string, directory?: string) {
      const res = await client.mcp.disconnect({ name, directory: directory ?? defaultDirectory });
      if (res?.error) throw new Error(errorMessage(res.error));
    },
    async mcpAdd(
      name: string,
      config:
        | { type: "local"; command: string[]; environment?: Record<string, string>; enabled?: boolean; timeout?: number }
        | { type: "remote"; url: string; headers?: Record<string, string>; enabled?: boolean; timeout?: number },
      directory?: string,
    ) {
      const added = await client.mcp.add({ name, config, directory: directory ?? defaultDirectory });
      if (added.error) throw new Error(errorMessage(added.error));
    },
    async mcpAuthStart(name: string, directory: string | undefined, signal: AbortSignal) {
      const res = await mcpAuthFetch(`/mcp/${encodeURIComponent(name)}/auth`, directory, signal);
      const text = await res.text();
      if (!res.ok) throw new Error(mcpAuthFailure(text));
      try {
        return JSON.parse(text) as { authorizationUrl?: string; oauthState?: string };
      } catch {
        throw new Error("mcp auth failed");
      }
    },
    async mcpAuthFinish(name: string, code: string, directory: string | undefined, signal: AbortSignal) {
      const res = await mcpAuthFetch(`/mcp/${encodeURIComponent(name)}/auth/callback`, directory, signal, { code });
      const text = await res.text();
      if (!res.ok) throw new Error(mcpAuthFailure(text, code));
      let status: { status?: unknown; error?: unknown } | undefined;
      try {
        status = JSON.parse(text) as { status?: unknown; error?: unknown };
      } catch {
        status = undefined;
      }
      if (status?.status === "failed") {
        throw new Error(mcpAuthFailure(typeof status.error === "string" ? status.error : "", code));
      }
    },
  };
}
