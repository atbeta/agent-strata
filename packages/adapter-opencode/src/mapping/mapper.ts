import type { Event } from "@opencode-ai/sdk/v2";
import type { EventInput } from "@agent-strata/schema";
import { abortedDiagnostic, normalizeTodoEntries, sessionDiagnostic, sourceTime } from "./model";
import { permissionRequest, questionRequest } from "./interactions";
import { TurnsRuntime } from "./turns";
import { reconcileIdleSessions } from "./run";

/**
 * The OpenCode event types the mapper consumes, in the v1 vocabulary the
 * stream speaks after any compatibility translation. A frame outside this
 * set is dropped by `handle` — the one list the "no mapping" warning may
 * compare against.
 */
export const OPENCODE_MAPPER_EVENT_TYPES: ReadonlySet<string> = new Set([
  "session.created",
  "session.updated",
  "session.error",
  "session.deleted",
  "session.idle",
  "session.status",
  "session.next.agent.switched",
  "session.revert.staged",
  "session.revert.cleared",
  "session.next.revert.staged",
  "session.next.revert.cleared",
  "session.compaction.started",
  "session.compaction.ended",
  "session.compaction.failed",
  "message.updated",
  "message.removed",
  "message.part.updated",
  "message.part.delta",
  "question.asked",
  "question.replied",
  "question.rejected",
  "permission.asked",
  "permission.replied",
  "todo.updated",
]);

export class OpencodeMapper extends TurnsRuntime {
  /** frames already applied, by `type:id` — see the dedup in `handle` */
  private seenIds = new Set<string>();

  /**
   * The frame that carried a metadata change, when it proves which write it
   * was. Live events and the local write ingests ("write:…") have an id of
   * their own. Crawl and snapshot ids can repeat across distinct changes,
   * so those rely on the last observed metadata instead.
   */
  private frameDiscriminator(id: unknown): string | undefined {
    if (typeof id !== "string" || !id) return undefined;
    return /^(?:import|sync|index|restore|reconcile):/.test(id) ? undefined : id;
  }

  sessionContext(sessionID: string): { casfId: string; workspace?: string } | undefined {
    return this.sessions.get(sessionID);
  }

  /** Canonical JSON fingerprint of the session's current known plan, if any. */
  currentPlanFingerprint(sessionID: string): string | undefined {
    const s = this.sessions.get(sessionID);
    if (s?.planFingerprint !== undefined) return s.planFingerprint;
    const prior = this.opts.lastPlan?.(`opencode:${sessionID}`);
    return prior ? JSON.stringify(normalizeTodoEntries(prior.entries)) : undefined;
  }

  interactionEvent(
    sessionID: string,
    kind: EventInput["type"],
    data: unknown,
    id: string,
  ): EventInput | undefined {
    const s = this.sessions.get(sessionID);
    return s ? this.ev(s, kind, data, id) : undefined;
  }

  /**
   * Reconcile what this generation believes against what the backend says.
   *
   * Everything else here infers `busy` from the event stream, which is right
   * most of the time and has one failure mode: a frame that never arrives
   * leaves the inference wrong forever. The store's projection is durable and
   * this ledger is not, so a restart or a fresh connect can start believing a
   * session is running while the backend finished it long ago — and no future
   * event is guaranteed to mention that session again.
   *
   * Called once when a connection opens. Not polled: the cost is a single
   * request, and a session that drifts while the stream is healthy has an event
   * to say so. This is the correction for the gap between connections, which is
   * exactly where the information was lost.
   *
   * Only `idle` is acted on. A `busy` in this answer is not evidence the run is
   * live — the same rule the stream handler follows — and announcing it would
   * put a running dot on a session whose frames are simply late.
   *
   * `stillRunning` is how the store's projection gets a say. Without it this
   * correction could only see the sessions this generation had watched go busy,
   * and the case it exists for — a run cut off by closing the app — is exactly
   * the one where this generation watched nothing. Measured: a session busy at
   * the end of one generation, idle at the start of the next, stayed busy in
   * the projection forever, because the correction skipped it as unknown.
   */
  reconcileIdle(
    idleSessionIDs: Iterable<string>,
    stillRunning?: (casfId: string) => { running: boolean; seq: number; ts?: string } | undefined,
    expectedSeq?: Record<string, number>,
  ): EventInput[] {
    return reconcileIdleSessions(this.sessions, idleSessionIDs, stillRunning, expectedSeq, (s, out) => {
      this.closeOpenMessages(s, out, "reconcile");
    }, (s) => this.retireStreaming(s));
  }

  /**
   * Current OpenCode stages a revert on its own event, not on `session.updated`.
   * The boundary is the same fact either way: this message and everything after
   * it is withdrawn until the reader restores it.
   */
  protected revertBoundary(evt: Event): EventInput[] | undefined {
    const type = evt.type as string;
    const staged = type === "session.next.revert.staged" || type === "session.revert.staged";
    const cleared = type === "session.next.revert.cleared" || type === "session.revert.cleared";
    if (!staged && !cleared) return undefined;
    const props =
      "properties" in evt && evt.properties && typeof evt.properties === "object"
        ? (evt.properties as { sessionID?: unknown; revert?: { messageID?: unknown } })
        : undefined;
    const sessionID = typeof props?.sessionID === "string" ? props.sessionID : undefined;
    if (!sessionID) return [];
    const messageID = typeof props?.revert?.messageID === "string" ? props.revert.messageID : undefined;
    if (staged && !messageID) return [];
    const { s, out } = this.ensureSession(sessionID);
    // Hydrate persisted title, workspace, archive flag and revert boundary
    // before building the synthetic SessionInfo so a live revert frame right
    // after reconnect does not clobber them or drop a revert clear.
    this.seedMeta(s);
    const meta = this.syncMeta(
      s,
      {
        title: s.title,
        directory: s.workspace,
        time: s.archived ? { archived: s.updated ?? Date.now() } : undefined,
        ...(messageID ? { revert: { messageID } } : {}),
      },
      "updated",
      this.frameDiscriminator(evt.id),
    );
    if (meta) out.push(meta);
    return out;
  }

  /**
   * OpenCode deletes the boundary message and everything after it when the
   * next prompt is accepted, one `message.removed` per message. The id is
   * the user turn or the assistant reply.
   *
   * The same frame is what a cancelled inbox item becomes: a message the
   * agent never reached, taken back. Its state goes with it, so a frame that
   * was already on its way — a delivery, a late part — cannot put it back.
   */
  /**
   * OpenCode v2 emits dedicated compaction lifecycle frames rather than writing
   * `session.time.compacting` or a legacy summary assistant message.
   */
  protected compactionLifecycle(evt: Event): EventInput[] | undefined {
    const type = evt.type as string;
    if (
      type !== "session.compaction.started" &&
      type !== "session.compaction.ended" &&
      type !== "session.compaction.failed"
    ) {
      return undefined;
    }
    const props =
      "properties" in evt && evt.properties && typeof evt.properties === "object"
        ? (evt.properties as { sessionID?: unknown; messageID?: unknown; reason?: unknown; time?: unknown })
        : undefined;
    const sessionID = typeof props?.sessionID === "string" ? props.sessionID : undefined;
    if (!sessionID) return [];
    const ts = typeof props?.time === "number" && Number.isFinite(props.time) && props.time > 0
      ? props.time
      : Date.now();
    const { s, out } = this.ensureSession(sessionID, ts);
    if (type === "session.compaction.started") {
      this.syncCompacting(s, out, { time: { compacting: ts, updated: ts } });
      return out;
    }
    if (type === "session.compaction.ended") {
      const messageId =
        typeof props?.messageID === "string" && props.messageID
          ? props.messageID
          : evt.id || `compaction:${ts}`;
      out.push(
        this.ev(
          s,
          "session.compacted",
          { message_id: messageId, auto: props?.reason === "auto" },
          `opencode:${messageId}:compaction`,
          sourceTime(ts),
        ),
      );
      this.syncCompacting(s, out, { time: { updated: ts } });
      return out;
    }
    this.syncCompacting(s, out, { time: { updated: ts } });
    return out;
  }

  protected messageRemoved(evt: Event): EventInput[] | undefined {
    if ((evt.type as string) !== "message.removed") return undefined;
    const props =
      "properties" in evt && evt.properties && typeof evt.properties === "object"
        ? (evt.properties as { sessionID?: unknown; messageID?: unknown })
        : undefined;
    const sessionID = typeof props?.sessionID === "string" ? props.sessionID : undefined;
    const messageID = typeof props?.messageID === "string" ? props.messageID : undefined;
    if (!sessionID || !messageID) return [];
    const { s, out } = this.ensureSession(sessionID);
    this.held.delete(messageID);
    s.messages.delete(messageID);
    s.pendingUserMsgs.delete(messageID);
    s.liveMsgs?.delete(messageID);
    s.resolvedUsers?.delete(messageID);
    out.push(
      this.ev(
        s,
        "message.removed",
        { message_id: messageID },
        `opencode:${messageID}:message.removed`,
      ),
    );
    return out;
  }

  handle(evt: Event): EventInput[] {
    const out: EventInput[] = [];
    /**
     * One frame, once. The same event travels on the global bus and the
     * project bus and they do not keep step: a re-delivered user
     * `message.updated` landing after the turn's idle re-asserts busy and a
     * finished session reads running forever — exactly what a re-delivered
     * idle did to the session's latch before, and what reconnect replay via
     * Last-Event-ID would do to both. `type:` is in the key because OpenCode
     * reuses an envelope id for its `sync` marker; `import:` frames are
     * exempt because a re-import means the data changed.
     */
    // The index and sync ids describe a session or transcript revision,
    // both of which can stay fixed while the archive flag changes.
    const crawl = evt.type === "session.updated" && /^(?:index|sync):/.test(evt.id);
    if (evt.id && !evt.id.startsWith("import:") && !crawl) {
      const key = `${evt.type}:${evt.id}`;
      if (this.seenIds.has(key)) return out;
      this.seenIds.add(key);
      if (this.seenIds.size > 8192) {
        this.seenIds.delete(this.seenIds.keys().next().value!);
      }
    }
    const props = "properties" in evt ? evt.properties : undefined;
    const sessionID =
      props && "sessionID" in props ? (props.sessionID as string) : undefined;

    const boundary = this.revertBoundary(evt);
    if (boundary) return boundary;
    const compaction = this.compactionLifecycle(evt);
    if (compaction) return compaction;
    const removed = this.messageRemoved(evt);
    if (removed) return removed;

    switch (evt.type) {
      case "session.created": {
        const p = evt.properties;
        // A message can arrive before session.created. That first event already
        // stored session.started under a stable id, so a second started event
        // cannot replace its workspace. Publish the real directory as an update.
        const already = this.sessions.get(p.sessionID)?.started === true;
        // Seeded before ensureSession so that a session we only knew through a
        // message can already be re-stamped by it; after, the clock this event
        // carries would arrive too late for the check that wants it.
        const known = this.sessions.get(p.sessionID);
        if (known) known.updated = p.info.time?.updated ?? p.info.time?.created ?? known.updated;
        const { s, out: pre } = this.ensureSession(
          p.sessionID,
          p.info.time?.updated ?? p.info.time?.created,
        );
        out.push(...pre);
        s.updated = p.info.time?.updated ?? p.info.time?.created ?? s.updated;
        if (!already) {
          const i = out.findIndex((e) => e.type === "session.started");
          const started = this.ev(
            s,
            "session.started",
            {
              workspace: p.info.directory,
              title: p.info.title,
              parent_session_id: p.info.parentID ? `opencode:${p.info.parentID}` : undefined,
            },
            `opencode:${p.sessionID}:session.started`,
            sourceTime(s.updated),
          );
          if (i >= 0) out[i] = started;
          else out.push(started);
        }
        this.syncCompacting(s, out, p.info);
        const meta = this.syncMeta(s, p.info, already ? "updated" : "created", this.frameDiscriminator(evt.id));
        if (meta) out.push(meta);
        return out;
      }
      case "session.updated": {
        const p = evt.properties;
        // The metadata crawl that indexes a session carries its clock, so the
        // started event is written with the session's own time the first time
        // we see it. Without that, the row's newest event would be the
        // moment we read the session, and the session would read as freshly
        // active on every start.
        const { s, out: pre } = this.ensureSession(
          p.sessionID,
          p.info.time?.updated ?? p.info.time?.created,
        );
        out.push(...pre);
        this.syncCompacting(s, out, p.info);
        const meta = this.syncMeta(s, p.info, "updated", this.frameDiscriminator(evt.id));
        if (meta) out.push(meta);
        return out;
      }
      case "session.error": {
        const diagnostic = sessionDiagnostic(evt.properties.error);
        if (!sessionID) {
          // Skill and plugin failures carry no session — nothing to hang the
          // diagnostic on. Dropping it silently made a broken skill invisible;
          // the log is where a session-less fault can still be found.
          console.error("opencode session error:", diagnostic);
          return out;
        }
        const { s, out: pre } = this.ensureSession(sessionID);
        out.push(...pre);
        if (!evt.id.startsWith("import:")) {
          // Always log session-scoped errors — including aborted diagnostics
          // that map to a silent "stopped" state on screen — so service.log
          // reveals why a turn stopped unexpectedly.
          console.warn("opencode session.error:", {
            sessionID,
            workspace: s.workspace,
            aborted: abortedDiagnostic(diagnostic),
            ...diagnostic,
          });
        }
        this.noteSessionError(s, out, evt.properties.error, `opencode:${sessionID}:error:${evt.id}`);
        return out;
      }
      case "session.deleted": {
        const p = evt.properties;
        const { s, out: pre } = this.ensureSession(p.sessionID);
        out.push(...pre);
        for (const [msgID, held] of this.held) if (held.s === s) this.held.delete(msgID);
        s.messages.clear();
        s.liveMsgs?.clear();
        s.pendingUserMsgs.clear();
        out.push(
          this.ev(
            s,
            "session.deleted",
            {},
            `opencode:${p.sessionID}:session.deleted`,
            sourceTime(p.info?.time?.updated),
          ),
        );
        return out;
      }
      case "message.updated": {
        if (!sessionID) return out;
        const { s, out: pre } = this.ensureSession(sessionID);
        out.push(...pre);
        return this.messageUpdated(evt, s, out);
      }
      case "message.part.updated": {
        if (!sessionID) return out;
        const { s, out: pre } = this.ensureSession(sessionID);
        out.push(...pre);
        return this.messagePartUpdated(evt, s, out);
      }
      case "message.part.delta": {
        return this.messagePartDelta(evt, out);
      }
      case "session.idle":
      case "session.status": {
        if (!sessionID) return out;
        const { s, out: pre } = this.ensureSession(sessionID);
        out.push(...pre);
        return this.statusEvent(evt, s, out);
      }
      case "session.next.agent.switched": {
        // The backend switched the agent for the whole conversation. The
        // session carries it from here on, so a client that missed the switch
        // would keep sending the agent it remembered — and the next prompt
        // would switch it back.
        const p = evt.properties as { agent?: string };
        if (!sessionID || !p.agent) return out;
        const { s, out: pre } = this.ensureSession(sessionID);
        out.push(...pre);
        out.push(this.ev(s, "session.agent", { agent: p.agent }, `opencode:${evt.id}:session.agent`));
        return out;
      }
      case "question.asked": {
        const p = evt.properties;
        const { s, out: pre } = this.ensureSession(p.sessionID);
        out.push(...pre);
        this.noteWork(s, out, `q:${p.id}`);
        (s.awaiting ??= new Set()).add(p.id);
        out.push(
          this.ev(
            s,
            "question.asked",
            questionRequest(p),
            `opencode:${p.id}:question.asked`,
          ),
        );
        return out;
      }
      case "question.replied": {
        const p = evt.properties;
        const { s, out: pre } = this.ensureSession(p.sessionID);
        out.push(...pre);
        s.awaiting?.delete(p.requestID);
        out.push(
          this.ev(
            s,
            "question.resolved",
            { request_id: p.requestID, decision: "reply", answers: p.answers },
            `opencode:${p.requestID}:question.resolved`,
          ),
        );
        return out;
      }
      case "question.rejected": {
        const p = evt.properties;
        const { s, out: pre } = this.ensureSession(p.sessionID);
        out.push(...pre);
        s.awaiting?.delete(p.requestID);
        out.push(
          this.ev(
            s,
            "question.resolved",
            { request_id: p.requestID, decision: "reject" },
            `opencode:${p.requestID}:question.resolved`,
          ),
        );
        return out;
      }
      case "permission.asked": {
        const p = evt.properties;
        const { s, out: pre } = this.ensureSession(p.sessionID);
        out.push(...pre);
        this.noteWork(s, out, `perm:${p.id}`);
        (s.awaiting ??= new Set()).add(p.id);
        out.push(
          this.ev(
            s,
            "permission.requested",
            permissionRequest(p),
            `opencode:${p.id}:permission.requested`,
          ),
        );
        return out;
      }
      case "permission.replied": {
        const p = evt.properties;
        const { s, out: pre } = this.ensureSession(p.sessionID);
        out.push(...pre);
        s.awaiting?.delete(p.requestID);
        out.push(
          this.ev(
            s,
            "permission.resolved",
            {
              request_id: p.requestID,
              decision: p.reply === "reject" ? "deny" : "allow",
              by: "user",
              scope: p.reply === "always" ? "always" : "once",
            },
            `opencode:${p.requestID}:permission.resolved`,
          ),
        );
        return out;
      }
      case "todo.updated": {
        if (!sessionID) return out;
        const { s, out: pre } = this.ensureSession(sessionID);
        out.push(...pre);
        const entries = normalizeTodoEntries(evt.properties.todos);
        // Seed from the durable store on first sight in this generation so:
        // 1) an unchanged table reuses the stored id and dedups cleanly, and
        // 2) a changed table (even returning to an earlier shape like `[]`)
        //    advances strictly past the stored counter and never collides with
        //    an older event id after a restart.
        if (s.planFingerprint === undefined) {
          const prior = this.opts.lastPlan?.(s.casfId);
          if (prior) {
            s.planFingerprint = JSON.stringify(normalizeTodoEntries(prior.entries));
            s.planLastId = prior.id;
            const match = /:plan:(\d+):/.exec(prior.id);
            s.planSeq = match ? Number(match[1]) : 1;
          }
        }
        const fingerprint = JSON.stringify(entries);
        if (s.planFingerprint !== fingerprint) {
          s.planFingerprint = fingerprint;
          s.planSeq = (s.planSeq ?? 0) + 1;
          s.planLastId = `opencode:${sessionID}:plan:${s.planSeq}:${Bun.hash(fingerprint).toString(36)}`;
        }
        const id =
          s.planLastId ??
          `opencode:${sessionID}:plan:${s.planSeq ?? 0}:${Bun.hash(fingerprint).toString(36)}`;
        out.push(this.ev(s, "plan.updated", { entries }, id));
        return out;
      }
      default:
        return out;
    }
  }
}
