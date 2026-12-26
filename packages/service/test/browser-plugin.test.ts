import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeEvent, type EventInput } from "@agent-strata/schema";
import { openStore } from "@agent-strata/store";
import { startService } from "../src/index";
import { sessionOrigin } from "../src/connections";
import { FakeExtension, EXTENSION_ORIGIN, testTab } from "./browser-extension-fixture";
import { browserSessionBlocked } from "../src/plugins/builtin";
import { manifest as browserManifest } from "@agent-strata/plugin-browser";

const TOKEN = "secret-token";
const SESSION_A = "opencode:ses_browser_a";
const SESSION_B = "opencode:ses_browser_b";
const SESSION_REMOTE = "opencode:ses_browser_remote";
const SESSION_GOAL = "opencode:ses_browser_goal";
const SESSION_SCHEDULED = "opencode:ses_browser_scheduled";
const SESSION_CHILD = "opencode:ses_browser_child";
const TABS = [
  testTab(1, "https://example.com/page", "Example page"),
  testTab(2, "https://example.org/docs?q=1", "Docs"),
  testTab(3, "http://localhost:3000/app", "Local app"),
];

interface ToolReply {
  output: string;
  is_error?: boolean;
  attachments?: { type: string; mime: string; data: string }[];
}

describe("browser plugin over the service", () => {
  let svc: ReturnType<typeof startService>;
  let base = "";
  let desktop = "";
  let work = "";
  let browser: FakeExtension | undefined;
  let clientId = "client-a";
  let token = "";
  let pageA = "";
  let pageB = "";

  const api = (path: string, init: RequestInit = {}) => {
    const initHeaders = new Headers(init.headers);
    initHeaders.set("authorization", `Bearer ${TOKEN}`);
    if (init.body) initHeaders.set("content-type", "application/json");
    return fetch(`${base}${path}`, { ...init, headers: initHeaders });
  };

  const json = async <T = Record<string, unknown>>(path: string, init: RequestInit = {}): Promise<T> => {
    const res = await api(path, init);
    return (await res.json()) as T;
  };

  const waitFor = async (check: () => boolean | Promise<boolean>, what: string, timeoutMs = 4000): Promise<void> => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await check()) return;
      await Bun.sleep(30);
    }
    throw new Error(`timed out waiting for ${what}`);
  };

  const waitPluginState = async (state: string) => {
    await waitFor(async () => {
      const body = await json<{ plugins: { id: string; state: string }[] }>("/plugins");
      return body.plugins.some((plugin) => plugin.id === "browser" && plugin.state === state);
    }, `browser plugin to be ${state}`);
  };

  const callTool = async (tool: string, input: Record<string, unknown>, session = SESSION_A): Promise<ToolReply> => {
    const res = await api(`/plugins/browser/tools/${tool}`, {
      method: "POST",
      body: JSON.stringify({ session_id: session, input }),
    });
    return (await res.json()) as ToolReply;
  };

  const state = () =>
    json<{
      paired: boolean;
      connected: boolean;
      accessMode: string;
      pairingCode: { code: string; expiresAt: number } | null;
      clients: { id: string; extensionId: string; connected: boolean }[];
      tabs: { clientId: string; tabId: number; title: string; url: string; page?: string }[];
      grants: {
        id: string;
        tabId: number;
        sessionId: string;
        clientId: string;
        origin: string;
        url: string;
        title: string;
        mode: string;
        screenshot: boolean;
        console: boolean;
        network: boolean;
        status: string;
        reason?: string;
        createdBy: string;
        createdAt: number;
        sessionTitle: string;
      }[];
    }>("/plugins/browser/state");

  const newCode = async (): Promise<string> => {
    const res = await api("/plugins/browser/pairing-code", { method: "POST" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { code: string; expiresAt: number };
    expect(body.code).toMatch(/^[A-Z0-9]{8}$/);
    expect(body.expiresAt).toBeGreaterThan(Date.now());
    return body.code;
  };

  const wsUrl = () => `ws://127.0.0.1:${svc.port}/plugins/browser/bridge`;

  beforeAll(async () => {
    desktop = mkdtempSync(join(tmpdir(), "strata-browser-desktop-"));
    work = mkdtempSync(join(tmpdir(), "strata-browser-work-"));
    writeFileSync(
      join(desktop, "policy.json"),
      JSON.stringify({
        version: 1,
        default: "ask",
        rules: [{ id: "browser-test", effect: "allow", tool: "browser_*" }],
      }),
    );
    const db = join(desktop, "events.db");
    const store = openStore(db);
    const localOrigin = sessionOrigin({ backend: "opencode", placement: "embed" });
    const add = (id: string, native: string, origin: string | undefined, extra: EventInput[] = []) => {
      const source = { backend: "opencode", native_id: native };
      const events: EventInput[] = [
        makeEvent({
          id: `${native}:started`,
          session_id: id,
          source,
          type: "session.started",
          data: { workspace: work },
          ts: "2026-01-01T00:00:00.000Z",
        } as EventInput),
        makeEvent({
          id: `${native}:updated`,
          session_id: id,
          source,
          type: "session.updated",
          data: { title: `Browser ${native}`, workspace: work },
          ts: "2026-01-01T00:00:01.000Z",
        } as EventInput),
        ...extra,
      ];
      store.append(events, ...(origin ? [{ origin, claimOrigin: true }] : []));
    };
    add(SESSION_A, "ses_browser_a", localOrigin);
    add(SESSION_B, "ses_browser_b", localOrigin);
    add(SESSION_REMOTE, "ses_browser_remote", sessionOrigin({ backend: "opencode", baseUrl: "http://192.168.5.9:4096", placement: "external" }));
    add(SESSION_GOAL, "ses_browser_goal", localOrigin, [
      makeEvent({
        id: "goal:set",
        session_id: SESSION_GOAL,
        source: { backend: "opencode", native_id: "ses_browser_goal" },
        type: "session.goal",
        data: { text: "watch the deploy" },
        ts: "2026-01-01T00:00:02.000Z",
      } as EventInput),
    ]);
    add(SESSION_SCHEDULED, "ses_browser_scheduled", localOrigin, [
      makeEvent({
        id: "scheduled:turn",
        session_id: SESSION_SCHEDULED,
        source: { backend: "opencode", native_id: "ses_browser_scheduled" },
        type: "turn.user",
        data: { turn_id: "nightly", content: [{ type: "text", text: "[scheduled: nightly]\n\nCheck the deploy" }] },
        ts: "2026-01-01T00:00:02.000Z",
      }),
    ]);
    add(SESSION_CHILD, "ses_browser_child", localOrigin, [
      makeEvent({
        id: "child:parent",
        session_id: SESSION_CHILD,
        source: { backend: "opencode", native_id: "ses_browser_child" },
        type: "session.updated",
        data: { parent_session_id: SESSION_SCHEDULED },
        ts: "2026-01-01T00:00:02.000Z",
      }),
    ]);
    store.close();

    svc = startService({
      db,
      port: 0,
      desktopDir: desktop,
      apiToken: TOKEN,
      policyFile: join(desktop, "policy.json"),
    });
    base = `http://127.0.0.1:${svc.port}`;
  }, 30_000);

  afterAll(async () => {
    browser?.close();
    svc?.stop();
    rmSync(desktop, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    rmSync(work, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }, 30_000);

  test("ships disabled: no tools, no routes, and a default-off entry", async () => {
    const list = await json<{ plugins: { id: string; state: string; default?: string }[] }>("/plugins");
    const entry = list.plugins.find((plugin) => plugin.id === "browser");
    expect(entry?.state).toBe("disabled");
    expect(entry?.default).toBe("disabled");
    const tools = await json<{ tools: { name: string }[] }>("/plugins/tools");
    expect(tools.tools.some((tool) => tool.name.startsWith("browser_"))).toBe(false);
    const before = await api("/plugins/browser/state");
    expect(before.status).toBe(404);
  });

  test("enabling it exposes every manifest tool and an empty, unpaired state", async () => {
    const res = await api("/plugins/browser/lifecycle", { method: "POST", body: JSON.stringify({ action: "enable" }) });
    expect(res.status).toBe(200);
    await waitPluginState("running");
    const mode = await api("/plugins/browser/access-mode", {
      method: "PATCH",
      body: JSON.stringify({ mode: "strict" }),
    });
    expect(mode.status).toBe(200);
    const tools = await json<{ tools: { name: string }[] }>("/plugins/tools");
    const names = tools.tools.map((tool) => tool.name).filter((name) => name.startsWith("browser_"));
    expect(names.length).toBe(browserManifest.tools.length);
    expect(names).toContain("browser_snapshot_page");
    expect(names).toContain("browser_read_text");
    const snapshot = await state();
    expect(snapshot.paired).toBe(false);
    expect(snapshot.connected).toBe(false);
    expect(snapshot.accessMode).toBe("strict");
    expect(snapshot.grants).toEqual([]);
  });

  test("the self-authenticated exemption is only for an upgrade on the declared subpath", async () => {
    const viaHttp = await fetch(`${base}/plugins/browser/state`, {
      headers: { authorization: `Bearer ${TOKEN}`, origin: EXTENSION_ORIGIN },
    });
    expect(viaHttp.status).toBe(403);
    const noUpgrade = await fetch(`${base}/plugins/browser/bridge`, { headers: { origin: EXTENSION_ORIGIN } });
    expect(noUpgrade.status).toBe(403);
    const noToken = await api("/plugins/browser/state");
    expect(noToken.status).toBe(200);
  });

  test("a pairing code is one-use and pinned to the extension's Origin", async () => {
    await newCode();
    // A non-extension Origin never gets a socket at all.
    await expect(FakeExtension.connect(wsUrl(), "https://evil.example")).rejects.toThrow();
    // A different extension id is also not the one that paired.
    const otherId = "b".repeat(32);
    const other = await FakeExtension.connect(wsUrl(), `chrome-extension://${otherId}`);
    other.close();
  });

  test("the wrong code is rejected; the right code yields a token exactly once", async () => {
    const code = await newCode();
    const wrong = await FakeExtension.connect(wsUrl());
    wrong.handlers.set("tabs.list", () => ({ tabs: TABS }));
    wrong.hello({ clientId, code: "ZZZZZZZZ" });
    const reject = await wrong.waitFor((frame) => frame.t === "reject");
    expect(reject.code).toBe("pairing_code");
    wrong.close();

    browser = await FakeExtension.connect(wsUrl());
    browser.handlers.set("tabs.list", () => ({ tabs: TABS }));
    for (const [method, value] of [["page.snapshot", snapshotValue()]] as const) browser.handlers.set(method, () => value);
    browser.hello({ clientId, code });
    const welcome = await browser.waitFor((frame) => frame.t === "welcome");
    expect(welcome.protocol).toBe(1);
    expect(typeof welcome.token).toBe("string");
    token = welcome.token as string;
    clientId = welcome.clientId as string;
    await browser.waitFor((frame) => frame.t === "state");
    await waitFor(async () => (await state()).tabs.length === 3, "the extension's tabs to be recorded");

    // The same code cannot be spent again.
    const again = await FakeExtension.connect(wsUrl());
    again.hello({ clientId: "client-second", code });
    const refused = await again.waitFor((frame) => frame.t === "reject");
    expect(refused.code).toBe("pairing_code");
    again.close();
  });

  test("a token reconnects the same extension; another extension id cannot use it", async () => {
    browser?.close();
    await waitFor(async () => !(await state()).connected, "the first connection to close");

    const other = await FakeExtension.connect(wsUrl(), `chrome-extension://${"c".repeat(32)}`);
    other.hello({ clientId, token });
    const pinned = await other.waitFor((frame) => frame.t === "reject");
    expect(pinned.code).toBe("unauthorized");
    other.close();

    browser = await FakeExtension.connect(wsUrl());
    browser.handlers.set("tabs.list", () => ({ tabs: TABS }));
    browser.hello({ clientId, token });
    const welcome = await browser.waitFor((frame) => frame.t === "welcome");
    expect(welcome.token).toBeUndefined();
    expect(welcome.clientId).toBe(clientId);
    await browser.waitFor((frame) => frame.t === "state");
    await waitFor(async () => (await state()).connected, "the token connection to be live");
  });

  test("a wrong protocol version is refused with a readable reason", async () => {
    const bad = await FakeExtension.connect(wsUrl());
    bad.hello({ clientId, token, protocol: 2 });
    const reject = await bad.waitFor((frame) => frame.t === "reject");
    expect(reject.code).toBe("unsupported_protocol");
    expect(String(reject.message)).toContain("protocol");
    bad.close();
  });

  test("a granted tab is shared by every session; the tab is the whole permission", async () => {
    await waitFor(async () => (await state()).tabs.length === 3, "the tabs to be visible to the reader");

    const granted = await api("/plugins/browser/grants", {
      method: "POST",
      body: JSON.stringify({ clientId, tabId: 1 }),
    });
    expect(granted.status).toBe(201);
    const first = (await granted.json()) as { grant: Record<string, unknown> & { id: string } };
    pageA = first.grant.id;
    expect(pageA).toMatch(/^p_[a-f0-9]+$/);
    expect(first.grant.origin).toBe("https://example.com");
    expect(first.grant.status).toBe("active");
    expect(first.grant.createdBy).toBe("user");
    // Choosing a tab is the whole grant: no conversation, no mode, no flags.
    expect(first.grant).not.toHaveProperty("sessionId");
    expect(first.grant).not.toHaveProperty("mode");
    expect(first.grant).not.toHaveProperty("screenshot");

    // There is no session to compete with: granting the same tab again just
    // returns the same shared page.
    const again = await api("/plugins/browser/grants", {
      method: "POST",
      body: JSON.stringify({ clientId, tabId: 1 }),
    });
    expect(again.status).toBe(201);
    expect(((await again.json()) as { grant: { id: string } }).grant.id).toBe(pageA);

    const second = await api("/plugins/browser/grants", {
      method: "POST",
      body: JSON.stringify({ clientId, tabId: 2 }),
    });
    expect(second.status).toBe(201);
    pageB = ((await second.json()) as { grant: { id: string } }).grant.id;

    await browser!.waitFor((frame) => frame.t === "state" && Array.isArray(frame.grants) && (frame.grants as unknown[]).length === 2);
    const wire = browser!.lastState()!.grants;
    expect(wire.map((grant) => grant.tabId).sort()).toEqual([1, 2]);

    // Both conversations see both pages: the page is not owned by a session.
    const aTabs = await callTool("tabs", {}, SESSION_A);
    expect(aTabs.output).toContain(pageA);
    expect(aTabs.output).toContain(pageB);
    const bTabs = await callTool("tabs", {}, SESSION_B);
    expect(bTabs.output).toContain(pageA);
    expect(bTabs.output).toContain(pageB);
    expect(bTabs.output).toContain("shared by every allowed session");

    // Remote backends cannot use local grants or get the Chrome workflow.
    const remoteCall = await callTool("status", {}, SESSION_REMOTE);
    expect(remoteCall.is_error).toBe(true);
    expect(remoteCall.output).toMatch(/another machine/);
    const prompt = await json<{ text: string }>(`/hooks/system-prompt?session=${encodeURIComponent(SESSION_REMOTE)}`);
    expect(prompt.text).not.toContain("Chrome workflow");
  });

  test("local goals, scheduled turns and their children can act on the same granted tabs", async () => {
    const clicked: unknown[] = [];
    browser!.handlers.set("page.click", ({ tabId }) => {
      clicked.push(tabId);
      return { ok: true };
    });
    for (const session of [SESSION_GOAL, SESSION_SCHEDULED, SESSION_CHILD]) {
      const prompt = await json<{ text: string }>(`/hooks/system-prompt?session=${encodeURIComponent(session)}`);
      expect(prompt.text).toContain("Chrome workflow");
      const tabs = await callTool("tabs", {}, session);
      expect(tabs.output).toContain(pageA);
      expect(tabs.output).not.toContain("Local app"); // tab 3 was never handed over
      const click = await callTool("click_element", { page: pageA, selector: "#save" }, session);
      expect(click.is_error).toBeFalsy();
    }
    expect(clicked).toEqual([1, 1, 1]);
  });

  test("snapshot, click, fill, press, scroll, wait, screenshot, console and network go through the bridge", async () => {
    const seen: Record<string, unknown>[] = [];
    browser!.handlers.set("page.snapshot", (params) => {
      seen.push({ method: "snapshot", ...params });
      return {
        url: "https://example.com/page",
        title: "Example page",
        doc: "doc-1",
        elements: [
          { ref: "e1", role: "button", name: "Save", tag: "button" },
          { ref: "e2", role: "textbox", name: "Email", tag: "input", type: "email" },
        ],
        truncated: 1,
      };
    });
    for (const method of ["page.click", "page.fill", "page.press"]) {
      browser!.handlers.set(method, (params) => {
        seen.push({ method, ...params });
        return { ok: true };
      });
    }
    browser!.handlers.set("page.scroll", (params) => {
      seen.push({ method: "scroll", ...params });
      return { scrollY: 604 };
    });
    browser!.handlers.set("page.wait", (params) => {
      seen.push({ method: "wait", ...params });
      return { met: true, waitedMs: 42 };
    });
    browser!.handlers.set("page.screenshot", () => ({ data: Buffer.from("fake-png").toString("base64"), mime: "image/png" }));
    browser!.handlers.set("page.console", () => ({ entries: [{ seq: 3, level: "log", text: "hello console" }] }));
    browser!.handlers.set("page.network", () => ({
      entries: [{ seq: 1, method: "GET", url: "https://example.com/api?token=x", status: 200, durationMs: 12, type: "fetch" }],
    }));
    browser!.handlers.set("page.network.request", (params) => {
      seen.push({ method: "network.request", ...params });
      return {
        seq: 1,
        method: "POST",
        url: "https://example.com/api?token=x",
        status: 200,
        statusText: "OK",
        type: "Fetch",
        mimeType: "application/json",
        durationMs: 12,
        requestHeaders: { "Content-Type": "application/json", Cookie: "sid=secret" },
        responseHeaders: { "Content-Type": "application/json" },
        requestBody: '{"name":"Ada"}',
        responseBody: '{"ok":true}',
        responseBodyTotalChars: 11,
        responseBodyEncoding: "text",
      };
    });

    const snap = await callTool("snapshot_page", { page: pageA, max_elements: 50 });
    expect(snap.is_error).toBeFalsy();
    expect(snap.output).toContain("doc-1");
    expect(snap.output).toContain('[e1] button "Save"');
    expect(snap.output).toContain("Document: doc-1");
    expect(seen.find((entry) => entry.method === "snapshot")).toMatchObject({ tabId: 1, max_elements: 50 });

    const click = await callTool("click_element", { ref: "e1" });
    expect(click.is_error).toBeFalsy();
    expect(click.output).toContain("clicked e1");
    const fill = await callTool("fill_element", { ref: "e2", text: "a@b.c" });
    expect(fill.is_error).toBeFalsy();
    expect(fill.output).toContain("filled e2 (5 characters)");
    expect(seen.find((entry) => entry.method === "page.fill")).toMatchObject({ tabId: 1, ref: "e2", text: "a@b.c" });
    const press = await callTool("press_key", { key: "Enter" });
    expect(press.is_error).toBeFalsy();
    const scroll = await callTool("scroll_page", { direction: "up", amount: 100 });
    expect(scroll.is_error).toBeFalsy();
    expect(scroll.output).toContain("scrollY 604");
    expect(seen.find((entry) => entry.method === "scroll")).toMatchObject({ direction: "up", amount: 100 });
    const wait = await callTool("wait_for", { text: "Ready" });
    expect(wait.output).toContain("Condition met after 42 ms");

    const shot = await callTool("take_screenshot", {});
    expect(shot.is_error).toBeFalsy();
    expect(shot.attachments?.[0]?.type).toBe("image");
    expect(shot.attachments?.[0]?.mime).toBe("image/png");
    expect(shot.attachments?.[0]?.data).toBe(Buffer.from("fake-png").toString("base64"));

    const consoleReply = await callTool("console_messages", { limit: 10 });
    expect(consoleReply.output).toContain("[log] hello console");
    const networkReply = await callTool("network", { limit: 10 });
    expect(networkReply.output).toContain("GET https://example.com/api");
    expect(networkReply.output).not.toContain("token=x");
    expect(networkReply.output).toContain("200");
    const networkDetail = await callTool("network", { seq: 1, max_chars: 500 });
    expect(networkDetail.is_error).toBeFalsy();
    expect(networkDetail.output).toContain("request #1");
    expect(networkDetail.output).toContain("https://example.com/api?token=x");
    expect(networkDetail.output).toContain("Request headers (2):");
    expect(networkDetail.output).toContain("Cookie: sid=secret");
    expect(networkDetail.output).toContain('Request body (14 chars):');
    expect(networkDetail.output).toContain('{"name":"Ada"}');
    expect(networkDetail.output).toContain("Response headers (1):");
    expect(networkDetail.output).toContain("Response body (11 chars):");
    expect(networkDetail.output).toContain('{"ok":true}');
    expect(seen.find((entry) => entry.method === "network.request")).toMatchObject({ seq: 1, max_chars: 500 });
    const badSeq = await callTool("network", { seq: 0 });
    expect(badSeq.is_error).toBe(true);
    expect(badSeq.output).toContain("seq must be");

    // The page is shared. Choosing it once makes it this session's current
    // page: later calls can omit page (the "which tab am I using" mechanism).
    const bSnap = await callTool("snapshot_page", { page: pageA }, SESSION_B);
    expect(bSnap.is_error).toBeFalsy();
    expect(bSnap.output).toContain("Example page");
    const bClick = await callTool("click_element", { ref: "e1" }, SESSION_B);
    expect(bClick.is_error).toBeFalsy();
    const bTabsNow = await callTool("tabs", {}, SESSION_B);
    expect(bTabsNow.output).toContain("this session's current page");
    const bShot = await callTool("take_screenshot", {}, SESSION_B);
    expect(bShot.is_error).toBeFalsy();
    // The reader never picked a conversation or a permission level.
    expect(seen.find((entry) => entry.method === "page.click")?.tabId).toBe(1);
  });

  test("hover, click variants and drag pass their options to the extension", async () => {
    const seen: Record<string, unknown>[] = [];
    browser!.handlers.set("page.hover", (params) => {
      seen.push({ method: "hover", ...params });
      return { ok: true };
    });
    browser!.handlers.set("page.click", (params) => {
      seen.push({ method: "click", ...params });
      return { ok: true, dialog: { type: "confirm", message: "Delete this row?", accepted: true } };
    });
    browser!.handlers.set("page.drag", (params) => {
      seen.push({ method: "drag", ...params });
      return { ok: true };
    });

    const hover = await callTool("hover_element", { page: pageA, ref: "e1", dwell_ms: 250 });
    expect(hover.is_error).toBeFalsy();
    expect(hover.output).toContain("hovered over e1");
    expect(seen.find((entry) => entry.method === "hover")).toMatchObject({ tabId: 1, ref: "e1", dwell_ms: 250 });

    const click = await callTool("click_element", {
      page: pageA,
      ref: "e1",
      button: "right",
      click_count: 2,
      modifiers: ["control", "shift"],
      dialog: { action: "accept", prompt_text: "Go" },
    });
    expect(click.is_error).toBeFalsy();
    expect(click.output).toContain("clicked e1");
    expect(click.output).toContain("JavaScript confirm");
    expect(click.output).toContain("accepted");
    expect(seen.find((entry) => entry.method === "click")).toMatchObject({
      tabId: 1,
      ref: "e1",
      button: "right",
      click_count: 2,
      modifiers: ["control", "shift"],
      dialog: { action: "accept", prompt_text: "Go" },
    });

    const drag = await callTool("drag_element", {
      page: pageA,
      ref: "e1",
      to_selector: "#row-2",
      steps: 20,
      hold_ms: 50,
    });
    expect(drag.is_error).toBeFalsy();
    expect(drag.output).toContain("dragged e1 to #row-2");
    expect(seen.find((entry) => entry.method === "drag")).toMatchObject({
      tabId: 1,
      ref: "e1",
      to_selector: "#row-2",
      steps: 20,
      hold_ms: 50,
    });
  });

  test("a cross-origin navigation stays active — the tab is the whole grant", async () => {
    browser!.handlers.set("page.navigate", (params) => {
      browser!.event({ type: "navigated", tabId: params.tabId, url: params.url, title: "Elsewhere" });
      return { url: params.url, arrived: true };
    });
    browser!.handlers.set("page.snapshot", () => ({
      url: "https://other.example/x",
      title: "Elsewhere",
      doc: "doc-2",
      elements: [{ ref: "e1", role: "link", name: "Back", tag: "a" }],
      truncated: 0,
    }));

    const navigated = await callTool("navigate_page", { url: "https://other.example/x" });
    expect(navigated.is_error).toBeFalsy();
    expect(navigated.output).not.toContain("not yet authorized");

    // Handing over the tab was the decision. A navigation inside it must not
    // ask for another confirmation; browser_open could already open any URL.
    const after = await state();
    const grant = after.grants.find((entry) => entry.id === pageA);
    expect(grant?.status).toBe("active");
    expect(grant?.origin).toBe("https://other.example");
    const snap = await callTool("snapshot_page", {});
    expect(snap.is_error).toBeFalsy();
    expect(snap.output).toContain("Elsewhere");
  });

  test("release hands a page back; close only closes tabs this session opened", async () => {
    browser!.handlers.set("page.close", () => ({ ok: true }));
    const release = await callTool("release", { page: pageB }, SESSION_B);
    expect(release.is_error).toBeFalsy();
    expect(release.output).toContain("Released");
    await waitFor(async () => !(await state()).grants.some((grant) => grant.id === pageB), "the released grant to disappear");
    await browser!.waitFor((frame) => frame.t === "state" && (frame.grants as { id: string }[]).every((grant) => grant.id !== pageB));

    const refused = await callTool("close", { page: pageA });
    expect(refused.is_error).toBe(true);
    expect(refused.output).toContain("browser_release");
    // A page granted again is still not a page this session created.
    const againB = await api("/plugins/browser/grants", {
      method: "POST",
      body: JSON.stringify({ clientId, tabId: 2 }),
    });
    expect(againB.status).toBe(201);
    pageB = ((await againB.json()) as { grant: { id: string } }).grant.id;
    const refusedAgain = await callTool("close", { page: pageB }, SESSION_B);
    expect(refusedAgain.is_error).toBe(true);

    let openedParams: Record<string, unknown> | undefined;
    browser!.handlers.set("page.open", (params) => {
      openedParams = params;
      return { tabId: 7, url: String(params.url), title: "Local app" };
    });
    const opened = await callTool("open", { url: "http://localhost:3000/app" });
    expect(opened.is_error).toBeFalsy();
    expect(opened.output).toContain("Opened http://localhost:3000/app");
    expect(openedParams).toMatchObject({ url: "http://localhost:3000/app" });
    const newGrant = (await state()).grants.find((grant) => grant.tabId === 7);
    expect(newGrant?.createdBy).toBe("agent");
    expect(newGrant).not.toHaveProperty("mode");
    expect(newGrant).not.toHaveProperty("screenshot");
    const closed = await callTool("close", { page: newGrant!.id });
    expect(closed.is_error).toBeFalsy();
    expect(closed.output).toContain("Closed page");
    await waitFor(async () => !(await state()).grants.some((grant) => grant.tabId === 7), "the closed page to lose its grant");
  });

  test("deleting a session leaves shared pages to the others; disabling the plugin drops the connection and keeps the pairing", async () => {
    const beforeDelete = (await state()).grants.length;
    expect(beforeDelete).toBeGreaterThan(0);
    const del = await api(`/sessions/${encodeURIComponent(SESSION_A)}?local=1`, { method: "DELETE" });
    expect(del.status).toBe(200);
    await Bun.sleep(80);
    // A page belongs to no conversation, so deleting one cannot take it away.
    expect((await state()).grants.length).toBe(beforeDelete);

    const disabled = await api("/plugins/browser/lifecycle", { method: "POST", body: JSON.stringify({ action: "disable" }) });
    expect(disabled.status).toBe(200);
    await waitPluginState("disabled");
    await browser!.waitClosed();
    expect((await json<{ plugins: { id: string; state: string }[] }>("/plugins")).plugins.some((plugin) => plugin.id === "browser" && plugin.state === "disabled")).toBe(true);
    const before = await api("/plugins/browser/state");
    expect(before.status).toBe(404);

    const enabled = await api("/plugins/browser/lifecycle", { method: "POST", body: JSON.stringify({ action: "enable" }) });
    expect(enabled.status).toBe(200);
    await waitPluginState("running");
    browser = await FakeExtension.connect(wsUrl());
    browser.handlers.set("tabs.list", () => ({ tabs: TABS }));
    browser.hello({ clientId, token });
    const welcome = await browser.waitFor((frame) => frame.t === "welcome");
    expect(welcome.protocol).toBe(1);
    expect((await state()).connected).toBe(true);
    expect((await state()).grants).toEqual([]);
  });

  test("revoking the pairing closes the connection and invalidates the token", async () => {
    const before = await state();
    const credential = before.clients.find((client) => client.connected);
    expect(credential).toBeDefined();
    const revoked = await api(`/plugins/browser/clients/${credential!.id}`, { method: "DELETE" });
    expect(revoked.status).toBe(200);
    await browser!.waitClosed();
    await waitFor(async () => !(await state()).connected, "the revoked client to disconnect");
    expect((await state()).paired).toBe(false);

    const retry = await FakeExtension.connect(wsUrl());
    retry.hello({ clientId, token });
    const reject = await retry.waitFor((frame) => frame.t === "reject");
    expect(reject.code).toBe("unauthorized");
    retry.close();
  });

  test("shared mode exposes all normal tabs, and grants return after the plugin restarts for the same Chrome session", async () => {
    const shared = await api("/plugins/browser/access-mode", {
      method: "PATCH",
      body: JSON.stringify({ mode: "shared" }),
    });
    expect(shared.status).toBe(200);
    const code = await newCode();
    let ext = await FakeExtension.connect(wsUrl());
    ext.handlers.set("tabs.list", () => ({ tabs: TABS }));
    ext.hello({ clientId: "client-shared", code, browserSessionId: "bs_service_1" });
    const welcome = await ext.waitFor((frame) => frame.t === "welcome");
    const sharedToken = String(welcome.token ?? "");
    await waitFor(async () => (await state()).grants.length === TABS.length, "every normal tab to be shared");
    expect((await state()).accessMode).toBe("shared");
    const listed = await callTool("tabs", {}, SESSION_B);
    expect(listed.output).toContain("Example page");
    expect(listed.output).toContain("Docs");
    expect((await callTool("tabs", {}, SESSION_SCHEDULED)).output).toContain("Local app");

    ext.handlers.set("page.open", async () => {
      ext.event({ type: "tabs", tabs: [...TABS, testTab(9, "https://new.example/", "New tab")] });
      await Bun.sleep(80);
      return { tabId: 9, url: "https://new.example/", title: "New tab" };
    });
    const opened = await callTool("open", { url: "https://new.example/" }, SESSION_B);
    expect(opened.is_error).toBeFalsy();
    await waitFor(async () => {
      const forTab = (await state()).grants.filter((grant) => grant.tabId === 9);
      return forTab.length === 1 && forTab[0]?.createdBy === "agent";
    }, "the opened tab to have one agent grant");

    const disabled = await api("/plugins/browser/lifecycle", {
      method: "POST",
      body: JSON.stringify({ action: "disable" }),
    });
    expect(disabled.status).toBe(200);
    await waitPluginState("disabled");
    await ext.waitClosed();
    await api("/plugins/browser/lifecycle", { method: "POST", body: JSON.stringify({ action: "enable" }) });
    await waitPluginState("running");

    ext = await FakeExtension.connect(wsUrl());
    ext.handlers.set("tabs.list", () => ({ tabs: TABS }));
    ext.hello({ clientId: "client-shared", token: sharedToken, browserSessionId: "bs_service_1" });
    await ext.waitFor((frame) => frame.t === "welcome");
    await waitFor(async () => (await state()).grants.length === TABS.length, "saved grants to return after the plugin restart");
    expect((await state()).grants.some((grant) => grant.tabId === 9)).toBe(false);
    expect((await state()).accessMode).toBe("shared");

    await api("/plugins/browser/access-mode", { method: "PATCH", body: JSON.stringify({ mode: "strict" }) });
    await waitFor(async () => (await state()).grants.length === 0, "shared grants to leave in handoff mode");
    expect((await callTool("tabs", {}, SESSION_SCHEDULED)).output).not.toContain("Local app");
  });
});

function snapshotValue() {
  return {
    url: "https://example.com/page",
    title: "Example page",
    doc: "doc-1",
    elements: [{ ref: "e1", role: "button", name: "Save", tag: "button" }],
    truncated: 0,
  };
}

test("only local desktop sessions can use Chrome", () => {
  const local = { isLocalSession: () => true };
  expect(browserSessionBlocked({ ...local, webMode: true }, "s1")).toContain("web UI");
  expect(browserSessionBlocked({ isLocalSession: () => false }, "s1")).toContain("another machine");
  expect(browserSessionBlocked(local, "s1")).toBeUndefined();
});
