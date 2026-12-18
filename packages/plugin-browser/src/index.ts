// The Chrome browser plugin.
//
// Its manifest is the whole capability as the agent sees it: fifteen
// browser_* tools that read and act on pages the reader has explicitly handed
// to the session. The plugin owns no browser of its own — the reader's Chrome,
// with its existing logins, is the browser — and talks to it over a paired
// WebSocket handled by the bridge.

import type { PluginManifest, StrataPlugin, ToolCallRequest, ToolCallResult } from "@agent-strata/plugin-sdk";
import { BrowserBridge, type BrowserBridgeOptions } from "./bridge";

export { BrowserBridge, BrowserError, MAX_SCREENSHOT_BASE64, type BrowserBridgeOptions } from "./bridge";
export * from "./protocol";

const page = {
  type: "string",
  description: "Page id from browser_tabs (or browser_open). Omit to use this session's current page — the last page it chose.",
};

export const manifest: PluginManifest = {
  id: "browser",
  name: "Chrome browser",
  version: "1.0.0",
  description:
    "Work with the tabs the reader hands over in their own Chrome: read page structure, click, type, navigate, screenshot, and inspect console or network output. Off until the reader enables it and pairs the Chrome extension.",
  summary: "Use tabs in the reader's Chrome",
  icon: "globe",
  default: "disabled",
  entry: { kind: "builtin" },
  provides: ["tools"],
  resources: [],
  permissions: { browser: true, net: ["*"], fs: [], shell: false },
  // The extension cannot hold the service's API token. It authenticates with
  // a pairing credential of its own; the plugin checks the peer, Origin and
  // credential, so the service admits only this named subpath without a token.
  selfAuthenticatedUpgrade: ["/bridge"],
  ui: {
    settings: { component: "browser" },
    toolRenderers: {
      status: { kind: "read", icon: "globe" },
      tabs: { kind: "read", icon: "list" },
      snapshot_page: { kind: "read", icon: "page" },
      wait_for: { kind: "read", icon: "clock" },
      click_element: { kind: "generic", icon: "page" },
      fill_element: { kind: "generic", icon: "pencil" },
      press_key: { kind: "generic", icon: "page" },
      scroll_page: { kind: "generic", icon: "page" },
      open: { kind: "web", icon: "globe" },
      navigate_page: { kind: "web", icon: "globe" },
      take_screenshot: { kind: "image", icon: "image" },
      console_messages: { kind: "read", icon: "list" },
      network: { kind: "read", icon: "list" },
      release: { kind: "generic", icon: "page" },
      close: { kind: "generic", icon: "page" },
    },
  },
  tools: [
    {
      name: "status",
      description:
        "Report whether the reader's Chrome extension is paired and connected, and list the pages handed to Agent Strata. Pages are shared by every allowed session. No page data is read.",
      input: { type: "object", properties: {}, additionalProperties: false },
      policy: { default: "allow", risk: "read" },
      timeout_ms: 30_000,
    },
    {
      name: "tabs",
      description:
        "List the Chrome pages the reader has handed to Agent Strata: page id, title, URL and status. Pages are shared by every allowed session; this session's current page is marked. Tabs the reader did not hand over are not visible here.",
      input: { type: "object", properties: {}, additionalProperties: false },
      policy: { default: "allow", risk: "read" },
      timeout_ms: 30_000,
    },
    {
      name: "snapshot_page",
      description:
        "Read a page's interactive elements. Each gets a short ref (e1, e2…) for browser_click_element, browser_fill_element and browser_press_key. Refs belong to one document: take a fresh snapshot after a refresh, navigation or page change. Password values are never returned. Pages are shared by every allowed session; page is optional when this session has a current page.",
      input: {
        type: "object",
        properties: {
          page,
          max_elements: {
            type: "integer",
            minimum: 1,
            maximum: 500,
            description: "How many interactive elements to return; default 200.",
          },
        },
        additionalProperties: false,
      },
      policy: { default: "allow", risk: "read" },
      timeout_ms: 60_000,
    },
    {
      name: "wait_for",
      description:
        "Wait until the page shows some text, contains an element matching a CSS selector, or its URL contains a substring. Conditions are checked in the page about every 200 ms until timeout_ms (default 5000, maximum 30000). All the conditions you give must hold at once. A timeout is reported as a normal negative result.",
      input: {
        type: "object",
        properties: {
          page,
          text: { type: "string", description: "Visible page text that must appear." },
          selector: { type: "string", description: "CSS selector that must match an element." },
          url_contains: { type: "string", description: "Substring the page URL must contain." },
          timeout_ms: { type: "integer", minimum: 50, maximum: 30000, description: "Default 5000." },
        },
        additionalProperties: false,
      },
      policy: { default: "allow", risk: "read" },
      timeout_ms: 45_000,
    },
    {
      name: "click_element",
      description:
        "Click an element from a fresh browser_snapshot_page, with a real trusted mouse event. The page must be one the reader handed to Agent Strata. Refs are stale after a refresh or navigation; take a fresh snapshot instead of guessing. A click may submit data — only act on what the reader authorized.",
      input: {
        type: "object",
        properties: {
          page,
          ref: { type: "string", description: "Element ref from the latest browser_snapshot_page, such as e3." },
        },
        required: ["ref"],
        additionalProperties: false,
      },
      policy: { default: "allow", risk: "write" },
      timeout_ms: 30_000,
    },
    {
      name: "fill_element",
      description:
        "Replace the content of a text input, textarea or contenteditable element the way a person typing would (the framework sees input and change events). Needs a ref from the latest snapshot on an authorized page. Does not submit the form.",
      input: {
        type: "object",
        properties: {
          page,
          ref: { type: "string", description: "Element ref from the latest browser_snapshot_page." },
          text: { type: "string", description: "The new content." },
        },
        required: ["ref", "text"],
        additionalProperties: false,
      },
      policy: { default: "allow", risk: "write" },
      timeout_ms: 30_000,
    },
    {
      name: "press_key",
      description:
        "Press a key or chord in the page: Enter, Tab, Escape, Backspace, Delete, ArrowUp / ArrowDown / ArrowLeft / ArrowRight, Home, End, PageUp, PageDown, Space, or a single character. Chords join modifiers with +, such as ctrl+a, shift+Tab or meta+k. Give ref from the latest snapshot to focus that element first. A key press can submit data.",
      input: {
        type: "object",
        properties: {
          page,
          key: { type: "string", description: "Key name or modifier+key chord, e.g. Enter or ctrl+a." },
          ref: { type: "string", description: "Optional element ref from the latest browser_snapshot_page to focus first." },
        },
        required: ["key"],
        additionalProperties: false,
      },
      policy: { default: "allow", risk: "write" },
      timeout_ms: 30_000,
    },
    {
      name: "scroll_page",
      description:
        "Scroll an authorized page up or down with the mouse wheel. direction is up or down (default down); amount is 1–3000 pixels (default 600).",
      input: {
        type: "object",
        properties: {
          page,
          direction: { type: "string", enum: ["up", "down"] },
          amount: { type: "integer", minimum: 1, maximum: 3000 },
        },
        additionalProperties: false,
      },
      policy: { default: "allow", risk: "write" },
      timeout_ms: 30_000,
    },
    {
      name: "open",
      description:
        "Open an http(s) URL in a new background tab. The new page is shared with every allowed session and can immediately be read, clicked, screenshotted, and inspected. A small blue dot on the Strata toolbar icon marks the controlled tab. Use this when the page should not disturb the reader's own tab. localhost and 127.0.0.1 work. Call browser_snapshot_page to read the page.",
      input: {
        type: "object",
        properties: { url: { type: "string", description: "An http(s) URL." } },
        required: ["url"],
        additionalProperties: false,
      },
      policy: { default: "allow", risk: "network" },
      guards: { url: "net" },
      timeout_ms: 60_000,
    },
    {
      name: "navigate_page",
      description:
        "Navigate an authorized page to an http(s) URL. The page stays active when it moves to another origin — the tab is the whole grant. Take a fresh snapshot after navigating.",
      input: {
        type: "object",
        properties: {
          page,
          url: { type: "string", description: "An http(s) URL." },
        },
        required: ["url"],
        additionalProperties: false,
      },
      policy: { default: "allow", risk: "network" },
      guards: { url: "net" },
      timeout_ms: 60_000,
    },
    {
      name: "take_screenshot",
      description:
        "Capture a PNG screenshot of an authorized page as an image attachment. full_page=true captures beyond the viewport.",
      input: {
        type: "object",
        properties: {
          page,
          full_page: { type: "boolean", description: "Capture the whole scrollable page. Default false (viewport)." },
        },
        additionalProperties: false,
      },
      policy: { default: "allow", risk: "read" },
      timeout_ms: 60_000,
    },
    {
      name: "console_messages",
      description:
        "Read the recent console messages and page errors recorded for an authorized page since it was handed over. limit is 1–200 (default 50); after=<seq> returns only entries newer than that sequence number.",
      input: {
        type: "object",
        properties: {
          page,
          limit: { type: "integer", minimum: 1, maximum: 200 },
          after: { type: "integer", minimum: 0 },
        },
        additionalProperties: false,
      },
      policy: { default: "allow", risk: "read" },
      timeout_ms: 30_000,
    },
    {
      name: "network",
      description:
        "List recent network requests of an authorized page: method, URL without its query string, status, duration and resource type. No headers or bodies are exposed. limit is 1–100 (default 30); failed_only=true returns only failed requests and 4xx/5xx responses.",
      input: {
        type: "object",
        properties: {
          page,
          limit: { type: "integer", minimum: 1, maximum: 100 },
          failed_only: { type: "boolean" },
        },
        additionalProperties: false,
      },
      policy: { default: "allow", risk: "read" },
      timeout_ms: 30_000,
    },
    {
      name: "release",
      description:
        "Hand a page back to the reader. The tab stays open and is no longer shared by any session. page may be a page id, or \"all\" to release every authorized page; omit it to use this session's current page.",
      input: {
        type: "object",
        properties: { page: { type: "string", description: "Page id, \"all\", or omitted for the only page." } },
        additionalProperties: false,
      },
      policy: { default: "allow", risk: "write" },
      timeout_ms: 30_000,
    },
    {
      name: "close",
      description:
        "Close a page a session opened with browser_open; its tab is removed. Pages the reader granted are never closed — use browser_release for those. page may be a page id or \"all\"; omitted means this session's current page.",
      input: {
        type: "object",
        properties: { page: { type: "string", description: "Page id, \"all\", or omitted for the only page." } },
        additionalProperties: false,
      },
      policy: { default: "allow", risk: "write" },
      timeout_ms: 30_000,
    },
  ],
};

export interface BrowserPluginOptions {
  /** Why a session may not hold a local Chrome page, or undefined when it may. */
  sessionBlocked?: (sessionId: string) => string | undefined;
  now?: () => number;
  idleMs?: number;
  pairingTtlMs?: number;
  requestTimeoutMs?: number;
  logger?: BrowserBridgeOptions["logger"];
}

export function createBrowserPlugin(options: BrowserPluginOptions = {}): StrataPlugin {
  let bridge: BrowserBridge | undefined;
  let sweep: ReturnType<typeof setInterval> | undefined;
  return {
    async initialize(ctx) {
      bridge = new BrowserBridge({
        dataDir: ctx.dataDir,
        logger: options.logger ?? ctx.logger,
        sessionBlocked: options.sessionBlocked,
        now: options.now,
        idleMs: options.idleMs,
        pairingTtlMs: options.pairingTtlMs,
        requestTimeoutMs: options.requestTimeoutMs,
      });
      sweep = setInterval(() => {
        try {
          bridge?.sweep();
        } catch (error) {
          ctx.logger.warn("browser grant sweep failed", error instanceof Error ? error.message : String(error));
        }
      }, 60_000);
      sweep.unref?.();
    },

    listTools() {
      return manifest.tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        input: tool.input,
      }));
    },

    async callTool(req: ToolCallRequest): Promise<ToolCallResult> {
      if (!bridge) throw new Error("browser plugin is not initialized");
      return bridge.callTool(req.tool, req.input, req.sessionId, req.signal);
    },

    async route(req, subpath) {
      if (!bridge) return undefined;
      return bridge.handleRoute(req, subpath);
    },

    async upgrade(req, subpath, context) {
      if (!bridge) return undefined;
      return bridge.upgrade(req, subpath, context);
    },

    async sessionEnded(sessionId) {
      bridge?.sessionEnded(sessionId);
    },

    async shutdown() {
      if (sweep) clearInterval(sweep);
      sweep = undefined;
      bridge?.shutdown();
      bridge = undefined;
    },
  };
}

/** Used by the manifest test: you can only describe the tools the switch serves. */
export const browserToolNames = manifest.tools.map((tool) => tool.name);
