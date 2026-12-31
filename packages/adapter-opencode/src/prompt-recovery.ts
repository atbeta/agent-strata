import type { Event } from "@opencode-ai/sdk/v2";
import type { EventInput } from "@agent-strata/schema";
import type { OpencodeMapper } from "./map";
import type { OpencodePromptPart, Sink } from "./types";

export interface PromptAttempt {
  sessionID: string;
  messageId: string;
  parts: OpencodePromptPart[];
  directory?: string;
  model?: { providerID: string; modelID: string };
  agent?: string;
  variant?: string;
  /** The reader or an internal flow asked this run to stop. */
  aborted: boolean;
  /** The recovery retry has already been dispatched for this attempt. */
  retrying: boolean;
  /** Suppress the poisoned abort's close events until the retried run takes over. */
  holdingClose: boolean;
  /** The retry request has been sent after directory reset. */
  retryDispatched: boolean;
  /**
   * Events withheld while this attempt is recovering (the zero-output stopped
   * reply and its accompanying aborted close). Restored if the retry never
   * lands or the reader aborts during recovery.
   */
  heldEvents: EventInput[];
}

export function isAbortOrTimeout(error: unknown): boolean {
  const cause =
    error && typeof error === "object" && "cause" in error
      ? (error as { cause?: unknown }).cause
      : error;
  const name = cause instanceof Error ? cause.name : "";
  return name === "TimeoutError" || name === "AbortError";
}

export interface PromptRecoveryDeps {
  apiVersion?: "v1" | "v2";
  defaultDirectory?: string;
  sink: Sink;
  abortSignal: AbortSignal;
  resetInstance?: (directory: string | undefined) => Promise<void>;
  sendRetry: (
    sessionID: string,
    parts: OpencodePromptPart[],
    opts: {
      model?: { providerID: string; modelID: string };
      agent?: string;
      variant?: string;
      directory?: string;
      messageId?: string;
    },
  ) => Promise<boolean>;
}

export function createPromptRecovery(deps: PromptRecoveryDeps) {
  const enabled = deps.apiVersion !== "v2" && deps.resetInstance !== undefined;
  const promptAttempts = new Map<string, PromptAttempt>();
  const sessionDirectories = new Map<string, string | undefined>();
  const sessionPromptAt = new Map<string, number>();
  const sessionPriorMessages = new Map<string, Set<string>>();
  const sessionOutputAt = new Map<string, number>();
  const suppressedMessages = new Set<string>();
  const suspectDirectories = new Set<string>();
  const directoryResets = new Map<string, Promise<void>>();

  const directoryKey = (directory: string | undefined) => directory ?? deps.defaultDirectory ?? "";
  const clearLoosePrompt = (sessionID: string) => {
    sessionPromptAt.delete(sessionID);
    sessionPriorMessages.delete(sessionID);
  };

  function resetDirectoryOnce(key: string, directory: string): Promise<void> {
    const running = directoryResets.get(key);
    if (running) return running;
    const reset = (async () => {
      await deps.resetInstance?.(directory);
      suspectDirectories.delete(key);
    })();
    directoryResets.set(key, reset);
    void reset.then(
      () => {
        if (directoryResets.get(key) === reset) directoryResets.delete(key);
      },
      () => {
        if (directoryResets.get(key) === reset) directoryResets.delete(key);
      },
    );
    return reset;
  }

  const removeAttempt = (attempt: PromptAttempt) => {
    if (promptAttempts.get(attempt.messageId) === attempt) promptAttempts.delete(attempt.messageId);
  };
  const settleAttempt = (messageId: string) => {
    const attempt = promptAttempts.get(messageId);
    if (attempt) removeAttempt(attempt);
  };
  const settleWithOutput = (messageId: string) => {
    const attempt = promptAttempts.get(messageId);
    if (!attempt) return;
    suspectDirectories.delete(directoryKey(attempt.directory));
    removeAttempt(attempt);
  };

  function noteAssistantOutput(event: EventInput, history = false): void {
    if (event.type === "turn.assistant") {
      if (event.data.partial === true) {
        if (event.data.content.length > 0) settleWithOutput(event.data.turn_id);
        return;
      }
      const data = event.data;
      const zeroStopped =
        data.stop_reason === "stopped" &&
        data.content.length === 0 &&
        !data.summary &&
        data.error === undefined;
      if (zeroStopped) {
        if (!history) settleAttempt(data.turn_id);
      } else {
        settleWithOutput(data.turn_id);
      }
      return;
    }
    if (event.type === "tool.call") {
      settleWithOutput(event.data.turn_id);
    }
  }

  const activeHoldingAttempt = (sessionId: string): PromptAttempt | undefined => {
    for (const attempt of promptAttempts.values()) {
      if (attempt.holdingClose && !attempt.aborted && `opencode:${attempt.sessionID}` === sessionId) {
        return attempt;
      }
    }
    return undefined;
  };

  const hasHoldingAttempt = () => {
    for (const attempt of promptAttempts.values()) {
      if (attempt.holdingClose && !attempt.aborted) return true;
    }
    return false;
  };

  function startRecovery(attempt: PromptAttempt, appendOpts?: Parameters<Sink["append"]>[1]): void {
    console.warn("opencode prompt aborted before producing output; resetting its directory and retrying once", {
      sessionID: attempt.sessionID,
      directory: attempt.directory,
      messageId: attempt.messageId,
    });
    const restoreFailedEvent = () => {
      attempt.holdingClose = false;
      removeAttempt(attempt);
      if (deps.abortSignal.aborted) return;
      const held = attempt.heldEvents.splice(0);
      for (const ev of held) {
        if (ev.type === "turn.assistant" && ev.data.msg_id) {
          suppressedMessages.delete(ev.data.msg_id);
        }
      }
      if (held.length > 0) deps.sink.append(held, appendOpts);
    };
    void (async () => {
      try {
        if (!attempt.directory) throw new Error("no directory to reset");
        await resetDirectoryOnce(directoryKey(attempt.directory), attempt.directory);
      } catch (error) {
        console.error("opencode directory reset failed during prompt recovery:", error);
      }
      if (attempt.aborted) {
        restoreFailedEvent();
        return;
      }
      if (deps.abortSignal.aborted) return;
      attempt.retryDispatched = true;
      try {
        await deps.sendRetry(attempt.sessionID, attempt.parts, {
          model: attempt.model,
          agent: attempt.agent,
          variant: attempt.variant,
          directory: attempt.directory,
          messageId: attempt.messageId,
        });
      } catch (error) {
        console.error("opencode prompt retry after directory reset failed:", error);
        if (isAbortOrTimeout(error)) attempt.holdingClose = false;
        else restoreFailedEvent();
      }
    })();
  }

  const filterRecoveryEvents = (
    events: EventInput[],
    appendOpts?: Parameters<Sink["append"]>[1],
    allowRecovery = true,
  ): EventInput[] => {
    if (
      suppressedMessages.size === 0 &&
      (!allowRecovery || suspectDirectories.size === 0) &&
      !hasHoldingAttempt()
    ) {
      for (const event of events) noteAssistantOutput(event, !allowRecovery);
      return events;
    }
    const kept: EventInput[] = [];
    for (const event of events) {
      if (event.type === "turn.assistant") {
        const data = event.data;
        if (data.msg_id && suppressedMessages.has(data.msg_id)) continue;
        if (
          allowRecovery &&
          deps.apiVersion !== "v2" &&
          data.partial !== true &&
          data.stop_reason === "stopped" &&
          !data.summary &&
          data.error === undefined &&
          data.content.length === 0
        ) {
          const attempt = promptAttempts.get(data.turn_id);
          if (
            attempt &&
            !attempt.aborted &&
            !attempt.retrying &&
            deps.resetInstance &&
            attempt.directory !== undefined &&
            suspectDirectories.has(directoryKey(attempt.directory))
          ) {
            attempt.retrying = true;
            attempt.holdingClose = true;
            attempt.heldEvents.push(event);
            if (data.msg_id) suppressedMessages.add(data.msg_id);
            startRecovery(attempt, appendOpts);
            continue;
          }
        }
      }
      if (allowRecovery) {
        if (
          (event.type === "session.error" && event.data.error === null) ||
          (event.type === "session.status" && event.data.state === "idle")
        ) {
          const holding = activeHoldingAttempt(event.session_id);
          if (holding) {
            holding.heldEvents.push(event);
            continue;
          }
        } else if (event.type === "session.status" && event.data.state === "busy") {
          const holding = activeHoldingAttempt(event.session_id);
          if (holding?.retryDispatched) holding.holdingClose = false;
        }
      }
      kept.push(event);
      noteAssistantOutput(event, !allowRecovery);
    }
    return kept;
  };

  const sink: Sink = enabled
    ? {
        ...deps.sink,
        append(events, writeOpts) {
          const kept = filterRecoveryEvents(events, writeOpts);
          return kept.length > 0 ? deps.sink.append(kept, writeOpts) : undefined;
        },
        publish(events) {
          const kept = filterRecoveryEvents(events);
          if (kept.length > 0) deps.sink.publish?.(kept);
        },
        ...(deps.sink.replaceSession
          ? {
              replaceSession(
                sessionId: string,
                events: EventInput[],
                replaceOpts: Parameters<NonNullable<Sink["replaceSession"]>>[2],
              ) {
                const kept = filterRecoveryEvents(events, undefined, false);
                return deps.sink.replaceSession!(sessionId, kept, replaceOpts);
              },
            }
          : {}),
      }
    : deps.sink;

  function noteLooseLiveOutput(evt: Event, mapper: OpencodeMapper): void {
    if (!enabled) return;
    const sid = (evt.properties as { sessionID?: unknown } | undefined)?.sessionID;
    if (typeof sid !== "string" || !sessionPromptAt.has(sid)) return;
    const prior = sessionPriorMessages.get(sid);
    const props = evt.properties as Record<string, unknown>;
    const isNewMessage = (messageID: unknown): messageID is string =>
      typeof messageID === "string" && !(prior?.has(messageID) ?? false);
    const roleOf = (messageID: string) => mapper.sessions.get(sid)?.messages.get(messageID)?.role;
    let output = false;
    if (evt.type === "message.part.delta") {
      output =
        typeof props.delta === "string" &&
        props.delta.length > 0 &&
        isNewMessage(props.messageID) &&
        roleOf(props.messageID) === "assistant";
    } else if (evt.type === "message.part.updated") {
      const part = props.part as { messageID?: unknown; type?: unknown; text?: unknown } | undefined;
      if (isNewMessage(part?.messageID) && roleOf(part.messageID) === "assistant") {
        if (part?.type === "text" || part?.type === "reasoning") {
          output = typeof part.text === "string" && part.text.length > 0;
        } else if (part?.type === "tool" || part?.type === "file" || part?.type === "subtask") {
          output = true;
        }
      }
    } else if (evt.type === "message.updated") {
      const info = props.info as { id?: unknown; role?: unknown; time?: { completed?: unknown } } | undefined;
      if (info?.role === "assistant" && isNewMessage(info.id)) {
        const message = mapper.sessions.get(sid)?.messages.get(info.id);
        output =
          message !== undefined &&
          ([...message.parts.values()].some(
            (block) =>
              ((block.type === "text" || block.type === "thinking") && block.text.length > 0) ||
              block.type === "image" ||
              block.type === "file_ref",
          ) ||
            message.toolParts.size > 0);
        if (info.time?.completed !== undefined) {
          clearLoosePrompt(sid);
        }
      }
    }
    if (!output) return;
    sessionOutputAt.set(sid, Date.now());
    clearLoosePrompt(sid);
    suspectDirectories.delete(directoryKey(sessionDirectories.get(sid)));
  }

  function beginPrompt(
    sessionID: string,
    parts: OpencodePromptPart[],
    mapper: OpencodeMapper,
    promptOpts?: {
      model?: { providerID: string; modelID: string };
      agent?: string;
      variant?: string;
      directory?: string;
      messageId?: string;
    },
  ): PromptAttempt | undefined {
    const messageId = promptOpts?.messageId;
    const directory = promptOpts?.directory ?? deps.defaultDirectory;
    if (enabled) {
      sessionDirectories.set(sessionID, directory);
      if (!messageId) {
        sessionPromptAt.set(sessionID, Date.now());
        const existing = mapper.sessions.get(sessionID)?.messages;
        sessionPriorMessages.set(sessionID, existing ? new Set(existing.keys()) : new Set());
      }
    }
    const attempt =
      enabled && messageId && !promptAttempts.has(messageId)
        ? {
            sessionID,
            messageId,
            parts: [...parts],
            directory,
            model: promptOpts?.model,
            agent: promptOpts?.agent,
            variant: promptOpts?.variant,
            aborted: false,
            retrying: false,
            holdingClose: false,
            retryDispatched: false,
            heldEvents: [],
          }
        : undefined;
    if (attempt) promptAttempts.set(attempt.messageId, attempt);
    return attempt;
  }

  function finishPrompt(sessionID: string, attempt: PromptAttempt | undefined, messageId: string | undefined, sent: boolean) {
    if (enabled && messageId && sent) clearLoosePrompt(sessionID);
    if (!sent && attempt) removeAttempt(attempt);
  }

  function failPrompt(
    sessionID: string,
    attempt: PromptAttempt | undefined,
    messageId: string | undefined,
    directory: string | undefined,
    error: unknown,
  ) {
    if (isAbortOrTimeout(error)) {
      suspectDirectories.add(directoryKey(directory));
    }
    if (attempt && !attempt.retrying) removeAttempt(attempt);
    if (enabled && !messageId && !isAbortOrTimeout(error)) clearLoosePrompt(sessionID);
  }

  function markAbort(sessionID: string, directory?: string) {
    let tracked = false;
    for (const attempt of promptAttempts.values()) {
      if (attempt.sessionID !== sessionID) continue;
      tracked = true;
      attempt.aborted = true;
      suspectDirectories.add(directoryKey(attempt.directory));
    }
    const sessionDirectory = sessionDirectories.get(sessionID) ?? directory ?? deps.defaultDirectory;
    const startedAt = sessionPromptAt.get(sessionID);
    const untrackedWithoutOutput =
      !tracked && startedAt !== undefined && (sessionOutputAt.get(sessionID) ?? 0) < startedAt;
    if (untrackedWithoutOutput && sessionDirectory !== undefined) {
      suspectDirectories.add(directoryKey(sessionDirectory));
    }
  }

  function clear() {
    promptAttempts.clear();
    sessionDirectories.clear();
    sessionPromptAt.clear();
    sessionPriorMessages.clear();
    sessionOutputAt.clear();
    suppressedMessages.clear();
    directoryResets.clear();
  }

  return {
    sink,
    noteLooseLiveOutput,
    beginPrompt,
    finishPrompt,
    failPrompt,
    markAbort,
    clear,
  };
}
