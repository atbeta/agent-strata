import { isAbsolute, resolve } from "node:path";
import type { ConnectionRegistry } from "./connection-registry";
import { machineTier } from "./connections";
import { mcpAuthCode, mcpAuthStartView } from "./mcp-auth";
import {
  deleteMcpInFile,
  McpConfigError,
  readMcpEntriesFromDir,
  resolveTargetConfigFile,
  upsertMcpInFile,
  validateMcpConfig,
  validMcpName,
  type ManagedMcpConfig,
} from "./mcp-config";
import {
  getCachedMcpInventory,
  probeRemoteMcp,
  readV1McpInventory,
  type McpInventory,
} from "./mcp-probe";

interface McpManageDeps {
  connections: ConnectionRegistry;
  opencodeConfigDir?: string;
  knownDirs(connectionId?: string): Promise<Map<string, { directory: string; name?: string }>>;
  hasRunningSessions?(connectionId: string): boolean;
}

interface LiveMcpStatus {
  status: "connected" | "disabled" | "failed" | "needs_auth" | "needs_client_registration";
  error?: string;
}

export interface ManagedMcpItem {
  name: string;
  scope: "global" | "project" | "runtime";
  file: string | null;
  writable: boolean;
  config?: ManagedMcpConfig;
  status?: LiveMcpStatus;
  inventory?: McpInventory;
}

function samePath(a: string, b: string): boolean {
  const left = resolve(a);
  const right = resolve(b);
  return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
}

async function resolveConnection(deps: McpManageDeps, connectionId: string, workspace?: string) {
  const connection = deps.connections.get(connectionId);
  if (!connection || connection.extension?.kind !== "opencode") {
    throw new McpConfigError("OpenCode connection not found", 404, "connection_not_found");
  }
  const local = machineTier(connection.backend, connection.baseUrl) === "local";
  let validWorkspace: string | undefined;
  if (workspace) {
    if (!isAbsolute(workspace)) {
      throw new McpConfigError("workspace must be absolute", 400, "workspace_invalid");
    }
    const known = await deps.knownDirs(connectionId);
    if (![...known.keys()].some((dir) => samePath(dir, workspace))) {
      throw new McpConfigError("workspace is not known to this connection", 400, "workspace_unknown");
    }
    validWorkspace = workspace;
  }
  return { connection, local, workspace: validWorkspace };
}

async function readLiveStatuses(
  connection: NonNullable<ReturnType<ConnectionRegistry["get"]>>,
  workspace?: string,
): Promise<Record<string, LiveMcpStatus>> {
  try {
    const res = await connection.extension!.get("/mcp", new URLSearchParams(), workspace);
    if (!res.ok) return {};
    const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body !== "object" || Array.isArray(body)) return {};
    const out: Record<string, LiveMcpStatus> = {};
    for (const [name, raw] of Object.entries(body)) {
      if (!raw || typeof raw !== "object") continue;
      const item = raw as { status?: unknown; error?: unknown };
      if (typeof item.status === "string") {
        out[name] = {
          status: item.status as LiveMcpStatus["status"],
          ...(typeof item.error === "string" ? { error: item.error } : {}),
        };
      }
    }
    return out;
  } catch {
    return {};
  }
}

async function reloadOpenCode(connection: NonNullable<ReturnType<ConnectionRegistry["get"]>>): Promise<boolean> {
  try {
    if (!connection.extension?.reloadPlugins) return false;
    await connection.extension.reloadPlugins();
    return true;
  } catch {
    return false;
  }
}

function toRuntimeMcpConfig(
  config: ManagedMcpConfig,
):
  | { type: "local"; command: string[]; environment?: Record<string, string>; enabled?: boolean; timeout?: number }
  | { type: "remote"; url: string; headers?: Record<string, string>; enabled?: boolean; timeout?: number } {
  if (config.type === "local") {
    return {
      type: "local",
      command: config.command ?? [],
      ...(config.environment ? { environment: config.environment } : {}),
      enabled: config.enabled,
      ...(config.timeout !== undefined ? { timeout: config.timeout } : {}),
    };
  }
  return {
    type: "remote",
    url: config.url ?? "",
    ...(config.headers ? { headers: config.headers } : {}),
    enabled: config.enabled,
    ...(config.timeout !== undefined ? { timeout: config.timeout } : {}),
  };
}

function failure(error: unknown): Response {
  if (error instanceof McpConfigError) {
    return Response.json({ error: error.message, code: error.code }, { status: error.status });
  }
  return Response.json(
    { error: error instanceof Error ? error.message : String(error) },
    { status: 500 },
  );
}

export async function mcpManageRoute(
  req: Request,
  path: string,
  deps: McpManageDeps,
): Promise<Response | undefined> {
  if (path !== "/mcp/manage" && !path.startsWith("/mcp/manage/")) return undefined;
  const url = new URL(req.url);

  try {
    // GET /mcp/manage?connection=<id>[&workspace=<dir>]
    if (path === "/mcp/manage" && req.method === "GET") {
      const connectionId = url.searchParams.get("connection") ?? "";
      const workspace = url.searchParams.get("workspace") ?? "";
      const { connection, local, workspace: validWorkspace } = await resolveConnection(
        deps,
        connectionId,
        workspace || undefined,
      );
      const known = await deps.knownDirs(connectionId);
      const live = await readLiveStatuses(connection, validWorkspace);

      const items: ManagedMcpItem[] = [];
      const seen = new Set<string>();

      if (local && deps.opencodeConfigDir) {
        for (const rec of readMcpEntriesFromDir(deps.opencodeConfigDir, "global")) {
          seen.add(rec.name);
          items.push({
            name: rec.name,
            scope: "global",
            file: rec.file,
            writable: true,
            config: rec.config,
            status: live[rec.name],
          });
        }
      }

      if (local && validWorkspace) {
        for (const rec of readMcpEntriesFromDir(validWorkspace, "project")) {
          seen.add(rec.name);
          items.push({
            name: rec.name,
            scope: "project",
            file: rec.file,
            writable: true,
            config: rec.config,
            status: live[rec.name],
          });
        }
      }

      // Include runtime-only or remote servers not present in local config files.
      for (const [name, status] of Object.entries(live)) {
        if (seen.has(name)) continue;
        items.push({
          name,
          scope: "runtime",
          file: null,
          writable: false,
          status,
        });
      }

      items.sort((a, b) => a.name.localeCompare(b.name) || a.scope.localeCompare(b.scope));

      const v1Inventory = await readV1McpInventory(
        connection,
        validWorkspace,
        [...new Set(items.map((item) => item.name))],
      );
      for (const item of items) {
        const cached = getCachedMcpInventory(connection.id, item.name, item.config);
        const inv = cached ?? v1Inventory.get(item.name);
        if (inv) item.inventory = inv;
      }

      return Response.json({
        servers: items,
        workspaces: [...known.values()],
        workspace: validWorkspace ?? null,
        connection: { id: connection.id, name: connection.name, local },
        globalAvailable: local && Boolean(deps.opencodeConfigDir),
      });
    }

    // POST /mcp/manage/inspect — non-blocking tool & resource discovery for remote MCP servers
    if (path === "/mcp/manage/inspect" && req.method === "POST") {
      const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
      const connectionId = typeof body?.connection === "string" ? body.connection : "";
      const workspace = typeof body?.workspace === "string" ? body.workspace : undefined;
      const force = body?.force === true;
      const onlyNames = Array.isArray(body?.names)
        ? new Set(body.names.filter((x): x is string => typeof x === "string" && x.length > 0))
        : undefined;
      const { connection, local, workspace: validWorkspace } = await resolveConnection(
        deps,
        connectionId,
        workspace || undefined,
      );
      const live = await readLiveStatuses(connection, validWorkspace);
      const configsByName = new Map<string, ManagedMcpConfig>();
      if (local && deps.opencodeConfigDir) {
        for (const rec of readMcpEntriesFromDir(deps.opencodeConfigDir, "global")) {
          configsByName.set(rec.name, rec.config);
        }
      }
      if (local && validWorkspace) {
        for (const rec of readMcpEntriesFromDir(validWorkspace, "project")) {
          configsByName.set(rec.name, rec.config);
        }
      }

      const targets: { name: string; config: ManagedMcpConfig }[] = [];
      for (const [name, config] of configsByName) {
        if (onlyNames && !onlyNames.has(name)) continue;
        if (config.type !== "remote" || !config.url) continue;
        const st = live[name]?.status;
        // Skip servers explicitly disabled or awaiting sign-in unless specifically requested.
        if (!onlyNames && (config.enabled === false || st === "disabled" || st === "needs_auth")) continue;
        targets.push({ name, config });
      }

      const inventory: Record<string, McpInventory> = {};
      if (!force) {
        const v1 = await readV1McpInventory(
          connection,
          validWorkspace,
          [...configsByName.keys()],
        );
        for (const [name, inv] of v1) {
          if (!onlyNames || onlyNames.has(name)) inventory[name] = inv;
        }
      }

      const PROBE_CONCURRENCY = 4;
      let cursor = 0;
      const runWorker = async () => {
        while (cursor < targets.length) {
          const current = targets[cursor++]!;
          if (!force && inventory[current.name]?.source === "probe") continue;
          const probed = await probeRemoteMcp(connection.id, current.name, current.config, { force });
          if (probed) inventory[current.name] = probed;
        }
      };
      await Promise.all(
        Array.from({ length: Math.min(PROBE_CONCURRENCY, targets.length) }, () => runWorker()),
      );

      return Response.json({ inventory });
    }

    // PUT /mcp/manage/:name — create or update persistent config entry
    const itemMatch = path.match(/^\/mcp\/manage\/([^/]+)$/);
    if (itemMatch && req.method === "PUT") {
      const name = decodeURIComponent(itemMatch[1]!);
      if (!validMcpName(name)) {
        throw new McpConfigError("invalid MCP server name", 400, "mcp_name");
      }
      const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
      const connectionId = typeof body?.connection === "string" ? body.connection : "";
      const workspace = typeof body?.workspace === "string" ? body.workspace : undefined;
      const scope = body?.scope;
      if (scope !== "global" && scope !== "project") {
        throw new McpConfigError("scope must be global or project", 400, "mcp_scope");
      }
      const { connection, local, workspace: validWorkspace } = await resolveConnection(
        deps,
        connectionId,
        workspace || undefined,
      );
      if (!local) {
        throw new McpConfigError("remote OpenCode config is read-only", 403, "mcp_readonly");
      }
      const targetDir = scope === "global" ? deps.opencodeConfigDir : validWorkspace;
      if (!targetDir) {
        throw new McpConfigError("config directory is not available for this scope", 400, "mcp_dir");
      }
      const config = validateMcpConfig(body?.config);
      const existing = readMcpEntriesFromDir(targetDir, scope).find((r) => r.name === name);
      const file = existing?.file ?? resolveTargetConfigFile(targetDir);
      upsertMcpInFile(file, name, config);
      const running = deps.hasRunningSessions?.(connection.id) ?? false;
      let reloaded = false;
      let deferred = false;
      if (!config.enabled) {
        // Disabling only needs a live disconnect — never disrupts running sessions.
        if (connection.mcpDisconnect) {
          try {
            await connection.mcpDisconnect(name, validWorkspace);
            reloaded = true;
          } catch {
            if (running) deferred = true;
            else reloaded = await reloadOpenCode(connection);
          }
        } else if (running) {
          deferred = true;
        } else {
          reloaded = await reloadOpenCode(connection);
        }
      } else {
        // Prefer lossless runtime registration (POST /mcp or POST /api/mcp):
        // takes effect immediately on both v1 and v2 without disturbing running sessions.
        let appliedLive = false;
        if (connection.mcpAdd) {
          try {
            await connection.mcpAdd(name, toRuntimeMcpConfig(config), validWorkspace);
            appliedLive = true;
            reloaded = true;
            const live = await readLiveStatuses(connection, validWorkspace);
            if (live[name]?.status === "disabled" || live[name]?.status === "failed") {
              await connection.mcpConnect?.(name, validWorkspace).catch(() => {});
            }
          } catch {
            appliedLive = false;
          }
        }
        if (!appliedLive) {
          if (running) {
            deferred = true;
          } else {
            reloaded = await reloadOpenCode(connection);
            if (reloaded) {
              await connection.mcpConnect?.(name, validWorkspace).catch(() => {});
            }
          }
        }
      }
      return Response.json({
        ok: true,
        name,
        scope,
        file,
        reloaded,
        ...(deferred ? { deferred: true } : {}),
      });
    }

    // DELETE /mcp/manage/:name?connection=<id>&scope=global|project[&workspace=<dir>]
    if (itemMatch && req.method === "DELETE") {
      const name = decodeURIComponent(itemMatch[1]!);
      if (!validMcpName(name)) {
        throw new McpConfigError("invalid MCP server name", 400, "mcp_name");
      }
      const connectionId = url.searchParams.get("connection") ?? "";
      const workspace = url.searchParams.get("workspace") ?? undefined;
      const scope = url.searchParams.get("scope");
      if (scope !== "global" && scope !== "project") {
        throw new McpConfigError("scope must be global or project", 400, "mcp_scope");
      }
      const { connection, local, workspace: validWorkspace } = await resolveConnection(
        deps,
        connectionId,
        workspace || undefined,
      );
      if (!local) {
        throw new McpConfigError("remote OpenCode config is read-only", 403, "mcp_readonly");
      }
      const targetDir = scope === "global" ? deps.opencodeConfigDir : validWorkspace;
      if (!targetDir) {
        throw new McpConfigError("config directory is not available for this scope", 400, "mcp_dir");
      }
      const existing = readMcpEntriesFromDir(targetDir, scope).find((r) => r.name === name);
      if (!existing) {
        throw new McpConfigError("MCP server not found in config", 404, "mcp_not_found");
      }
      deleteMcpInFile(existing.file, name);
      await connection.mcpDisconnect?.(name, validWorkspace).catch(() => {});
      const running = deps.hasRunningSessions?.(connection.id) ?? false;
      if (running) {
        return Response.json({ ok: true, reloaded: false, deferred: true });
      }
      const reloaded = await reloadOpenCode(connection);
      return Response.json({ ok: true, reloaded });
    }

    // POST /mcp/manage/:name/(connect|disconnect)
    const toggleMatch = path.match(/^\/mcp\/manage\/([^/]+)\/(connect|disconnect)$/);
    if (toggleMatch && req.method === "POST") {
      const name = decodeURIComponent(toggleMatch[1]!);
      if (!validMcpName(name)) {
        throw new McpConfigError("invalid MCP server name", 400, "mcp_name");
      }
      const action = toggleMatch[2] as "connect" | "disconnect";
      const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
      const connectionId = typeof body?.connection === "string" ? body.connection : "";
      const workspace = typeof body?.workspace === "string" ? body.workspace : undefined;
      const { connection, workspace: validWorkspace } = await resolveConnection(
        deps,
        connectionId,
        workspace || undefined,
      );
      if (action === "connect") {
        if (!connection.mcpConnect) throw new McpConfigError("connect not supported", 400, "mcp_unsupported");
        await connection.mcpConnect(name, validWorkspace);
      } else {
        if (!connection.mcpDisconnect) throw new McpConfigError("disconnect not supported", 400, "mcp_unsupported");
        await connection.mcpDisconnect(name, validWorkspace);
      }
      const live = await readLiveStatuses(connection, validWorkspace);
      return Response.json({ ok: true, status: live[name] });
    }

    // POST /mcp/manage/:name/auth | /auth/callback
    const authMatch = path.match(/^\/mcp\/manage\/([^/]+)\/auth(\/callback)?$/);
    if (authMatch && req.method === "POST") {
      const name = decodeURIComponent(authMatch[1]!);
      if (!validMcpName(name)) {
        throw new McpConfigError("invalid MCP server name", 400, "mcp_name");
      }
      const isCallback = Boolean(authMatch[2]);
      const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
      const connectionId = typeof body?.connection === "string" ? body.connection : "";
      const workspace = typeof body?.workspace === "string" ? body.workspace : undefined;
      const { connection, workspace: validWorkspace } = await resolveConnection(
        deps,
        connectionId,
        workspace || undefined,
      );
      if (!isCallback) {
        if (!connection.mcpAuthStart) throw new McpConfigError("auth not supported", 400, "mcp_unsupported");
        const started = await connection.mcpAuthStart(name, validWorkspace, req.signal);
        return Response.json(mcpAuthStartView(started));
      }
      if (!connection.mcpAuthFinish) throw new McpConfigError("auth callback not supported", 400, "mcp_unsupported");
      const code = mcpAuthCode(body?.code);
      if (!code) throw new McpConfigError("invalid authorization code", 400, "mcp_auth_code");
      await connection.mcpAuthFinish(name, code, validWorkspace, req.signal);
      const live = await readLiveStatuses(connection, validWorkspace);
      return Response.json({ ok: true, status: live[name] });
    }

    return undefined;
  } catch (error) {
    return failure(error);
  }
}
