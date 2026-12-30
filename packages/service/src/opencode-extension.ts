import { isAbsolute } from "node:path";
import { isLoopback } from "./connections";
import type { BackendExtension } from "./driver";
import { V1_PATHS, v1Get, v1Providers } from "./opencode-extension-v1";
import { V2_PATHS, v2Get, v2Providers, v2Unwrap } from "./opencode-extension-v2";
import { ProviderAuthError, safeProviderError } from "./provider-auth";
import { PTY_ID, TerminalError, ptyInfo, ptyShells, type PtyInfo } from "./terminal";
import { currentBranch } from "./worktree";

/** Read-only OpenCode endpoints the desktop may reach through strata. */
export const OPENCODE_EXTENSION_PATHS: ReadonlySet<string> = new Set([
  "/find/file",
  "/find",
  "/find/symbol",
  "/file",
  "/file/content",
  "/file/status",
  "/command",
  "/agent",
  "/skill",
  "/vcs",
  "/vcs/diff",
  "/session/diff",
  "/lsp",
  "/mcp",
  "/formatter",
  "/path",
  // the backend's own tool table — what the capability probe reads
  "/experimental/tool/ids",
  "/experimental/resource",
  // v2's plugin catalogue — what the capability probe reads there
  "/plugin",
]);

// A cold directory instance bootstraps plugins, MCP servers, commands and
// language servers before it answers the first read. On Windows that can
// comfortably outlast 15s; aborting the read then only turns a slow first
// load into a failed panel, and an aborted request can leave the in-flight
// bootstrap looking like a cancelled run. Callers can still cancel sooner
// through their own request signal.
const TIMEOUT_MS = 60_000;

export interface OpencodeExtensionTransport {
  readonly base: string;
  readonly directory: string | undefined;
  send(
    method: string,
    path: string,
    directory: string | undefined,
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<Response>;
  fetchRaw(url: string, signal?: AbortSignal): Promise<Response>;
  readJson(res: Response, secret?: string): Promise<unknown>;
  localBranch(path: string, directory: string | undefined): Promise<string | null | undefined>;
}

/**
 * What the terminal server said, in terms the reader can act on.
 *
 * A wrong password used to read as "terminal failed" — a broken server —
 * because every status but 404 became one sentence. The answer is what the
 * reader has to fix, so it is named.
 */
function terminalFailure(res: Response): string {
  if (res.status === 401) return "the terminal server refused the request: the password is wrong";
  if (res.status === 403) return "the terminal server refused the request";
  if (res.status === 404) return "the terminal is not there";
  return "terminal failed";
}

export function opencodeExtension(opts: {
  baseUrl: string;
  apiVersion?: "v1" | "v2";
  directory?: string;
  username?: string;
  password?: string;
  fetch?: typeof fetch;
}): BackendExtension {
  const isV2 = opts.apiVersion === "v2";
  const base = `${opts.baseUrl.replace(/\/+$/, "")}${isV2 ? "/api" : ""}`;
  const dirParam = isV2 ? "location[directory]" : "directory";
  const unwrap = isV2 ? v2Unwrap : (value: unknown) => value;
  const paths = isV2 ? V2_PATHS : V1_PATHS;
  const headers: Record<string, string> =
    opts.username !== undefined || opts.password !== undefined
      ? { authorization: `Basic ${btoa(`${opts.username ?? ""}:${opts.password ?? ""}`)}` }
      : {};
  const doFetch = opts.fetch ?? fetch;

  const send: OpencodeExtensionTransport["send"] = (method, path, directory, body, signal) => {
    const q = new URLSearchParams();
    // v2 selects the workspace with `location[directory]`. The v1 `directory`
    // query is ignored, and a read would land in the server's own root.
    if (directory) q.set(dirParam, directory);
    const qs = q.toString();
    const ticket = path.endsWith("/connect-token");
    const timeout = AbortSignal.timeout(signal ? 300_000 : TIMEOUT_MS);
    return doFetch(`${base}${path}${qs ? `?${qs}` : ""}`, {
      method,
      headers: {
        ...headers,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
        // tells OpenCode this is a connect-ticket mint, not a browser CSRF
        ...(ticket ? { "x-opencode-ticket": "1" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      redirect: "error",
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
  };

  const fetchRaw: OpencodeExtensionTransport["fetchRaw"] = (url, signal) =>
    doFetch(url, {
      headers,
      // the credentials are for this server only
      redirect: "error",
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]) : AbortSignal.timeout(TIMEOUT_MS),
    });

  const read = async (res: Response): Promise<unknown> => {
    if (!res.ok) throw new TerminalError(terminalFailure(res), res.status === 404 ? 404 : 502);
    return unwrap(await res.json().catch(() => undefined));
  };

  const readJson: OpencodeExtensionTransport["readJson"] = async (res, secret = "") => {
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new ProviderAuthError(safeProviderError(text, secret), res.status === 404 ? 404 : 502);
    }
    return unwrap(await res.json().catch(() => undefined));
  };

  const one = async (res: Response): Promise<PtyInfo> => {
    const info = ptyInfo(await read(res));
    if (!info) throw new TerminalError("terminal failed", 502);
    return info;
  };

  // OpenCode caches the branch until its watcher sees HEAD change. A
  // disabled watcher can leave every session in the checkout stale.
  // Only inspect a local session's own directory, never a query path.
  const localBranch: OpencodeExtensionTransport["localBranch"] = (path, directory) =>
    path === "/vcs" && directory && isAbsolute(directory) && isLoopback(opts.baseUrl)
      ? currentBranch(directory).catch(() => undefined)
      : Promise.resolve(undefined);

  const transport: OpencodeExtensionTransport = {
    base,
    directory: opts.directory,
    send,
    fetchRaw,
    readJson,
    localBranch,
  };

  const readGet = isV2 ? v2Get : v1Get;

  return {
    kind: "opencode",
    ...(opts.apiVersion ? { apiVersion: opts.apiVersion } : {}),
    paths: OPENCODE_EXTENSION_PATHS,
    // The server keeps one instance per directory: watchers, language servers,
    // and the file handles behind them. On Windows those handles keep a folder
    // from emptying, and only the server's own lifetime used to release them —
    // which is why a deleted worktree went away after the app was restarted.
    // Disposing the directory's instance is what the restart was doing, done
    // at the moment the folder is actually going away.
    dispose: async (directory) => {
      await read(await send("POST", "/instance/dispose", directory));
    },
    // Enabling or disabling a plugin updates GET /plugins/tools immediately,
    // but OpenCode only fetches that table when its plugin shim initializes.
    // v2 rebuilds every loaded location via POST /api/location/reload (204);
    // v1 disposes loaded instances via POST /global/dispose so the next
    // request/session re-runs the shim with the fresh table.
    reloadPlugins: async () => {
      const res = await send("POST", paths.reloadPlugins, undefined);
      if (!res.ok) throw new Error(`opencode reload failed (${res.status})`);
    },
    terminal: {
      shells: async (directory) => ptyShells(await read(await send("GET", paths.shells, directory))),
      list: async (directory) => {
        const rows = await read(await send("GET", "/pty", directory));
        if (!Array.isArray(rows)) return [];
        return rows.flatMap((row) => {
          const info = ptyInfo(row);
          return info && info.status === "running" ? [info] : [];
        });
      },
      create: async (directory, input) => {
        const body: Record<string, unknown> = { cwd: input.cwd ?? directory };
        if (input.command) body.command = input.command;
        if (input.args) body.args = input.args;
        if (input.title) body.title = input.title;
        if (input.env) body.env = input.env;
        if (input.rows && input.cols) body.size = { rows: input.rows, cols: input.cols };
        return one(await send("POST", "/pty", directory, body));
      },
      get: async (directory, id) => {
        if (!PTY_ID.test(id)) throw new TerminalError("not found", 404);
        return one(await send("GET", `/pty/${encodeURIComponent(id)}`, directory));
      },
      remove: async (directory, id) => {
        if (!PTY_ID.test(id)) throw new TerminalError("not found", 404);
        await read(await send("DELETE", `/pty/${encodeURIComponent(id)}`, directory));
      },
      resize: async (directory, id, size) => {
        if (!PTY_ID.test(id)) throw new TerminalError("not found", 404);
        await read(await send("PUT", `/pty/${encodeURIComponent(id)}`, directory, { size }));
      },
      open: async (directory, id, cursor) => {
        if (!PTY_ID.test(id)) throw new TerminalError("not found", 404);
        const minted = (await read(await send("POST", `/pty/${encodeURIComponent(id)}/connect-token`, directory))) as {
          ticket?: unknown;
        };
        if (!minted || typeof minted.ticket !== "string" || minted.ticket.length === 0)
          throw new TerminalError("terminal failed", 502);
        const url = new URL(`${base}/pty/${encodeURIComponent(id)}/connect`);
        url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
        url.searchParams.set("directory", directory);
        url.searchParams.set("ticket", minted.ticket);
        if (cursor !== undefined) url.searchParams.set("cursor", String(cursor));
        return { url: url.toString(), headers: { ...headers } };
      },
    },
    providers: isV2 ? v2Providers(transport) : v1Providers(transport),
    async get(path, query, directory, signal) {
      if (!OPENCODE_EXTENSION_PATHS.has(path)) return new Response(null, { status: 404 });
      const q = new URLSearchParams(query);
      // Where the read happens is strata's to choose (the session's directory,
      // else the connection's), never the caller's.
      q.delete("directory");
      q.delete("workspace");
      let upstream = path;
      if (path === "/session/diff") {
        const session = q.get("session");
        q.delete("session");
        // The id is placed in the path. Anything else would let a query pick a
        // different session, or walk out of this one.
        if (!session || !/^[\w.-]+$/.test(session)) return new Response(null, { status: 404 });
        upstream = `/session/${encodeURIComponent(session)}/diff`;
      }
      return readGet(transport, path, upstream, q, directory, signal);
    },
  };
}
