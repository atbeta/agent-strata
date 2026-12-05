import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startService, type RunningService } from "../src/index";
import { requestAdmitted, uiAsset, webFromEnv } from "../src/web";

const page = {
  host: "app.example",
  origin: "https://app.example",
  "sec-fetch-site": "same-origin",
};

function cookieOf(res: Response): string {
  const set = res.headers.get("set-cookie") ?? "";
  const pair = set.split(";")[0]?.trim() ?? "";
  if (!pair.startsWith("strata_session=")) throw new Error(`no session cookie in ${set}`);
  return pair;
}

describe("web mode", () => {
  const root = mkdtempSync(join(tmpdir(), "strata-web-"));
  const dir = join(root, "ui");
  mkdirSync(join(dir, "assets"), { recursive: true });
  writeFileSync(join(dir, "index.html"), "<!doctype html><title>strata</title>");
  writeFileSync(join(dir, "assets/app.js"), "console.log(1)");
  writeFileSync(join(root, "secret.txt"), "nope");

  let svc: RunningService;
  let base = "";
  const stop: RunningService[] = [];

  afterAll(() => {
    for (const item of stop) item.stop();
    rmSync(root, { recursive: true, force: true });
  });

  test("a public host is the page we served, and another site is still not", async () => {
    svc = startService({
      db: ":memory:",
      port: 0,
      web: true,
      uiDir: dir,
      webPassword: "correct horse",
      desktopDir: dir,
    });
    stop.push(svc);
    base = `http://127.0.0.1:${svc.port}`;

    const home = await fetch(`${base}/`, { headers: page });
    expect(home.status).toBe(200);
    expect(await home.text()).toContain("strata");
    expect(home.headers.get("cache-control")).toBe("no-cache");

    const asset = await fetch(`${base}/assets/app.js`, { headers: page });
    expect(asset.status).toBe(200);
    expect(await asset.text()).toContain("console.log");
    expect(asset.headers.get("cache-control")).toContain("immutable");

    expect(uiAsset(dir, "/../secret.txt")).toBeUndefined();
    expect(uiAsset(dir, "/%2e%2e/secret.txt")).toBeUndefined();
    const escaped = await fetch(`${base}/%2e%2e/secret.txt`, { headers: page });
    expect(await escaped.text()).not.toContain("nope");

    expect((await fetch(`${base}/sessions`, { headers: { host: "app.example", origin: "https://evil.example", "sec-fetch-site": "cross-site" } })).status).toBe(403);
    expect((await fetch(`${base}/sessions`, { headers: { host: "app.example", origin: "http://app.example:9", "sec-fetch-site": "same-site" } })).status).toBe(403);
    expect((await fetch(`${base}/health`)).status).toBe(200);
  });

  test("the password is a session cookie, and the /api prefix is the same API", async () => {
    const locked = await fetch(`${base}/sessions`, { headers: page });
    expect(locked.status).toBe(401);
    expect(((await locked.json()) as { error: string }).error).toBe("login");

    const wrong = await fetch(`${base}/auth/login`, {
      method: "POST",
      headers: { ...page, "content-type": "application/json" },
      body: JSON.stringify({ password: "nope" }),
    });
    expect(wrong.status).toBe(401);

    const login = await fetch(`${base}/auth/login`, {
      method: "POST",
      headers: { ...page, "content-type": "application/json", "x-forwarded-proto": "https" },
      body: JSON.stringify({ password: "correct horse" }),
    });
    expect(login.status).toBe(200);
    expect(login.headers.get("set-cookie")).toContain("HttpOnly");
    expect(login.headers.get("set-cookie")).toContain("Secure");
    const cookie = cookieOf(login);

    const sessions = await fetch(`${base}/api/sessions`, { headers: { ...page, cookie } });
    expect(sessions.status).toBe(200);

    const session = await fetch(`${base}/api/auth/session`, { headers: { ...page, cookie } });
    expect(await session.json()).toEqual({ required: true, ok: true });

    const out = await fetch(`${base}/auth/logout`, { method: "POST", headers: { ...page, cookie } });
    expect(out.status).toBe(200);
    const cleared = cookieOf(out);
    const again = await fetch(`${base}/sessions`, { headers: { ...page, cookie: cleared } });
    expect(again.status).toBe(401);
  });

  test("eight wrong passwords from one address are enough", async () => {
    const headers = { ...page, "content-type": "application/json", "x-forwarded-for": "198.51.100.4, 203.0.113.8" };
    for (let i = 0; i < 8; i++) {
      const res = await fetch(`${base}/auth/login`, {
        method: "POST",
        headers,
        body: JSON.stringify({ password: "nope" }),
      });
      expect(res.status).toBe(401);
    }
    const blocked = await fetch(`${base}/auth/login`, {
      method: "POST",
      headers,
      body: JSON.stringify({ password: "correct horse" }),
    });
    expect(blocked.status).toBe(429);
  });

  test("an allowlist refuses every other host, and a token still opens the API", async () => {
    const listed = startService({
      db: ":memory:",
      port: 0,
      web: true,
      webHosts: ["app.example"],
      webPassword: "pw",
      apiToken: "tok",
      desktopDir: dir,
    });
    stop.push(listed);
    const root = `http://127.0.0.1:${listed.port}`;
    expect((await fetch(`${root}/health`, { headers: { host: "other.example", origin: "https://other.example", "sec-fetch-site": "same-origin" } })).status).toBe(403);
    expect((await fetch(`${root}/health`, { headers: page })).status).toBe(200);
    const byToken = await fetch(`${root}/sessions`, { headers: { ...page, authorization: "Bearer tok" } });
    expect(byToken.status).toBe(200);
    expect((await fetch(`${root}/sessions`, { headers: page })).status).toBe(401);
  });

  test("the desktop service does not grow a login route", async () => {
    const desktop = startService({ db: ":memory:", port: 0, apiToken: "tok", desktopDir: dir });
    stop.push(desktop);
    const root = `http://127.0.0.1:${desktop.port}`;
    const open = await fetch(`${root}/auth/session`);
    expect(open.status).toBe(401);
    expect(((await open.json()) as { error: string }).error).toBe("unauthorized");
    const withToken = await fetch(`${root}/auth/session`, { headers: { authorization: "Bearer tok" } });
    expect(withToken.status).toBe(404);
  });
});

describe("web mode admission", () => {
  test("a hand-started service asks for nothing, and either credential is enough", () => {
    expect(requestAdmitted({
      health: false, ticket: false, tokenConfigured: false, tokenOk: false, passwordRequired: false, sessionOk: false,
    })).toBe(true);
    expect(requestAdmitted({
      health: false, ticket: false, tokenConfigured: true, tokenOk: false, passwordRequired: true, sessionOk: true,
    })).toBe(true);
    expect(requestAdmitted({
      health: false, ticket: false, tokenConfigured: true, tokenOk: true, passwordRequired: true, sessionOk: false,
    })).toBe(true);
    expect(requestAdmitted({
      health: false, ticket: false, tokenConfigured: false, tokenOk: false, passwordRequired: true, sessionOk: false,
    })).toBe(false);
    expect(requestAdmitted({
      health: true, ticket: false, tokenConfigured: false, tokenOk: false, passwordRequired: true, sessionOk: false,
    })).toBe(true);
  });

  test("blank password and host lists are unset, and a public bind without a list is called out", () => {
    const quiet = webFromEnv({ STRATA_WEB: "1", STRATA_WEB_PASSWORD: "  ", STRATA_WEB_HOSTS: " App.Example , " }, "/tmp/does-not-matter");
    expect(quiet.webPassword).toBeUndefined();
    expect(quiet.webHosts).toEqual(["app.example"]);
    const loud = webFromEnv({ STRATA_WEB: "1", STRATA_HOST: "0.0.0.0" }, "/tmp/does-not-matter");
    expect(loud.warnings.some((line) => line.includes("STRATA_WEB_PASSWORD"))).toBe(true);
    expect(loud.warnings.some((line) => line.includes("STRATA_WEB_HOSTS"))).toBe(true);
    expect(webFromEnv({}, "/tmp/does-not-matter").web).toBe(false);
  });
});
