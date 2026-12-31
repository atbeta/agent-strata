import type { Event, FilePartInput } from "@opencode-ai/sdk/v2";
import type { PolicySource } from "@agent-strata/policy";
import { createIdleReconciler } from "./idle-reconcile";
import { createSessionImport, listRootSessions } from "./import";
import { createIngestor } from "./ingest";
import { OpencodeMapper } from "./map";
import { normalizeTodoEntries } from "./mapping/model";
import { createMcpOps } from "./mcp";
import {
  COMMAND_START_MS,
  InboxGoneError,
  PROMPT_NOT_ACCEPTED,
  UnknownCommandError,
  createPromptDispatch,
  errorMessage,
  promptFailure,
} from "./prompt-dispatch";
import { createPromptRecovery } from "./prompt-recovery";
import {
  listOpencodeAgents,
  listOpencodeModels,
  listOpencodeWorkspaces,
  pickableProviders,
  resolveDefaultModel,
} from "./providers";
import { singleFlight } from "./single-flight";
import { runOpencodeStream } from "./stream";
import { createOpencodeTransport, type TransportOptions } from "./transport";
import type { OnAsk, OnQuestion, OpencodePromptPart, OpencodeSyncGuard, Sink } from "./types";
import { createV2Refresher, isV2ActiveWorkEvent } from "./v2-refresh";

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
export { COMMAND_START_MS, InboxGoneError, PROMPT_NOT_ACCEPTED, UnknownCommandError, pickableProviders, promptFailure };

/** How often the connection re-reads the backend's own pending asks. */
export const RESTORE_POLL_MS = 30_000;

const ABORT_REQUEST_MS = 5_000;
const DELETE_REQUEST_MS = 15_000;
const ABORT_STATUS_MS = 5_000;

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
  reconcileProbesMax?: number;
  reconcileRequestMs?: number;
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
  const connectTimeout = opts.connectTimeoutMs ?? 10_000;
  const promptAcceptMs = opts.promptAcceptMs ?? 60_000;
  const deleteRequestMs = opts.deleteTimeoutMs ?? DELETE_REQUEST_MS;

  const recovery = createPromptRecovery({
    apiVersion: opts.apiVersion,
    defaultDirectory: opts.directory,
    sink: opts.sink,
    abortSignal: abort.signal,
    resetInstance: opts.resetInstance,
    sendRetry: (sessionID, parts, retryOpts) => dispatch.sendPromptOnce(sessionID, parts, retryOpts, true),
  });

  const mapper = new OpencodeMapper({
    directory: opts.directory,
    spill: opts.sink.spillAttachment?.bind(opts.sink),
    lastSessionUpdate: opts.sink.lastSessionUpdate?.bind(opts.sink),
    lastPlan: opts.sink.lastPlan?.bind(opts.sink),
  });

  const ingestor = createIngestor({
    mapper,
    sink: recovery.sink,
    policy: opts.policy,
    onAsk: opts.onAsk,
    onQuestion: opts.onQuestion,
    onSettled: opts.onSettled,
    onQuestionSettled: opts.onQuestionSettled,
    reply: async (requestID, r, message, directory) => {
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

  const dispatch = createPromptDispatch({
    client,
    rawFetch,
    authHeaders,
    baseUrl: opts.baseUrl,
    apiVersion: opts.apiVersion,
    defaultDirectory: opts.directory,
    promptAcceptMs,
    deleteRequestMs,
    abortSignal: abort.signal,
    handleEvent: (evt) => ingestor.handle(evt),
  });

  const mcpOps = createMcpOps({
    client,
    rawFetch,
    authHeaders,
    baseUrl: opts.baseUrl,
    apiVersion: opts.apiVersion,
    defaultDirectory: opts.directory,
    abortSignal: abort.signal,
  });

  /** Sessions this stream has carried; forgotten once the store calls them idle. */
  const followed = new Set<string>();
  /** Sessions this stream has written since their last import. */
  const carried = new Set<string>();
  /** Fingerprints of todo tables cleared locally on abort. */
  const abortedTodoFingerprint = new Map<string, string>();
  /** Monotonic counter for local metadata writes and live `session.updated` events. */
  let metaWriteSeq = 0;
  const metaWriteVersion = new Map<string, number>();
  const noteMetaWrite = (sessionID: string) => {
    metaWriteVersion.set(sessionID, ++metaWriteSeq);
  };

  const sessionImport = createSessionImport({
    client: readClient,
    directory: opts.directory,
    sink: recovery.sink,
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

  const v2Refresher = createV2Refresher({
    enabled: opts.apiVersion === "v2",
    canReplace: Boolean(opts.sink.replaceSession),
    defaultDirectory: opts.directory,
    abortSignal: abort.signal,
    importSession: sessionImport.importSession,
    rebuildSession: sessionImport.rebuildSession,
  });

  const catchUp = singleFlight(
    () =>
      sessionImport
        .refreshSessions(undefined, { catchUp: true })
        .catch((err) => console.error("opencode catch-up failed:", err)),
    { again: true },
  );

  const idleReconciler = createIdleReconciler({
    readClient,
    sink: opts.sink,
    mapper,
    append: (events, appendOpts) => ingestor.append(events, appendOpts),
    origin: opts.origin,
    reconcileLegacy: opts.reconcileLegacy,
    reconcileProbesMax: opts.reconcileProbesMax,
    reconcileRequestMs: opts.reconcileRequestMs,
    quietProbeMs: opts.quietProbeMs,
    statusReprobeMs: opts.statusReprobeMs,
    followed,
  });

  await runOpencodeStream({
    client,
    abort,
    connectTimeout,
    onEvent: opts.onEvent,
    onError: opts.onError,
    handle: (evt) => {
      const sid = (evt.properties as { sessionID?: unknown } | undefined)?.sessionID;
      if (typeof sid === "string") {
        idleReconciler.noteSessionEvent(sid);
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
          ingestor.resetRunState(sid);
          v2Refresher.schedule(sid, 1_000, true, () =>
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
          v2Refresher.schedule(sid, 150, true);
          return;
        }
        if (opts.apiVersion === "v2" && isV2ActiveWorkEvent(evt)) {
          v2Refresher.cancelIdleCallbacks(sid);
        }
        if (evt.type !== "message.part.updated" && evt.type !== "message.part.delta" && (evt.type as string) !== "session.step.ended") {
          v2Refresher.schedule(sid);
        }
      }
      ingestor.handle(evt);
      recovery.noteLooseLiveOutput(evt, mapper);
    },
    onReconnect: () => {
      catchUp();
      void idleReconciler.reconcileIdle();
    },
  });

  // First connect: meet any stale running projection left by an earlier process.
  void idleReconciler.reconcileIdle();

  const restorePending = singleFlight(
    () =>
      sessionImport
        .restorePendingPrompts(sessionImport.knownDirectories)
        .catch((err) => console.error("opencode pending prompt restore failed:", err)),
    { again: false },
  );
  restorePending();
  const restoreTimer = setInterval(restorePending, RESTORE_POLL_MS);

  const api = {
    stop() {
      abort.abort();
      ingestor.stop();
      recovery.clear();
      clearInterval(restoreTimer);
      idleReconciler.stop();
      v2Refresher.stop();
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
      const directory = promptOpts?.directory ?? opts.directory;
      const attempt = recovery.beginPrompt(sessionID, parts, mapper, promptOpts);
      try {
        const sent = await dispatch.sendPromptOnce(sessionID, parts, promptOpts);
        recovery.finishPrompt(sessionID, attempt, promptOpts?.messageId, sent);
      } catch (error) {
        recovery.failPrompt(sessionID, attempt, promptOpts?.messageId, directory, error);
        throw error;
      }
    },
    command: dispatch.command,
    shell: dispatch.shell,
    cancelInbox: dispatch.cancelInbox,
    listModels: () => listOpencodeModels(client),
    listAgents: () => listOpencodeAgents(client),
    async listSessions() {
      const roots = await listRootSessions(client, opts.directory);
      return roots.map((s) => ({ id: s.id, title: s.title, directory: s.directory }));
    },
    listWorkspaces: () => listOpencodeWorkspaces(client),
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
      recovery.markAbort(sessionID, directory);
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
      const preAbort = mapper.currentPlanFingerprint(sessionID);
      if (preAbort && preAbort !== "[]") abortedTodoFingerprint.set(sessionID, preAbort);
      ingestor.handle({
        id: `abort:${sessionID}:todos:${Date.now()}`,
        type: "todo.updated",
        properties: { sessionID, todos: [] },
      } as Event);
      let running = false;
      try {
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
      console.log(
        `opencode abort of ${sessionID} accepted in ${Math.round(performance.now() - started)} ms; server still running: ${running}`,
      );
    },
    ...mcpOps,
    async revert(sessionID: string, messageID: string, directory?: string) {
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
    async unrevert(sessionID: string, directory?: string) {
      const cleared = await client.v2.session.revert.clear({ sessionID });
      if (!cleared.error) return;
      if (cleared.response.status !== 404) throw new Error(errorMessage(cleared.error));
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
      const chosen = !model && opts.apiVersion !== "v2" ? await resolveDefaultModel(readClient, dir) : model;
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
        time: patch.archived === undefined ? undefined : { archived: patch.archived ? Date.now() : 0 },
      });
      if (r.error) throw new Error(errorMessage(r.error));
      noteMetaWrite(sessionID);
      if (r.data) {
        ingestor.handle({
          id: `write:${sessionID}:updated:${crypto.randomUUID()}`,
          type: "session.updated",
          properties: { sessionID, info: r.data },
        } as Event);
        return;
      }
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
        { signal: AbortSignal.timeout(deleteRequestMs) },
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
    indexSessions: () => sessionImport.indexSessions(),
    restorePendingPrompts: (directories: Set<string | undefined>) => sessionImport.restorePendingPrompts(directories),
    refreshSessions: (guard?: OpencodeSyncGuard) => sessionImport.refreshSessions(guard),
    importSession: sessionImport.importSession,
    rebuildSession: sessionImport.rebuildSession,
  };
  return api;
}
