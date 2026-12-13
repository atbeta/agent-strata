import { settingsPath } from "./settings-sections";

export type Route =
  | { name: "fleet" }
  | { name: "automations"; id?: string; create?: boolean; session?: string }
  | { name: "session"; id: string }
  | { name: "compare"; a: string; b: string }
  | { name: "settings"; section?: string; plugin?: string; skill?: string };

/**
 * The session a screen came from, as the href that goes back to it.
 *
 * Settings is reached from wherever the reader was, and it has no session of
 * its own — so the way back has to name one. A session that has since been
 * deleted is not a way back: the link is withheld rather than opening an
 * empty transcript.
 */
export function sessionBackHref(
  id: string | undefined,
  exists: (id: string) => boolean,
): string | undefined {
  if (!id || !exists(id)) return undefined;
  return `/session/${encodeURIComponent(id)}`;
}

/** Two reads of the address that name the same screen. */
export function sameRoute(a: Route, b: Route): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

export function parseHash(): Route {
  const h = location.hash.slice(1);
  const s = h.match(/^\/session\/(.+)$/);
  if (s) return { name: "session", id: decodeURIComponent(s[1]!) };
  const automationPath = h.split("?", 1)[0];
  const automationQuery = new URLSearchParams(h.includes("?") ? h.slice(h.indexOf("?") + 1) : "");
  if (automationPath === "/automations") {
    const session = automationQuery.get("session");
    return {
      name: "automations",
      create: automationQuery.get("create") === "1" || undefined,
      session: session || undefined,
    };
  }
  const automation = automationPath.match(/^\/automations\/([^/]+)$/);
  if (automation) return { name: "automations", id: decodeURIComponent(automation[1]!) };
  const c = h.match(/^\/compare\/([^/]+)\/(.+)$/);
  if (c) return { name: "compare", a: decodeURIComponent(c[1]!), b: decodeURIComponent(c[2]!) };
  const settings = settingsPath(h);
  if (settings) {
    return { name: "settings", section: settings.section, plugin: settings.plugin, skill: settings.skill };
  }
  return { name: "fleet" };
}
