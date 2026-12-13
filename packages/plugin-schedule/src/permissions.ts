import type { SessionView, Turn } from "@agent-strata/projector";
import type { RunPermissionStatus, ScheduleRun } from "./model";
import type { ScheduleRunsFile } from "./runs-file";

const SCAN_LIMIT = 100;
const RUN_HEADER = /^\[scheduled: .+?\] \[run: ([^\]]+)]\r?\n\r?\n/;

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
): boolean {
  let changed = false;
  const views = new Map<string, SessionView>();
  const candidates = runs
    .load()
    .reverse()
    .filter((run) =>
      (run.result === "ok" || run.result === "late") &&
      run.session_id !== undefined &&
      run.execution_status !== "permission-denied" &&
      (run.execution_status === "waiting-permission" || run.permission_checked !== true),
    )
    .slice(0, SCAN_LIMIT);

  for (const run of candidates) {
    const sessionId = run.session_id!;
    let session: SessionView;
    try {
      session = views.get(sessionId) ?? view(sessionId);
      views.set(sessionId, session);
    } catch {
      continue;
    }
    const turn = session.turns.find((candidate) => runIdOf(candidate) === run.id);
    if (!turn) continue;
    const waitingCall = turn.tool_calls.find((call) => call.permission?.decision === undefined);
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
