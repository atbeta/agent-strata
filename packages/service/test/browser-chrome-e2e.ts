// A real-Chrome check for the browser plugin and extension.
//
// Not part of `bun test packages` — it launches a headless Chrome, loads the
// built extension (packages/plugin-browser/extension/dist), pairs it, and
// drives the real tools against a local site. Run it explicitly:
//
//   bun run packages/plugin-browser/extension/build.ts
//   bun run packages/service/test/browser-chrome-e2e.ts
//
// CHROME_PATH overrides the Chrome binary; on a machine without Chrome this
// exits 0 with a skip line so it can sit beside the ordinary suite.

import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { makeEvent, type EventInput } from "@agent-strata/schema";
import { openStore } from "@agent-strata/store";
import { startService } from "../src/index";
import { sessionOrigin } from "../src/connections";

const ROOT = join(import.meta.dir, "../../..");
const EXT = join(ROOT, "packages/plugin-browser/extension/dist");
/**
 * A Chrome that honours `--load-extension`.
 *
 * Recent branded Chrome ignores the flag, so prefer a Chrome for Testing /
 * Chromium build (Playwright's cache is a convenient place to find one) and
 * fall back to the installed Chrome for machines where it still loads
 * extensions. CHROME_PATH overrides the choice.
 */
function findChrome(): string | undefined {
  if (process.env.CHROME_PATH) return existsSync(process.env.CHROME_PATH) ? process.env.CHROME_PATH : undefined;
  const candidates: string[] = [];
  const caches = [join(homedir(), "Library/Caches/ms-playwright"), join(homedir(), ".cache/ms-playwright")];
  for (const cache of caches) {
    try {
      for (const folder of readdirSync(cache).filter((name) => name.startsWith("chromium-")).sort().reverse()) {
        for (const platform of readdirSync(join(cache, folder))) {
          if (!platform.startsWith("chrome-")) continue;
          candidates.push(join(cache, folder, platform, "Google Chrome for Testing.app", "Contents", "MacOS", "Google Chrome for Testing"));
          candidates.push(join(cache, folder, platform, "chrome"));
          candidates.push(join(cache, folder, platform, "chrome-linux", "chrome"));
        }
      }
      try {
        const shell = readdirSync(cache).filter((name) => name.startsWith("chromium_headless_shell-")).sort().reverse()[0];
        if (shell) {
          for (const platform of readdirSync(join(cache, shell))) {
            candidates.push(join(cache, shell, platform, "chrome-headless-shell"));
            candidates.push(join(cache, shell, platform, "headless_shell"));
          }
        }
      } catch {}
    } catch {}
  }
  candidates.push("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome");
  candidates.push("/usr/bin/google-chrome", "/usr/bin/chromium");
  return candidates.find((candidate) => existsSync(candidate));
}

const CHROME = findChrome();
if (!CHROME || !existsSync(join(EXT, "manifest.json"))) {
  console.log(`skip: Chrome or the built extension is missing (${String(CHROME)}, ${EXT})`);
  process.exit(0);
}

const TOKEN = "e2e-token";
const SESSION = "opencode:ses_e2e_browser";
let failures = 0;

function check(condition: unknown, what: string, detail?: unknown): void {
  if (condition) {
    console.log(`ok   ${what}`);
    return;
  }
  failures += 1;
  console.error(`FAIL ${what}`, detail === undefined ? "" : detail);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until<T>(what: string, run: () => T | Promise<T>, ok: (value: T) => boolean, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: T | undefined;
  while (Date.now() < deadline) {
    try {
      last = await run();
      if (ok(last)) return last;
    } catch {}
    await sleep(100);
  }
  throw new Error(`timed out waiting for ${what}; last=${JSON.stringify(last)?.slice(0, 500)}`);
}

class Cdp {
  private seq = 0;
  private pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  readonly events: { method: string; params: any }[] = [];
  private constructor(private readonly ws: WebSocket) {
    ws.onmessage = (event) => {
      if (typeof event.data !== "string") return;
      const message = JSON.parse(event.data) as { id?: number; method?: string; params?: unknown; result?: unknown; error?: { message?: string } };
      if (typeof message.id !== "number") {
        if (message.method) this.events.push({ method: message.method, params: message.params });
        return;
      }
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      if (message.error) pending.reject(new Error(message.error.message ?? "CDP error"));
      else pending.resolve(message.result);
    };
  }

  static async connect(url: string): Promise<Cdp> {
    const ws = new WebSocket(url);
    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve();
      ws.onerror = () => reject(new Error(`could not connect CDP socket ${url}`));
    });
    return new Cdp(ws);
  }

  send(method: string, params: Record<string, unknown> = {}): Promise<any> {
    return new Promise((resolve, reject) => {
      const id = ++this.seq;
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate(expression: string, awaitPromise = true): Promise<any> {
    const result = await this.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise });
    if (result.exceptionDetails) {
      const text = result.exceptionDetails.exception?.description ?? result.exceptionDetails.text ?? "evaluation failed";
      throw new Error(String(text));
    }
    return result.result?.value;
  }

  close(): void {
    try {
      this.ws.close();
    } catch {}
  }
}

async function main(): Promise<void> {
  const temp = mkdtempSync(join(tmpdir(), "strata-browser-e2e-"));
  const desktop = join(temp, "desktop");
  const profile = join(temp, "chrome");
  const work = join(temp, "work");
  await import("node:fs").then((fs) => {
    fs.mkdirSync(desktop, { recursive: true });
    fs.mkdirSync(profile, { recursive: true });
    fs.mkdirSync(work, { recursive: true });
  });

  // Two origins so a cross-origin navigation is genuinely cross-origin.
  const pageMain = `<!doctype html><html><head><title>Strata E2E</title></head><body>
    <h1>Strata E2E</h1>
    <button id="go">Click me</button>
    <input id="name" placeholder="Your name">
    <input id="pass" type="password" value="topsecret">
    <div id="out"></div>
    <a href="/second">Second page link</a>
    <div style="height: 3000px"></div>
    <script>
      document.getElementById("go").addEventListener("click", () => {
        console.log("e2e console:" + document.getElementById("name").value);
        document.getElementById("out").textContent = "clicked:" + document.getElementById("name").value;
        fetch("/api").then((r) => r.json()).then(() => console.log("fetched"));
      });
    </script></body></html>`;
  const pageSecond = `<!doctype html><html><head><title>Second page</title></head><body><h1>Second content</h1><button>Next</button></body></html>`;
  const pageOther = `<!doctype html><html><head><title>Other origin</title></head><body><h1>Other origin</h1><button>Other button</button></body></html>`;
  const site = Bun.serve({
    port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname;
      if (path === "/api") return Response.json({ ok: true });
      if (path === "/second") return new Response(pageSecond, { headers: { "content-type": "text/html" } });
      return new Response(pageMain, { headers: { "content-type": "text/html" } });
    },
  });
  const otherSite = Bun.serve({
    port: 0,
    fetch(req) {
      if (new URL(req.url).pathname === "/api") return Response.json({ ok: true });
      return new Response(pageOther, { headers: { "content-type": "text/html" } });
    },
  });
  const origin = `http://127.0.0.1:${site.port}`;
  const otherOrigin = `http://127.0.0.1:${otherSite.port}`;

  // Seed a session whose recorded origin makes it a local one.
  writeFileSync(
    join(desktop, "policy.json"),
    JSON.stringify({ version: 1, default: "ask", rules: [{ id: "e2e", effect: "allow", tool: "browser_*" }] }),
  );
  const db = join(desktop, "events.db");
  const store = openStore(db);
  store.append(
    [
      makeEvent({
        id: "e2e:started",
        session_id: SESSION,
        source: { backend: "opencode", native_id: "ses_e2e_browser" },
        type: "session.started",
        data: { workspace: work },
        ts: "2026-01-01T00:00:00.000Z",
      } as EventInput),
      makeEvent({
        id: "e2e:updated",
        session_id: SESSION,
        source: { backend: "opencode", native_id: "ses_e2e_browser" },
        type: "session.updated",
        data: { title: "Browser E2E", workspace: work },
        ts: "2026-01-01T00:00:01.000Z",
      } as EventInput),
    ],
    { origin: sessionOrigin({ backend: "opencode", placement: "embed" }), claimOrigin: true },
  );
  store.close();

  const svc = startService({
    db,
    port: 0,
    desktopDir: desktop,
    apiToken: TOKEN,
    policyFile: join(desktop, "policy.json"),
  });
  const base = `http://127.0.0.1:${svc.port}`;
  const api = (path: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    headers.set("authorization", `Bearer ${TOKEN}`);
    if (init.body) headers.set("content-type", "application/json");
    return fetch(`${base}${path}`, { ...init, headers });
  };
  const state = async () => (await (await api("/plugins/browser/state")).json()) as any;
  const callTool = async (tool: string, input: Record<string, unknown> = {}) =>
    (await (await api(`/plugins/browser/tools/${tool}`, { method: "POST", body: JSON.stringify({ session_id: SESSION, input }) })).json()) as {
      output: string;
      is_error?: boolean;
      attachments?: { type: string; mime: string; data: string }[];
    };

  let chrome: ReturnType<typeof Bun.spawn> | undefined;
  let cdp: Cdp | undefined;
  let popup: Cdp | undefined;
  try {
    // Enable browser plugin and mint a pairing code.
    await api("/plugins/browser/lifecycle", { method: "POST", body: JSON.stringify({ action: "enable" }) });
    await until(
      "the browser plugin to be running",
      async () => {
        const body = (await (await api("/plugins")).json()) as { plugins: { id: string; state: string }[] };
        return body.plugins.find((plugin) => plugin.id === "browser")?.state;
      },
      (kind) => kind === "running",
      5000,
    );
    const pairing = (await (await api("/plugins/browser/pairing-code", { method: "POST" })).json()) as any;

    chrome = Bun.spawn(
      [
        CHROME!,
        "--headless=new",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-background-networking",
        "--disable-component-update",
        "--disable-sync",
        `--disable-extensions-except=${EXT}`,
        `--load-extension=${EXT}`,
        "--remote-debugging-port=0",
        `--user-data-dir=${profile}`,
        "--window-size=1100,900",
        "about:blank",
      ],
      { stdout: "ignore", stderr: "ignore" },
    );

    const portFile = join(profile, "DevToolsActivePort");
    const devtoolsPort = await until(
      "Chrome's DevToolsActivePort",
      () => (existsSync(portFile) ? Number(readFileSync(portFile, "utf8").split("\n")[0]) : 0),
      (port) => port > 0,
      20_000,
    );
    const browserApi = `http://127.0.0.1:${devtoolsPort}`;
    const list = async () => (await (await fetch(`${browserApi}/json/list`)).json()) as { id: string; type: string; url: string; webSocketDebuggerUrl?: string; title?: string }[];
    type Target = { id: string; type: string; url: string; webSocketDebuggerUrl?: string; title?: string };
    const identify = async (target: Target): Promise<{ name: string; sw: Cdp }> => {
      const probe = await Cdp.connect(target.webSocketDebuggerUrl!);
      await probe.send("Runtime.enable");
      await sleep(120);
      const context = probe.events.find((event) => event.method === "Runtime.executionContextCreated")?.params?.context;
      let name = "";
      if (context && typeof context.id === "number") {
        const result = await probe.send("Runtime.evaluate", {
          expression: "typeof chrome === 'object' ? chrome.runtime.getManifest().name : ''",
          contextId: context.id,
          returnByValue: true,
        });
        name = String(result?.result?.value ?? "");
      }
      return { name, sw: probe };
    };
    let worker: Target | undefined;
    let sw: Cdp | undefined;
    const workerDeadline = Date.now() + 15_000;
    while (!worker && Date.now() < workerDeadline) {
      for (const target of await list()) {
        if (target.type !== "service_worker" || !target.url.startsWith("chrome-extension://") || !target.webSocketDebuggerUrl) continue;
        try {
          const found = await identify(target);
          if (found.name === "Strata Handoff") {
            worker = target;
            sw = found.sw;
            break;
          }
          found.sw.close();
        } catch {}
      }
      if (!worker) await sleep(200);
    }
    if (!worker || !sw) {
      throw new Error(
        "the Strata Handoff extension did not load. Recent branded Chrome ignores --load-extension; point CHROME_PATH at Chrome for Testing or Chromium.",
      );
    }
    const extensionId = worker.url.split("/")[2]!;
    console.log(`extension ${extensionId} loaded`);

    const newTarget = async (url: string) => {
      const res = await fetch(`${browserApi}/json/new?${encodeURIComponent(url)}`, { method: "PUT" });
      return (await res.json()) as { id: string; webSocketDebuggerUrl: string };
    };

    const popupTarget = await newTarget(`chrome-extension://${extensionId}/popup.html`);
    popup = await Cdp.connect(popupTarget.webSocketDebuggerUrl);
    await until("extension APIs on the popup", () => popup!.evaluate("typeof chrome?.runtime?.sendMessage").catch(() => ""), (kind) => kind === "function");
    const paired = await popup.evaluate(
      `chrome.runtime.sendMessage({ type: "pair", server: "127.0.0.1:${svc.port}", code: ${JSON.stringify(pairing.code)} })`,
    );
    check(paired?.ok === true, "the popup asked the worker to pair", paired);
    await until("the service to see the extension connect", async () => (await state()).connected, Boolean, 20_000);
    await until(
      "the popup to render its connected state",
      () => popup!.evaluate("document.getElementById('status')?.textContent || ''").catch(() => ""),
      (text) => /Connected|已连接/.test(text),
      5000,
    );
    console.log("paired and connected");

    // Open the real test page in the same Chrome.
    const pageTarget = await newTarget(`${origin}/`);
    cdp = await Cdp.connect(pageTarget.webSocketDebuggerUrl);
    await until("the test page to finish loading", () => cdp!.evaluate("document.readyState").catch(() => ""), (ready) => ready === "complete");
    const tabsState = await until(
      "the bridge to see the test tab",
      async () => (await state()).tabs as { clientId: string; tabId: number; url: string }[],
      (tabs) => tabs.some((tab) => tab.url.startsWith(origin)),
    );
    const tabInfo = tabsState.find((tab) => tab.url.startsWith(origin))!;

    const created = await api("/plugins/browser/grants", {
      method: "POST",
      body: JSON.stringify({ clientId: tabInfo.clientId, tabId: tabInfo.tabId }),
    });
    const grant = ((await created.json()) as any).grant as { id: string };
    check(created.status === 201 && typeof grant.id === "string", "the reader can grant the real tab", await created.text().catch(() => ""));

    const snapshot = await until("a real snapshot", () => callTool("snapshot_page", {}), (reply) => !reply.is_error && reply.output.includes("[e"));
    const scrolled = await callTool("scroll_page", { direction: "down", amount: 600 });
    check(!scrolled.is_error && /scrollY/.test(scrolled.output), "browser_scroll moves the real page", scrolled);
    if (!scrolled.is_error) check(Number(scrolled.output.match(/scrollY (\d+)/)?.[1] ?? 0) > 0, "scroll_page reports a positive scrollY", scrolled.output);
    const blankTab = await popup.evaluate('chrome.tabs.create({ url: "about:blank", active: true }).then((tab) => tab.id)');
    const inactiveScroll = await callTool("scroll_page", { direction: "down", amount: 200 });
    check(!inactiveScroll.is_error && /scrollY/.test(inactiveScroll.output), "scroll_page also works on a background tab", inactiveScroll);
    if (typeof blankTab === "number") await popup.evaluate(`chrome.tabs.remove(${blankTab})`);
    check(snapshot.output.includes("Strata E2E"), "snapshot sees the page title");
    check(/button "Click me"/.test(snapshot.output), "snapshot finds the real button", snapshot.output);
    check(/textbox "Your name"/.test(snapshot.output), "snapshot finds the placeholder-named input");
    check(!snapshot.output.includes("topsecret"), "a password field's value never enters the snapshot");
    const refFor = (role: string, name: string): string => {
      const line = snapshot.output.split("\n").find((row) => row.includes(`] ${role}`) && row.includes(name));
      const match = line?.match(/^\[(e\d+)\]/);
      if (!match) throw new Error(`no ${role} ${name} in snapshot`);
      return match[1]!;
    };
    const buttonRef = refFor("button", "Click me");
    const inputRef = refFor("textbox", "Your name");

    const filled = await callTool("fill_element", { ref: inputRef, text: "Ada" });
    check(!filled.is_error, "browser_fill_element succeeds against the real input", filled);
    const value = await cdp.evaluate('document.getElementById("name").value');
    check(value === "Ada", "the page really has the filled value", value);

    const clicked = await callTool("click_element", { ref: buttonRef });
    check(!clicked.is_error, "browser_click_element succeeds with a real mouse event", clicked);
    const waited = await callTool("wait_for", { text: "clicked:Ada", timeout_ms: 3000 });
    check(waited.output.includes("Condition met"), "the click's effect is observable by browser_wait_for", waited);

    const shot = await callTool("take_screenshot", {});
    check(!shot.is_error && shot.attachments?.[0]?.mime === "image/png", "browser_take_screenshot returns an image attachment", shot.is_error ? shot : shot.attachments?.[0]?.mime);
    check((shot.attachments?.[0]?.data ?? "").startsWith("iVBOR"), "the screenshot attachment is a real PNG");

    const consoleReply = await callTool("console_messages", { limit: 20 });
    check(consoleReply.output.includes("e2e console:Ada"), "browser_console_messages sees the page's console output", consoleReply.output);

    const network = await callTool("network", { limit: 20 });
    check(network.output.includes("/api") && /200/.test(network.output), "browser_network sees the fetch summary", network.output);

    // A reload is a new document: the old element references must fail.
    await cdp.send("Page.enable");
    await cdp.send("Page.reload");
    await until(
      "the reloaded page to have a fresh document",
      () => cdp!.evaluate("JSON.stringify([document.readyState, window.__strataDocId || ''])").catch(() => ""),
      (value) => value === '["complete",""]',
    );
    const stale = await callTool("click_element", { ref: buttonRef });
    check(stale.is_error === true && /snapshot|stale/i.test(stale.output), "an element ref is stale after a reload", stale);

    // Same-origin navigation stays active.
    const sameOrigin = await callTool("navigate_page", { url: `${origin}/second` });
    check(!sameOrigin.is_error, "same-origin navigation runs", sameOrigin);
    const afterNav = await until("a snapshot of the second page", () => callTool("snapshot_page", {}), (reply) => !reply.is_error && reply.output.includes("Second page"));
    check(afterNav.output.includes("Second page") && afterNav.output.includes("Next"), "the new same-origin page is readable");

    // Cross-origin navigation stays active: handing over the tab was already
    // the decision, and browser_open can open any origin without a confirm.
    const cross = await callTool("navigate_page", { url: `${otherOrigin}/` });
    check(!cross.is_error && !cross.output.includes("not yet authorized"), "cross-origin navigation does not pause", cross);
    const crossState = await state();
    const moved = crossState.grants.find((entry: any) => entry.id === grant.id);
    check(moved?.status === "active" && moved?.origin === otherOrigin, "the grant follows its tab to the new origin", moved);
    const otherSnap = await until("a snapshot on the new origin", () => callTool("snapshot_page", {}), (reply) => !reply.is_error && reply.output.includes("Other origin"));
    check(otherSnap.output.includes("Other button"), "the new origin is readable immediately");

    // browser_open creates its own tab, then browser_close removes it.
    const opened = await callTool("open", { url: `${origin}/second` });
    check(!opened.is_error, "browser_open creates a tab in the reader's Chrome", opened);
    const openedId = opened.output.match(/page (p_[a-f0-9]+)/)?.[1];
    check(!!openedId, "browser_open returns a page id", opened.output);
    if (openedId) {
      const openedSnap = await until("a snapshot of the opened tab", () => callTool("snapshot_page", { page: openedId }), (reply) => !reply.is_error && reply.output.includes("Second page"));
      check(openedSnap.output.includes("Second page"), "the opened tab is readable");
      const openedGrant = (await state()).grants.find((entry: any) => entry.id === openedId);
      check(!!openedGrant, "the opened tab has a grant with its Chrome tab id");
      if (openedGrant) {
        const badge = await popup.evaluate(`chrome.action.getBadgeText({ tabId: ${openedGrant.tabId} })`);
        check(badge === "●", "a controlled tab shows the small toolbar badge dot", badge);
        const groupId = await popup.evaluate(`chrome.tabs.get(${openedGrant.tabId}).then((tab) => tab.groupId)`);
        check(groupId === -1, "browser_open leaves the tab ungrouped (no Strata chip in the tab strip)", groupId);
      }
      const closed = await callTool("close", { page: openedId });
      check(!closed.is_error, "browser_close closes a session-created tab", closed);
      const afterClose = await state();
      check(!afterClose.grants.some((entry: any) => entry.id === openedId), "the closed page's grant is gone");
    }

    // Stop everything from the Strata side.
    const stopped = await api("/plugins/browser/stop-all", { method: "POST" });
    check(stopped.status === 200, "stop-all answers");
    const afterStop = await state();
    check(afterStop.grants.length === 0, "stop-all removes every grant");
    const refused = await callTool("snapshot_page", {});
    check(refused.is_error === true, "tools stop working after stop-all");
    const pageAlive = (await list()).some((target) => target.url === `${otherOrigin}/`);
    check(pageAlive, "stop-all leaves the reader's tabs open");

    // Stop from Chrome's own popup, not through Strata: the extension's local
    // stop must also revoke the grant the bridge knows about.
    const beforeChromeStop = await state();
    const otherTab = beforeChromeStop.tabs.find((tab: any) => tab.url.startsWith(otherOrigin));
    check(!!otherTab, "the other-origin tab is still there after service stop-all");
    if (otherTab) {
      const again = await api("/plugins/browser/grants", {
        method: "POST",
        body: JSON.stringify({ clientId: otherTab.clientId, tabId: otherTab.tabId }),
      });
      check(again.status === 201, "a page can be granted again after stop-all");
      const againGrant = ((await again.json()) as any).grant as { id: string };
      await until("the re-granted page to be readable", () => callTool("snapshot_page", { page: againGrant.id }), (reply) => !reply.is_error);
      const stoppedInChrome = await popup.evaluate('chrome.runtime.sendMessage({ type: "stop-all" })');
      check(stoppedInChrome?.ok === true, "Chrome's own stop-all runs", stoppedInChrome);
      await until("Chrome's stop to clear the grant in the bridge", async () => (await state()).grants.length, (n) => n === 0, 5000);
      const refusedAfterChrome = await callTool("snapshot_page", { page: againGrant.id });
      check(refusedAfterChrome.is_error === true, "the page is unusable after Chrome's own stop");
    }

    // Restarting Chrome with the same profile reconnects with the stored
    // token, but nothing the reader had authorized is restored.
    chrome.kill();
    await chrome.exited;
    await until("the bridge to notice Chrome went away", async () => (await state()).connected, (up: boolean) => !up, 8000);
    rmSync(portFile, { force: true });
    chrome = Bun.spawn(
      [
        CHROME!,
        "--headless=new",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-background-networking",
        "--disable-component-update",
        "--disable-sync",
        `--disable-extensions-except=${EXT}`,
        `--load-extension=${EXT}`,
        "--remote-debugging-port=0",
        `--user-data-dir=${profile}`,
        "--window-size=1100,900",
        "about:blank",
      ],
      { stdout: "ignore", stderr: "ignore" },
    );
    await until("the extension to reconnect after a Chrome restart", async () => (await state()).connected, Boolean, 25_000);
    const afterChromeRestart = await state();
    check(afterChromeRestart.paired === true, "the pairing survives a Chrome restart");
    check(afterChromeRestart.grants.length === 0, "no old authorization is restored after a Chrome restart");

    console.log(failures === 0 ? "\nall real-Chrome checks passed" : `\n${failures} real-Chrome check(s) failed`);
    if (failures > 0) process.exitCode = 1;
  } finally {
    popup?.close();
    cdp?.close();
    try {
      chrome?.kill();
    } catch {}
    svc.stop();
    site.stop();
    otherSite.stop();
    await sleep(200);
    rmSync(temp, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
  }
}

await main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
