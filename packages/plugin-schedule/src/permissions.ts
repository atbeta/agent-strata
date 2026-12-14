import type { SessionView, Turn } from "@agent-strata/projector";
import type { RunPermissionStatus, ScheduleRun } from "./model";
import type { ScheduleRunsFile } from "./runs-file";

const SCAN_LIMIT = 100;
const RUN_HEADER = /^\[scheduled: .+?\] \[run: ([^\]]+)]\r?\n\r?\n/;
// A submitted turn can take a while to appear. A reverted turn may never return.
const GIVE_UP_AFTER_MS = 5 * 60 * 1000;
// After this window use the service's pending index for outstanding asks.
// Backend-owned permissions can outlive the desktop's five-minute timeout.
const PERMISSION_WATCH_MS = 30 * 60 * 1000;

// Rotate when more than one batch is eligible. A hundred busy sessions
// must not block older history from being checked.
const nextBatch = new WeakMap<ScheduleRunsFile, number>();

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

export interface LivePermissions {
  isPending?: (sessionId: string, requestId: string) => boolean;
  pendingToolAsk?: (sessionId: string, session: SessionView) => { request_id: string; tool: string } | undefined;
}

/** Reconcile the permission attached to the exact turn a run started. */
export function reconcileSchedulePermissions(
  runs: ScheduleRunsFile,
  view: (sessionId: string) => SessionView,
  now: number = Date.now(),
  { isPending, pendingToolAsk }: LivePermissions = {},
): boolean {
  return runs.updateAll((all) => {
    const candidates = all.filter((run) => {
      if ((run.result !== "ok" && run.result !== "late") || !run.session_id) return false;
      if (run.execution_status === "permission-denied") return false;
      if (run.execution_status !== "waiting-permission") return run.permission_checked !== true;
      // A live ask needs no projection. Once it leaves the index, read the
      // final decision once, including a denial that arrived while offline.
      return now - Date.parse(run.ran_at) < PERMISSION_WATCH_MS ||
        !run.permission_request_id || !isPending?.(run.session_id, run.permission_request_id);
    }).reverse();
    if (!candidates.length) return false;
    const start = (nextBatch.get(runs) ?? 0) % candidates.length;
    const count = Math.min(candidates.length, SCAN_LIMIT);
    nextBatch.set(runs, candidates.length > count ? (start + count) % candidates.length : 0);

    const views = new Map<string, { session: SessionView; turns: Map<string, Turn> } | null>();
    let changed = false;
    for (let i = 0; i < count; i++) {
      const run = candidates[(start + i) % candidates.length]!;
      const sessionId = run.session_id!;
      if (!views.has(sessionId)) {
        try {
          const session = view(sessionId);
          const turns = new Map<string, Turn>();
          for (const turn of session.turns) {
            const id = runIdOf(turn);
            if (id && !turns.has(id)) turns.set(id, turn);
          }
          views.set(sessionId, { session, turns });
        } catch {
          views.set(sessionId, null);
        }
      }
      const current = views.get(sessionId);
      const turn = current?.turns.get(run.id);
      const age = now - Date.parse(run.ran_at);
      const expired = age >= PERMISSION_WATCH_MS;
      if (!current || !turn) {
        if (expired || (!current?.session.busy && age > GIVE_UP_AFTER_MS)) {
          changed = apply(run, {}, true) || changed;
        }
        continue;
      }
      const { session } = current;
      const waitingCall = turn.tool_calls.find((call) => call.permission && call.permission.decision === undefined);
      // A tool request may be live before the tool frame reaches the
      // transcript. Like a loose request, only the latest turn can claim it.
      const latest = session.turns.at(-1) === turn && !turn.reverted;
      const early = latest && session.busy && !waitingCall ? pendingToolAsk?.(sessionId, session) : undefined;
      const permission = waitingCall?.permission ?? early ?? (latest
        ? session.pending_permissions.find((item) => item.decision === undefined)
        : undefined);
      if (permission && (!expired || isPending?.(sessionId, permission.request_id))) {
        changed = apply(run, {
          status: "waiting-permission",
          requestId: permission.request_id,
          tool: waitingCall?.tool ?? early?.tool,
        }, false) || changed;
        continue;
      }
      const denied = turn.tool_calls.find((call) => call.permission?.decision === "deny");
      if (denied?.permission) {
        changed = apply(run, {
          status: "permission-denied",
          requestId: denied.permission.request_id,
          tool: denied.tool,
          reason: denied.permission.reason,
          by: denied.permission.by,
        }, true) || changed;
      } else {
        // An old turn with a stale ask is finished. An active long-running
        // turn with no ask yet may still request permission later.
        const done = !session.busy || (expired && (!!permission || session.turns.at(-1) !== turn));
        if (done || run.execution_status === "waiting-permission") {
          changed = apply(run, {}, done) || changed;
        }
      }
    }
    return changed;
  });
}
