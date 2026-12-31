import { createEffect, createSignal, on, type Accessor, type Setter } from "solid-js";
import { apiFetch, createWorktree, removeWorktree } from "./api";
import { explain } from "./errors";
import { folderConnection } from "./folder-connection";
import { createFreshSessions } from "./fresh-session";
import { t } from "./i18n";
import { clearPaneSessions, listLeaves, setPaneSession } from "./pane-tree";
import { settled } from "./resource";
import type { Route } from "./routes";
import { paneWorkspace, updatePaneWorkspace } from "./session-chrome";
import type { ConnectionsCtl } from "./use-connections";
import type { SessionListCtl } from "./use-session-list";
import type { WorkspaceCtl } from "./use-workspace";

export interface SessionLifecycleDeps {
  route: Accessor<Route>;
  activeId: Accessor<string | undefined>;
  ready: Accessor<boolean>;
  list: SessionListCtl;
  ws: WorkspaceCtl;
  conns: ConnectionsCtl;
  compareWith: Accessor<string | undefined>;
  setCompareWith: Setter<string | undefined>;
  setFocusSession: Setter<string | undefined>;
}

export function useSessionLifecycle(deps: SessionLifecycleDeps) {
  const { route, activeId, ready, list, ws, conns, compareWith, setCompareWith, setFocusSession } = deps;

  const defaultDir = () => {
    const id = activeId();
    const row = id ? list.library().find((s) => s.summary.session_id === id) : undefined;
    if (row) {
      const dir = list.sessionWorkspace(row);
      if (dir) return dir;
    }
    const last = ws.lastDir();
    if (last && !ws.hiddenDirs().has(last)) return last;
    for (const s of list.library()) {
      const dir = list.sessionWorkspace(s);
      if (dir && !ws.hiddenDirs().has(dir)) return dir;
    }
    return undefined;
  };

  const fresh = createFreshSessions({
    rows: () => list.library(),
    onScreen: (id) => {
      const r = route();
      if (r.name === "session" && r.id === id) return true;
      if (r.name === "compare" && (r.a === id || r.b === id)) return true;
      if (compareWith() === id) return true;
      if (r.name !== "session") return false;
      return listLeaves(paneWorkspace().root).some((leaf) => leaf.sessionId === id);
    },
    archived: (id) => list.archived().some((r) => r.summary.session_id === id),
    removeWorktree: (dir) => removeWorktree(dir),
    lastDir: () => ws.lastDir(),
    rememberDir: (dir) => ws.rememberDir(dir),
  });

  const pruneFresh = async (id: string) => {
    if ((await fresh.prune(id)) !== "deleted") return;
    for (const leaf of listLeaves(paneWorkspace().root)) {
      if (leaf.sessionId === id) {
        updatePaneWorkspace((w) => setPaneSession(w, leaf.id, null));
      }
    }
  };

  createEffect(
    on(route, (_next, prev) => {
      if (prev?.name !== "session") return;
      const left = prev.id;
      queueMicrotask(() => void pruneFresh(left).catch(() => {}));
    }),
  );

  let paneLeafSessions = new Set<string>();
  createEffect(
    on(paneWorkspace, (workspace) => {
      const next = new Set(
        listLeaves(workspace.root).flatMap((leaf) => (leaf.sessionId ? [leaf.sessionId] : [])),
      );
      for (const id of paneLeafSessions) {
        if (!next.has(id)) void pruneFresh(id).catch(() => {});
      }
      paneLeafSessions = next;
    }),
  );

  let freshSwept = false;
  createEffect(() => {
    if (freshSwept || !ready() || !settled(list.data)) return;
    freshSwept = true;
    for (const id of fresh.ids()) void pruneFresh(id).catch(() => {});
  });

  createEffect(() => {
    const rows = settled(list.data)?.sessions;
    if (!rows?.length) return;
    const gone = new Set<string>();
    for (const row of rows) {
      if (row.deleted) gone.add(row.summary.session_id);
    }
    if (gone.size > 0) updatePaneWorkspace((w) => clearPaneSessions(w, gone));
  });

  const connectionFor = (dir: string | undefined, local = false) =>
    folderConnection({
      dir,
      rows: list.library(),
      workspaceOf: list.sessionWorkspace,
      connections: settled(conns.conns)?.connections ?? [],
      preferred: conns.newSessionConnection(),
      local,
    });

  const newSession = async (
    dir?: string,
    worktreeOf?: string,
    connection?: string,
  ): Promise<string | undefined> => {
    list.setActionErr("");
    const directory = dir ?? defaultDir();
    const target = connection ? { id: connection } : connectionFor(directory);
    if (target.offline) {
      list.setActionErr(t("sidebar.newSession.offline", { name: target.offline }));
      return undefined;
    }
    try {
      const res = await apiFetch("/sessions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ directory, connection_id: target.id }),
      });
      const body = (await res.json()) as { id?: string; error?: string };
      if (body.id) {
        fresh.mark(body.id, { dir: directory, worktreeOf });
        if (directory) ws.setProjectHidden(directory, false);
        ws.rememberDir(directory);
        setFocusSession(body.id);
        list.refetch();
        location.hash = `/session/${encodeURIComponent(body.id)}`;
        return body.id;
      }
      conns.setConnErr(t("error.createSession"));
      location.hash = "/settings/backends";
    } catch (e) {
      list.setActionErr(explain(e, "error.createSession"));
    }
    return undefined;
  };

  const [worktreeJob, setWorktreeJob] = createSignal<{
    dir: string;
    stage: "worktree" | "session";
  }>();

  const newWorktreeSession = async (dir?: string) => {
    if (worktreeJob()) return;
    list.setActionErr("");
    const base = dir ?? defaultDir();
    if (!base) {
      list.setActionErr(t("worktree.noDir"));
      return;
    }
    const target = connectionFor(base, true);
    if (target.offline) {
      list.setActionErr(t("sidebar.newSession.offline", { name: target.offline }));
      return;
    }
    const connection = target.id;
    if (!connection) {
      list.setActionErr(t("worktree.needsLocal"));
      return;
    }
    setWorktreeJob({ dir: base, stage: "worktree" });
    try {
      const wt = await createWorktree(base);
      setWorktreeJob({ dir: base, stage: "session" });
      const id = await newSession(wt.directory, base, connection);
      if (!id) await removeWorktree(wt.directory, true).catch(() => {});
      else void ws.refetchWs();
    } catch (e) {
      list.setActionErr(explain(e, "error.worktreeCreate"));
    } finally {
      setWorktreeJob(undefined);
    }
  };

  const requestNewSession = (dir?: string, worktree?: boolean) => {
    const phase = conns.phase();
    if (phase !== "connected") {
      if (phase === "idle" || phase === "failed" || phase === "missing" || phase === "unreachable") {
        location.hash = "/settings/backends";
      }
      return;
    }
    if (worktree) void newWorktreeSession(dir);
    else void newSession(dir);
  };

  const openSession = (id: string) => {
    const row = list.library().find((s) => s.summary.session_id === id);
    ws.rememberDir(row ? list.sessionWorkspace(row) : undefined);
    location.hash = `/session/${encodeURIComponent(id)}`;
  };

  const openFleet = () => {
    setCompareWith(undefined);
    location.hash = "/";
  };

  const openAutomation = (id?: string) => {
    location.hash = id ? `/automations/${encodeURIComponent(id)}` : "/automations";
  };

  const openUsageCompare = (otherId: string) => {
    const anchor = compareWith();
    setCompareWith(undefined);
    if (!anchor || anchor === otherId) return;
    location.hash = `/compare/${encodeURIComponent(anchor)}/${encodeURIComponent(otherId)}`;
  };

  return {
    fresh,
    worktreeJob,
    requestNewSession,
    openSession,
    openFleet,
    openAutomation,
    openUsageCompare,
  };
}
