import {
  createEffect,
  createMemo,
  createResource,
  createSignal,
  onCleanup,
  For,
  Show,
} from "solid-js";
import { searchSession, type SearchHit, type SessionView } from "./api";
import { Icon } from "./icons";
import { t } from "./i18n";
import { Button } from "@/components/ui/button";
import { RowButton } from "@/components/ui/row-button";
import { TextFieldInput } from "@/components/ui/text-field";

/**
 * A search result's context. FTS brackets the terms it matched, and splitting
 * on those brackets is what makes a hit findable at a glance — a snippet of
 * transcript prose with no marker on the word the reader searched for is just
 * more text to read.
 */
function Snippet(props: { text: string }) {
  const parts = () => props.text.split(/(\[[^\]]*\])/g).filter(Boolean);
  return (
    <span class="line-clamp-2 min-w-0 flex-1 text-sm leading-5 [overflow-wrap:anywhere]">
      <For each={parts()}>
        {(s) =>
          s.startsWith("[") && s.endsWith("]") ? (
            <mark class="rounded-sm bg-primary/20 px-0.5 text-foreground">{s.slice(1, -1)}</mark>
          ) : (
            s
          )
        }
      </For>
    </span>
  );
}

// Full-text search inside the open session. This is not a convenience: the
// transcript is windowed, so the reader's own Ctrl+F only sees the rows that
// happen to be mounted. Searching has to go to the index to reach the rest.
export function useSessionSearch(args: {
  sessionId: () => string;
  view: () => SessionView | undefined;
  jumpToHit: (hit: SearchHit, query: string) => void;
  /** called when the search opens, so a sibling popover can step aside */
  onOpen?: () => void;
}) {
  const [searchOpen, setSearchOpen] = createSignal(false);
  const [query, setQuery] = createSignal("");
  const [hitAt, setHitAt] = createSignal(0);
  const [probe, setProbe] = createSignal("");
  let jumped = false;
  let searchEl: HTMLInputElement | undefined;
  let resultsEl: HTMLUListElement | undefined;
  let probeTimer: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => clearTimeout(probeTimer));

  const onQuery = (v: string) => {
    jumped = false;
    setQuery(v);
    setHitAt(0);
    clearTimeout(probeTimer);
    if (!v.trim()) {
      setProbe("");
      return;
    }
    // Every keystroke that reached the index would be a round trip; the index
    // is fast but the network round trip is not, and the answer only has to be
    // right by the time the reader stops typing.
    probeTimer = setTimeout(() => setProbe(v.trim()), 180);
  };

  const closeSearch = () => {
    clearTimeout(probeTimer);
    jumped = false;
    setSearchOpen(false);
    setQuery("");
    setProbe("");
    setHitAt(0);
  };

  const [result, { refetch }] = createResource(
    () => (searchOpen() && probe() ? { id: args.sessionId(), q: probe() } : null),
    ({ id, q }) => searchSession(id, q),
  );
  // A resource retains the previous value while refreshing. Never let Enter
  // jump to a match from an earlier query during debounce or a failed fetch.
  const loading = () => query().trim() !== probe() || result.loading;
  const failed = () => !!probe() && !loading() && !!result.error;
  const data = () => probe() && !loading() && !failed() ? result() : undefined;

  // Index once per result set. Different messages and tools in one turn
  // must remain independently reachable, even if FTS ranks them differently.
  const positions = createMemo(() => {
    const turns = new Map<string, number>();
    const calls = new Map<string, number>();
    if (data()?.hits.length) {
      args.view()?.turns.forEach((turn, i) => {
        turns.set(turn.turn_id, i);
        for (const call of turn.tool_calls) calls.set(call.call_id, i);
      });
    }
    return { turns, calls };
  });
  const turnIndexOf = (hit: SearchHit) =>
    (hit.turn_id ? positions().turns.get(hit.turn_id) : undefined) ??
    (hit.call_id ? positions().calls.get(hit.call_id) : undefined) ?? -1;
  const targets = createMemo(() => (data()?.hits ?? [])
    .filter((hit) => turnIndexOf(hit) >= 0)
    .sort((a, b) => turnIndexOf(a) - turnIndexOf(b) || a.seq - b.seq));
  const goTo = (hit: SearchHit | undefined) => {
    if (!hit) return;
    jumped = true;
    args.jumpToHit(hit, probe());
  };
  const turnNumber = (h: SearchHit) => turnIndexOf(h) + 1;

  const step = (delta: number) => {
    const all = targets();
    if (!all.length) return;
    const next = Math.max(0, Math.min(all.length - 1, hitAt() + delta));
    setHitAt(next);
    goTo(all[next]);
  };

  const openSearch = (keep?: string) => {
    args.onOpen?.();
    setSearchOpen(true);
    if (keep) onQuery(keep);
    queueMicrotask(() => searchEl?.focus());
  };

  // Stepping through matches moves the selection much faster than a list this
  // long scrolls on its own, so the active row is pulled into view. Without
  // this the counter reads "26/26" above a list still showing the first four.
  createEffect(() => {
    const at = hitAt();
    resultsEl?.querySelector(`[data-hit="${at}"]`)?.scrollIntoView({ block: "nearest" });
  });

  return {
    searchOpen,
    query,
    hitAt,
    setHitAt,
    data,
    loading,
    failed,
    retry: () => {
      searchEl?.focus();
      void refetch();
    },
    targets,
    goTo,
    turnNumber,
    step,
    enter: (backwards: boolean) => step(!jumped ? 0 : backwards ? -1 : 1),
    openSearch,
    closeSearch,
    onQuery,
    bindInput: (el: HTMLInputElement) => (searchEl = el),
    bindResults: (el: HTMLUListElement) => (resultsEl = el),
    focusInput: () => searchEl?.focus(),
  };
}

export function SearchPanel(props: {
  search: ReturnType<typeof useSessionSearch>;
  /** the body counts as inside itself, so a dismiss elsewhere leaves it be */
  bindPanel: (el: HTMLDivElement | undefined) => void;
}) {
  const s = () => props.search;
  return (
    <div
      ref={props.bindPanel}
      role="search"
      aria-label={t("session.search.label")}
      class="surface-popover absolute right-4 top-11 z-30 w-[26rem] max-w-[calc(100%-2rem)] overflow-hidden rounded-xl bg-popover"
      onKeyDown={(e) => {
        if (e.isComposing || e.key !== "Escape") return;
        e.preventDefault();
        e.stopPropagation();
        s().closeSearch();
      }}
    >
      <div class="flex items-center gap-1 py-1.5 pl-3 pr-2">
        <Icon name="search" class="mr-1.5 size-3.5 shrink-0 text-muted-foreground" />
        <TextFieldInput
          ref={s().bindInput}
          bare
          size="sm"
          class="min-w-0 flex-1"
          aria-label={t("session.search.placeholder")}
          placeholder={t("session.search.placeholder")}
          value={s().query()}
          onInput={(e) => s().onQuery(e.currentTarget.value)}
          onKeyDown={(e) => {
            if (!e.isComposing && e.key === "Enter") {
              e.preventDefault();
              s().enter(e.shiftKey);
            }
          }}
        />
        <span role="status" class="shrink-0 text-2xs tabular-nums text-muted-foreground">
          <Show when={s().loading()}>
            <span class="sr-only">{t("search.searching")}</span>
            <Icon name="loading" class="size-3.5 motion-safe:animate-spin" />
          </Show>
          <Show when={s().targets().length}>
            {`${s().hitAt() + 1} / ${s().targets().length}${s().data()?.more ? "+" : ""}`}
          </Show>
        </span>
        <Button
          type="button"
          size="icon-xs"
          variant="icon"
          aria-label={t("session.search.prev")}
          disabled={s().hitAt() === 0}
          onClick={() => s().step(-1)}
        >
          <Icon name="chevron" class="h-3.5 w-3.5 rotate-180" />
        </Button>
        <Button
          type="button"
          size="icon-xs"
          variant="icon"
          aria-label={t("session.search.next")}
          disabled={s().hitAt() + 1 >= s().targets().length}
          onClick={() => s().step(1)}
        >
          <Icon name="chevron" class="h-3.5 w-3.5" />
        </Button>
        <Button type="button" size="icon-xs" variant="icon" aria-label={t("action.dismiss")}
          onClick={() => s().closeSearch()}>
          <Icon name="x" class="size-3.5" />
        </Button>
      </div>

      <Show when={s().failed()}>
        <div role="alert" class="flex items-center justify-center gap-2 border-t border-border py-3 text-xs">
          <Icon name="alert" class="size-3.5 text-destructive" />
          {t("search.failed")}
          <Button type="button" size="xs" variant="outline" onClick={s().retry}>{t("search.retry")}</Button>
        </div>
      </Show>

      {/* The index is being rebuilt: the answers are real but incomplete,
          and saying so beats an empty result that reads as "nothing here". */}
      <Show when={s().data()?.partial}>
        <p class="px-3 py-1 text-center text-xs text-muted-foreground">
          {t("session.search.partial")}
        </p>
      </Show>

      <Show
        when={s().targets().length > 0}
        fallback={
          <Show when={s().data()}>
            <p role="status" class="border-t border-border px-3 py-4 text-center text-xs text-muted-foreground">
              {t("session.search.empty")}
            </p>
          </Show>
        }
      >
        <ul ref={s().bindResults} class="max-h-72 overflow-x-hidden overflow-y-auto overscroll-contain border-t border-border p-1.5">
          <For each={s().targets()}>
            {(h, i) => (
              <li>
                <RowButton
                  data-hit={i()}
                  class={i() === s().hitAt() ? "bg-accent text-foreground" : ""}
                  aria-current={i() === s().hitAt() ? "true" : undefined}
                  active={i() === s().hitAt()}
                  onClick={() => {
                    s().setHitAt(i());
                    s().goTo(h);
                  }}
                >
                  <Snippet text={h.snippet} />
                  <span class="shrink-0 text-2xs tabular-nums text-muted-foreground">
                    {t("session.search.turn", { n: s().turnNumber(h) })}
                  </span>
                </RowButton>
              </li>
            )}
          </For>
        </ul>
      </Show>
    </div>
  );
}
