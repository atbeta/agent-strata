import type { BackendExtension } from "./driver";
import { apiCredential, apiProviders, oauthStart, providerId, ProviderAuthError } from "./provider-auth";
import type { OpencodeExtensionTransport } from "./opencode-extension";

export const V2_PATHS = {
  reloadPlugins: "/location/reload",
  shells: "/config/shell",
} as const;

/** A workspace-relative path. `..`, an absolute path, and an empty read are refused. */
function safeRelative(raw: string, allowRoot: boolean): string | undefined {
  const path = raw.replace(/\\/g, "/").replace(/\/+$/, "");
  if (!path || path === ".") return allowRoot ? "." : undefined;
  if (path.startsWith("/") || /^[A-Za-z]:/.test(path)) return undefined;
  const parts = path.split("/");
  if (parts.some((part) => part === "" || part === "." || part === "..")) return undefined;
  return parts.join("/");
}

function encodeRelative(path: string): string {
  return path.split("/").map((part) => encodeURIComponent(part)).join("/");
}

function textual(mime: string): boolean {
  const value = mime.toLowerCase();
  return (
    value.startsWith("text/") ||
    value.includes("json") ||
    value.includes("javascript") ||
    value.includes("xml") ||
    value.includes("yaml") ||
    value.includes("svg")
  );
}

export function v2Unwrap(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const body = value as { data?: unknown; location?: unknown };
  return body.location !== undefined && body.data !== undefined ? body.data : value;
}

/** v2 reports the branch as `{ current, default }`. The rail reads two strings. */
function v2Vcs(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const branch = (value as { branch?: unknown }).branch;
  if (!branch || typeof branch !== "object" || Array.isArray(branch)) return value;
  const row = branch as { current?: unknown; default?: unknown };
  return {
    branch: typeof row.current === "string" ? row.current : null,
    default_branch: typeof row.default === "string" ? row.default : null,
  };
}

/** v2 lists servers. The tools panel reads a record keyed by name. */
function v2Mcp(value: unknown): unknown {
  if (!Array.isArray(value)) return value;
  const out: Record<string, { status: string; error?: string }> = {};
  for (const row of value) {
    if (!row || typeof row !== "object") continue;
    const item = row as { name?: unknown; status?: unknown };
    if (typeof item.name !== "string" || !item.name) continue;
    const status = item.status;
    if (typeof status === "string") {
      out[item.name] = { status };
      continue;
    }
    if (!status || typeof status !== "object") continue;
    const nested = status as { status?: unknown; error?: unknown };
    if (typeof nested.status !== "string") continue;
    out[item.name] = {
      status: nested.status,
      ...(typeof nested.error === "string" && nested.error ? { error: nested.error } : {}),
    };
  }
  return out;
}

/** v2 names the file `path`. The panel's tip reads `location`. */
function v2Skills(value: unknown): unknown {
  if (!Array.isArray(value)) return value;
  return value.map((row) => {
    if (!row || typeof row !== "object") return row;
    const item = row as { location?: unknown; path?: unknown };
    if (typeof item.location === "string") return row;
    if (typeof item.path !== "string") return row;
    return { ...item, location: item.path };
  });
}

/** v2 describes sign-in methods on integrations. The UI keeps the v1 table. */
function v2AuthTable(value: unknown): Record<string, unknown> {
  if (!Array.isArray(value)) return {};
  const out: Record<string, unknown> = {};
  for (const row of value) {
    if (!row || typeof row !== "object") continue;
    const item = row as { id?: unknown; methods?: unknown };
    if (typeof item.id !== "string" || !Array.isArray(item.methods)) continue;
    const methods = item.methods.flatMap((method) => {
      if (!method || typeof method !== "object") return [];
      const type = (method as { type?: unknown }).type;
      if (type === "key") return [{ ...method, type: "api" }];
      if (type === "oauth") return [method];
      return [];
    });
    if (methods.length > 0) out[item.id] = methods;
  }
  return out;
}

function fileNodes(rows: unknown, directory: string | undefined) {
  if (!Array.isArray(rows)) return [];
  const root = directory ? directory.replace(/[\\/]+$/, "") : "";
  const out = [];
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const item = row as { path?: unknown; type?: unknown; ignored?: unknown };
    if (typeof item.path !== "string" || !item.path || item.path === ".") continue;
    const path = item.path.replace(/\/+$/, "");
    if (!safeRelative(path, false)) continue;
    const name = path.split("/").filter(Boolean).at(-1) ?? path;
    out.push({
      name,
      path,
      absolute: root ? `${root}/${path}` : path,
      type: item.type === "directory" ? "directory" : "file",
      ignored: item.ignored === true,
    });
  }
  return out;
}

async function v2Files(
  ctx: OpencodeExtensionTransport,
  path: string,
  query: URLSearchParams,
  directory: string | undefined,
  signal?: AbortSignal,
): Promise<Response> {
  const loc = new URLSearchParams();
  if (directory) loc.set("location[directory]", directory);
  if (path === "/file/content") {
    const rel = safeRelative(query.get("path") ?? "", false);
    if (!rel) return new Response(null, { status: 404 });
    const qs = loc.toString();
    const res = await ctx.fetchRaw(`${ctx.base}/fs/read/${encodeRelative(rel)}${qs ? `?${qs}` : ""}`, signal);
    if (!res.ok) return res;
    const mime = res.headers.get("content-type")?.split(";")[0]?.trim();
    if (mime && !textual(mime)) {
      const bytes = new Uint8Array(await res.arrayBuffer());
      return Response.json({
        type: "binary",
        content: Buffer.from(bytes).toString("base64"),
        encoding: "base64",
        mimeType: mime,
      });
    }
    return Response.json({ type: "text", content: await res.text(), ...(mime ? { mimeType: mime } : {}) });
  }
  if (path === "/find/file") {
    const q = query.get("query") ?? "";
    if (!q) return Response.json({ error: "query required" }, { status: 400 });
    loc.set("query", q);
    const limit = query.get("limit");
    if (limit) loc.set("limit", limit);
    const res = await ctx.fetchRaw(`${ctx.base}/fs/find?${loc}`, signal);
    if (!res.ok) return res;
    const rows = v2Unwrap(await res.json().catch(() => undefined));
    const paths = Array.isArray(rows)
      ? rows.flatMap((row) => {
          if (!row || typeof row !== "object") return [];
          const found = (row as { path?: unknown }).path;
          return typeof found === "string" && found ? [found.replace(/\/+$/, "")] : [];
        })
      : [];
    return Response.json(paths);
  }
  const rel = safeRelative(query.get("path") ?? "", true);
  if (!rel) return new Response(null, { status: 404 });
  loc.set("path", rel);
  const res = await ctx.fetchRaw(`${ctx.base}/fs/list?${loc}`, signal);
  if (!res.ok) return res;
  return Response.json(fileNodes(v2Unwrap(await res.json().catch(() => undefined)), directory));
}

export function v2Providers(ctx: OpencodeExtensionTransport): NonNullable<BackendExtension["providers"]> {
  return {
    async list() {
      const [listed, methods] = await Promise.all([
        ctx.send("GET", "/provider", ctx.directory).then((res) => ctx.readJson(res)),
        ctx.send("GET", "/integration", ctx.directory).then((res) => ctx.readJson(res)),
      ]);
      return apiProviders(listed, v2AuthTable(methods));
    },
    async setKey(id, key) {
      const provider = providerId(id);
      const credential = apiCredential(key);
      if (!provider || !credential) throw new ProviderAuthError("key required", 400);
      await ctx.readJson(
        await ctx.send("POST", "/integration/connect/key", ctx.directory, { key: credential.key }),
        credential.key,
      );
    },
    async remove(id) {
      const provider = providerId(id);
      if (!provider) throw new ProviderAuthError("not found", 404);
      const listed = await ctx.readJson(await ctx.send("GET", "/integration", ctx.directory));
      const integration = Array.isArray(listed)
        ? listed.find((row) => row && typeof row === "object" && (row as { id?: unknown }).id === provider)
        : undefined;
      const connections =
        integration && typeof integration === "object"
          ? (integration as { connections?: unknown }).connections
          : undefined;
      const credential = Array.isArray(connections)
        ? connections.find((row) => row && typeof row === "object" && (row as { type?: unknown }).type === "credential")
        : undefined;
      const credentialID =
        credential && typeof credential === "object"
          ? (credential as { id?: unknown }).id
          : undefined;
      if (typeof credentialID !== "string") throw new ProviderAuthError("not found", 404);
      await ctx.readJson(await ctx.send("POST", "/credential/remove", ctx.directory, { credentialID }));
    },
    async authorize(id, method, inputs, signal) {
      const provider = providerId(id);
      if (!provider) throw new ProviderAuthError("not found", 404);
      const listed = await ctx.readJson(await ctx.send("GET", "/integration", ctx.directory));
      const integration = Array.isArray(listed)
        ? listed.find((row) => row && typeof row === "object" && (row as { id?: unknown }).id === provider)
        : undefined;
      const methods =
        integration && typeof integration === "object"
          ? (integration as { methods?: unknown }).methods
          : undefined;
      const chosen = Array.isArray(methods) ? methods[method] : undefined;
      if (!chosen || typeof chosen !== "object" || (chosen as { type?: unknown }).type !== "oauth") {
        throw new ProviderAuthError("method required", 400);
      }
      const methodID = (chosen as { id?: unknown }).id;
      if (typeof methodID !== "string") throw new ProviderAuthError("method required", 400);
      const raw = await ctx.readJson(
        await ctx.send(
          "POST",
          "/integration/oauth/connect",
          ctx.directory,
          { methodID, ...(inputs ? { answer: inputs } : {}) },
          signal,
        ),
      );
      const started = oauthStart({
        ...(raw && typeof raw === "object" ? raw : {}),
        method: raw && typeof raw === "object" ? (raw as { mode?: unknown }).mode : undefined,
        attempt: raw && typeof raw === "object" ? (raw as { attemptID?: unknown }).attemptID : undefined,
      });
      if (!started) throw new ProviderAuthError("provider auth failed", 502);
      return started;
    },
    async callback(id, _method, code, signal, attempt) {
      const provider = providerId(id);
      if (!provider) throw new ProviderAuthError("not found", 404);
      if (!attempt) throw new ProviderAuthError("attempt required", 400);
      if (code !== undefined) {
        await ctx.readJson(
          await ctx.send("POST", "/integration/oauth/complete", ctx.directory, { attemptID: attempt, code }),
          code,
        );
        return;
      }
      for (;;) {
        const status = await ctx.readJson(
          await ctx.send("POST", "/integration/oauth/status", ctx.directory, { attemptID: attempt }, signal),
        );
        const phase = status && typeof status === "object" ? (status as { status?: unknown }).status : undefined;
        if (phase === "complete") return;
        if (phase === "failed") {
          const message = status && typeof status === "object" ? (status as { message?: unknown }).message : undefined;
          throw new ProviderAuthError(typeof message === "string" ? message : "oauth failed", 502);
        }
        if (phase === "expired") throw new ProviderAuthError("oauth expired", 400);
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
    },
  };
}

export async function v2Get(
  ctx: OpencodeExtensionTransport,
  path: string,
  upstream: string,
  query: URLSearchParams,
  directory: string | undefined,
  signal?: AbortSignal,
): Promise<Response> {
  const dir = directory || ctx.directory;
  if (path === "/vcs/diff" && query.get("mode") === "git") query.set("mode", "working");
  if (path === "/file" || path === "/file/content" || path === "/find/file") {
    return v2Files(ctx, path, query, dir, signal);
  }
  if (dir) query.set("location[directory]", dir);
  const qs = query.toString();
  const res = await ctx.fetchRaw(`${ctx.base}${upstream}${qs ? `?${qs}` : ""}`, signal);
  if (!res.ok) return res;
  const branch = await ctx.localBranch(path, directory);
  const body = v2Unwrap(await res.json().catch(() => undefined));
  const shaped =
    path === "/vcs" ? v2Vcs(body) : path === "/mcp" ? v2Mcp(body) : path === "/skill" ? v2Skills(body) : body;
  if (branch !== undefined && shaped && typeof shaped === "object") {
    return Response.json({ ...shaped, branch });
  }
  // Do not forward raw upstream headers (such as content-length or
  // content-encoding) after unwrapping/reshaping the JSON body.
  return Response.json(shaped, { status: res.status, statusText: res.statusText });
}
