import { createMemo, createResource, createSignal, Show, type Resource } from "solid-js";
import {
  getJson,
  readSessionPolicy,
  respondPermission,
  setSessionPolicy,
  type PendingAsk,
  type PendingQuestion,
  type SessionView,
} from "./api";
import { t } from "./i18n";
import { explain, ServiceError, fadeSignal } from "./errors";
import { settled } from "./resource";
import { descendantSessions } from "./session-tree";
import { Tip } from "./tip";
import { Icon } from "./icons";
import type { SessionRowSummary } from "./pane-stage";
import { Button } from "@/components/ui/button";

/**
 * What the session is waiting on the reader for: pending permission asks and
 * questions, its own and its subagents', and the switch that stops it asking.
 */
export function useSessionAsks(
  props: { id: string; sessions: SessionRowSummary[] },
  view: Resource<SessionView | undefined>,
  onError: (message: string) => void,
) {
  const [asks, { refetch: refetchAsks }] = createResource(
    () => props.id,
    async () => {
      const r = await getJson<{ pending: PendingAsk[] }>("/permissions");
      return r.pending;
    },
  );
  /**
   * The sessions this one opened, which the sidebar does not show.
   *
   * Their prompts are the reader's to answer all the same: a subagent waiting
   * on an ask stops the conversation they are in, and from here the run simply
   * stops moving. Judged from the list, so a new subagent is picked up the
   * moment it appears.
   */
  const descendants = createMemo(() => descendantSessions(props.sessions, props.id));
  const mine = (sessionId: string) => sessionId === props.id || descendants().has(sessionId);
  /** The subagent's own name, for a card that is not this session's. */
  const asksFrom = (sessionId: string): string | undefined => {
    if (sessionId === props.id) return undefined;
    const row = props.sessions.find((s) => s.summary.session_id === sessionId);
    return row?.title ?? row?.summary.title ?? undefined;
  };
  const [hiddenAsks, setHiddenAsks] = createSignal<ReadonlySet<string>>(new Set());
  const unhideAsk = (request_id: string) =>
    setHiddenAsks((cur) => {
      const next = new Set(cur);
      next.delete(request_id);
      return next;
    });
  const [questions, { refetch: refetchQuestions }] = createResource(
    () => props.id,
    async () => {
      const r = await getJson<{ pending: (PendingQuestion & { session_id: string })[] }>(
        "/questions",
      );
      return r.pending;
    },
  );
  const openQuestions = () => (settled(questions) ?? []).filter((q) => mine(q.session_id ?? props.id));

  /**
   * Whether this session has been told to stop asking.
   *
   * Per session on purpose and not persisted: it is a stance about a
   * conversation in progress, so switching sessions must show what that
   * session is actually doing rather than the last one that was touched.
   *
   * `unknown` is a real answer and not a polite default. A read that failed —
   * a service too old to have the route, a sidecar that has not come up — used
   * to be reported as `inherit`, which drew an ordinary "off" switch and made
   * a broken backend look exactly like a working one. Pressing it then did
   * nothing at all: the write 404'd, the catch undid the flip, and every
   * symptom was the button being dead. Anything unreadable now says so on the
   * button rather than pretending.
   */
  const [autoAccept, { refetch: refetchAutoAccept }] = createResource(
    () => props.id,
    (id) => readSessionPolicy(id).catch(() => ({ mode: "unknown" as const, posture: "ask" as const })),
  );
  const [autoAcceptErr, setAutoAcceptErr] = fadeSignal("");
  const autoAcceptOn = () => autoAccept()?.mode === "auto";
  /**
   * The switch is the temporary form of "don't ask", and only while the saved
   * posture is still "ask". Allow already means that, and deny cannot be
   * opened from here — so under either the shield stops being a switch and
   * becomes a standing label that leads to the setting that decides it. A
   * hidden shield made a global allow invisible, and a reader who set it once
   * forgot it was on.
   */
  const fixedPosture = (): "allow" | "deny" | undefined => {
    const read = autoAccept();
    if (!read || read.mode === "unknown" || read.posture === "ask") return undefined;
    return read.posture;
  };
  const showAutoAccept = () => {
    const read = autoAccept();
    if (!read) return false;
    if (read.mode === "unknown") return true;
    return read.posture === "ask";
  };
  const toggleAutoAccept = async () => {
    const next = autoAcceptOn() ? "inherit" : "auto";
    setAutoAcceptErr("");
    // Flip the reader's own read first. The route is a local POST and the
    // answer is already known; waiting for it would make the button sit there
    // not having moved, which is how a reader toggles it twice.
    refetchAutoAccept({ mode: next, posture: autoAccept()?.posture ?? "ask" });
    // What was already on screen has to follow. A card still waiting while the
    // header says the session is not waiting any more is the same disagreement
    // this whole switch is meant to remove, and it is the one a reader meets
    // first — they are looking at a permission when they reach for the button.
    // /permissions is global. Only answer cards belonging to this session tree.
    const held = next === "auto" ? openAsks().map((a) => a.request_id) : [];
    for (const request_id of held) setHiddenAsks((cur) => new Set(cur).add(request_id));
    try {
      await setSessionPolicy(props.id, next);
      for (const request_id of held) {
        await respondPermission(request_id, "allow", "once").catch((err) => {
          // 404 is already gone. 409 is already being submitted — a second
          // click, or this switch racing the card. Neither is a failure to
          // put back on screen. Anything else is, and the card comes back.
          const settled = err instanceof ServiceError && (err.status === 404 || err.status === 409);
          if (!settled) unhideAsk(request_id);
        });
      }
      refetchAutoAccept();
      refetchAsks();
    } catch (err) {
      for (const request_id of held) unhideAsk(request_id);
      setAutoAcceptErr(explain(err, "header.autoAccept.err"));
      refetchAutoAccept();
    }
  };

  const respond = async (requestId: string, decision: "allow" | "deny", scope?: "once" | "always") => {
    setHiddenAsks((cur) => new Set(cur).add(requestId));
    try {
      await respondPermission(requestId, decision, scope);
    } catch (err) {
      const missing = err instanceof ServiceError && (err.status === 404 || err.status === 409);
      if (!missing) {
        setHiddenAsks((cur) => {
          const next = new Set(cur);
          next.delete(requestId);
          return next;
        });
        onError(explain(err, "error.permission"));
      }
    }
    refetchAsks();
  };

  const openAsks = () => {
    const pending = settled(asks) ?? [];
    if (pending.length === 0) return [];
    const hidden = hiddenAsks();
    const decided = new Set<string>();
    const finished = new Set<string>();
    for (const turn of settled(view)?.turns ?? []) {
      for (const call of turn.tool_calls) {
        if (call.permission?.request_id && call.permission.decision) decided.add(call.permission.request_id);
        if (call.call_id && call.status !== "pending") finished.add(call.call_id);
      }
    }
    return pending.filter((ask) => {
      if (!mine(ask.session_id)) return false;
      if (hidden.has(ask.request_id) || decided.has(ask.request_id)) return false;
      if (ask.call_id && finished.has(ask.call_id)) return false;
      return true;
    });
  };

  /** A different session: nothing it answered is still being held back. */
  const resetAsks = () => setHiddenAsks(new Set<string>());

  /**
   * The auto-accept switch.
   *
   * It lives in the composer's footer now, beside attach, because that is the
   * question it answers: it decides whether what this message goes out is
   * allowed to run without stopping to ask. The eye is already there, next to
   * the send button the reader is about to press, so "is this one going to ask
   * me?" is answerable before they press it rather than after they scroll back
   * up to a header icon.
   *
   * Amber when it is on, like the permission cards it stands for. Red when the
   * state cannot be read — a switch that might be on and reads as off is the one
   * state worth interrupting the reader for. Unlit when it is off, because off
   * is the ordinary case and should not compete with the send button.
   */
  /** Fixed allow stays quiet; deny keeps the warning colour. Both lead to the setting. */
  const postureBadge = (posture: "allow" | "deny") => (
    <Tip label={t(posture === "allow" ? "header.posture.allow" : "header.posture.deny")}>
      <Button
        type="button"
        size="sm"
        variant="icon"
        aria-label={t(posture === "allow" ? "header.posture.allow.short" : "header.posture.deny.short")}
        data-posture={posture}
        class={`composer-permission-toggle h-[var(--control-icon-md)] shrink-0 gap-1.5 px-1.5 text-xs transition-colors ${
          posture === "deny" ? "text-destructive hover:text-destructive" : "text-muted-foreground hover:bg-accent"
        }`}
        onClick={() => (window.location.hash = "#/settings/permission")}
      >
        <Icon name={posture === "allow" ? "shield-check" : "shield"} class="size-3.5" />
        <span class="composer-permission-label">
          {t(posture === "allow" ? "header.posture.allow.short" : "header.posture.deny.short")}
        </span>
      </Button>
    </Tip>
  );

  const autoAcceptToggle = () => (
    <Show when={fixedPosture()} fallback={sessionSwitch()}>
      {(posture) => postureBadge(posture())}
    </Show>
  );

  const sessionSwitch = () => (
    <Show when={showAutoAccept()}>
      <Tip
        label={
          autoAcceptErr() ||
          (autoAccept()?.mode === "unknown"
            ? t("header.autoAccept.broken")
            : t(autoAcceptOn() ? "header.autoAccept.on" : "header.autoAccept.off"))
        }
      >
        <Button
          type="button"
          size={autoAcceptOn() && !autoAcceptErr() && autoAccept()?.mode !== "unknown" ? "sm" : "icon-sm"}
          variant="icon"
          aria-pressed={autoAcceptOn()}
          aria-label={t("header.autoAccept")}
          class={`shrink-0 transition-colors ${
            autoAcceptOn() && !autoAcceptErr() && autoAccept()?.mode !== "unknown"
              ? "composer-permission-toggle h-[var(--control-icon-md)] gap-1.5 px-1.5 text-xs"
              : ""
          } ${
            autoAcceptErr() || autoAccept()?.mode === "unknown"
              ? "text-destructive hover:text-destructive"
              : autoAcceptOn()
                ? "text-event-permission hover:text-event-permission"
                : "text-muted-foreground"
          }`}
          onClick={() => void toggleAutoAccept()}
        >
          <Icon name="shield-check" class="size-3.5" />
          <Show when={autoAcceptOn() && !autoAcceptErr() && autoAccept()?.mode !== "unknown"}>
            <span class="composer-permission-label">{t("header.autoAccept.short")}</span>
          </Show>
        </Button>
      </Tip>
    </Show>
  );

  return {
    promptsFailed: () => Boolean(questions.error || asks.error),
    refetchAsks,
    refetchQuestions,
    refetchAutoAccept,
    asksFrom,
    openAsks,
    openQuestions,
    respond,
    resetAsks,
    autoAcceptToggle,
  };
}
