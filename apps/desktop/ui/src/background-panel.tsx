import { createEffect, createMemo, createSignal, For, onCleanup, Show, type JSX, type Resource } from "solid-js";
import { folderLabel, readDevLogs, type DevLogLine, type DevProcess } from "./api";
import { copyText } from "./clipboard";
import { EmptyState } from "@/components/ui/empty-state";
import {
  devLogLineClass,
  devPortUrl,
  devRunning,
  dotClass,
  shortStateLabel,
  sortDevProcesses,
  stableDevRows,
  stateClass,
  stateLabel,
} from "./dev-state";
import { t } from "./i18n";
import { Icon } from "./icons";
import { explain, fadeKeyed, fadeSignal } from "./errors";
import { fmtLatency } from "./transcript-format";
import { Button } from "@/components/ui/button";
import { RowButton } from "@/components/ui/row-button";
import { Tip } from "./tip";
import { settled } from "./resource";

/** How often the running time and an open running log refresh. */
const TICK_MS = 1_000;
/** Distance from the log bottom that still counts as following the tail. */
const FOLLOW_SLACK_PX = 24;

/**
 * One line per process: an expand mark, a status dot, the command, and the
 * number that keeps moving. Everything else — the pid, the working directory,
 * the error it died with — sits one click away in the detail well beside its
 * logs, where it cannot crowd the row.
 *
 * Shared with the fleet overview: the two lists ask different questions but a
 * process looks the same in both, so the row lives here once.
 */
export function DevRow(props: {
  process: DevProcess;
  now: number;
  open: boolean;
  onToggle: () => void;
  busy: boolean;
  restarting?: boolean;
  onStop: () => void;
  onRestart?: () => void;
  /** Only finished records can be dropped; a running row has no such action. */
  onDelete?: () => void;
  /** An action that rides beside Stop — the fleet row's session link. */
  extra?: JSX.Element;
}) {
  const p = () => props.process;
  const running = () => devRunning(p());
  const portUrl = () => (running() ? devPortUrl(p().port) : undefined);

  return (
    <div class="flex items-center gap-1 px-2 py-0.5">
      <RowButton
        aria-expanded={props.open}
        onClick={props.onToggle}
        class="min-w-0 flex-1 gap-1.5 px-1 py-1 hover:bg-secondary"
      >
        <Icon
          name="chevron"
          class={`size-3 shrink-0 text-faint-foreground transition-transform ${props.open ? "" : "-rotate-90"}`}
        />
        <span
          class={`size-1.5 shrink-0 rounded-full ${dotClass(p())}`}
          title={stateLabel(p())}
        />
        <span class="min-w-0 flex-1 truncate font-mono text-xs" title={p().command}>
          {p().command}
        </span>
        <Show
          when={running()}
          fallback={
            <span class={`shrink-0 text-2xs ${stateClass(p())}`} title={stateLabel(p())}>
              {shortStateLabel(p())}
            </span>
          }
        >
          <span class="shrink-0 text-2xs tabular-nums text-muted-foreground">
            {fmtLatency(Math.max(0, props.now - p().started_at))}
          </span>
        </Show>
      </RowButton>
      <Show when={portUrl()}>
        {(url) => (
          <Tip label={t("dev.openPort", { url: url() })}>
            <a
              href={url()}
              target="_blank"
              rel="noopener noreferrer"
              class="inline-flex shrink-0 items-center rounded bg-secondary/70 px-1.5 py-0.5 font-mono text-2xs tabular-nums text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              :{p().port}
            </a>
          </Tip>
        )}
      </Show>
      {props.extra}
      <Show when={props.onRestart}>
        <Tip label={props.restarting ? t("dev.restarting") : t("dev.restart")}>
          <Button
            type="button"
            variant="icon"
            size="icon-2xs"
            class="shrink-0"
            aria-label={props.restarting ? t("dev.restarting") : t("dev.restart")}
            disabled={props.busy}
            onClick={props.onRestart}
          >
            <Icon name="refresh" class={`size-3 ${props.restarting ? "animate-spin" : ""}`} />
          </Button>
        </Tip>
      </Show>
      <Show
        when={running()}
        fallback={
          <Show when={props.onDelete}>
            <Tip label={t("dev.forget")}>
              <Button
                type="button"
                variant="icon"
                size="icon-2xs"
                class="shrink-0"
                aria-label={t("dev.forget")}
                disabled={props.busy}
                onClick={props.onDelete}
              >
                <Icon name="trash" class="size-3" />
              </Button>
            </Tip>
          </Show>
        }
      >
        <Tip label={props.busy && !props.restarting ? t("dev.stopping") : t("dev.stop")}>
          <Button
            type="button"
            variant="icon"
            size="icon-2xs"
            class="shrink-0"
            aria-label={props.busy && !props.restarting ? t("dev.stopping") : t("dev.stop")}
            disabled={props.busy}
            onClick={props.onStop}
          >
            <Icon name="stop" class="size-3" />
          </Button>
        </Tip>
      </Show>
    </div>
  );
}

/**
 * What the collapsed row left out: the full state explanation, the pid a reader
 * needs for `kill`, the working directory, the port, and any startup error.
 * Sits between the row and its log so the click that opened the log opens the
 * context too without duplicating the log's last line.
 */
export function DevRowDetail(props: { process: DevProcess }) {
  const p = () => props.process;
  const cwd = () => p().cwd?.trim();
  const portUrl = () => (devRunning(p()) ? devPortUrl(p().port) : undefined);

  return (
    <div class="space-y-1 px-3 pb-1.5 pt-1 text-2xs text-muted-foreground">
      <div class="flex flex-wrap items-center gap-x-2 gap-y-0.5">
        <span class={stateClass(p())}>{stateLabel(p())}</span>
        <Show when={p().pid !== undefined}>
          <span class="font-mono tabular-nums">{t("dev.pid", { pid: p().pid ?? 0 })}</span>
        </Show>
        <Show when={p().port !== undefined && !portUrl()}>
          <span class="font-mono tabular-nums">:{p().port}</span>
        </Show>
        <Show when={cwd()}>
          {(dir) => (
            <span class="min-w-0 truncate font-mono text-muted-foreground/80" title={dir()}>
              {folderLabel(dir())}
            </span>
          )}
        </Show>
      </div>
      <Show when={p().error}>
        <p class="break-words text-destructive">{p().error}</p>
      </Show>
    </div>
  );
}

/** The action one row is waiting on, if any. */
type RowAction = "stop" | "restart" | "delete";

/**
 * What a partly successful clear leaves behind: how many records went, how
 * many stayed, and the one reason they stayed.
 *
 * The reason is the service's own sentence, already localized, so only the
 * counts around it need a string of their own.
 */
function clearSummary(cleared: number, total: number, reason: string): string {
  return t("dev.clearStopped.partial", { cleared, total, reason });
}

/**
 * The commands a session left running, and the controls for them.
 *
 * They live here rather than in the transcript because they outlive a turn: a
 * dev server started twenty minutes ago is not part of any one reply, and a
 * reader asking "what is on port 3000" should not have to scroll to find out.
 *
 * The list itself is owned by the rail, which also puts its count in the panel
 * header — one read, one subscription, two places that need the same answer.
 */
export function BackgroundPanel(props: {
  processes: Resource<DevProcess[]>;
  onStop: (id: string) => Promise<void>;
  onRestart?: (id: string) => Promise<void>;
  onDelete: (id: string) => Promise<void>;
  onRetry: () => void;
}) {
  const [now, setNow] = createSignal(Date.now());
  const [openId, setOpenId] = createSignal<string | null>(null);
  /**
   * One pending action per row, not one slot for the whole panel.
   *
   * A restart can run as long as the service waits for the port (~30s), so a
   * single slot let a second row's stop overwrite the first row's pending
   * state: its spinner vanished, its buttons came back, and pressing them
   * started a second stop-and-spawn on a process that was already restarting.
   * A row now answers for itself, and each failure is reported under its own
   * row instead of in one line the next action would erase.
   */
  const [actions, setActions] = createSignal<ReadonlyMap<string, RowAction>>(new Map());
  const [clearing, setClearing] = createSignal(false);
  const [err, setErr] = fadeSignal("");
  const [rowErrs, setRowErr] = fadeKeyed();
  // settled, never a bare read: this resource answers 404 when the dev plugin
  // is not running, and reading an errored resource throws.
  const ordered = createMemo(() => sortDevProcesses(settled(props.processes) ?? []));
  const rows = stableDevRows(ordered);
  const runningCount = createMemo(() => ordered().filter(devRunning).length);
  const stoppedRows = createMemo(() => ordered().filter((p) => !devRunning(p)));

  createEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), TICK_MS);
    onCleanup(() => clearInterval(timer));
  });

  const [listScrolled, setListScrolled] = createSignal(false);

  const actionOf = (id: string): RowAction | undefined => actions().get(id);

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
      await props.onStop(id);
    } catch (e) {
      setRowErr(id, explain(e, "error.devStop"));
    } finally {
      end(id, "stop");
    }
  };

  const restart = async (id: string) => {
    if (!props.onRestart) return;
    begin(id, "restart");
    try {
      await props.onRestart(id);
    } catch (e) {
      setRowErr(id, explain(e, "error.devRestart"));
    } finally {
      end(id, "restart");
    }
  };

  const remove = async (id: string) => {
    begin(id, "delete");
    try {
      await props.onDelete(id);
      if (openId() === id) setOpenId(null);
    } catch (e) {
      setRowErr(id, explain(e, "error.devForget"));
    } finally {
      end(id, "delete");
    }
  };

  const clearStopped = async () => {
    const ids = stoppedRows().map((p) => p.id);
    if (ids.length === 0 || clearing()) return;
    setErr("");
    setClearing(true);
    let cleared = 0;
    let reason = "";
    try {
      // One record at a time, each on its own: the agent can restart a
      // finished record while this runs, and `manager.forget` then refuses it
      // as still running. That one refusal used to abandon every record after
      // it — now the rest are still cleared and the refusal is reported.
      for (const id of ids) {
        try {
          await props.onDelete(id);
          cleared += 1;
          if (openId() === id) setOpenId(null);
        } catch (e) {
          // The first reason is the one that goes on the summary line: the
          // failures share a shape, and a list of them would push the counts
          // off it. The row that refused keeps its own line, which is where
          // the reader can tell which record survived.
          const text = explain(e, "error.devForget");
          if (!reason) reason = text;
          setRowErr(id, text);
        }
      }
      const failed = ids.length - cleared;
      if (failed > 0) setErr(clearSummary(cleared, ids.length, reason));
    } finally {
      setClearing(false);
    }
  };

  return (
    <div class="flex min-h-0 flex-1 flex-col">
      <Show when={err()}>
        <p class="shrink-0 border-b border-border/50 px-3 py-1.5 text-xs text-destructive">{err()}</p>
      </Show>
      <Show
        when={settled(props.processes)}
        fallback={
          <Show
            when={props.processes.error}
            fallback={<EmptyState icon="activity" class="flex-1" title={t("dev.loading")} />}
          >
            <EmptyState
              icon="alert"
              tone="danger"
              class="flex-1"
              title={t("dev.loadFailed")}
              action={<Button variant="outline" size="sm" onClick={props.onRetry}>{t("panel.plugin.retry")}</Button>}
            />
          </Show>
        }
      >
        <Show when={props.processes.error}>
          <div class="flex shrink-0 items-center gap-2 border-b border-border/50 px-3 py-1.5 text-xs text-destructive">
            <span class="min-w-0 flex-1">{t("dev.stale")}</span>
            <Button variant="icon" size="xs" onClick={props.onRetry}>{t("panel.plugin.retry")}</Button>
          </div>
        </Show>
        <Show
          when={ordered().length > 0}
          fallback={
            <EmptyState
              icon="activity"
              class="flex-1"
              title={t("dev.empty")}
              description={t("dev.empty.hint")}
            />
          }
        >
          <div class="flex shrink-0 items-center gap-2 border-b border-border/50 bg-muted/20 px-2.5 py-1 text-2xs text-muted-foreground">
            <div class="flex min-w-0 flex-1 items-center gap-2 tabular-nums">
              <Show when={runningCount() > 0}>
                <span class="inline-flex items-center gap-1.5 text-foreground/90">
                  <span class="size-1.5 rounded-full bg-status-active" aria-hidden="true" />
                  {t("dev.summary.running", { n: runningCount() })}
                </span>
              </Show>
              <Show when={stoppedRows().length > 0}>
                <span>{t("dev.summary.stopped", { n: stoppedRows().length })}</span>
              </Show>
            </div>
            <Show when={stoppedRows().length > 0}>
              <Button
                type="button"
                variant="quiet"
                size="xs"
                class="h-5 shrink-0 px-1.5 text-2xs"
                disabled={clearing()}
                onClick={() => void clearStopped()}
              >
                {t("dev.clearStopped")}
              </Button>
            </Show>
          </div>
          <div class="relative flex min-h-0 flex-1 flex-col">
            <ul
              class="min-h-0 flex-1 overflow-y-auto py-1"
              onScroll={(e) => setListScrolled(e.currentTarget.scrollTop > 2)}
            >
              <For each={rows()}>
                {(row) => (
                  <li class="border-b border-border/50 last:border-b-0">
                    <DevRow
                      process={row.process()}
                      now={now()}
                      open={openId() === row.id}
                      onToggle={() => setOpenId(openId() === row.id ? null : row.id)}
                      busy={actionOf(row.id) !== undefined}
                      restarting={actionOf(row.id) === "restart"}
                      onStop={() => void stop(row.id)}
                      onRestart={props.onRestart ? () => void restart(row.id) : undefined}
                      onDelete={() => void remove(row.id)}
                    />
                    <Show when={rowErrs()[row.id]}>
                      {(text) => <p class="px-3 pb-1 text-2xs text-destructive">{text()}</p>}
                    </Show>
                    <Show when={openId() === row.id}>
                      <DevRowDetail process={row.process()} />
                      <ProcessLogs
                        processId={row.id}
                        running={devRunning(row.process())}
                        heightClass="max-h-[min(28rem,55vh)] min-h-24"
                      />
                    </Show>
                  </li>
                )}
              </For>
            </ul>
            <div
              aria-hidden="true"
              class={`pointer-events-none absolute inset-x-0 top-0 h-4 bg-gradient-to-b from-background via-background/70 to-transparent transition-opacity duration-150 ${
                listScrolled() ? "opacity-100" : "opacity-0"
              }`}
            />
            <div
              aria-hidden="true"
              class="pointer-events-none absolute inset-x-0 bottom-0 h-4 bg-gradient-to-t from-background via-background/70 to-transparent"
            />
          </div>
        </Show>
      </Show>
    </div>
  );
}

/**
 * The tail of one process's output.
 *
 * Read on a slow tick while running rather than streamed: a dev server writes
 * in bursts, and a pane that re-renders on every line spends more time laying
 * out than the reader spends reading. Finished processes fetch once and stop
 * polling. Scrolling up pauses auto-follow until the reader returns to the tail.
 */
export function ProcessLogs(props: {
  processId: string;
  running: boolean;
  heightClass?: string;
}) {
  const [lines, setLines] = createSignal<DevLogLine[]>([]);
  const [failed, setFailed] = createSignal(false);
  const [pinned, setPinned] = createSignal(true);
  const [copied, setCopied] = createSignal(false);
  let scroller: HTMLDivElement | undefined;
  let copyTimer: ReturnType<typeof setTimeout> | undefined;

  const scrollToBottom = () => {
    if (!scroller) return;
    scroller.scrollTop = scroller.scrollHeight;
  };

  createEffect(() => {
    const id = props.processId;
    const isRunning = props.running;
    let alive = true;
    const read = async () => {
      try {
        const result = await readDevLogs(id, 200);
        if (!alive) return;
        setLines(result.lines);
        setFailed(false);
        if (pinned()) queueMicrotask(scrollToBottom);
      } catch {
        if (alive) setFailed(true);
      }
    };
    void read();
    if (!isRunning) {
      onCleanup(() => {
        alive = false;
      });
      return;
    }
    const timer = setInterval(() => void read(), TICK_MS * 2);
    onCleanup(() => {
      alive = false;
      clearInterval(timer);
    });
  });

  onCleanup(() => clearTimeout(copyTimer));

  const onScroll = () => {
    if (!scroller) return;
    const distance = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
    setPinned(distance <= FOLLOW_SLACK_PX);
  };

  const jumpBottom = () => {
    setPinned(true);
    scrollToBottom();
  };

  const copyLogs = async () => {
    const text = lines().map((line) => line.text).join("\n");
    if (!text) return;
    const ok = await copyText(text);
    if (!ok) return;
    clearTimeout(copyTimer);
    setCopied(true);
    copyTimer = setTimeout(() => setCopied(false), 1500);
  };

  return (
    <div class="border-t border-border/50 bg-muted/25">
      <div class="flex items-center gap-1 border-b border-border/40 px-2.5 py-1 text-2xs text-muted-foreground">
        <span class="font-medium">{t("dev.logs")}</span>
        <Show when={lines().length > 0}>
          <span class="tabular-nums text-muted-foreground/80">{lines().length}</span>
        </Show>
        <div class="ml-auto flex items-center gap-0.5">
          <Show when={!pinned() && lines().length > 0}>
            <Tip label={t("dev.logs.bottom")}>
              <Button
                type="button"
                variant="icon"
                size="icon-2xs"
                aria-label={t("dev.logs.bottom")}
                onClick={jumpBottom}
              >
                <Icon name="arrow-down" class="size-3" />
              </Button>
            </Tip>
          </Show>
          <Tip label={copied() ? t("message.copied") : t("dev.logs.copy")}>
            <Button
              type="button"
              variant="icon"
              size="icon-2xs"
              aria-label={copied() ? t("message.copied") : t("dev.logs.copy")}
              disabled={lines().length === 0}
              onClick={() => void copyLogs()}
            >
              <Icon name={copied() ? "check" : "copy"} class="size-3" />
            </Button>
          </Tip>
        </div>
      </div>
      <div
        ref={scroller}
        onScroll={onScroll}
        class={`overflow-auto px-2.5 py-1.5 ${props.heightClass ?? "max-h-64"}`}
      >
        <Show when={failed()}>
          <p class="text-2xs text-destructive">{t("dev.logs.failed")}</p>
        </Show>
        <Show when={!failed() && lines().length === 0}>
          <p class="text-2xs text-muted-foreground">{t("dev.logs.empty")}</p>
        </Show>
        <For each={lines()}>
          {(line) => (
            <div
              class={`whitespace-pre-wrap break-all font-mono text-2xs leading-relaxed ${devLogLineClass(line.stream)}`}
            >
              {line.text}
            </div>
          )}
        </For>
      </div>
    </div>
  );
}
