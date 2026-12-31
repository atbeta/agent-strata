import { createEffect, createResource, createSignal, on, onCleanup, untrack } from "solid-js";
import {
  realWorkspace,
  searchGlobal,
  type GlobalSearchKind,
  type GlobalSearchResponse,
  type SessionRow,
} from "./api";
import { createDebouncer } from "./debounce";
import { peekView } from "./view-cache";

type SearchRequest = {
  q: string;
  kind: GlobalSearchKind;
  workspace?: string;
  archived: boolean;
  limit: number;
  offset: number;
};

const sameSearch = (
  current: { q: string; kind: GlobalSearchKind; workspace?: string; archived: boolean } | undefined,
  q: string,
  kind: GlobalSearchKind,
  workspace: string,
  archived: boolean,
) =>
  current !== undefined &&
  current.q === q &&
  current.kind === kind &&
  (current.workspace ?? "") === workspace &&
  current.archived === archived;

/**
 * State and debounced pagination for the global search / command palette.
 * Keeps temporary project-shortcut scoping isolated from the reader's regular
 * global search scope.
 */
export function useGlobalSearch(opts: {
  activeId: () => string | undefined;
  library: () => SessionRow[];
  sessionWorkspace: (row: SessionRow) => string | undefined;
}) {
  const [paletteOpen, setPaletteOpen] = createSignal(false);
  const [query, setQuery] = createSignal("");
  const [searchKind, setSearchKind] = createSignal<GlobalSearchKind>("all");
  const [searchWorkspace, setSearchWorkspace] = createSignal("");
  const [searchArchived, setSearchArchived] = createSignal(false);
  const [remoteQuery, setRemoteQuery] = createSignal<SearchRequest>();
  const [searchWaiting, setSearchWaiting] = createSignal(false);
  const searchDebounce = createDebouncer(180);
  let searchAbort: AbortController | undefined;
  onCleanup(() => searchAbort?.abort());

  // A historical hit can be open without being on the sidebar's page.
  // Never label the most recently used directory as the current project.
  const searchDirectory = () => {
    const id = opts.activeId();
    if (!paletteOpen() || !id) return undefined;
    const row = opts.library().find((s) => s.summary.session_id === id);
    return realWorkspace(peekView(id)?.view.workspace) ?? (row && opts.sessionWorkspace(row));
  };

  createEffect(() => {
    const open = paletteOpen();
    const q = query().trim();
    const kind = searchKind();
    const workspace = searchWorkspace();
    const archived = searchArchived();
    searchDebounce.cancel();
    if (!q) {
      searchAbort?.abort();
      searchAbort = undefined;
      setSearchWaiting(false);
      setRemoteQuery(undefined);
      return;
    }
    if (!open) {
      setSearchWaiting(false);
      return;
    }
    if (sameSearch(untrack(remoteQuery), q, kind, workspace, archived)) {
      setSearchWaiting(false);
      return;
    }
    setSearchWaiting(true);
    searchDebounce.schedule(() => {
      setRemoteQuery({ q, kind, workspace: workspace || undefined, archived, limit: 20, offset: 0 });
      setSearchWaiting(false);
    });
  });

  const [results, { refetch: refetchSearch }] = createResource<GlobalSearchResponse, SearchRequest>(
    remoteQuery,
    async (request, info) => {
      searchAbort?.abort();
      const controller = new AbortController();
      searchAbort = controller;
      const page = await searchGlobal(request.q, request, controller.signal);
      if (request.offset > 0 && info.value) {
        // Active sessions can move across an offset boundary between page reads.
        const sessions = new Map(info.value.sessions.map((row) => [row.summary.session_id, row]));
        for (const row of page.sessions) sessions.set(row.summary.session_id, row);
        return { ...page, sessions: [...sessions.values()] };
      }
      return page;
    },
  );

  const openPalette = () => setPaletteOpen(true);

  // A project shortcut borrows the palette for one visit. Preserve the scope
  // of the user's regular global searches, including on Escape and shortcuts.
  let previousScope: string | undefined;
  const searchProject = (dir: string) => {
    previousScope = searchWorkspace();
    setSearchWorkspace(dir);
    openPalette();
  };
  const chooseSearchWorkspace = (dir: string) => {
    previousScope = undefined;
    setSearchWorkspace(dir);
  };
  createEffect(
    on(paletteOpen, (open) => {
      if (!open && previousScope !== undefined) {
        setSearchWorkspace(previousScope);
        previousScope = undefined;
      }
    }),
  );

  const loadMore = () => {
    const current = remoteQuery();
    if (current && !results.loading) {
      setRemoteQuery({ ...current, offset: current.offset + current.limit });
    }
  };

  return {
    paletteOpen,
    setPaletteOpen,
    openPalette,
    query,
    setQuery,
    searchKind,
    setSearchKind,
    searchWorkspace,
    setSearchWorkspace,
    searchArchived,
    setSearchArchived,
    remoteQuery,
    searchWaiting,
    results,
    refetchSearch,
    searchDirectory,
    searchProject,
    chooseSearchWorkspace,
    loadMore,
  };
}
