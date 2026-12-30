import { createSignal, onCleanup } from "solid-js";

/** Minimum visible spin so fast local refreshes still register as a click. */
export const MIN_REFRESH_SPIN_MS = 450;
/** How long the settled checkmark stays before returning to the refresh mark. */
export const REFRESH_DONE_MS = 1_500;

/**
 * Tactile feedback for an icon-only refresh button: spins for at least one
 * perceptible beat while the async refresh runs, then briefly flips to a check
 * on success before quietly settling back to idle.
 */
export function useRefreshFeedback() {
  const [refreshing, setRefreshing] = createSignal(false);
  const [refreshed, setRefreshed] = createSignal(false);
  let spinTimer: ReturnType<typeof setTimeout> | undefined;
  let doneTimer: ReturnType<typeof setTimeout> | undefined;
  let resolveSpin: (() => void) | undefined;
  let disposed = false;

  const clearTimers = () => {
    clearTimeout(spinTimer);
    clearTimeout(doneTimer);
    spinTimer = undefined;
    doneTimer = undefined;
    const settle = resolveSpin;
    resolveSpin = undefined;
    settle?.();
  };

  onCleanup(() => {
    disposed = true;
    clearTimers();
  });

  const run = async (task: () => Promise<boolean | void>) => {
    if (refreshing()) return;
    clearTimers();
    setRefreshed(false);
    setRefreshing(true);
    const startedAt = Date.now();
    let ok = true;
    try {
      const result = await task();
      if (result === false) ok = false;
    } catch {
      ok = false;
    }
    const remaining = Math.max(0, MIN_REFRESH_SPIN_MS - (Date.now() - startedAt));
    if (remaining > 0 && !disposed) {
      await new Promise<void>((resolve) => {
        resolveSpin = resolve;
        spinTimer = setTimeout(() => {
          spinTimer = undefined;
          resolveSpin = undefined;
          resolve();
        }, remaining);
      });
    }
    if (disposed) return;
    setRefreshing(false);
    if (!ok) return;
    setRefreshed(true);
    doneTimer = setTimeout(() => {
      doneTimer = undefined;
      if (!disposed) setRefreshed(false);
    }, REFRESH_DONE_MS);
  };

  return { refreshing, refreshed, run };
}
