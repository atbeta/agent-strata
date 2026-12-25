import {
  createEffect,
  createMemo,
  createResource,
  createSignal,
  on,
  onCleanup,
  onMount,
  Show,
} from "solid-js";
import { getJson, readHead, readViewTail, type SessionView, type Turn } from "./api";
import { settled } from "./resource";
import { createEntranceLedger } from "./entrance";
import {
  planFingerprint,
  planVisible,
  readPlanDismissed,
  writePlanDismissed,
} from "./plan-progress";
import { PlanStrip } from "./plan-strip";
import { TurnBlock } from "./transcript";
import { TranscriptView, type TranscriptApi } from "./transcript-view";
import { applyStreamingSnapshot, runInProgress, turnMarks, type StreamingSnapshot } from "./live";
import { createScrollDeferral, deferTranscriptWrite } from "./scroll-defer";
import { isDevEvent } from "./sync-events";
import { createSessionViewLoader } from "./session-view-loader";
import { outlineIsPartial, peekView, pinView, rememberView, TAIL_TURNS } from "./view-cache";
import { t } from "./i18n";
import { holdPane, publishPaneBusy, releasePane } from "./pane-activity";
import type { SessionRowSummary } from "./pane-stage";
import { Button } from "@/components/ui/button";
import { SessionEmpty } from "./session-empty";

export type StreamEventPayload = {
  session_id?: string;
  type: string;
  data?: { state?: string; partial?: boolean };
};

/**
 * Lightweight live transcript for a non-focused pane in multiplex mode.
 * Shares the in-memory `view-cache` and receives SSE events forwarded from the
 * single `EventSource` owned by `SessionDetail`, so watching four panes in a
 * 2x2 grid still uses only one stream connection.
 */
export function PeerSessionTranscript(props: {
  sessionId: string;
  paneId: string;
  sessions: readonly SessionRowSummary[];
  onFocus: () => void;
  onOpenChild: (id: string) => void;
  /** This pane is the one the composer, rail and route belong to. */
  active?: boolean;
  /** Trace replay, already resolved, and only while this pane is active. */
  replayTurns?: () => Turn[] | undefined;
  decorateTurns?: (turns: SessionView["turns"]) => SessionView["turns"];
  onEdit?: (turnId: string, text: string) => void;
  onRevert?: (turnId: string) => void;
  onOpenModelSettings?: () => void;
  onCompact?: () => void;
  onContinue?: () => void;
  continueDisabled?: () => boolean;
  /** Take a message the agent has not reached back out of the session's queue. */
  onEditQueued?: (turnId: string, text: string) => void;
  onCancelQueued?: (turnId: string) => void;
  /** This backend holds a follow-up in an inbox of its own, so one can be withdrawn. */
  inbox?: boolean;
  onOpenPath?: (rel: string) => void;
  registerApi?: (api: TranscriptApi) => void;
}) {
  const opening = peekView(props.sessionId);
  const [booting, setBooting] = createSignal(!opening);
  const [dismissedPlan, setDismissedPlan] = createSignal(readPlanDismissed(props.sessionId));
  createEffect(on(() => props.sessionId, (id) => setDismissedPlan(readPlanDismissed(id)), { defer: true }));
  let filesKey: string | undefined = opening?.filesKey;
  let forceFull = false;
  let alive = true;
  const viewLoader = createSessionViewLoader({
    readFull: (id) => getJson<SessionView>(`/sessions/${encodeURIComponent(id)}/view`),
    readTail: (id, key) => readViewTail(id, TAIL_TURNS, key),
    currentSessionId: () => props.sessionId,
  });
  onCleanup(() => {
    alive = false;
    viewLoader.invalidate();
  });
  // The view stays in the cache for as long as this pane is showing it, and
  // the busy claim stays too. Focus moving away used to clear both, which is
  // the delay and the quiet dot on the way back.
  createEffect(() => {
    const id = props.sessionId;
    pinView(id, true);
    holdPane(id);
    onCleanup(() => {
      pinView(id, false);
      releasePane(id);
    });
  });

  const [view, { refetch, mutate }] = createResource(
    () => props.sessionId,
    async (id: string) => {
      viewLoader.invalidate();
      const fullNow = forceFull;
      forceFull = false;
      if (fullNow) {
        const full = await viewLoader.loadFull(id, null, (loaded, keyOf) => {
          filesKey = keyOf;
          rememberView(id, loaded, keyOf);
        });
        return full ?? peekView(props.sessionId)?.view;
      }
      const hit = peekView(id);
      if (hit) {
        filesKey = hit.filesKey;
        return hit.view;
      }
      const loaded = await viewLoader.loadCold(id, (preview, keyOf) => {
        filesKey = keyOf;
        mutate(preview);
      }, (full, keyOf) => {
        filesKey = keyOf;
        rememberView(id, full, keyOf);
      });
      return loaded ?? peekView(props.sessionId)?.view;
    },
    opening ? { initialValue: opening.view } : undefined,
  );

  // The header's dot is 28px tall and is where you look to decide whether to
  // switch to this pane, so it has to be right while the pane is not the one
  // being looked at. This view already carries the answer; publish it rather
  // than waiting for the session list to be refetched from behind.
  createEffect(() => {
    const v = settled(view);
    publishPaneBusy(props.sessionId, v?.session_id === props.sessionId && v.busy === true);
  });

  let running: Promise<void> | undefined;
  let nextRefresh: "tail" | "full" | undefined;
  const refreshPeerView = (full = false): Promise<void> => {
    if (running) {
      if (full || !nextRefresh) nextRefresh = full ? "full" : "tail";
      return running;
    }
    running = (async () => {
      let wantFull = full;
      try {
        for (;;) {
          if (!alive) return;
          const current = settled(view);
          if (wantFull || !current) {
            filesKey = undefined;
            forceFull = true;
            await refetch();
            if (!alive) return;
          } else {
            const id = props.sessionId;
            const outcome = await viewLoader.refreshTail(id, filesKey, () => settled(view) ?? current, (next, keyOf, changed) => {
              filesKey = keyOf;
              if (changed) mutate(next);
              rememberView(id, next, keyOf);
            });
            if (!alive || outcome === "stale") return;
            if (outcome === "full") {
              filesKey = undefined;
              wantFull = true;
              continue;
            }
          }
          if (!nextRefresh) break;
          wantFull = nextRefresh === "full";
          nextRefresh = undefined;
        }
      } catch {
        // Retried on next stream event
      } finally {
        running = undefined;
      }
    })();
    return running;
  };


  let scrollGate = { gesturing: false, following: true };
  const scrollDeferral = createScrollDeferral();
  const holdingWrites = () => deferTranscriptWrite(scrollGate.gesturing, scrollGate.following);
  const paintSnapshot = (snap: StreamingSnapshot) => {
    if (settled(view)?.busy !== true && row()?.busy !== true) return;
    mutate((v) => {
      if (!v) return v;
      const next = applyStreamingSnapshot(v, snap);
      const held = peekView(props.sessionId);
      if (
        next !== v &&
        held &&
        next.turns.length >= held.view.turns.length &&
        next.turns[0]?.turn_id === held.view.turns[0]?.turn_id
      ) {
        rememberView(props.sessionId, next);
      }
      return next;
    });
  };
  const flushScrollDeferral = () => {
    if (holdingWrites() || !scrollDeferral.pending()) return;
    const held = scrollDeferral.take();
    if (held.snap) paintSnapshot(held.snap);
    if (held.refresh) void refreshPeerView(held.refresh === "full");
  };
  const onScrollGate = (gate: { gesturing: boolean; following: boolean }) => {
    scrollGate = gate;
    flushScrollDeferral();
  };
  createEffect(on(() => props.sessionId, () => {
    scrollDeferral.take();
  }, { defer: true }));

  onMount(() => {
    if (peekView(props.sessionId)) {
      queueMicrotask(() => {
        if (alive) void refreshPeerView(false);
      });
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    let rebuilt = false;
    const onStream = (ev: Event) => {
      const evt = (ev as CustomEvent<StreamEventPayload>).detail;
      if (!evt || evt.session_id !== props.sessionId) return;
      // A dev server's output is not a turn. The focused pane still forwards it
      // to the window event the background panel listens on, and this pane has
      // nothing to say about it: reading it as activity made a running server
      // keep a peer view from ever settling.
      if (isDevEvent(evt.type)) return;
      if (evt.type === "turn.assistant" && evt.data?.partial === true) {
        const snap = evt.data as unknown as StreamingSnapshot;
        if (holdingWrites()) scrollDeferral.noteSnap(snap);
        else paintSnapshot(snap);
        return;
      }
      // Permissions are not turns. The switch that governs them moved, and the
      // transcript did not, so this pane's view is still exactly right — and on
      // a long session the refetch it would otherwise trigger is the slowest
      // thing on screen.
      if (evt.type === "session.policy") return;
      if (evt.type === "permission.waiting") return;
      if (evt.type === "session.rebuilt") rebuilt = true;
      if (holdingWrites()) {
        scrollDeferral.noteRefresh(rebuilt);
        rebuilt = false;
        return;
      }
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (holdingWrites()) {
          scrollDeferral.noteRefresh(rebuilt);
          rebuilt = false;
          return;
        }
        void refreshPeerView(rebuilt);
        rebuilt = false;
      }, 90);
    };
    window.addEventListener("strata-stream-event", onStream);

    // The floor under the forwarded stream.
    //
    // `/stream` is one connection, owned by the focused pane, and this pane's
    // only subscription to it is a window event that pane dispatches on its
    // behalf. Everything this peer knows arrives through that one hand-off, and
    // a hand-off has no way to report its own failure: a stream reconnecting, a
    // peer mounting while the focused pane's stream was down, one dropped
    // message — and from outside it is indistinguishable from an idle session.
    // The pane then stays frozen, because the event that would have corrected
    // it is also the event that is not arriving. That is the shape of the bug
    // this whole path was written to avoid: a latch with no independent exit.
    //
    // So the peer keeps the focused pane's own safety net, one layer down: ask
    // the head whether the session has moved since last time, and only pay for
    // a tail refresh when it has. An unchanged head returns before any view
    // work happens, so an idle peer costs one index probe and nothing else.
    let head = 0;
    const probe = setInterval(() => {
      void readHead(props.sessionId)
        .then((seq) => {
          if (seq === head) return;
          head = seq;
          if (holdingWrites()) {
            scrollDeferral.noteRefresh(false);
            return;
          }
          void refreshPeerView(false);
        })
        .catch(() => {});
    }, 3_000);

    onCleanup(() => {
      clearInterval(probe);
      clearTimeout(timer);
      window.removeEventListener("strata-stream-event", onStream);
    });
  });

  /**
 * The column, and which of its turns may move in — the same ledger the main
 * transcript keeps, for the same reason: a split pane is still a reader, and
 * switching the session under it must not set the whole column moving.
 *
 * Keyed on the view's own session, not on the prop: the id changes before the
 * data does, and a ledger that reset on the id would baseline the new
 * conversation on the one being left.
 */
const entrance = createEntranceLedger();
const displayed = createMemo(() => {
  const v = settled(view);
  if (v?.session_id === props.sessionId) return v;
  return peekView(props.sessionId)?.view;
});
createEffect(() => {
  const ready = displayed()?.session_id === props.sessionId;
  if (booting() && (ready || view.state === "errored" || view.error)) setBooting(false);
});
const shown = createMemo(() => {
  const v = displayed();
  const live = v?.turns ?? [];
  // Replay and the optimistic echo belong to the focused pane only. Reading
  // them from an unfocused pane would subscribe every column to the route's
  // stream and rebuild them all on each token.
  const replay = props.active ? props.replayTurns?.() : undefined;
  const t = replay ?? (props.active && props.decorateTurns ? props.decorateTurns(live) : live);
  // A replay is a different column of the same session. Keying the ledger on
  // the live session would announce every historical turn as just arrived.
  const who = replay ? `replay:${v?.session_id ?? ""}` : (v?.session_id ?? "");
  return { turns: t, arriving: entrance.arriving(who, t.map((x) => x.turn_id)), replay: replay !== undefined };
});
const turns = () => shown().turns;
  const row = () => props.sessions.find((s) => s.summary.session_id === props.sessionId);
  const peerGenerating = () => runInProgress({ busy: row()?.busy || settled(view)?.busy });
  const needsInput = () => Boolean(row()?.needs_input);
  const marks = createMemo(() => {
    const v = displayed();
    return turnMarks(
      v?.turns ?? [],
      v?.settled_turn_id,
      props.inbox === true && (peerGenerating() || v?.busy === true),
    );
  });
  const turnLive = (turn: { turn_id: string }) =>
    !shown().replay &&
    peerGenerating() &&
    (marks().working ?? turns().at(-1)?.turn_id) === turn.turn_id;

  const childOf = (id: string) => {
    const r = props.sessions.find((s) => s.summary.session_id === id);
    if (!r) return undefined;
    return { title: r.title ?? "", status: r.status, busy: r.busy };
  };
  const childAttention = (id: string) => {
    const child = childOf(id);
    return child?.busy === true || child?.status === "error";
  };

  return (
    <>
    <TranscriptView
      paneId={props.paneId}
      sessionId={displayed()?.session_id ?? props.sessionId}
      turns={turns()}
      replay={shown().replay}
      onScrollGate={onScrollGate}
      ready={!booting() || shown().replay}
      nav={!booting() && !shown().replay && !outlineIsPartial(displayed())}
      latest={!shown().replay}
      generating={peerGenerating()}
      class="min-h-0"
      workspace={() => displayed()?.workspace}
      onOpenPath={props.onOpenPath}
      api={props.active ? props.registerApi : undefined}
      empty={
        // Peer panes have no composer, so no key hints — just where
        // the session lives and that nobody has said anything yet.
        <div class="flex flex-1 items-center justify-center pb-[10vh]">
          <SessionEmpty workspace={displayed()?.workspace} />
        </div>
      }
      turnLive={turnLive}
      childAttention={childAttention}
      renderTurn={(turn, part) => (
        <TurnBlock
          turn={turn()}
          part={part()}
          entering={() => shown().arriving.has(turn().turn_id)}
          live={() => turnLive(turn())}
          tailTurn={() => turn().turn_id === turns().at(-1)?.turn_id}
          ended={() => displayed()?.status !== "active"}
          queued={() => marks().queued.has(turn().turn_id)}
          childOf={childOf}
          onOpenChild={props.onOpenChild}
          actions={() =>
            props.active
              ? {
                  onEdit: props.onEdit,
                  onRevert: props.onRevert,
                  onEditQueued: props.onEditQueued,
                  onCancelQueued: props.onCancelQueued,
                  onOpenModelSettings: props.onOpenModelSettings,
                  onCompact: props.onCompact,
                  onContinue: props.onContinue,
                  continueDisabled: props.continueDisabled,
                }
              : {}
          }
        />
      )}
    />


      <Show when={(() => {
        const plan = settled(view)?.plan;
        return plan && planVisible(plan, peerGenerating(), dismissedPlan()) ? plan : undefined;
      })()}>
        {(plan) => (
          <div class="shrink-0 border-t border-border px-3 py-1.5">
            <PlanStrip
              sessionId={props.sessionId}
              plan={plan()}
              generating={peerGenerating()}
              onDismiss={() => {
                const fp = planFingerprint(plan());
                setDismissedPlan(fp);
                writePlanDismissed(props.sessionId, fp);
              }}
            />
          </div>
        )}
      </Show>

      <Show when={needsInput()}>
        <div
          class="shrink-0 border-t border-border bg-secondary/40 px-3 py-1.5"
          onPointerDown={(e) => e.stopPropagation()}
        >
          <Button
            type="button"
            variant="outline"
            size="xs"
            class="w-full justify-start gap-2 border-status-pending/40 bg-status-pending/10 text-foreground hover:bg-status-pending/20"
            onClick={() => props.onFocus()}
          >
            <span class="size-1.5 shrink-0 rounded-full bg-status-pending" />
            <span class="truncate text-xs">{t("pane.needs_input.banner")}</span>
          </Button>
        </div>
      </Show>
    </>
  );
}
