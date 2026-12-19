import { createEffect, createMemo, createSignal, onCleanup, untrack } from "solid-js";
import { readVcs, type VcsInfo } from "./api";

/** One live checkout for the header, composer and review panel. */
export function useSessionVcs(
  session: () => string | undefined,
  workspace?: () => string | undefined,
) {
  const sessionId = createMemo(session);
  const [vcs, setVcs] = createSignal<VcsInfo | undefined>(undefined, {
    equals: (a, b) => a?.branch === b?.branch && a?.default_branch === b?.default_branch,
  });
  let lastWorkspace: string | undefined;
  createEffect(() => {
    const id = sessionId();
    const ws = untrack(() => workspace?.());
    if (!id) {
      lastWorkspace = undefined;
      setVcs(undefined);
      return;
    }
    // Keep the branch chip steady when switching between two sessions in the
    // same workspace; clear immediately when moving to a different workspace
    // (or when workspace is unknown) so another repo's branch never leaks.
    if (!ws || ws !== lastWorkspace) setVcs(undefined);
    lastWorkspace = ws;

    const controller = new AbortController();
    let pending = false;
    const refresh = async () => {
      if (pending || document.hidden) return;
      pending = true;
      try {
        const next = await readVcs(id, controller.signal);
        if (!controller.signal.aborted) {
          lastWorkspace = untrack(() => workspace?.()) ?? lastWorkspace;
          setVcs(next);
        }
      } catch {
        // Keep this session's last answer across a transient read failure.
      } finally {
        pending = false;
      }
    };
    // A checkout in the embedded terminal or an agent tool changes neither
    // window focus nor necessarily the session's event sequence.
    void refresh();
    // A branch only changes when someone checks out; every poll asks the
    // service for `/vcs`, and a local session reads the checkout's HEAD there.
    // Window focus, reconnect and session switches still refresh at once;
    // fifteen seconds is the quiet fallback for a checkout made inside an
    // embedded terminal that never moves focus.
    const timer = setInterval(refresh, 15_000);
    window.addEventListener("focus", refresh);
    window.addEventListener("strata-connections", refresh);
    document.addEventListener("visibilitychange", refresh);
    onCleanup(() => {
      controller.abort();
      clearInterval(timer);
      window.removeEventListener("focus", refresh);
      window.removeEventListener("strata-connections", refresh);
      document.removeEventListener("visibilitychange", refresh);
    });
  });
  return vcs;
}
