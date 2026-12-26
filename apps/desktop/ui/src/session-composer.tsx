import {
  createEffect,
  createMemo,
  createSignal,
  createUniqueId,
  For,
  on,
  onCleanup,
  Show,
  untrack,
  type JSX,
} from "solid-js";
import {
  abortSession,
  cancelQueued,
  findFiles,
  revertSession,
  runCommand,
  runShell,
  sendPrompt,
  type CommandInfo,
  type OptionsResponse,
  type PromptChoice,
  type SessionCapabilities,
  type SessionView,
} from "./api";
import { Icon } from "./icons";
import { num, t, tn } from "./i18n";
import { explain, fadeSignal } from "./errors";
import { displayTitle } from "./session-title";
import { Tip } from "./tip";
import { DevRunningMark } from "./dev-mark";
import { SchedulePill, type ScheduleSummary } from "./schedule-pill";
import { TerminalPill, type TerminalSummary } from "./terminal-pill";
import {
  planFingerprint,
  planVisible,
  readPlanDismissed,
  writePlanDismissed,
} from "./plan-progress";
import { PlanStrip } from "./plan-strip";
import { GoalButton, GoalStrip, goalButtonShown, useGoal } from "./goal-bar";
import { runInProgress, SEND_GRACE_MS } from "./live";
import { createSessionStop } from "./session-stop";
import { ComposerToolbar, type ComposerAction, type ComposerActionGroup } from "./composer-toolbar";
import { createComposerDelivery } from "./composer-delivery";
import {
  createSessionQueues,
  parkSessionQueues,
  persistSessionQueues,
  queueGate,
  restoreColdDraft,
  restoreSessionDraft,
  takeIdleHeads,
} from "./composer-queue";
import { acceptedPromptVerdict, withEcho, type PendingEcho } from "./prompt-echo";
import {
  flushDrafts,
  navigateHistory,
  readDraft,
  readHistory,
  rememberPrompt,
  scheduleDraft,
  sessionContext,
  writeDraft,
  writeHistory,
  writeQueuedText,
} from "./prompt-memory";
import { alreadyLanded, newMessageId, retryMessageId } from "./message-id";
import {
  attachmentProblem,
  composerCap,
  composerPaste,
  composerResize,
  composerValueWrite,
  commandOf,
  commandParts,
  shellOf,
  insertPick,
  matchCommands,
  slashMenuEnter,
  slashRowSelect,
  MAX_ATTACHMENTS,
  stepAgent,
  promptParts,
  restoreFailed,
  toAttachment,
  triggerAt,
  type Attachment,
  type Outgoing,
  type Trigger,
} from "./composer-input";
import { AttachmentStrip, ComposerMenu, type MenuItem } from "./composer-menu";
import { ContextRing, SessionInfo } from "./session-info";
import { paneWorkspace } from "./session-chrome";
import { Button } from "@/components/ui/button";
import { Picker } from "@/components/ui/picker";
import { ProviderIcon } from "./provider-icon";
import { hiddenProviders, modelDisplayName, modelPickerOptions, visibleModels } from "./provider-visibility";
import { agentForComposer, agentInherited } from "./agent-preference";
import { modelForComposer, readPreferredModel, writePreferredModel } from "./model-preference";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";

function sessionModel(v: SessionView | undefined): string | undefined {
  const turns = v?.turns ?? [];
  for (let i = turns.length - 1; i >= 0; i--) {
    const assistant = turns[i]?.assistant;
    if (!assistant) continue;
    for (let j = assistant.length - 1; j >= 0; j--) {
      if (assistant[j]?.model) return assistant[j]!.model;
    }
  }
  return undefined;
}

/**
 * The agent the session is using.
 *
 * The session carries it, not the reader: the backend switches the agent for
 * the whole conversation, and every reply records the agent that wrote it.
 */
/** Replies newest first, one step at a time. The caller stops once it has an agent. */
function* repliesNewestFirst(v: SessionView | undefined): Generator<string | undefined> {
  const turns = v?.turns ?? [];
  for (let i = turns.length - 1; i >= 0; i--) {
    const steps = turns[i]?.assistant;
    if (!steps) continue;
    for (let j = steps.length - 1; j >= 0; j--) yield steps[j]?.agent;
  }
}

function sessionAgent(
  v: SessionView | undefined,
  agents: readonly { name: string; mode?: string }[],
): string | undefined {
  return agentInherited({ sessionAgent: v?.agent, agents, repliesNewestFirst: repliesNewestFirst(v) });
}

function splitModel(id: string): { providerID: string; modelID: string } | undefined {
  const i = id.indexOf("/");
  if (i <= 0) return undefined;
  return { providerID: id.slice(0, i), modelID: id.slice(i + 1) };
}

export function useSessionComposer(args: {
  sessionId: () => string;
  /** the settled session view; undefined while booting or on error */
  view: () => SessionView | undefined;
  booting: () => boolean;
  caps: () => SessionCapabilities | undefined;
  commands: () => CommandInfo[] | undefined;
  /** runs a `source: "builtin"` entry; the backend owns the rest of the list */
  onBuiltin: (name: string, args: string) => void | Promise<void>;
  /** Set when the session cannot take input — a child session is driven by
   *  its parent. The value is the reason shown where the placeholder was. */
  readOnly?: () => string | undefined;
  options: () => OptionsResponse | undefined;
  replayPos: () => number | null;
  refreshView: (full?: boolean) => Promise<void>;
  /** the git branch, for the details popover — the header chip hides when narrow */
  branch?: () => string | undefined;
  /**
   * Busy flags from the session list.
   *
   * A queue for a session that is not on screen drains from this, because
   * that session's view is not being read. No row means the list has not
   * spoken, and the queue waits.
   */
  sessionActivity: () => readonly { id: string; busy: boolean }[];
}) {
  const opencode = () => args.caps()?.extension === "opencode";
  const connected = () => args.caps()?.connected !== false;
  /** A read-only session or a historical replay snapshot refuses at the logic
   *  layer too: a readonly textarea still fires Enter, and cite/edit/quick-command
   *  paths act without touching the box. */
  const writable = () => args.readOnly?.() === undefined && args.replayPos() === null;
  const initialSessionId = args.sessionId();
  const sessionQueues = createSessionQueues<Outgoing>(initialSessionId);
  const [draft, setDraft] = createSignal(restoreColdDraft(initialSessionId));
  const [queued, setQueuedSignal] = createSignal<Outgoing[]>(sessionQueues.current());
  const deliveries = createComposerDelivery({
    /**
     * A message that never left goes back into its session's queue, in memory.
     *
     * It used to be written to storage and nothing else, and nothing on screen
     * reads storage: the queue looked empty, the message was invisible, and it
     * reappeared — the whole backlog at once — the next time that session was
     * opened. Storage stays as the restart copy; the queue is what the reader
     * sees and can remove from.
     */
    onRetain: (sessionId, out) => {
      const existing = sessionQueues.read(sessionId);
      // `retain` can run more than once for one message — every stale
      // settlement retains it again — and the queue is a list of things to
      // send, not a log of attempts.
      if (existing.some((m) => m.text === out.text && m.sessionId === sessionId)) return;
      sessionQueues.replaceSession(sessionId, [out, ...existing]);
      if (sessionId === untrack(args.sessionId)) setQueuedSignal(sessionQueues.read(sessionId));
    },
  });
  onCleanup(deliveries.invalidate);
  const setQueued = (next: Outgoing[] | ((current: Outgoing[]) => Outgoing[])) =>
    setQueuedSignal((current) => {
      const items = typeof next === "function" ? next(current) : next;
      sessionQueues.replace(items);
      return items;
    });
  const [histIndex, setHistIndex] = createSignal(-1);
  const [histSaved, setHistSaved] = createSignal("");
  const [sendErr, setSendErr] = fadeSignal("");
  /** a one-line confirmation for a built-in command that succeeded quietly (share, …) */
  const [notice, setNotice] = fadeSignal("");
  /**
   * When the backend last took a prompt off our hands.
   *
   * A handover window, not a flag. It opens the moment Enter is pressed and
   * bridges until the projection says `busy`; it opens again when the POST
   * lands, because that is the moment the handover is really done and the wait
   * is now for the projection to catch up. See `runInProgress`.
   */
  const [handover, setHandover] = createSignal<number>();
  const [modelSel, setModelSel] = createSignal("");
  const [detailsOpen, setDetailsOpen] = createSignal(false);
  const [agentSel, setAgentSel] = createSignal("");
  /**
   * The reader moved the picker, and the session has not caught up yet.
   *
   * An agent belongs to its conversation, so the picker follows the session
   * until the reader says otherwise — and follows it again once the session
   * carries the agent they picked.
   */
  const [agentTouched, setAgentTouched] = createSignal(false);
  const [variantSel, setVariantSel] = createSignal("");
  const [modelTouched, setModelTouched] = createSignal(false);
  const [picked, setPicked] = createSignal<string[]>([]);
  const [attachments, setAttachments] = createSignal<Attachment[]>([]);
  /**
   * The send this draft is a retry of, when it is one.
   *
   * The id is reused only while the words and attachment urls are exactly the
   * failed send's; an edited retry is a different message and mints its own.
   */
  const [retryOf, setRetryOf] = createSignal<{ messageId: string; text: string; attachments: string[] } | undefined>(undefined);
  const [trigger, setTrigger] = createSignal<Trigger>();
  /** the trigger start the user closed with Escape; it stays closed until they type elsewhere */
  const [dismissedAt, setDismissedAt] = createSignal<number>();
  /** tagged with what they were found for, so a list never shows under the other trigger */
  const [menuList, setMenuList] = createSignal<{ kind: Trigger["kind"]; query: string; items: MenuItem[] }>({
    kind: "file",
    query: "",
    items: [],
  });
  const [menuActive, setMenuActive] = createSignal(0);
  const [attachErr, setAttachErr] = fadeSignal("");
  /**
   * Why the queue is holding, per session.
   *
   * A stop and a failed send both hold the queue, and they are not the same
   * sentence. The hold belongs to the session: leaving and coming back used
   * to clear it, because the flag was one boolean for the whole composer.
   */
  const queueHolds = new Map<string, "stopped" | "send">();
  const [queueHold, setQueueHold] = createSignal<"stopped" | "send" | null>(null);
  const applyHold = (id: string, hold: "stopped" | "send" | null) => {
    if (hold) queueHolds.set(id, hold);
    else queueHolds.delete(id);
    if (id === untrack(args.sessionId)) setQueueHold(hold);
  };
  const setQueuePaused = (paused: boolean) => {
    applyHold(untrack(args.sessionId), paused ? "stopped" : null);
  };
  const queuePaused = () => queueHold() !== null;
  let composerClosed = false;
  // `deliver` and the drain effect both write this. The binding has to exist
  // before those closures, or it is still in the temporal dead zone.
  let persistedQueueSessions = new Set<string>();
  const inflightSessions = new Set<string>();
  const graceUntil = new Map<string, number>();
  const graceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const [drainClock, setDrainClock] = createSignal(0);
  const armGrace = (sessionId: string) => {
    const previous = graceTimers.get(sessionId);
    if (previous) clearTimeout(previous);
    graceUntil.set(sessionId, Date.now() + SEND_GRACE_MS);
    const timer = setTimeout(() => {
      graceTimers.delete(sessionId);
      if (composerClosed) return;
      graceUntil.delete(sessionId);
      setDrainClock((n) => n + 1);
    }, SEND_GRACE_MS);
    graceTimers.set(sessionId, timer);
  };
  /** turn the next send should revert first, set when the reader edits a message */
  const [editTurnId, setEditTurnId] = createSignal<string>();
  const menuId = createUniqueId();
  let draftEl: HTMLTextAreaElement | undefined;
  let fileInput: HTMLInputElement | undefined;
  /** Set for the whole IME composition, including the input events inside it. */
  let composing = false;
  /** Character count at the last height decision, so a longer key is not a shrink. */
  let seenChars = 0;
  /** Pixel height of a one-line draft. Backspace below this does not remeasure. */
  let singleLineHeight = 0;

  const citeLine = (note: string) => {
    setDraft((cur) => (cur && !cur.endsWith("\n") ? `${cur}\n${note}` : `${cur}${note}`));
    draftEl?.focus();
  };

  const autogrow = (widthGrew = false) => {
    const el = draftEl;
    if (!el) return;
    const textShrunk = el.value.length < seenChars;
    seenChars = el.value.length;
    const singleLine =
      singleLineHeight > 0 && !el.value.includes("\n") && el.clientHeight <= singleLineHeight + 1;
    const cap = composerCap(getComputedStyle(el).maxHeight);
    const decision = composerResize({
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
      textShrunk,
      widthGrew,
      singleLine,
      cap,
    });
    if (decision.action === "keep") {
      if (!el.value.includes("\n") && !el.style.height && el.clientHeight > 0) singleLineHeight = el.clientHeight;
      return;
    }
    if (decision.action === "grow") {
      el.style.height = `${decision.height}px`;
    } else {
      el.style.height = "auto";
      singleLineHeight = el.clientHeight;
      el.style.height = `${Math.min(el.scrollHeight, cap)}px`;
    }
    // A taller box keeps its old scroll offset, and WebKit's own reveal of the
    // caret after the input event still measures the shorter box: the caret
    // the reader is typing at ends up below the fold. Follow it once now and
    // once after that reveal.
    const followCaret = () => {
      if (el.selectionEnd === el.value.length && el.scrollHeight > el.clientHeight + 1) el.scrollTop = el.scrollHeight;
    };
    followCaret();
    requestAnimationFrame(followCaret);
  };

  const menuItems = () => (menuList().kind === trigger()?.kind ? menuList().items : []);
  /** a search still on its way, or not started, is not "no matches" */
  const menuHint = () => {
    const tr = trigger();
    const list = menuList();
    const stale = !tr || list.kind !== tr.kind || list.query !== tr.query;
    return tr?.kind === "file" && (!tr.query || stale) ? t("composer.menu.search_files") : undefined;
  };
  const menuOpen = () => {
    const tr = trigger();
    if (!tr || tr.start === dismissedAt()) return false;
    return tr.kind === "file" ? opencode() : Array.isArray(args.commands());
  };

  createEffect(() => {
    const tr = trigger();
    if (!tr || tr.kind !== "command") return;
    const list = matchCommands(args.commands() ?? [], tr.query).slice(0, 50);
    setMenuList({
      kind: "command",
      query: tr.query,
      items: list.map((c) => ({
        key: c.name,
        value: c.name,
        label: `/${c.name}`,
        detail: c.description,
        badge:
          c.source === "mcp"
            ? t("composer.menu.source.mcp")
            : c.source === "skill"
              ? t("composer.menu.source.skill")
              : undefined,
      })),
    });
    setMenuActive(0);
  });

  let fileSearch: AbortController | undefined;
  let fileTimer: ReturnType<typeof setTimeout> | undefined;
  createEffect(() => {
    const tr = trigger();
    clearTimeout(fileTimer);
    fileSearch?.abort();
    if (!tr || tr.kind !== "file" || !opencode()) return;
    if (!tr.query) {
      setMenuList({ kind: "file", query: "", items: [] });
      return;
    }
    fileTimer = setTimeout(() => {
      const ctl = (fileSearch = new AbortController());
      void findFiles(args.sessionId(), tr.query, ctl.signal)
        .then((paths) => {
          if (ctl.signal.aborted) return;
          setMenuList({
            kind: "file",
            query: tr.query,
            items: (paths ?? []).map((p) => {
              const cut = p.lastIndexOf("/");
              return { key: p, value: p, label: p.slice(cut + 1), detail: cut > 0 ? p.slice(0, cut) : undefined };
            }),
          });
          setMenuActive(0);
        })
        .catch(() => {});
    }, 120);
  });
  onCleanup(() => {
    clearTimeout(fileTimer);
    fileSearch?.abort();
  });

  const track = () => {
    const tr = draftEl ? triggerAt(draft(), draftEl.selectionStart ?? 0) : undefined;
    if (tr?.start !== dismissedAt()) setDismissedAt(undefined);
    const cur = trigger();
    // a click or caret key that lands on the same trigger must not reset the active row
    if (cur && tr && cur.kind === tr.kind && cur.start === tr.start && cur.end === tr.end && cur.query === tr.query) return;
    setTrigger(tr);
  };

  const pick = (i: number) => {
    const tr = trigger();
    const item = menuItems()[i];
    if (!tr || !item || !draftEl) return;
    const next = insertPick(draft(), tr, item.value);
    if (tr.kind === "file") setPicked((p) => (p.includes(item.value) ? p : [...p, item.value]));
    setDraft(next.text);
    setTrigger(undefined);
    queueMicrotask(() => {
      autogrow();
      draftEl?.setSelectionRange(next.caret, next.caret);
      draftEl?.focus();
    });
  };

  /** The row Enter would use. A menu still catching up to the query falls back to the first match. */
  const commandHighlight = () => {
    const tr = trigger();
    if (tr?.kind !== "command") return undefined;
    const list = menuList();
    if (list.kind === "command" && list.query === tr.query) return menuItems()[menuActive()]?.value;
    return matchCommands(args.commands() ?? [], tr.query)[0]?.name;
  };

  let attachSeq = 0;
  const addFiles = async (from: ArrayLike<File>) => {
    // a FileList empties once its input is reset or its event is over
    const files = Array.from(from);
    setAttachErr("");
    const full = () => {
      if (attachments().length < MAX_ATTACHMENTS) return false;
      setAttachErr(t("composer.attach.too_many", { n: MAX_ATTACHMENTS }));
      return true;
    };
    for (const file of files) {
      if (full()) return;
      const problem = attachmentProblem(file);
      if (problem) {
        setAttachErr(t("composer.attach.too_big", { name: file.name || "file" }));
        continue;
      }
      let a: Attachment;
      try {
        if (file.type.startsWith("image/") && typeof createImageBitmap === "function") {
          // OpenCode drops an undecodable image without a reply or an idle
          (await createImageBitmap(file)).close();
        }
        a = await toAttachment(file, String(++attachSeq));
      } catch {
        setAttachErr(t("composer.attach.unreadable", { name: file.name || "file" }));
        continue;
      }
      if (full()) return;
      setAttachments((list) => [...list, a]);
    }
  };
  const canAttach = () => writable() && args.caps()?.attachments === true;

  const generating = () => runInProgress({ handover: handover(), busy: args.view()?.busy });

  /**
   * The handover deadline, so it cannot outlive the run it was opened for.
   *
   * Timed rather than left to an event because the event it waits for is the
   * one that may never come: the backend saying idle is the ordinary way out,
   * and a session that finished without saying so has no other signal to give.
   * This is the backstop, so it is armed on the way in rather than trusted to
   * be cleared on the way out.
   */
  let handoverTimer: ReturnType<typeof setTimeout> | undefined;
  const openHandover = () => {
    clearTimeout(handoverTimer);
    handoverTimer = undefined;
    // The projection already says the session is running — the backend can mark
    // it busy before the POST that handed it the prompt comes back. There is
    // nothing left for a window to cover, and holding one anyway would be the
    // two latches again, just narrower.
    if (args.view()?.busy === true) {
      setHandover(undefined);
      return;
    }
    handoverTimer = setTimeout(() => setHandover(undefined), SEND_GRACE_MS);
    setHandover(Date.now());
  };
  const closeHandover = () => {
    clearTimeout(handoverTimer);
    handoverTimer = undefined;
    setHandover(undefined);
  };
  onCleanup(closeHandover);

  // The projection has caught up with the handover, so `busy` is the only word
  // left and it changes for honest reasons. Without this the two sat OR-ed
  // together for the life of the session, and a `busy` that recovered on a
  // re-fetch still left the composer queueing.
  createEffect(() => {
    if (args.view()?.busy === true) closeHandover();
  });

  createEffect(() => {
    const agents = args.options()?.agents ?? [];
    const view = args.view();
    const ready = !!view && view.session_id === args.sessionId() && !args.booting();
    const inherited = ready ? sessionAgent(view, agents) : undefined;
    const next = agentForComposer({ touched: agentTouched(), ready, inherited, agents });
    if (next !== undefined) {
      setAgentSel(next);
      return;
    }
    // The reader's own pick stands until the session carries it. Once it does,
    // the picker follows the session again — a switch by another client is then
    // visible instead of being overwritten by the next send.
    if (agentTouched() && inherited === agentSel()) setAgentTouched(false);
  });

  const allModels = () => args.options()?.models ?? [];
  /**
   * Providers the reader hid from the picker in settings. The current model is
   * still listed below even when its provider is hidden: a session that already
   * names a model must not be silently moved to another one.
   */
  const shownModels = () => visibleModels(allModels());

  createEffect(() => {
    const view = args.view();
    const ready = !!view && view.session_id === args.sessionId() && !args.booting();
    const next = modelForComposer({
      touched: modelTouched(),
      ready,
      inherited: ready ? sessionModel(view) : undefined,
      models: shownModels(),
      remembered: readPreferredModel(),
    });
    if (next !== undefined) setModelSel(next);
  });

  const selectedModel = () =>
    allModels().find((m) => `${m.providerID}/${m.modelID}` === modelSel());
  const shownModel = () => {
    const chosen = selectedModel();
    if (chosen) return modelDisplayName(chosen);
    return splitModel(modelSel())?.modelID || modelSel();
  };
  // empty model means "server default"; still offer that leading model's efforts
  const effortModel = () =>
    selectedModel() ?? shownModels().find((m) => (m.variants?.length ?? 0) > 0);
  const modelOptions = () =>
    modelPickerOptions(allModels(), modelSel(), hiddenProviders(), {
      hidden: t("picker.hiddenProvider"),
      unavailable: t("picker.unavailable"),
    });

  /**
   * The prompt the reader just sent and the backend has not echoed back.
   *
   * Everything before this point was a round trip with an empty column in the
   * middle of it: POST, the agent's SDK, its event stream, SSE back, and a
   * second request for the tail. `turns()` puts the sentence on screen at the
   * instant Enter is pressed and drops it the moment the store's turn count
   * passes the baseline `deliver` recorded, so the real one replaces it rather
   * than joining it.
   */
  const [echo, setEcho] = createSignal<PendingEcho>();
  /**
   * One echo per session. Switching away used to drop it, so a prompt the
   * backend had accepted but not yet written came back as an empty column.
   * The signal is only the session on screen; the map is what survives a switch.
   */
  const echoes = new Map<string, PendingEcho>();
  /** Sessions whose accept window ended without a turn, noticed on return. */
  const unconfirmed = new Set<string>();
  /**
   * The window ended while the session still looked running. The error waits
   * until it is idle and the echo is still the pending sentence. Clearing the
   * watch on busy is what used to drop that notice for good.
   */
  const awaitIdle = new Set<string>();
  const acceptedTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const clearAcceptedWatch = (sessionId: string) => {
    const timer = acceptedTimers.get(sessionId);
    if (timer) clearTimeout(timer);
    acceptedTimers.delete(sessionId);
    unconfirmed.delete(sessionId);
    awaitIdle.delete(sessionId);
  };
  /**
   * After a prompt is accepted, wait out the handover. A session that is still
   * idle and still on the same user turn did not start the run. The sentence
   * stays in the echo — restoring the draft would let the reader send it again.
   */
  const armAcceptedWatch = (sessionId: string) => {
    clearAcceptedWatch(sessionId);
    const timer = setTimeout(() => {
      acceptedTimers.delete(sessionId);
      if (composerClosed) return;
      const pending = echoes.get(sessionId);
      if (!pending) return;
      const onScreen = untrack(args.sessionId) === sessionId;
      const view = onScreen ? untrack(args.view) : undefined;
      const viewMatches = view?.session_id === sessionId;
      const listedBusy = args.sessionActivity().some((row) => row.id === sessionId && row.busy);
      if ((viewMatches && view.busy === true) || listedBusy) {
        awaitIdle.add(sessionId);
        return;
      }
      if (!viewMatches) {
        unconfirmed.add(sessionId);
        return;
      }
      const verdict = acceptedPromptVerdict({ busy: false, turns: view.turns, echo: pending });
      if (verdict === "landed") {
        echoes.delete(sessionId);
        setEcho(undefined);
        return;
      }
      if (verdict === "unconfirmed") setSendErr(t("composer.unconfirmed"));
    }, SEND_GRACE_MS);
    acceptedTimers.set(sessionId, timer);
  };
  createEffect(() => {
    const id = args.sessionId();
    const view = args.view();
    if (!view || view.session_id !== id) return;
    const pending = echoes.get(id);
    const verdict = acceptedPromptVerdict({
      busy: view.busy === true,
      turns: view.turns,
      echo: pending,
    });
    if (verdict === "landed") {
      echoes.delete(id);
      clearAcceptedWatch(id);
      setEcho(undefined);
      return;
    }
    setEcho(pending);
    if (view.busy === true || (!unconfirmed.has(id) && !awaitIdle.has(id))) return;
    unconfirmed.delete(id);
    awaitIdle.delete(id);
    if (verdict === "unconfirmed") setSendErr(t("composer.unconfirmed"));
  });

  const currentChoice = (): PromptChoice => {
    const chosen = selectedModel();
    const implied = !chosen && variantSel() ? effortModel() : undefined;
    const source = chosen ?? implied;
    const model = source
      ? { providerID: source.providerID, modelID: source.modelID }
      : splitModel(modelSel());
    return { model, agent: agentSel() || undefined, variant: variantSel() || undefined };
  };

  /**
   * The messages this composer has handed to the backend, by the id each one
   * carries.
   *
   * That id is the turn the message becomes and the inbox item it sits in
   * while the agent is busy, so a queued message can be taken back by it — and
   * taking one back to write it again needs what went out with it, not just
   * the words the transcript shows.
   */
  const sent = new Map<string, Outgoing>();
  /** How many sends stay remembered. One sitting in a queue is never older than the newest few. */
  const SENT_KEPT = 40;
  const rememberSent = (out: Outgoing) => {
    if (!out.messageId) return;
    sent.delete(out.messageId);
    sent.set(out.messageId, out);
    while (sent.size > SENT_KEPT) {
      const oldest = sent.keys().next().value;
      if (oldest === undefined) break;
      sent.delete(oldest);
    }
  };

  const deliver = async (out: Outgoing) => {
    // The session this message was written for. A queued message carries its
    // own; a direct send has none and means the one on screen.
    const target = out.sessionId ?? untrack(args.sessionId);
    const onScreen = () => untrack(args.sessionId) === target;
    // This message is already in the session: the request landed and its
    // answer was lost. Sending it again would put the same sentence in
    // twice, so this send is already done.
    if (onScreen() && alreadyLanded(args.view(), out.messageId)) {
      setSendErr("");
      sessionStop.clearStopped();
      applyHold(target, null);
      return;
    }
    // Capture run state before `openHandover()` arms the send grace window,
    // otherwise an idle edit would look busy and needlessly abort first.
    const wasBusy =
      (onScreen() && (generating() || args.view()?.busy === true)) ||
      args.sessionActivity().some((row) => row.id === target && row.busy);
    inflightSessions.add(target);
    // A confirmation about the run that just ended says nothing about the one
    // starting, and two of them stacked read as a session stopped twice.
    // None of this belongs on the session the reader happens to be looking at
    // when a different session's queue leaves.
    if (onScreen()) {
      setSendErr("");
      sessionStop.clearStopped();
      openHandover();
      setHistIndex(-1);
      // The reader's own sentence goes on screen now. A new real turn replaces
      // it by count or identity: a revert can remove the old row before the
      // resent one arrives, leaving the count exactly where it started.
      const turns = args.view()?.turns ?? [];
      const pending = { base: turns.length, baseTurnId: turns.at(-1)?.turn_id, text: out.text };
      echoes.set(target, pending);
      setEcho(pending);
    }
    if (out.text) writeHistory(rememberPrompt(readHistory(), out.text));
    // A queued message keeps the model it was queued with. Falling back to the
    // pickers is only safe for the session on screen; another session's model
    // is not this message's.
    const choice = out.choice ?? (onScreen() ? currentChoice() : {});
    // A leading `!` is a shell command, not a prompt and not a slash command.
    // Checked first: `/` and `!` cannot both lead, and reading the draft twice
    // would let a command named like a shell call win on a tie that cannot exist.
    const shell = args.caps()?.shell ? shellOf(out.text) : undefined;
    const command = shell
      ? undefined
      : args.caps()?.commands
        ? commandOf(out.text, (args.commands() ?? []).map((c) => c.name))
        : undefined;
    let revertFailed = false;
    await deliveries.settle({
      sessionId: target,
      out,
      request: async () => {
        if (out.revertTurnId) {
          try {
            // A busy session refuses revert on OpenCode. Stop it first, the
            // same way revertTurn and /undo do, before staging the boundary.
            if (wasBusy && args.caps()?.abort !== false) await abortSession(target);
            await revertSession(target, out.revertTurnId);
          } catch (err) {
            revertFailed = true;
            throw err;
          }
        }
        if (shell) {
          // Deliberately no attachments: the shell endpoint takes a command
          // string, and a file the reader attached would be dropped in silence if
          // this path were chosen with one in hand.
          await runShell(target, shell, choice);
        } else if (command) {
          await runCommand(target, { ...command, parts: commandParts(out.text, out.picked, out.attachments) }, choice);
        } else {
          await sendPrompt(target, promptParts(out.text, out.picked, out.attachments), choice, out.messageId);
        }
      },
      onSuccess: () => {
        inflightSessions.delete(target);
        if (composerClosed) return;
        rememberSent(out);
        armAcceptedWatch(target);
        if (onScreen()) {
          // The backend has it now. The handover that mattered — "the reader gave
          // this over and nothing has come back" — is over; what is left is the
          // projection catching up, so the window restarts from here rather than
          // from the press.
          openHandover();
          return;
        }
        // The list may already show the run. A grace on top of that would hold
        // the next follow-up after the run had finished.
        if (args.sessionActivity().some((row) => row.id === target && row.busy)) return;
        armGrace(target);
      },
      onFailure: (err) => {
        inflightSessions.delete(target);
        echoes.delete(target);
        clearAcceptedWatch(target);
        if (untrack(args.sessionId) === target) setEcho(undefined);
        if (composerClosed || !onScreen()) {
          if (composerClosed) return;
          // The words stay on the session they were typed in. Putting them in
          // the draft on screen, or in this session's draft, is how a switch
          // used to look like the queue had been given up.
          sessionQueues.replaceSession(target, [out, ...sessionQueues.read(target)]);
          persistedQueueSessions = persistSessionQueues(sessionQueues.snapshot(), persistedQueueSessions);
          applyHold(target, "send");
          setDrainClock((n) => n + 1);
          return;
        }
        if (revertFailed && editTurnId() === undefined) setEditTurnId(out.revertTurnId);
        setSendErr(explain(err, "err.send"));
        const back = restoreFailed(out, { text: draft(), picked: picked(), attachments: attachments() });
        setDraft(back.draft.text);
        setPicked(back.draft.picked);
        setAttachments(back.draft.attachments);
        setRetryOf(
          out.messageId
            ? { messageId: out.messageId, text: out.text, attachments: out.attachments.map((attachment) => attachment.url) }
            : undefined,
        );
        if (back.dropped) setAttachErr(t("composer.attach.too_many", { n: MAX_ATTACHMENTS }));
        applyHold(target, "send");
        closeHandover();
        queueMicrotask(autogrow);
      },
    });
  };

  const send = () => {
    if (!writable()) return;
    if (!connected()) {
      setSendErr(t("composer.disconnected"));
      return;
    }
    const revertTurnId = editTurnId();
    if (revertTurnId) setEditTurnId(undefined);
    const retry = retryOf();
    const out: Outgoing = {
      text: draft().trim(),
      picked: picked(),
      attachments: attachments(),
      // Stamped at the moment of typing, not at the moment of sending. A queued
      // message can outlive the session it was written in, and the queue drains
      // on whatever is open when the run ends.
      sessionId: args.sessionId(),
      choice: currentChoice(),
      ...(revertTurnId ? { revertTurnId } : {}),
    };
    // The id this message carries. Minted here and not when the request goes
    // out, so a send that is tried again lands once.
    out.messageId = retryMessageId(retry, out) ?? newMessageId();
    if (!out.text && out.attachments.length === 0) return;
    // A `!` command goes to the shell as a string, so an attachment has nowhere
    // to go. Sending anyway would clear the strip and drop the file without a
    // word — the reader would see it leave and never see it arrive. Refused
    // here, before anything is cleared, so the strip stays put to be removed.
    // Gated on the same capability the send path uses: on a backend without
    // `shell`, a `!` draft is an ordinary prompt, and refusing it for carrying
    // an attachment would block a message that was never going to the shell.
    if (args.caps()?.shell && shellOf(out.text) && out.attachments.length > 0) {
      setAttachErr(t("composer.shell.noAttachments"));
      return;
    }
    setQueuePaused(false);
    setDraft("");
    setPicked([]);
    setAttachments([]);
    setRetryOf(undefined);
    setAttachErr("");
    setNotice("");
    setTrigger(undefined);
    if (draftEl) draftEl.style.height = "auto";
    const named = commandOf(out.text, (args.commands() ?? []).map((c) => c.name));
    if (named && (args.commands() ?? []).find((c) => c.name === named.name)?.source === "builtin") {
      // A built-in acts on the session as it stands — it does not queue behind
      // a run in progress, and it sends nothing the transcript would echo.
      if (out.text) writeHistory(rememberPrompt(readHistory(), out.text));
      setHistIndex(-1);
      void Promise.resolve(args.onBuiltin(named.name, named.args)).catch((err) => {
        setSendErr(explain(err, "error.command"));
        // the command never left, so the draft gets it back like a failed send
        if (!draft().trim()) setDraft(out.text);
      });
      return;
    }
    // A message sent while the agent is writing goes out now. The backend
    // takes it into the session and the agent picks it up at the next loop
    // boundary, which is how OpenCode takes it; holding it here would make
    // the reader wait for the whole run instead of the next turn.
    if (generating()) setHistIndex(-1);
    void deliver(out);
  };
  const canSend = () => writable() && connected() && (/\S/.test(draft()) || attachments().length > 0);

  const runSlash = (name: string, slashArgs: string) => {
    setDraft(slashArgs ? `/${name} ${slashArgs}` : `/${name}`);
    send();
  };

  const chooseRow = (i: number) => {
    const item = menuItems()[i];
    if (trigger()?.kind === "command" && item) {
      const decision = slashRowSelect({ name: item.value, commands: args.commands() ?? [] });
      if (decision.action === "run") {
        runSlash(decision.name, decision.args);
        return;
      }
    }
    pick(i);
  };

  // Enter confirmed an IME composition. A finished slash command runs once the
  // text is committed; an ordinary message waits for a real Enter.
  let imeEnter = false;
  const finishComposition = () => {
    if (!imeEnter) return;
    imeEnter = false;
    const decision = slashMenuEnter({
      draft: draft(),
      highlighted: commandHighlight(),
      commands: args.commands() ?? [],
    });
    if (decision.action === "run") runSlash(decision.name, decision.args);
  };

  // Each session's queue leaves when that session's run is idle, including
  // while another session is on screen. Waiting until the reader looks back
  // is what made a return send the follow-up in front of them. One head at a
  // time: the in-flight set holds the rest until this request settles.
  createEffect(() => {
    if (composerClosed) return;
    const visibleId = args.sessionId();
    const replaying = args.replayPos() !== null;
    const view = args.view();
    queueHold();
    queued();
    drainClock();
    const listed = new Map(args.sessionActivity().map((row) => [row.id, row.busy]));
    const now = Date.now();
    const gates = new Map<string, { busy: boolean; held: boolean }>();
    for (const id of sessionQueues.snapshot().keys()) {
      // Handover is one timer for the composer, so it still belongs to the
      // session being left on the frame a switch starts. Only a view that
      // names this session, or the list, is evidence the run has shown up.
      const runningHere = view?.session_id === id && view.busy === true;
      if (listed.get(id) === true || runningHere) graceUntil.delete(id);
      const gate = queueGate({
        visible: id === visibleId,
        listedBusy: listed.has(id) ? listed.get(id) : undefined,
        inflight: inflightSessions.has(id),
        held: queueHolds.has(id),
        now,
        graceUntil: graceUntil.get(id),
      });
      if (gate) gates.set(id, gate);
    }
    const taken = takeIdleHeads(sessionQueues.snapshot(), gates, { id: visibleId, replaying });
    if (taken.sending.length === 0) return;
    for (const send of taken.sending) inflightSessions.add(send.sessionId);
    for (const id of sessionQueues.snapshot().keys()) {
      if (!taken.queues.has(id)) sessionQueues.replaceSession(id, []);
    }
    for (const [id, items] of taken.queues) sessionQueues.replaceSession(id, items);
    setQueuedSignal(sessionQueues.read(visibleId));
    persistedQueueSessions = persistSessionQueues(sessionQueues.snapshot(), persistedQueueSessions);
    for (const send of taken.sending) {
      const item = send.item.sessionId ? send.item : { ...send.item, sessionId: send.sessionId };
      void deliver(item);
    }
  });

  const editQueued = (index: number) => {
    const item = queued()[index];
    if (!item) return;
    const current: Outgoing = {
      text: draft().trim(),
      picked: picked(),
      attachments: attachments(),
      sessionId: args.sessionId(),
      choice: currentChoice(),
    };
    const currentRetry = retryMessageId(retryOf(), current);
    if (currentRetry) current.messageId = currentRetry;
    setQueued((q) => {
      const rest = q.filter((_, i) => i !== index);
      return current.text || current.attachments.length ? [...rest, current] : rest;
    });
    setHistIndex(-1);
    setDraft(item.text);
    setPicked(item.picked);
    setAttachments(item.attachments);
    setRetryOf(
      item.messageId
        ? { messageId: item.messageId, text: item.text, attachments: item.attachments.map((attachment) => attachment.url) }
        : undefined,
    );
    setTrigger(undefined);
    queueMicrotask(() => {
      autogrow();
      draftEl?.focus();
    });
  };

  const context = () => {
    const id = modelSel();
    const model = (args.options()?.models ?? []).find((m) => `${m.providerID}/${m.modelID}` === id);
    return sessionContext(args.view()?.turns ?? [], model?.context, args.view()?.backend);
  };
  const contextLabel = (total: number, percent: number | null) =>
    percent == null
      ? t("context.none", { n: num(total) })
      : t("context.percent", { percent, n: num(total) });

  /**
   * The composer toolbar's pickers and details popover. They are functions
   * because the toolbar instantiates agent and effort twice — once inline and
   * once inside the compact popover — and one element cannot be both.
   */
  const contextSlot = () => (
    <Popover
      open={detailsOpen()}
      onOpenChange={setDetailsOpen}
      gutter={8}
      placement="top-start"
    >
      <Tip
        label={contextLabel(context()?.total ?? 0, context()?.percent ?? null)}
        disabled={detailsOpen()}
      >
        <PopoverTrigger
          variant="icon"
          size="icon-sm"
          class="shrink-0"
          aria-label={t("composer.details")}
        >
          <ContextRing percent={context()?.percent ?? null} />
        </PopoverTrigger>
      </Tip>
      <PopoverContent aria-label={t("info.session")}>
        <Show when={args.view()}>
          {(v) => (
            <SessionInfo
              id={args.sessionId()}
              totals={v().totals}
              context={context()}
              turns={v().turns}
              model={shownModel()}
              modelId={modelSel()}
              backend={v().backend}
              status={v().status}
              busy={v().busy}
              needsInput={v().pending_permissions.length > 0 || v().pending_questions.length > 0}
              retry={v().retry}
              compacting={v().compacting}
              sessionError={v().session_error}
              workspace={v().workspace}
              branch={args.branch?.()}
            />
          )}
        </Show>
      </PopoverContent>
    </Popover>
  );
  const modelAvailable = () =>
    allModels().length > 0 && (Boolean(modelSel()) || !args.booting());
  const modelSlot = () => (
    <Picker
      showValueInTip
      label={t("picker.model")}
      value={modelSel()}
      options={modelOptions()}
      icon={
        <Show when={splitModel(modelSel())}>
          {(m) => <ProviderIcon provider={m().providerID} />}
        </Show>
      }
      // Pseudo groups ("Hidden", "Unavailable") get no mark — only real providers do.
      groupIcon={(group) =>
        allModels().some((m) => m.providerID === group) ? (
          <ProviderIcon provider={group} />
        ) : undefined
      }
      class="composer-model max-w-64"
      contentClass="min-w-64 max-w-80"
      onChange={(value) => {
        setModelTouched(true);
        setModelSel(value);
        setVariantSel("");
        writePreferredModel(value);
      }}
    />
  );
  const effortSlot = () => (
    <Picker
      showValueInTip
      label={t("picker.effort")}
      capitalize
      emptyOption={t("picker.default")}
      placeholder={t("picker.default")}
      value={variantSel()}
      options={(effortModel()?.variants ?? []).map((name) => ({ value: name, label: name }))}
      onChange={setVariantSel}
      class="max-w-24"
    />
  );
  const agentSlot = () => (
    <Picker
      showValueInTip
      label={t("picker.agent")}
      capitalize
      value={agentSel()}
      options={(args.options()?.agents ?? []).map((a) => ({ value: a.name, label: a.name }))}
      onChange={(value) => {
        setAgentSel(value);
        setAgentTouched(true);
      }}
      class="max-w-24"
    />
  );

  const sessionStop = createSessionStop({
    sessionId: args.sessionId,
    generating,
    request: abortSession,
    refresh: () => void args.refreshView(false),
    beforeRequest: closeHandover,
    setQueuePaused,
    setError: setSendErr,
    unconfirmedError: () => t("stop.unconfirmed"),
    requestError: (err) => explain(err, "err.abort"),
  });
  createEffect(sessionStop.checkConfirmation);
  const { stop, stopping, stopped } = sessionStop;
  onCleanup(sessionStop.dispose);

  const editTurn = (turnId: string, text: string) => {
    if (!writable()) return;
    setDraft(text);
    setPicked([]);
    setAttachments([]);
    setAttachErr("");
    setEditTurnId(turnId);
    queueMicrotask(() => {
      autogrow();
      draftEl?.focus();
    });
  };
  const cancelEditTurn = () => {
    setEditTurnId(undefined);
  };

  /**
   * Take a message back out of the backend's own queue.
   *
   * True only when the message is really gone. A message the agent has already
   * picked up is refused by the backend, and the reader is told that rather
   * than shown a withdrawal that did not happen.
   */
  const withdrawQueued = async (turnId: string): Promise<boolean> => {
    if (!writable()) return false;
    const sessionId = untrack(args.sessionId);
    try {
      await cancelQueued(sessionId, turnId);
    } catch (err) {
      if (!composerClosed) setSendErr(explain(err));
      return false;
    }
    sent.delete(turnId);
    // Nothing is going to become of this sentence now, so the accept watch
    // must stop waiting for its turn — otherwise it reports a message that
    // was withdrawn on purpose as one the backend lost.
    clearAcceptedWatch(sessionId);
    if (!composerClosed) {
      setSendErr("");
      void args.refreshView(false);
    }
    return true;
  };

  const cancelQueuedTurn = (turnId: string) => {
    void withdrawQueued(turnId);
  };

  /**
   * Take a queued message back and write it again.
   *
   * A message the backend is holding cannot be edited in place — it can be
   * taken back or left alone — so this is a withdrawal plus the words, the
   * attachments and the picked files it went out with. Nothing is reverted:
   * the message was never in the record, so there is no turn to revert.
   */
  const editQueuedTurn = (turnId: string, text: string) => {
    const out = sent.get(turnId);
    void withdrawQueued(turnId).then((gone) => {
      if (!gone || composerClosed) return;
      const back = restoreFailed(
        out ?? { text, picked: [], attachments: [] },
        { text: draft(), picked: picked(), attachments: attachments() },
      );
      setEditTurnId(undefined);
      setDraft(back.draft.text);
      setPicked(back.draft.picked);
      setAttachments(back.draft.attachments);
      // A new message, not a retry: the id it carried has been withdrawn, and
      // these are the reader's words to change.
      setRetryOf(undefined);
      setAttachErr(back.dropped ? t("composer.attach.too_many", { n: MAX_ATTACHMENTS }) : "");
      setTrigger(undefined);
      queueMicrotask(() => {
        autogrow();
        draftEl?.focus();
      });
    });
  };

  // Drafts persist lazily — a full-string storage write per keystroke is the
  // composer's biggest per-key cost once the text is heavy. The shared writer
  // answers readDraft with what is still queued, so readers like the
  // fresh-session prune see the words before they land; flushing on unmount
  // and pagehide keeps them on disk for the restart after that.
  window.addEventListener("pagehide", flushDrafts);
  onCleanup(() => {
    window.removeEventListener("pagehide", flushDrafts);
    flushDrafts();
  });

  /** What the field last showed — a keystroke's own text needs no DOM write. */
  let domDraft: string | undefined;

  // Keyed on the draft alone: on a switch the new id lands before `resetFor`
  // reads the new draft, and writing then would give it the old session's text.
  // The field is not controlled. A keystroke already put the text in the DOM;
  // writing `value` again restarts an IME composition. Only a draft that
  // arrived from outside, and only once composition is over, is copied in —
  // which `domDraft` knows without reading the box back.
  createEffect(
    on(
      draft,
      (text) => {
        scheduleDraft(untrack(args.sessionId), text);
        const el = draftEl;
        if (!el || text === domDraft || !composerValueWrite({ composing, domValue: el.value, draft: text })) return;
        el.value = text;
        domDraft = text;
        queueMicrotask(autogrow);
      },
      { defer: true },
    ),
  );

  /**
   * Keep every in-memory queue's words on disk. A queue itself is never restored
   * after a restart: only cold initialization takes its text into the draft.
   * Tracking the previous ids also removes storage for queues sent or deleted.
   */
  createEffect(() => {
    queued();
    drainClock();
    persistedQueueSessions = persistSessionQueues(sessionQueues.snapshot(), persistedQueueSessions);
  });

  onCleanup(() => {
    composerClosed = true;
    for (const timer of graceTimers.values()) clearTimeout(timer);
    graceTimers.clear();
    for (const timer of acceptedTimers.values()) clearTimeout(timer);
    acceptedTimers.clear();
    // Leaving the session screen, not switching within it. What is still
    // queued goes back to the draft and is not sent from here.
    parkSessionQueues(sessionQueues.snapshot(), {
      readDraft,
      writeDraft,
      writeQueued: writeQueuedText,
    });
    for (const id of [...sessionQueues.snapshot().keys()]) sessionQueues.replaceSession(id, []);
    persistedQueueSessions = persistSessionQueues(sessionQueues.snapshot(), persistedQueueSessions);
  });

  /** the session behind the composer changed — swap in its own transient state */
  const resetFor = (id: string) => {
    // A switch is not a cancel. The request already in flight belongs to the
    // session that sent it and keeps going; invalidating it here is what put
    // the words back in the draft on the way back.
    const queuedNow = sessionQueues.switch(id);
    setQueuedSignal(queuedNow);
    const restored = deliveries.restore(id, {
      text: readDraft(id),
      picked: [],
      attachments: [],
      sessionId: id,
    });
    // A queue still in memory is the queue. Storage is only the restart
    // copy, and taking it now would put the same words in the draft as well.
    // After a restart the memory queue is empty, so the words come back here.
    setDraft(
      queuedNow.length > 0 ? restored.draft.text : restoreSessionDraft(id, restored.draft.text),
    );
    setHistIndex(-1);
    setHistSaved("");
    setNotice("");
    closeHandover();
    // Hide the echo that belonged to the session being left. Its entry stays
    // in the map; the effect puts it back when this session's view is the one
    // on screen and the turn has not replaced it.
    setEcho(undefined);
    // reset() clears the hold of whichever session is current, and by now
    // that is the one being opened. Put its own hold back.
    const kept = queueHolds.get(id) ?? null;
    sessionStop.reset();
    if (kept) queueHolds.set(id, kept);
    setQueueHold(kept);
    setModelTouched(false);
    setAgentTouched(false);
    /**
     * The new session's model, resolved here rather than cleared and left to
     * the effect above.
     *
     * Both run on a switch, and the effect can get there first: it sees the new
     * session, resolves its model, and then this cleared the answer. Nothing
     * depended on it having been non-empty, so nothing ran again and the picker
     * sat blank next to a transcript that had already loaded. It was
     * intermittent because the effect only re-runs when one of its inputs
     * changes — a reader who had moved the picker before made
     * `setModelTouched(false)` a change, which re-armed it; one who never had
     * got the blank.
     *
     * A session whose view has not arrived yet still resolves to nothing, and
     * that is correct: the effect fills it in when the view lands.
     */
    const opening = args.view();
    const readyNow = !!opening && opening.session_id === id && !args.booting();
    const openingAgents = args.options()?.agents ?? [];
    setModelSel(
      modelForComposer({
        touched: false,
        ready: readyNow,
        inherited: readyNow ? sessionModel(opening) : undefined,
        models: shownModels(),
        remembered: readPreferredModel(),
      }) ?? "",
    );
    // Same race as the model, and the same answer. Leaving the previous
    // session's agent in place would send it; filling in the first agent
    // before this view arrives would send build. Empty means the request
    // names no agent, and the effect fills the real one in when the view lands.
    setAgentSel(
      agentForComposer({
        touched: false,
        ready: readyNow,
        inherited: readyNow ? sessionAgent(opening, openingAgents) : undefined,
        agents: openingAgents,
      }) ?? "",
    );
    setPicked(restored.draft.picked);
    setAttachments(restored.draft.attachments);
    setAttachErr(restored.dropped ? t("composer.attach.too_many", { n: MAX_ATTACHMENTS }) : "");
    setEditTurnId(undefined);
    setRetryOf(undefined);
    setTrigger(undefined);
    queueMicrotask(autogrow);
  };

  const onKeyDown = (e: KeyboardEvent & { currentTarget: HTMLTextAreaElement }) => {
    // 229: the key went to the IME, which some webviews report without isComposing.
    // Enter is the exception: a finished slash command has to run on that key
    // even when the webview stamps it 229, as long as composition is over.
    if (e.isComposing || (e.keyCode === 229 && e.key !== "Enter")) {
      if (e.key === "Enter") imeEnter = true;
      return;
    }
    if (menuOpen()) {
      const n = menuItems().length;
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        if (n) setMenuActive((a) => (a + (e.key === "ArrowDown" ? 1 : n - 1)) % n);
        return;
      }
      if (e.key === "Enter" && !e.shiftKey && n) {
        e.preventDefault();
        if (trigger()?.kind === "command") {
          const decision = slashMenuEnter({
            draft: draft(),
            highlighted: commandHighlight(),
            commands: args.commands() ?? [],
          });
          if (decision.action === "run") {
            runSlash(decision.name, decision.args);
            return;
          }
          if (decision.action === "insert") {
            const i = menuItems().findIndex((item) => item.value === decision.name);
            pick(i >= 0 ? i : menuActive());
            return;
          }
        }
        pick(menuActive());
        return;
      }
      if (e.key === "Tab" && !e.ctrlKey && !e.metaKey) {
        e.preventDefault();
        if (n && !e.shiftKey) chooseRow(menuActive());
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        // App listens for Escape on window to close its own overlays
        e.stopPropagation();
        setDismissedAt(trigger()!.start);
        return;
      }
    }
    if (e.key === "Escape" && editTurnId() !== undefined) {
      e.preventDefault();
      e.stopPropagation();
      setEditTurnId(undefined);
      return;
    }
    if (e.key === "Tab" && opencode() && !e.ctrlKey && !e.altKey && !e.metaKey) {
      const names = (args.options()?.agents ?? []).map((a) => a.name);
      const next = stepAgent(names, agentSel(), e.shiftKey ? -1 : 1);
      if (next) {
        e.preventDefault();
        setAgentSel(next);
        setAgentTouched(true);
        return;
      }
    }
    if ((e.key === "ArrowUp" || e.key === "ArrowDown") && !e.shiftKey && !e.isComposing) {
      const moved = navigateHistory({
        direction: e.key === "ArrowUp" ? "up" : "down",
        text: draft(),
        cursor: e.currentTarget.selectionStart ?? 0,
        index: histIndex(),
        entries: readHistory(),
        saved: histSaved(),
      });
      if (moved.handled) {
        e.preventDefault();
        if (histIndex() < 0) setHistSaved(draft());
        setHistIndex(moved.index);
        setDraft(moved.text);
        setTrigger(undefined);
        queueMicrotask(() => {
          autogrow();
          const pos = moved.cursor === "start" ? 0 : moved.text.length;
          draftEl?.setSelectionRange(pos, pos);
        });
        return;
      }
    }
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      send();
    }
  };

  const onDraftInput: JSX.EventHandler<HTMLTextAreaElement, InputEvent> = (e) => {
    // A composition owns the field until compositionend. An input event that
    // forgets isComposing must not hand the field back early.
    if (e.isComposing) composing = true;
    // Background markdown parsing yields to a keystroke. A row that is only
    // being prepared for a scroll that may never come must not sit between
    // this key and the character it produces.
    domDraft = e.currentTarget.value;
    setDraft(e.currentTarget.value);
    setHistIndex(-1);
    autogrow();
    if (!e.isComposing) track();
  };
  const onCompositionStart = () => {
    composing = true;
  };
  const onCompositionEnd = () => {
    composing = false;
    // The box is what the reader sees. A draft written while the IME owned
    // the field stays out of the box; once composition ends, the signal
    // follows the text that was actually committed.
    const el = draftEl;
    if (el && el.value !== draft()) {
      domDraft = el.value;
      setDraft(el.value);
    }
    // The IME's committed text is a keystroke too.
    track();
    finishComposition();
  };
  const onDraftBlur = () => {
    composing = false;
    setTrigger(undefined);
  };

  const startInput = (prefix: "@" | "/" | "! ") => {
    const current = draft();
    const caret = prefix === "@" ? (draftEl?.selectionStart ?? current.length) : 0;
    const end = prefix === "@" ? (draftEl?.selectionEnd ?? caret) : current.length;
    const before = current.slice(0, caret);
    const spacer = prefix === "@" && /[A-Za-z0-9._%+-]$/.test(before) ? " " : "";
    const next = `${before}${spacer}${prefix}${current.slice(end)}`;
    const nextCaret = before.length + spacer.length + prefix.length;
    setDismissedAt(undefined);
    setDraft(next);
    queueMicrotask(() => {
      autogrow();
      draftEl?.setSelectionRange(nextCaret, nextCaret);
      draftEl?.focus();
      track();
    });
  };

  const runQuickCommand = (name: string) => {
    if (!writable()) return;
    void Promise.resolve(args.onBuiltin(name, "")).catch((err) => {
      setSendErr(explain(err, "error.command"));
    });
  };

  return {
    draft,
    setDraft,
    queued,
    setQueued,
    sendErr,
    setSendErr,
    notice,
    setNotice,
    echo,
    generating,
    canSend,
    send,
    stop,
    stopping,
    stopped,
    attachErr,
    attachments,
    addFiles,
    canAttach,
    canMention: () => writable() && opencode(),
    canStartCommand: () => writable() && !draft().trim() && (args.commands()?.length ?? 0) > 0,
    canStartShell: () => writable() && !draft().trim() && attachments().length === 0 && args.caps()?.shell === true,
    hasBuiltin: (name: string) =>
      (args.commands() ?? []).some((command) => command.name === name && command.source === "builtin"),
    menuOpen,
    menuItems,
    menuActive,
    setMenuActive,
    menuHint,
    menuId,
    trigger,
    setTrigger,
    setHistIndex,
    pick,
    chooseRow,
    finishComposition,
    track,
    autogrow,
    citeLine,
    startInput,
    runQuickCommand,
    editTurn,
    editingTurn: () => editTurnId() !== undefined,
    cancelEditTurn,
    editQueued,
    editQueuedTurn,
    cancelQueuedTurn,
    contextSlot,
    modelAvailable,
    modelSlot,
    effortSlot,
    agentSlot,
    agentSel,
    setAgentSel,
    context,
    modelSel,
    choice: currentChoice,
    clearPending: closeHandover,
    resetFor,
    onKeyDown,
    onDraftInput,
    onCompositionStart,
    onCompositionEnd,
    onDraftBlur,
    bindDraft: (el: HTMLTextAreaElement) => {
      draftEl = el;
      el.value = draft();
      domDraft = el.value;
      seenChars = el.value.length;
      singleLineHeight = 0;
      // The first observation sizes restored drafts. Opening a rail or zooming
      // a pane can then change line wraps without a single input event.
      let width = 0;
      let frame = 0;
      const observer = new ResizeObserver(() => {
        if (!el.clientWidth || el.clientWidth === width) return;
        cancelAnimationFrame(frame);
        frame = requestAnimationFrame(() => {
          const next = el.clientWidth;
          if (!next || next === width) return;
          const grew = width > 0 && next > width;
          width = next;
          if (el.value) autogrow(grew);
        });
      });
      observer.observe(el);
      onCleanup(() => {
        observer.disconnect();
        cancelAnimationFrame(frame);
      });
    },
    focusDraft: () => {
      if (!draftEl) return;
      draftEl.focus();
      const end = draftEl.value.length;
      draftEl.setSelectionRange(end, end);
    },
    bindFileInput: (el: HTMLInputElement) => (fileInput = el),
    openFilePicker: () => fileInput?.click(),
    removeAttachment: (id: string) => {
      setAttachErr("");
      setAttachments((l) => l.filter((a) => a.id !== id));
    },
    optionsAgents: () => args.options()?.agents.length ?? 0,
    effortVariants: () => effortModel()?.variants?.length ?? 0,
    decorateTurns: (turns: SessionView["turns"]) => withEcho(turns, echo()),
    /** The session on screen is running, as the projection says — not the handover window. */
    sessionBusy: () => args.view()?.session_id === args.sessionId() && args.view()?.busy === true,
    /**
     * Whether the queue is holding itself.
     *
     * A stop pauses the queue so the idle it brings does not fire the next
     * follow-up the instant the reader asked it to stop. The pause had no way
     * out that the reader could see or reach: it cleared on the next send, on
     * a failed abort, or on a session switch — none of which is "I stopped, and
     * now I want the rest to go". The items sat there looking queued forever.
     */
    queuePaused,
    queueHold,
    resumeQueue: () => setQueuePaused(false),
  };
}

export type SessionComposerCtl = ReturnType<typeof useSessionComposer>;

type BackgroundSummary = {
  count: () => number;
  commands: () => string[];
  open: () => void;
  active?: () => boolean;
};

export function SessionComposer(props: {
  c: SessionComposerCtl;
  sessionId: () => string;
  plan: SessionView["plan"];
  title: string | undefined;
  /**
   * The auto-accept switch, owned by the session above and rendered here.
   *
   * A slot rather than state of its own, because the switch is a property of
   * the session and not of the composer: two panes have two composers and one
   * session each, and a composer that owned the state would show the wrong one
   * the moment a pane took focus.
   */
  permission?: () => JSX.Element;
  /** the session's goal, shown as a strip on top of the composer and edited from the toolbar */
  goal?: string;
  /** The model reported the goal met. The text stays; the loop does not. */
  goalMet?: boolean;
  /** The reader paused the goal. The text stays; idle does not continue it. */
  goalPaused?: boolean;
  /** The model reported itself blocked, or the run behind the goal failed. The text stays; the loop stops. */
  goalBlocked?: boolean;
  /** Why the goal is blocked, when the report or failure said. */
  goalBlockedReason?: string;
  /** Set when the session cannot take input — the reason replaces the
   *  placeholder and the box goes read-only. */
  readOnly?: () => string | undefined;
  /** Running background commands: the way into the rail's background tab. */
  background?: BackgroundSummary;
  /** This session's schedules and the lightweight schedule editor. */
  schedules?: ScheduleSummary;
  /** Opens the MCP servers panel. */
  onOpenMcp?: () => void;
  /** Opens the skills panel. */
  onOpenSkills?: () => void;
  /** Interactive terminals someone started, even while the rail is closed. */
  terminals?: TerminalSummary;
}) {
  const c = () => props.c;
  let composerEl: HTMLDivElement | undefined;
  const g = useGoal(
    props.sessionId,
    () => props.goal,
    () => props.goalMet,
    () => props.goalPaused,
    () => props.goalBlocked,
    () => props.goalBlockedReason,
  );
  const ro = createMemo(() => props.readOnly?.());
  const [dragging, setDragging] = createSignal(false);
  const [dismissedPlan, setDismissedPlan] = createSignal(readPlanDismissed(props.sessionId()));
  createEffect(
    on(
      props.sessionId,
      (id) => {
        setDragging(false);
        setDismissedPlan(readPlanDismissed(id));
      },
      { defer: true },
    ),
  );
  const planShown = () => planVisible(props.plan, c().generating(), dismissedPlan());
  const dismissPlan = () => {
    const fp = planFingerprint(props.plan);
    setDismissedPlan(fp);
    writePlanDismissed(props.sessionId(), fp);
  };
  const placeholder = () =>
    ro() ??
    (paneWorkspace().mode === "multiplex"
      ? t("pane.composer.target", { title: displayTitle(props.title) ?? t("session.untitled") })
      : t("composer.placeholder.message"));
  const actionGroups = (): ComposerActionGroup[] => {
    return [
      {
        id: "add",
        label: t("composer.actions.add"),
        items: [
          ...(c().canAttach()
            ? [{
                id: "attach",
                label: t("composer.attach"),
                detail: t("composer.actions.attach_hint"),
                icon: "attach",
                onSelect: c().openFilePicker,
              } satisfies ComposerAction]
            : []),
          ...(c().canMention()
            ? [{
                id: "mention",
                label: t("composer.actions.mention"),
                detail: "@",
                icon: "files",
                onSelect: () => c().startInput("@"),
              } satisfies ComposerAction]
            : []),
          ...(c().canStartCommand()
            ? [{
                id: "commands",
                label: t("composer.actions.commands"),
                detail: "/",
                icon: "spark",
                onSelect: () => c().startInput("/"),
              } satisfies ComposerAction]
            : []),
          ...(c().canStartShell()
            ? [{
                id: "shell",
                label: t("composer.actions.shell"),
                detail: "!",
                icon: "terminal",
                onSelect: () => c().startInput("! "),
              } satisfies ComposerAction]
            : []),
        ],
      },
      {
        id: "session",
        label: t("composer.actions.session"),
        items: [
          ...(!ro()
            ? [{
                id: "goal",
                label: t("composer.actions.goal"),
                detail: g.shown() ? t("composer.actions.goal_edit") : t("composer.actions.goal_hint"),
                icon: "target",
                onSelect: g.openEditor,
              } satisfies ComposerAction]
            : []),
          ...(props.schedules
            ? [{
                id: "schedules",
                label: t("composer.actions.schedules"),
                detail: t("composer.actions.schedules_hint"),
                icon: "clock",
                onSelect: props.schedules.open,
              } satisfies ComposerAction]
            : []),
          ...(props.onOpenMcp
            ? [{
                id: "mcp",
                label: t("mcp.title"),
                detail: t("composer.actions.mcp_hint"),
                icon: "mcp",
                onSelect: props.onOpenMcp,
              } satisfies ComposerAction]
            : []),
          ...(props.onOpenSkills
            ? [{
                id: "skills",
                label: t("skill.title"),
                detail: t("composer.actions.skills_hint"),
                icon: "scroll-text",
                onSelect: props.onOpenSkills,
              } satisfies ComposerAction]
            : []),
        ],
      },
      {
        id: "commands",
        label: t("composer.menu.commands"),
        items: [
          ...(c().hasBuiltin("compact")
            ? [{
                id: "compact",
                label: t("composer.actions.compact"),
                detail: t("cmd.compact"),
                icon: "compact",
                onSelect: () => c().runQuickCommand("compact"),
              } satisfies ComposerAction]
            : []),
          ...(c().hasBuiltin("export")
            ? [{
                id: "export",
                label: t("composer.actions.export"),
                detail: t("cmd.export"),
                icon: "download",
                onSelect: () => c().runQuickCommand("export"),
              } satisfies ComposerAction]
            : []),
        ],
      },
    ];
  };
  return (
    <>
      <div class="relative">
        <Show when={c().menuOpen()}>
          <ComposerMenu
            id={c().menuId}
            kind={c().trigger()?.kind ?? "file"}
            items={c().menuItems()}
            active={c().menuActive()}
            hint={c().menuHint()}
            onPick={c().chooseRow}
            onHover={c().setMenuActive}
          />
        </Show>
        {/* Contextual capabilities stay above the composer even when their full
            records live in the global automation page or the rail. */}
        <Show
          when={
            (props.background?.count() ?? 0) > 0 ||
            (props.schedules?.count() ?? 0) > 0 ||
            (props.terminals?.count() ?? 0) > 0
          }
        >
          <div class="mb-2 flex flex-wrap items-center gap-1.5">
            <Show
              when={props.background && props.background.count() > 0 ? props.background : undefined}
            >
              {(background) => (
                <Tip
                  label={background().commands().join("\n") || tn("composer.background", background().count())}
                >
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    class={`h-6 gap-1.5 rounded-full px-2.5 text-2xs font-normal ${
                      background().active?.()
                        ? "border-input bg-secondary text-foreground"
                        : "border-border bg-secondary/60 text-muted-foreground hover:bg-secondary hover:text-foreground"
                    }`}
                    aria-label={tn("composer.background", background().count())}
                    onClick={() => background().open()}
                  >
                    <DevRunningMark class="size-3.5" />
                    {tn("composer.background", background().count())}
                  </Button>
                </Tip>
              )}
            </Show>
            <Show when={props.schedules}>
              {(schedules) => <SchedulePill {...schedules()} />}
            </Show>
            <Show
              when={props.terminals && props.terminals.count() > 0 ? props.terminals : undefined}
            >
              {(terminals) => <TerminalPill {...terminals()} />}
            </Show>
          </div>
        </Show>
        <GoalStrip g={g} />
        <Show when={planShown()}>
          <PlanStrip
            sessionId={props.sessionId()}
            plan={props.plan!}
            generating={c().generating()}
            stacked={Boolean(g.shown())}
            onDismiss={dismissPlan}
          />
        </Show>
        <Show when={c().queued().length > 0}>
          <div
            class={`border border-b-0 bg-secondary/70 px-3 pb-4 pt-2 ${
              planShown() || g.shown()
                ? "border-input border-t-input/60"
                : "rounded-t-2xl border-input"
            }`}
          >
            <div class="flex items-center gap-2">
              <p class="min-w-0 flex-1 text-2xs font-medium text-muted-foreground">
                {tn("composer.queued", c().queued().length)}
              </p>
              {/* A stop holds the queue so the idle it brings does not fire the
                  next follow-up immediately. Without saying so, and without a
                  way back, the items sit there looking queued forever. */}
              <Show when={c().queueHold()}>
                {(hold) => (
                  <>
                    <span class="shrink-0 text-2xs text-muted-foreground">
                      {t(hold() === "send" ? "composer.queue.send_failed" : "composer.queue.paused")}
                    </span>
                    <Button
                      type="button"
                      variant="quiet"
                      size="xs"
                      class="h-auto shrink-0 px-0 py-0 text-xs"
                      onClick={() => c().resumeQueue()}
                    >
                      {t("composer.queue.resume")}
                    </Button>
                  </>
                )}
              </Show>
            </div>
            <ul class="mt-1 space-y-1">
              <For each={c().queued()}>
                {(item, i) => (
                  <li class="flex items-center gap-2">
                    <span class="flex min-w-0 flex-1 items-baseline gap-1.5">
                      <span class="min-w-0 truncate text-sm">{item.text}</span>
                      <Show when={item.attachments.length}>
                        <span class="shrink-0 text-2xs text-muted-foreground">
                          {tn("composer.attachments", item.attachments.length)}
                        </span>
                      </Show>
                    </span>
                    <Button
                      type="button"
                      variant="quiet"
                      size="xs"
                      class="h-auto shrink-0 px-0 py-0 text-xs"
                      onClick={() => c().editQueued(i())}
                    >
                      {t("composer.edit")}
                    </Button>
                    <Button
                      type="button"
                      size="icon-2xs"
                      variant="icon"
                      class="hover:bg-background"
                      aria-label={t("composer.remove_queued")}
                      onClick={() => c().setQueued((q) => q.filter((_, n) => n !== i()))}
                    >
                      ×
                    </Button>
                  </li>
                )}
              </For>
            </ul>
          </div>
        </Show>
        <div
          ref={(el) => (composerEl = el)}
          class={`@container/composer surface-composer rounded-2xl bg-card ${dragging() ? "composer-dragover" : ""} ${c().queued().length > 0 || planShown() || g.shown() ? "-mt-2" : ""}`}
          onDragOver={(e) => {
            if (!c().canAttach() || !e.dataTransfer?.types.includes("Files")) return;
            e.preventDefault();
            e.dataTransfer.dropEffect = "copy";
            setDragging(true);
          }}
          onDragLeave={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false);
          }}
          onDrop={(e) => {
            setDragging(false);
            if (!c().canAttach() || !e.dataTransfer?.files.length) return;
            e.preventDefault();
            void c().addFiles(e.dataTransfer.files);
          }}
        >
          <Show when={c().editingTurn()}>
            <div
              data-composer-editing
              class="flex items-center justify-between gap-2 rounded-t-2xl border-b border-border/60 bg-secondary/40 px-3.5 py-1.5 text-2xs text-muted-foreground"
            >
              <span class="flex min-w-0 items-center gap-1.5 truncate">
                <Icon name="pencil" class="size-3 shrink-0" />
                <span class="truncate">
                  {c().generating() ? t("composer.editing_busy") : t("composer.editing")}
                </span>
              </span>
              <Button
                type="button"
                variant="quiet"
                size="xs"
                class="h-auto shrink-0 px-1 py-0 text-2xs"
                onClick={c().cancelEditTurn}
              >
                {t("composer.editing_cancel")}
              </Button>
            </div>
          </Show>
          <Show when={c().attachments().length}>
            <AttachmentStrip items={c().attachments()} onRemove={c().removeAttachment} />
          </Show>
          <textarea
            ref={c().bindDraft}
            class="block max-h-[max(13.75rem,min(45vh,32rem))] min-h-[4.75rem] w-full resize-none bg-transparent px-4 py-3 font-sans text-base leading-relaxed text-foreground caret-primary placeholder:text-muted-foreground focus:outline-none"
            rows={1}
            readOnly={ro() !== undefined}
            placeholder={placeholder()}
            aria-label={placeholder()}
            aria-autocomplete="list"
            aria-controls={c().menuOpen() && c().menuItems().length ? c().menuId : undefined}
            aria-activedescendant={
              c().menuOpen() && c().menuItems().length ? `${c().menuId}-${c().menuActive()}` : undefined
            }
            onInput={c().onDraftInput}
            onCompositionStart={c().onCompositionStart}
            onCompositionEnd={c().onCompositionEnd}
            onClick={c().track}
            onBlur={c().onDraftBlur}
            onKeyUp={(e) => {
              if (e.key === "ArrowLeft" || e.key === "ArrowRight" || e.key === "Home" || e.key === "End") c().track();
            }}
            onPaste={(e) => {
              // Office copies a selection as text plus a picture of it
              if (c().canAttach() && e.clipboardData?.files.length && !e.clipboardData.getData("text/plain")) {
                e.preventDefault();
                void c().addFiles(e.clipboardData.files);
                return;
              }
              const el = e.currentTarget;
              const text = composerPaste(e.clipboardData?.getData("text/plain") ?? "", el.selectionEnd === el.value.length);
              if (text === undefined || el.readOnly) return;
              e.preventDefault();
              // execCommand keeps the paste on the undo stack and fires the input event.
              if (!document.execCommand("insertText", false, text)) {
                el.setRangeText(text, el.selectionStart, el.selectionEnd, "end");
                el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertFromPaste", data: text }));
              }
            }}
            onKeyDown={c().onKeyDown}
          />
          <Show when={c().canAttach()}>
            <input
              ref={c().bindFileInput}
              type="file"
              multiple
              // No `accept`: the picker offers every file. Filtering here would
              // have been our guess at what a model can read, and the guess was
              // wrong — OpenCode passes a file part through whatever its type.
              class="hidden"
              onChange={(e) => {
                const input = e.currentTarget;
                if (input.files) void c().addFiles(input.files);
                input.value = "";
              }}
            />
          </Show>
          <ComposerToolbar
            context={c().contextSlot}
            agent={!ro() && c().optionsAgents() > 0 ? c().agentSlot : undefined}
            model={!ro() && c().modelAvailable() ? c().modelSlot : undefined}
            effort={!ro() && c().effortVariants() > 0 ? c().effortSlot : undefined}
            actionGroups={actionGroups()}
            actionAnchor={() => composerEl}
            permission={ro() ? undefined : props.permission}
            goal={ro() ? undefined : () => (
              <Show when={goalButtonShown(g)}>
                <GoalButton g={g} />
              </Show>
            )}
            generating={c().generating()}
            stopping={c().stopping()}
            canSend={c().canSend()}
            onSend={c().send}
            onStop={() => void c().stop()}
          />
        </div>
      </div>
      <Show when={c().sendErr()}>
        <p class="font-mono text-2xs text-destructive">{c().sendErr()}</p>
      </Show>
      <Show when={c().notice()}>
        <p class="flex items-center gap-1.5 font-mono text-2xs text-muted-foreground">
          <Icon name="check" class="size-3 shrink-0" />
          {c().notice()}
        </p>
      </Show>
      {/* The stop landed. Without this the button flips back to
          Send and the transcript shows a turn that simply ends,
          which is the same picture as a stop that did nothing. */}
      <Show when={c().stopped()}>
        <p class="flex items-center gap-1.5 font-mono text-2xs text-muted-foreground">
          <Icon name="stop" class="size-3 shrink-0" />
          {t("stop.done")}
        </p>
      </Show>
      <Show when={c().attachErr()}>
        <p class="font-mono text-2xs text-destructive">{c().attachErr()}</p>
      </Show>
    </>
  );
}
