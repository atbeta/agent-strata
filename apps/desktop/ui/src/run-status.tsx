import { Show } from "solid-js";
import { Icon, type Name } from "./icons";
import { num, t } from "./i18n";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { fmtElapsed } from "./transcript-format";
import type { RunPhaseKind, RunStatus, RunTone } from "./run-phase";

/**
 * The one line that says what the agent is doing while nothing moves.
 *
 * It is a line, not a panel. A session that has stopped writing already has
 * the whole transcript's silence around it, and the answer to "is it stuck?"
 * has to fit in the place the reader is already looking — the tail of the
 * conversation, where the next thing would have appeared. So the geometry is
 * the one the tail row has always had: an icon, a word, and a figure on the
 * right in the same faint monospace a tool row uses for its latency. No card,
 * no fill, no new colour: the four tones are the app's own, and the only
 * animation is the pulse that already meant "waiting".
 *
 * The figure counts from the last thing that actually happened, and a stall
 * does not pulse — an animation on a line whose whole message is that nothing
 * is moving would be the one lie this feature cannot afford.
 *
 * Everything behind the word is one click away, in a popover: what the last
 * backend event was and how long ago, whether the stream is delivering frames
 * at all, what the projection says, and the threshold the silence was measured
 * against. That is the part a colleague debugging a stuck run reads, and it
 * stays out of the way of everyone else.
 */

/** The app's own four tones. Nothing here introduces a colour. */
const TONE: Record<RunTone, string> = {
  live: "text-status-active",
  muted: "text-muted-foreground",
  pending: "text-event-permission",
  danger: "text-status-error",
};

/**
 * One glyph per phase, and no two phases that mean different things share one.
 *
 * Waiting for a response used to draw the reasoning glyph, which made an
 * ordinary wait and a thought being written the same pixels — and it made the
 * change to the clock at the threshold invisible, because the reader had no
 * earlier icon to see it change from. Three dots say "nothing yet"; the clock
 * says "this has gone on too long".
 */
export const RUN_ICON: Record<RunPhaseKind, Name> = {
  idle: "brain",
  offline: "alert",
  "needs-input": "info",
  retry: "replay",
  compacting: "archive",
  stalled: "clock",
  "no-response": "clock",
  tool: "terminal",
  streaming: "activity",
  thinking: "brain",
  awaiting: "more",
};

/**
 * Which phases may animate.
 *
 * Waiting for a response and work in flight are alive; a retry is a countdown, a
 * permission is a person, and a stall is silence. Pulsing the last three would
 * say something is moving when the line exists to say the opposite. A run that
 * has not been answered at all is silence too — only the wait before the
 * threshold is alive.
 */
const MOVES: Record<RunPhaseKind, boolean> = {
  idle: false,
  offline: false,
  "needs-input": false,
  retry: false,
  compacting: true,
  stalled: false,
  "no-response": false,
  tool: true,
  streaming: true,
  thinking: true,
  awaiting: true,
};

/**
 * A duration the reader is watching, in the shape a tool row's ticker already
 * uses: whole seconds under a minute, and latency's own string past it. The
 * rule lives in `fmtElapsed` so the two cannot drift — this only hands it a
 * clock instead of an event's timestamp.
 */
function figure(ms: number | undefined): string | undefined {
  if (ms === undefined || !Number.isFinite(ms)) return undefined;
  const now = Date.now();
  return fmtElapsed(new Date(now - Math.max(0, ms)).toISOString(), now);
}

function Fact(props: { label: string; value: string; mono?: boolean }) {
  return (
    <div class="flex items-baseline justify-between gap-4 py-1">
      <dt class="shrink-0 text-2xs text-muted-foreground">{props.label}</dt>
      <dd
        class={`min-w-0 truncate text-right text-xs text-foreground ${props.mono ? "font-mono tabular-nums" : ""}`}
        title={props.value}
      >
        {props.value}
      </dd>
    </div>
  );
}

export function RunStatusLine(props: { status: () => RunStatus }) {
  const phase = () => props.status().phase;
  // The evidence is asked for, not handed over: a line nobody has opened never
  // pays for the numbers behind it, and a status the pane is still reusing
  // still reports them as they are now.
  const facts = () => props.status().facts();
  const label = () => t(phase().label, phase().vars);

  const lastEvent = () => {
    const f = facts();
    if (f.lastEventType === undefined) return t("run.detail.lastEvent.none");
    const ago = figure(f.lastEventAgoMs);
    return ago === undefined ? f.lastEventType : t("run.detail.ago", { what: f.lastEventType, ago });
  };

  const stream = () => {
    const f = facts();
    if (f.streamAlive === false) return t("run.detail.stream.down");
    const ago = figure(f.lastFrameAgoMs);
    if (ago === undefined) return t("run.detail.stream.unknown");
    return t("run.detail.stream.ok", { ago });
  };

  const session = () => {
    const f = facts();
    if (!f.busy) return t("run.detail.busy.no");
    return f.compacting ? t("run.detail.busy.compacting") : t("run.detail.busy.yes");
  };

  const retry = () => {
    const f = facts();
    const n = f.attempt ?? 0;
    const inMs = figure(f.retryInMs);
    return inMs === undefined
      ? t("run.detail.retry.count", { n: num(n) })
      : t("run.detail.retry.next", { n: num(n), in: inMs });
  };

  return (
    <Popover>
      <PopoverTrigger
        class={`flex cursor-pointer items-center gap-2 rounded-md text-xs font-medium transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring ${TONE[phase().tone]}`}
        aria-label={t("run.detail.open")}
      >
        <Icon
          name={RUN_ICON[phase().kind]}
          class={`size-3.5 shrink-0 ${TONE[phase().tone]} ${MOVES[phase().kind] ? "motion-safe:animate-pulse" : ""}`}
        />
        <span>{label()}</span>
        <Show when={figure(phase().quietMs)}>
          {(f) => (
            <span class="font-mono text-2xs tabular-nums text-faint-foreground">{f()}</span>
          )}
        </Show>
      </PopoverTrigger>
      <PopoverContent class="w-72 p-3">
        <dl class="divide-y divide-border">
          <Fact label={t("run.detail.phase")} value={label()} />
          <Fact label={t("run.detail.lastEvent")} value={lastEvent()} mono />
          <Fact label={t("run.detail.stream")} value={stream()} />
          <Fact label={t("run.detail.session")} value={session()} />
          <Show when={facts().runningTool}>
            {(tool) => <Fact label={t("run.detail.tools")} value={tool()} mono />}
          </Show>
          <Show when={facts().attempt !== undefined}>
            <Fact label={t("run.detail.retry")} value={retry()} mono />
          </Show>
          <Show when={facts().queued > 0}>
            <Fact label={t("run.detail.queued")} value={num(facts().queued)} mono />
          </Show>
          <Show when={figure(facts().waitedMs)}>
            {(started) => <Fact label={t("run.detail.started")} value={started()} mono />}
          </Show>
          <Fact label={t("run.detail.threshold")} value={figure(facts().stallAfterMs) ?? ""} mono />
        </dl>
        <Show when={facts().retryMessage}>
          {(message) => (
            <p class="mt-2 border-t border-border pt-2 text-2xs leading-5 text-muted-foreground">
              {message()}
            </p>
          )}
        </Show>
      </PopoverContent>
    </Popover>
  );
}
