import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { renameSyncWithRetry } from "./fs-retry";
import { dirname, join } from "node:path";
import { applyEdits, modify, parse, type ParseError } from "jsonc-parser";

const NAME_RE = /^[\w][\w.-]{0,63}$/;
const MAX_ARGS = 32;
const MAX_ARG_LEN = 2000;
const MAX_MAP_KEYS = 64;

export interface ManagedMcpConfig {
  type: "local" | "remote";
  command?: string[];
  environment?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  enabled: boolean;
  timeout?: number;
}

export interface FileMcpRecord {
  name: string;
  scope: "global" | "project";
  file: string;
  config: ManagedMcpConfig;
}

export class McpConfigError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
  ) {
    super(message);
    this.name = "McpConfigError";
  }
}

const RESERVED_NAMES = new Set(["__proto__", "constructor", "prototype"]);

export function validMcpName(name: string): boolean {
  return NAME_RE.test(name) && !name.includes("..") && !RESERVED_NAMES.has(name);
}

export function splitShellArgs(input: string): string[] | undefined {
  const text = input.trim();
  if (!text || text.length > 4000) return undefined;
  const out: string[] = [];
  let cur = "";
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === " " || ch === "\t") {
      if (!cur) continue;
      out.push(cur);
      cur = "";
      continue;
    }
    cur += ch;
  }
  if (quote || !cur) return undefined;
  out.push(cur);
  if (out.length === 0 || out.length > MAX_ARGS || out.some((part) => part.length > MAX_ARG_LEN)) {
    return undefined;
  }
  return out;
}

function parseStringMap(raw: unknown, label: string): Record<string, string> | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new McpConfigError(`${label} must be an object`, 400, "mcp_invalid");
  }
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length > MAX_MAP_KEYS) {
    throw new McpConfigError(`too many ${label} entries`, 400, "mcp_invalid");
  }
  const out: Record<string, string> = {};
  for (const [k, v] of entries) {
    const key = k.trim();
    if (!key) continue;
    if (typeof v !== "string") {
      throw new McpConfigError(`${label}.${key} must be a string`, 400, "mcp_invalid");
    }
    out[key] = v;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function validateMcpConfig(raw: unknown): ManagedMcpConfig {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new McpConfigError("config must be an object", 400, "mcp_invalid");
  }
  const obj = raw as Record<string, unknown>;
  const type = obj.type;
  if (type !== "local" && type !== "remote") {
    throw new McpConfigError("type must be local or remote", 400, "mcp_invalid");
  }
  const enabled = typeof obj.enabled === "boolean" ? obj.enabled : true;
  let timeout: number | undefined;
  if (obj.timeout !== undefined && obj.timeout !== null && obj.timeout !== "") {
    const num = Number(obj.timeout);
    if (!Number.isInteger(num) || num < 1_000 || num > 600_000) {
      throw new McpConfigError("timeout must be between 1000 and 600000 ms", 400, "mcp_invalid");
    }
    timeout = num;
  }

  if (type === "local") {
    let command: string[] | undefined;
    if (Array.isArray(obj.command)) {
      const parts = obj.command
        .filter((x): x is string => typeof x === "string")
        .map((x) => x.trim())
        .filter(Boolean);
      if (parts.length > 0 && parts.length <= MAX_ARGS && parts.every((p) => p.length <= MAX_ARG_LEN)) {
        command = parts;
      }
    } else if (typeof obj.command === "string") {
      command = splitShellArgs(obj.command);
    }
    if (!command || command.length === 0) {
      throw new McpConfigError("command is required for local MCP servers", 400, "mcp_command");
    }
    const environment = parseStringMap(obj.environment, "environment");
    return {
      type: "local",
      command,
      ...(environment ? { environment } : {}),
      enabled,
      ...(timeout !== undefined ? { timeout } : {}),
    };
  }

  const rawUrl = typeof obj.url === "string" ? obj.url.trim() : "";
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(rawUrl);
  } catch {
    throw new McpConfigError("valid http(s) url is required for remote MCP servers", 400, "mcp_url");
  }
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    throw new McpConfigError("url must use http or https", 400, "mcp_url");
  }
  const headers = parseStringMap(obj.headers, "headers");
  return {
    type: "remote",
    url: parsedUrl.toString(),
    ...(headers ? { headers } : {}),
    enabled,
    ...(timeout !== undefined ? { timeout } : {}),
  };
}

function normalizeLoadedEntry(raw: unknown): ManagedMcpConfig | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const enabled = typeof obj.enabled === "boolean" ? obj.enabled : true;
  const timeout =
    typeof obj.timeout === "number" && Number.isFinite(obj.timeout) ? obj.timeout : undefined;

  if (obj.type === "local" || (obj.type === undefined && Array.isArray(obj.command))) {
    const command = Array.isArray(obj.command)
      ? obj.command.filter((x): x is string => typeof x === "string")
      : [];
    if (command.length === 0) return undefined;
    const environment: Record<string, string> = {};
    if (obj.environment && typeof obj.environment === "object" && !Array.isArray(obj.environment)) {
      for (const [k, v] of Object.entries(obj.environment as Record<string, unknown>)) {
        if (typeof v === "string") environment[k] = v;
      }
    }
    return {
      type: "local",
      command,
      ...(Object.keys(environment).length > 0 ? { environment } : {}),
      enabled,
      ...(timeout !== undefined ? { timeout } : {}),
    };
  }

  if (obj.type === "remote" || (obj.type === undefined && typeof obj.url === "string")) {
    if (typeof obj.url !== "string" || !obj.url.trim()) return undefined;
    const headers: Record<string, string> = {};
    if (obj.headers && typeof obj.headers === "object" && !Array.isArray(obj.headers)) {
      for (const [k, v] of Object.entries(obj.headers as Record<string, unknown>)) {
        if (typeof v === "string") headers[k] = v;
      }
    }
    return {
      type: "remote",
      url: obj.url,
      ...(Object.keys(headers).length > 0 ? { headers } : {}),
      enabled,
      ...(timeout !== undefined ? { timeout } : {}),
    };
  }

  return undefined;
}

/**
 * Preferred config file to write into for a directory:
 * reuse existing `opencode.jsonc` first, then `opencode.json`, else create `opencode.json`.
 */
export function resolveTargetConfigFile(dir: string): string {
  const jsonc = join(dir, "opencode.jsonc");
  if (existsSync(jsonc)) return jsonc;
  const json = join(dir, "opencode.json");
  if (existsSync(json)) return json;
  return json;
}

function parseConfigFile(file: string): Record<string, unknown> | undefined {
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
  const errors: ParseError[] = [];
  const parsed: unknown = parse(raw, errors, { allowTrailingComma: true });
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  return parsed as Record<string, unknown>;
}

/**
 * Read MCP definitions from a directory. Reads `config.json`, `opencode.json`
 * then `opencode.jsonc` (the files OpenCode loads, later wins) and remembers
 * the exact file each entry came from so edits/deletes hit the right file.
 */
export function readMcpEntriesFromDir(dir: string, scope: "global" | "project"): FileMcpRecord[] {
  const byName = new Map<string, FileMcpRecord>();
  for (const filename of ["config.json", "opencode.json", "opencode.jsonc"]) {
    const file = join(dir, filename);
    const parsed = parseConfigFile(file);
    const mcp = parsed?.mcp;
    if (!mcp || typeof mcp !== "object" || Array.isArray(mcp)) continue;
    for (const [name, rawEntry] of Object.entries(mcp as Record<string, unknown>)) {
      const config = normalizeLoadedEntry(rawEntry);
      if (!config) continue;
      byName.set(name, { name, scope, file, config });
    }
  }
  return [...byName.values()];
}

function toJsonEntry(config: ManagedMcpConfig): Record<string, unknown> {
  if (config.type === "local") {
    return {
      type: "local",
      command: config.command,
      ...(config.environment && Object.keys(config.environment).length > 0
        ? { environment: config.environment }
        : {}),
      enabled: config.enabled,
      ...(config.timeout !== undefined ? { timeout: config.timeout } : {}),
    };
  }
  return {
    type: "remote",
    url: config.url,
    ...(config.headers && Object.keys(config.headers).length > 0
      ? { headers: config.headers }
      : {}),
    enabled: config.enabled,
    ...(config.timeout !== undefined ? { timeout: config.timeout } : {}),
  };
}

function writeAtomic(file: string, content: string): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.strata-tmp-${process.pid}-${Date.now()}`;
  try {
    writeFileSync(tmp, content, "utf8");
    renameSyncWithRetry(tmp, file);
  } catch (error) {
    try {
      unlinkSync(tmp);
    } catch {
      // ignore
    }
    throw error;
  }
}

function ensureValidJsonc(raw: string, file: string): void {
  const errors: ParseError[] = [];
  const parsed: unknown = parse(raw, errors, { allowTrailingComma: true });
  if (errors.length > 0 || !parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new McpConfigError(`could not parse ${file} as a JSON/JSONC object`, 422, "mcp_parse");
  }
}

/**
 * Insert or update `mcp[name]` in-place while preserving all comments,
 * formatting, and unrelated fields in `opencode.jsonc` / `opencode.json`.
 */
export function upsertMcpInFile(file: string, name: string, config: ManagedMcpConfig): void {
  if (!validMcpName(name)) {
    throw new McpConfigError("invalid MCP server name", 400, "mcp_name");
  }
  let raw = "{\n}\n";
  if (existsSync(file)) {
    raw = readFileSync(file, "utf8");
    if (raw.trim().length > 0) {
      ensureValidJsonc(raw, file);
    } else {
      raw = "{\n}\n";
    }
  }
  const edits = modify(raw, ["mcp", name], toJsonEntry(config), {
    formattingOptions: { insertSpaces: true, tabSize: 2, eol: "\n" },
  });
  const next = applyEdits(raw, edits);
  writeAtomic(file, next.endsWith("\n") ? next : `${next}\n`);
}

/**
 * Remove `mcp[name]` in-place without disturbing any comments or sibling keys.
 */
export function deleteMcpInFile(file: string, name: string): boolean {
  if (!existsSync(file)) return false;
  const raw = readFileSync(file, "utf8");
  ensureValidJsonc(raw, file);
  const parsed = parse(raw, [], { allowTrailingComma: true }) as { mcp?: Record<string, unknown> };
  if (!parsed?.mcp || !Object.prototype.hasOwnProperty.call(parsed.mcp, name)) {
    return false;
  }
  const edits = modify(raw, ["mcp", name], undefined, {
    formattingOptions: { insertSpaces: true, tabSize: 2, eol: "\n" },
  });
  const next = applyEdits(raw, edits);
  writeAtomic(file, next.endsWith("\n") ? next : `${next}\n`);
  return true;
}
