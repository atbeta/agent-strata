import { createEffect, createMemo, createSignal, onCleanup, onMount } from "solid-js";
import { apiFetch, SERVICE_BOOT_MS } from "./api";
import {
  readServiceError,
  readServiceStarting,
  retryDesktopService,
  type ServiceErrorInfo,
} from "./opencode-runtime";
import { pluginsLoaded, pluginsReadFailed, refreshPlugins } from "./plugin-registry";
import { settled } from "./resource";
import {
  STARTUP_SLOW_MS,
  startupCanEnter,
  startupStage,
  type StartupHealth,
} from "./startup";
import type { ConnectionsCtl } from "./use-connections";
import type { SessionListCtl } from "./use-session-list";
import type { WorkspaceCtl } from "./use-workspace";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * One health request, bounded.
 *
 * A fetch to a socket nobody is listening on fails at once; a socket that is
 * listening but stuck does not. The timeout keeps one wedged request from
 * holding the whole launch behind it.
 */
async function healthOk(): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1_200);
  try {
    const res = await apiFetch("/health", { signal: controller.signal });
    return res.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The launch, as one state instead of four screens noticing the same absence.
 *
 * The hook owns the health probe, the first reread after the sidecar answers,
 * and the stages the startup screen shows. It deliberately does not own the
 * event stream: the app already has one, and a second one would make sync
 * progress arrive twice.
 */
export function useStartup(opts: {
  conns: ConnectionsCtl;
  list: SessionListCtl;
  ws: WorkspaceCtl;
}) {
  const [health, setHealth] = createSignal<StartupHealth>("checking");
  /** Why the shell did not start its service, once it has said so. */
  const [serviceFault, setServiceFault] = createSignal<ServiceErrorInfo | undefined>(undefined);
  const [elapsed, setElapsed] = createSignal(0);
  const [visible, setVisible] = createSignal(false);
  const [entered, setEntered] = createSignal(false);
  /** A retry is on its way to the shell. The failure underneath does not move. */
  const [retrying, setRetrying] = createSignal(false);
  /** Once launch is over it stays over, even when a later sync starts. */
  const [launched, setLaunched] = createSignal(false);
  const started = Date.now();

  let generation = 0;
  let wasUp = false;

  const probe = async () => {
    const mine = ++generation;
    setHealth("checking");
    const deadline = Date.now() + SERVICE_BOOT_MS;
    for (;;) {
      if (await healthOk()) {
        if (mine === generation) setHealth("up");
        return;
      }
      const fault = serviceFault();
      if (fault?.code === "portInUse" || fault?.code === "startFailed") {
        if (mine === generation) setHealth("down");
        return;
      }
      if (Date.now() >= deadline) {
        // Keep waiting while the desktop shell is actively bringing up a live
        // service child (e.g. a first-upgrade pre-migration DB snapshot).
        const stillStarting = await readServiceStarting();
        if (!stillStarting) {
          if (mine === generation) setHealth("down");
          return;
        }
      }
      await sleep(300);
      if (mine !== generation) return;
    }
  };

  // The shell writes the reason after the window is already up, and a listener
  // on our port can answer health before that file exists. Read it until the
  // launch is over, not once: a single miss is what left the screen connecting
  // to OpenCode.
  createEffect(() => {
    if (launched() || entered()) return;
    const read = () => {
      // The attempt deletes the note once it has the port, then spends a few
      // seconds actually starting. A poll in that window would drop the
      // failure before the attempt has anything to show for it.
      if (retrying()) return;
      void readServiceError().then((value) => {
        if (!retrying()) setServiceFault(value);
      });
    };
    read();
    const timer = setInterval(read, 2_000);
    onCleanup(() => clearInterval(timer));
  });

  onMount(() => {
    void probe();
    const tick = setInterval(() => setElapsed(Date.now() - started), 1_000);
    // A launch that is over before the next frame should not flash a screen.
    // The gap before this timer is a plain background, not the old red one.
    const show = setTimeout(() => setVisible(true), 150);
    onCleanup(() => {
      generation++;
      clearInterval(tick);
      clearTimeout(show);
    });
  });

  // The sidecar has answered for the first time. Every first read was racing
  // it; reread them once here instead of leaving each screen to recover alone.
  createEffect(() => {
    const up = health() === "up";
    if (up && !wasUp) {
      wasUp = true;
      opts.conns.refetchConns();
      opts.list.refetch();
      opts.ws.refetchWs();
      void refreshPlugins();
    }
    if (!up) wasUp = false;
  });

  // `/health` is up but the connection read itself failed. That is a lost
  // request, not "there is no backend"; reread it until the real phase arrives.
  createEffect(() => {
    if (health() !== "up") return;
    // The port's occupant is not ours to poll. Retrying it is what kept the
    // launch on "connecting".
    if (serviceFault()?.code === "portInUse") return;
    const phase = opts.conns.phase();
    if (phase !== "unreachable") return;
    const timer = setInterval(() => opts.conns.refetchConns(), 1_000);
    onCleanup(() => clearInterval(timer));
  });

  // Same for the first session list: a read that lost the race is retried,
  // while a list that already has data may keep showing it through a refetch.
  createEffect(() => {
    if (health() !== "up") return;
    if (settled(opts.list.data)) return;
    if (!opts.list.data.error) return;
    const timer = setInterval(() => opts.list.refetch(), 1_500);
    onCleanup(() => clearInterval(timer));
  });

  // Same for the plugin registry: the initial read in App's onMount races an
  // off-thread sidecar start, and leaving it failed hides plugin panels (such
  // as Interactive Terminals) until something triggers a manual refresh.
  createEffect(() => {
    if (health() !== "up") return;
    if (serviceFault()?.code === "portInUse") return;
    if (pluginsLoaded()) return;
    if (!pluginsReadFailed()) return;
    const timer = setInterval(() => void refreshPlugins(), 1_500);
    onCleanup(() => clearInterval(timer));
  });

  const sessions = (): "loading" | "ready" | "error" => {
    if (settled(opts.list.data)) return "ready";
    // A refetch clears the old answer before the new one lands; the error
    // left beside it is history, not a verdict on the request in flight.
    if (opts.list.data.loading) return "loading";
    return opts.list.data.error ? "error" : "loading";
  };

  const stage = createMemo(() =>
    startupStage({
      health: health(),
      connections: opts.conns.phase(),
      sessions: sessions(),
      portBlocked: serviceFault()?.code === "portInUse",
    }),
  );
  // The launch is over as soon as there is something on screen to use. A sync
  // that is still running belongs to the window, not to the launch: the list
  // is read from the local store, so waiting for an import only delays the
  // first paint.
  createEffect(() => {
    if (stage() === "ready") setLaunched(true);
  });

  const ready = () => launched() || entered();
  const canEnter = () =>
    startupCanEnter(stage(), { elapsedMs: elapsed(), sessionsReady: sessions() === "ready" });
  const slow = () =>
    elapsed() >= STARTUP_SLOW_MS &&
    (stage() === "service" || stage() === "opencode" || stage() === "sessions");

  const enter = () => {
    setEntered(true);
  };

  const retry = () => {
    if (retrying()) return;
    setRetrying(true);
    const started = Date.now();
    void (async () => {
      try {
        await retryDesktopService();
      } catch {
        // Still taken, or the process exited again. The note says which.
      }
      const fault = await readServiceError();
      // A port that is still taken comes back at once. Hold the "starting"
      // screen long enough that the click is visible, then return to the note.
      if (fault?.code === "portInUse") {
        const wait = 600 - (Date.now() - started);
        if (wait > 0) await sleep(wait);
      } else {
        void probe();
        opts.conns.refetchConns();
        opts.list.refetch();
        opts.ws.refetchWs();
        void refreshPlugins();
      }
      setServiceFault(fault);
      setRetrying(false);
    })();
  };

  return {
    stage,
    serviceFault,
    retrying,
    ready,
    canEnter,
    slow,
    visible,
    elapsed,
    enter,
    retry,
  };
}
