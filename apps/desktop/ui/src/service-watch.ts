import { createSignal } from "solid-js";
import { getJson } from "./api";
import { inDesktopShell } from "./shell";
import { readServiceCrash, retryDesktopService } from "./opencode-runtime";
import { t } from "./i18n";

/**
 * How many refused probes in a row before the shell is asked to start the
 * service again.
 *
 * A refusal is immediate: nothing is listening. One is a hiccup. Three in a
 * row is a service that is not coming back on its own.
 */
const DEAD_BEFORE_RESTART = 3;

/**
 * How many timed-out probes in a row before the same restart.
 *
 * A timeout means the connection was accepted and then not answered. That is
 * what the first sync after an upgrade looks like — one process, one store
 * lock, a crawl that runs for seconds — and it is also what a stuck event
 * loop looks like. Killing at the first sign of it took the transcript down
 * and aborted the run the reader had just sent. The same patience the
 * OpenCode watchdog gives a busy server: at five seconds between probes this
 * is about two minutes, which a slow start survives and a wedged process
 * does not.
 */
const SLOW_BEFORE_RESTART = 24;

/** How often the service is asked whether it is still there. */
const PROBE_MS = 5_000;

/** A service that dies again straight away is a crash loop. */
const RESTART_COOLDOWN_MS = 30_000;

/**
 * How long a probe waits for an answer.
 *
 * A service that is dead refuses the connection at once. A service that is
 * busy accepts it and answers late. The deadline is what tells those apart:
 * without one, a stuck loop would wait forever and never be noticed, and
 * with one that is counted like a refusal, a slow start is killed.
 */
const PROBE_TIMEOUT_MS = 3_000;

/**
 * Whether a failed probe means the process is gone, or merely not answering
 * yet.
 *
 * The probe's own deadline is the only abort it uses, so a timeout or an
 * abort is the slow case. Everything else — the connection refused, the
 * failure named "Failed to fetch" — is a process that is not there.
 */
export function probeFailure(error: unknown): "dead" | "slow" {
  const name =
    error instanceof Error
      ? error.name
      : typeof error === "object" && error !== null && "name" in error
        ? String((error as { name: unknown }).name)
        : "";
  if (name === "TimeoutError" || name === "AbortError") return "slow";
  return "dead";
}

const [restarting, setRestarting] = createSignal(false);
const [crash, setCrash] = createSignal<string | undefined>();
let dead = 0;
let slow = 0;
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
  /** probes in a row that failed the same way */
  failures: number;
  /** how many of those are enough; a refusal is few, a timeout is many */
  limit?: number;
  /** a restart is already under way */
  restarting: boolean;
  /** how long since the last restart */
  msSinceLastRestart: number;
}): boolean {
  if (input.failures < (input.limit ?? DEAD_BEFORE_RESTART)) return false;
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
    dead = 0;
    slow = 0;
    if (restarting()) setRestarting(false);
    if (crash()) setCrash(undefined);
    return;
  } catch (err) {
    const kind = probeFailure(err);
    // The other streak is a different fact. A timeout after a refusal is the
    // service coming back and being busy, not three deaths.
    if (kind === "slow") {
      slow += 1;
      dead = 0;
    } else {
      dead += 1;
      slow = 0;
    }
    const failures = kind === "slow" ? slow : dead;
    const limit = kind === "slow" ? SLOW_BEFORE_RESTART : DEAD_BEFORE_RESTART;
    if (
      !shouldRestart({
        failures,
        limit,
        restarting: restarting(),
        msSinceLastRestart: Date.now() - lastRestart,
      })
    )
      return;
    lastRestart = Date.now();
    setRestarting(true);
    // The reason first. The replacement deletes the note as it starts, and
    // reading it in parallel with that start is how the reason went missing.
    const noted = await readServiceCrash().catch(() => undefined);
    if (noted?.detail) setCrash(noted.detail);
    void retryDesktopService({ force: true })
      .catch(() => undefined)
      .finally(() => {
        dead = 0;
        slow = 0;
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
