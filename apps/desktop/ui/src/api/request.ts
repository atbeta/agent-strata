import { ServiceError } from "../errors";
import { inDesktopShell } from "../shell";
import { noteWebLock } from "../web-auth";

/**
 * Where the sidecar is, for the packaged webview that has no Vite proxy.
 *
 * This used to be a constant. The shell honours `STRATA_PORT`, though, and a
 * constant meant the service moved and the page did not follow — an app that
 * could not reach its own backend. The shell knows the real port, so it is
 * asked once at load; the default is what every build used before, so a page
 * that starts before the answer arrives still reaches the usual port.
 */
let desktopService = "http://127.0.0.1:7700";

/**
 * Ask the shell where its service is, retrying until it answers.
 *
 * The shell answers this from state it manages in `setup`, so a page that asks
 * before that state exists gets an error. Caching the failure left the page on
 * the default port for the rest of the run — and once the window is shown
 * before the sidecars are up, that race is the common case rather than a
 * rarity. Only a real answer is kept.
 */
let desktopServiceRead: Promise<void> | undefined;

export function serviceUrlSettled(): Promise<void> {
  if (!inDesktopShell()) return Promise.resolve();
  desktopServiceRead ??= (async () => {
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      const url = await invoke<string>("service_url");
      if (url) desktopService = url.replace(/\/+$/, "");
      else desktopServiceRead = undefined;
    } catch {
      desktopServiceRead = undefined;
    }
  })();
  return desktopServiceRead;
}

export const serviceUrl = () => desktopService;

export const api = (p: string) => (inDesktopShell() ? `${desktopService}${p}` : `/api${p}`);

/**
 * The capability token the service expects, when there is one.
 *
 * The desktop shell generates one per launch and the service asks for it on
 * everything but the health check. A browser tab has no way to read it — the
 * dev proxy adds the header itself — so the read is a no-op there.
 *
 * It is read once and kept: the token does not change while the app is open,
 * and a page that asked again would only pay for the same answer twice.
 *
 * Only a successful read is kept. The shell answers `api_token` from state it
 * manages in `setup`, and a page that asks before that state exists gets an
 * error — caching that as "this build has no token" left every later request
 * unauthenticated, which the service refuses. A failed read is retried on the
 * next call instead.
 */
let tokenRead: Promise<string> | undefined;

export function apiToken(): Promise<string> {
  if (!inDesktopShell()) return Promise.resolve("");
  tokenRead ??= (async () => {
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      const token = (await invoke<string>("api_token")) ?? "";
      // A shell that answered with nothing has nothing to give, now or later.
      // A shell that answered with a token is worth remembering.
      if (!token) tokenRead = undefined;
      return token;
    } catch {
      // The shell may not have finished starting the sidecars the token comes
      // from. Drop the memo so the next request asks again.
      tokenRead = undefined;
      return "";
    }
  })();
  return tokenRead;
}

/** The request with the token folded in, when the service expects one. */
export async function withAuth(init?: RequestInit): Promise<RequestInit> {
  const token = await apiToken();
  if (!token) return init ?? {};
  const headers = new Headers(init?.headers);
  headers.set("authorization", `Bearer ${token}`);
  return { ...init, headers };
}

/**
 * The one way this page talks to the service.
 *
 * Every request goes through here, so the token cannot be left off one of
 * them by accident: a page that half works is worse than one that does not.
 */
export async function apiFetch(p: string, init?: RequestInit): Promise<Response> {
  // The address has to be right before the first byte goes out: the shell may
  // be listening on a port of its own choosing, and the default is only a
  // placeholder until it answers.
  if (inDesktopShell()) await serviceUrlSettled();
  const res = await fetch(api(p), await withAuth(init));
  // A web-mode password session expires under the page. The gate is the
  // thing that can ask again; the call site only knows the request failed.
  if (!inDesktopShell() && res.status === 401) {
    void res
      .clone()
      .json()
      .then((body: { error?: string }) => {
        if (body?.error === "login") noteWebLock();
      })
      .catch(() => {});
  }
  return res;
}

/**
 * The address of a stream, with the token the service expects.
 *
 * An EventSource cannot carry a header — that is the browser's rule, not
 * ours — so the token rides in the query. The address is only known once the
 * shell has handed the token over, which is why this is a promise.
 */
export async function streamUrl(p: string): Promise<string> {
  return streamUrlFor(p);
}

/**
 * A stream address with the token in the query, for a path that already has
 * one.
 *
 * `?session=…` is how a plugin's stream is scoped, and the token has to join
 * it rather than replace it. Building the URL by hand in the panel would be
 * the second way to attach a token, which is exactly how one gets left off.
 */
export async function streamUrlFor(p: string): Promise<string> {
  // The address first, for the same reason `apiFetch` waits for it: the
  // stream is built from it, and a socket opened against the placeholder port
  // fails silently and stays failed.
  if (inDesktopShell()) await serviceUrlSettled();
  const token = await apiToken();
  const url = new URL(api(p), location.origin);
  if (token) url.searchParams.set("token", token);
  return url.toString();
}

export async function getJson<T>(p: string, init?: RequestInit): Promise<T> {
  const res = await apiFetch(p, init);
  if (!res.ok) throw ServiceError.http(res.status);
  return (await res.json()) as T;
}

export async function getPluginJson<T>(p: string, fallback: T, init?: RequestInit): Promise<T> {
  const res = await apiFetch(p, init);
  // Collection routes on an optional plugin mean "no contribution" when the
  // plugin itself is absent. Keeping that answer out of a Solid resource's
  // error channel stops an optional pane from unmounting the session page.
  if (res.status === 404) return fallback;
  if (!res.ok) throw ServiceError.http(res.status);
  return (await res.json()) as T;
}

/**
 * How long a first read waits for the sidecar before giving up.
 *
 * The startup screen owns this wait now; the resource should not turn a slow
 * launch into a red error a few seconds before the service would have answered.
 * Keeping the two numbers together means the screen and the reads it waits on
 * cannot disagree about how long "still starting" lasts.
 */
export const SERVICE_BOOT_MS = 30_000;

/**
 * The first read races the service, which is spawned beside the window and is
 * not listened for before the page paints. A connection failure is that race;
 * an HTTP error is the service already answering, and waiting would only hide it.
 */
export async function getJsonWhenUp<T>(path: string): Promise<T> {
  if (!inDesktopShell()) return getJson(path);
  const deadline = Date.now() + SERVICE_BOOT_MS;
  for (;;) {
    try {
      return await getJson<T>(path);
    } catch (err) {
      if (!(err instanceof TypeError) || Date.now() >= deadline) throw err;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
}

export async function throwOnError(res: Response): Promise<void> {
  if (res.ok) return;
  const body = (await res.json().catch(() => ({}))) as { error?: string; code?: string };
  throw ServiceError.http(res.status, body?.error, body?.code);
}
