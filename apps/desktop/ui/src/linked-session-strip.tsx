import { createMemo, createResource, createSignal, For, Show } from "solid-js";
import { SessionStatusMark } from "@/components/ui/session-status";
import { apiFetch } from "./api";
import { t, tn } from "./i18n";
import { Icon } from "./icons";
import { linkedSessions, parseLinks, type LinkedSession, type SessionLinks } from "./linked-sessions";
import type { SessionRowSummary } from "./pane-stage";
import { runningPlugins } from "./plugin-registry";
import { settled } from "./resource";
import { sessionStatus } from "./session-status";

const PEER_PREVIEW = 3;
const [changes, setChanges] = createSignal(0);

/**
 * The service said a session's relations moved (`sessions.links.changed` on
 * the stream every session view already reads). Rare enough that every open
 * strip simply reads again.
 */
export function noteLinksChanged(): void {
  setChanges((n) => n + 1);
}

async function readLinks(sessionId: string): Promise<SessionLinks> {
  const res = await apiFetch(`/plugins/sessions/resources/links?session=${encodeURIComponent(sessionId)}`);
  if (!res.ok) return { created: [] };
  return parseLinks(await res.json().catch(() => undefined));
}

function LinkedSessionLink(props: { session: LinkedSession }) {
  return (
    <a
      href={`#/session/${encodeURIComponent(props.session.id)}`}
      aria-label={t("linked.open", { title: props.session.title })}
      title={`${props.session.title} · ${props.session.id}`}
      class="inline-flex min-w-0 max-w-[16rem] items-center gap-1.5 rounded-sm text-foreground/90 underline-offset-2 hover:text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      <Show when={props.session.row}>{(row) => <SessionStatusMark status={sessionStatus(row())} />}</Show>
      <span class="truncate">{props.session.title}</span>
    </a>
  );
}

/**
 * The sessions this one started with sessions_create, and the one that
 * started it, under the header.
 *
 * Links, not a jump: the reader stays where they are and opens the other
 * session when they choose to. A created session is an ordinary root, so it
 * also sits in the sidebar; this strip is how the two find each other.
 */
export function LinkedSessionStrip(props: { sessionId: string; sessions: readonly SessionRowSummary[] }) {
  const enabled = () => runningPlugins().some((plugin) => plugin.id === "sessions");
  const [links] = createResource(
    () => (enabled() ? { id: props.sessionId, version: changes() } : undefined),
    async ({ id }) => ({ id, links: await readLinks(id).catch(() => ({ created: [] }) as SessionLinks) }),
  );
  // The view stays mounted across sessions; the last answer may be another's.
  const current = () => {
    const read = enabled() ? settled(links) : undefined;
    return read?.id === props.sessionId ? read.links : undefined;
  };
  const linked = createMemo(() => linkedSessions(current(), props.sessions));

  const [expandedFor, setExpandedFor] = createSignal<string>();
  const expanded = () => expandedFor() === props.sessionId;
  const peers = () => linked().peers ?? [];

  return (
    <Show when={linked().created.length || linked().createdBy || peers().length}>
      <div
        class="flex max-h-[20vh] shrink-0 flex-wrap overflow-y-auto items-center gap-x-3 gap-y-1 border-b border-border px-4 py-1.5 text-2xs text-muted-foreground"
        data-linked-sessions=""
      >
        <Icon name="message" class="size-3 shrink-0 text-faint-foreground" />
        <Show when={linked().createdBy}>
          {(by) => (
            <span class="inline-flex min-w-0 items-center gap-1.5" data-linked-created-by="">
              <span class="shrink-0">{t("linked.createdBy")}</span>
              <LinkedSessionLink session={by()} />
            </span>
          )}
        </Show>
        <Show when={linked().created.length > 0}>
          <span class="shrink-0">{tn("linked.created", linked().created.length)}</span>
          <For each={linked().created}>{(session) => <LinkedSessionLink session={session} />}</For>
        </Show>
        <Show when={peers().length > 0}>
          <span class="shrink-0">{t("linked.peers")}</span>
          <For each={expanded() ? peers() : peers().slice(0, PEER_PREVIEW)}>
            {(session) => <LinkedSessionLink session={session} />}
          </For>
          <Show when={peers().length > PEER_PREVIEW}>
            <button
              type="button"
              class="shrink-0 text-foreground hover:underline"
              aria-expanded={expanded()}
              aria-label={expanded() ? t("linked.less") : t("linked.more", { n: peers().length - PEER_PREVIEW })}
              onClick={() => setExpandedFor(expanded() ? undefined : props.sessionId)}
            >
              {expanded() ? t("linked.less") : `+${peers().length - PEER_PREVIEW}`}
            </button>
          </Show>
        </Show>
      </div>
    </Show>
  );
}
