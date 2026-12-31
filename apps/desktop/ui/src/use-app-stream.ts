import { createEffect, createSignal, onCleanup, onMount, untrack, type Accessor, type Setter } from "solid-js";
import { streamUrl, syncBackend } from "./api";
import { noteFrame, setStreamAlive } from "./activity-clock";
import { isServiceHeartbeat, isStreamingSnapshot, withEventHeartbeatUrl } from "./live";
import { installProgressListener } from "./plugin-progress";
import { refreshPlugins } from "./plugin-registry";
import { playSound, soundForEvent } from "./sound";
import {
  changesSessionList,
  isDevEvent,
  PULL_TICK_MS,
  pullAllowed,
  pullDue,
  type PullReason,
} from "./sync-events";
import type { ConnectionsCtl } from "./use-connections";
import type { SessionListCtl } from "./use-session-list";
import type { WorkspaceCtl } from "./use-workspace";

/** One frame of the stream, parsed once and shared by everything below. */
type StreamFrame = {
  type?: string;
  session_id?: string;
  connection_id?: string;
  done?: number;
  total?: number;
  data?: unknown;
};

export interface AppStreamDeps {
  ready: Accessor<boolean>;
  conns: ConnectionsCtl;
  list: SessionListCtl;
  ws: WorkspaceCtl;
  setUsageKey: Setter<number>;
  markWsStale: () => void;
  consumeWsStale: () => boolean;
  onSessionDeleted: (sessionId: string) => void;
  onDbCorrupt: () => void;
}

/**
 * Owns the top-level `/stream` EventSource, periodic/focus sync pulls, sound
 * notifications, plugin registry refreshes, and debounced resource invalidation.
 */
export function useAppStream(deps: AppStreamDeps): void {
  const { ready, conns, list, ws, setUsageKey, markWsStale, consumeWsStale, onSessionDeleted, onDbCorrupt } = deps;
  /** A click on the footer's dot that launch or a running sync is holding. */
  const [manualHeld, setManualHeld] = createSignal(false);

  onMount(() => {
    let es: EventSource | undefined;
    let esClosed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let usageStale = false;
    let connectionsStale = false;
    let pulling: Promise<{ imported: number }> | undefined;

    const pull = (reason: PullReason) => {
      const manual = reason === "manual";
      if (pulling) {
        if (manual) {
          conns.startManualSync();
          void pulling.then(
            (r) => conns.settleManualSync({ phase: "done", imported: r.imported }),
            () => conns.settleManualSync({ phase: "failed" }),
          );
        }
        return;
      }
      if (!pullAllowed({ ready: ready(), syncing: conns.syncTicks().size > 0, hidden: document.hidden, manual })) {
        if (manual) {
          conns.startManualSync();
          setManualHeld(true);
        }
        return;
      }
      const last = conns.lastPullAt();
      const sinceLast = last === undefined ? undefined : Date.now() - last;
      if (!pullDue({ reason, connected: conns.connected(), sinceLast })) return;
      if (manual) conns.startManualSync();
      const job = syncBackend();
      pulling = job;
      void job
        .then(
          (r) => {
            conns.setLastPullAt(Date.now());
            if (manual) conns.settleManualSync({ phase: "done", imported: r.imported });
          },
          () => {
            if (manual) conns.settleManualSync({ phase: "failed" });
          },
        )
        .finally(() => {
          pulling = undefined;
          list.refetch();
          conns.refetchConns();
          void ws.refetchWs();
        });
    };

    conns.bindSyncNow(() => pull("manual"));
    createEffect(() => {
      if (!manualHeld() || !ready() || conns.syncTicks().size > 0) return;
      setManualHeld(false);
      untrack(() => pull("manual"));
    });
    pull("timer");

    void refreshPlugins();
    const uninstallProgress = installProgressListener();
    const syncTimer = setInterval(() => pull("timer"), PULL_TICK_MS);
    const onFocus = () => pull("return");
    window.addEventListener("focus", onFocus);
    const onVisibility = () => {
      if (document.visibilityState === "visible") pull("return");
    };
    document.addEventListener("visibilitychange", onVisibility);

    const errorSoundAt = new Map<string, number>();
    const announceSound = (evt: { type?: string; session_id?: string; data?: unknown }) => {
      if (evt.type !== "permission.waiting" && conns.syncTicks().size > 0) return;
      const kind = soundForEvent(evt);
      if (!kind) return;
      if (kind === "error" && evt.session_id) {
        const now = Date.now();
        if (now - (errorSoundAt.get(evt.session_id) ?? 0) < 2_000) return;
        errorSoundAt.set(evt.session_id, now);
      }
      playSound(kind);
    };

    const onStreamMessage = (m: MessageEvent) => {
      let evt: StreamFrame | undefined;
      try {
        evt = JSON.parse(m.data) as StreamFrame;
      } catch {
        // a heartbeat, or a frame split across chunks
      }
      noteFrame(evt);
      if (isServiceHeartbeat(evt?.type)) return;
      if (isStreamingSnapshot(evt)) return;
      const type = evt?.type;
      try {
        if (evt) {
          if (evt.type?.startsWith("sync.")) {
            conns.onSyncEvent(evt);
            if (evt.type === "sync.started" || evt.type === "sync.finished") clearTimeout(timer);
            return;
          }
          announceSound(evt);
          if (
            evt.type === "session.started" ||
            evt.type === "session.updated" ||
            evt.type === "session.deleted" ||
            evt.type === "session.rebuilt"
          ) {
            markWsStale();
          }
          if (
            evt.type === "session.ended" ||
            (evt.type === "session.status" && (evt.data as { state?: string } | undefined)?.state === "idle")
          ) {
            usageStale = true;
          }
          if (evt.type === "session.deleted" && evt.session_id) {
            onSessionDeleted(evt.session_id);
          }
        }
      } catch {
        // a frame this handler could not act on is still a frame the clock saw
      }
      if (isDevEvent(type)) return;
      if (type === "permission.waiting") return;
      if (type === "tool.progress") {
        window.dispatchEvent(new CustomEvent("strata-stream-event", { detail: evt }));
        return;
      }
      if (type === "plugins.changed") {
        void refreshPlugins();
        return;
      }
      if (type === "housekeeping.corrupt") {
        onDbCorrupt();
        return;
      }
      const behindSync = conns.syncTicks().size > 0;
      if (behindSync && !changesSessionList(type)) return;
      if (type !== "session.deleted") connectionsStale = true;
      clearTimeout(timer);
      timer = setTimeout(
        () => {
          const wsChanged = consumeWsStale();
          list.refetch({ activityOnly: !wsChanged });
          if (connectionsStale) {
            connectionsStale = false;
            conns.refetchConns();
          }
          if (wsChanged) {
            void ws.refetchWs();
          }
          if (usageStale) {
            usageStale = false;
            setUsageKey((n) => n + 1);
          }
        },
        behindSync ? 900 : 200,
      );
    };

    void streamUrl("/stream").then((url) => {
      if (esClosed) return;
      es = new EventSource(withEventHeartbeatUrl(url));
      es.onmessage = onStreamMessage;
      let opened = false;
      es.onerror = () => {
        setStreamAlive(false);
        void conns.reconcileTicks();
      };
      es.onopen = () => {
        setStreamAlive(true);
        void conns.reconcileTicks();
        void refreshPlugins();
        if (opened) {
          list.refetch();
          conns.refetchConns();
          void ws.refetchWs();
          setUsageKey((n) => n + 1);
        }
        opened = true;
      };
    });

    onCleanup(() => {
      clearInterval(syncTimer);
      uninstallProgress();
      clearTimeout(timer);
      conns.clearSyncGrace();
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisibility);
      esClosed = true;
      es?.close();
    });
  });
}
