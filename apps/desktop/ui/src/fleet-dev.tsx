import { createEffect, createResource, createSignal, For, onCleanup, Show } from "solid-js";
import { listAllDevProcesses, restartDevProcess, stopDevProcess, type DevProcess, type SessionRow } from "./api";
import { t } from "./i18n";
import { explain, fadeKeyed } from "./errors";
import { displayTitle } from "./session-title";
import { DevRow, DevRowDetail, ProcessLogs } from "./background-panel";
import { devRunning, stableDevRows } from "./dev-state";
import { Tip } from "./tip";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { Card } from "@/components/ui/card";
import { PageSectionHeader } from "@/components/ui/section-header";

/** How often the running time and an open log refresh. */
const TICK_MS = 1_000;

/** The action one row is waiting on, if any. */
type RowAction = "stop" | "restart";

/**
 * Every command left running, across every session.
 *
 * The per-session panel answers "what is this conversation running". This one
 * answers a different question — "what is on this machine" — which is the one
 * a reader asks when a port is taken, a build is eating CPU, or they are about
 * to close the app and want to know what closes with it.
 *
 * Nothing is filtered by the period tabs: a dev server started last week and
 * still up is exactly the thing worth seeing, so a date window would hide it.
 */
export function FleetDevSection(props: {
  sessions: SessionRow[];
  /** Bumped when the reader changes the overview's own filters. */
  refreshKey?: number;
  onOpenSession: (id: string) => void;
}) {
  const [now, setNow] = createSignal(Date.now());
  const [openId, setOpenId] = createSignal<string | null>(null);
  /**
   * One pending action per row, not one slot for the whole section.
   *
   * A restart can run as long as the service waits for the port (~30s), so a
   * single slot let a second row's stop overwrite the first row's pending
   * state: its spinner vanished, its buttons came back, and pressing them
   * started a second stop-and-spawn on a process that was already restarting.
   */
  const [actions, setActions] = createSignal<ReadonlyMap<string, RowAction>>(new Map());
  const [rowErrs, setRowErr] = fadeKeyed();
  const [lastProcesses, setLastProcesses] = createSignal<DevProcess[]>([]);

  const [processes, { refetch }] = createResource(
    () => props.refreshKey ?? 1,
    async () => {
      const rows = (await listAllDevProcesses()).processes;
      setLastProcesses(rows);
      return rows;
    },
  );

  createEffect(() => {
    const tick = setInterval(() => setNow(Date.now()), TICK_MS);
    // A process can exit without any surface having asked; this is the floor.
    const poll = setInterval(() => void refetch(), TICK_MS * 5);
    onCleanup(() => {
      clearInterval(tick);
      clearInterval(poll);
    });
  });

  createEffect(() => {
    const onStream = (ev: Event) => {
      const evt = (ev as CustomEvent<{ type?: string }>).detail;
      if (!evt?.type?.startsWith("dev.")) return;
      void refetch();
    };
    window.addEventListener("strata-stream-event", onStream);
    onCleanup(() => window.removeEventListener("strata-stream-event", onStream));
  });

  const titleOf = (sessionId: string): string => {
    const row = props.sessions.find((s) => s.summary.session_id === sessionId);
    if (!row) return sessionId;
    return displayTitle(row.title ?? row.summary.title) ?? t("common.untitled");
  };

  const live = () => lastProcesses().filter(devRunning);
  const rows = stableDevRows(live);

  const begin = (id: string, kind: RowAction) => {
    setRowErr(id, "");
    setActions((prev) => new Map(prev).set(id, kind));
  };

  const end = (id: string, kind: RowAction) => {
    // A newer action on the same row owns the slot; an older one's `finally`
    // must not take it away from the newer one.
    setActions((prev) => {
      if (prev.get(id) !== kind) return prev;
      const next = new Map(prev);
      next.delete(id);
      return next;
    });
  };

  const stop = async (id: string) => {
    begin(id, "stop");
    try {
      await stopDevProcess(id);
      void refetch();
    } catch (e) {
      setRowErr(id, explain(e, "error.devStop"));
    } finally {
      end(id, "stop");
    }
  };

  const restart = async (id: string) => {
    begin(id, "restart");
    try {
      await restartDevProcess(id);
      void refetch();
    } catch (e) {
      setRowErr(id, explain(e, "error.devRestart"));
    } finally {
      end(id, "restart");
    }
  };

  return (
    <Show when={live().length > 0 || processes.error}>
      <section>
        <PageSectionHeader label={t("fleet.dev")} count={live().length} />
        <Show when={processes.error}>
          <Show
            when={live().length > 0}
            fallback={
              <Card class="mt-2.5">
                <EmptyState
                  icon="alert"
                  tone="danger"
                  title={t("fleet.dev.failed")}
                  class="py-8"
                  action={
                    <Button variant="outline" size="sm" onClick={() => void refetch()}>
                      {t("session.retry")}
                    </Button>
                  }
                />
              </Card>
            }
          >
            <Card class="mt-2.5 flex items-center justify-between gap-3 px-3 py-2 text-xs text-muted-foreground" role="status">
              <span>{t("fleet.dev.stale")}</span>
              <Button variant="quiet" size="xs" onClick={() => void refetch()}>
                {t("session.retry")}
              </Button>
            </Card>
          </Show>
        </Show>
        <Show when={live().length > 0}>
          <Card as="ul" class="mt-2.5 divide-y divide-border overflow-hidden">
            <For each={rows()}>
              {(row) => (
                <li>
                  <DevRow
                    process={row.process()}
                    now={now()}
                    open={openId() === row.id}
                    onToggle={() => setOpenId(openId() === row.id ? null : row.id)}
                    busy={actions().has(row.id)}
                    restarting={actions().get(row.id) === "restart"}
                    onStop={() => void stop(row.id)}
                    onRestart={() => void restart(row.id)}
                    extra={
                      /* Outside the row, not inside it: a button nested in a
                          button is invalid markup and swallows the outer row's
                          click. */
                      <Tip
                        label={titleOf(row.process().session_id)}
                        class="max-w-[9rem] shrink-0"
                      >
                        <Button
                          type="button"
                          variant="quiet"
                          size="xs"
                          class="max-w-full px-1.5 text-2xs underline decoration-dotted underline-offset-2"
                          onClick={() => props.onOpenSession(row.process().session_id)}
                        >
                          {/* The name ends in an ellipsis, it does not lose both of
                              its ends. A button is an inline-flex box with its
                              label centred in it, so a name too long for the box
                              was cut on the left as well as the right; the ellipsis
                              belongs on the label, not on the button. */}
                          <span class="min-w-0 truncate">{titleOf(row.process().session_id)}</span>
                        </Button>
                      </Tip>
                    }
                  />
                  <Show when={rowErrs()[row.id]}>
                    {(text) => <p class="px-3 pb-1 text-2xs text-destructive">{text()}</p>}
                  </Show>
                  <Show when={openId() === row.id}>
                    <DevRowDetail process={row.process()} />
                    <ProcessLogs processId={row.id} running={devRunning(row.process())} />
                  </Show>
                </li>
              )}
            </For>
          </Card>
        </Show>
      </section>
    </Show>
  );
}
