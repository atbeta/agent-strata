import { createEffect, createSignal, For, onCleanup, Show, type JSX, type Resource } from "solid-js";
import { readDevLogs, type DevLogLine, type DevProcess } from "./api";
import { EmptyState } from "@/components/ui/empty-state";
import { devLogLineClass, dotClass, devRunning, stableDevRows, stateClass, stateLabel } from "./dev-state";
import { t } from "./i18n";
import { Icon } from "./icons";
import { explain, fadeSignal } from "./errors";
import { fmtLatency } from "./transcript-format";
import { Button } from "@/components/ui/button";
import { RowButton } from "@/components/ui/row-button";
import { Tip } from "./tip";
import { settled } from "./resource";

/** How often the running time and the open log refresh. */
const TICK_MS = 1_000;

/**
 * One line per process: a status dot, the command, and the number that keeps
 * moving. Everything else — the pid, the error it died with, the last line it
 * printed — is a click away in the detail well, where it cannot crowd the row.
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
  onStop: () => void;
  /** Only finished records can be dropped; a running row has no such action. */
  onDelete?: () => void;
  /** An action that rides beside Stop — the fleet row's session link. */
  extra?: JSX.Element;
}) {
  const p = () => props.process;
  return (
    <div class="flex items-center gap-1 px-2 py-0.5">
      <RowButton
        aria-expanded={props.open}
        onClick={props.onToggle}
        class="min-w-0 flex-1 gap-2 px-1 py-1 hover:bg-secondary"
      >
        <span
          class={`size-1.5 shrink-0 rounded-full ${dotClass(p())}`}
          title={stateLabel(p())}
        />
        <span class="min-w-0 flex-1 truncate font-mono text-xs" title={p().command}>
          {p().command}
        </span>
        <Show
          when={devRunning(p())}
          fallback={
            <span class={`shrink-0 text-2xs ${stateClass(p())}`}>{stateLabel(p())}</span>
          }
        >
          <span class="shrink-0 text-2xs tabular-nums text-muted-foreground">
            {fmtLatency(Math.max(0, props.now - p().started_at))}
          </span>
        </Show>
      </RowButton>
      {props.extra}
      <Show
        when={devRunning(p())}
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
        <Tip label={props.busy ? t("dev.stopping") : t("dev.stop")}>
          <Button
            type="button"
            variant="icon"
            size="icon-2xs"
            class="shrink-0"
            aria-label={props.busy ? t("dev.stopping") : t("dev.stop")}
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
 * What the collapsed row left out: the words for the state, the pid a reader
 * needs for `kill`, the error a failed start printed. Sits between the row and
 * its log so the click that opened the log opens the context too.
 */
export function DevRowDetail(props: { process: DevProcess }) {
  const p = () => props.process;
  return (
    <div class="space-y-0.5 px-3 pb-1 pt-1.5 text-2xs text-muted-foreground">
      <p>
        {stateLabel(p())}
        <Show when={p().pid !== undefined}>
          {" · "}
          {t("dev.pid", { pid: p().pid ?? 0 })}
        </Show>
      </p>
      <Show when={p().error}>
        <p class="break-words text-destructive">{p().error}</p>
      </Show>
      <Show when={!p().error && p().last_line}>
        <p class="truncate" title={p().last_line}>
          {p().last_line}
        </p>
      </Show>
    </div>
  );
}

/**
 * The commands a session left running, and the controls for them.
 *
 * They live here rather than in the transcript because they outlive a turn: a
 * dev server started twenty minutes ago is not part of any one reply, and a
 * reader asking "what is on port 3000" should not have to scroll to find out.
 *
 * The list itself is owned by the rail, which also puts its count in the panel
 * header and launcher — one read, one subscription, two places that need the
 * same answer.
 */
export function BackgroundPanel(props: {
  processes: Resource<DevProcess[]>;
  onStop: (id: string) => Promise<void>;
  onDelete: (id: string) => Promise<void>;
  onRetry: () => void;
}) {
  const [now, setNow] = createSignal(Date.now());
  const [openId, setOpenId] = createSignal<string | null>(null);
  const [busy, setBusy] = createSignal<string | null>(null);
  const [err, setErr] = fadeSignal("");
  // settled, never a bare read: this resource answers 404 when the dev plugin
  // is not running, and reading an errored resource throws.
  const rows = stableDevRows(() => settled(props.processes) ?? []);

  createEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), TICK_MS);
    onCleanup(() => clearInterval(timer));
  });

  const [listScrolled, setListScrolled] = createSignal(false);
  const stop = async (id: string) => {
    setErr("");
    setBusy(id);
    try {
      await props.onStop(id);
    } catch (e) {
      setErr(explain(e, "error.devStop"));
    } finally {
      setBusy(null);
    }
  };

  const remove = async (id: string) => {
    setErr("");
    setBusy(id);
    try {
      await props.onDelete(id);
    } catch (e) {
      setErr(explain(e, "error.devForget"));
    } finally {
      setBusy(null);
    }
  };

  return (
    <div class="flex min-h-0 flex-1 flex-col">
      <Show when={err()}>
        <p class="shrink-0 border-b border-border px-3 py-1.5 text-xs text-destructive">{err()}</p>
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
          <div class="flex shrink-0 items-center gap-2 border-b border-border px-3 py-1.5 text-xs text-destructive">
            <span class="min-w-0 flex-1">{t("dev.stale")}</span>
            <Button variant="icon" size="xs" onClick={props.onRetry}>{t("panel.plugin.retry")}</Button>
          </div>
        </Show>
        <Show
          when={(settled(props.processes) ?? []).length > 0}
          fallback={
            <EmptyState
              icon="activity"
              class="flex-1"
              title={t("dev.empty")}
              description={t("dev.empty.hint")}
            />
          }
        >
          <div class="relative flex min-h-0 flex-1 flex-col">
            <ul
              class="min-h-0 flex-1 overflow-y-auto py-1"
              onScroll={(e) => setListScrolled(e.currentTarget.scrollTop > 2)}
            >
              <For each={rows()}>
                {(row) => (
                  <li class="border-b border-border/60 last:border-b-0">
                    <DevRow
                      process={row.process()}
                      now={now()}
                      open={openId() === row.id}
                      onToggle={() => setOpenId(openId() === row.id ? null : row.id)}
                      busy={busy() === row.id}
                      onStop={() => void stop(row.id)}
                      onDelete={() => void remove(row.id)}
                    />
                    <Show when={openId() === row.id}>
                      <DevRowDetail process={row.process()} />
                      <ProcessLogs processId={row.id} />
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
 * Read on a slow tick rather than streamed: a dev server writes in bursts, and
 * a pane that re-renders on every line spends more time laying out than the
 * reader spends reading.
 */
function ProcessLogs(props: { processId: string }) {
  const [lines, setLines] = createSignal<DevLogLine[]>([]);
  const [failed, setFailed] = createSignal(false);

  createEffect(() => {
    const id = props.processId;
    let alive = true;
    const read = async () => {
      try {
        const result = await readDevLogs(id, 200);
        if (!alive) return;
        setLines(result.lines);
        setFailed(false);
      } catch {
        if (alive) setFailed(true);
      }
    };
    void read();
    const timer = setInterval(() => void read(), TICK_MS * 2);
    onCleanup(() => {
      alive = false;
      clearInterval(timer);
    });
  });

  return (
    <div class="max-h-56 overflow-auto border-t border-border/60 bg-muted/30 px-2 py-1.5">
      <Show when={failed()}>
        <p class="text-2xs text-destructive">{t("dev.logs.failed")}</p>
      </Show>
      <Show when={!failed() && lines().length === 0}>
        <p class="text-2xs text-muted-foreground">{t("dev.logs.empty")}</p>
      </Show>
      <For each={lines()}>
        {(line) => (
          <div
            class={`whitespace-pre-wrap break-all font-mono text-2xs ${devLogLineClass(line.stream)}`}
          >
            {line.text}
          </div>
        )}
      </For>
    </div>
  );
}
