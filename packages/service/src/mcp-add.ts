/** A server the page can add. OpenCode stores this on the running process. */
export type McpServerConfig =
  | { type: "local"; command: string[]; environment?: Record<string, string> }
  | { type: "remote"; url: string; headers?: Record<string, string> };

export type McpAddRequest = { name: string; config: McpServerConfig };

const NAME = /^[\w][\w.-]{0,63}$/;
const MAX_PAIRS = 32;

function stringMap(raw: unknown): Record<string, string> | undefined | "invalid" {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "object" || Array.isArray(raw)) return "invalid";
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length > MAX_PAIRS) return "invalid";
  const out: Record<string, string> = {};
  for (const [k, v] of entries) {
    const key = k.trim();
    if (!key) continue;
    if (key.length > 200 || typeof v !== "string" || v.length > 4000) return "invalid";
    out[key] = v;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** The page sends a name plus a command line or an http(s) URL, never a config file. */
export function mcpAddRequest(body: unknown): McpAddRequest | { error: string } {
  if (!body || typeof body !== "object") return { error: "name required" };
  const raw = body as { name?: unknown; command?: unknown; url?: unknown; environment?: unknown; headers?: unknown };
  if (typeof raw.name !== "string" || !raw.name.trim()) return { error: "name required" };
  const name = raw.name.trim();
  if (!NAME.test(name) || name.includes("..")) return { error: "invalid name" };
  const hasCommand = raw.command !== undefined && raw.command !== "";
  const hasUrl = raw.url !== undefined && raw.url !== "";
  if (hasCommand && hasUrl) return { error: "command or url" };
  if (!hasCommand && !hasUrl) return { error: "command or url" };
  if (hasCommand) {
    if (typeof raw.command !== "string") return { error: "invalid command" };
    const command = splitCommand(raw.command);
    if (!command) return { error: "invalid command" };
    const environment = stringMap(raw.environment);
    if (environment === "invalid") return { error: "invalid environment" };
    return { name, config: { type: "local", command, ...(environment ? { environment } : {}) } };
  }
  if (typeof raw.url !== "string") return { error: "invalid url" };
  const url = remoteUrl(raw.url);
  if (!url) return { error: "invalid url" };
  const headers = stringMap(raw.headers);
  if (headers === "invalid") return { error: "invalid headers" };
  return { name, config: { type: "remote", url, ...(headers ? { headers } : {}) } };
}

/** Drop an upstream error that repeats the command, URL, or secret values. */
export function safeMcpError(
  err: unknown,
  secret: { command?: string[]; url?: string; secrets?: Record<string, string> },
): string {
  const text = err instanceof Error ? err.message : String(err);
  const needles = [
    ...(secret.command ?? []).filter((part) => part.length >= 8),
    ...(secret.url && secret.url.length >= 8 ? [secret.url] : []),
    ...Object.values(secret.secrets ?? {}).filter((part) => part.length >= 4),
  ];
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 200 || needles.some((part) => trimmed.includes(part))) return "mcp add failed";
  return trimmed;
}

function splitCommand(input: string): string[] | undefined {
  const text = input.trim();
  if (!text || text.length > 2000) return undefined;
  const out: string[] = [];
  let cur = "";
  let quote = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quote) {
      if (ch === '"') quote = false;
      else cur += ch;
      continue;
    }
    if (ch === '"') {
      quote = true;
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
  if (out.length > 16 || out.some((part) => part.length > 400)) return undefined;
  return out;
}

function remoteUrl(input: string): string | undefined {
  const text = input.trim();
  if (!text || text.length > 2000) return undefined;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return undefined;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
  return url.toString();
}
