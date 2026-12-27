// The wire contract between the browser plugin (the bridge) and the Strata
// Chrome extension.
//
// This module is deliberately free of Node and Chrome APIs: the service
// imports it, the extension bundles it, and the tests read the same types.
// One protocol, one definition — a field renamed on one side only becomes a
// compile error instead of a silent "the browser does nothing".
//
// Transport: one WebSocket on the service's existing port, upgraded under
// `/plugins/browser/bridge`. The service admits this subpath without its API
// token (the manifest opts it out); the plugin verifies the peer, Origin and
// the pairing credential itself.

/** The only protocol version this build speaks. Negotiated in `hello`/`welcome`. */
export const BROWSER_PROTOCOL = 1;

/** WebSocket subpath under `/plugins/browser`. Also named in the manifest. */
export const BRIDGE_PATH = "/bridge";

/** The desktop service's fixed port; the extension popup can edit the address. */
export const BRIDGE_DEFAULT_ADDRESS = "127.0.0.1:7700";

/** No frame may be longer than this many characters. */
export const MAX_FRAME_CHARS = 8 * 1024 * 1024;

/** A pairing code lives five minutes and can be spent once. */
export const PAIRING_CODE_TTL_MS = 5 * 60_000;
export const PAIRING_CODE_LENGTH = 8;
/** Unambiguous capitals and digits, Crockford-style (no I, L, O, U, 0, 1). */
export const PAIRING_ALPHABET = "ABCDEFGHJKMNPQRSTVWXYZ23456789";

/** Uppercase, drop the separators a person types, and check A-Z0-9 length. */
export function normalizePairingCode(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.toUpperCase().replace(/[\s-]+/g, "");
  return /^[A-Z0-9]{8}$/.test(text) ? text : undefined;
}

export function displayPairingCode(code: string): string {
  return `${code.slice(0, 4)}-${code.slice(4, 8)}`;
}

export type GrantStatus = "active" | "paused" | "blocked";

/**
 * How much Chrome the paired extension offers the agent.
 *
 * `strict` is handoff-only: a tab is usable once the reader hands it over.
 * `shared` treats every ordinary http(s) tab as available, without a
 * per-tab handoff; the reader still stops everything with one action.
 */
export type BrowserAccessMode = "strict" | "shared";

/** What the extension reports about a normal tab the reader may hand over. */
export interface TabInfo {
  tabId: number;
  title: string;
  url: string;
  windowId?: number;
}

/**
 * A grant as the extension sees it.
 *
 * The extension mirrors this to enforce its own copy of the rules: it will
 * not execute a command for a tab it has no active grant for, or for an
 * origin `origin` does not name. The bridge remains authoritative; this is
 * the local half of "the extension stops even when the desktop is silent".
 */
export interface WireGrant {
  id: string;
  tabId: number;
  origin: string;
  url: string;
  title: string;
  status: GrantStatus;
  reason?: string;
  createdBy: "user" | "agent" | "shared";
  createdAt: number;
  lastUsedAt: number;
}

export interface BridgeError {
  code: string;
  message: string;
}

/** The first frame on a new socket, sent by the extension. */
export interface HelloFrame {
  t: "hello";
  protocol: number;
  extensionVersion: string;
  /** Random id for this extension install/profile; keys tab ownership. */
  clientId: string;
  /**
   * Random id for this Chrome browser run (session storage, so a service
   * worker restart keeps it and a browser restart changes it). The bridge
   * only restores saved grants when this matches — tab ids from a previous
   * Chrome run cannot be trusted.
   */
  browserSessionId?: string;
  token?: string;
  code?: string;
  /**
   * Timestamps of actions the reader took in Chrome that the bridge may not
   * have heard about (an all-stop, a stopped page). Grants created at or
   * before them are void, even if this is a reconnect.
   */
  stoppedAt?: number;
  stoppedTabs?: Record<string, number>;
}

export interface WelcomeFrame {
  t: "welcome";
  protocol: number;
  name: string;
  /** Present when the connection was authenticated with a pairing code. */
  token?: string;
  clientId: string;
}

export interface RejectFrame {
  t: "reject";
  code: string;
  message: string;
}

export interface StateFrame {
  t: "state";
  grants: WireGrant[];
  /** The bridge's current authorization mode for this extension. */
  mode: BrowserAccessMode;
  /** Exact origins whose writes require a one-use approval credential. */
  protectedOrigins?: string[];
}

export interface RequestFrame {
  t: "req";
  id: string;
  method: string;
  params?: unknown;
}

export interface ResponseFrame {
  t: "res";
  id: string;
  ok: boolean;
  value?: unknown;
  error?: BridgeError;
}

export type ExtensionEvent =
  | { type: "tabs"; tabs: TabInfo[] }
  | { type: "navigated"; tabId: number; url: string; title?: string; errorPage?: boolean }
  | { type: "closed"; tabId: number }
  /** An action on a granted page made that page open another tab (1.5+). */
  | { type: "opened"; tabId: number; openerTabId: number; url: string }
  | { type: "detached"; tabId: number; reason: string; code?: string }
  | { type: "attach-failed"; tabId: number; reason: string }
  | { type: "cancel"; id: string };

export interface EventFrame {
  t: "event";
  event: ExtensionEvent;
}

export type BridgeFrame =
  | HelloFrame
  | WelcomeFrame
  | RejectFrame
  | StateFrame
  | RequestFrame
  | ResponseFrame
  | EventFrame;

/** The request methods the extension serves for the bridge. */
export type PageMethod =
  | "page.frames"
  | "page.activate"
  | "page.set_files"
  | "page.drop_files"
  | "page.fill_form"
  | "page.text_events"
  | "page.snapshot"
  | "page.text"
  | "page.evaluate"
  | "page.wait"
  | "page.wait_response"
  | "page.doctor"
  | "page.approve"
  | "page.emulate"
  | "page.downloads"
  | "page.paste_secret"
  | "page.handoff"
  | "page.click"
  | "page.hover"
  | "page.drag"
  | "page.fill"
  | "page.insert_html"
  | "page.press"
  | "page.scroll"
  | "page.open"
  | "page.navigate"
  | "page.screenshot"
  | "page.console"
  | "page.network"
  | "page.network.request"
  | "page.resize"
  | "page.route"
  | "page.unroute"
  | "page.routes"
  | "page.trace.start"
  | "page.trace.stop"
  | "page.pdf"
  | "page.stream.read"
  | "page.stream.close"
  | "page.release"
  | "page.close";

/**
 * Parse a snapshot element reference (`e3` for the top document, or `f2:e12`
 * for an element inside a child frame). Returns undefined for invalid syntax.
 */
export function parseElementRef(value: unknown): { ref: string; frameAlias?: string } | undefined {
  if (typeof value !== "string") return undefined;
  const match = /^(?:(f\d{1,4}):)?(e\d{1,5})$/.exec(value);
  if (!match) return undefined;
  return match[1] ? { ref: value, frameAlias: match[1] } : { ref: value };
}

/** The request methods the extension asks of the bridge. */
export type UiMethod = "grant.create" | "grant.revoke" | "grant.stop-all" | "tabs.list";

export function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function textIn(value: unknown, fallback = "", max = 4000): string {
  if (typeof value !== "string") return fallback;
  return value.length > max ? value.slice(0, max) : value;
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Parse one frame, returning undefined for anything that is not ours. */
export function parseFrame(raw: string): BridgeFrame | undefined {
  if (raw.length > MAX_FRAME_CHARS) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!isObject(value) || typeof value.t !== "string") return undefined;
  return value as unknown as BridgeFrame;
}

/** `http:`/`https:` only, no embedded credentials — the only URLs we grant. */
export function isHttpUrl(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    const url = new URL(value);
    return (url.protocol === "http:" || url.protocol === "https:") && !url.username && !url.password;
  } catch {
    return false;
  }
}

export function originOf(url: string): string | undefined {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
    return parsed.origin;
  } catch {
    return undefined;
  }
}

/**
 * The URL as it may appear in a report: origin and path only.
 *
 * Query strings and fragments routinely carry tokens and email addresses;
 * network diagnostics do not need them, so they are dropped before the data
 * leaves the extension.
 */
export function redactUrl(raw: string): string {
  try {
    const url = new URL(raw);
    return `${url.origin}${url.pathname}`;
  } catch {
    return "";
  }
}
