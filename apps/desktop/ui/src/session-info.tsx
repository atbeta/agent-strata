import { createSignal, For, Show, type JSX } from "solid-js";
import { backendLabel, fmtUsd, type SessionView } from "./api";
import { Icon } from "./icons";
import { compactNum, num, t } from "./i18n";
import { copyText } from "./clipboard";
import { sessionStatus, showsMark, type SessionStatus } from "./session-status";
import { pieSectorPath } from "./context-pie";
import type { SessionContext } from "./prompt-memory";
import { contextBreakdown, type ContextPart, type ContextPartKey } from "./context-breakdown";
import type { Turn } from "./api";
import { Tip } from "./tip";
import { Button } from "@/components/ui/button";

/**
 * Context use as a pie gauge rather than a stroked ring: a thin outline for
 * the whole and a filled wedge for the share. The old arc spent its first
 * dozen percent looking like a spinner — a stroke that barely starts is the
 * shape busy indicators are made of, and this is a measure, not motion.
 */
export function ContextRing(props: { percent: number | null }) {
  // Read props inside JSX. A const captured on first run stays at 0, because
  // the context window arrives after the transcript.
  const tone = () =>
    props.percent == null
      ? "text-muted-foreground"
      : props.percent >= 90
        ? "text-destructive"
        : props.percent >= 75
          ? "text-status-cancelled"
          : "text-foreground";
  return (
    <svg viewBox="0 0 16 16" class={`size-4 ${tone()}`} aria-hidden="true">
      <circle cx="8" cy="8" r="6.75" fill="none" stroke="currentColor" stroke-opacity="0.35" stroke-width="1.25" />
      <Show when={props.percent != null && props.percent >= 99.5}>
        <circle cx="8" cy="8" r="4.75" fill="currentColor" />
      </Show>
      <Show when={props.percent != null && props.percent >= 0.5 && props.percent < 99.5}>
        {/* Floor very small non-zero shares to 6% (~22 deg) so 1-3% usage reads
            as a pie wedge instead of a vertical clock hand. */}
        <path d={pieSectorPath(Math.max(props.percent!, 6), 4.75)} fill="currentColor" />
      </Show>
    </svg>
  );
}

/**
 * A filled bar reads faster than the ring once the number is spelled out.
 *
 * One fill, one meaning: the share of the model's window this session holds.
 * What the input is made of is a different denominator — a share of the last
 * prompt, not of the window — and it has its own bar behind the hover card.
 */
function ContextBar(props: { percent: number | null; label?: string }) {
  const scale = () => Math.max(0, Math.min(100, props.percent ?? 0)) / 100;
  const tone = () =>
    props.percent == null
      ? "bg-border"
      : props.percent >= 90
        ? "bg-destructive"
        : props.percent >= 75
          ? "bg-status-cancelled"
          : "bg-foreground";
  return (
    <div
      class="h-1.5 w-full overflow-hidden rounded-full bg-border outline-none focus-visible:ring-2 focus-visible:ring-ring"
      role="img"
      aria-label={props.label}
      tabIndex={props.label ? 0 : undefined}
    >
      <div
        class={`h-full w-full origin-left rounded-full transition-transform ${tone()}`}
        style={{ transform: `scaleX(${scale()})` }}
      />
    </div>
  );
}

/**
 * The request's parts take the chart palette — the split is categorical, not
 * a status, so no colour is allowed to read as a warning or a grade.
 */
const PART_FILL: Record<ContextPartKey, string> = {
  system: "bg-chart-4",
  user: "bg-chart-2",
  assistant: "bg-chart-5",
  tool: "bg-chart-3",
  other: "bg-chart-1",
};

function contextLabel(key: ContextPartKey): string {
  return t(`info.context.${key}`);
}

/**
 * The breakdown as spoken text: the aria label and the plain fallback say the
 * same rows the card draws. These numbers are estimates and the label says so;
 * only the total beside them is the backend's own count.
 */
function contextTip(parts: ContextPart[], input: number): string {
  if (parts.length === 0) return "";
  const rows = parts.map((part) => {
    const percent = part.percent < 0.1 ? "<0.1" : part.percent;
    return `${contextLabel(part.key)} ${percent}% · ${num(part.tokens)}`;
  });
  return [`${t("info.context.breakdown")} · ${num(input)}`, ...rows, t("info.context.note")].join("\n");
}

/**
 * What the last request's input was made of, behind the bar's hover.
 *
 * Its own stacked bar, not the context gauge: the shares are of the prompt the
 * backend reported, while the gauge is the whole retained window. One bar for
 * both denominators would put two meanings on one width.
 */
function ContextCard(props: { parts: ContextPart[]; input: number }) {
  return (
    <div class="w-64">
      <div class="flex items-baseline justify-between gap-3">
        <span class="text-xs font-medium text-foreground">{t("info.context.breakdown")}</span>
        <span class="font-mono text-2xs tabular-nums text-muted-foreground">{num(props.input)}</span>
      </div>
      <div class="mt-2 flex h-2 w-full overflow-hidden rounded-full bg-border">
        <For each={props.parts}>
          {(part) => (
            <span
              class={`h-full shrink-0 ${PART_FILL[part.key]}`}
              style={{ width: `${part.width}%` }}
            />
          )}
        </For>
      </div>
      <div class="mt-2 grid grid-cols-[minmax(0,1fr)_auto_auto] items-center gap-x-3 gap-y-1.5">
        <For each={props.parts}>
          {(part) => (
            <>
              <span class="inline-flex min-w-0 items-center gap-1.5">
                <span class={`size-2 shrink-0 rounded-sm ${PART_FILL[part.key]}`} />
                <span class="truncate text-xs text-foreground">{contextLabel(part.key)}</span>
              </span>
              <span class="text-right text-xs tabular-nums text-foreground">
                {part.percent < 0.1 ? "<0.1" : part.percent}%
              </span>
              <span class="text-right font-mono text-2xs tabular-nums text-muted-foreground">
                {num(part.tokens)}
              </span>
            </>
          )}
        </For>
      </div>
      <p class="mt-2.5 border-t border-border pt-2 text-2xs leading-4 text-muted-foreground">
        {t("info.context.note")}
      </p>
    </div>
  );
}

/**
 * A row that copies its value. The workspace and the branch are shown in full
 * here, and each one is what a reader pastes on its own — the header button
 * copies them together.
 */
function CopyInfoRow(props: { label: string; value: string; copyLabel: string }) {
  const [copied, setCopied] = createSignal(false);
  let token = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const copy = async () => {
    const mine = ++token;
    clearTimeout(timer);
    if (!(await copyText(props.value))) return;
    if (mine !== token) return;
    setCopied(true);
    timer = setTimeout(() => setCopied(false), 1500);
  };
  return (
    <div class="-mx-1.5">
      <Button
        type="button"
        variant="quiet"
        size="xs"
        class="group h-auto w-full justify-between gap-3 px-1.5 py-1 text-xs text-foreground hover:bg-secondary/60 focus-visible:ring-2 focus-visible:ring-inset"
        title={props.value}
        aria-label={copied() ? t("info.id.copied") : props.copyLabel}
        onClick={() => void copy()}
      >
        <span class="shrink-0 text-muted-foreground">{props.label}</span>
        <span class="flex min-w-0 items-center gap-1.5 font-mono">
          <span class="truncate">{props.value}</span>
          <Icon
            name={copied() ? "check" : "copy"}
            class={`size-3 shrink-0 ${
              copied() ? "text-status-active" : "text-muted-foreground group-hover:text-foreground"
            }`}
          />
        </span>
      </Button>
      <span class="sr-only" aria-live="polite">
        {copied() ? t("info.id.copied") : ""}
      </span>
    </div>
  );
}

/**
 * A label on the left, a value on the right. The value is allowed to truncate
 * rather than push the label off the row — a model id or a workspace path is
 * longer than the panel is wide — and the full text stays on `title`.
 */
function InfoRow(props: {
  label: string;
  value: JSX.Element;
  mono?: boolean;
  tone?: string;
  title?: string;
}) {
  return (
    <div class="flex items-baseline justify-between gap-4 py-1">
      <span class="shrink-0 text-xs text-muted-foreground">{props.label}</span>
      <span
        class={`min-w-0 truncate text-right text-xs tabular-nums ${props.mono ? "font-mono" : ""} ${props.tone ?? "text-foreground"}`}
        title={props.title}
      >
        {props.value}
      </span>
    </div>
  );
}

/**
 * A band of related rows. These two bands need no caption: every row names
 * what it is, and "用量" over a list that starts with 模型 and ends with
 * 工具调用 told the reader nothing the rows did not. Only the band that opens
 * a new kind of fact (identity, after the numbers) draws a rule; the context
 * card's own edge already closes the block above the first one.
 */
function InfoGroup(props: { divided?: boolean; children: JSX.Element }) {
  return (
    <section
      class={
        props.divided === false
          ? "mt-2.5"
          : "mt-2.5 border-t border-border pt-2.5"
      }
    >
      {props.children}
    </section>
  );
}

/** A status, as the rest of the app draws one: a mark and the word beside it.
 *  The word is always spelled out here because the panel has the room; only
 *  the two states that ask something of the reader take a colour. */
function StatusValue(props: { status: SessionStatus }) {
  const tone = () =>
    props.status.kind === "failed"
      ? "text-status-error"
      : props.status.kind === "needs-input"
        ? "text-event-permission"
        : "text-muted-foreground";
  return (
    <span class="inline-flex min-w-0 items-center gap-1.5">
      <Show when={showsMark(props.status)}>
        <span class={`size-1.5 shrink-0 rounded-full ${props.status.tone.dot}`} />
      </Show>
      <span class={`truncate ${tone()}`}>{t(props.status.label)}</span>
    </span>
  );
}

/**
 * The context ring, made into the entry point for everything about the session
 * that is not the transcript: context use, token breakdown, and cost. Cost
 * used to sit in the header as bare text where it read as clutter next to the
 * window caption; here it has room to be a real number.
 */
export function SessionInfo(props: {
  id: string;
  totals: SessionView["totals"];
  /** The last request's reported usage; undefined when the backend does not
   *  publish one. */
  context: SessionContext | undefined;
  /** The transcript, for the input breakdown's estimate. */
  turns?: readonly Turn[];
  model: string;
  /** The id behind `model`, named on hover when the two differ. */
  modelId?: string;
  backend: string;
  status: string;
  /** Live generation, so the header says "running" when it is, not when the
   *  backend last wrote a status. */
  busy?: boolean;
  needsInput?: boolean;
  retry?: SessionView["retry"];
  compacting?: boolean;
  sessionError?: SessionView["session_error"];
  workspace?: string;
  branch?: string;
}) {
  const state = () =>
    sessionStatus({
      status: props.status,
      busy: props.busy,
      needs_input: props.needsInput,
      retry: props.retry,
      compacting: props.compacting,
      session_error: props.sessionError,
    });
  const parts = () =>
    props.context ? contextBreakdown(props.turns ?? [], props.context.usage.input) : [];
  const tip = () => contextTip(parts(), props.context?.usage.input ?? 0);
  const [idCopied, setIdCopied] = createSignal(false);
  const copyId = async () => {
    const mine = ++copyIdToken;
    clearTimeout(copyIdTimer);
    if (!(await copyText(props.id))) return;
    if (mine !== copyIdToken) return;
    setIdCopied(true);
    copyIdTimer = setTimeout(() => setIdCopied(false), 2000);
  };
  let copyIdToken = 0;
  let copyIdTimer: ReturnType<typeof setTimeout> | undefined;
  /**
   * The id split at its backend prefix.
   *
   * The prefix is not decoration — the service routes a session back to its
   * backend by reading `casfId.split(":")[0]`, and an ACP id carries the agent's
   * name in a second segment, so dropping only the first would make the rest
   * more ambiguous, not less. A field labelled "session ID" that showed
   * something other than the id would not survive being copied. What is
   * genuinely redundant is the row above already naming the backend, so the
   * prefix is dimmed instead of removed.
   */
  const idParts = () => {
    const at = props.id.indexOf(":");
    return at === -1 ? [props.id, ""] : [props.id.slice(0, at + 1), props.id.slice(at + 1)];
  };

  return (
    <div class="w-80">
      <div class="mb-2.5 flex items-center justify-between gap-3">
        <span class="text-sm font-medium">{t("info.session")}</span>
        <span class="text-2xs">
          <StatusValue status={state()} />
        </span>
      </div>

      <div class="rounded-lg border border-border bg-secondary/40 p-3">
        <div class="flex items-baseline justify-between gap-3">
          <span class="text-xs text-muted-foreground">{t("info.context")}</span>
          <span class="font-mono text-xs tabular-nums text-foreground">
            {props.context
              ? props.context.percent == null
                ? `${num(props.context.total)} tokens`
                : `${props.context.percent}%`
              : "—"}
          </span>
        </div>
        {/* A percentage is the bar's reason to exist. With no reported window
            (a backend that sends tokens but no limit) an empty track reads as
            "none used", which is the opposite of 148k tokens. Spelled out,
            there is nothing to misread. */}
        <Show when={props.context?.percent != null}>
          <div class="mt-2">
            <Tip
              label={tip()}
              content={
                parts().length > 0
                  ? () => <ContextCard parts={parts()} input={props.context?.usage.input ?? 0} />
                  : undefined
              }
              class="w-full"
            >
              <ContextBar percent={props.context!.percent} label={tip()} />
            </Tip>
          </div>
          <div class="mt-1.5 flex items-baseline justify-between gap-3 text-2xs text-muted-foreground">
            <span>{num(props.context!.total)} tokens</span>
            <Show when={props.context!.limit}>
              <span class="font-mono">{t("info.context.of", { n: num(props.context!.limit!) })}</span>
            </Show>
          </div>
        </Show>
        <Show when={!props.context || props.context.total <= 0}>
          <div class="mt-1 text-2xs text-muted-foreground">{t("info.context.none")}</div>
        </Show>
      </div>

      <InfoGroup divided={false}>
        <InfoRow
          label={t("info.model")}
          value={props.model || "—"}
          mono={!props.modelId || props.modelId === props.model}
          title={props.modelId && props.modelId !== props.model ? props.modelId : props.model}
        />
        <InfoRow label={t("info.cost")} value={fmtUsd(props.totals.cost_usd)} mono />
        {/* A cache-read count runs to nine digits. Spelled out it is the
            widest thing in the panel and pushes every other row's decimal out
            of alignment; the exact figure stays on hover. */}
        <InfoRow
          label={t("info.total.input")}
          value={compactNum(props.totals.input)}
          mono
          title={num(props.totals.input)}
        />
        <InfoRow
          label={t("info.total.output")}
          value={compactNum(props.totals.output)}
          mono
          title={num(props.totals.output)}
        />
        <Show when={props.totals.reasoning > 0}>
          <InfoRow
            label={t("info.total.reasoning")}
            value={compactNum(props.totals.reasoning)}
            mono
            title={num(props.totals.reasoning)}
          />
        </Show>
        <Show when={props.totals.cache_read > 0}>
          <InfoRow
            label={t("info.total.cache_read")}
            value={compactNum(props.totals.cache_read)}
            mono
            title={num(props.totals.cache_read)}
          />
        </Show>
        <InfoRow
          label={t("info.tool_calls")}
          value={`${props.totals.tool_calls}${props.totals.tool_errors ? ` · ${t("info.tool_calls.failed", { n: num(props.totals.tool_errors) })}` : ""}`}
          mono
          tone={props.totals.tool_errors > 0 ? "text-status-error" : undefined}
        />
      </InfoGroup>

      <InfoGroup>
        <InfoRow label={t("info.backend")} value={backendLabel(props.backend)} />
        <Show when={props.workspace}>
          {(workspace) => (
            <CopyInfoRow label={t("info.workspace")} value={workspace()} copyLabel={t("info.workspace.copy")} />
          )}
        </Show>
        <Show when={props.branch}>
          {(branch) => <CopyInfoRow label={t("info.branch")} value={branch()} copyLabel={t("info.branch.copy")} />}
        </Show>
        {/* The id, the workspace and the branch each copy. A row-shaped target
            with a hover fill and an inset ring, not a link-sized text button:
            full width means the affordance reaches the eye before the pointer
            does, and the ring lands on the row instead of on 16px of mono text. */}
        <div class="-mx-1.5">
          <Button
            type="button"
            variant="quiet"
            size="xs"
            class="group h-auto w-full justify-between gap-3 px-1.5 py-1 text-xs text-foreground hover:bg-secondary/60 focus-visible:ring-2 focus-visible:ring-inset"
            title={props.id}
            aria-label={t("info.id.copy")}
            onClick={() => void copyId()}
          >
            <span class="shrink-0 text-muted-foreground">{t("info.id")}</span>
            <span class="flex min-w-0 items-center gap-1.5 font-mono">
              <span class="truncate">
                <span class="text-muted-foreground">{idParts()[0]}</span>
                {idParts()[1]}
              </span>
              <Icon
                name={idCopied() ? "check" : "copy"}
                class={`size-3 shrink-0 ${
                  idCopied()
                    ? "text-status-active"
                    : "text-muted-foreground group-hover:text-foreground"
                }`}
              />
            </span>
          </Button>
          <span class="sr-only" aria-live="polite">
            {idCopied() ? t("info.id.copied") : ""}
          </span>
        </div>
      </InfoGroup>
    </div>
  );
}
