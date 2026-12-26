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

import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
const CHROME_ARGS = [
  "--headless=new",
  "--no-first-run",
  "--no-default-browser-check",
  "--disable-background-networking",
  "--disable-component-update",
  "--disable-sync",
  `--disable-extensions-except=${EXT}`,
  `--load-extension=${EXT}`,
  "--remote-debugging-port=0",
  "--window-size=1100,900",
  ...(process.env.CI || (typeof process.geteuid === "function" && process.geteuid() === 0)
    ? ["--no-sandbox", "--disable-dev-shm-usage"]
    : []),
];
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

  async evaluate(expression: string, awaitPromise = true, userGesture = false): Promise<any> {
    const result = await this.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise, userGesture });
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
  const downloadsDir = join(temp, "downloads");
  mkdirSync(downloadsDir, { recursive: true });
  mkdirSync(join(profile, "Default"), { recursive: true });
  writeFileSync(
    join(profile, "Default", "Preferences"),
    JSON.stringify({ download: { default_directory: downloadsDir, prompt_for_download: false } }),
  );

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
  const html = (body: string) => new Response(body, { headers: { "content-type": "text/html" } });
  const pageData = `<!doctype html><html><head><title>Data</title></head><body><h1>Items</h1><div id="items">loading</div><script>
    fetch("/api/items").then((r) => r.json()).then((d) => { document.getElementById("items").textContent = "items:" + d.items.join(","); })
      .catch(() => { document.getElementById("items").textContent = "items:error"; });
    console.log("data page booted");
  </script></body></html>`;
  const pageResponsive = `<!doctype html><html><head><title>Responsive</title><meta name="viewport" content="width=device-width">
    <style>.narrow{display:none}@media (max-width: 600px){.narrow{display:block}.wide{display:none}}</style></head>
    <body><p class="wide">layout:wide</p><p class="narrow">layout:narrow</p></body></html>`;
  const pageDelayed = `<!doctype html><html><head><title>Delayed</title></head><body>
    <p id="status">Loading…</p><div id="slot"></div>
    <div id="cover" style="position:fixed;inset:0;background:rgba(0,0,0,.2)"></div>
    <script>
      setTimeout(() => {
        const b = document.createElement("button"); b.id = "late"; b.textContent = "Late button";
        b.onclick = () => { document.getElementById("status").textContent = "late clicked"; };
        document.getElementById("slot").append(b);
      }, 400);
      setTimeout(() => { document.getElementById("cover").remove(); document.getElementById("status").textContent = "ready"; }, 1200);
    </script></body></html>`;
  const pageCovered = `<!doctype html><html><head><title>Covered</title></head><body>
    <button id="under">Under</button><div id="cover" style="position:fixed;inset:0"></div></body></html>`;
  const pageInteractions = `<!doctype html><html><head><title>Interactions</title><style>
    #hover-wrap { padding: 16px; background: #eef; }
    #hover-tip { display: none; }
    #hover-wrap:hover #hover-tip { display: inline; }
    #drag-source, #drop-target, #h5-source, #h5-target {
      display: inline-block; width: 120px; height: 60px; margin: 12px; background: #cde; vertical-align: top;
    }
    .nav-item { padding: 6px; }
    #nav-one { cursor: pointer; }
  </style></head><body>
    <h1>Interactions</h1>
    <button id="dbl" ondblclick="document.getElementById('dbl-out').textContent='dbl-fired'">Double</button>
    <div id="dbl-out"></div>
    <div id="ctx" oncontextmenu="event.preventDefault();document.getElementById('ctx-out').textContent='ctx-fired'">Right target</div>
    <div id="ctx-out"></div>
    <button id="mods" onmousedown="if(event.ctrlKey) document.getElementById('mods-out').textContent='mods-ctrl'">Modifier</button>
    <div id="mods-out"></div>
    <div id="hover-wrap">Hover zone <span id="hover-tip">hover-tip-visible</span></div>
    <div id="drag-source">Drag me</div><div id="drop-target">Drop here</div><div id="drag-out"></div>
    <div id="h5-source" draggable="true">H5 drag</div><div id="h5-target">H5 drop</div><div id="h5-out"></div>
    <button id="confirm-btn" onclick="document.getElementById('dialog-out').textContent = confirm('Proceed?') ? 'accepted' : 'dismissed'">Confirm</button>
    <div id="dialog-out"></div>
    <button id="prompt-btn" onclick="document.getElementById('prompt-out').textContent = prompt('Name?', 'default') || 'empty'">Prompt</button>
    <div id="prompt-out"></div>
    <div id="div-nav">
      <div id="nav-one" class="nav-item">Section One</div>
      <div id="nav-two" class="nav-item">Section Two</div>
    </div>
    <div id="nav-out"></div>
    <script>
      let pressed = false;
      document.getElementById("drag-source").addEventListener("mousedown", () => { pressed = true; });
      document.addEventListener("mouseup", (e) => {
        if (!pressed) return;
        pressed = false;
        const r = document.getElementById("drop-target").getBoundingClientRect();
        const hit = e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom;
        document.getElementById("drag-out").textContent = hit ? "drag-dropped" : "missed:" + Math.round(e.clientX) + "," + Math.round(e.clientY);
      });
      const h5s = document.getElementById("h5-source");
      const h5t = document.getElementById("h5-target");
      h5s.addEventListener("dragstart", (e) => { e.dataTransfer.setData("text/plain", "x"); window.__h5 = "dragstart"; });
      h5t.addEventListener("dragover", (e) => { e.preventDefault(); });
      h5t.addEventListener("drop", (e) => { e.preventDefault(); document.getElementById("h5-out").textContent = "h5-dropped"; });
      document.getElementById("nav-one").addEventListener("click", () => {
        document.getElementById("nav-out").textContent = "nav-one-clicked";
      });
      document.getElementById("nav-two").onclick = () => {
        document.getElementById("nav-out").textContent = "nav-two-clicked";
      };
    </script></body></html>`;
  const pagePaged = `<!doctype html><html><head><meta charset="utf-8"><title>Paged</title></head><body>
    <h1>Paged List</h1>
    <div id="rows"></div>
    <div id="pager" role="group" aria-label="Pagination">
      <span id="page-state">page 1</span>
      <button id="prev">上一页</button>
      <button id="next">下一页</button>
    </div>
    <script>
      const rows = document.getElementById("rows");
      for (let i = 1; i <= 600; i++) {
        const b = document.createElement("button");
        b.textContent = "操作 " + i;
        rows.append(b);
      }
      document.getElementById("next").addEventListener("click", () => {
        window.__page = (window.__page || 1) + 1;
        document.getElementById("page-state").textContent = "page " + window.__page;
      });
      document.getElementById("prev").addEventListener("click", () => {
        window.__page = Math.max(1, (window.__page || 1) - 1);
        document.getElementById("page-state").textContent = "page " + window.__page;
      });
    </script></body></html>`;
  const pageTyping = `<!doctype html><html><head><meta charset="utf-8"><title>Typing</title></head><body>
    <h1>Typing &amp; Toast</h1>
    <input id="combo-input" role="combobox" placeholder="下一步处理人" aria-label="Next assignee">
    <div id="combo-options"></div>
    <input id="keys-input" placeholder="keystroke watcher">
    <div id="keys-log">down:0|up:0|last:|value:</div>
    <div id="rich-editor" contenteditable="true" role="textbox" aria-label="Rich body" style="min-height:40px;border:1px solid #888"></div>
    <div id="plain-editor" contenteditable="true" style="min-height:20px;border:1px solid #888"></div>
    <div id="mutating-editor" contenteditable="true" style="min-height:20px;border:1px solid #888"></div>
    <input id="num-input" type="number" value="123">
    <input id="email-input" type="email" value="old@example.com">
    <button id="wait-toast-btn">Schedule Toast</button>
    <div id="wait-toast-host"></div>
    <script>
      const people = ["张三", "李四", "王五", "张伟"];
      const combo = document.getElementById("combo-input");
      combo.addEventListener("input", () => {
        const q = combo.value.trim();
        const host = document.getElementById("combo-options");
        host.innerHTML = "";
        for (const name of people.filter((value) => value.includes(q))) {
          const row = document.createElement("div");
          row.className = "combo-option";
          row.setAttribute("role", "option");
          row.textContent = name;
          host.append(row);
        }
      });
      const keys = document.getElementById("keys-input");
      let downs = 0;
      let ups = 0;
      let lastDown = "";
      const renderKeys = () => {
        document.getElementById("keys-log").textContent =
          "down:" + downs + "|up:" + ups + "|last:" + lastDown + "|value:" + keys.value;
      };
      keys.addEventListener("keydown", (event) => { downs += 1; lastDown = event.key; renderKeys(); });
      keys.addEventListener("keyup", () => { ups += 1; renderKeys(); });
      keys.addEventListener("input", renderKeys);
      const rich = document.getElementById("rich-editor");
      rich.addEventListener("paste", (event) => {
        event.preventDefault();
        const data = event.clipboardData;
        const html = data ? (data.getData("text/html") || data.getData("text/plain")) : "";
        const selection = window.getSelection();
        if (!selection || selection.rangeCount === 0) return;
        const range = selection.getRangeAt(0);
        if (!rich.contains(range.commonAncestorContainer) && range.commonAncestorContainer !== rich) return;
        range.deleteContents();
        const template = document.createElement("template");
        template.innerHTML = html;
        range.insertNode(template.content);
      });
      const mutating = document.getElementById("mutating-editor");
      let mutTick = 0;
      setInterval(() => { mutating.textContent = "tick " + (++mutTick); }, 100);
      document.getElementById("wait-toast-btn").addEventListener("click", () => {
        setTimeout(() => {
          const el = document.createElement("div");
          el.setAttribute("role", "status");
          el.setAttribute("aria-live", "polite");
          el.textContent = "下一步处理人保存失败";
          document.getElementById("wait-toast-host").append(el);
          setTimeout(() => el.remove(), 900);
        }, 1200);
      });
    </script></body></html>`;
  const pageExactFull = `<!doctype html><html><head><meta charset="utf-8"><title>Exact Full</title></head><body>
    <h1>Exact Full</h1>
    <div id="primary">
      <button>Alpha</button><button>Beta</button><button>Gamma</button><button>Delta</button><button>Epsilon</button>
    </div>
    <div id="tail-custom" style="cursor:pointer">尾部自定义操作</div>
    <div id="max-out">none</div>
    <script>
      document.getElementById("tail-custom").addEventListener("click", () => {
        document.getElementById("max-out").textContent = "tail-clicked";
      });
    </script></body></html>`;
  const pageUnsaved = `<!doctype html><html><head><title>Unsaved</title></head><body>
    <h1>Unsaved work</h1><input id="draft" value="draft">
    <script>addEventListener("beforeunload", (e) => { e.preventDefault(); e.returnValue = "x"; });</script></body></html>`;
  const pageLateField = `<!doctype html><html><head><title>Late field</title></head><body>
    <div id="unrelated">none</div><div id="apply">none</div><div id="slot"></div>
    <script>
      setTimeout(() => { document.getElementById("unrelated").textContent = confirm("Unrelated question?") ? "accepted" : "dismissed"; }, 400);
      setTimeout(() => {
        const input = document.createElement("input"); input.id = "late";
        input.oninput = () => { document.getElementById("apply").textContent = confirm("Apply it?") ? "accepted" : "dismissed"; };
        document.getElementById("slot").append(input);
      }, 1200);
    </script></body></html>`;
  const pageTrusted = `<!doctype html><html><head><title>Trusted</title></head><body>
    <div id="editor" contenteditable="true" style="min-height:40px"></div>
    <script>
      const policy = trustedTypes.createPolicy("editor", { createHTML: (value) => value });
      document.getElementById("editor").addEventListener("paste", (event) => {
        event.preventDefault();
        event.currentTarget.innerHTML = policy.createHTML(event.clipboardData.getData("text/html"));
      });
    </script></body></html>`;
  const pageRouteChild = (nested: string) => `<!doctype html><title>Route child</title><p id="first">loading</p><p id="again"></p>
  <button id="ask">ask again</button>${nested}
  <script>
    const ask = (id) => fetch("/api/child").then((r) => r.text()).then((t) => { document.getElementById(id).textContent = id + ":" + t; });
    ask("first");
    document.getElementById("ask").onclick = () => ask("again");
  </script>`;
  const pageShadow = `<!doctype html><html><head><meta charset="utf-8"><title>Shadow</title></head><body>
  <p>页首</p>
  <button id="twice" onclick="log('light twice')">外层按钮</button>
  <x-app></x-app>
  <x-row id="row-1"></x-row><x-row id="row-2"></x-row>
  <p>页尾</p>
  <pre id="log"></pre>
  <script>
    function log(line) { document.getElementById("log").textContent += line + "\\n"; }
    const define = (tag, markup, setup) => customElements.define(tag, class extends HTMLElement {
      constructor() { super(); this.attachShadow({ mode: "open" }).innerHTML = markup; }
      connectedCallback() { if (setup) setup(this.shadowRoot, this); }
    });
    define("x-button", "<style>button { padding: 6px }</style><button><slot></slot></button>");
    define("x-row", '<div>一行 <button name="del">删除</button></div>', (root, host) => {
      root.querySelector("button").onclick = () => log("delete " + host.id);
    });
    define("x-form", \`
      <label>姓名 <input id="name"></label>
      <input id="code" placeholder="编号">
      <input id="secret" type="password" value="hunter2" placeholder="口令">
      <label><input id="agree" type="checkbox">接收通知</label>
      <div id="rich" contenteditable="true" style="min-height:20px;border:1px solid"></div>
      <div id="plain-rich" contenteditable="true" style="min-height:20px;border:1px solid">旧内容</div>
      <button id="submit">提交申请</button>
      <button id="later">稍后显示</button>
      <button id="twice">内层按钮</button>
      <div style="position:relative;width:120px;height:30px"><button id="covered">被遮住</button><div style="position:absolute;inset:0;background:#eee"></div></div>
      <div id="out"></div>\`, (root) => {
      root.getElementById("submit").onclick = () => log("submit");
      root.getElementById("twice").onclick = () => log("inner twice");
      const rich = root.getElementById("rich");
      rich.addEventListener("paste", (event) => { event.preventDefault(); rich.innerHTML = event.clipboardData.getData("text/html"); });
      root.getElementById("later").onclick = () => {
        setTimeout(() => {
          root.getElementById("out").innerHTML = '<b id="late-result">延迟出现的结果</b>';
          document.body.append(document.createElement("x-toast"));
          document.body.append(document.createElement("x-lazy"));
          setTimeout(() => define("x-lazy", '<div role="alert">晚定义组件的提示</div>'), 300);
        }, 500);
      };
    });
    define("x-toast", '<div role="status"></div>', (root) => {
      setTimeout(() => { root.firstChild.textContent = "组件提示：已保存"; }, 200);
    });
    define("x-app", \`<h1>应用标题</h1><x-form></x-form>
      <x-button id="save"><span>保存草稿</span></x-button>
      <x-row style="display:none">隐藏的内容</x-row>
      <x-plain>未分配插槽</x-plain>
      <details><summary>更多</summary><x-button>折叠的内容</x-button></details>\`, (root) => {
      root.getElementById("save").onclick = () => log("save");
    });
    define("x-plain", "<i>组件自己的文字</i>");
  </script></body></html>`;
  const pageKeysForm = `<!doctype html><html><head><title>Keys form</title></head><body>
    <form onsubmit="event.preventDefault(); document.getElementById('sent').textContent = 'submitted'">
      <input id="one-line" value="before"><textarea id="many-lines"></textarea><button>Send</button>
    </form><div id="sent">not sent</div></body></html>`;
  let origin = "";
  let otherOrigin = "";
  const site = Bun.serve({
    port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname;
      if (path === "/api") return Response.json({ ok: true });
      if (path === "/api/method-only") return Response.json({ method: req.method });
      if (path === "/api/items") return Response.json({ items: ["real"] });
      if (path === "/echo") return new Response(req.headers.get("x-strata-test") ?? "none");
      if (path === "/json") return Response.json({ name: "strata", nested: { ok: true } });
      if (path === "/status/500") return new Response(null, { status: 500 });
      if (path === "/second") return html(pageSecond);
      if (path === "/data") return html(pageData);
      if (path === "/responsive") return html(pageResponsive);
      if (path === "/delayed") return html(pageDelayed);
      if (path === "/covered") return html(pageCovered);
      if (path === "/interactions") return html(pageInteractions);
      if (path === "/paged") return html(pagePaged);
      if (path === "/typing") return html(pageTyping);
      if (path === "/exactfull") return html(pageExactFull);
      if (path === "/unsaved") return html(pageUnsaved);
      if (path === "/latefield") return html(pageLateField);
      if (path === "/keysform") return html(pageKeysForm);
      if (path === "/shadow") return html(pageShadow);
      if (path === "/opens") {
        return html(`<!doctype html><title>Opens</title>
          <a id="blank" target="_blank" href="${otherOrigin}/popup?token=abc">new tab link</a>
          <button id="win" onclick="window.open('/popup?n=2')">window.open</button>
          <button id="late" onclick="setTimeout(() => window.open('/popup?n=3'), 900)">later</button>
          <button id="empty" onclick="const w = window.open(''); setTimeout(() => { w.location = '/popup?n=4'; }, 700)">empty first</button>`);
      }
      if (path === "/popup") return html(`<!doctype html><title>Popup</title><p>popup body ${new URL(req.url).search}</p>`);
      if (path === "/route-frames") {
        return html(`<!doctype html><title>Route frames</title><p id="worker">worker silent</p>
          <iframe src="${otherOrigin}/route-child" style="width:400px;height:200px"></iframe>
          <script>
            const w = new Worker(URL.createObjectURL(new Blob(["postMessage('worker alive')"])));
            w.onmessage = (e) => { document.getElementById("worker").textContent = e.data; };
          </script>`);
      }
      if (path === "/route-nested") return html(pageRouteChild(""));
      if (path === "/api/child") return new Response("real");
      if (path === "/trusted") {
        return new Response(pageTrusted, {
          headers: { "content-type": "text/html", "content-security-policy": "require-trusted-types-for 'script'" },
        });
      }
      if (path === "/download") {
        return new Response("a,b", { headers: { "content-type": "text/csv", "content-disposition": "attachment; filename=a.csv" } });
      }
      if (path === "/leaves-soon") {
        const to = new URL(req.url).searchParams.get("to") ?? "/second";
        return html(`<!doctype html><title>Leaves soon</title><p>leaving</p><script>setTimeout(() => { location.href = ${JSON.stringify(to)}; }, 700)</script>`);
      }
      if (path === "/flash") {
        return html(`<!doctype html><html><head><title>Flash</title></head><body>
          <h1>Order Created</h1>
          <div role="alert" class="el-message">flash-ssr-banner</div>
          <div id="live" aria-live="polite"></div>
          <script>
            const t = document.createElement("div");
            t.className = "el-message";
            t.textContent = "flash-parse-toast";
            document.body.append(t);
            setTimeout(() => t.remove(), 120);
            document.getElementById("live").textContent = "flash-parse-live";
          </script>
        </body></html>`);
      }
      if (path === "/nested-frame") {
        return html(`<!doctype html><html><head><title>Nested Cross-Site Frame</title></head><body>
          <h3>Nested 127.0.0.1 Frame</h3>
          <div id="nested-marker">nested-oopif-ok</div>
        </body></html>`);
      }
      if (path === "/same-origin-frame") {
        return html(`<!doctype html><html><head><title>Same-Origin Frame</title></head><body>
          <h2>Same Origin Subframe</h2>
          <button id="same-toast-btn">Emit Local Toast</button>
          <div id="same-toast-host"></div>
          <script>
            document.getElementById("same-toast-btn").addEventListener("click", () => {
              const el = document.createElement("div");
              el.setAttribute("role", "alert");
              el.className = "el-message";
              el.textContent = "Same-origin iframe toast";
              document.getElementById("same-toast-host").append(el);
              setTimeout(() => el.remove(), 220);
            });
          </script></body></html>`);
      }
      if (path === "/upload") {
        return html(`<!doctype html><html><head><title>Upload</title></head><body>
          <h1>Upload</h1>
          <input id="txt-only" type="file" accept=".txt" style="display:none">
          <div id="txt-out">none</div>
          <iframe id="same-origin" name="local-frame" src="/same-origin-frame" style="width:420px;height:120px;border:2px solid #555;margin-top:16px"></iframe>
          <iframe id="oopif" name="remote-frame" src="${otherOrigin}/iframe" style="width:420px;height:260px;border:4px solid #333;margin-top:24px"></iframe>
          <script>
            document.getElementById("txt-only").addEventListener("change", (e) => {
              const names = Array.from(e.target.files).map((f) => f.name + ":" + f.size).join(",");
              document.getElementById("txt-out").textContent = "uploaded:" + names;
            });
          </script></body></html>`);
      }
      if (path === "/phase2") {
        return html(`<!doctype html><html><head><title>Phase 2</title><style>
          #scroll-box { width: 260px; height: 100px; overflow: auto; border: 1px solid #888; }
          #scroll-inner { width: 900px; height: 800px; padding: 8px; }
          #shot-box { width: 180px; height: 80px; background: #2255aa; color: #fff; padding: 12px; }
          #moving { position: relative; transition: none; }
        </style></head><body>
          <h1>Phase 2 Verification</h1>
          <table>
            <tr><td>Order Alpha</td><td><button class="del">Delete</button></td></tr>
            <tr><td>Order Beta</td><td><button class="del">Delete</button></td></tr>
            <tr><td>Order Gamma</td><td><button class="del">Delete</button></td></tr>
          </table>
          <button id="text-btn">Unique Submit Action</button>
          <div id="text-out">none</div>
          <button id="moving">Moving Target</button>
          <div id="moving-out">still</div>
          <div id="scroll-box"><div id="scroll-inner">Scrollable content</div></div>
          <div id="shot-box">Snapshot Card</div>
          <button id="toast-btn">Trigger Toast</button>
          <button id="dup-toast-btn">Trigger Duplicate Toasts</button>
          <div id="toast-host"></div>
          <script>
            document.getElementById("text-btn").addEventListener("click", () => {
              document.getElementById("text-out").textContent = "text-btn-clicked";
            });
            let tick = 0;
            setInterval(() => {
              tick = (tick + 6) % 24;
              document.getElementById("moving").style.left = tick + "px";
            }, 30);
            document.getElementById("moving").addEventListener("click", () => {
              document.getElementById("moving-out").textContent = "moving-clicked";
            });
            document.getElementById("toast-btn").addEventListener("click", () => {
              const el = document.createElement("div");
              el.setAttribute("role", "alert");
              el.className = "el-message";
              el.textContent = "Saved order #42 transiently";
              document.getElementById("toast-host").append(el);
              setTimeout(() => el.remove(), 220);
            });
            document.getElementById("dup-toast-btn").addEventListener("click", () => {
              const push = () => {
                const el = document.createElement("div");
                el.setAttribute("role", "alert");
                el.className = "el-message";
                el.textContent = "Repeated notice";
                document.getElementById("toast-host").append(el);
                setTimeout(() => el.remove(), 300);
              };
              push();
              setTimeout(push, 100);
            });
          </script></body></html>`);
      }
      if (path === "/phase3") {
        return html(`<!doctype html><html><head><title>Phase 3</title><style>
          #dropzone { width: 240px; height: 100px; border: 2px dashed #666; padding: 12px; }
        </style></head><body>
          <h1>Phase 3 Verification</h1>
          <div id="dropzone">Drop files here</div>
          <div id="drop-out">none</div>
          <form id="batch-form">
            <input id="f-name" placeholder="Full name">
            <select id="f-role"><option value="dev">Developer</option><option value="pm">Manager</option></select>
            <input id="f-agree" type="checkbox">
            <input id="f-radio-a" name="plan" type="radio" value="a" checked>
            <input id="f-radio-b" name="plan" type="radio" value="b">
            <input id="f-file" type="file" style="display:none">
          </form>
          <div id="form-out">empty</div>
          <script>
            const dz = document.getElementById("dropzone");
            dz.addEventListener("dragover", (e) => e.preventDefault());
            dz.addEventListener("drop", (e) => {
              e.preventDefault();
              const names = Array.from(e.dataTransfer.files).map((f) => f.name).join(",");
              document.getElementById("drop-out").textContent = "dropped:" + names;
            });
            // Simulate React 18 controlled checkbox & radio: state only updates
            // from click events; a bare programmatic el.checked + change without
            // click is reverted on the next render tick.
            let controlledAgree = false;
            let controlledPlan = "a";
            const agreeEl = document.getElementById("f-agree");
            const radioA = document.getElementById("f-radio-a");
            const radioB = document.getElementById("f-radio-b");
            const sync = () => {
              agreeEl.checked = controlledAgree;
              radioA.checked = controlledPlan === "a";
              radioB.checked = controlledPlan === "b";
              const name = document.getElementById("f-name").value;
              const role = document.getElementById("f-role").value;
              const files = Array.from(document.getElementById("f-file").files).map((f) => f.name).join(",");
              document.getElementById("form-out").textContent = [name, role, controlledAgree, controlledPlan, files].join("|");
            };
            agreeEl.addEventListener("click", () => {
              controlledAgree = agreeEl.checked;
              sync();
            });
            radioB.addEventListener("click", () => {
              if (radioB.checked) controlledPlan = "b";
              sync();
            });
            for (const id of ["f-name", "f-role", "f-agree", "f-radio-b", "f-file"]) {
              document.getElementById(id).addEventListener("change", sync);
              document.getElementById(id).addEventListener("input", sync);
            }
          </script></body></html>`);
      }
      return html(pageMain);
    },
  });
  const otherSite = Bun.serve({
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      if (path === "/api") {
        const body = req.method === "POST" ? await req.text() : "";
        return Response.json({ ok: true, from: "other-origin", echoed: body });
      }
      if (path === "/route-child") return html(pageRouteChild(`<iframe src="${origin}/route-nested" style="width:300px;height:80px"></iframe>`));
      if (path === "/api/child") return new Response("real");
      if (path === "/popup") return html(`<!doctype html><title>Popup</title><p>popup body ${new URL(req.url).search}</p>`);
      if (path === "/iframe") {
        return html(`<!doctype html><html><head><title>OOPIF Child</title></head><body>
          <h2>Inside OOPIF</h2>
          <input id="child-name" placeholder="Child input">
          <button id="child-btn">Child submit</button>
          <input id="child-files" type="file" multiple style="display:none">
          <div id="child-out">idle</div>
          <div id="child-files-out">no-files</div>
          <iframe id="nested-oopif" name="nested-frame" src="${origin}/nested-frame" style="width:260px;height:60px;border:1px solid #666"></iframe>
          <script>
            localStorage.setItem("oopif_marker", "from-other-origin");
            document.getElementById("child-btn").addEventListener("click", () => {
              document.getElementById("child-out").textContent = "child-clicked:" + document.getElementById("child-name").value;
            });
            document.getElementById("child-files").addEventListener("change", (e) => {
              const names = Array.from(e.target.files).map((f) => f.name).join(",");
              document.getElementById("child-files-out").textContent = "child-files:" + names;
            });
          </script></body></html>`);
      }
      return new Response(pageOther, { headers: { "content-type": "text/html" } });
    },
  });
  origin = `http://127.0.0.1:${site.port}`;
  // Use `localhost` (not `127.0.0.1`) so Chrome's Site Isolation performs a
  // real cross-site OOPIF process swap (including Page.frameDetached reason="swap").
  otherOrigin = `http://localhost:${otherSite.port}`;

  // Run as a local scheduled turn, including the real approval checks below.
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
      makeEvent({
        id: "e2e:scheduled",
        session_id: SESSION,
        source: { backend: "opencode", native_id: "ses_e2e_browser" },
        type: "turn.user",
        data: { turn_id: "nightly", content: [{ type: "text", text: "[scheduled: nightly]\n\nRun browser checks" }] },
        ts: "2026-01-01T00:00:02.000Z",
      }),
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
      error?: string;
      is_error?: boolean;
      attachments?: { type: string; mime: string; data: string }[];
    };
  const callToolWithApprovals = async (
    tool: string,
    input: Record<string, unknown>,
    decisions: ("allow" | "deny")[] = ["allow"],
  ) => {
    let settled = false;
    const pending = callTool(tool, input).finally(() => {
      settled = true;
    });
    const seen = new Set<string>();
    const answered: string[] = [];
    const deadline = Date.now() + 15_000;
    while (!settled && Date.now() < deadline) {
      const asks = (await (await api("/permissions")).json()) as {
        pending: { request_id: string; tool: string }[];
      };
      for (const ask of asks.pending) {
        if (seen.has(ask.request_id)) continue;
        seen.add(ask.request_id);
        const decision = decisions[Math.min(answered.length, decisions.length - 1)]!;
        answered.push(ask.tool);
        await api(`/permissions/${encodeURIComponent(ask.request_id)}/respond`, {
          method: "POST",
          body: JSON.stringify({ decision, scope: "once" }),
        });
      }
      await sleep(25);
    }
    if (!settled) throw new Error(`tool ${tool} did not settle after its permission responses`);
    return { result: await pending, answered };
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
    // These checks exercise the hand-off flow one tab at a time; shared mode
    // has its own bridge tests.
    await api("/plugins/browser/access-mode", { method: "PATCH", body: JSON.stringify({ mode: "strict" }) });
    const pairing = (await (await api("/plugins/browser/pairing-code", { method: "POST" })).json()) as any;

    chrome = Bun.spawn(
      [CHROME!, ...CHROME_ARGS, `--user-data-dir=${profile}`, "about:blank"],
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
          if (found.name === "Agent Handoff") {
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
        "the Agent Handoff extension did not load. Recent branded Chrome ignores --load-extension; point CHROME_PATH at Chrome for Testing or Chromium.",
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
    const expectedClick = await callTool("click_element", {
      ref: buttonRef,
      expect: { response: { url: "*/api", method: "GET", status: 200 }, text: "clicked:Ada", timeout_ms: 3000 },
    });
    check(
      !expectedClick.is_error && expectedClick.output.includes("PASS Response:") && expectedClick.output.includes("PASS Page conditions met"),
      "click expect observes its fast API response and page effect",
      expectedClick,
    );
    const asserted = await callTool("assert", { text: "clicked:Ada", timeout_ms: 500 });
    check(!asserted.is_error && asserted.output.includes("Assertion passed"), "browser_assert accepts a satisfied condition", asserted);
    const failedAssertion = await callTool("assert", { selector: "#does-not-exist", state: "visible", timeout_ms: 100 });
    check(failedAssertion.is_error === true && failedAssertion.output.includes("Assertion failed"), "browser_assert fails a missing element", failedAssertion);
    const refilled = await callTool("fill_element", { selector: "#name", text: "Ada" });
    check(!refilled.is_error, "refill without a network request succeeds", refilled);
    const staleResponseAssertion = await callTool("assert", {
      response: { url: "*/api", method: "GET", status: 200 },
      timeout_ms: 150,
    });
    check(
      staleResponseAssertion.is_error === true &&
        staleResponseAssertion.output.includes("Response not matched since the last action") &&
        staleResponseAssertion.output.includes("FAIL Response not matched"),
      "browser_assert response conditions ignore requests from before the latest action",
      staleResponseAssertion,
    );
    const bufferedResponseAssertion = await callTool("assert", {
      response: { url: "*/api", method: "GET", status: 200 },
      after: 0,
      timeout_ms: 500,
    });
    check(
      !bufferedResponseAssertion.is_error && bufferedResponseAssertion.output.includes("PASS Response:"),
      "browser_assert explicit after=0 can still check the buffered response history",
      bufferedResponseAssertion,
    );
    const actionHistory = await callTool("history", { limit: 10 });
    check(
      actionHistory.output.includes("click_element") && actionHistory.output.includes("assert") && !actionHistory.output.includes("Ada"),
      "browser_history records outcomes without action input text",
      actionHistory,
    );

    const shot = await callTool("take_screenshot", {});
    check(!shot.is_error && shot.attachments?.[0]?.mime === "image/png", "browser_take_screenshot returns an image attachment", shot.is_error ? shot : shot.attachments?.[0]?.mime);
    check((shot.attachments?.[0]?.data ?? "").startsWith("iVBOR"), "the screenshot attachment is a real PNG");

    const consoleReply = await callTool("console_messages", { limit: 20 });
    check(consoleReply.output.includes("e2e console:Ada"), "browser_console_messages sees the page's console output", consoleReply.output);

    const network = await callTool("network", { limit: 20 });
    check(network.output.includes("/api") && /200/.test(network.output), "browser_network sees the fetch summary", network.output);
    const apiSeq = Number(/^#(\d+) [A-Z]+ .*\/api\b/m.exec(network.output)?.[1] ?? 0);
    check(apiSeq > 0, "the network summary carries the request number (#seq)", network.output);
    if (apiSeq > 0) {
      const detail = await until(
        "the /api request detail",
        () => callTool("network", { seq: apiSeq, max_chars: 500 }),
        (reply) => !reply.is_error && reply.output.includes('{"ok":true}'),
      );
      check(
        /Request headers \(\d+\):/.test(detail.output) && /Response headers \(\d+\):/.test(detail.output),
        "network detail lists request and response headers",
        detail.output,
      );
      check(/Response body \(11 chars/.test(detail.output), "network detail shows the response body size", detail.output);
      check(detail.output.includes('GET http://127.0.0.1:') && detail.output.includes("/api → 200"), "network detail shows the full request line", detail.output);
    }
    await callTool("evaluate_script", {
      expression: `fetch("/echo", { method: "POST", headers: { "x-strata-test": "detail-body", "content-type": "text/plain" }, body: "e2e-request-body" }).then((r) => r.text())`,
    });
    const echoList = await until(
      "the POST /echo in the network list",
      () => callTool("network", { limit: 20 }),
      (reply) => reply.output.includes("/echo"),
    );
    const echoSeq = Number(/^#(\d+) [A-Z]+ .*\/echo\b/m.exec(echoList.output)?.[1] ?? 0);
    check(echoSeq > 0, "the POST request has a number in the list", echoList.output);
    if (echoSeq > 0) {
      const echoDetail = await until(
        "the POST detail",
        () => callTool("network", { seq: echoSeq, max_chars: 500 }),
        (reply) => !reply.is_error && reply.output.includes("e2e-request-body"),
      );
      check(/x-strata-test: detail-body/i.test(echoDetail.output), "network detail includes a request header", echoDetail.output);
      check(echoDetail.output.includes("e2e-request-body"), "network detail includes the request body", echoDetail.output);
      check(/Response headers \(\d+\):/.test(echoDetail.output), "network detail lists response headers for the POST", echoDetail.output);
    }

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

    // ---------------------------------------------------------------------
    // Data extraction, responsive checks, mocks, recovery, auto-wait, evidence
    // ---------------------------------------------------------------------
    const page = grant.id;
    const firstLoad = await callTool("open", { url: `${origin}/data` });
    const dataId = firstLoad.output.match(/page (p_[a-f0-9]+)/)?.[1];
    check(!firstLoad.is_error && /HTTP 200/.test(firstLoad.output), "browser_open reports the document status", firstLoad.output);
    if (dataId) {
      const firstNet = await until("the opened page's first load in the network log", () => callTool("network", { page: dataId, limit: 50 }), (reply) => reply.output.includes("/api/items"));
      check(firstNet.output.includes(`${origin}/data → 200`), "browser_network includes the opened page's own document", firstNet.output);
      check(/\/api\/items → 200/.test(firstNet.output), "browser_network includes requests made during the first load", firstNet.output);
      const firstConsole = await callTool("console_messages", { page: dataId });
      check(firstConsole.output.includes("data page booted"), "console output from the first load is recorded", firstConsole.output);
      await callTool("close", { page: dataId });
    }

    // Reading text: the JSON case the agent could only screenshot before.
    await callTool("navigate_page", { page, url: `${origin}/json` });
    const jsonText = await callTool("read_text", { page });
    check(!jsonText.is_error && jsonText.output.includes('"name":"strata"'), "browser_read_text reads a JSON response body", jsonText.output);
    check(jsonText.output.includes("Content-Type: application/json"), "browser_read_text reports the content type", jsonText.output);
    const evaluated = await callTool("evaluate_script", { page, expression: "() => JSON.parse(document.body.innerText).nested" });
    check(!evaluated.is_error && /"ok": true/.test(evaluated.output), "browser_evaluate_script returns structured JSON", evaluated.output);
    const statements = await callTool("evaluate_script", { page, expression: "const r = await fetch('/api/items'); (await r.json()).items.length" });
    check(!statements.is_error && statements.output.endsWith("\n1"), "browser_evaluate_script runs statements with top-level await", statements.output);
    const thrown = await callTool("evaluate_script", { page, expression: "() => { throw new Error('boom here') }" });
    check(thrown.is_error === true && thrown.output.includes("boom here"), "a script exception comes back as an error", thrown.output);
    await callTool("navigate_page", { page, url: `${origin}/` });
    const scoped = await callTool("read_text", { page, selector: "h1" });
    check(scoped.output.endsWith("\n\nStrata E2E"), "browser_read_text can be scoped to an element", scoped.output);
    const htmlRead = await callTool("read_text", { page, format: "html" });
    check(htmlRead.output.includes("<button") && !htmlRead.output.includes("topsecret") && !htmlRead.output.includes("<script"), "html format drops scripts and password values", htmlRead.output.slice(0, 600));
    const paged = await callTool("read_text", { page, format: "html", max_chars: 100 });
    check(/more: call again with offset 100/.test(paged.output), "long text is paged with an offset", paged.output.split("\n").slice(0, 4));

    // Locators for tests.
    const located = await callTool("snapshot_page", { page, locators: true });
    check(located.output.includes('getByRole("button", { name: "Click me", exact: true })'), "the snapshot suggests a role locator", located.output);
    check(located.output.includes('getByPlaceholder("Your name", { exact: true })') && located.output.includes("css=#name"), "the snapshot suggests placeholder and CSS locators", located.output);
    const goRef = located.output.match(/\[(e\d+)\][^\n]*Click me/)?.[1];
    check(!!goRef, "snapshot gave a ref for Click me", located.output);
    if (goRef) {
      const refText = await callTool("read_text", { page, ref: goRef });
      check(!refText.is_error && refText.output.includes("Click me"), "read_text accepts a snapshot ref", refText);
      const refEval = await callTool("evaluate_script", { page, ref: goRef, expression: "(el) => el.id // trailing comment" });
      check(!refEval.is_error && refEval.output.endsWith("\ngo"), "evaluate_script accepts a snapshot ref and trailing comments", refEval);
      const instantClick = await callTool("click_element", { page, ref: goRef, timeout_ms: 0 });
      check(!instantClick.is_error, "click_element with timeout_ms=0 succeeds on a ready element", instantClick);
    }
    const passHtml = await callTool("read_text", { page, selector: "#pass", format: "html" });
    check(!passHtml.is_error && !passHtml.output.includes("topsecret"), "read_text html scrubs password value even when targeting the input directly", passHtml);
    const bySelector = await callTool("fill_element", { page, selector: "#name", text: "Grace" });
    check(!bySelector.is_error && (await cdp.evaluate('document.getElementById("name").value').catch(() => "")) !== undefined, "fill_element accepts a CSS selector", bySelector);

    // An HTTP error with no body, then a refused connection: both recoverable.
    const fiveHundred = await callTool("navigate_page", { page, url: `${origin}/status/500` });
    check(!fiveHundred.is_error && /HTTP 500/.test(fiveHundred.output), "navigating to an empty 500 reports the status", fiveHundred.output);
    const errState = (await state()).grants.find((entry: any) => entry.id === page);
    check(errState?.status === "active", "Chrome's error page leaves the page active", errState);
    const errText = await callTool("read_text", { page });
    check(!errText.is_error, "Chrome's error page can still be read", errText.output.slice(0, 300));
    const back = await callTool("navigate_page", { page, action: "back" });
    check(!back.is_error && back.output.includes(`${origin}/`), "browser_navigate_page goes back from the error page", back.output);
    const closed = Bun.serve({ port: 0, fetch: () => new Response("") });
    const closedPort = closed.port;
    closed.stop(true);
    const refusedNav = await callTool("navigate_page", { page, url: `http://127.0.0.1:${closedPort}/` });
    check(refusedNav.is_error === true && /ERR_CONNECTION_REFUSED/.test(refusedNav.output), "a refused connection is an error that names the cause", refusedNav.output);
    const recovered = await callTool("navigate_page", { page, url: `${origin}/second` });
    check(!recovered.is_error && /HTTP 200/.test(recovered.output), "the page recovers from a failed load with a plain navigation", recovered.output);
    const reloaded = await callTool("navigate_page", { page, action: "reload" });
    check(!reloaded.is_error && /reloaded .*HTTP 200/.test(reloaded.output), "reload reports the fresh document's status", reloaded.output);

    // Responsive: the same page at two breakpoints.
    await callTool("navigate_page", { page, url: `${origin}/responsive` });
    const narrow = await callTool("resize", { page, width: 375, height: 740, mobile: true, device_scale_factor: 2 });
    check(!narrow.is_error && /375×740/.test(narrow.output), "browser_resize emulates a phone viewport", narrow.output);
    const narrowText = await callTool("read_text", { page });
    check(narrowText.output.includes("layout:narrow") && !narrowText.output.includes("layout:wide"), "media queries see the emulated width", narrowText.output);
    const narrowShot = await callTool("take_screenshot", { page });
    const shotWidth = narrowShot.attachments?.[0] ? Buffer.from(narrowShot.attachments[0].data, "base64").readUInt32BE(16) : 0;
    check(shotWidth === 750, "the screenshot is taken at the emulated size and DPR", shotWidth);
    await callTool("resize", { page, reset: true });
    const wideText = await callTool("read_text", { page });
    check(wideText.output.includes("layout:wide"), "reset returns to the window's own size", wideText.output);

    const emulated = await callTool("emulate", {
      page,
      color_scheme: "dark",
      reduced_motion: "reduce",
      forced_colors: true,
      network: "offline",
      cpu_rate: 2,
    });
    check(!emulated.is_error && emulated.output.includes("offline"), "browser_emulate applies scoped test conditions", emulated);
    const mediaState = await callTool("evaluate_script", {
      page,
      expression: "({ dark: matchMedia('(prefers-color-scheme: dark)').matches, reduced: matchMedia('(prefers-reduced-motion: reduce)').matches, forced: matchMedia('(forced-colors: active)').matches })",
    });
    check(
      mediaState.output.includes('"dark": true') && mediaState.output.includes('"reduced": true') && mediaState.output.includes('"forced": true'),
      "emulate changes real CSS media queries",
      mediaState,
    );
    const offline = await callTool("evaluate_script", { page, expression: "fetch('/api').then(() => 'online').catch(() => 'offline')" });
    check(offline.output.endsWith("\noffline"), "emulate offline really blocks page requests", offline);
    const emulationReset = await callTool("emulate", { page, reset: true });
    check(!emulationReset.is_error && emulationReset.output.includes("cleared"), "emulate reset restores media, network and CPU", emulationReset);
    const backOnline = await callTool("evaluate_script", { page, expression: "fetch('/api').then((r) => r.status)" });
    check(backOnline.output.endsWith("\n200"), "emulate reset restores network access", backOnline);

    // Mocks and scoped request headers.
    await callTool("navigate_page", { page, url: `${origin}/data` });
    await callTool("wait_for", { page, text: "items:real" });
    const mocked = await callTool("route", { page, url: "*/api/items*", json: { items: ["mocked", "twice"] } });
    check(!mocked.is_error && /route r\d+ added/.test(mocked.output), "browser_route adds a mock", mocked.output);
    await callTool("navigate_page", { page, action: "reload" });
    const sawMock = await callTool("wait_for", { page, text: "items:mocked,twice", timeout_ms: 5000 });
    check(sawMock.output.includes("Condition met"), "the page renders the mocked response", sawMock.output);
    const aborted = await callTool("route", { page, url: "*/api/items*", action: "abort", error: "ConnectionRefused" });
    check(!aborted.is_error, "an abort route is accepted", aborted.output);
    await callTool("navigate_page", { page, action: "reload" });
    const sawAbort = await callTool("wait_for", { page, text: "items:error", timeout_ms: 5000 });
    check(sawAbort.output.includes("Condition met"), "the newest route wins and fails the request", sawAbort.output);
    const listed = await callTool("unroute", { page });
    check(/hits [1-9]/.test(listed.output), "unroute without id lists routes with hit counts", listed.output);
    await callTool("unroute", { page, id: "all" });
    await callTool("route", { page, url: "*/echo", action: "continue", request_headers: { "x-strata-test": "hello" } });
    const echoed = await callTool("evaluate_script", { page, expression: "fetch('/echo').then((r) => r.text())" });
    check(echoed.output.endsWith("\nhello"), "a continue route adds request headers for this tab", echoed.output);
    await callTool("unroute", { page, id: "all" });
    const plain = await callTool("evaluate_script", { page, expression: "fetch('/echo').then((r) => r.text())" });
    check(plain.output.endsWith("\nnone"), "after unroute the request is untouched", plain.output);
    await callTool("route", { page, url: "*/echo", body: "once-only", times: 1 });
    const firstEcho = await callTool("evaluate_script", { page, expression: "fetch('/echo').then((r) => r.text())" });
    check(!firstEcho.is_error && firstEcho.output.endsWith("\nonce-only"), "a times=1 route fulfills its first matching request", firstEcho);
    const secondEcho = await callTool("evaluate_script", { page, expression: "fetch('/echo').then((r) => r.text())" });
    check(!secondEcho.is_error && secondEcho.output.endsWith("\nnone"), "a times=1 route retires after its single hit", secondEcho);

    // Regression: 1.6.2 route json strings, method filter, console all, editing chords and batch preflight.
    await callTool("unroute", { page, id: "all" });
    const jsonStrRoute = await callTool("route", { page, url: "*/api/mock-json-str*", action: "fulfill", json: JSON.stringify({ source: "str-json" }) });
    check(!jsonStrRoute.is_error, "route accepts a pre-serialized JSON string in json", jsonStrRoute.output);
    const jsonStrFetch = await callTool("evaluate_script", {
      page,
      expression: "fetch('/api/mock-json-str').then(async (r) => { const j = await r.json(); return (typeof j) + ':' + j.source; })",
    });
    check(jsonStrFetch.output.endsWith("\nobject:str-json"), "json as a JSON string is fulfilled as an object, not double-encoded", jsonStrFetch.output);
    const bothMock = await callTool("route", { page, url: "*/api/both*", action: "fulfill", json: { a: 1 }, body: '{"a":1}' });
    check(bothMock.is_error === true, "route rejects json and body together", bothMock);
    const methodRoute = await callTool("route", { page, url: "*/api/method-only*", action: "fulfill", method: "post", json: { method: "MOCKED" } });
    check(!methodRoute.is_error && methodRoute.output.includes("POST */api/method-only*"), "route with method filter is listed with its method", methodRoute);
    const methodFetch = await callTool("evaluate_script", {
      page,
      expression: "Promise.all([fetch('/api/method-only').then((r) => r.json()), fetch('/api/method-only', { method: 'POST' }).then((r) => r.json())]).then(([g, p]) => g.method + '/' + p.method)",
    });
    check(methodFetch.output.endsWith("\nGET/MOCKED"), "route(method='POST') mocks only POST and lets GET reach the server", methodFetch.output);
    await callTool("unroute", { page, id: "all" });
    const allConsole = await callTool("console_messages", { page, level: "all", limit: 200 });
    check(!allConsole.is_error && allConsole.output.includes("data page booted"), "console_messages(level='all') returns unfiltered entries", allConsole.output);
    const debugConsole = await callTool("console_messages", { page, level: "debug", limit: 50 });
    check(!debugConsole.is_error, "console_messages(level='debug') matches the manifest schema", debugConsole.output);

    await callTool("evaluate_script", {
      page,
      expression: `(() => { const el = document.createElement('input'); el.id = 'sel-check'; el.value = 'Grace'; el.style.cssText = 'position:fixed;left:20px;top:60px;z-index:9999'; document.body.append(el); el.focus(); el.setSelectionRange(5,5); return 'ready'; })()`,
    });
    for (const chord of ["meta+a", "ctrl+a"]) {
      const pressed = await callTool("press_key", { page, selector: "#sel-check", key: chord });
      const sel = await callTool("evaluate_script", {
        page,
        expression: "(() => { const el = document.getElementById('sel-check'); return el.selectionStart + ',' + el.selectionEnd; })()",
      });
      check(!pressed.is_error && sel.output.endsWith("\n0,5"), `press_key ${chord} selects the whole input on macOS`, { pressed, sel });
      await callTool("evaluate_script", { page, expression: "document.getElementById('sel-check').setSelectionRange(2,2)" });
    }
    const replaceTyped = await callTool("press_key", { page, selector: "#sel-check", key: "meta+a" });
    const replaceText = await callTool("press_key", { page, selector: "#sel-check", text: "Ada" });
    const afterReplace = await callTool("evaluate_script", { page, expression: "document.getElementById('sel-check').value" });
    check(!replaceTyped.is_error && !replaceText.is_error && afterReplace.output.endsWith("\nAda"), "select-all followed by text typing replaces the field value", afterReplace);

    await callTool("evaluate_script", {
      page,
      expression: `(() => { const b = document.createElement('button'); b.id = 'pf-btn'; b.textContent = 'PF'; b.style.cssText = 'position:fixed;left:20px;bottom:20px;z-index:9999'; window.__pfClicks = 0; b.onclick = () => { window.__pfClicks += 1; }; document.body.append(b); return 'ready'; })()`,
    });
    const flatBatch = await callTool("batch", { page, steps: [{ tool: "click_element", selector: "#pf-btn" }] });
    const emptyInputBatch = await callTool("batch", {
      page,
      steps: [{ tool: "snapshot_page", input: {} }, { tool: "click_element", input: {} }],
    });
    const afterFailedBatches = await callTool("evaluate_script", { page, expression: "String(window.__pfClicks)" });
    check(flatBatch.is_error === true, "flat selector on a batch step is rejected", flatBatch);
    check(emptyInputBatch.is_error && emptyInputBatch.output.includes("step.input"), "batch with missing action input fails preflight with a nesting hint", emptyInputBatch.output);
    check(afterFailedBatches.output.endsWith("\n0"), "rejected batches produce zero click side effects", afterFailedBatches);
    const goodBatch = await callTool("batch", { page, steps: [{ tool: "click_element", input: { selector: "#pf-btn" } }] });
    const afterGoodBatch = await callTool("evaluate_script", { page, expression: "String(window.__pfClicks)" });
    check(!goodBatch.is_error && afterGoodBatch.output.endsWith("\n1"), "a correctly nested batch click executes once", { goodBatch, afterGoodBatch });

    // Auto-wait: a button that appears late under an overlay that lifts later.
    await callTool("navigate_page", { page, url: `${origin}/delayed` });
    const lateClick = await callTool("click_element", { page, selector: "#late", timeout_ms: 5000 });
    check(!lateClick.is_error, "click waits for a late, covered element", lateClick.output);
    const lateDone = await callTool("wait_for", { page, text: "late clicked", text_gone: "Loading…" });
    check(lateDone.output.includes("Condition met"), "the late click landed (text and text_gone together)", lateDone.output);
    await callTool("navigate_page", { page, url: `${origin}/covered` });
    const covered = await callTool("click_element", { page, selector: "#under", timeout_ms: 600 });
    check(covered.is_error === true && /another element would receive the click: <div#cover>/.test(covered.output), "a covered element is refused with what covers it", covered.output);
    const hidden = await callTool("wait_for", { page, selector: "#nothing", state: "detached", timeout_ms: 500 });
    check(hidden.output.includes("Condition met"), "wait_for supports selector states", hidden.output);

    // Interactions: hover, click variants, drag, dialogs.
    await callTool("navigate_page", { page, url: `${origin}/interactions` });
    const navSnap = await callTool("snapshot_page", { page });
    const navRefOf = (name: string): string | undefined => {
      const line = navSnap.output.split("\n").find((row) => row.includes("] generic ") && row.includes(`"${name}"`));
      return line?.match(/^\[(e\d+)\]/)?.[1];
    };
    const navOneRef = navRefOf("Section One");
    const navTwoRef = navRefOf("Section Two");
    check(!!navOneRef, "snapshot gives a ref to a cursor:pointer div without a role", navSnap.output);
    check(!!navTwoRef, "snapshot gives a ref to a div carrying a JS onclick property", navSnap.output);
    if (navOneRef) {
      const navOneClick = await callTool("click_element", { page, ref: navOneRef });
      check(!navOneClick.is_error, "click_element accepts the non-semantic nav ref", navOneClick);
      const navOneWait = await callTool("wait_for", { page, text: "nav-one-clicked", timeout_ms: 1500 });
      check(navOneWait.output.includes("Condition met"), "the div nav item's click listener ran", navOneWait.output);
    }
    if (navTwoRef) {
      const navTwoClick = await callTool("click_element", { page, ref: navTwoRef });
      check(!navTwoClick.is_error, "click_element accepts the onclick-property div ref", navTwoClick);
      const navTwoWait = await callTool("wait_for", { page, text: "nav-two-clicked", timeout_ms: 1500 });
      check(navTwoWait.output.includes("Condition met"), "the onclick-property div nav item ran", navTwoWait.output);
    }
    const tipHidden = await callTool("wait_for", { page, selector: "#hover-tip", state: "hidden", timeout_ms: 1000 });
    check(tipHidden.output.includes("Condition met"), "the hover tooltip starts hidden", tipHidden.output);
    const hovered = await callTool("hover_element", { page, selector: "#hover-wrap", dwell_ms: 150 });
    check(!hovered.is_error, "browser_hover_element runs with a real pointer move", hovered.output);
    const tipShown = await callTool("wait_for", { page, text: "hover-tip-visible", timeout_ms: 1500 });
    check(tipShown.output.includes("Condition met"), "hover reveals a CSS tooltip", tipShown.output);
    const dbl = await callTool("click_element", { page, selector: "#dbl", click_count: 2 });
    check(!dbl.is_error, "click_element sends a double click", dbl.output);
    const dblShown = await callTool("wait_for", { page, text: "dbl-fired", timeout_ms: 1500 });
    check(dblShown.output.includes("Condition met"), "the double click fires dblclick", dblShown.output);
    const rightClick = await callTool("click_element", { page, selector: "#ctx", button: "right" });
    check(!rightClick.is_error, "click_element sends a right click", rightClick.output);
    const ctxShown = await callTool("wait_for", { page, text: "ctx-fired", timeout_ms: 1500 });
    check(ctxShown.output.includes("Condition met"), "the right click fires contextmenu", ctxShown.output);
    const ctrlClick = await callTool("click_element", { page, selector: "#mods", modifiers: ["control"] });
    check(!ctrlClick.is_error, "click_element sends modifiers", ctrlClick.output);
    const modsShown = await callTool("wait_for", { page, text: "mods-ctrl", timeout_ms: 1500 });
    check(modsShown.output.includes("Condition met"), "the modified click reports ctrlKey", modsShown.output);
    const mouseDrag = await callTool("drag_element", { page, selector: "#drag-source", to_selector: "#drop-target", steps: 16, hold_ms: 120 });
    check(!mouseDrag.is_error, "browser_drag_element runs with a trusted mouse drag", mouseDrag.output);
    check(mouseDrag.output.includes("no DOM drop event fired"), "pointer-only mouse drag reports that no DOM drop event fired", mouseDrag.output);
    const dragged = await callTool("wait_for", { page, text: "drag-dropped", timeout_ms: 1500 });
    check(dragged.output.includes("Condition met"), "the mouse drag drops on the target", dragged.output);
    const html5Drag = await callTool("drag_element", {
      page,
      selector: "#h5-source",
      to_selector: "#h5-target",
      expect: { text: "h5-dropped", timeout_ms: 3000 },
    });
    check(!html5Drag.is_error, "browser_drag_element runs on a draggable element with expect", html5Drag.output);
    check(html5Drag.output.includes("(drop event fired)"), "HTML5 drag reports the drop event", html5Drag.output);
    const h5Dropped = await callTool("wait_for", { page, text: "h5-dropped", timeout_ms: 1500 });
    check(h5Dropped.output.includes("Condition met"), "the drag fires HTML5 dragstart/drop", h5Dropped.output);
    const confirmDismissed = await callTool("click_element", { page, selector: "#confirm-btn" });
    check(!confirmDismissed.is_error && confirmDismissed.output.includes("dismissed"), "a dialog without a plan is auto-dismissed and reported", confirmDismissed.output);
    const confirmAccepted = await callTool("click_element", { page, selector: "#confirm-btn", dialog: { action: "accept" } });
    check(!confirmAccepted.is_error && confirmAccepted.output.includes("accepted"), "dialog accept is handled and reported", confirmAccepted.output);
    const acceptedText = await callTool("wait_for", { page, text: "accepted", timeout_ms: 1500 });
    check(acceptedText.output.includes("Condition met"), "the page sees confirm() return true", acceptedText.output);
    const promptAnswer = await callTool("click_element", { page, selector: "#prompt-btn", dialog: { action: "accept", prompt_text: "Ada" } });
    check(!promptAnswer.is_error && promptAnswer.output.includes("Ada"), "prompt text is accepted and reported", promptAnswer.output);
    const promptText = await callTool("wait_for", { page, text: "Ada", timeout_ms: 1500 });
    check(promptText.output.includes("Condition met"), "the page sees the prompt() answer", promptText.output);

    // Evidence: a trace and a PDF land on disk.
    await callTool("navigate_page", { page, url: `${origin}/` });
    const traceStart = await callTool("record_trace", { page, action: "start" });
    check(!traceStart.is_error, "browser_record_trace starts", traceStart.output);
    await callTool("click_element", { page, selector: "#go" });
    await sleep(300);
    const traceStop = await callTool("record_trace", { page, action: "stop" });
    const tracePath = traceStop.output.match(/saved to (\S+\.json)/)?.[1];
    check(!traceStop.is_error && !!tracePath && existsSync(tracePath), "the trace is saved to a file", traceStop.output);
    if (tracePath) {
      const trace = JSON.parse(readFileSync(tracePath, "utf8")) as { traceEvents?: unknown[] } | unknown[];
      const events = Array.isArray(trace) ? trace : trace.traceEvents ?? [];
      check(events.length > 50, "the trace file holds trace events", events.length);
    }
    const pdf = await callTool("save_pdf", { page });
    const pdfPath = pdf.output.match(/saved to (\S+\.pdf)/)?.[1];
    check(!pdf.is_error && !!pdfPath && readFileSync(pdfPath!).subarray(0, 4).toString() === "%PDF", "browser_save_pdf writes a real PDF", pdf.output);
    const asNode = await callTool("evaluate_script", { page, expression: "document.querySelector('h1')" });
    check(!asNode.is_error && asNode.output.includes("h1"), "an element result is described, not serialised", asNode.output);

    // Phase 1: Cross-site OOPIF frames (127.0.0.1 -> localhost -> nested 127.0.0.1),
    // file uploads (top + OOPIF), and tab activation.
    await callTool("navigate_page", { page, url: `${origin}/upload` });
    const framesRes = await until(
      "cross-site OOPIF and nested OOPIF child frames to appear in list_frames",
      () => callTool("list_frames", { page }),
      (r) =>
        !r.is_error &&
        r.output.includes(`${otherOrigin}/iframe`) &&
        r.output.includes("cross-origin") &&
        r.output.includes(`${origin}/nested-frame`),
      8000,
    );
    check(
      framesRes.output.includes("f0") &&
        framesRes.output.includes(`${otherOrigin}/iframe`) &&
        framesRes.output.includes(`${origin}/nested-frame`),
      "browser_list_frames enumerates top, same-origin subframe, cross-site OOPIF, and nested OOPIF",
      framesRes.output,
    );
    const oopifAlias = framesRes.output.match(/- (f\d+) \([^)]*cross-origin[^)]*\)[^\n]*\/iframe\b/)?.[1] ?? "f1";
    const nestedAlias = framesRes.output.match(/- (f\d+) \([^\n]*\/nested-frame\b/)?.[1];
    if (nestedAlias) {
      const nestedText = await callTool("read_text", { page, frame: nestedAlias });
      check(
        !nestedText.is_error && nestedText.output.includes("nested-oopif-ok"),
        "read_text(frame) reads inside nested cross-site OOPIF (127.0.0.1 -> localhost -> 127.0.0.1)",
        nestedText.output,
      );
    }

    const oopifOrigin = await callTool("evaluate_script", {
      page,
      frame: oopifAlias,
      expression: "({ origin: location.origin, marker: localStorage.getItem('oopif_marker') })",
    });
    check(
      !oopifOrigin.is_error && oopifOrigin.output.includes(otherOrigin) && oopifOrigin.output.includes("from-other-origin"),
      "evaluate_script(frame) runs inside OOPIF origin and reads its localStorage",
      oopifOrigin.output,
    );

    const oopifSnap = await callTool("snapshot_page", { page, frame: oopifAlias });
    const childInputRef = oopifSnap.output.match(/\[(f\d+:e\d+)\] textbox "Child input"/)?.[1];
    const childBtnRef = oopifSnap.output.match(/\[(f\d+:e\d+)\] button "Child submit"/)?.[1];
    const childFileRef = oopifSnap.output.match(/\[(f\d+:e\d+)\] file[^\n]*multiple[^\n]*hidden/)?.[1];
    check(!!childInputRef && !!childBtnRef && !!childFileRef, "snapshot_page(frame) returns frame-prefixed refs including hidden file input", oopifSnap.output);

    if (childInputRef && childBtnRef) {
      const filledChild = await callTool("fill_element", { page, ref: childInputRef, text: "hello-oopif" });
      check(!filledChild.is_error, "fill_element works directly with frame-prefixed ref", filledChild.output);
      const clickedChild = await callTool("click_element", { page, ref: childBtnRef });
      check(!clickedChild.is_error, "click_element maps OOPIF coordinates and clicks inside cross-origin iframe", clickedChild.output);
      const childWaited = await callTool("wait_for", { page, frame: oopifAlias, text: "child-clicked:hello-oopif", timeout_ms: 2000 });
      check(childWaited.output.includes("Condition met"), "wait_for(frame) confirms click effect inside OOPIF", childWaited.output);
    }

    const txtFile = join(work, "hello.txt");
    const pngFile = join(work, "sample.png");
    writeFileSync(txtFile, "hello strata upload");
    writeFileSync(pngFile, "fake-png-bytes");

    const badAccept = await callTool("set_files", { page, selector: "#txt-only", paths: [pngFile] });
    check(badAccept.is_error === true && badAccept.output.includes("accept"), "set_files rejects files violating input accept attribute", badAccept.output);
    const topUpload = await callTool("set_files", { page, selector: "#txt-only", paths: [txtFile] });
    check(!topUpload.is_error && topUpload.output.includes("hello.txt"), "set_files attaches file to hidden top-level input", topUpload.output);
    const topUploaded = await callTool("wait_for", { page, text: "uploaded:hello.txt:", timeout_ms: 2000 });
    check(topUploaded.output.includes("Condition met"), "top-level hidden file input fires change with File[]", topUploaded.output);

    const clearedFiles = await callTool("set_files", { page, selector: "#txt-only", paths: [] });
    check(!clearedFiles.is_error && clearedFiles.output.includes("cleared"), "set_files(paths: []) reports cleared", clearedFiles.output);
    const afterClearCount = await callTool("evaluate_script", {
      page,
      expression: "document.querySelector('#txt-only').files.length",
    });
    check(
      !afterClearCount.is_error && afterClearCount.output.trim().endsWith("0"),
      "set_files(paths: []) actually empties input.files in the DOM",
      afterClearCount.output,
    );

    // Same-origin iframe transient toast attribution (must be attributed to subframe alias, not f0).
    const sameOriginAlias = framesRes.output.match(/- (f\d+) \([^)]*same-origin[^)]*\)/)?.[1];
    check(!!sameOriginAlias && sameOriginAlias !== "f0", "browser_list_frames includes same-origin subframe alias", framesRes.output);
    if (sameOriginAlias) {
      await callTool("click_element", { page, frame: sameOriginAlias, selector: "#same-toast-btn" });
      await sleep(320);
      const subEvents = await callTool("text_events", { page, frame: sameOriginAlias });
      check(
        !subEvents.is_error && subEvents.output.includes("Same-origin iframe toast"),
        "text_events(frame) attributes same-origin iframe toast to its subframe alias",
        subEvents.output,
      );
      const mainEvents = await callTool("text_events", { page, frame: "f0" });
      check(
        !mainEvents.is_error && !mainEvents.output.includes("Same-origin iframe toast"),
        "same-origin iframe toast is not misattributed to f0",
        mainEvents.output,
      );
    }

    if (childFileRef) {
      const oopifUpload = await callTool("set_files", { page, ref: childFileRef, paths: [txtFile, pngFile] });
      check(!oopifUpload.is_error && oopifUpload.output.includes("hello.txt") && oopifUpload.output.includes("sample.png"), "set_files attaches multiple files inside cross-origin OOPIF", oopifUpload.output);
      const oopifUploaded = await callTool("wait_for", { page, frame: oopifAlias, text: "child-files:hello.txt,sample.png", timeout_ms: 2000 });
      check(oopifUploaded.output.includes("Condition met"), "OOPIF hidden file input fires change with multiple files", oopifUploaded.output);
    }

    const oopifShot = await callTool("take_screenshot", { page, frame: oopifAlias });
    check(!oopifShot.is_error && (oopifShot.attachments?.length ?? 0) === 1, "take_screenshot(frame) captures child frame clip", oopifShot.output);

    // Tab activation & background throttling detection: open a background tab, verify warning, then activate.
    const bgOpened = await callTool("open", { url: `${origin}/` });
    const bgPage = bgOpened.output.match(/page (p_[a-f0-9]+)/)?.[1];
    check(!!bgPage, "opened background tab for activation check", bgOpened.output);
    if (bgPage) {
      const bgSnap = await callTool("snapshot_page", { page: bgPage });
      check(!bgSnap.is_error && bgSnap.output.includes("browser_activate"), "snapshot_page warns when tab is background-throttled", bgSnap.output);
      const act = await callTool("activate", { page: bgPage });
      check(!act.is_error && act.output.includes("→ visible"), "browser_activate brings background tab to foreground", act.output);
      await callTool("close", { page: bgPage });
    }

    // Phase 2: Disambiguated snapshot + tree, text/force click, container scroll,
    // transient toast capture, reload response body cache, and element JPEG screenshot.
    await callTool("navigate_page", { page, url: `${origin}/phase2` });
    // Verify main-frame navigation cleared previous document's iframes (no ghost frames).
    const afterNavFrames = await callTool("list_frames", { page });
    check(
      !afterNavFrames.is_error &&
        afterNavFrames.output.includes("(1):") &&
        !afterNavFrames.output.includes(`${otherOrigin}/iframe`) &&
        !afterNavFrames.output.includes("/nested-frame") &&
        !afterNavFrames.output.includes("/same-origin-frame"),
      "browser_list_frames leaves no ghost frames (including nested OOPIFs) after main-frame navigation",
      afterNavFrames.output,
    );
    const p2Snap = await callTool("snapshot_page", { page });
    check(
      !p2Snap.is_error &&
        p2Snap.output.includes('ctx="Order Alpha"') &&
        p2Snap.output.includes('ctx="Order Beta"') &&
        p2Snap.output.includes('ctx="Order Gamma"'),
      "default snapshot auto-disambiguates duplicate buttons with nearest row context",
      p2Snap.output,
    );
    const p2Tree = await callTool("snapshot_page", { page, detail: "tree" });
    check(
      !p2Tree.is_error && p2Tree.output.includes("Accessibility tree:") && p2Tree.output.includes("Phase 2 Verification"),
      "snapshot_page(detail='tree') returns compact accessibility outline with static text",
      p2Tree.output.slice(0, 600),
    );
    const textClicked = await callTool("click_element", { page, text: "Unique Submit Action", exact: true });
    check(!textClicked.is_error, "click_element locates and clicks by visible text", textClicked.output);
    const textClickedOk = await callTool("wait_for", { page, text: "text-btn-clicked", timeout_ms: 1500 });
    check(textClickedOk.output.includes("Condition met"), "visible-text click triggers handler", textClickedOk.output);

    const forceClicked = await callTool("click_element", { page, selector: "#moving", force: true });
    check(!forceClicked.is_error, "click_element(force: true) clicks continuously moving element without timing out", forceClicked.output);
    const forceClickedOk = await callTool("wait_for", { page, text: "moving-clicked", timeout_ms: 1500 });
    check(forceClickedOk.output.includes("Condition met"), "forced click triggers handler on moving element", forceClickedOk.output);

    const boxScrolled = await callTool("scroll_page", { page, selector: "#scroll-box", direction: "down", amount: 250 });
    check(!boxScrolled.is_error && /scrollTop [1-9]\d*/.test(boxScrolled.output), "scroll_page scrolls inside a container selector", boxScrolled.output);

    await callTool("click_element", { page, selector: "#toast-btn" });
    await sleep(450); // toast has already disappeared after 220ms
    const toastGone = await callTool("read_text", { page });
    check(!toastGone.output.includes("Saved order #42 transiently"), "transient toast really disappeared from DOM", toastGone.output);
    const textEvs = await callTool("text_events", { page, kinds: ["alert", "toast"] });
    check(
      !textEvs.is_error && textEvs.output.includes("Saved order #42 transiently"),
      "browser_text_events captures transient toast even after it vanished from DOM",
      textEvs.output,
    );

    // Two identical toasts within 500ms must both be recorded (no global 500ms dedup).
    await callTool("click_element", { page, selector: "#dup-toast-btn" });
    await sleep(450);
    const dupEvs = await callTool("text_events", { page, kinds: ["alert", "toast"] });
    const dupMatches = (dupEvs.output.match(/Repeated notice/g) ?? []).length;
    check(
      !dupEvs.is_error && dupMatches >= 2,
      "browser_text_events preserves identical toasts emitted within 500ms",
      dupEvs.output,
    );

    // Parse-time SSR flash banners and inline-script toasts/aria-live before DOMContentLoaded.
    await callTool("navigate_page", { page, url: `${origin}/flash` });
    await sleep(250); // parse-time toast already removed at 120ms
    const flashEvs = await callTool("text_events", { page });
    check(
      !flashEvs.is_error &&
        flashEvs.output.includes("flash-ssr-banner") &&
        flashEvs.output.includes("flash-parse-toast") &&
        flashEvs.output.includes("flash-parse-live"),
      "browser_text_events captures SSR flash and parse-time inline script events before DOMContentLoaded",
      flashEvs.output,
    );
    await callTool("navigate_page", { page, url: `${origin}/phase2` });

    const elemJpeg = await callTool("take_screenshot", { page, selector: "#shot-box", format: "jpeg", quality: 75 });
    const jpegBytes = elemJpeg.attachments?.[0]?.data ? Buffer.from(elemJpeg.attachments[0].data, "base64") : Buffer.alloc(0);
    check(
      !elemJpeg.is_error &&
        elemJpeg.attachments?.[0]?.mime === "image/jpeg" &&
        jpegBytes[0] === 0xff &&
        jpegBytes[1] === 0xd8,
      "take_screenshot captures element clip as valid JPEG",
      elemJpeg.output,
    );

    // Reload response body caching: fetch /json, reload page, still read old seq body!
    await callTool("evaluate_script", { page, expression: "await fetch('/json').then((r) => r.text())" });
    await sleep(150);
    const beforeReloadNet = await callTool("network", { page, limit: 30 });
    const jsonSeq = Number(beforeReloadNet.output.match(/#(\d+) GET [^\n]*\/json\b/)?.[1] ?? "0");
    check(jsonSeq > 0, "recorded /json request before reload", beforeReloadNet.output);
    await callTool("navigate_page", { page, action: "reload" });
    if (jsonSeq > 0) {
      const afterReloadDetail = await callTool("network", { page, seq: jsonSeq });
      check(
        !afterReloadDetail.is_error && afterReloadDetail.output.includes('"name":"strata"'),
        "network(seq) returns cached response body even after page reload",
        afterReloadDetail.output,
      );
    }

    // Phase 3: OOPIF network & console visibility, file drag-and-drop, and batch fill_form.
    await callTool("navigate_page", { page, url: `${origin}/upload` });
    const p3Frames = await until(
      "OOPIF frame for Phase 3 network/console check",
      () => callTool("list_frames", { page }),
      (r) => !r.is_error && r.output.includes(`${otherOrigin}/iframe`),
      8000,
    );
    const p3Oopif = p3Frames.output.match(/- (f\d+) \([^)]*cross-origin[^)]*\)[^\n]*\/iframe\b/)?.[1] ?? "f1";
    await callTool("evaluate_script", {
      page,
      frame: p3Oopif,
      expression: `console.log("oopif-log-marker"); await fetch("/api", { method: "POST", body: JSON.stringify({ ping: "oopif" }) }).then((r) => r.text());`,
    });
    await sleep(150);
    const p3Console = await callTool("console_messages", { page, limit: 50 });
    check(
      !p3Console.is_error && p3Console.output.includes("oopif-log-marker"),
      "console_messages captures logs from cross-origin OOPIF",
      p3Console.output,
    );
    const p3Net = await callTool("network", { page, limit: 50 });
    const oopifApiSeq = Number(p3Net.output.match(new RegExp(`#(\\d+) POST ${otherOrigin.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/api\\b`))?.[1] ?? "0");
    check(oopifApiSeq > 0, "network list includes requests made inside cross-origin OOPIF", p3Net.output);
    if (oopifApiSeq > 0) {
      const oopifDetail = await callTool("network", { page, seq: oopifApiSeq });
      check(
        !oopifDetail.is_error &&
          oopifDetail.output.includes('"ping":"oopif"') &&
          oopifDetail.output.includes('"from":"other-origin"'),
        "network(seq) inspects request and response body of OOPIF request",
        oopifDetail.output,
      );
    }

    await callTool("navigate_page", { page, url: `${origin}/phase3` });
    const dropped = await callTool("drop_files", { page, selector: "#dropzone", paths: [txtFile] });
    check(!dropped.is_error, "browser_drop_files dispatches dragEnter/dragOver/drop with local file", dropped.output);
    const dropOk = await callTool("wait_for", { page, text: "dropped:hello.txt", timeout_ms: 2000 });
    check(dropOk.output.includes("Condition met"), "dropzone receives File[] from browser_drop_files", dropOk.output);

    const batched = await callTool("fill_element", {
      page,
      fields: [
        { selector: "#f-name", value: "Grace Hopper" },
        { selector: "#f-role", value: "Manager" },
        { selector: "#f-agree", value: true },
        { selector: "#f-radio-b", value: true },
        { selector: "#f-file", paths: [txtFile] },
      ],
    });
    check(
      !batched.is_error &&
        batched.output.includes("filled 5/5 fields") &&
        batched.output.includes('"selector":"#f-name","ok":true,"mode":"text"') &&
        batched.output.includes('"selector":"#f-file","ok":true,"mode":"files"') &&
        batched.output.includes('"selector":"#f-role","ok":true,"mode":"text"') &&
        batched.output.includes('"selector":"#f-agree","ok":true,"mode":"text"'),
      "fill_element fields fills mixed text/select/controlled-checkbox/radio/file fields with per-field results",
      batched.output,
    );
    const formOk = await callTool("wait_for", { page, text: "Grace Hopper|pm|true|b|hello.txt", timeout_ms: 2000 });
    check(formOk.output.includes("Condition met"), "all 5 batched form fields fired real click/change events (React-controlled compatible)", formOk.output);

    // Phase 4: snapshot paging and root scoping reach footer controls in long lists.
    await callTool("navigate_page", { page, url: `${origin}/paged` });
    const pagedReady = await callTool("wait_for", { page, text: "操作 600", timeout_ms: 2000 });
    check(pagedReady.output.includes("Condition met"), "long paged list rendered", pagedReady.output);

    const pagedFirst = await callTool("snapshot_page", { page });
    check(
      !pagedFirst.is_error &&
        pagedFirst.output.includes("Interactive elements (200 shown of 603):") &&
        pagedFirst.output.includes("offset=200") &&
        !pagedFirst.output.includes("下一页"),
      "snapshot_page caps at max_elements and points to offset=200 for more",
      pagedFirst.output.slice(0, 700),
    );

    const pagedSecond = await callTool("snapshot_page", { page, offset: 200 });
    check(
      !pagedSecond.is_error &&
        pagedSecond.output.includes("Interactive elements (201–400 of 603):") &&
        pagedSecond.output.includes('[e201] button "操作 201"') &&
        pagedSecond.output.includes("offset=400"),
      "snapshot_page(offset) pages through the middle of a long list",
      pagedSecond.output.slice(0, 700),
    );

    const pagedTail = await callTool("snapshot_page", { page, offset: 600 });
    check(
      !pagedTail.is_error &&
        pagedTail.output.includes("601–603 of 603") &&
        pagedTail.output.includes('[e602] button "上一页"') &&
        pagedTail.output.includes('[e603] button "下一页"'),
      "snapshot_page(offset) reaches pagination controls at the tail",
      pagedTail.output,
    );
    const nextByRef = await callTool("click_element", { page, ref: "e603" });
    const nextByRefOk = await callTool("wait_for", { page, text: "page 2", timeout_ms: 1500 });
    check(
      nextByRef.is_error !== true && nextByRefOk.output.includes("Condition met"),
      "tail pagination ref from an offset snapshot clicks",
      nextByRef.output,
    );

    const rootByRef = await callTool("snapshot_page", { page, root: "e601" });
    check(
      !rootByRef.is_error &&
        rootByRef.output.includes('Interactive elements in "e601" (2 shown):') &&
        rootByRef.output.includes('[e1] button "上一页"') &&
        rootByRef.output.includes('[e2] button "下一页"') &&
        !rootByRef.output.includes("操作 1"),
      "snapshot_page(root=ref) scopes to one container and renumbers refs from e1",
      rootByRef.output,
    );
    const rootClick = await callTool("click_element", { page, ref: "e2" });
    const rootClickOk = await callTool("wait_for", { page, text: "page 3", timeout_ms: 1500 });
    check(rootClick.is_error !== true && rootClickOk.output.includes("Condition met"), "root-scoped refs remain clickable", rootClick.output);

    const rootByCss = await callTool("snapshot_page", { page, root: "#pager" });
    check(
      !rootByCss.is_error &&
        rootByCss.output.includes('Interactive elements in "#pager" (2 shown):') &&
        rootByCss.output.includes('[e2] button "下一页"'),
      "snapshot_page(root=css) scopes to one container",
      rootByCss.output,
    );
    const pagerNext = await callTool("click_element", { page, ref: "e2" });
    const pagerNextOk = await callTool("wait_for", { page, text: "page 4", timeout_ms: 1500 });
    check(pagerNext.is_error !== true && pagerNextOk.output.includes("Condition met"), "root-scoped pager button clicks", pagerNext.output);

    const filteredOne = await callTool("snapshot_page", { page, filter: "下一页" });
    check(
      !filteredOne.is_error &&
        filteredOne.output.includes('Interactive elements matching "下一页" (1 shown):') &&
        filteredOne.output.includes('[e1] button "下一页"') &&
        !filteredOne.output.includes("操作"),
      "snapshot_page filter narrows controls by role/tag/name and renumbers refs",
      filteredOne.output,
    );
    const filteredMany = await callTool("snapshot_page", { page, filter: ["上一页", "下一页"] });
    check(
      !filteredMany.is_error &&
        filteredMany.output.includes('Interactive elements matching "上一页 | 下一页" (2 shown):') &&
        filteredMany.output.includes('[e1] button "上一页"') &&
        filteredMany.output.includes('[e2] button "下一页"'),
      "snapshot_page filter accepts an array of substrings",
      filteredMany.output,
    );

    const badRoot = await callTool("snapshot_page", { page, root: ".missing" });
    check(badRoot.is_error === true && badRoot.output.includes("matches no elements"), "snapshot_page reports a missing root selector", badRoot.output);

    await callTool("navigate_page", { page, url: `${origin}/exactfull` });
    const exactFirst = await callTool("snapshot_page", { page, max_elements: 5 });
    check(
      !exactFirst.is_error &&
        exactFirst.output.includes("5 shown, more available") &&
        exactFirst.output.includes("offset=5") &&
        !exactFirst.output.includes("尾部自定义操作"),
      "snapshot_page offers the next offset when primary controls exactly fill the page but custom controls follow",
      exactFirst.output,
    );
    const exactNext = await callTool("snapshot_page", { page, offset: 5, max_elements: 5 });
    check(
      !exactNext.is_error &&
        exactNext.output.includes('generic "尾部自定义操作"') &&
        exactNext.output.includes("[e6]"),
      "the next snapshot page reaches a trailing custom control",
      exactNext.output,
    );
    const exactClick = await callTool("click_element", { page, ref: "e6" });
    const exactClicked = await callTool("wait_for", { page, text: "tail-clicked", timeout_ms: 1500 });
    check(
      exactClick.is_error !== true && exactClicked.output.includes("Condition met"),
      "the trailing custom control is clickable through its paged ref",
      exactClick.output,
    );

    // Phase 5: real text typing for keystroke-driven widgets and blocking toast waits.
    await callTool("navigate_page", { page, url: `${origin}/typing` });
    const fillCombo = await callTool("fill_element", { page, selector: "#combo-input", text: "张" });
    const comboOptions = await callTool("read_text", { page, selector: "#combo-options" });
    check(
      !fillCombo.is_error &&
        comboOptions.output.includes("张三") &&
        comboOptions.output.includes("张伟") &&
        !comboOptions.output.includes("李四"),
      "fill_element's input event opens ng-select-style candidates",
      comboOptions.output,
    );

    const fillKeys = await callTool("fill_element", { page, selector: "#keys-input", text: "abc" });
    const keysAfterFill = await callTool("read_text", { page, selector: "#keys-log" });
    check(
      !fillKeys.is_error && keysAfterFill.output.includes("down:0|up:0|last:|value:abc"),
      "fill_element sets value/input without keydown/keyup",
      keysAfterFill.output,
    );

    await callTool("fill_element", { page, selector: "#keys-input", text: "" });
    const typed = await callTool("press_key", { page, selector: "#keys-input", text: "张a", delay_ms: 25 });
    check(
      !typed.is_error &&
        typed.output.includes('typed 2 characters "张a"') &&
        typed.output.includes("(25 ms between keys)"),
      "press_key(text, delay_ms) types character by character",
      typed.output,
    );
    const keysAfterType = await callTool("read_text", { page, selector: "#keys-log" });
    check(
      keysAfterType.output.includes("down:2|up:2|last:a|value:张a"),
      "press_key text emits real keydown/keyup, including a CJK character",
      keysAfterType.output,
    );

    await callTool("fill_element", { page, selector: "#combo-input", text: "" });
    const comboType = await callTool("press_key", { page, selector: "#combo-input", text: "李" });
    const comboOptions2 = await callTool("read_text", { page, selector: "#combo-options" });
    check(
      !comboType.is_error && comboOptions2.output.includes("李四") && !comboOptions2.output.includes("张三"),
      "press_key text also drives input-based autocomplete",
      comboOptions2.output,
    );

    const emitted = await callTool("evaluate_script", {
      page,
      expression:
        "() => { console.log('level-noise-log'); console.info('level-noise-info'); console.warn('level-warn-message'); console.error('level-error-message'); console.assert(false, 'level-assert-message'); }",
    });
    check(!emitted.is_error, "evaluated script emits console messages at several levels", emitted.output);
    await sleep(100);
    const errorsOnly = await callTool("console_messages", { page, level: "error", limit: 200 });
    check(
      !errorsOnly.is_error &&
        errorsOnly.output.includes("level-error-message") &&
        errorsOnly.output.includes("level-assert-message") &&
        !errorsOnly.output.includes("level-warn-message") &&
        !errorsOnly.output.includes("level-noise-log") &&
        !errorsOnly.output.includes("level-noise-info"),
      "console_messages(level='error') keeps errors (and console.assert) without noise",
      errorsOnly.output,
    );
    const warningAndError = await callTool("console_messages", { page, level: ["warning", "error"], limit: 200 });
    check(
      !warningAndError.is_error &&
        warningAndError.output.includes("level-warn-message") &&
        warningAndError.output.includes("level-error-message") &&
        !warningAndError.output.includes("level-noise-log") &&
        !warningAndError.output.includes("level-noise-info"),
      "console_messages(level=['warning','error']) returns both levels",
      warningAndError.output,
    );
    const noiseOnly = await callTool("console_messages", { page, level: ["log", "info"], limit: 200 });
    check(
      !noiseOnly.is_error &&
        noiseOnly.output.includes("level-noise-log") &&
        noiseOnly.output.includes("level-noise-info") &&
        !noiseOnly.output.includes("level-warn-message") &&
        !noiseOnly.output.includes("level-error-message"),
      "console_messages(level=['log','info']) excludes warnings and errors",
      noiseOnly.output,
    );
    await callTool("evaluate_script", {
      page,
      expression:
        "() => { console.dir('console-dir-marker'); console.count('console-count-marker'); console.group('console-group-marker'); console.groupEnd(); console.table('console-table-marker'); }",
    });
    await sleep(100);
    const allConsoleLevels = await callTool("console_messages", {
      page,
      level: ["error", "warning", "info", "log", "debug"],
      limit: 200,
    });
    check(
      !allConsoleLevels.is_error &&
        ["console-dir-marker", "console-count-marker", "console-group-marker", "console-table-marker"].every((marker) =>
          allConsoleLevels.output.includes(marker),
        ),
      "console_messages level filters keep non-standard CDP console types (dir/count/group/table) under log",
      allConsoleLevels.output,
    );

    const ceFill = await callTool("fill_element", { page, selector: "#plain-editor", text: "第一行\n第二行" });
    check(
      !ceFill.is_error &&
        ceFill.output.includes("contenteditable was filled as plain text (1 paragraph block)") &&
        ceFill.output.includes("browser_insert_html"),
      "fill_element flags that contenteditable text was flattened",
      ceFill.output,
    );
    const ceHtml = await callTool("evaluate_script", {
      page,
      selector: "#plain-editor",
      expression: "(el) => el.innerHTML",
    });
    check(
      !ceHtml.is_error && ceHtml.output.includes("第一行") && !ceHtml.output.includes("<p>"),
      "fill_element on contenteditable leaves a single plain-text block",
      ceHtml.output,
    );

    const pasted = await callTool("insert_html", {
      page,
      selector: "#rich-editor",
      html: '<p>第一段</p><p>第二段</p><ul><li>项一</li><li>项二</li></ul><script>window.__xss = 1</script><img src=x onerror="window.__xss = 2"><a href="data:text/html,<script>alert(1)</script>">data-link</a><svg><a xlink:href="data:text/html,x">svg-data-link</a></svg>',
    });
    check(
      !pasted.is_error &&
        pasted.output.includes("2 paragraph blocks, 1 list (2 items)") &&
        pasted.output.includes("<p>第一段</p>") &&
        pasted.output.includes("<li>项一</li>") &&
        !pasted.output.includes("<script") &&
        !pasted.output.includes("onerror") &&
        !pasted.output.includes("data:text/html"),
      "insert_html pastes sanitized rich HTML with paragraphs and a list",
      pasted.output,
    );
    const xss = await callTool("evaluate_script", { page, expression: "() => String(window.__xss)" });
    check(!xss.is_error && xss.output.trim().endsWith("\nundefined"), "insert_html strips scripts and event-handler attributes", xss.output);

    const replaced = await callTool("insert_html", { page, selector: "#rich-editor", html: "<p>仅此一段</p>" });
    check(
      !replaced.is_error &&
        replaced.output.includes("1 paragraph block") &&
        replaced.output.includes("<p>仅此一段</p>") &&
        !replaced.output.includes("第一段"),
      "insert_html replaces existing content by default",
      replaced.output,
    );
    const singleHtml = await callTool("fill_element", {
      page,
      selector: "#rich-editor",
      text: "<p>单目标甲</p><p>单目标乙</p>",
      html: true,
    });
    check(
      !singleHtml.is_error &&
        singleHtml.output.includes("2 paragraph blocks") &&
        singleHtml.output.includes("<p>单目标甲</p>"),
      "fill_element single html:true uses the rich HTML paste path",
      singleHtml.output,
    );
    const singleHtmlOut = await callTool("evaluate_script", {
      page,
      selector: "#rich-editor",
      expression: "(el) => el.innerHTML",
    });
    check(
      singleHtmlOut.output.includes("<p>单目标甲</p><p>单目标乙</p>"),
      "single html:true creates real paragraph elements",
      singleHtmlOut.output,
    );
    const endPaste = await callTool("insert_html", {
      page,
      selector: "#rich-editor",
      html: "<p>末尾追加</p>",
      replace: false,
      at: "end",
      wait_ms: 500,
    });
    const endHtml = await callTool("evaluate_script", {
      page,
      selector: "#rich-editor",
      expression: "(el) => el.innerHTML",
    });
    check(
      !endPaste.is_error &&
        endHtml.output.includes("<p>单目标乙</p>") &&
        endHtml.output.includes("<p>末尾追加</p>") &&
        endHtml.output.indexOf("<p>单目标乙</p>") < endHtml.output.indexOf("<p>末尾追加</p>"),
      "insert_html at:'end' appends after the existing editor content",
      endHtml.output,
    );
    const plainPaste = await callTool("insert_html", {
      page,
      selector: "#plain-editor",
      html: "<p>回退甲</p><p>回退乙</p>",
      wait_ms: 300,
    });
    check(
      !plainPaste.is_error &&
        plainPaste.output.includes("2 paragraph blocks") &&
        plainPaste.output.includes("<p>回退甲</p>"),
      "insert_html falls back to execCommand on a plain contenteditable without a paste listener",
      plainPaste.output,
    );
    await callTool("insert_html", {
      page,
      selector: "#plain-editor",
      html: "<ul><li>条目一</li><li>条目二</li></ul>",
      wait_ms: 300,
    });
    const newBlockPaste = await callTool("insert_html", {
      page,
      selector: "#plain-editor",
      html: "<p>独立新段落</p>",
      replace: false,
      at: "new-block",
      wait_ms: 300,
    });
    const newBlockCheck = await callTool("evaluate_script", {
      page,
      selector: "#plain-editor",
      expression: `(el) => JSON.stringify({
        items: Array.from(el.querySelectorAll("ul > li")).map((li) => li.textContent?.trim()),
        directChildren: Array.from(el.children).map((c) => ({ tag: c.tagName, text: c.textContent?.trim() })),
        html: el.innerHTML,
      })`,
    });
    check(
      !newBlockPaste.is_error &&
        newBlockCheck.output.includes('"items":["条目一","条目二"]') &&
        !newBlockCheck.output.includes("条目二独立新段落") &&
        newBlockCheck.output.includes('{"tag":"P","text":"独立新段落"}'),
      "insert_html at:'new-block' appends an independent top-level sibling block after a trailing list",
      { newBlockPaste: newBlockPaste.output, newBlockCheck: newBlockCheck.output },
    );
    await callTool("evaluate_script", {
      page,
      expression: "() => { window.__realExecCommand = document.execCommand; document.execCommand = () => false; }",
    });
    const mutatingPaste = await callTool("insert_html", {
      page,
      selector: "#mutating-editor",
      html: "<p>never applied</p>",
      wait_ms: 300,
    });
    check(
      mutatingPaste.is_error === true &&
        (mutatingPaste.output.includes("did not handle the paste event") || mutatingPaste.output.includes("没有处理 paste 事件")),
      "insert_html does not treat unrelated editor mutations as a successful paste or fallback",
      mutatingPaste.output,
    );
    await callTool("evaluate_script", {
      page,
      expression: "() => { if (window.__realExecCommand) document.execCommand = window.__realExecCommand; }",
    });

    const batchModes = await callTool("fill_element", {
      page,
      timeout_ms: 500,
      fields: [
        { selector: "#keys-input", value: "ab", mode: "keys", delay_ms: 5 },
        { selector: "#rich-editor", value: "<p>批量甲</p><p>批量乙</p>", html: true },
        { selector: "#plain-editor", value: "文本模式", html: false },
        { selector: "#missing-field", value: "x" },
      ],
    });
    check(
      batchModes.is_error === true &&
        batchModes.output.includes("filled 3/4 fields:") &&
        batchModes.output.includes('"selector":"#keys-input","ok":true,"mode":"keys"') &&
        batchModes.output.includes('"selector":"#rich-editor","ok":true,"mode":"paste"') &&
        batchModes.output.includes('"paragraphs":2') &&
        batchModes.output.includes('"selector":"#plain-editor","ok":true,"mode":"text"') &&
        batchModes.output.includes('"selector":"#missing-field","ok":false,"mode":"text"'),
      "fill_element fields applies keys/paste/text modes, reports each result, and continues after a failure",
      batchModes.output,
    );
    const batchKeysLog = await callTool("read_text", { page, selector: "#keys-log" });
    check(
      batchKeysLog.output.includes("last:b|value:ab"),
      "fill_element keys mode selects prior content and types the replacement",
      batchKeysLog.output,
    );
    const numKeys = await callTool("fill_element", {
      page,
      fields: [{ selector: "#num-input", value: "45", mode: "keys" }],
    });
    check(
      numKeys.is_error === true &&
        numKeys.output.includes('"selector":"#num-input","ok":false,"mode":"keys"') &&
        numKeys.output.includes("input type number is not supported"),
      "fill_element keys mode rejects non-selectable number inputs instead of silently appending",
      numKeys.output,
    );
    const numValue = await callTool("evaluate_script", {
      page,
      selector: "#num-input",
      expression: "(el) => el.value",
    });
    check(
      numValue.output.trim().endsWith("\n123"),
      "rejected keys mode leaves the number input untouched",
      numValue.output,
    );
    const emailKeys = await callTool("fill_element", {
      page,
      fields: [{ selector: "#email-input", value: "new@example.com", mode: "keys" }],
    });
    check(
      !emailKeys.is_error && emailKeys.output.includes('"selector":"#email-input","ok":true,"mode":"keys"'),
      "fill_element keys mode accepts email inputs despite null selectionStart",
      emailKeys.output,
    );
    const emailValue = await callTool("evaluate_script", {
      page,
      selector: "#email-input",
      expression: "(el) => el.value",
    });
    check(
      emailValue.output.trim().endsWith("\nnew@example.com"),
      "keys mode replaces the email input value",
      emailValue.output,
    );

    const toastClick = await callTool("click_element", { page, selector: "#wait-toast-btn" });
    const waitStarted = Date.now();
    const waitedToast = await callTool("text_events", { page, text: "保存失败", wait_ms: 3000 });
    const waitElapsed = Date.now() - waitStarted;
    check(
      !toastClick.is_error &&
        !waitedToast.is_error &&
        waitedToast.output.includes("下一步处理人保存失败") &&
        waitedToast.output.includes("waited "),
      "browser_text_events waits for a delayed transient toast in one call",
      waitedToast.output,
    );
    check(
      waitElapsed >= 800 && waitElapsed < 3000,
      "text_events wait_ms blocks until the delayed aria-live toast arrives",
      `elapsed ${waitElapsed} ms`,
    );

    await sleep(1100);
    const toastGoneAgain = await callTool("read_text", { page });
    check(!toastGoneAgain.output.includes("下一步处理人保存失败"), "delayed toast has left the DOM", toastGoneAgain.output);
    const bufferedToast = await callTool("text_events", { page, text: "保存失败", wait_ms: 200 });
    check(
      !bufferedToast.is_error && bufferedToast.output.includes("下一步处理人保存失败"),
      "text_events finds a vanished toast in its buffer even with wait_ms",
      bufferedToast.output,
    );
    const noToast = await callTool("text_events", { page, text: "不存在的提示", wait_ms: 300 });
    check(
      noToast.is_error !== true && noToast.output.includes("no matching text events within 300 ms"),
      "text_events wait_ms times out as a normal negative result",
      noToast.output,
    );

    // Waits outlive the navigations they are waiting for.
    await callTool("navigate_page", { page, url: `${origin}/leaves-soon?to=/second` });
    const waitedAcross = await callTool("wait_for", { page, text: "Second content", timeout_ms: 8000 });
    check(!waitedAcross.is_error && waitedAcross.output.includes("Condition met"), "wait_for keeps waiting across a navigation", waitedAcross.output);
    await callTool("navigate_page", { page, url: `${origin}/leaves-soon?to=/flash` });
    const eventAcross = await callTool("text_events", { page, text: "flash-parse-live", wait_ms: 8000 });
    check(!eventAcross.is_error && eventAcross.output.includes("flash-parse-live"), "text_events keeps waiting across a navigation", eventAcross.output);

    // An evaluated expression runs exactly once, whatever its shape.
    await callTool("navigate_page", { page, url: `${origin}/second` });
    for (const [expression, expected] of [
      ["(() => { window.__runs = (window.__runs || 0) + 1; return 'runs:' + window.__runs; })()", "runs:1"],
      ["(async () => { window.__runs += 1; return 'runs:' + window.__runs; })();", "runs:2"],
      ["() => { window.__runs += 1; return 'runs:' + window.__runs; };", "runs:3"],
      ["async () => 'runs:' + (window.__runs += 1)", "runs:4"],
      ["(x => x)(window.__runs += 1); 'runs:' + window.__runs", "runs:5"],
    ] as const) {
      const ran = await callTool("evaluate_script", { page, expression });
      check(!ran.is_error && ran.output.includes(expected), `evaluate_script runs once: ${expression.slice(0, 40)}`, ran.output);
    }
    const calledIife = await callTool("evaluate_script", { page, selector: "h1", expression: "((el) => 1)(null)" });
    check(calledIife.is_error === true && calledIife.output.includes("must be a function"), "evaluate_script with a target explains a non-function", calledIife.output);

    // A dialog answer belongs to the fill, not to whatever pops up while it waits.
    await callTool("navigate_page", { page, url: `${origin}/latefield` });
    const lateFill = await callTool("fill_element", { page, selector: "#late", text: "x", dialog: { action: "accept" } });
    const lateState = await callTool("read_text", { page });
    check(
      !lateFill.is_error && lateFill.output.includes('"Apply it?": accepted') && lateState.output.includes("dismissed") && lateState.output.includes("accepted"),
      "fill_element answers its own dialog and cancels an unrelated one",
      `${lateFill.output} / ${lateState.output}`,
    );
    const lateUnrelated = await callTool("read_text", { page, selector: "#unrelated" });
    check(lateUnrelated.output.trim().endsWith("dismissed"), "the unrelated dialog was cancelled", lateUnrelated.output);

    // Pages with unsaved changes. Chrome only asks after a real interaction.
    await callTool("navigate_page", { page, url: `${origin}/unsaved` });
    await callTool("click_element", { page, selector: "#draft" });
    for (const input of [{ url: `${origin}/second` }, { action: "reload" }, { action: "back" }]) {
      const askedAt = Date.now();
      const kept = await callTool("navigate_page", { page, ...input });
      check(
        kept.is_error === true && kept.output.includes("unsaved changes") && kept.output.includes("/unsaved") && Date.now() - askedAt < 4000,
        `navigate_page ${JSON.stringify(input.action ?? "goto")} reports unsaved changes at once`,
        `${Date.now() - askedAt} ms: ${kept.output}`,
      );
    }
    const left = await callTool("navigate_page", { page, url: `${origin}/second`, discard_unsaved: true });
    check(!left.is_error && left.output.includes("navigated to") && left.output.includes("/second"), "discard_unsaved leaves the page", left.output);
    const unsavedTab = await callTool("open", { url: `${origin}/unsaved` });
    const unsavedPage = /page (p_[0-9a-f]+)/.exec(unsavedTab.output)?.[1];
    await callTool("click_element", { page: unsavedPage, selector: "#draft" });
    const unsavedOpen = async () => (await list()).some((target) => target.url === `${origin}/unsaved`);
    const closeAt = Date.now();
    const refusedClose = await callTool("close", { page: unsavedPage });
    check(
      refusedClose.is_error === true && refusedClose.output.includes("unsaved changes") && Date.now() - closeAt < 6000 && (await unsavedOpen()),
      "browser_close keeps a page with unsaved changes and says so",
      `${Date.now() - closeAt} ms: ${JSON.stringify(refusedClose)}`,
    );
    const forcedClose = await callTool("close", { page: unsavedPage, discard_unsaved: true });
    await sleep(300);
    check(!forcedClose.is_error && !(await unsavedOpen()), "discard_unsaved closes the page", JSON.stringify(forcedClose));
    const downloadAt = Date.now();
    const download = await callTool("navigate_page", { page, url: `${origin}/download` });
    check(
      download.is_error === true && download.output.includes("still on") && download.output.includes("/second") && Date.now() - downloadAt < 6000,
      "navigate_page says a download did not change the page",
      `${Date.now() - downloadAt} ms: ${download.output}`,
    );
    const downloaded = await callTool("downloads", { page, wait_ms: 5000 });
    check(
      !downloaded.is_error && /a(?: \(\d+\))?\.csv/.test(downloaded.output) && downloaded.output.includes("complete"),
      "browser_downloads confirms only the action-triggered file",
      downloaded,
    );

    // Pasting under Trusted Types, and URLs that hide their scheme.
    await callTool("navigate_page", { page, url: `${origin}/trusted` });
    const trustedPaste = await callTool("insert_html", {
      page,
      selector: "#editor",
      html: '<p>可信段落</p><a href="&#1;javascript:alert(1)">ctl</a><a href="java&#10;script:alert(1)">nl</a><a href="/ok">ok</a><template><img src=x onerror=alert(1)></template><!-- note -->',
    });
    check(
      !trustedPaste.is_error &&
        trustedPaste.output.includes("<p>可信段落</p>") &&
        trustedPaste.output.includes('<a href="/ok">ok</a>') &&
        !/script:|onerror|template|note/.test(trustedPaste.output),
      "insert_html works under Trusted Types and drops disguised script URLs",
      trustedPaste.output,
    );

    // Line breaks in keys mode never submit a form by accident.
    await callTool("navigate_page", { page, url: `${origin}/keysform` });
    const keysBreak = await callTool("fill_element", {
      page,
      fields: [
        { selector: "#one-line", value: "a\nb", mode: "keys" },
        { selector: "#many-lines", value: "a\nb", mode: "keys" },
      ],
    });
    const keysAfter = await callTool("evaluate_script", {
      page,
      expression: "() => [document.getElementById('one-line').value, document.getElementById('many-lines').value, document.getElementById('sent').textContent].join('|')",
    });
    check(
      keysBreak.output.includes("filled 1/2") && keysBreak.output.includes("single-line input") && keysAfter.output.includes("before|a\nb|not sent"),
      "keys mode refuses a line break in a single-line input and types it in a textarea",
      `${keysBreak.output} / ${keysAfter.output}`,
    );

    // Missing fields use up the wait, never the whole answer.
    const batchAt = Date.now();
    const slowBatch = await callTool("fill_element", {
      page,
      fields: [
        ...Array.from({ length: 10 }, (_, i) => ({ selector: `#nope-${i}`, value: "x" })),
        { selector: "#one-line", value: "filled last" },
      ],
    });
    check(
      slowBatch.is_error === true &&
        slowBatch.output.includes("filled 1/11") &&
        slowBatch.output.includes('"selector":"#one-line","ok":true') &&
        Date.now() - batchAt < 45_000,
      "a batch with many missing fields still answers with every result",
      `${Date.now() - batchAt} ms: ${slowBatch.output}`,
    );

    // Web components: everything lives in nested open shadow roots.
    await callTool("navigate_page", { page, url: `${origin}/shadow` });
    const shadowLog = async () =>
      (await callTool("evaluate_script", { page, expression: "document.getElementById('log').textContent" })).output;
    const shadowSnap = await callTool("snapshot_page", { page, locators: true });
    const shadowRef = (name: string, from = shadowSnap.output) => new RegExp(`\\[?(e\\d+)\\]?[^\\n]*${name}`).exec(from)?.[1];
    check(
      ["姓名", "提交申请", "保存草稿", "接收通知"].every((name) => shadowSnap.output.includes(name)) && !/hunter2|折叠的内容/.test(shadowSnap.output),
      "a snapshot lists controls inside nested components by name",
      shadowSnap.output,
    );
    check(shadowSnap.output.includes("#row-2 >>> button"), "a snapshot offers a selector that goes through the host", shadowSnap.output);
    const shadowRefClick = await callTool("click_element", { page, ref: shadowRef("提交申请") });
    check(!shadowRefClick.is_error && (await shadowLog()).includes("submit"), "a ref inside a component can be clicked", shadowRefClick.output);
    const shadowTextClick = await callTool("click_element", { page, text: "保存草稿" });
    check(!shadowTextClick.is_error && (await shadowLog()).includes("save"), "text slotted into a component's button can be clicked", shadowTextClick.output);
    const shadowHost = await callTool("click_element", { page, selector: "#row-2 >>> button" });
    check(!shadowHost.is_error && (await shadowLog()).includes("delete row-2"), "host >>> inner names one of several like components", shadowHost.output);
    const shadowMany = await callTool("click_element", { page, selector: "button[name=del]" });
    check(shadowMany.is_error === true && shadowMany.output.includes("matches 3 elements"), "a selector matching several components is refused", shadowMany.output);
    const shadowOwn = await callTool("click_element", { page, selector: "#twice" });
    check(!shadowOwn.is_error && (await shadowLog()).includes("light twice"), "the document's own match wins over one inside a component", shadowOwn.output);
    const shadowCovered = await callTool("click_element", { page, selector: "#covered", timeout_ms: 300 });
    check(shadowCovered.is_error === true && shadowCovered.output.includes("another element would receive the click"), "an overlay inside a component is noticed", shadowCovered.output);
    const shadowFill = await callTool("fill_element", {
      page,
      fields: [
        { selector: "#name", value: "林晓" },
        { selector: "#code", value: "K-42", mode: "keys" },
        { selector: "#agree", value: true },
        { selector: "#rich", value: "<p>第一段</p><p>第二段</p>", html: true },
        { selector: "#plain-rich", value: "typed", mode: "keys" },
      ],
    });
    const shadowValues = await callTool("evaluate_script", {
      page,
      expression:
        "() => { const f = document.querySelector('x-app').shadowRoot.querySelector('x-form').shadowRoot; const v = (s) => f.querySelector(s); return [v('#name').value, v('#code').value, v('#agree').checked, v('#rich').innerHTML, v('#plain-rich').textContent].join('|'); }",
    });
    check(
      !shadowFill.is_error && shadowValues.output.includes("林晓|K-42|true|<p>第一段</p><p>第二段</p>|typed"),
      "every fill mode works inside a component",
      `${shadowFill.output} / ${shadowValues.output}`,
    );
    const shadowText = await callTool("read_text", { page });
    const shadowOrder = ["页首", "应用标题", "姓名", "提交申请", "保存草稿", "页尾"].map((part) => shadowText.output.indexOf(part));
    check(
      shadowOrder.every((at, i) => at >= 0 && (i === 0 || at > shadowOrder[i - 1]!)) && !/隐藏的内容|未分配插槽|折叠的内容/.test(shadowText.output),
      "read_text reads components in page order without what is hidden",
      shadowText.output,
    );
    const shadowHtml = await callTool("read_text", { page, format: "html", selector: "x-app" });
    check(
      shadowHtml.output.includes('<template shadowrootmode="open">') && shadowHtml.output.includes("应用标题") && !/hunter2|data-strata-ref|<style/.test(shadowHtml.output),
      "read_text html carries the shadow roots, still scrubbed",
      shadowHtml.output,
    );
    await callTool("click_element", { page, selector: "#later" });
    const shadowWait = await callTool("wait_for", { page, text: "延迟出现的结果", selector: "#late-result", state: "visible", timeout_ms: 5000 });
    check(!shadowWait.is_error && !shadowWait.output.includes("not met"), "wait_for sees text and selectors inside a component", shadowWait.output);
    const shadowToast = await callTool("text_events", { page, text: "组件提示", wait_ms: 4000 });
    check(shadowToast.output.includes("组件提示：已保存"), "text_events hears a toast inside a component", shadowToast.output);
    const shadowLate = await callTool("text_events", { page, text: "晚定义", wait_ms: 4000 });
    check(shadowLate.output.includes("晚定义组件的提示"), "text_events hears a component defined after it was added", shadowLate.output);
    const shadowRoot = await callTool("snapshot_page", { page, root: "#row-1" });
    check(shadowRoot.output.includes("删除") && !shadowRoot.output.includes("提交申请"), "a snapshot can be scoped to one component", shadowRoot.output);
    const shadowStale = await callTool("click_element", { page, ref: shadowRef("保存草稿") });
    check(shadowStale.is_error === true, "a new snapshot retires refs inside components", shadowStale.output);

    // Mocks reach cross-origin frames, including what they ask for first.
    await callTool("route", { page, url: "*/api/child*", body: "mocked" });
    await callTool("navigate_page", { page, url: `${origin}/route-frames` });
    const routeFrames = await until(
      "both cross-origin route frames",
      () => callTool("list_frames", { page }),
      (r) => r.output.includes("/route-child") && r.output.includes("/route-nested"),
      8000,
    );
    const routeAlias = (path: string) => new RegExp(`- (f\\d+) \\([^\\n]*${path}`).exec(routeFrames.output)?.[1];
    for (const path of ["/route-child", "/route-nested"]) {
      const first = await callTool("wait_for", { page, frame: routeAlias(path), text: "first:", timeout_ms: 5000 });
      const text = await callTool("read_text", { page, frame: routeAlias(path) });
      check(!first.is_error && text.output.includes("first:mocked"), `a route answers the first request of ${path}`, text.output);
    }
    const routeHits = await callTool("unroute", { page });
    check(/hits 2\b/.test(routeHits.output), "each frame request is counted once", routeHits.output);
    const workerText = await callTool("wait_for", { page, text: "worker alive", timeout_ms: 5000 });
    check(workerText.output.includes("Condition met"), "a worker still starts while a route is active", workerText.output);
    await callTool("unroute", { page, id: "all" });
    await callTool("click_element", { page, frame: routeAlias("/route-child"), selector: "#ask" });
    await callTool("wait_for", { page, frame: routeAlias("/route-child"), text: "again:", timeout_ms: 5000 });
    const routeOff = await callTool("read_text", { page, frame: routeAlias("/route-child") });
    check(routeOff.output.includes("again:real"), "removing the route frees the frame too", routeOff.output);
    await callTool("route", { page, url: "*/api/child*", body: "added later", times: 1 });
    await callTool("click_element", { page, frame: routeAlias("/route-child"), selector: "#ask" });
    await callTool("wait_for", { page, frame: routeAlias("/route-child"), text: "added later", timeout_ms: 5000 });
    const routeLater = await callTool("read_text", { page, frame: routeAlias("/route-child") });
    check(routeLater.output.includes("again:added later"), "a route added later reaches a frame already open", routeLater.output);
    await callTool("unroute", { page, id: "all" });

    // A tab the agent's own action opened: reported, not shared, and adoptable.
    await callTool("navigate_page", { page, url: `${origin}/opens` });
    const newTabId = (output: string) => /"tab": "(t_[0-9a-f]+)"/.exec(output)?.[1];
    const blankClick = await callTool("click_element", { page, selector: "#blank" });
    check(
      blankClick.output.includes(`opened a new tab at ${otherOrigin}`) && !blankClick.output.includes("token") && !!newTabId(blankClick.output),
      "a click reports the tab it opened, by site only",
      blankClick.output,
    );
    const beforeAdopt = await callTool("tabs", {});
    check(!beforeAdopt.output.includes("/popup"), "the new tab is not shared until it is taken over", beforeAdopt.output);
    const adopted = await callTool("open", { tab: newTabId(blankClick.output) });
    const adoptedPage = /page (p_[0-9a-f]+)/.exec(adopted.output)?.[1];
    const adoptedText = await callTool("read_text", { page: adoptedPage });
    check(!adopted.is_error && adoptedText.output.includes("popup body ?token=abc"), "the new tab can be taken over and read", `${adopted.output} / ${adoptedText.output}`);
    const adoptAgain = await callTool("open", { tab: newTabId(blankClick.output) });
    check(adoptAgain.is_error === true && adoptAgain.output.includes("No such new tab"), "a new tab is taken over once", adoptAgain.output);
    const adoptedClose = await callTool("close", { page: adoptedPage });
    check(!adoptedClose.is_error, "a taken-over tab can be closed", adoptedClose.output);
    const winClick = await callTool("click_element", { page, selector: "#win" });
    check(winClick.output.includes(`opened a new tab at ${origin}`), "window.open is reported", winClick.output);
    await callTool("click_element", { page, selector: "#late" });
    await sleep(1300);
    const lateNote = await callTool("read_text", { page });
    check(lateNote.output.includes("opened a new tab"), "a tab opened after the click is reported by the next call", lateNote.output);
    const emptyClick = await callTool("click_element", { page, selector: "#empty" });
    const emptyId = newTabId(emptyClick.output);
    const emptyAdopt = await callTool("open", { tab: emptyId });
    check(!emptyAdopt.is_error && emptyAdopt.output.includes("/popup?n=4"), "a window opened empty is taken over where it lands", `${emptyClick.output} / ${emptyAdopt.output}`);
    const noInput = await callTool("open", {});
    check(noInput.is_error === true && noInput.output.includes("url must be"), "browser_open still needs a url or tab", noInput.output);

    // Verify end-to-end OpenCode v2 tool exposure (catches silent reserved-name
    // drops like browser_frames / browser_fill_form that direct API calls miss).
    const opencodeBin = Bun.which("opencode");
    const opencodeV2Bin = (() => {
      if (!opencodeBin) return undefined;
      try {
        const help = Bun.spawnSync([opencodeBin, "run", "--help"], { stdout: "pipe", stderr: "pipe", timeout: 15_000 });
        return help.stdout.toString().includes("--standalone") ? opencodeBin : undefined;
      } catch {
        return undefined;
      }
    })();
    if (!opencodeV2Bin) {
      console.log("skip: OpenCode 2 CLI (opencode run --standalone) is not installed; tool exposure check not run");
    } else {
      const tableRes = (await (await api("/plugins/tools")).json()) as { tools?: { name: string }[] };
      const expectedBrowser = (tableRes.tools ?? [])
        .map((t) => t.name)
        .filter((n) => n.startsWith("browser_"))
        .sort();
      let seenBrowser: string[] | undefined;
      const mockLLM = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        async fetch(req) {
          const body = (await req.json().catch(() => null)) as { tools?: Array<{ function?: { name?: string }; name?: string }> } | null;
          if (!seenBrowser && body && Array.isArray(body.tools)) {
            seenBrowser = body.tools
              .map((t) => t?.function?.name || t?.name || "")
              .filter((n) => n.startsWith("browser_"))
              .sort();
          }
          return new Response("data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
        },
      });
      const ocCfg = join(work, "opencode-cfg");
      mkdirSync(join(ocCfg, "plugin"), { recursive: true });
      copyFileSync(join(ROOT, "plugins/strata-shim-v2.ts"), join(ocCfg, "plugin/strata-shim-v2.ts"));
      writeFileSync(
        join(ocCfg, "opencode.json"),
        JSON.stringify({
          providers: {
            mock: {
              name: "Mock",
              package: "@ai-sdk/openai-compatible",
              settings: { baseURL: `http://127.0.0.1:${mockLLM.port}/v1`, apiKey: "test" },
              models: { "mock-model": { name: "Mock Model", capabilities: { toolcall: true } } },
            },
          },
          model: "mock/mock-model",
        }),
      );
      const ocProc = Bun.spawn(
        [opencodeV2Bin, "run", "--standalone", "--model", "mock/mock-model", "hi"],
        {
          cwd: work,
          stdout: "ignore",
          stderr: "pipe",
          env: {
            ...process.env,
            OPENCODE_CONFIG_DIR: ocCfg,
            STRATA_SERVICE_URL: base,
            STRATA_API_TOKEN: TOKEN,
          },
        },
      );
      try {
        for (let i = 0; i < 80 && !seenBrowser; i++) await sleep(100);
      } finally {
        ocProc.kill();
        mockLLM.stop();
      }
      const missingInOpenCode = expectedBrowser.filter((n) => !(seenBrowser ?? []).includes(n));
      check(
        seenBrowser !== undefined && missingInOpenCode.length === 0 && seenBrowser.length === expectedBrowser.length,
        `OpenCode exposes all ${expectedBrowser.length} browser_* tools to the model (none silently dropped)`,
        missingInOpenCode.length > 0 ? `missing: ${missingInOpenCode.join(", ")}` : `seen=${seenBrowser?.length ?? 0}`,
      );
    }

    // Human handoff: diagnose, show an in-page notice, revoke without closing.
    const handoffOpen = await callTool("open", { url: `${origin}/second` });
    const handoffPage = handoffOpen.output.match(/page (p_[a-f0-9]+)/)?.[1];
    check(!!handoffPage, "open a page for the handoff check", handoffOpen.output);
    if (handoffPage) {
      const diagnosed = await callTool("doctor", { page: handoffPage });
      check(
        !diagnosed.is_error && diagnosed.output.includes("debugger attached") && diagnosed.output.includes("No repair action was taken"),
        "browser_doctor reports a healthy attached page without changing it",
        diagnosed,
      );
      const handed = await callTool("handoff", { page: handoffPage, reason: "Complete the human check" });
      check(!handed.is_error && handed.output.includes("stays excluded"), "browser_handoff revokes the page", handed);
      await until("handoff to clear the grant", async () => (await state()).grants.some((entry: any) => entry.id === handoffPage), (found) => !found, 5000);
      const afterHandoff = await callTool("snapshot_page", { page: handoffPage });
      check(afterHandoff.is_error === true, "the handed-off page rejects later agent actions", afterHandoff);
      const handoffTarget = (await list()).find((target) => target.url === `${origin}/second`);
      check(!!handoffTarget, "handoff leaves the tab open", handoffTarget);
      if (handoffTarget?.webSocketDebuggerUrl) {
        const direct = await Cdp.connect(handoffTarget.webSocketDebuggerUrl);
        const banner = await direct.evaluate('document.getElementById("agent-handoff-notice") !== null');
        check(banner === true, "handoff leaves a plain-text in-page notice", banner);
        direct.close();
      }
    }

    // Put the reader's tab back where the stop-all checks below expect it.
    await callTool("navigate_page", { page, url: `${otherOrigin}/` });

    // Protected origins and clipboard secrets use real permission requests.
    const protectedSettings = await api("/plugins/browser/settings", {
      method: "POST",
      body: JSON.stringify({ values: { protectedOrigins: origin } }),
    });
    check(protectedSettings.status === 200, "protected origins can be saved in plugin settings", await protectedSettings.text());
    await until("the browser plugin to reconnect after its settings restart", async () => (await state()).connected, Boolean, 10_000);
    const protectedOpen = await callTool("open", { url: `${origin}/` });
    const protectedPage = protectedOpen.output.match(/page (p_[a-f0-9]+)/)?.[1];
    check(!!protectedPage, "open a protected-origin page for approval checks", protectedOpen.output);
    if (protectedPage) {
      const denied = await callToolWithApprovals("click_element", { page: protectedPage, selector: "#go" }, ["deny"]);
      check(
        denied.result.error === "permission denied" && denied.answered.length === 1,
        "a protected write honors a real denial",
        denied,
      );
      const allowed = await callToolWithApprovals("click_element", { page: protectedPage, selector: "#go" }, ["allow"]);
      check(
        !allowed.result.is_error && allowed.answered.join(",") === "browser_click_element",
        "one approval authorizes one protected click",
        allowed,
      );
      const batch = await callToolWithApprovals(
        "batch",
        {
          page: protectedPage,
          steps: [
            { tool: "fill_element", input: { selector: "#name", text: "BatchAda" } },
            {
              tool: "click_element",
              input: { selector: "#go", expect: { response: { url: "*/api", status: 200 }, text: "clicked:BatchAda" } },
            },
          ],
        },
        ["allow", "allow"],
      );
      check(
        !batch.result.is_error && batch.result.output.includes("Batch completed: 2/2") && batch.answered.length === 2,
        "batch asks for and executes each authorized write step",
        batch,
      );

      for (const name of ["clipboard-read", "clipboard-write"]) {
        await popup.send("Browser.setPermission", {
          permission: { name },
          setting: "granted",
          origin: `chrome-extension://${extensionId}`,
        });
      }
      await popup.send("Page.bringToFront");
      await popup.evaluate('navigator.clipboard.writeText("e2e-one-time-secret")', true, true);
      const pasted = await callToolWithApprovals("paste_secret", { page: protectedPage, selector: "#pass" }, ["allow"]);
      check(
        !pasted.result.is_error && pasted.answered.join(",") === "browser_paste_secret" && !pasted.result.output.includes("e2e-one-time-secret"),
        "clipboard paste gets fresh approval without returning its value",
        pasted,
      );
      const secretState = await callToolWithApprovals("evaluate_script", {
        page: protectedPage,
        expression: "document.getElementById('pass').value",
      });
      check(
        secretState.result.output.endsWith("\ne2e-one-time-secret") && secretState.answered.join(",") === "browser_evaluate_script",
        "the approved clipboard value reached the protected password field",
        secretState,
      );
      const secretHistory = await callTool("history", { page: protectedPage });
      check(!secretHistory.output.includes("e2e-one-time-secret") && !secretHistory.output.includes("#pass"), "secret and selector stay out of history", secretHistory);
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
      [CHROME!, ...CHROME_ARGS, `--user-data-dir=${profile}`, "about:blank"],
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
