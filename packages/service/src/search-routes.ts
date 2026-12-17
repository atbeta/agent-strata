import type { SessionSearchKind, Store } from "@agent-strata/store";

const KINDS = new Set<SessionSearchKind>(["all", "title", "message", "tool"]);

export async function searchRoute(
  req: Request,
  path: string,
  deps: {
    store: Store;
    hiddenOrigins(): string[];
    syncing(): boolean;
  },
): Promise<Response | undefined> {
  if (path !== "/search" || req.method !== "GET") return undefined;
  const url = new URL(req.url);
  const number = (name: string, fallback: number): number | null => {
    const raw = url.searchParams.get(name);
    if (raw === null || raw === "") return fallback;
    if (!/^\d+$/.test(raw)) return null;
    const value = Number(raw);
    return Number.isSafeInteger(value) ? value : null;
  };
  const requestedLimit = number("limit", 20);
  const offset = number("offset", 0);
  if (requestedLimit === null || offset === null || requestedLimit < 1) {
    return Response.json({ error: "invalid query" }, { status: 400 });
  }
  const limit = Math.min(requestedLimit, 50);
  const rawKind = url.searchParams.get("kind") ?? "all";
  if (!KINDS.has(rawKind as SessionSearchKind)) {
    return Response.json({ error: "invalid kind" }, { status: 400 });
  }
  const result = await deps.store.searchSessionsAsync(url.searchParams.get("q") ?? "", {
    workspace: url.searchParams.get("workspace") || undefined,
    kind: rawKind as SessionSearchKind,
    includeArchived: url.searchParams.get("archived") === "1",
    exceptOrigins: deps.hiddenOrigins(),
    limit,
    offset,
    signal: req.signal,
  });
  return Response.json({
    ...result,
    partial: deps.store.reindexing(),
    syncing: deps.syncing(),
  });
}
