import type { BackendExtension } from "./driver";
import { apiCredential, apiProviders, oauthStart, providerId, ProviderAuthError } from "./provider-auth";
import type { OpencodeExtensionTransport } from "./opencode-extension";

export const V1_PATHS = {
  reloadPlugins: "/global/dispose",
  shells: "/pty/shells",
} as const;

export function v1Providers(ctx: OpencodeExtensionTransport): NonNullable<BackendExtension["providers"]> {
  return {
    async list() {
      const [listed, methods] = await Promise.all([
        ctx.send("GET", "/provider", ctx.directory).then((res) => ctx.readJson(res)),
        ctx.send("GET", "/provider/auth", ctx.directory).then((res) => ctx.readJson(res)),
      ]);
      return apiProviders(listed, methods);
    },
    async setKey(id, key) {
      const provider = providerId(id);
      const credential = apiCredential(key);
      if (!provider || !credential) throw new ProviderAuthError("key required", 400);
      await ctx.readJson(
        await ctx.send("PUT", `/auth/${encodeURIComponent(provider)}`, ctx.directory, credential),
        credential.key,
      );
    },
    async remove(id) {
      const provider = providerId(id);
      if (!provider) throw new ProviderAuthError("not found", 404);
      await ctx.readJson(await ctx.send("DELETE", `/auth/${encodeURIComponent(provider)}`, ctx.directory));
    },
    async authorize(id, method, inputs, signal) {
      const provider = providerId(id);
      if (!provider) throw new ProviderAuthError("not found", 404);
      const table = await ctx.readJson(await ctx.send("GET", "/provider/auth", ctx.directory));
      const rows =
        table && typeof table === "object" && !Array.isArray(table)
          ? (table as Record<string, unknown>)[provider]
          : undefined;
      const chosen = Array.isArray(rows) ? rows[method] : undefined;
      if (!chosen || typeof chosen !== "object" || (chosen as { type?: unknown }).type !== "oauth") {
        throw new ProviderAuthError("method required", 400);
      }
      const body: { method: number; inputs?: Record<string, string> } = { method };
      if (inputs) body.inputs = inputs;
      const started = oauthStart(
        await ctx.readJson(
          await ctx.send("POST", `/provider/${encodeURIComponent(provider)}/oauth/authorize`, ctx.directory, body, signal),
        ),
      );
      if (!started) throw new ProviderAuthError("provider auth failed", 502);
      return started;
    },
    async callback(id, method, code, signal) {
      const provider = providerId(id);
      if (!provider) throw new ProviderAuthError("not found", 404);
      const body: { method: number; code?: string } = { method };
      if (code) body.code = code;
      await ctx.readJson(
        await ctx.send("POST", `/provider/${encodeURIComponent(provider)}/oauth/callback`, ctx.directory, body, signal),
        code ?? "",
      );
    },
  };
}

export async function v1Get(
  ctx: OpencodeExtensionTransport,
  path: string,
  upstream: string,
  query: URLSearchParams,
  directory: string | undefined,
  signal?: AbortSignal,
): Promise<Response> {
  const dir = directory || ctx.directory;
  if (dir) query.set("directory", dir);
  const qs = query.toString();
  const res = await ctx.fetchRaw(`${ctx.base}${upstream}${qs ? `?${qs}` : ""}`, signal);
  if (!res.ok) return res;
  const branch = await ctx.localBranch(path, directory);
  if (branch === undefined) return res;
  const body = await res.json().catch(() => undefined);
  if (body && typeof body === "object") {
    return Response.json({ ...body, branch });
  }
  return Response.json(body, { status: res.status, statusText: res.statusText });
}
