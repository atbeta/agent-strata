// Who this session started with sessions_create, and who started it.
//
// The plugin's `links` resource is the authority on the relation and nothing
// else. Titles and states move on their own, and the rows this page already
// follows for every session are where they are fresh; a resource that copied
// them would show a session as idle while it ran.

import { t } from "./i18n";
import type { SessionRowSummary } from "./pane-stage";
import { displayTitle } from "./session-title";

export interface SessionLinks {
  created: { session_id: string; title?: string }[];
  created_by?: { session_id: string };
  contacted?: { session_id: string }[];
  contacted_by?: { session_id: string }[];
}

export interface LinkedSession {
  id: string;
  title: string;
  /** the page's row for it, when it holds one — the status dot comes from here */
  row?: SessionRowSummary;
}

function parseIdList(raw: unknown): { session_id: string }[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((entry) => {
    const item = entry as { session_id?: unknown };
    return typeof item?.session_id === "string" ? [{ session_id: item.session_id }] : [];
  });
}

/** The resource's body, read defensively: a plugin answer is data, not a promise. */
export function parseLinks(body: unknown): SessionLinks {
  const raw = (body ?? {}) as {
    created?: unknown;
    created_by?: unknown;
    contacted?: unknown;
    contacted_by?: unknown;
  };
  const created = Array.isArray(raw.created)
    ? raw.created.flatMap((entry) => {
        const item = entry as { session_id?: unknown; title?: unknown };
        if (typeof item?.session_id !== "string") return [];
        return [{ session_id: item.session_id, ...(typeof item.title === "string" ? { title: item.title } : {}) }];
      })
    : [];
  const by = raw.created_by as { session_id?: unknown } | undefined;
  const contacted = parseIdList(raw.contacted);
  const contactedBy = parseIdList(raw.contacted_by);
  return {
    created,
    ...(typeof by?.session_id === "string" ? { created_by: { session_id: by.session_id } } : {}),
    ...(contacted.length > 0 ? { contacted } : {}),
    ...(contactedBy.length > 0 ? { contacted_by: contactedBy } : {}),
  };
}

export function linkedSessions(
  links: SessionLinks | undefined,
  sessions: readonly SessionRowSummary[],
): {
  created: LinkedSession[];
  createdBy?: LinkedSession;
  peers?: LinkedSession[];
} {
  if (!links) return { created: [] };
  const rows = new Map(sessions.map((row) => [row.summary.session_id, row] as const));
  const linked = (id: string, fallback?: string): LinkedSession => {
    const row = rows.get(id);
    const title =
      displayTitle(row?.title || row?.summary.title) ?? displayTitle(fallback) ?? t("session.untitled");
    return { id, title, ...(row ? { row } : {}) };
  };
  const ids = new Set([...(links.contacted ?? []), ...(links.contacted_by ?? [])].map((entry) => entry.session_id));
  for (const entry of links.created) ids.delete(entry.session_id);
  if (links.created_by) ids.delete(links.created_by.session_id);
  const peers = Array.from(ids, (id) => linked(id, id));
  return {
    created: links.created.map((entry) => linked(entry.session_id, entry.title)),
    ...(links.created_by ? { createdBy: linked(links.created_by.session_id) } : {}),
    ...(peers.length ? { peers } : {}),
  };
}
