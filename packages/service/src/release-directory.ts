import type { SessionView } from "@agent-strata/projector";
import type { Store } from "@agent-strata/store";
import type { BackendDriver } from "./driver";
import type { GoalRunner } from "./goal-runner";
import { pathInside } from "./path-inside";
import type { PluginHost } from "./plugins/host";

async function settleSessionBusy(
  sessionId: string,
  sessionView: (id: string) => SessionView,
): Promise<void> {
  const until = Date.now() + 5_000;
  while (Date.now() < until) {
    try {
      if (!sessionView(sessionId).busy) return;
    } catch {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
}

/**
 * Release plugins, terminals, active turns and backend workspace handles inside
 * a directory before that directory (for example a Git worktree) is removed.
 */
export async function releaseDirectorySessions(
  dir: string,
  deps: {
    plugins: PluginHost;
    store: Store;
    goalRunner: GoalRunner;
    sessionView: (sessionId: string) => SessionView;
    directoryOf: (sessionId: string) => string | undefined;
    driverFor: (sessionId: string) => BackendDriver | undefined;
  },
): Promise<void> {
  const disposed = new Set<string>();
  const terminalsClosed = new Set<string>();
  await deps.plugins.releaseDirectory(dir);
  const sessions = deps.store.listSessions();
  const parents = new Map<string, string | undefined>();
  for (const summary of sessions) {
    try {
      parents.set(summary.session_id, deps.sessionView(summary.session_id).parent_session_id);
    } catch {
      // a session with no events yet has no parent to read
    }
  }
  const doomed = new Set(
    sessions
      .filter((summary) => summary.workspace && pathInside(dir, summary.workspace))
      .map((summary) => summary.session_id),
  );
  let grew = doomed.size > 0;
  while (grew) {
    grew = false;
    for (const summary of sessions) {
      const parent = parents.get(summary.session_id);
      if (parent && doomed.has(parent) && !doomed.has(summary.session_id)) {
        doomed.add(summary.session_id);
        grew = true;
      }
    }
  }
  for (const summary of sessions) {
    if (!doomed.has(summary.session_id)) continue;
    const workspace =
      summary.workspace && summary.workspace !== "unknown" && summary.workspace !== "no workspace"
        ? summary.workspace
        : undefined;
    const inFolder = workspace !== undefined && pathInside(dir, workspace);
    const where = workspace ?? deps.directoryOf(summary.session_id);
    deps.goalRunner.pause(summary.session_id);
    const conn = deps.driverFor(summary.session_id);
    if (!conn) continue;
    const terminal = conn.extension?.terminal;
    if (terminal && workspace && inFolder && !terminalsClosed.has(workspace)) {
      terminalsClosed.add(workspace);
      const shells = await terminal.list(workspace).catch(() => []);
      for (const shell of shells) await terminal.remove(workspace, shell.id).catch(() => {});
    }
    if (!conn.capabilities.abort) continue;
    const native = conn.nativeId(summary.session_id);
    if (!native) continue;
    await conn.abort(native, where).catch(() => {});
    await settleSessionBusy(summary.session_id, deps.sessionView);
    if (inFolder && workspace && !disposed.has(workspace)) {
      disposed.add(workspace);
      await conn.extension?.dispose?.(workspace).catch(() => {});
    }
  }
  await new Promise((resolve) => setTimeout(resolve, 300));
}
