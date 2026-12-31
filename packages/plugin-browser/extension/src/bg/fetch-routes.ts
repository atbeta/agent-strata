import { isObject } from "../../../src/protocol";
import { cdp, type TabRuntime } from "./state";

export function globToRegExp(glob: string): RegExp {
  const body = glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${body}$`);
}

/**
 * Attach to child frames as they appear. While a route is active each new one
 * starts paused, or its first requests would leave before Fetch is on there.
 */
export function autoAttachFrames(tabId: number, runtime: TabRuntime, sessionId?: string): Promise<unknown> {
  return cdp(
    tabId,
    "Target.setAutoAttach",
    { autoAttach: true, waitForDebuggerOnStart: runtime.routes.length > 0, flatten: true },
    sessionId,
  );
}

export async function syncFetchIn(tabId: number, runtime: TabRuntime, sessionId?: string): Promise<void> {
  if (runtime.routes.length === 0) {
    await cdp(tabId, "Fetch.disable", {}, sessionId).catch(() => {});
    return;
  }
  await cdp(
    tabId,
    "Fetch.enable",
    { patterns: runtime.routes.map((route) => ({ urlPattern: route.pattern, requestStage: "Request" })) },
    sessionId,
  );
}

/** Apply the tab's routes to its main session and to every cross-origin frame. */
export async function syncFetch(tabId: number, runtime: TabRuntime): Promise<void> {
  await syncFetchIn(tabId, runtime);
  if (runtime.routes.length > 0) runtime.domains.add("Fetch");
  else runtime.domains.delete("Fetch");
  await autoAttachFrames(tabId, runtime).catch(() => {});
  await Promise.all(
    [...runtime.childSessions.keys()].map(async (sessionId) => {
      // A frame can go away between the listing and the call.
      await syncFetchIn(tabId, runtime, sessionId).catch(() => {});
      await autoAttachFrames(tabId, runtime, sessionId).catch(() => {});
    }),
  );
}

export function publicRoutes(runtime: TabRuntime) {
  return runtime.routes.map((route) => ({
    id: route.id,
    url: route.pattern,
    ...(route.method ? { method: route.method } : {}),
    action: route.action,
    hits: route.hits,
    ...(route.action === "fulfill" ? { status: route.status } : {}),
    ...(route.times !== undefined ? { times: route.times } : {}),
  }));
}

/** A request matched a route's pattern: answer it, fail it, or let it through changed. */
export async function onRequestPaused(
  tabId: number,
  runtime: TabRuntime,
  data: Record<string, unknown>,
  sessionId: string | undefined,
): Promise<void> {
  const requestId = typeof data.requestId === "string" ? data.requestId : "";
  if (!requestId) return;
  const request = isObject(data.request) ? data.request : {};
  const url = typeof request.url === "string" ? request.url : "";
  const method = typeof request.method === "string" ? request.method.toUpperCase() : "GET";
  // The newest route wins, as in Playwright.
  const route = [...runtime.routes].reverse().find((entry) => entry.regex.test(url) && (!entry.method || entry.method === method));
  let resync = false;
  try {
    if (!route) {
      await cdp(tabId, "Fetch.continueRequest", { requestId }, sessionId);
      return;
    }
    route.hits += 1;
    if (route.times !== undefined && route.hits >= route.times) {
      runtime.routes = runtime.routes.filter((entry) => entry !== route);
      resync = true;
    }
    if (route.action === "abort") {
      await cdp(tabId, "Fetch.failRequest", { requestId, errorReason: route.errorReason ?? "Failed" }, sessionId);
    } else if (route.action === "fulfill") {
      await cdp(
        tabId,
        "Fetch.fulfillRequest",
        {
          requestId,
          responseCode: route.status,
          responseHeaders: route.headers,
          ...(route.body !== undefined ? { body: route.body } : {}),
        },
        sessionId,
      );
    } else {
      const original = isObject(request.headers) ? (request.headers as Record<string, unknown>) : {};
      const merged = new Map<string, { name: string; value: string }>();
      for (const [name, value] of Object.entries(original)) {
        if (typeof value === "string") merged.set(name.toLowerCase(), { name, value });
      }
      for (const [name, value] of Object.entries(route.requestHeaders ?? {})) merged.set(name.toLowerCase(), { name, value });
      await cdp(tabId, "Fetch.continueRequest", { requestId, headers: [...merged.values()] }, sessionId);
    }
  } catch {
    await cdp(tabId, "Fetch.continueRequest", { requestId }, sessionId).catch(() => {});
  } finally {
    // Re-sync Fetch only after this paused request is answered; Fetch.disable
    // racing with fulfill/fail would cancel the mock and let the request through.
    if (resync) void syncFetch(tabId, runtime).catch(() => {});
  }
}

/** Base64 of a UTF-8 string, for Fetch.fulfillRequest. */
export function base64Utf8(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}
