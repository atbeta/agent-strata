import type { Event } from "@opencode-ai/sdk/v2";

interface RefreshState {
  timer?: ReturnType<typeof setTimeout>;
  running: boolean;
  again: boolean;
  rebuild: boolean;
  notBefore: number;
  onComplete: (() => void)[];
}

export interface V2RefresherDeps {
  enabled: boolean;
  canReplace: boolean;
  defaultDirectory?: string;
  abortSignal: AbortSignal;
  importSession: (sessionID: string, directory?: string, options?: { force?: boolean }) => Promise<boolean>;
  rebuildSession: (sessionID: string, directory?: string) => Promise<number>;
}

export function isV2ActiveWorkEvent(evt: Event): boolean {
  const evtType = evt.type as string;
  if (
    evtType === "message.updated" ||
    evtType === "message.part.updated" ||
    evtType === "message.part.delta" ||
    evtType === "permission.asked" ||
    evtType === "question.asked" ||
    evtType === "session.step.ended"
  ) {
    return true;
  }
  if (evtType === "session.status") {
    const statusType = (evt.properties as { status?: { type?: unknown } } | undefined)?.status?.type;
    return statusType !== undefined && statusType !== "idle";
  }
  return false;
}

export function createV2Refresher(deps: V2RefresherDeps) {
  const v2Refreshes = new Map<string, RefreshState>();

  const cancelIdleCallbacks = (sessionID: string) => {
    const state = v2Refreshes.get(sessionID);
    if (state?.onComplete.length) state.onComplete.splice(0);
  };

  const schedule = (sessionID: string, delayMs = 150, rebuild = false, onComplete?: () => void) => {
    if (!deps.enabled) return;
    const state = v2Refreshes.get(sessionID) ?? {
      running: false,
      again: false,
      rebuild: false,
      notBefore: 0,
      onComplete: [],
    };
    v2Refreshes.set(sessionID, state);
    state.again = true;
    state.rebuild = state.rebuild || rebuild;
    if (onComplete) state.onComplete.push(onComplete);
    state.notBefore = Math.max(state.notBefore, Date.now() + delayMs);
    if (state.timer) clearTimeout(state.timer);
    state.timer = setTimeout(() => {
      state.timer = undefined;
      const run = async () => {
        if (state.running || !state.again) return;
        state.running = true;
        try {
          do {
            state.again = false;
            if (state.timer) {
              clearTimeout(state.timer);
              state.timer = undefined;
            }
            const doRebuild = state.rebuild;
            state.rebuild = false;
            if (doRebuild && deps.canReplace) await deps.rebuildSession(sessionID, deps.defaultDirectory);
            else await deps.importSession(sessionID, deps.defaultDirectory, { force: true });
            if (state.again) await Bun.sleep(Math.max(0, state.notBefore - Date.now()));
          } while (state.again && !deps.abortSignal.aborted);
          const callbacks = state.onComplete.splice(0);
          for (const cb of callbacks) cb();
        } catch (err) {
          if (!deps.abortSignal.aborted) console.error(`opencode v2 refresh failed for ${sessionID}:`, err);
        } finally {
          state.running = false;
        }
      };
      void run();
    }, Math.max(0, state.notBefore - Date.now()));
  };

  const stop = () => {
    for (const state of v2Refreshes.values()) {
      if (state.timer) clearTimeout(state.timer);
    }
    v2Refreshes.clear();
  };

  return { schedule, cancelIdleCallbacks, stop };
}
