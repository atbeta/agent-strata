// The browser deployment of this service.
//
// The desktop build is a loopback API with a capability token the shell
// holds. A web build is the other shape: one process serves the built UI and
// the API on the same origin, behind whatever reverse proxy the operator
// already runs, and an optional password stands in front of the API. Nothing
// here runs unless `web` is set. A desktop launch never sets it.

import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, realpathSync, statSync } from "node:fs";
import { extname, join, resolve, sep } from "node:path";
import { isLoopbackHost, type WebReach } from "./shell-origin";

const SESSION_COOKIE = "strata_session";
const SESSION_SECONDS = 14 * 24 * 60 * 60;
const LOGIN_LIMIT = 8;
const LOGIN_WINDOW_MS = 10 * 60 * 1000;

const ASSET_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
  ".json": "application/json",
  ".map": "application/json",
};

export interface WebConfig {
  enabled: boolean;
  bindHost: string;
  uiDir?: string;
  reach?: WebReach;
  auth: WebAuth;
}

export interface WebAuth {
  readonly required: boolean;
  ok(cookie: string | null, now?: number): boolean;
  login(password: string, ip: string, secure: boolean, now?: number): { status: number; cookie?: string };
  clearCookie(secure: boolean): string;
}

/** The browser UI calls `/api/...`. The routes themselves live at the root. */
export function stripApiPrefix(pathname: string): string {
  if (pathname === "/api") return "/";
  if (pathname.startsWith("/api/")) return pathname.slice(4) || "/";
  return pathname;
}

/**
 * Who may call the API once the origin guard has passed.
 *
 * No password and no capability token means a service someone started by
 * hand, which asks for nothing. Either credential on its own is enough when
 * one of them is configured, so a script can keep using the token while the
 * browser signs in with the password. A health check and the MCP ticket
 * endpoint stay open: the ticket is its own unguessable credential, and a
 * probe that needed a password could not tell a dead process from a locked one.
 */
export function requestAdmitted(opts: {
  health: boolean;
  ticket: boolean;
  tokenConfigured: boolean;
  tokenOk: boolean;
  passwordRequired: boolean;
  sessionOk: boolean;
}): boolean {
  if (opts.health || opts.ticket) return true;
  if (!opts.tokenConfigured && !opts.passwordRequired) return true;
  return opts.tokenOk || opts.sessionOk;
}

export function denialError(passwordRequired: boolean): "login" | "unauthorized" {
  return passwordRequired ? "login" : "unauthorized";
}

/** HTTPS at the proxy counts. The service itself usually sees plain HTTP. */
export function cookieSecure(req: Request): boolean {
  if (new URL(req.url).protocol === "https:") return true;
  return req.headers.get("x-forwarded-proto")?.split(",")[0]?.trim().toLowerCase() === "https";
}

/**
 * The address a failed login is counted against.
 *
 * The last forwarded hop is the one the proxy appended. The first hop is
 * whatever the client typed, which makes the limit optional.
 */
export function clientAddress(req: Request, socket: string | undefined): string {
  const forwarded = req.headers.get("x-forwarded-for");
  if (forwarded) {
    const parts = forwarded.split(",").map((part) => part.trim()).filter(Boolean);
    const last = parts.at(-1);
    if (last) return last;
  }
  return socket || "local";
}

export function resolveWeb(opts: {
  web?: boolean;
  bindHost?: string;
  uiDir?: string;
  webHosts?: string[];
  webPassword?: string;
}): WebConfig {
  const enabled = opts.web === true;
  const bindHost = opts.bindHost?.trim() || "127.0.0.1";
  const uiDir = opts.uiDir?.trim() || undefined;
  const hosts = (opts.webHosts ?? []).map((host) => host.trim().toLowerCase()).filter(Boolean);
  const password = opts.webPassword?.trim() || undefined;
  return {
    enabled,
    bindHost,
    uiDir: enabled ? uiDir : undefined,
    reach: enabled ? { hosts } : undefined,
    auth: createWebAuth(enabled ? password : undefined),
  };
}

export interface WebEnv {
  web: boolean;
  bindHost: string;
  uiDir?: string;
  webHosts: string[];
  webPassword?: string;
  warnings: string[];
}

/** What `main` reads. Blank values are unset, so an empty compose variable does not lock the door with an empty password. */
export function webFromEnv(env: NodeJS.ProcessEnv, cwd: string): WebEnv {
  const web = env.STRATA_WEB === "1" || env.STRATA_WEB === "true";
  const bindHost = env.STRATA_HOST?.trim() || "127.0.0.1";
  const webHosts = (env.STRATA_WEB_HOSTS ?? "")
    .split(",")
    .map((host) => host.trim().toLowerCase())
    .filter(Boolean);
  const webPassword = env.STRATA_WEB_PASSWORD?.trim() || undefined;
  let uiDir = env.STRATA_UI_DIR?.trim() || undefined;
  const warnings: string[] = [];
  if (web && !uiDir) {
    const candidate = join(cwd, "apps/desktop/ui/dist");
    uiDir = candidate;
  }
  if (web && uiDir && !existsSync(join(uiDir, "index.html"))) {
    warnings.push(`agent-strata web: no UI at ${uiDir}; the API is up and the page is not`);
  }
  if (web && !webPassword && !env.STRATA_API_TOKEN?.trim()) {
    warnings.push("agent-strata web: no STRATA_WEB_PASSWORD — anyone who can open this host can drive agents");
  }
  if (web && !isLoopbackHost(bindHost) && webHosts.length === 0) {
    warnings.push("agent-strata web: listening beyond loopback with no STRATA_WEB_HOSTS allowlist");
  }
  return { web, bindHost, uiDir: web ? uiDir : undefined, webHosts, webPassword, warnings };
}

export function createWebAuth(password: string | undefined): WebAuth {
  const secret = randomBytes(32);
  const fails = new Map<string, { n: number; until: number }>();

  const sign = (exp: number): string => {
    const payload = String(exp);
    const sig = createHmac("sha256", secret).update(payload).digest("base64url");
    return `${payload}.${sig}`;
  };

  const valid = (token: string, nowSec: number): boolean => {
    const dot = token.indexOf(".");
    if (dot <= 0) return false;
    const payload = token.slice(0, dot);
    const sig = token.slice(dot + 1);
    const expected = createHmac("sha256", secret).update(payload).digest("base64url");
    const left = Buffer.from(sig);
    const right = Buffer.from(expected);
    if (left.length !== right.length || !timingSafeEqual(left, right)) return false;
    const exp = Number(payload);
    return Number.isFinite(exp) && exp > nowSec;
  };

  return {
    required: Boolean(password),
    ok(cookie, now = Date.now()) {
      if (!password) return false;
      const token = readCookie(cookie, SESSION_COOKIE);
      return !!token && valid(token, Math.floor(now / 1000));
    },
    login(given, ip, secure, now = Date.now()) {
      if (!password) return { status: 404 };
      const row = fails.get(ip);
      if (row && row.until > now && row.n >= LOGIN_LIMIT) return { status: 429 };
      if (!sameSecret(given, password)) {
        const n = row && row.until > now ? row.n + 1 : 1;
        fails.set(ip, { n, until: now + LOGIN_WINDOW_MS });
        if (fails.size > 1000) {
          for (const [key, item] of fails) if (item.until <= now) fails.delete(key);
        }
        return { status: 401 };
      }
      fails.delete(ip);
      const exp = Math.floor(now / 1000) + SESSION_SECONDS;
      return { status: 200, cookie: sessionCookie(sign(exp), secure, SESSION_SECONDS) };
    },
    clearCookie(secure) {
      return sessionCookie("", secure, 0);
    },
  };
}

function sessionCookie(token: string, secure: boolean, maxAge: number): string {
  const parts = [`${SESSION_COOKIE}=${token}`, "HttpOnly", "Path=/", "SameSite=Lax", `Max-Age=${maxAge}`];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

function readCookie(header: string | null, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return undefined;
}

/** Equal secrets, including a wrong length, without stopping at the first difference. */
function sameSecret(given: string, expected: string): boolean {
  const left = createHash("sha256").update(given).digest();
  const right = createHash("sha256").update(expected).digest();
  return timingSafeEqual(left, right);
}

const AUTH_PATHS = new Set(["/auth/login", "/auth/logout", "/auth/session"]);

export function isAuthPath(pathname: string): boolean {
  return AUTH_PATHS.has(pathname);
}

export async function webAuthResponse(
  req: Request,
  pathname: string,
  auth: WebAuth,
  ip: string,
): Promise<Response | undefined> {
  if (!isAuthPath(pathname)) return undefined;
  const secure = cookieSecure(req);
  if (req.method === "GET" && pathname === "/auth/session") {
    return Response.json({ required: auth.required, ok: auth.ok(req.headers.get("cookie")) });
  }
  if (req.method === "POST" && pathname === "/auth/logout") {
    return jsonWithCookie({ ok: true }, 200, auth.clearCookie(secure));
  }
  if (req.method === "POST" && pathname === "/auth/login") {
    let password = "";
    try {
      const body = (await req.json()) as { password?: unknown };
      password = typeof body.password === "string" ? body.password : "";
    } catch {
      return Response.json({ error: "login" }, { status: 400 });
    }
    const result = auth.login(password, ip, secure);
    if (result.status === 200 && result.cookie) return jsonWithCookie({ ok: true }, 200, result.cookie);
    if (result.status === 404) return Response.json({ error: "not found" }, { status: 404 });
    return Response.json({ error: "login" }, { status: result.status });
  }
  return Response.json({ error: "not found" }, { status: 404 });
}

function jsonWithCookie(data: unknown, status: number, cookie: string): Response {
  const headers = new Headers({ "content-type": "application/json" });
  headers.append("set-cookie", cookie);
  return new Response(JSON.stringify(data), { status, headers });
}

/**
 * A file from the built UI, or nothing when this path is an API route.
 *
 * `/` is the app. Everything else has to be a real file inside the directory:
 * a missing script must not come back as the app, and a `..` segment must not
 * walk out of it. Hashed files under `assets/` can be cached; the document cannot.
 */
export function uiAsset(uiDir: string, pathname: string): Response | undefined {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return undefined;
  }
  if (decoded.includes("\0")) return undefined;
  const root = resolve(uiDir);
  let rootReal: string;
  try {
    rootReal = realpathSync(root);
  } catch {
    return undefined;
  }
  const rel = decoded === "/" ? "index.html" : decoded.replace(/^\/+/, "");
  if (!rel || rel.endsWith("/")) return undefined;
  const target = resolve(root, rel);
  if (target !== root && !target.startsWith(root + sep)) return undefined;
  let real: string;
  try {
    if (!statSync(target).isFile()) return undefined;
    real = realpathSync(target);
  } catch {
    return undefined;
  }
  if (real !== rootReal && !real.startsWith(rootReal + sep)) return undefined;
  const type = ASSET_TYPES[extname(real).toLowerCase()] ?? "application/octet-stream";
  const hashed = rel.startsWith("assets/");
  return new Response(Bun.file(real), {
    headers: {
      "content-type": type,
      "cache-control": hashed ? "public, max-age=31536000, immutable" : "no-cache",
      "x-content-type-options": "nosniff",
    },
  });
}
