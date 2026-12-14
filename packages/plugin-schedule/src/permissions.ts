import type { SessionView, Turn } from "@agent-strata/projector";
import type { RunPermissionStatus, ScheduleRun } from "./model";
import type { ScheduleRunsFile } from "./runs-file";

const SCAN_LIMIT = 100;
const RUN_HEADER = /^\[scheduled: .+?\] \[run: ([^\]]+)]\r?\n\r?\n/;
/**
 * How long a run whose turn cannot be found is still watched.
 *
 * Two things make a run's turn missing for a while: a prompt the backend
 * accepted but has not delivered, and a turn the reader reverted away. The
 * first resolves itself in seconds, and an open permission request is
 * auto-denied after five minutes, so past that window there is nothing left
 * to reconcile. Marking the run checked then is what stops a run that can
 * never be resolved from being rescanned forever and from reporting a
 * request nobody can answer.
 */
const GIVE_UP_AFTER_MS = 5 * 60 * 1000;
/**
 * How long a run that is waiting on a permission is still watched.
 *
 * An open request is auto-denied after five minutes, so a run still marked
 * waiting well past that is describing a question nobody can answer any more.
 * Watching it would re-project its session on every tick for nothing, and a
 * `waiting-permission` run is a candidate whatever `permission_checked` says.
 */
const PERMISSION_WATCH_MS = 30 * 60 * 1000;

function runIdOf(turn: Turn): string | undefined {
  for (const block of turn.user ?? []) {
    if (block.type !== "text") continue;
    const match = RUN_HEADER.exec(block.text);
    if (match) return match[1];
  }
  return undefined;
}

interface PermissionState {
  status?: RunPermissionStatus;
  requestId?: string;
  tool?: string;
  reason?: string;
  by?: "user" | "policy" | "auto";
}

function apply(run: ScheduleRun, state: PermissionState, checked: boolean): boolean {
  if (
    run.execution_status === state.status &&
    run.permission_request_id === state.requestId &&
    run.permission_tool === state.tool &&
    run.permission_reason === state.reason &&
    run.permission_by === state.by &&
    run.permission_checked === checked
  ) {
    return false;
  }
  run.execution_status = state.status;
  run.permission_request_id = state.requestId;
  run.permission_tool = state.tool;
  run.permission_reason = state.reason;
  run.permission_by = state.by;
  run.permission_checked = checked;
  return true;
}

/** Reconcile the permission attached to the exact turn a run started. */
export function reconcileSchedulePermissions(
  runs: ScheduleRunsFile,
  view: (sessionId: string) => SessionView,
  now: number = Date.now(),
): boolean {
  let changed = false;
  const views = new Map<string, SessionView>();
  const settled = (run: ScheduleRun) => now - Date.parse(run.ran_at) > GIVE_UP_AFTER_MS;
  const candidates = runs
    .load()
    .reverse()
    .filter((run) =>
      (run.result === "ok" || run.result === "late") &&
      run.session_id !== undefined &&
      run.execution_status !== "permission-denied" &&
      (
        // A run still waiting past the watch window is describing a question
        // nobody can answer any more; stop re-projecting its session.
        (run.execution_status === "waiting-permission" &&
          now - Date.parse(run.ran_at) < PERMISSION_WATCH_MS) ||
        // An unchecked run is read once, however old: its status is a fact the
        // history should hold.
        run.permission_checked !== true
      ),
    )
    .slice(0, SCAN_LIMIT);

  for (const run of candidates) {
    const sessionId = run.session_id!;
    let session: SessionView;
    try {
      session = views.get(sessionId) ?? view(sessionId);
      views.set(sessionId, session);
    } catch {
      // A session that cannot be read has no permission to report. It is
      // watched for the grace window in case it comes back, then dropped.
      if (settled(run)) changed = runs.update(run.id, (current) => apply(current, {}, true)) || changed;
      continue;
    }
    const turn = session.turns.find((candidate) => runIdOf(candidate) === run.id);
    if (!turn) {
      // The prompt never landed, or the turn it started is gone. While the
      // session is running or the run is young that may still change; past
      // both, the run is settled with no permission state to show.
      if (!session.busy && settled(run)) {
        changed = runs.update(run.id, (current) => apply(current, {}, true)) || changed;
      }
      continue;
    }
    const waitingCall = turn.tool_calls.find((call) => call.permission && call.permission.decision === undefined);
    const latestTurn = session.turns.at(-1) === turn;
    const waitingLoose = latestTurn
      ? session.pending_permissions.find((permission) => permission.decision === undefined)
      : undefined;
    if (waitingCall?.permission || waitingLoose) {
      const permission = waitingCall?.permission ?? waitingLoose!;
      changed = runs.update(run.id, (current) => apply(current, {
        status: "waiting-permission",
        requestId: permission.request_id,
        tool: waitingCall?.tool,
      }, false)) || changed;
      continue;
    }
    const deniedCall = turn.tool_calls.find((call) => call.permission?.decision === "deny");
    if (deniedCall?.permission) {
      const permission = deniedCall.permission;
      changed = runs.update(run.id, (current) => apply(current, {
        status: "permission-denied",
        requestId: permission.request_id,
        tool: deniedCall.tool,
        reason: permission.reason,
        by: permission.by,
      }, true)) || changed;
      continue;
    }
    if (run.execution_status === "waiting-permission" || !session.busy) {
      changed = runs.update(run.id, (current) => apply(current, {}, !session.busy)) || changed;
    }
  }
  return changed;
}
