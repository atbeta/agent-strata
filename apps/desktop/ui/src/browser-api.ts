// The browser plugin's management surface.
//
// Pairing, tabs, grants and the reader's revoke actions all live behind the
// plugin's own routes, so the settings page and the browser tools are reading
// and changing the same state.

import { apiFetch } from "./api";
import { ServiceError } from "./errors";
import { inDesktopShell } from "./shell";

const PLUGIN = "browser";

export interface BrowserClient {
  id: string;
  extensionId: string;
  extensionVersion?: string;
  pairedAt: number;
  lastSeenAt?: number;
  connected: boolean;
}

export interface BrowserTab {
  clientId: string;
  tabId: number;
  title: string;
  url: string;
  windowId?: number;
  page?: string;
}

export interface BrowserGrant {
  id: string;
  tabId: number;
  clientId: string;
  origin: string;
  url: string;
  title: string;
  status: "active" | "paused" | "blocked";
  reason?: string;
  createdBy: "user" | "agent" | "shared";
  createdAt: number;
  lastUsedAt: number;
}

export type BrowserAccessMode = "strict" | "shared";

export interface BrowserState {
  paired: boolean;
  connected: boolean;
  accessMode: BrowserAccessMode;
  pairingCode: { code: string; expiresAt: number } | null;
  clients: BrowserClient[];
  tabs: BrowserTab[];
  grants: BrowserGrant[];
}

async function responseError(res: Response): Promise<Error> {
  const body = (await res.json().catch(() => null)) as { error?: unknown } | null;
  return ServiceError.http(res.status, typeof body?.error === "string" ? body.error : undefined);
}

export async function readBrowserState(): Promise<BrowserState> {
  const res = await apiFetch(`/plugins/${PLUGIN}/state`, { cache: "no-store" });
  if (!res.ok) throw await responseError(res);
  const body = (await res.json().catch(() => null)) as Partial<BrowserState> | null;
  return {
    paired: body?.paired === true,
    connected: body?.connected === true,
    accessMode: body?.accessMode === "shared" ? "shared" : "strict",
    pairingCode: body?.pairingCode ?? null,
    clients: Array.isArray(body?.clients) ? body.clients : [],
    tabs: Array.isArray(body?.tabs) ? body.tabs : [],
    grants: Array.isArray(body?.grants) ? body.grants : [],
  };
}

export async function setBrowserAccessMode(mode: BrowserAccessMode): Promise<BrowserAccessMode> {
  const res = await apiFetch(`/plugins/${PLUGIN}/access-mode`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ mode }),
  });
  if (!res.ok) throw await responseError(res);
  const body = (await res.json()) as { mode?: unknown };
  return body.mode === "shared" ? "shared" : "strict";
}

export async function createPairingCode(): Promise<{ code: string; expiresAt: number }> {
  const res = await apiFetch(`/plugins/${PLUGIN}/pairing-code`, { method: "POST" });
  if (!res.ok) throw await responseError(res);
  const body = (await res.json()) as { code: string; expiresAt: number };
  return body;
}

export async function cancelPairingCode(): Promise<void> {
  const res = await apiFetch(`/plugins/${PLUGIN}/pairing-code`, { method: "DELETE" });
  if (!res.ok) throw await responseError(res);
}

export interface NewGrant {
  clientId: string;
  tabId: number;
}

export async function createBrowserGrant(grant: NewGrant): Promise<BrowserGrant> {
  const res = await apiFetch(`/plugins/${PLUGIN}/grants`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(grant),
  });
  if (!res.ok) throw await responseError(res);
  return ((await res.json()) as { grant: BrowserGrant }).grant;
}

export async function updateBrowserGrant(
  id: string,
  change: { retry?: boolean },
): Promise<BrowserGrant> {
  const res = await apiFetch(`/plugins/${PLUGIN}/grants/${encodeURIComponent(id)}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(change),
  });
  if (!res.ok) throw await responseError(res);
  return ((await res.json()) as { grant: BrowserGrant }).grant;
}

export async function revokeBrowserGrant(id: string): Promise<void> {
  const res = await apiFetch(`/plugins/${PLUGIN}/grants/${encodeURIComponent(id)}`, { method: "DELETE" });
  if (!res.ok) throw await responseError(res);
}

export async function stopAllBrowser(): Promise<void> {
  const res = await apiFetch(`/plugins/${PLUGIN}/stop-all`, { method: "POST" });
  if (!res.ok) throw await responseError(res);
}

export async function revokeBrowserClient(id: string): Promise<void> {
  const res = await apiFetch(`/plugins/${PLUGIN}/clients/${encodeURIComponent(id)}`, { method: "DELETE" });
  if (!res.ok) throw await responseError(res);
}

/**
 * The extension bundled with the desktop app, materialised in the app's data
 * directory for chrome://extensions → Load unpacked.
 *
 * Errors propagate: a folder that could not be prepared must not look like
 * one that is still being prepared.
 */
export async function chromeExtensionFolder(): Promise<string | undefined> {
  if (!inDesktopShell()) return undefined;
  const { invoke } = await import("@tauri-apps/api/core");
  return await invoke<string>("chrome_extension_folder");
}

export async function openChromeExtensionFolder(): Promise<string | undefined> {
  if (!inDesktopShell()) return undefined;
  const { invoke } = await import("@tauri-apps/api/core");
  return await invoke<string>("open_chrome_extension_folder");
}

/**
 * Filled in after the Chrome Web Store item is approved. Until then the
 * settings page shows only the bundled internal install guide.
 */
export const CHROME_EXTENSION_STORE_URL = "";
