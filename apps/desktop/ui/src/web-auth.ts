/**
 * The browser session in front of a web-mode service.
 *
 * The desktop shell never comes through here: it holds a capability token and
 * talks to loopback. A browser on the deployed UI asks the service whether a
 * password is required, and the cookie from a successful login is what later
 * requests carry. The cookie is HttpOnly, so this module never sees it.
 */

type Phase = "ok" | "denied" | "limited" | "offline";

const listeners = new Set<() => void>();

/** The API answered 401 because the password session is gone. */
export function noteWebLock(): void {
  for (const listener of listeners) listener();
}

export function onWebLock(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export async function webSession(): Promise<{ required: boolean; ok: boolean }> {
  try {
    const res = await fetch("/api/auth/session");
    if (!res.ok) return { required: false, ok: true };
    const body = (await res.json()) as { required?: unknown; ok?: unknown };
    return { required: body.required === true, ok: body.ok === true };
  } catch {
    // The service is not up yet. The startup screen already explains that;
    // a login form on top of it would hide the explanation.
    return { required: false, ok: true };
  }
}

export async function loginWeb(password: string): Promise<Phase> {
  try {
    const res = await fetch("/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password }),
    });
    if (res.ok) return "ok";
    if (res.status === 429) return "limited";
    return "denied";
  } catch {
    return "offline";
  }
}

export async function logoutWeb(): Promise<void> {
  try {
    await fetch("/api/auth/logout", { method: "POST" });
  } catch {
    // The cookie clear is the point. A service that did not answer still
    // leaves the page, and the next request will ask again.
  }
  noteWebLock();
}
