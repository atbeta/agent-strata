import { createSignal } from "solid-js";
import { getJson } from "./api";
import { inDesktopShell } from "./shell";
import { readServiceCrash, retryDesktopService } from "./opencode-runtime";
import { t } from "./i18n";

/**
 * How many probes in a row have to fail before the shell is asked to start
 * the service again.
 *
 * One failure is a hiccup — a write in flight, a busy port. Three in a row is
 * a service that is not coming back on its own.
 */
const FAILURES_BEFORE_RESTART = 3;

/** How often the service is asked whether it is still there. */
const PROBE_MS = 5_000;

/** A service that dies again straight away is a crash loop. */
const RESTART_COOLDOWN_MS = 30_000;

/**
 * How long a probe waits for an answer.
 *
 * A service that is dead refuses the connection at once. A service that is
 * *stuck* — its event loop held behind the store's write lock — accepts the
 * connection and never answers, so without a deadline the probe would wait
 * for ever and never notice. Dead and stuck have to look the same to the
 * probe, or one of them is never healed.
 */
const PROBE_TIMEOUT_MS = 3_000;

const [restarting, setRestarting] = createSignal(false);
const [crash, setCrash] = createSignal<string | undefined>();
let failures = 0;
let timer: ReturnType<typeof setInterval> | undefined;
let lastRestart = 0;

/**
 * Whether a run of failed probes means the shell should be asked to start the
 * service again.
 *
 * Kept apart from the probe itself so the decision can be tested without a
 * clock, a service, or a shell.
 */
export function shouldRestart(input: {
  /** probes in a row that failed */
  failures: number;
  /** a restart is already under way */
  restarting: boolean;
  /** how long since the last restart */
  msSinceLastRestart: number;
}): boolean {
  if (input.failures < FAILURES_BEFORE_RESTART) return false;
  if (input.restarting) return false;
  if (input.msSinceLastRestart < RESTART_COOLDOWN_MS) return false;
  return true;
}

/**
 * The service can stop answering while the window is open: it was killed, it
 * crashed on a promise nobody handled, or its event loop was stuck behind the
 * store's write lock. Nothing brought it back — the shell starts the service
 * at launch and when the launch screen's button is pressed, and nowhere else
 * — so the reader came back to a red line with no way out of it.
 *
 * So the page brings it back. The command has always existed and the launch
 * screen has always used it; what was missing was somebody calling it after a
 * service that had already run.
 */
export function watchLocalService(): void {
  if (timer || !inDesktopShell()) return;
  timer = setInterval(() => void probe(), PROBE_MS);
  void probe();
}

async function probe(): Promise<void> {
  if (!inDesktopShell()) return;
  try {
    await getJson("/connections", { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
    failures = 0;
    if (restarting()) setRestarting(false);
    if (crash()) setCrash(undefined);
    return;
  } catch {
    failures += 1;
    if (!shouldRestart({ failures, restarting: restarting(), msSinceLastRestart: Date.now() - lastRestart }))
      return;
    lastRestart = Date.now();
    setRestarting(true);
    // The reason the service stopped, if it wrote one down: the shell's own
    // file is about a service that never started, and only the service knows
    // about one that ran and then stopped.
    void readServiceCrash()
      .then((value) => setCrash(value?.detail))
      .catch(() => undefined);
    void retryDesktopService()
      .catch(() => undefined)
      .finally(() => {
        failures = 0;
        setRestarting(false);
      });
  }
}

/** The words the unreachable panels use, so every surface says the same thing. */
export function serviceUnreachableTitle(): string {
  return restarting() ? t("session.service_restarting") : t("session.service_unreachable");
}

export function serviceUnreachableDescription(): string {
  const reason = crash();
  if (reason) return reason;
  return restarting() ? t("session.service_restarting_hint") : t("session.service_unreachable_hint");
}
