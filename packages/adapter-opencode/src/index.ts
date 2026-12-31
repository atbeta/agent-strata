import type { Event, FilePartInput } from "@opencode-ai/sdk/v2";
import type { PolicySource } from "@agent-strata/policy";
import type { EventInput } from "@agent-strata/schema";
import { createOpencodeTransport, type TransportOptions } from "./transport";
import { createSessionImport, listRootSessions } from "./import";
import { createIngestor } from "./ingest";
import { singleFlight } from "./single-flight";
import { OpencodeMapper } from "./map";
import { normalizeTodoEntries } from "./mapping/model";
import { runOpencodeStream } from "./stream";
import type { OnAsk, OnQuestion, OpencodePromptPart, OpencodeSyncGuard, Sink } from "./types";

export type { OnAsk, OnQuestion, OpencodePromptPart, OpencodeSyncGuard, Sink } from "./types";
export { READ_REQUEST_MS } from "./transport";
export type { SnapshotMessage } from "./map";
export {
  OPENCODE_MAPPER_VERSION,
  OPENCODE_REBUILT_TYPES,
  OpencodeMapper,
  STREAM_SNAPSHOT_MS,
  rebuildEvents,
  snapshotEvents,
} from "./map";
export { createIngestor } from "./ingest";
export { normalizeOpencodeEvent, runOpencodeStream, type OpencodeStreamError } from "./stream";

/**
 * Providers the model picker may offer.
 *
 * OpenCode's `connected` list also names every sibling that shares an env var
 * with a key the user stored (`source: "api"`). Those siblings send that key
 * to a different product and the request fails. A provider that is itself only
 * an env var stays, because that var is the credential.
 */
export function pickableProviders<T extends { id: string }>(
  all: readonly T[],
  connected: readonly string[] | undefined,
): T[] {
  const listed = connected ? all.filter((row) => connected.includes(row.id)) : [...all];
  const claimed = new Set<string>();
  for (const row of listed) {
    if (providerSource(row) !== "api") continue;
    for (const name of providerEnv(row)) claimed.add(name);
  }
  if (claimed.size === 0) return listed;
  return listed.filter(
    (row) => providerSource(row) !== "env" || !providerEnv(row).some((name) => claimed.has(name)),
  );
}

function providerSource(row: { id: string }): string | undefined {
  const source = (row as { source?: unknown }).source;
  return typeof source === "string" ? source : undefined;
}

function providerEnv(row: { id: string }): string[] {
  const env = (row as { env?: unknown }).env;
  if (!Array.isArray(env)) return [];
  return env.filter((name): name is string => typeof name === "string" && name.length > 0);
}

/** How often the connection re-reads the backend's own pending asks. */
export const RESTORE_POLL_MS = 30_000;

/** How long a command may take to fail before it counts as started. */
export const COMMAND_START_MS = 1_500;

export class UnknownCommandError extends Error {
  constructor(name: string) {
    super(`unknown command: /${name}`);
    this.name = "UnknownCommandError";
  }
}

/**
 * A message that can no longer be withdrawn.
 *
 * It has been delivered out of the session's inbox, so it is an ordinary
 * message in the record now: only a revert undoes it, and this build says so
 * rather than pretending the withdrawal worked. The `code` is what the service
 * puts on the wire, so the reader gets a translated sentence instead of this
 * English one.
 */
export class InboxGoneError extends Error {
  readonly code = "inbox-gone";
  constructor() {
    super("the agent has already picked this message up");
    this.name = "InboxGoneError";
  }
}

/** The id of one inbox item, whatever shape the server wrapped it in. */
function inboxIdOf(item: unknown): string | undefined {
  if (!item || typeof item !== "object") return undefined;
  const id = (item as { id?: unknown }).id;
  return typeof id === "string" ? id : undefined;
}

function mcpAuthFailure(text: string, secret = ""): string {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 200 || (secret.length >= 8 && trimmed.includes(secret))) return "mcp auth failed";
  return trimmed;
}

function errorMessage(e: unknown): string {
  if (e instanceof Error && e.message) return e.message;
  const data = (e as { data?: { message?: unknown } })?.data;
  if (data && typeof data.message === "string" && data.message) return data.message;
  const direct = (e as { message?: unknown })?.message;
  if (typeof direct === "string" && direct) return direct;
  const text = typeof e === "string" ? e : JSON.stringify(e);
  return !text || text === "{}" ? "opencode server error" : text;
}

/** Shown when a prompt was refused or never accepted. Callers must not repeat the text. */
export const PROMPT_NOT_ACCEPTED = "prompt was not accepted";

const ABORT_REQUEST_MS = 5_000;
const DELETE_REQUEST_MS = 15_000;

interface PromptAttempt {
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

/**
 * How long a stop's status re-read may take before it stops mattering.
 *
 * The stop button is already showing "stopping" by the time this runs, so a
 * read that hangs holds the button there. It has to be bounded on its own:
 * the SDK goes through the connection fetch wrapper, which returns a
 * promise that never settles once the connection is gone — waiting on that is
 * waiting forever.
 */
const ABORT_STATUS_MS = 5_000;

export function promptFailure(err: unknown, text: string): string {
  const name = err instanceof Error ? err.name : "";
  if (name === "TimeoutError" || name === "AbortError") return PROMPT_NOT_ACCEPTED;
  const message = errorMessage(err);
  const sample = text.trim().slice(0, 80);
  if (!message || message.length > 300 || (sample.length >= 12 && message.includes(sample))) return PROMPT_NOT_ACCEPTED;
  return message;
}

function isAbortOrTimeout(error: unknown): boolean {
  const cause =
    error && typeof error === "object" && "cause" in error
      ? (error as { cause?: unknown }).cause
      : error;
  const name = cause instanceof Error ? cause.name : "";
  return name === "TimeoutError" || name === "AbortError";
}

export async function connectOpencode(opts: TransportOptions & {
  sink: Sink;
  policy?: PolicySource;
  onAsk?: OnAsk;
  onQuestion?: OnQuestion;
  onSettled?: (requestId: string, decision: "allow" | "deny") => void;
  onQuestionSettled?: (requestId: string) => void;
  onEvent?: (evt: Event) => void;
  connectTimeoutMs?: number;
  /** How long prompt_async may take to accept. It returns once the run has started. */
  promptAcceptMs?: number;
  abortTimeoutMs?: number;
  deleteTimeoutMs?: number;
  /** Testing seam: how quiet a session believed running may get before its status is asked. */
  quietProbeMs?: number;
  /** Testing seam: how often a still-quiet, still-busy session is asked again. */
  statusReprobeMs?: number;
  /** Only this connection/generation may have its stored running marks corrected. */
  origin?: string;
  /** Allow pre-origin records only when the service knows there is one configured endpoint. */
  reconcileLegacy?: boolean;
  /**
   * How many running sessions one reconcile pass names to the server.
   *
   * Confirming the directory costs one `session.get` per candidate, so this
   * bounds a connect. Running sessions are few by nature; the cap is for a
   * store that accumulated stale marks, where hundreds of round-trips on one
   * connect would be worse than a mark that waits for the next one. The count
   * is of requests, not candidates: a candidate whose stored directory has
   * drifted is asked twice, and both asks are the server's time.
   */
  reconcileProbesMax?: number;
  /**
   * How long one reconcile request may take before it counts as unanswered.
   *
   * The probes are sequential, so a server that accepts a connection and
   * never answers holds every candidate behind it open.
   */
  reconcileRequestMs?: number;
  /**
   * Drop a directory's in-memory OpenCode instance. Used when a prompt was
   * stopped before producing any output: OpenCode 1.x can leave that
   * directory's instance carrying a stale abort flag, which makes every
   * later prompt in the directory fail instantly until the instance is
   * disposed.
   */
  resetInstance?: (directory: string | undefined) => Promise<void>;
}): Promise<{
  stop: () => void;
  importSession: (
    sessionID: string,
    directory?: string,
    options?: { force?: boolean },
  ) => Promise<boolean>;
  createSession: (opts?: { title?: string; directory?: string }) => Promise<{ id: string }>;
  prompt: (
    sessionID: string,
    parts: OpencodePromptPart[],
    opts?: {
      model?: { providerID: string; modelID: string };
      agent?: string;
      variant?: string;
      directory?: string;
      messageId?: string;
    },
  ) => Promise<void>;
  command: (
    sessionID: string,
    c: {
      command: string;
      arguments: string;
      agent?: string;
      model?: { providerID: string; modelID: string };
      variant?: string;
      directory?: string;
      parts?: FilePartInput[];
    },
  ) => Promise<void>;
  shell: (
    sessionID: string,
    command: string,
    opts?: {
      agent?: string;
      model?: { providerID: string; modelID: string };
      directory?: string;
    },
  ) => Promise<void>;
  listModels: () => Promise<
    { providerID: string; modelID: string; name: string; variants: string[]; context?: number }[]
  >;
  listAgents: () => Promise<{ name: string; mode?: string }[]>;
  listSessions: () => Promise<{ id: string; title: string; directory: string }[]>;
  listWorkspaces: () => Promise<{ id: string; name?: string; directory: string }[]>;
  abort: (sessionID: string, directory?: string) => Promise<void>;
  replyPermission: (
    requestID: string,
    reply: "once" | "always" | "reject",
    directory?: string,
  ) => Promise<void>;
  replyQuestion: (requestID: string, answers: string[][], directory?: string) => Promise<void>;
  rejectQuestion: (requestID: string, directory?: string) => Promise<void>;
  mcpConnect: (name: string, directory?: string) => Promise<void>;
  mcpDisconnect: (name: string, directory?: string) => Promise<void>;
  mcpAdd: (
    name: string,
    config:
      | { type: "local"; command: string[]; environment?: Record<string, string>; enabled?: boolean; timeout?: number }
      | { type: "remote"; url: string; headers?: Record<string, string>; enabled?: boolean; timeout?: number },
    directory?: string,
  ) => Promise<void>;
  mcpAuthStart: (
    name: string,
    directory: string | undefined,
    signal: AbortSignal,
  ) => Promise<{ authorizationUrl?: string; oauthState?: string }>;
  mcpAuthFinish: (name: string, code: string, directory: string | undefined, signal: AbortSignal) => Promise<void>;
  revert: (sessionID: string, messageID: string, directory?: string) => Promise<void>;
  unrevert: (sessionID: string, directory?: string) => Promise<void>;
  /**
   * Take a message back out of the session's inbox — one the agent has not
   * reached yet. The id is the one the prompt was sent with. A message that
   * has already been delivered is refused with `InboxGoneError`; a server
   * without an inbox at all fails with a plain error.
   */
  cancelInbox: (sessionID: string, inboxID: string) => Promise<void>;
  fork: (sessionID: string, messageID: string | undefined, directory?: string) => Promise<{ id: string }>;
  summarize: (
    sessionID: string,
    directory?: string,
    model?: { providerID: string; modelID: string },
  ) => Promise<void>;
  share: (sessionID: string, directory?: string) => Promise<string | undefined>;
  unshare: (sessionID: string, directory?: string) => Promise<void>;
  indexSessions: () => Promise<string[]>;
  refreshSessions: (guard?: OpencodeSyncGuard) => Promise<number>;
  rebuildSession: (sessionID: string, directory?: string) => Promise<number>;
  updateSession: (
    sessionID: string,
    patch: { title?: string; archived?: boolean },
    directory?: string,
  ) => Promise<void>;
  deleteSession: (sessionID: string, directory?: string) => Promise<void>;
}> {
  const abort = new AbortController();
  const { client, readClient, rawFetch, authHeaders } = createOpencodeTransport(opts, abort.signal);
  // The stale-instance poison is an OpenCode v1 directory-instance problem.
  // Without a reset callback (or on the v2 API) every write passes straight
  // through: no attempt tracking, no filtering, no recovery path.
  const recoveryEnabled = opts.apiVersion !== "v2" && opts.resetInstance !== undefined;
  const promptAttempts = new Map<string, PromptAttempt>();
  /** A session's known directory, for untracked prompts and live-output healing. */
  const sessionDirectories = new Map<string, string | undefined>();
  /** Prompt start, prior message snapshot, and last live assistant output, for untracked aborts. */
  const sessionPromptAt = new Map<string, number>();
  const sessionPriorMessages = new Map<string, Set<string>>();
  const sessionOutputAt = new Map<string, number>();
  const clearLoosePrompt = (sessionID: string) => {
    sessionPromptAt.delete(sessionID);
    sessionPriorMessages.delete(sessionID);
  };
  const suppressedMessages = new Set<string>();
  /**
   * Directories where an early abort has been seen without any assistant
   * output since. OpenCode 1.x only poisons a directory instance after such a
   * cancel, so this gate keeps the recovery path completely out of ordinary
   * directories: a zero-output abort elsewhere is left exactly as it was.
   */
  const suspectDirectories = new Set<string>();
  /** One in-flight reset per directory: concurrent recoveries share it. */
  const directoryResets = new Map<string, Promise<void>>();
  const directoryKey = (directory: string | undefined) => directory ?? opts.directory ?? "";

  function resetDirectoryOnce(key: string, directory: string): Promise<void> {
    const running = directoryResets.get(key);
    if (running) return running;
    const reset = (async () => {
      await opts.resetInstance?.(directory);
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
      }
      else settleWithOutput(data.turn_id);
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

  function startRecovery(
    attempt: PromptAttempt,
    appendOpts?: Parameters<Sink["append"]>[1],
  ): void {
    console.warn("opencode prompt aborted before producing output; resetting its directory and retrying once", {
      sessionID: attempt.sessionID,
      directory: attempt.directory,
      messageId: attempt.messageId,
    });
    const restoreFailedEvent = () => {
      attempt.holdingClose = false;
      removeAttempt(attempt);
      if (abort.signal.aborted) return;
      const held = attempt.heldEvents.splice(0);
      for (const ev of held) {
        if (ev.type === "turn.assistant" && ev.data.msg_id) {
          suppressedMessages.delete(ev.data.msg_id);
        }
      }
      // Put the stopped reply and its accompanying close back so the turn does
      // not stay silent or stuck busy when the recovery retry never reached the
      // server or the reader stopped it.
      if (held.length > 0) opts.sink.append(held, appendOpts);
    };
    void (async () => {
      try {
        if (!attempt.directory) throw new Error("no directory to reset");
        await resetDirectoryOnce(directoryKey(attempt.directory), attempt.directory);
      } catch (error) {
        // A failed reset still gets the one retry: if it aborts again the
        // retried attempt is no longer eligible and the stop becomes visible.
        console.error("opencode directory reset failed during prompt recovery:", error);
      }
      if (attempt.aborted) {
        restoreFailedEvent();
        return;
      }
      if (abort.signal.aborted) return;
      attempt.retryDispatched = true;
      try {
        await sendPromptOnce(
          attempt.sessionID,
          attempt.parts,
          {
            model: attempt.model,
            agent: attempt.agent,
            variant: attempt.variant,
            directory: attempt.directory,
            messageId: attempt.messageId,
          },
          true,
        );
      } catch (error) {
        console.error("opencode prompt retry after directory reset failed:", error);
        // A timeout may mean the retried prompt already landed; restoring the
        // old stopped reply would contradict a run that is starting. Stop
        // holding close events so a quiet-probe reconcile can still settle it.
        if (isAbortOrTimeout(error)) attempt.holdingClose = false;
        else restoreFailedEvent();
      }
    })();
  }

  /**
   * Drop the zero-output "stopped" reply of a request that was not stopped by
   * the reader or by one of our own abort flows. In OpenCode 1.x that shape
   * is the fingerprint of a directory instance poisoned by an earlier early
   * cancel: disposing the instance and sending the same message again (under
   * the same id, so the user message is reused rather than duplicated) turns
   * a permanently dead directory back into a working one.
   */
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
          opts.apiVersion !== "v2" &&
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
            opts.resetInstance &&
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

  const recoverySink: Sink = recoveryEnabled
    ? {
        ...opts.sink,
        append(events, writeOpts) {
          const kept = filterRecoveryEvents(events, writeOpts);
          return kept.length > 0 ? opts.sink.append(kept, writeOpts) : undefined;
        },
        publish(events) {
          const kept = filterRecoveryEvents(events);
          if (kept.length > 0) opts.sink.publish?.(kept);
        },
        ...(opts.sink.replaceSession
          ? {
              replaceSession(
                sessionId: string,
                events: EventInput[],
                replaceOpts: Parameters<NonNullable<Sink["replaceSession"]>>[2],
              ) {
                const kept = filterRecoveryEvents(events, undefined, false);
                return opts.sink.replaceSession!(sessionId, kept, replaceOpts);
              },
            }
          : {}),
      }
    : opts.sink;

  const mapper = new OpencodeMapper({
    directory: opts.directory,
    // A screenshot past the inline cap goes to the sink rather than being
    // dropped. The sink decides where; an adapter without one keeps the old
    // behaviour.
    spill: opts.sink.spillAttachment?.bind(opts.sink),
    lastSessionUpdate: opts.sink.lastSessionUpdate?.bind(opts.sink),
    lastPlan: opts.sink.lastPlan?.bind(opts.sink),
  });
  const ingestor = createIngestor({
    mapper,
    sink: recoverySink,
    policy: opts.policy,
    onAsk: opts.onAsk,
    onQuestion: opts.onQuestion,
    onSettled: opts.onSettled,
    onQuestionSettled: opts.onQuestionSettled,
    reply: async (requestID, r, message, directory) => {
      // The server scopes asks per project directory, so a reply aimed at the
      // connection's default directory 404s on a session living elsewhere —
      // and the SDK puts that in `error` rather than throwing. Checking it is
      // what stops a failed reply from being reported as a granted permission.
      const res = await client.permission.reply({
        requestID,
        reply: r,
        message,
        directory: directory ?? opts.directory,
      });
      if (res.error || res.data !== true)
        throw new Error(`permission reply failed: ${JSON.stringify(res.error ?? res.data)}`);
    },
    replyQuestion: async (requestID, answers, directory) => {
      await client.question.reply({ requestID, answers, directory: directory ?? opts.directory });
    },
    rejectQuestion: async (requestID, directory) => {
      await client.question.reject({ requestID, directory: directory ?? opts.directory });
    },
  });

  const connectTimeout = opts.connectTimeoutMs ?? 10_000;
  // The server may be bootstrapping a cold directory instance (plugins, MCP,
  // commands) before prompt_async answers. Timing out then aborts the request
  // while the run is starting — the reader sees a stopped reply that was
  // never accepted. Leave room for that first bootstrap; a genuinely wedged
  // server still fails through this bound.
  const promptAcceptMs = opts.promptAcceptMs ?? 60_000;

  /** Sessions this stream has carried; forgotten once the store calls them idle. */
  const followed = new Set<string>();
  /**
   * Sessions this stream has written since their last import. `followed`
   * forgets a session once it is idle; this one is kept until the import that
   * settles it, which may be a slow sync several minutes later.
   */
  const carried = new Set<string>();
  /**
   * Fingerprints of todo tables cleared locally on abort. OpenCode's server
   * does not clear its `TodoTable` on abort, so a later `importSession` would
   * otherwise pull the same stale list right back onto the strip. Any live
   * `todo.updated` or a changed table from the server clears this hold.
   */
  const abortedTodoFingerprint = new Map<string, string>();
  /**
   * Monotonic counter for local metadata writes (archive, restore, rename) and
   * live `session.updated` events, so an older in-flight crawl cannot roll
   * back a newer archive or title update.
   */
  let metaWriteSeq = 0;
  const metaWriteVersion = new Map<string, number>();
  const noteMetaWrite = (sessionID: string) => {
    metaWriteVersion.set(sessionID, ++metaWriteSeq);
  };
  const sessionImport = createSessionImport({
    client: readClient,
    directory: opts.directory,
    sink: recoverySink,
    ingestor,
    metaWriteGen: () => metaWriteSeq,
    metaWrittenAt: (sessionID) => metaWriteVersion.get(sessionID) ?? 0,
    following: (sessionID) =>
      followed.has(sessionID) && opts.sink.sessionRunning?.(`opencode:${sessionID}`).running === true,
    carried: (sessionID) => carried.has(sessionID),
    settled: (sessionID) => carried.delete(sessionID),
    acceptImportedTodos: (sessionID, todos) => {
      const suppressed = abortedTodoFingerprint.get(sessionID);
      if (suppressed === undefined) return true;
      const fp = JSON.stringify(normalizeTodoEntries(todos));
      if (fp === suppressed) return false;
      abortedTodoFingerprint.delete(sessionID);
      return true;
    },
  });
  /**
   * When each session last said anything. The bus heartbeats keep the socket
   * alive while one session goes silent, so quiet has to be measured per
   * session — a frame without a `sessionID` refreshes nothing.
   */
  const lastEventAt = new Map<string, number>();
  const v2Refreshes = new Map<
    string,
    {
      timer?: ReturnType<typeof setTimeout>;
      running: boolean;
      again: boolean;
      rebuild: boolean;
      notBefore: number;
      onComplete: (() => void)[];
    }
  >();
  const isV2ActiveWorkEvent = (evt: Event): boolean => {
    const evtType = evt.type as string;
    if (
      evtType === "message.updated" ||
      evtType === "message.part.updated" ||
      evtType === "message.part.delta" ||
      evtType === "permission.asked" ||
      evtType === "question.asked" ||
      evtType === "session.step.ended"
    ) {
      return true;
    }
    if (evtType === "session.status") {
      const statusType = (evt.properties as { status?: { type?: unknown } } | undefined)?.status?.type;
      return statusType !== undefined && statusType !== "idle";
    }
    return false;
  };
  const cancelV2IdleCallbacks = (sessionID: string) => {
    const state = v2Refreshes.get(sessionID);
    if (state?.onComplete.length) state.onComplete.splice(0);
  };
  const refreshV2 = (sessionID: string, delayMs = 150, rebuild = false, onComplete?: () => void) => {
    if (opts.apiVersion !== "v2") return;
    const state = v2Refreshes.get(sessionID) ?? {
      running: false,
      again: false,
      rebuild: false,
      notBefore: 0,
      onComplete: [],
    };
    v2Refreshes.set(sessionID, state);
    state.again = true;
    state.rebuild = state.rebuild || rebuild;
    if (onComplete) state.onComplete.push(onComplete);
    state.notBefore = Math.max(state.notBefore, Date.now() + delayMs);
    if (state.timer) clearTimeout(state.timer);
    state.timer = setTimeout(() => {
      state.timer = undefined;
      const run = async () => {
        if (state.running || !state.again) return;
        state.running = true;
        try {
          do {
            state.again = false;
            if (state.timer) {
              clearTimeout(state.timer);
              state.timer = undefined;
            }
            const doRebuild = state.rebuild;
            state.rebuild = false;
            if (doRebuild && opts.sink.replaceSession) await sessionImport.rebuildSession(sessionID, opts.directory);
            else await sessionImport.importSession(sessionID, opts.directory, { force: true });
            if (state.again) await Bun.sleep(Math.max(0, state.notBefore - Date.now()));
          } while (state.again && !abort.signal.aborted);
          const callbacks = state.onComplete.splice(0);
          for (const cb of callbacks) cb();
        } catch (err) {
          if (!abort.signal.aborted) console.error(`opencode v2 refresh failed for ${sessionID}:`, err);
        } finally {
          state.running = false;
        }
      };
      void run();
    }, Math.max(0, state.notBefore - Date.now()));
  };

  /**
   * One catch-up crawl at a time. A reconnect has to end in a crawl that
   * *starts* after it, or the gap it opened is never read back. A stream that
   * flaps while a crawl is already out queues exactly one more run; the lock
   * is safe because every read under it now has a deadline.
   */
  const catchUp = singleFlight(
    () =>
      sessionImport
        .refreshSessions(undefined, { catchUp: true })
        .catch((err) => console.error("opencode catch-up failed:", err)),
    { again: true },
  );

  /**
   * Clear a session directory's suspect state when live assistant output
   * proves it healthy. History/replace writes never reach this path.
   */
  function noteLooseLiveOutput(evt: Event): void {
    if (!recoveryEnabled) return;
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

  await runOpencodeStream({
    client,
    abort,
    connectTimeout,
    onEvent: opts.onEvent,
    onError: opts.onError,
    handle: (evt) => {
      const sid = (evt.properties as { sessionID?: unknown } | undefined)?.sessionID;
      if (typeof sid === "string") {
        lastEventAt.set(sid, Date.now());
        followed.add(sid);
        carried.add(sid);
        if (evt.type === "todo.updated") abortedTodoFingerprint.delete(sid);
        const evtType = evt.type as string;
        if (
          evtType === "session.updated" ||
          evtType === "session.revert.staged" ||
          evtType === "session.revert.cleared" ||
          evtType === "session.next.revert.staged" ||
          evtType === "session.next.revert.cleared"
        ) {
          noteMetaWrite(sid);
        }
        if (opts.apiVersion === "v2" && evt.type === "session.idle") {
          // The frame does not reach the mapper — the rebuild owns the close,
          // because the v2 stream carries no tool frames and the ledger's
          // close would be wrong. The run state is not data, though: without
          // this reset `sawBusy` outlives the run, `noteWork` stays a no-op,
          // and no run after the first in a session is ever marked busy.
          ingestor.resetRunState(sid);
          refreshV2(sid, 1_000, true, () =>
            ingestor.append([
              {
                id: `opencode:${sid}:status:${evt.id}`,
                session_id: `opencode:${sid}`,
                source: { backend: "opencode" },
                type: "session.status",
                ts: new Date().toISOString(),
                data: { state: "idle" },
              },
            ]),
          );
          return;
        }
        const revertCommit =
          evtType === "message.removed" &&
          (evt.properties as { revertCommit?: unknown } | undefined)?.revertCommit === true;
        if (revertCommit) {
          const boundaryID = (evt.properties as { messageID?: unknown } | undefined)?.messageID;
          const tailIds = new Set<string>();
          if (typeof boundaryID === "string" && boundaryID) {
            let seen = false;
            for (const prior of opts.sink.readEvents?.(`opencode:${sid}`) ?? []) {
              if (!seen) {
                if (
                  (prior.type === "turn.user" && prior.data.turn_id === boundaryID) ||
                  (prior.type === "turn.assistant" && prior.data.msg_id === boundaryID)
                ) {
                  seen = true;
                }
                continue;
              }
              if (prior.type === "turn.user" && prior.data.turn_id !== boundaryID) {
                tailIds.add(prior.data.turn_id);
              }
            }
          }
          ingestor.handle(evt);
          for (const tailId of tailIds) {
            ingestor.handle({
              id: evt.id ? `${evt.id}:tail:${tailId}` : "",
              type: "message.removed",
              properties: { sessionID: sid, messageID: tailId },
            } as unknown as Event);
          }
          refreshV2(sid, 150, true);
          return;
        }
        if (opts.apiVersion === "v2" && isV2ActiveWorkEvent(evt)) {
          // A new run started (e.g. a queued follow-up landed inside the 1s
          // idle debounce or while a rebuild was in flight). Drop any pending
          // idle callback from the finished run so it cannot overwrite the new
          // run's busy state.
          cancelV2IdleCallbacks(sid);
        }
        if (evt.type !== "message.part.updated" && evt.type !== "message.part.delta" && (evt.type as string) !== "session.step.ended") {
          refreshV2(sid);
        }
      }
      ingestor.handle(evt);
      noteLooseLiveOutput(evt);
    },
    onReconnect: () => {
      // A gap in the stream is a gap in what it wrote: the catch-up rereads
      // followed sessions too.
      catchUp();
      void reconcileIdle();
    },
  });

  /**
   * Correct a durable running mark from the connected instance's own status.
   * OpenCode deletes idle entries from that table, so absence is the idle answer.
   *
   * Origin is settled before any request: `session.get` reads shared storage and
   * cannot prove which process is running a session. The lookup here only proves
   * that this instance can read the session and supplies its current directory.
   */
  const RECONCILE_PROBES_MAX = opts.reconcileProbesMax ?? 50;

  /**
   * How long one reconcile request may take before it counts as unanswered.
   *
   * The probes are sequential, so a server that accepts a connection and
   * never answers holds every candidate behind it open. A timeout reads as
   * "could not tell", which is the same answer a failure gives.
   */
  const RECONCILE_REQUEST_MS = opts.reconcileRequestMs ?? 5_000;

  /** The answer, or `undefined` when the request did not come back in time. */
  const bounded = async <T>(request: Promise<T>): Promise<T | undefined> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        request,
        new Promise<undefined>((resolve) => {
          timer = setTimeout(() => resolve(undefined), RECONCILE_REQUEST_MS);
        }),
      ]);
    } finally {
      // The request that answered first leaves no timer behind.
      if (timer !== undefined) clearTimeout(timer);
    }
  };

  const sweep = async () => {
    const all = opts.sink.runningSessions?.();
    if (!all || all.length === 0) return;
    const candidates = all.filter(
      (row) =>
        row.backend === "opencode" &&
        (opts.origin === undefined ||
          row.origin === opts.origin ||
          (row.origin === undefined && opts.reconcileLegacy === true)),
    );
    if (candidates.length === 0) return;
    const expectedSeq = Object.fromEntries(candidates.map((row) => [row.session_id, row.seq]));
    const read = opts.sink.sessionRunning?.bind(opts.sink);

    const confirmed = new Map<string, string | undefined>();
    // Requests, not candidates: the retry after a missed directory is a
    // request of its own, and the ceiling is about what the server is asked.
    let requests = 0;
    for (const row of candidates) {
      if (requests >= RECONCILE_PROBES_MAX) break;
      const native = row.session_id.replace(/^opencode:/, "");
      if (!native) continue;
      const stored =
        row.workspace && row.workspace !== "unknown" && row.workspace !== "no workspace"
          ? row.workspace
          : undefined;
      try {
        requests += 1;
        let res = await bounded(
          readClient.session.get({
            sessionID: native,
            ...(stored ? { directory: stored } : {}),
          }),
        );
        if (!res?.data && stored !== undefined) {
          requests += 1;
          res = await bounded(readClient.session.get({ sessionID: native }));
        }
        if (!res?.data) continue;
        const fromServer = (res.data as { directory?: string }).directory;
        confirmed.set(native, fromServer ?? stored);
      } catch {
        // An unreachable server is not evidence either way.
      }
    }
    if (confirmed.size === 0) return;

    const byDirectory = new Map<string, string[]>();
    for (const [native, dir] of confirmed) {
      const key = dir ?? "";
      const list = byDirectory.get(key);
      if (list) list.push(native);
      else byDirectory.set(key, [native]);
    }

    const idle: string[] = [];
    for (const [directory, sessions] of byDirectory) {
      try {
        const statuses = await bounded(
          readClient.session.status({
            ...(directory ? { directory } : {}),
          }),
        );
        // The SDK puts an HTTP failure in `error` rather than throwing, and a
        // table that never arrived reads exactly like an empty one. Believing
        // the second would blank every session of this directory — the ones
        // still running included. A read that failed says nothing about the
        // run, so it leaves the directory alone.
        if (!statuses || statuses.error || statuses.data === undefined) {
          console.error(
            `opencode status reconcile failed for ${directory || "(root)"}:`,
            statuses?.error ?? "no answer",
          );
          continue;
        }
        const busy = new Set(
          Object.entries(statuses.data)
            .filter(([, status]) => (status as { type?: string }).type !== "idle")
            .map(([sessionID]) => sessionID),
        );
        for (const native of sessions) if (!busy.has(native)) idle.push(native);
      } catch (err) {
        console.error(`opencode status reconcile failed for ${directory || "(root)"}:`, err);
      }
    }

    if (idle.length > 0) {
      const events = mapper.reconcileIdle(idle, read, expectedSeq);
      ingestor.append(events, { ifUnchanged: expectedSeq });
    }
  };

  /**
   * One sweep at a time. The first connect, a reconnect and the quiet timer
   * can all ask while one is out; those asks collapse into exactly one more
   * because the running sweep read the store before them. The lock is safe
   * because every read under it now has a deadline.
   */
  const reconcileIdle = singleFlight(sweep, { again: true });

  // The first connect is the one that matters most: it is where a restarted
  // service meets a projection written by the process before it. `onReconnect`
  // alone would miss it, because nothing has reconnected yet.
  void reconcileIdle();

  /**
   * A quiet session that still reads running is asked, not declared.
   *
   * `session.idle` is the only honest end of a run, and it does not always
   * arrive — measured, a turn that ends in `permission.replied` +
   * `session.updated` produces none, and nothing that follows mentions the
   * session again, so the running mark outlives the run for good. Silence
   * alone is still not evidence — a model can think for a minute without a
   * frame — so what fires is a question, not a verdict: `session.status`,
   * the same read a reconnect makes, and only an `idle` the backend itself
   * reports corrects the projection. A session that keeps streaming is never
   * probed; one that is merely thinking costs one status read a minute.
   */
  const QUIET_MS = opts.quietProbeMs ?? 15_000;
  const REPROBE_MS = opts.statusReprobeMs ?? 60_000;
  const lastProbeAt = new Map<string, number>();
  const quietTimer = setInterval(() => {
    const now = Date.now();
    const running = opts.sink.sessionRunning?.bind(opts.sink);
    if (!running) return;
    let stale = false;
    for (const [id, at] of lastEventAt) {
      // Asked under the id the store knows — `opencode:ses_…`, not the
      // backend's bare id.
      if (!running(`opencode:${id}`).running) {
        // A session the store already calls idle keeps no clock of ours.
        lastEventAt.delete(id);
        lastProbeAt.delete(id);
        followed.delete(id);
        continue;
      }
      if (now - at < QUIET_MS || now - (lastProbeAt.get(id) ?? 0) < REPROBE_MS) continue;
      lastProbeAt.set(id, now);
      stale = true;
    }
    // One read covers every quiet session — the answer names them all.
    if (stale) void reconcileIdle();
  }, Math.min(QUIET_MS, 10_000));

  const mcpAuthFetch = (path: string, directory: string | undefined, signal: AbortSignal, body?: unknown) => {
    const q = new URLSearchParams();
    const dir = directory ?? opts.directory;
    if (dir) q.set(opts.apiVersion === "v2" ? "location[directory]" : "directory", dir);
    const timeout = AbortSignal.timeout(300_000);
    const qs = q.toString();
    return rawFetch(
      new Request(`${opts.baseUrl.replace(/\/+$/, "")}${opts.apiVersion === "v2" ? "/api" : ""}${path}${qs ? `?${qs}` : ""}`, {
        method: "POST",
        headers: {
          ...authHeaders,
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.any([signal, timeout, abort.signal]),
      }),
      { timeout: false } as RequestInit,
    );
  };

  async function sendPromptOnce(
    sessionID: string,
    parts: OpencodePromptPart[],
    promptOpts?: {
      model?: { providerID: string; modelID: string };
      agent?: string;
      variant?: string;
      directory?: string;
      signal?: AbortSignal;
      messageId?: string;
    },
    reuseMessage = false,
  ): Promise<boolean> {
    const said = parts.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
    const directory = promptOpts?.directory ?? opts.directory;
    let outgoing = parts;
    const messageId = promptOpts?.messageId;
    if (messageId && opts.apiVersion !== "v2") {
      if (!reuseMessage) {
        try {
          const existing = await client.session.message({
            sessionID,
            messageID: messageId,
            ...(directory ? { directory } : {}),
          });
          // A retry whose first request did land is already in the session.
          // Posting it again would rewrite its clock and duplicate its parts.
          if (existing.data) return false;
        } catch {
          // A missing message is the ordinary answer here; so is a server that
          // cannot answer the read. Neither is evidence the prompt landed.
        }
      }
      let stamped = false;
      outgoing = parts.map((part) => {
        if (stamped || part.type !== "text") return part;
        stamped = true;
        // A duplicate racing the first post upserts this part instead of
        // appending a second copy of the same words.
        return { ...part, id: `prt_${messageId.slice(4)}` };
      });
    }
    let sent: Awaited<ReturnType<typeof client.session.promptAsync>>;
    const timeout = AbortSignal.timeout(promptAcceptMs);
    const started = performance.now();
    const promptCtx = {
      sessionID,
      directory,
      model: promptOpts?.model ? `${promptOpts.model.providerID}/${promptOpts.model.modelID}` : undefined,
      agent: promptOpts?.agent,
      variant: promptOpts?.variant,
    };
    try {
      sent = await client.session.promptAsync(
        {
          sessionID,
          directory,
          model: promptOpts?.model,
          agent: promptOpts?.agent,
          // server schema accepts `variant` (reasoning effort); SDK types lag
          ...(promptOpts?.variant ? ({ variant: promptOpts.variant } as object) : {}),
          // The id the composer minted. The backend keeps it as the message
          // id, so a send that is tried again lands once.
          ...(promptOpts?.messageId ? { messageID: promptOpts.messageId } : {}),
          parts: outgoing,
        },
        { signal: promptOpts?.signal ? AbortSignal.any([timeout, promptOpts.signal]) : timeout },
      );
    } catch (err) {
      // `promptFailure` collapses every cause into one sentence for the
      // reader. The log keeps the cause: without it a send that never landed
      // and a send the server refused are the same line, and the one thing
      // that would tell them apart — a timeout against a refusal — is gone.
      const why = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
      console.error(
        `opencode prompt not accepted after ${Math.round(performance.now() - started)} ms: ${why}`,
        promptCtx,
      );
      // No answer came back, so the prompt may still have landed. The cause
      // keeps the timeout or abort for a caller that has to tell the two apart.
      throw new Error(promptFailure(err, said), { cause: err });
    }
    if ("error" in sent && sent.error) {
      console.error(`opencode prompt refused: ${errorMessage(sent.error)}`, promptCtx);
      throw new Error(promptFailure(sent.error, said));
    }
    // A refusal that answers with an empty body carries no error object, and
    // the prompt then reads as sent: the composer waits for a turn that is
    // never going to come, with nothing on screen to show for it.
    const status = sent.response?.status;
    if (status !== undefined && status >= 400) {
      console.error(`opencode prompt refused with status ${status}`, promptCtx);
      throw new Error(promptFailure(status, said));
    }
    return true;
  }

  const api = {
    stop() {
      abort.abort();
      ingestor.stop();
      promptAttempts.clear();
      sessionDirectories.clear();
      sessionPromptAt.clear();
      sessionPriorMessages.clear();
      sessionOutputAt.clear();
      suppressedMessages.clear();
      directoryResets.clear();
      clearInterval(restoreTimer);
      clearInterval(quietTimer);
      for (const state of v2Refreshes.values()) {
        if (state.timer) clearTimeout(state.timer);
      }
      v2Refreshes.clear();
    },
    async createSession(sessOpts?: { title?: string; directory?: string; signal?: AbortSignal }) {
      const r = await client.session.create(
        {
          title: sessOpts?.title,
          directory: sessOpts?.directory ?? opts.directory,
        },
        { signal: sessOpts?.signal },
      );
      if (!r.data) throw new Error("session.create returned no data");
      return { id: r.data.id };
    },
    async prompt(
      sessionID: string,
      parts: OpencodePromptPart[],
      promptOpts?: {
        model?: { providerID: string; modelID: string };
        agent?: string;
        variant?: string;
        directory?: string;
        signal?: AbortSignal;
        messageId?: string;
      },
    ) {
      const messageId = promptOpts?.messageId;
      const directory = promptOpts?.directory ?? opts.directory;
      const startedAt = Date.now();
      if (recoveryEnabled) {
        sessionDirectories.set(sessionID, directory);
        if (!messageId) {
          sessionPromptAt.set(sessionID, startedAt);
          const existing = mapper.sessions.get(sessionID)?.messages;
          sessionPriorMessages.set(sessionID, existing ? new Set(existing.keys()) : new Set());
        }
      }
      const attempt =
        recoveryEnabled && messageId && !promptAttempts.has(messageId)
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
      try {
        const sent = await sendPromptOnce(sessionID, parts, promptOpts);
        if (recoveryEnabled && messageId && sent) clearLoosePrompt(sessionID);
        if (!sent && attempt) removeAttempt(attempt);
      } catch (error) {
        if (isAbortOrTimeout(error)) {
          // The request may have reached OpenCode and been cancelled when
          // the fetch was aborted; the directory is now a recovery candidate.
          suspectDirectories.add(directoryKey(directory));
        }
        if (attempt && !attempt.retrying) removeAttempt(attempt);
        if (recoveryEnabled && !messageId && !isAbortOrTimeout(error)) clearLoosePrompt(sessionID);
        throw error;
      }
    },
    async command(
      sessionID: string,
      c: {
        command: string;
        arguments: string;
        agent?: string;
        model?: { providerID: string; modelID: string };
        variant?: string;
        directory?: string;
        parts?: FilePartInput[];
      },
    ) {
      const directory = c.directory ?? opts.directory;
      const listed = await client.command.list({ directory });
      if (listed.error) throw new Error(errorMessage(listed.error));
      if (!(listed.data ?? []).some((x) => x.name === c.command)) throw new UnknownCommandError(c.command);
      const run = client.session.command({
        sessionID,
        directory,
        command: c.command,
        arguments: c.arguments,
        agent: c.agent,
        model: c.model ? `${c.model.providerID}/${c.model.modelID}` : undefined,
        variant: c.variant,
        parts: c.parts,
      });
      // OpenCode answers when the whole run is done, and the run goes on if
      // nobody waits; a command that fails to start fails at once.
      const early = await Promise.race([
        run.then(
          (r) => ({ r }),
          (thrown: unknown) => ({ thrown }),
        ),
        Bun.sleep(COMMAND_START_MS).then(() => undefined),
      ]);
      if (early === undefined) {
        const report = (err: unknown) => {
          if (!abort.signal.aborted) console.error(`opencode command /${c.command} failed:`, err);
        };
        void run.then((r) => r.error && report(r.error), report);
        return;
      }
      if ("thrown" in early) throw early.thrown;
      if (early.r.error) throw new Error(errorMessage(early.r.error));
    },
    /**
     * Run a command in the session's shell, with the agent answering for it.
     *
     * This is what a leading `!` in OpenCode's own composer does, and it is not
     * a local exec: the command goes to the session and the agent's reply comes
     * back as a normal turn. Nothing here decides whether the command is safe —
     * the backend's own permission rules do, and they arrive as asks like any
     * other tool call.
     *
     * v1 declares `agent` required. The desktop always names one; the lookup
     * below is for a caller that did not, so the request cannot be rejected for
     * a field this side could have filled.
     */
    async shell(
      sessionID: string,
      command: string,
      shellOpts?: {
        agent?: string;
        model?: { providerID: string; modelID: string };
        directory?: string;
      },
    ) {
      const directory = shellOpts?.directory ?? opts.directory;
      let agent = shellOpts?.agent;
      if (!agent) {
        const listed = await client.app.agents({ directory });
        agent = (listed.data ?? []).find((a) => a.mode !== "subagent" && a.hidden !== true)?.name;
        if (!agent) throw new Error("no agent to run a shell command as");
      }
      const run = client.session.shell({
        sessionID,
        directory,
        agent,
        model: shellOpts?.model,
        command,
      });
      // Same shape as `command`: the run answers when it is done, so a failure
      // to start arrives early and everything after that is the run's own.
      const early = await Promise.race([
        run.then(
          (r) => ({ r }),
          (thrown: unknown) => ({ thrown }),
        ),
        Bun.sleep(COMMAND_START_MS).then(() => undefined),
      ]);
      if (early === undefined) {
        const report = (err: unknown) => {
          if (!abort.signal.aborted) console.error(`opencode shell failed:`, err);
        };
        void run.then((r) => r.error && report(r.error), report);
        return;
      }
      if ("thrown" in early) throw early.thrown;
      if (early.r.error) throw new Error(errorMessage(early.r.error));
    },
    async listModels() {
      const r = await client.provider.list();
      // `connected` is broader than a stored key: a sibling that only shares
      // the env var is listed too, and it cannot take that key. Each
      // provider's default model sorts first.
      const out: { providerID: string; modelID: string; name: string; variants: string[]; context?: number }[] =
        [];
      for (const p of pickableProviders(r.data?.all ?? [], r.data?.connected)) {
        const def = r.data?.default?.[p.id];
        const models = Object.entries(p.models ?? {});
        models.sort(([a], [b]) => (a === def ? -1 : b === def ? 1 : 0));
        for (const [modelID, m] of models) {
          const raw = m as { name?: string; variants?: object; limit?: { context?: number } };
          const context = raw.limit?.context;
          out.push({
            providerID: p.id,
            modelID,
            name: raw.name ?? modelID,
            variants: Object.keys(raw.variants ?? {}),
            ...(typeof context === "number" && context > 0 ? { context } : {}),
          });
        }
      }
      return out;
    },
    async listAgents() {
      const r = await client.app.agents();
      // same cut as the official desktop picker: subagents and hidden builtins stay out
      return (r.data ?? [])
        .filter((a) => a.mode !== "subagent" && a.hidden !== true)
        .map((a) => ({ name: a.name, mode: a.mode }));
    },
    async listSessions() {
      const roots = await listRootSessions(client, opts.directory);
      return roots.map((s) => ({ id: s.id, title: s.title, directory: s.directory }));
    },
    async listWorkspaces() {
      const r = await client.project.list();
      const out: { id: string; name?: string; directory: string }[] = [];
      for (const project of r.data ?? []) {
        out.push({ id: project.id, name: project.name, directory: project.worktree });
        for (const sandbox of project.sandboxes ?? []) {
          out.push({ id: project.id, name: project.name, directory: sandbox });
        }
      }
      return out;
    },
    /**
     * Answer a question by the id OpenCode gave it.
     *
     * The path a question normally takes is a promise handed back to the caller
     * when it arrives, and that promise only exists in the process that received
     * it. Answering after a restart goes through here instead, and says so in the
     * log — the projector reads the log, so that is what retires the card.
     */
    async replyPermission(requestId: string, reply: "once" | "always" | "reject", directory?: string) {
      const res = await client.permission.reply({
        requestID: requestId,
        reply,
        directory: directory ?? opts.directory,
      });
      if (res.error || res.data !== true) {
        throw new Error(`permission reply failed: ${JSON.stringify(res.error ?? res.data)}`);
      }
    },
    async replyQuestion(requestId: string, answers: string[][], directory?: string) {
      await client.question.reply({ requestID: requestId, answers, directory: directory ?? opts.directory });
    },
    async rejectQuestion(requestId: string, directory?: string) {
      await client.question.reject({ requestID: requestId, directory: directory ?? opts.directory });
    },
    async abort(sessionID: string, directory?: string) {
      const dir = directory ?? opts.directory;
      let tracked = false;
      for (const attempt of promptAttempts.values()) {
        if (attempt.sessionID !== sessionID) continue;
        tracked = true;
        attempt.aborted = true;
        // Still holding an attempt means no assistant output has landed, so
        // this is the early-cancel shape that can poison a 1.x instance.
        suspectDirectories.add(directoryKey(attempt.directory));
      }
      const sessionDirectory = sessionDirectories.get(sessionID) ?? directory ?? opts.directory;
      const startedAt = sessionPromptAt.get(sessionID);
      const untrackedWithoutOutput =
        !tracked &&
        startedAt !== undefined &&
        (sessionOutputAt.get(sessionID) ?? 0) < startedAt;
      if (untrackedWithoutOutput && sessionDirectory !== undefined) {
        suspectDirectories.add(directoryKey(sessionDirectory));
      }
      console.info("opencode abort requested:", { sessionID, directory: dir });
      const started = performance.now();
      const res = await client.session.abort(
        { sessionID, directory: dir },
        { signal: AbortSignal.timeout(opts.abortTimeoutMs ?? ABORT_REQUEST_MS) },
      );
      if (res.error) {
        console.error(`opencode abort refused: ${errorMessage(res.error)}`);
        throw new Error(errorMessage(res.error));
      }
      // The official client clears its synced todo store on stop: the queued
      // next steps belong to the run that just ended. Same move here — the
      // projector folds it into an empty plan and the strip goes away until
      // the next real `todo.updated`. Remember the pre-abort fingerprint so a
      // later `importSession` reading OpenCode's un-cleared `TodoTable` does
      // not resurrect the same dead plan.
      const preAbort = mapper.currentPlanFingerprint(sessionID);
      if (preAbort && preAbort !== "[]") abortedTodoFingerprint.set(sessionID, preAbort);
      ingestor.handle({
        id: `abort:${sessionID}:todos:${Date.now()}`,
        type: "todo.updated",
        properties: { sessionID, todos: [] },
      } as Event);
      // Abort returns when the request is accepted, not when a status event
      // arrives. A session that was already idle accepts it and sends
      // nothing, so a stale stored `busy` flag — the thing the stop button
      // reads — never moves; the synthesized idle is what clears it. But a
      // session the server still reports as running will send its own idle
      // once the interrupt lands, and an early synthesized one only flicks
      // the button off and back on — so only say idle when the server is
      // not running the session right now. A status read that fails says
      // nothing about the run; keep the close-out in that case so the stale
      // flag still clears.
      let running = false;
      try {
        // Bounded on its own, not by the signal: `abortingFetch` never settles
        // once the connection is gone, so a read with no deadline of its own
        // holds the stop button at "stopping" forever. A timeout reads as
        // "could not tell", which is the same answer a failure gives.
        const statuses = await Promise.race([
          client.session.status({ directory: dir }),
          Bun.sleep(ABORT_STATUS_MS).then(() => undefined),
        ]);
        const kind = statuses === undefined ? undefined : (statuses.data ?? {})[sessionID]?.type;
        running = kind === "busy" || kind === "retry";
      } catch {
        running = false;
      }
      if (!running) {
        ingestor.handle({
          id: `abort:${sessionID}:${Date.now()}`,
          type: "session.idle",
          properties: { sessionID },
        } as Event);
      }
      // Whether anyone asked for this stop at all is the first question a
      // reader has when a reply ends as "stopped", and nothing else records it.
      console.log(
        `opencode abort of ${sessionID} accepted in ${Math.round(performance.now() - started)} ms; server still running: ${running}`,
      );
    },
    async mcpConnect(name: string, directory?: string) {
      const res = await client.mcp.connect({ name, directory: directory ?? opts.directory });
      if (res?.error) throw new Error(errorMessage(res.error));
    },
    async mcpDisconnect(name: string, directory?: string) {
      const res = await client.mcp.disconnect({ name, directory: directory ?? opts.directory });
      if (res?.error) throw new Error(errorMessage(res.error));
    },
    async mcpAdd(
      name: string,
      config:
        | { type: "local"; command: string[]; environment?: Record<string, string>; enabled?: boolean; timeout?: number }
        | { type: "remote"; url: string; headers?: Record<string, string>; enabled?: boolean; timeout?: number },
      directory?: string,
    ) {
      const added = await client.mcp.add({ name, config, directory: directory ?? opts.directory });
      if (added.error) throw new Error(errorMessage(added.error));
    },
    async mcpAuthStart(name: string, directory: string | undefined, signal: AbortSignal) {
      const res = await mcpAuthFetch(`/mcp/${encodeURIComponent(name)}/auth`, directory, signal);
      const text = await res.text();
      if (!res.ok) throw new Error(mcpAuthFailure(text));
      try {
        return JSON.parse(text) as { authorizationUrl?: string; oauthState?: string };
      } catch {
        throw new Error("mcp auth failed");
      }
    },
    async mcpAuthFinish(name: string, code: string, directory: string | undefined, signal: AbortSignal) {
      const res = await mcpAuthFetch(`/mcp/${encodeURIComponent(name)}/auth/callback`, directory, signal, { code });
      const text = await res.text();
      if (!res.ok) throw new Error(mcpAuthFailure(text, code));
      let status: { status?: unknown; error?: unknown } | undefined;
      try {
        status = JSON.parse(text) as { status?: unknown; error?: unknown };
      } catch {
        status = undefined;
      }
      if (status?.status === "failed") {
        throw new Error(mcpAuthFailure(typeof status.error === "string" ? status.error : "", code));
      }
    },
    async revert(sessionID: string, messageID: string, directory?: string) {
      // Current servers stage a boundary at /api/session/:id/revert/stage.
      // A 404 on that route means this server still answers the older
      // POST /session/:id/revert. Any other status is the revert itself.
      const staged = await client.v2.session.revert.stage({ sessionID, messageID });
      if (!staged.error) return;
      if (staged.response.status !== 404 || typeof client.session.revert !== "function") {
        throw new Error(errorMessage(staged.error));
      }
      const legacy = await client.session.revert({
        sessionID,
        messageID,
        directory: directory ?? opts.directory,
      });
      if (legacy.error) throw new Error(errorMessage(legacy.error));
    },
    /**
     * Take a message back out of the session's inbox.
     *
     * A message sent while the agent is writing is already in the session: the
     * runner picks it up at the next loop boundary, and until then it is an
     * inbox item the reader can still withdraw. Once it has been delivered it
     * is an ordinary message and only a revert can undo it.
     *
     * The server answers 204 for an item that is not there, so the delete alone
     * cannot tell the two apart — and saying "withdrawn" for a message the
     * agent has already taken would be a lie the transcript then acts on. The
     * inbox is read first; a message that has left it is refused with
     * {@link InboxGoneError}.
     *
     * The bus announces a real cancellation as `session.inbox.cancelled`, and
     * the turn goes when that arrives. It is written here as well: a reader who
     * pressed the button is not served by a turn that stays until the stream
     * catches up, and the same removal under the same id is one event.
     */
    async cancelInbox(sessionID: string, inboxID: string) {
      const base = opts.baseUrl.replace(/\/+$/, "");
      const inbox = `${base}${opts.apiVersion === "v2" ? "/api" : ""}/session/${encodeURIComponent(sessionID)}/inbox`;
      // A server that cannot list the inbox is not asked to: it either has no
      // inbox at all — the delete below says so — or is one whose list this
      // build does not know the shape of, and the delete is then the only
      // word it has.
      let queued: boolean | undefined;
      try {
        const listed = await rawFetch(new Request(inbox, { headers: authHeaders, signal: AbortSignal.timeout(DELETE_REQUEST_MS) }));
        if (listed.ok) {
          const body: unknown = await listed.json().catch(() => undefined);
          const items = Array.isArray(body)
            ? body
            : Array.isArray((body as { data?: unknown } | undefined)?.data)
              ? ((body as { data: unknown[] }).data)
              : undefined;
          if (items) queued = items.some((item) => inboxIdOf(item) === inboxID);
        }
      } catch {
        // Reading the inbox is a way to be sure, not a precondition: the
        // delete below still runs and still fails loudly when it cannot.
      }
      if (queued === false) throw new InboxGoneError();
      const res = await rawFetch(
        new Request(`${inbox}/${encodeURIComponent(inboxID)}`, {
          method: "DELETE",
          headers: authHeaders,
          signal: AbortSignal.timeout(DELETE_REQUEST_MS),
        }),
      );
      if (!res.ok) {
        const text = (await res.text()).trim();
        if (res.status === 404) throw new Error("this server cannot withdraw a queued message");
        throw new Error(text && text.length <= 300 ? text : `withdrawing the queued message failed (${res.status})`);
      }
      // Only a message this build saw in the inbox is retired here. Without
      // the list the deletion may have been a no-op on a delivered message,
      // and the stream's own cancellation event is what says which it was.
      if (queued !== true) return;
      ingestor.handle({
        id: `inbox-cancel:${sessionID}:${inboxID}`,
        type: "message.removed",
        properties: { sessionID, messageID: inboxID },
      } as Event);
    },
    async unrevert(sessionID: string, directory?: string) {
      const cleared = await client.v2.session.revert.clear({ sessionID });
      if (!cleared.error) return;
      if (cleared.response.status !== 404) throw new Error(errorMessage(cleared.error));
      // Newer servers clear with DELETE /api/session/:id/revert. The SDK this
      // build speaks still posts /revert/clear, so a 404 tries the delete
      // before the legacy unrevert route.
      const base = opts.baseUrl.replace(/\/+$/, "");
      const deleted = await rawFetch(
        new Request(`${base}/api/session/${encodeURIComponent(sessionID)}/revert`, {
          method: "DELETE",
          headers: authHeaders,
        }),
      );
      if (deleted.ok) return;
      if (deleted.status !== 404 || typeof client.session.unrevert !== "function") {
        const text = (await deleted.text()).trim();
        throw new Error(text && text.length <= 300 ? text : "revert clear failed");
      }
      const legacy = await client.session.unrevert({ sessionID, directory: directory ?? opts.directory });
      if (legacy.error) throw new Error(errorMessage(legacy.error));
    },
    async fork(sessionID: string, messageID: string | undefined, directory?: string) {
      const r = await client.session.fork({ sessionID, messageID, directory: directory ?? opts.directory });
      if (!r.data) throw new Error("session.fork returned no data");
      return { id: r.data.id };
    },
    async summarize(
      sessionID: string,
      directory?: string,
      model?: { providerID: string; modelID: string },
    ) {
      const dir = directory ?? opts.directory;
      let chosen = model;
      // OpenCode v1 requires providerID and modelID on /session/:id/summarize.
      // When the caller leaves the model at the backend default, resolve the
      // server's default connected model so compaction does not fail with 400.
      if (!chosen && opts.apiVersion !== "v2") {
        const listed = await readClient.provider.list({ directory: dir }).catch(() => undefined);
        const data = listed?.data as
          | {
              all?: { id: string; models?: Record<string, { id?: string }> }[];
              connected?: string[];
              default?: Record<string, string>;
            }
          | undefined;
        const connected = data?.connected ?? [];
        for (const pid of connected) {
          const mid = data?.default?.[pid] ?? Object.keys(data?.all?.find((p) => p.id === pid)?.models ?? {})[0];
          if (mid) {
            chosen = { providerID: pid, modelID: mid };
            break;
          }
        }
      }
      const r = await client.session.summarize({
        sessionID,
        directory: dir,
        ...(chosen ? { providerID: chosen.providerID, modelID: chosen.modelID } : {}),
      });
      if (r.error) throw new Error(errorMessage(r.error));
    },
    async share(sessionID: string, directory?: string) {
      const r = await client.session.share({ sessionID, directory: directory ?? opts.directory });
      if (r.error) throw new Error(errorMessage(r.error));
      return r.data?.share?.url;
    },
    async unshare(sessionID: string, directory?: string) {
      const r = await client.session.unshare({ sessionID, directory: directory ?? opts.directory });
      if (r.error) throw new Error(errorMessage(r.error));
    },
    async updateSession(sessionID: string, patch: { title?: string; archived?: boolean }, directory?: string) {
      const r = await client.session.update({
        sessionID,
        directory: directory ?? opts.directory,
        title: patch.title,
        // 0 is how OpenCode records "not archived"; leaving the field out would
        // mean "do not change" and the restore would look like it did nothing.
        // (The v2 client turns this into the boolean its server reads.)
        time: patch.archived === undefined ? undefined : { archived: patch.archived ? Date.now() : 0 },
      });
      // A refused write used to pass for a done one: nothing was thrown and
      // nothing was ingested, so the session simply stayed as it was.
      if (r.error) throw new Error(errorMessage(r.error));
      noteMetaWrite(sessionID);
      if (r.data) {
        ingestor.handle({
          // Also part of the durable event id. A per-connection counter
          // would collide with an earlier restore after reconnecting.
          id: `write:${sessionID}:updated:${crypto.randomUUID()}`,
          type: "session.updated",
          properties: { sessionID, info: r.data },
        } as Event);
        return;
      }
      // The write landed but answered without a session (v2's empty 204 and a
      // read-back that failed). Re-read it so the store converges instead of
      // keeping the old title/archive state until a later sync notices. A
      // failed recovery must not turn the landed write into a failure.
      try {
        await sessionImport.importSession(sessionID, directory ?? opts.directory, { force: true });
      } catch (err) {
        if (!abort.signal.aborted) {
          console.error(`opencode update of ${sessionID} landed but could not be reconciled:`, err);
        }
      }
    },
    async deleteSession(sessionID: string, directory?: string) {
      const res = await client.session.delete(
        { sessionID, directory: directory ?? opts.directory },
        { signal: AbortSignal.timeout(opts.deleteTimeoutMs ?? DELETE_REQUEST_MS) },
      );
      if (res.error) throw new Error(errorMessage(res.error));
      ingestor.handle({
        id: `write:${sessionID}:deleted`,
        type: "session.deleted",
        properties: {
          sessionID,
          info: {
            id: sessionID,
            directory: directory ?? opts.directory ?? "",
            title: "",
            time: { created: Date.now(), updated: Date.now() },
          },
        },
      } as Event);
    },
    indexSessions() {
      return sessionImport.indexSessions();
    },
    restorePendingPrompts(directories: Set<string | undefined>) {
      return sessionImport.restorePendingPrompts(directories);
    },
    refreshSessions(guard?: OpencodeSyncGuard) {
      return sessionImport.refreshSessions(guard);
    },
    importSession: sessionImport.importSession,
    rebuildSession: sessionImport.rebuildSession,
  };

  /**
   * Re-read the backend's own pending asks on a clock of its own.
   *
   * An ask raised while the event stream was between connections never reaches
   * us as `permission.asked`, and the syncs that would replay it are driven by
   * the UI — a reader that is closed, asleep, or simply not polling leaves the
   * ask unseen and the session reading as busy with no card. The connection
   * owns the truth about its pending prompts, so it polls for them itself;
   * the ingestor's inflight set makes a re-poll of an ask already handled a
   * no-op.
   *
   * One read at a time. Skipping a poll while one is out costs nothing — the
   * next poll reads the same server-side list — and the lock is safe because
   * every read under it now has a deadline.
   */
  const restorePending = singleFlight(
    () =>
      sessionImport
        .restorePendingPrompts(sessionImport.knownDirectories)
        .catch((err) => console.error("opencode pending prompt restore failed:", err)),
    { again: false },
  );
  // Once at startup, not one interval period in. The gap this closes is not
  // theoretical: a question someone left unanswered is invisible for the first
  // 30 seconds of every launch, which reads as the question never being asked
  // at all — no card, and no marker on the session that is waiting.
  restorePending();
  const restoreTimer = setInterval(restorePending, RESTORE_POLL_MS);
  return api;
}
