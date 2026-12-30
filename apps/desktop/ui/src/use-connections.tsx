import { createEffect, createResource, createSignal, For, on, onCleanup, Show } from "solid-js";
import {
  backendLabel,
  connectBackend,
  disconnectBackend,
  forgetBackend,
  getJson,
  getJsonWhenUp,
  type ConnectionAttempt,
  type ConnectionsResponse,
} from "./api";
import { settled } from "./resource";
import { staleSyncTicks } from "./sync-events";
import { backendHeadline, viewPhase, type ViewPhase } from "./connection-status";
import { explain, fadeSignal } from "./errors";
import { shortStamp, t } from "./i18n";
import { Icon } from "./icons";
import { Tip } from "./tip";
import { readDiagnosticErrors } from "./diagnostics-api";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { EmptyState } from "@/components/ui/empty-state";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { RowButton } from "@/components/ui/row-button";
import { cn } from "@/lib/utils";

const NEW_CONN_KEY = "strata.newSessionConnection";
export const MANUAL_SYNC_MIN_MS = 1_000;

export function endpointHost(url: string): string {
  if (url.startsWith("acp://")) return url.slice("acp://".length);
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/**
 * The shortest form of an address that still tells two instances apart.
 *
 * Local backends are nearly all loopback, and every one of them reads
 * `127.0.0.1:<port>` — the host is the part that never varies and the port is
 * the whole identity, so a row that shows the host too has spent its width on
 * nothing. A remote address keeps its host, because there it is the part that
 * repeats.
 */
export function endpointShort(url: string): string {
  const host = endpointHost(url);
  const name = host.toLowerCase();
  const loopback =
    host.startsWith("127.") ||
    name === "localhost" ||
    name.startsWith("localhost:") ||
    host.startsWith("[::1]:");
  if (!loopback) return host;
  const colon = host.lastIndexOf(":");
  const port = colon === -1 ? "" : host.slice(colon + 1);
  return /^\d+$/.test(port) ? port : host;
}
/**
 * Everything the sidebar knows about backends: the connection list, the
 * connect form, which connection a new session lands on, and per-connection
 * sync progress replayed from the stream.
 */
export function useConnections(opts: {
  currentDir: () => string | undefined;
  onChanged: () => void;
  /** Every sync is over, however it ended: the last tick is gone. */
  onSyncOver?: () => void;
}) {
  // The first read waits out the race with the service coming up. A fetch that
  // fails in that race is not "no backend" — concluding that paints the
  // disconnected sentence over a launch that has not answered yet.
  let opened = false;
  const [conns, { refetch: refetchConns }] = createResource(() => {
    const load = opened
      ? getJson<ConnectionsResponse>("/connections")
      : getJsonWhenUp<ConnectionsResponse>("/connections");
    opened = true;
    return load;
  });
  const phase = (): ViewPhase => viewPhase(settled(conns), conns.error);
  const connected = () => phase() === "connected";
  const attempts = () => settled(conns)?.attempts ?? [];
  const failedAttempts = () => attempts().filter((attempt) => attempt.phase === "failed");

  // Boot can give up between the 12s polls. While something is still being
  // dialed, reread often enough that the failure shows when the dialing stops.
  createEffect(() => {
    if (phase() !== "attaching") return;
    const timer = setInterval(() => void refetchConns(), 500);
    onCleanup(() => clearInterval(timer));
  });

  const [connErr, setConnErr] = fadeSignal("");
  const [connUrl, setConnUrl] = createSignal("");
  const [connName, setConnName] = createSignal("");
  const [connKind, setConnKind] = createSignal<"opencode" | "acp">("opencode");
  const [connCmd, setConnCmd] = createSignal("");
  const [connUser, setConnUser] = createSignal("");
  const [connPass, setConnPass] = createSignal("");
  const [connecting, setConnecting] = createSignal(false);

  const readNewConn = (): string | null => {
    try {
      return localStorage.getItem(NEW_CONN_KEY);
    } catch {
      return null;
    }
  };
  const [newConn, setNewConn] = createSignal<string | null>(readNewConn());
  const chooseNewConn = (id: string) => {
    setNewConn(id);
    try {
      localStorage.setItem(NEW_CONN_KEY, id);
    } catch {
      // Storage may be unavailable; keep the selection in memory for this window.
    }
  };
  const newSessionConnection = () => {
    const list = settled(conns)?.connections ?? [];
    return list.find((c) => c.id === newConn())?.id ?? list[0]?.id;
  };

  const connect = async () => {
    setConnErr("");
    setConnecting(true);
    const kind = connKind();
    try {
      const words = connCmd().trim().split(/\s+/).filter(Boolean);
      const id = await connectBackend(
        kind === "acp"
          ? {
              backend: "acp",
              command: words[0]!,
              args: words.slice(1),
              cwd: opts.currentDir(),
              name: connName().trim() || undefined,
            }
          : {
              baseUrl: connUrl().trim(),
              name: connName().trim() || undefined,
              username: connUser() || undefined,
              password: connPass() || undefined,
              placement: "external",
            },
      );
      chooseNewConn(id);
      setConnUrl("");
      setConnCmd("");
      setConnName("");
      setConnUser("");
      setConnPass("");
      refetchConns();
      opts.onChanged();
      window.dispatchEvent(new Event("strata-connections"));
      return true;
    } catch (e) {
      setConnErr(explain(e, kind === "acp" ? "error.acp" : "error.connect"));
      return false;
    } finally {
      setConnecting(false);
    }
  };

  const disconnect = (id: string) => {
    setConnErr("");
    void disconnectBackend(id).then(() => {
      refetchConns();
      window.dispatchEvent(new Event("strata-connections"));
    }).catch((error) => setConnErr(explain(error, "error.disconnect")));
  };

  const forget = (endpoint: string) => {
    setConnErr("");
    void forgetBackend(endpoint).then(() => {
      refetchConns();
      window.dispatchEvent(new Event("strata-connections"));
    }).catch((error) => setConnErr(explain(error, "error.forget")));
  };

  /**
   * Backend sync progress per connection. `started`/`progress`/`finished`
   * arrive over the stream; the strip only appears once a sync outlives a
   * short grace period, so the steady-state poll — over in a blink — never
   * flashes it.
   */
  const [syncTicks, setSyncTicks] = createSignal<ReadonlyMap<string, { done: number; total: number }>>(
    new Map(),
  );
  const [syncShown, setSyncShown] = createSignal(false);
  let syncGrace: ReturnType<typeof setTimeout> | undefined;

  /**
   * The check that finds a tick the stream lost.
   *
   * `sync.finished` rides the socket. A socket that breaks in the middle of a
   * sync never delivers it, and the tick then holds everything still for
   * good: the pull stays off, the transcript's own events are dropped, and
   * the spinner never stops.
   *
   * So a tick that is still up is checked against the service, which is the
   * authority. The read has to be a request of its own, issued after the
   * `sync.started` that made the tick: the snapshot in hand may have been
   * taken before that and would answer `idle` for a sync that is running —
   * which would clear a live sync and let the token total climb again, row
   * by row. The service writes the sync into `activeSyncs` before it
   * broadcasts `sync.started`, so a request that leaves after the tick
   * exists reads the truth.
   */
  const reconcileTicks = async () => {
    // Only the ids this read can speak for: a tick that appeared while the
    // request was in flight is younger than the rows it answers.
    const ids = [...syncTicks().keys()];
    if (ids.length === 0) return;
    let rows: ConnectionsResponse;
    try {
      rows = await getJson<ConnectionsResponse>("/connections");
    } catch {
      return; // the service is unreachable; the next tick asks again
    }
    const known = new Map(ids.map((id) => [id, true]));
    for (const id of staleSyncTicks(known, rows.connections)) dropTick(id);
  };

  /**
   * The check runs while a tick is up. It starts with the first tick and
   * stops with the last, rather than through an effect: a progress event
   * arrives often enough that an effect reading the ticks would rebuild the
   * timer before it ever fired.
   */
  let reconcileTimer: ReturnType<typeof setInterval> | undefined;
  const stopReconciling = () => {
    if (!reconcileTimer) return;
    clearInterval(reconcileTimer);
    reconcileTimer = undefined;
  };
  const startReconciling = () => {
    if (reconcileTimer) return;
    reconcileTimer = setInterval(() => void reconcileTicks(), 1_000);
  };
  onCleanup(stopReconciling);

  /**
   * A tick goes away — the service said the sync finished, or the tick was
   * found stale. Either way the last one to go is the moment the reader gets
   * the list back: the strip comes down and everything is read once more.
   */
  const dropTick = (id: string) => {
    const next = new Map(syncTicks());
    next.delete(id);
    setSyncTicks(next);
    if (next.size > 0) return;
    clearTimeout(syncGrace);
    setSyncShown(false);
    stopReconciling();
    // The list is held still while any sync runs; reread once, when the
    // last one is over, rather than on every connection's finish.
    opts.onChanged();
    opts.onSyncOver?.();
  };

  const onSyncEvent = (evt: { type?: string; connection_id?: string; done?: number; total?: number }) => {
    const id = evt.connection_id ?? "";
    if (evt.type === "sync.finished") {
      dropTick(id);
      return;
    }
    const idle = syncTicks().size === 0;
    const next = new Map(syncTicks());
    next.set(id, { done: evt.done ?? 0, total: evt.total ?? 0 });
    setSyncTicks(next);
    startReconciling();
    if (idle) syncGrace = setTimeout(() => setSyncShown(true), 1_500);
  };
  const clearSyncGrace = () => clearTimeout(syncGrace);

  /**
   * A sync the reader asked for from the footer.
   *
   * The background pull is slow on purpose, so the dot is a way to have one
   * now. It answers on its own: a sync that finds nothing new is no longer
   * announced over the stream, and a click that changed nothing on screen
   * reads as a click that did not land. The pull itself lives with the
   * window, which owns the lists it rereads, and binds itself here.
   */
  const [lastPullAt, setLastPullAt] = createSignal<number>();
  const [manualSync, setManualSync] = createSignal<ManualSync>();
  let manualFade: ReturnType<typeof setTimeout> | undefined;
  let manualSettle: ReturnType<typeof setTimeout> | undefined;
  let manualGeneration = 0;
  let manualStartedAt = 0;
  const startManualSync = () => {
    manualGeneration += 1;
    manualStartedAt = Date.now();
    clearTimeout(manualSettle);
    clearTimeout(manualFade);
    setManualSync({ phase: "running" });
  };
  const settleManualSync = (result: Exclude<ManualSync, { phase: "running" }>) => {
    const generation = manualGeneration;
    const remaining = Math.max(0, MANUAL_SYNC_MIN_MS - (Date.now() - manualStartedAt));
    clearTimeout(manualSettle);
    clearTimeout(manualFade);
    const settle = () => {
      if (generation !== manualGeneration) return;
      setManualSync(result);
      manualFade = setTimeout(() => setManualSync(undefined), 4_000);
    };
    if (remaining === 0) settle();
    else manualSettle = setTimeout(settle, remaining);
  };
  onCleanup(() => {
    clearTimeout(manualSettle);
    clearTimeout(manualFade);
  });
  let pullNow: (() => void) | undefined;
  const bindSyncNow = (fn: () => void) => {
    pullNow = fn;
  };
  const syncNow = () => pullNow?.();

  /**
   * The snapshot's own sync flag, for the gap the stream cannot cover.
   * `syncTicks` is fed by `sync.*` events, but a conn is listed before its
   * sync starts and the socket attaches later still — a sync that fires in
   * between produces no events this window can see. While the snapshot says
   * busy and the ticks are quiet, reread until one side catches up.
   */
  const syncBusy = () =>
    (settled(conns)?.connections ?? []).some((c) => c.sync === "starting" || c.sync === "syncing");
  createEffect(() => {
    if (!syncBusy() || syncTicks().size > 0) return;
    const timer = setInterval(() => void refetchConns(), 1_000);
    onCleanup(() => clearInterval(timer));
  });

  return {
    conns,
    refetchConns,
    phase,
    attempts,
    failedAttempts,
    connected,
    connUrl,
    setConnUrl,
    connName,
    setConnName,
    connKind,
    setConnKind,
    connCmd,
    setConnCmd,
    connUser,
    setConnUser,
    connPass,
    setConnPass,
    connErr,
    setConnErr,
    connecting,
    connect,
    disconnect,
    forget,
    chooseNewConn,
    newSessionConnection,
    syncTicks,
    syncShown,
    syncBusy,
    onSyncEvent,
    clearSyncGrace,
    reconcileTicks,
    lastPullAt,
    setLastPullAt,
    manualSync,
    startManualSync,
    settleManualSync,
    bindSyncNow,
    syncNow,
  };
}

export type ConnectionsCtl = ReturnType<typeof useConnections>;

export type ManualSync = { phase: "running" } | { phase: "done"; imported: number } | { phase: "failed" };

/** In the footer only the exception earns a word: a server on another machine. */
function tierMark(tier: "local" | "remote" | undefined): string {
  return tier === "remote" ? t("connect.tier.remote") : "";
}

/** What the footer's dot says: the sync that is running, the answer to a click, or the offer of one. */
export function syncDotLabel(
  syncText: string | undefined,
  manual: ManualSync | undefined,
  lastPullAt: number | undefined,
): string {
  if (syncText) return syncText;
  if (manual?.phase === "running") return t("sidebar.sync.busy");
  if (manual?.phase === "failed") return t("sidebar.sync.failed");
  if (manual?.phase === "done") {
    return manual.imported > 0 ? t("sidebar.sync.done", { count: manual.imported }) : t("sidebar.sync.upToDate");
  }
  if (lastPullAt === undefined) return t("sidebar.sync.now");
  const time = shortStamp(lastPullAt);
  return `${t("sidebar.sync.now")} · ${t("sidebar.sync.last", { time })}`;
}

function attemptLine(attempt: ConnectionAttempt): string {
  return endpointShort(attempt.endpoint);
}

const HEADLINE_KEY = {
  connecting: "sidebar.backend.connecting",
  failed: "sidebar.backend.failed",
  missing: "sidebar.backend.missing",
  unreachable: "error.serviceUnreachable",
  none: "sidebar.backend.none",
} as const;

/**
 * The sidebar's bottom strip: live backend status on the left, global settings
 * on the right.
 *
 * Clicking the connection status opens a compact popover with the active
 * endpoints, an explicit "Sync now" action, and a link to manage connections
 * in Settings. When offline, clicking the status row goes straight to
 * connection settings. The gear always opens Settings itself rather than a
 * hardcoded sub-section.
 */
export function ConnectionsFooter(props: { conns: ConnectionsCtl }) {
  const c = () => props.conns;
  const [open, setOpen] = createSignal(false);
  const headline = () => backendHeadline(c().phase());
  const headlineTone = () =>
    headline() === "failed" || headline() === "unreachable" ? "text-destructive" : "text-muted-foreground";
  const [diagReason, setDiagReason] = createSignal<string | undefined>();
  createEffect(
    on(
      () => [c().connected(), headline()] as const,
      ([connected, h]) => {
        if (!connected) setOpen(false);
        if (connected || (h !== "failed" && h !== "unreachable")) {
          setDiagReason(undefined);
          return;
        }
        void readDiagnosticErrors({ code: "backend.unreachable", since: "24h" })
          .then((res) => setDiagReason(res.errors[0]?.sample.message))
          .catch(() => setDiagReason(undefined));
      },
    ),
  );
  const failureReason = () =>
    c().connErr() ||
    c().attempts?.().find((a) => a.phase === "failed" && a.error)?.error ||
    diagReason();

  const connections = () => settled(c().conns)?.connections ?? [];
  const primary = () => connections()[0];
  const tickFor = (id: string) => (c().syncShown() ? c().syncTicks().get(id) : undefined);
  const syncTextFor = (id: string) => {
    const tick = tickFor(id);
    if (!tick) return undefined;
    return tick.total > 0
      ? t("sidebar.sync.progress", { done: tick.done, total: tick.total })
      : t("sidebar.sync.scanning");
  };
  const activeSyncText = () => {
    for (const conn of connections()) {
      const text = syncTextFor(conn.id);
      if (text) return text;
    }
    return undefined;
  };
  const spinning = () => activeSyncText() !== undefined || c().manualSync()?.phase === "running";
  const syncStatusLabel = () => syncDotLabel(activeSyncText(), c().manualSync(), c().lastPullAt());
  const syncActionLabel = () => {
    const live = activeSyncText();
    if (live) return live;
    const manual = c().manualSync();
    if (manual?.phase === "running") return t("sidebar.sync.busy");
    if (manual?.phase === "failed") return t("sidebar.sync.failed");
    if (manual?.phase === "done") {
      return manual.imported > 0 ? t("sidebar.sync.done", { count: manual.imported }) : t("sidebar.sync.upToDate");
    }
    return t("sidebar.sync.now");
  };

  return (
    <div class="border-t border-border px-2 py-1">
      <Show when={failureReason() && !c().connected()}>
        <p class="mb-1 truncate px-1.5 font-mono text-2xs text-destructive" title={failureReason()}>
          {failureReason()}
        </p>
      </Show>
      <div class="flex min-h-7 items-center gap-1">
        <div class="min-w-0 flex-1">
          <Show
            when={c().connected()}
            fallback={
              <Tip label={t("sidebar.backend.manage")} class="flex w-full min-w-0">
                <RowButton
                  data-footer-offline=""
                  class={cn("h-7 min-w-0 px-1.5 py-0 text-xs hover:bg-secondary/60", headlineTone())}
                  onClick={() => {
                    location.hash = "/settings/backends";
                  }}
                >
                  <span
                    aria-hidden="true"
                    class={cn(
                      "size-1.5 shrink-0 rounded-full",
                      headline() === "failed" || headline() === "unreachable"
                        ? "bg-destructive"
                        : headline() === "connecting"
                          ? "bg-status-pending motion-safe:animate-pulse"
                          : "bg-muted-foreground/45",
                    )}
                  />
                  <span class="truncate">{t(HEADLINE_KEY[headline()])}</span>
                </RowButton>
              </Tip>
            }
          >
            <Popover open={open()} onOpenChange={setOpen} placement="top-start" gutter={6}>
              <Tip label={syncStatusLabel()} disabled={open()} class="flex max-w-full min-w-0">
                <PopoverTrigger
                  data-footer-status=""
                  aria-busy={spinning()}
                  class="h-7 max-w-full min-w-0 justify-start gap-2 rounded-md px-1.5 text-xs font-normal text-foreground/90 hover:bg-secondary/70 data-[expanded]:bg-secondary/80"
                >
                  <Show
                    when={spinning()}
                    fallback={<span aria-hidden="true" class="size-1.5 shrink-0 rounded-full bg-status-active" />}
                  >
                    <span
                      aria-hidden="true"
                      class="size-3 shrink-0 rounded-full border-2 border-muted-foreground/25 border-t-foreground motion-safe:animate-spin"
                    />
                  </Show>
                  <span class="min-w-0 truncate">
                    {primary() ? backendLabel(primary()!.backend) : ""}
                    <Show when={tierMark(primary()?.tier)}>
                      {(word) => <span class="text-2xs text-muted-foreground"> {word()}</span>}
                    </Show>
                  </span>
                  <Show when={connections().length > 1}>
                    <span class="shrink-0 rounded bg-secondary px-1 text-2xs tabular-nums text-muted-foreground">
                      +{connections().length - 1}
                    </span>
                  </Show>
                </PopoverTrigger>
              </Tip>
              <PopoverContent class="w-64 p-1.5" aria-label={t("settings.section.backends")}>
                <div class="space-y-1 px-1.5 py-1">
                  <For each={connections()}>
                    {(conn) => {
                      const connSync = () => syncTextFor(conn.id);
                      return (
                        <div class="flex items-start gap-2 py-0.5">
                          <Show
                            when={connSync() !== undefined}
                            fallback={
                              <span
                                aria-hidden="true"
                                class="mt-1.5 size-1.5 shrink-0 rounded-full bg-status-active"
                              />
                            }
                          >
                            <span
                              aria-hidden="true"
                              class="mt-0.5 size-3 shrink-0 rounded-full border-2 border-muted-foreground/25 border-t-foreground motion-safe:animate-spin"
                            />
                          </Show>
                          <div class="min-w-0 flex-1">
                            <p class="truncate text-xs font-medium text-foreground">
                              {conn.name || backendLabel(conn.backend)}
                              <Show when={tierMark(conn.tier)}>
                                {(word) => (
                                  <span class="ml-1 font-normal text-2xs text-muted-foreground">{word()}</span>
                                )}
                              </Show>
                            </p>
                            <p
                              class="truncate font-mono text-2xs text-muted-foreground"
                              title={endpointHost(conn.baseUrl)}
                            >
                              {endpointHost(conn.baseUrl)}
                            </p>
                            <Show when={connSync()}>
                              {(text) => <p class="mt-0.5 truncate text-2xs text-muted-foreground">{text()}</p>}
                            </Show>
                          </div>
                        </div>
                      );
                    }}
                  </For>
                </div>
                <div class="my-1 border-t border-border/70" />
                <RowButton
                  data-footer-sync=""
                  aria-busy={spinning()}
                  aria-label={syncStatusLabel()}
                  class="py-1.5 text-xs text-foreground hover:bg-secondary/80"
                  onClick={() => c().syncNow()}
                >
                  <Icon
                    name="refresh"
                    class={cn("size-3.5 shrink-0 text-muted-foreground", spinning() && "motion-safe:animate-spin")}
                  />
                  <span class="min-w-0 flex-1 truncate">{syncActionLabel()}</span>
                  <Show when={!activeSyncText() && !c().manualSync() && c().lastPullAt() !== undefined}>
                    <span class="shrink-0 text-2xs tabular-nums text-muted-foreground">
                      {shortStamp(c().lastPullAt()!)}
                    </span>
                  </Show>
                </RowButton>
                <RowButton
                  data-footer-manage=""
                  class="py-1.5 text-xs text-foreground hover:bg-secondary/80"
                  onClick={() => {
                    setOpen(false);
                    location.hash = "/settings/backends";
                  }}
                >
                  <Icon name="server" class="size-3.5 shrink-0 text-muted-foreground" />
                  <span class="min-w-0 flex-1 truncate">{t("sidebar.backend.manage")}</span>
                  <Icon name="chevron-right" class="size-3 shrink-0 text-muted-foreground/70" />
                </RowButton>
              </PopoverContent>
            </Popover>
          </Show>
        </div>
        <Tip label={t("settings.open")}>
          <Button
            variant="icon"
            size="icon-xs"
            class="shrink-0 text-muted-foreground"
            aria-label={t("settings.open")}
            onClick={() => {
              location.hash = "/settings";
            }}
          >
            <Icon name="gear" class="size-3.5" />
          </Button>
        </Tip>
      </div>
    </div>
  );
}


/**
 * The phase as both of its renderings need it: the full-page state and the row
 * above a page that has something to show anyway.
 */
function connectionState(conns: ConnectionsCtl) {
  const phase = () => conns.phase();
  return {
    phase,
    connecting: () => phase() === "pending" || phase() === "attaching",
    failed: () => phase() === "failed",
    missing: () => phase() === "missing",
    unreachable: () => phase() === "unreachable",
  };
}

/**
 * The fleet page when nothing is connected yet.
 *
 * Same phase as the footer. The connect button appears once we know a person
 * has to do something — not while the first read is still in flight, and not
 * while a backend is still being dialed.
 */
export function ConnectionEmpty(props: { conns: ConnectionsCtl }) {
  const { phase, connecting, failed, missing, unreachable } = connectionState(props.conns);
  const title = () =>
    connecting()
      ? t("action.attachingBackend")
      : failed()
        ? t("sidebar.backend.failed")
        : missing()
          ? t("sidebar.backend.missing")
          : unreachable()
            ? t("error.serviceUnreachable")
            : t("sidebar.backend.none");
  const description = () => {
    if (connecting()) return t("fleet.hint.connecting");
    if (failed()) {
      const targets = props.conns.failedAttempts().map(attemptLine).join("  ");
      return targets ? `${targets} ${t("fleet.hint.failed")}` : t("fleet.hint.failed");
    }
    if (missing()) return t("settings.opencode.missing");
    if (phase() === "idle") return t("fleet.hint.disconnected", { section: t("settings.section.backends") });
    return undefined;
  };
  return (
    <EmptyState
      icon={failed() || unreachable() ? "alert" : "plug"}
      tone={failed() || unreachable() ? "danger" : "neutral"}
      title={title()}
      description={description()}
      action={
        failed() || phase() === "idle" ? (
          <Button
            onClick={() => {
              location.hash = "/settings/backends";
            }}
          >
            {t("startup.settings")}
          </Button>
        ) : missing() ? (
          <a
            href="https://opencode.ai"
            target="_blank"
            rel="noreferrer"
            class="text-xs text-muted-foreground transition-colors hover:text-foreground"
          >
            {t("settings.opencode.install")}
          </a>
        ) : undefined
      }
    />
  );
}

/**
 * The same fact as `ConnectionEmpty`, as a row above a page that has something
 * to show anyway.
 *
 * The startup gate offers 「查看本地记录」, and the sessions, the usage
 * and the background processes on this machine are all readable without a
 * backend. Answering that offer with the full-page state hid every one of them
 * behind a screen about the thing the reader had just declined to wait for —
 * a window with hundreds of sessions in the sidebar and nothing in the main
 * pane. So the state moves into the page instead of replacing it, and only a
 * window with no local history at all still gets the full-page version.
 */
export function ConnectionNotice(props: { conns: ConnectionsCtl }) {
  const { connecting, failed, missing, unreachable } = connectionState(props.conns);
  const label = () =>
    connecting()
      ? t("action.attachingBackend")
      : failed()
        ? t("sidebar.backend.failed")
        : missing()
          ? t("sidebar.backend.missing")
          : unreachable()
            ? t("error.serviceUnreachable")
            : t("sidebar.backend.none");
  return (
    <Card
      class="flex items-center justify-between gap-3 px-3 py-2 text-xs text-muted-foreground"
      role="status"
    >
      <span class="flex min-w-0 items-center gap-2">
        <Icon name={failed() || unreachable() ? "alert" : "plug"} class="size-3.5 shrink-0" />
        <span class="min-w-0">{`${label()} · ${t("fleet.notice.local")}`}</span>
      </span>
      {/* Nothing to press while a backend is still being dialed: the footer
          already says the same thing and the read is not over yet. */}
      <Show when={!connecting()}>
        <Button
          variant="quiet"
          size="xs"
          onClick={() => {
            location.hash = "/settings/backends";
          }}
        >
          {t("startup.settings")}
        </Button>
      </Show>
    </Card>
  );
}
