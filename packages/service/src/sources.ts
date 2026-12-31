import type { SessionSource } from "@agent-strata/api";
import { isEmbeddedOrigin } from "./connections";

export type { SessionSource };

/** How many colours the UI has for servers; past that they repeat. */
export const SOURCE_COLORS = 5;

const OPENCODE = "opencode:";

function hostOf(baseUrl: string): string {
  try {
    return new URL(baseUrl).hostname;
  } catch {
    return baseUrl;
  }
}

/**
 * `recorded` lists origins in the order the store first held a session from
 * each; `live` the origins of the connections up now, in connection order.
 *
 * A server's colour is its place in that order, so it is settled when its
 * first session lands and a newcomer takes the next one rather than moving
 * anyone else's. A server connected without a session yet is placed after
 * every recorded one, which is the place its first session will give it.
 */
export function sourceTable(opts: {
  recorded: readonly string[];
  live: readonly string[];
  names?: ReadonlyMap<string, string>;
}): (origin: string | null | undefined) => SessionSource | undefined {
  const liveSet = new Set(opts.live);
  const localUp = opts.live.some((origin) => isEmbeddedOrigin(origin));
  const servers: string[] = [];
  for (const origin of [...opts.recorded, ...opts.live]) {
    if (!origin.startsWith(OPENCODE) || isEmbeddedOrigin(origin) || servers.includes(origin)) continue;
    servers.push(origin);
  }
  const color = new Map(servers.map((origin, index) => [origin, index % SOURCE_COLORS]));
  return (origin) => {
    if (!origin) return undefined;
    if (isEmbeddedOrigin(origin)) return { local: true, name: "", connected: localUp };
    const index = color.get(origin);
    if (index === undefined) return undefined;
    const baseUrl = origin.slice(OPENCODE.length);
    return {
      color: index,
      name: opts.names?.get(origin) || hostOf(baseUrl),
      connected: liveSet.has(origin),
    };
  };
}

/**
 * Servers whose sessions the list leaves out: recorded, but neither connected
 * nor remembered — the reader disconnected them. Their events stay in the
 * store, and adding the server again brings the sessions back. A remembered
 * server that is only unreachable keeps its sessions on show, dimmed; the
 * local engine and sessions with no recorded origin are never left out.
 */
export function forgottenOrigins(opts: {
  recorded: readonly string[];
  live: readonly string[];
  remembered: readonly string[];
}): string[] {
  const kept = new Set([...opts.live, ...opts.remembered]);
  return opts.recorded.filter(
    (origin) => origin.startsWith(OPENCODE) && !isEmbeddedOrigin(origin) && !kept.has(origin),
  );
}
