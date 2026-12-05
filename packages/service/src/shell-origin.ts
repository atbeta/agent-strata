// The service drives agents and reads files on this machine, so it is not
// reachable from any page the user happens to visit: only the desktop shell's
// origins get CORS. The last two are the Vite port in
// apps/desktop/src-tauri/tauri.conf.json: the page under `tauri dev`, and the
// origin a browser on the dev server sends through its `/api` proxy.
const SHELL_ORIGINS: ReadonlySet<string> = new Set([
  "http://tauri.localhost",
  "https://tauri.localhost",
  "tauri://localhost",
  "http://localhost:5178",
  "http://127.0.0.1:5178",
]);

/** A Host naming anything else is a DNS-rebound page, not this machine's shell. */
export function isLoopbackHost(host: string | null): boolean {
  return host !== null && /^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host);
}

export function shellCors(origin: string | null): Record<string, string> {
  return origin !== null && SHELL_ORIGINS.has(origin)
    ? { "access-control-allow-origin": origin, vary: "origin" }
    : {};
}

/**
 * A page on another site can make the browser send a request it cannot read
 * (an image, a no-cors fetch). It still should not reach the backend.
 */
export function fromAnotherSite(origin: string | null, fetchSite: string | null): boolean {
  if (origin !== null && SHELL_ORIGINS.has(origin)) return false;
  return origin !== null || (fetchSite !== null && fetchSite !== "same-origin" && fetchSite !== "none");
}

/**
 * Web mode is a deliberate second door.
 *
 * The desktop door requires a loopback Host, because the process only listens
 * there and any other Host is a DNS rebound. A web deployment listens where
 * the operator said, often behind a proxy that forwards the public Host, so
 * that check would refuse the page it just served. The replacement is: the
 * Host is loopback or on the allowlist (an empty allowlist means the proxy's
 * Host is trusted), and the page is this origin. A page on another port of
 * the same name is `same-site`, not `same-origin`, and is still refused.
 * Ports are not compared: the proxy terminates TLS, so the browser's origin
 * is https on 443 while the service sees http on 80.
 */
export interface WebReach {
  hosts: readonly string[];
}

/** A browser request strata must refuse: a rebound Host, or another site's page. */
export function refused(req: Request, web?: WebReach): boolean {
  if (!web) {
    return (
      !isLoopbackHost(req.headers.get("host")) ||
      fromAnotherSite(req.headers.get("origin"), req.headers.get("sec-fetch-site"))
    );
  }
  if (!webHostOk(req.headers.get("host"), web.hosts)) return true;
  return webCrossSite(req);
}

function webHostOk(host: string | null, allow: readonly string[]): boolean {
  if (!host) return false;
  if (isLoopbackHost(host)) return true;
  if (allow.length === 0) return true;
  const name = hostnameOf(host);
  return allow.some((item) => hostnameOf(item) === name);
}

function webCrossSite(req: Request): boolean {
  const origin = req.headers.get("origin");
  const site = req.headers.get("sec-fetch-site");
  if (origin !== null && SHELL_ORIGINS.has(origin)) return false;
  if (site === "cross-site" || site === "same-site") return true;
  if (origin === "null") return true;
  if (origin) {
    const host = req.headers.get("host");
    if (!host) return true;
    try {
      return hostnameOf(new URL(origin).host) !== hostnameOf(host);
    } catch {
      return true;
    }
  }
  return false;
}

/** Host or origin host, without a port and without the brackets of an IPv6 literal. */
export function hostnameOf(host: string): string {
  const trimmed = host.trim().toLowerCase();
  if (trimmed.startsWith("[")) {
    const end = trimmed.indexOf("]");
    return end === -1 ? trimmed : trimmed.slice(1, end);
  }
  const colon = trimmed.lastIndexOf(":");
  if (colon > -1 && /^\d+$/.test(trimmed.slice(colon + 1))) return trimmed.slice(0, colon);
  return trimmed;
}
