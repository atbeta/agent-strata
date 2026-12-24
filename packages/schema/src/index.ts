import { z } from "zod";
import { monotonicFactory } from "ulid";

const ulid = monotonicFactory();

export const ContentBlock = z.union([
  z.object({
    type: z.literal("text"),
    text: z.string(),
    // Unix milliseconds, only when the backend reported a real clock.
    started_ms: z.number().optional(),
    ended_ms: z.number().optional(),
  }),
  z.object({
    type: z.literal("thinking"),
    text: z.string(),
    // Unix milliseconds, only when the backend reported a real clock.
    started_ms: z.number().optional(),
    ended_ms: z.number().optional(),
  }),
  z
    .object({
      type: z.literal("image"),
      mime: z.string(),
      data: z.string().optional(),
      uri: z.string().optional(),
    })
    .refine((b) => (b.data === undefined) !== (b.uri === undefined), {
      message: "exactly one of data/uri required",
    }),
  z.object({
    type: z.literal("file_ref"),
    path: z.string(),
    range: z.object({ start: z.number(), end: z.number() }).optional(),
    /**
     * What the file is, when the backend said.
     *
     * A file that arrived as an attachment has no workspace path to imply its
     * type, so without this the transcript can only show a bare name — and an
     * attached `.pdf` would look exactly like an `@` mention of a text file.
     * Optional because a mention of a workspace file has no mime to report.
     */
    mime: z.string().optional(),
    /**
     * Where the bytes went, when they were too big to inline.
     *
     * An attachment past the inline cap keeps a reference instead of its data,
     * so the transcript can still offer it: the desktop asks the service for
     * this id and gets the bytes back. Without it the only trace of a
     * screenshot was its filename, and there was no way to see the picture.
     */
    attachment: z.string().optional(),
  }),
  /**
   * A subagent task statement, as a user message's `subtask` part carries it.
   * The prompt is the message's real payload for a subagent session — without
   * the block the turn echoes nothing at all.
   */
  z.object({
    type: z.literal("subtask"),
    prompt: z.string(),
    description: z.string().optional(),
    agent: z.string().optional(),
  }),
]);
export type ContentBlock = z.infer<typeof ContentBlock>;

export const Usage = z.object({
  input: z.number().int().min(0),
  output: z.number().int().min(0),
  reasoning: z.number().int().min(0).optional(),
  cache_read: z.number().int().min(0).optional(),
  cache_write: z.number().int().min(0).optional(),
});
export type Usage = z.infer<typeof Usage>;

/**
 * One model call inside an assistant message. A turn's message may run several
 * — plan, call a tool, call again — and the backend prices each separately.
 * Detail, never a contribution to totals: the message-level `usage`/`cost_usd`
 * already carry the sum, and counting steps again would report every dollar
 * twice.
 */
export const AssistantStep = z.object({
  reason: z.string(),
  usage: Usage,
  cost_usd: z.number().min(0),
});
export type AssistantStep = z.infer<typeof AssistantStep>;

const Source = z.object({
  backend: z.string(),
  agent: z.string().optional(),
  native_id: z.string().optional(),
});

const EnvelopeBase = z.object({
  id: z.string(),
  session_id: z.string(),
  seq: z.number().int().min(1),
  ts: z.string().datetime({ offset: true }),
  source: Source,
});

export const SessionDiagnostic = z.object({
  message: z.string(),
  name: z.string().optional(),
  statusCode: z.number().int().optional(),
  isRetryable: z.boolean().optional(),
  retries: z.number().int().min(0).optional(),
  ref: z.string().optional(),
  providerID: z.string().optional(),
});
export type SessionDiagnostic = z.infer<typeof SessionDiagnostic>;

export const RetryAction = z.object({
  reason: z.string().optional(),
  provider: z.string().optional(),
  title: z.string().optional(),
  message: z.string().optional(),
  label: z.string().optional(),
  link: z.string().optional(),
});
export type RetryAction = z.infer<typeof RetryAction>;

export const SessionRetry = z.object({
  attempt: z.number().int().min(0),
  message: z.string(),
  next: z.number().optional(),
  error: SessionDiagnostic.optional(),
  action: RetryAction.optional(),
});
export type SessionRetry = z.infer<typeof SessionRetry>;

const data = {
  "session.started": z.object({
    workspace: z.string(),
    title: z.string().optional(),
    model: z.string().optional(),
    parent_session_id: z.string().optional(),
    fork_point: z.object({ event_id: z.string() }).optional(),
  }),
  "session.ended": z.object({
    reason: z.enum(["completed", "cancelled", "error"]),
    error: z.string().optional(),
  }),
  "session.status": z.object({
    state: z.enum(["busy", "idle", "retry", "compacting"]),
    retry: SessionRetry.optional(),
  }),
  // null clears the previous failure; omitted response bodies and headers never enter CASF.
  "session.error": z.object({
    error: SessionDiagnostic.nullable(),
  }),
  // later snapshot of title / directory / archive. Omitted fields stay as they were.
  "session.updated": z.object({
    title: z.string().optional(),
    workspace: z.string().optional(),
    archived: z.boolean().optional(),
    parent_session_id: z.string().optional(),
    // null clears a boundary; omitting the field leaves the previous one
    revert: z.object({ turn_id: z.string().min(1) }).nullable().optional(),
  }),
  "session.deleted": z.object({}),
  // The agent the session is using. The backend switches it for the whole
  // conversation, so a client that missed the switch would send the agent it
  // remembered and the backend would switch it back.
  "session.agent": z.object({
    agent: z.string().min(1),
  }),
  // null clears. Kept out of adapter rebuilds: the backend has no copy of it.
  "session.goal": z.object({
    text: z.string().min(1).nullable(),
    // Present only when the model reported this goal met. A later goal event
    // that omits it is a fresh start, so the flag does not linger.
    met: z.boolean().optional(),
    // Present when the reader paused this goal. Omitting it starts again,
    // the same way omitting `met` does.
    paused: z.boolean().optional(),
    // Present when the model reported itself blocked or the run behind it
    // failed. Omitting it resumes, the same way omitting `met` does.
    blocked: z.boolean().optional(),
    reason: z.string().optional(),
    // Written only together with `paused`: the hold came from an abort, so a
    // reader message lifts it where an explicit pause does not.
    interrupted: z.boolean().optional(),
    // Fingerprint of the last finished assistant reply when this goal was
    // written. A rebuild re-inserts that reply with a new seq, and this key
    // (message id, or turn/text when no id) proves it is still the old one.
    after_msg: z.string().optional(),
  }),
  "session.compacted": z.object({
    message_id: z.string().min(1),
    auto: z.boolean().optional(),
    /** set when the trigger was a context-overflow error, not a size threshold */
    overflow: z.boolean().optional(),
  }),
  // Collections that arrive over the wire have a ceiling: an unbounded
  // array turns a malformed event into an out-of-memory before a handler runs.
  "turn.user": z.object({
    turn_id: z.string(),
    content: z.array(ContentBlock).max(10_000),
    /**
     * The live bus showed this turn before the backend's own record had it.
     * A rebuild keeps the row until that record includes the same turn id.
     * A turn the backend has since dropped — a revert — is not marked, and
     * the rebuild still removes it.
     */
    held: z.boolean().optional(),
  }),
  "turn.assistant": z.object({
    turn_id: z.string(),
    content: z.array(ContentBlock).max(10_000),
    // backend message id — lets a later snapshot replace an earlier partial
    // one for the same message instead of appending a duplicate
    msg_id: z.string().optional(),
    // still streaming: a later snapshot (or the final completed event)
    // supersedes this content
    partial: z.boolean().optional(),
    model: z.string().optional(),
    agent: z.string().optional(),
    variant: z.string().optional(),
    usage: Usage.optional(),
    cost_usd: z.number().min(0).optional(),
    latency_ms: z.number().int().min(0).optional(),
    stop_reason: z.string().optional(),
    /** why this message has nothing to show, when the backend reported a failure */
    error: z.string().optional(),
    /** this message IS the compaction summary, not a reply — label it, don't hide it */
    summary: z.boolean().optional(),
    /** each model call the message ran, in order — diagnostics, not extra turns */
    steps: z.array(AssistantStep).max(10_000).optional(),
    /** the answer in the schema the caller asked for, when the format was json_schema */
    structured: z.unknown().optional(),
  }),
  // The backend deleted this message. Earlier transcript events stay in the
  // log; the view drops the turn or the reply this id names.
  "message.removed": z.object({
    message_id: z.string().min(1),
  }),
  "tool.call": z.object({
    turn_id: z.string(),
    call_id: z.string(),
    tool: z.string(),
    input: z.record(z.unknown()),
    // Position of the call among the ones the assistant declared, starting at
    // 0. Backends that run calls concurrently may start them in a different
    // order than they were declared; this lets a reader put them back the way
    // the model wrote them. Absent means "trust the event order".
    order: z.number().int().min(0).optional(),
    /**
     * The assistant message the call belongs to. A turn can hold several, and
     * `order` only counts within one of them — so without this there is no way
     * to place a call next to the words that led to it, and the transcript can
     * only put every call after every reply.
     */
    msg_id: z.string().optional(),
    child_session_id: z.string().min(1).optional(),
    /**
     * The plugin the tool came from, when one owns it.
     *
     * The tool name is a string (`dev_start`), and the prefix is a
     * convention the UI can read; this field is the authority. Old logs have
     * neither, and a name without a prefix simply has no plugin.
     */
    plugin_id: z.string().optional(),
  }),
  "tool.result": z.object({
    call_id: z.string(),
    status: z.enum(["ok", "error", "interrupted"]),
    output: z.string().optional(),
    /** what the tool produced besides text — screenshots, generated files, web finds */
    attachments: z.array(ContentBlock).max(1_000).optional(),
    latency_ms: z.number().int().min(0).optional(),
    child_session_id: z.string().min(1).optional(),
    /** Same as `tool.call.plugin_id`; kept so a result alone can be attributed. */
    plugin_id: z.string().optional(),
    /**
     * The tool calls a Code Mode script made, as the backend reported them
     * alongside its result.
     *
     * A Code Mode `execute` call is one tool call to the record: the work
     * inside it never surfaces as its own `tool.call`. Copied here so the
     * transcript can show what a script actually did (browser clicks,
     * searches) instead of only the script's final JSON.
     */
    subcalls: z
      .array(
        z.object({
          tool: z.string().min(1),
          status: z.string().optional(),
          input: z.record(z.unknown()).optional(),
        }),
      )
      .max(200)
      .optional(),
  }),
  /**
   * A plugin tool's own progress. Memory only — never stored.
   *
   * It is not in `EVENT_DATA_CLASS` because it never reaches the store; the
   * overlay carries it to whoever is watching, and a reader who joins late
   * simply sees the next one. That is also what keeps old logs parseable: no
   * new event type is ever written.
   */
  "tool.progress": z.object({
    call_id: z.string(),
    message: z.string().optional(),
    percent: z.number().min(0).max(100).optional(),
    data: z.unknown().optional(),
    plugin_id: z.string().optional(),
  }),
  "permission.requested": z.object({
    request_id: z.string(),
    call_id: z.string().optional(),
    tool: z.string(),
    input: z.record(z.unknown()),
    options: z.array(z.string()).max(1_000).optional(),
  }),
  "permission.resolved": z.object({
    request_id: z.string(),
    decision: z.enum(["allow", "deny"]),
    by: z.enum(["user", "policy", "auto"]),
    scope: z.enum(["once", "session", "always"]).optional(),
    rule_id: z.string().optional(),
    reason: z.string().optional(),
  }),
  "file.changed": z.object({
    path: z.string(),
    change: z.enum(["add", "modify", "delete"]),
    diff: z.string().optional(),
    /** the tool call that made the change, when one did */
    call_id: z.string().optional(),
    /** the diff is the whole file rather than a region of it */
    whole_file: z.boolean().optional(),
  }),
  "plan.updated": z.object({
    entries: z.array(
      z.object({
        content: z.string(),
        status: z.enum(["pending", "in_progress", "completed", "cancelled"]),
      }),
    ).max(10_000),
  }),
  "question.asked": z.object({
    request_id: z.string(),
    questions: z.array(
      z.object({
        question: z.string(),
        header: z.string(),
        options: z.array(z.object({ label: z.string(), description: z.string() })).max(1_000),
        multiple: z.boolean().optional(),
        custom: z.boolean().optional(),
      }),
    ).max(1_000),
  }),
  "question.resolved": z.object({
    request_id: z.string(),
    decision: z.enum(["reply", "reject"]),
    answers: z.array(z.array(z.string()).max(1_000)).max(1_000).optional(),
    // Absent means the reader answered. `auto` is a timeout fallback written
    // by the service itself, so the transcript does not read it as consent.
    by: z.enum(["user", "auto"]).optional(),
    reason: z.string().optional(),
  }),
} as const;

export const EVENT_TYPES = Object.keys(data) as [EventType, ...EventType[]];

const variants: z.ZodDiscriminatedUnionOption<"type">[] = Object.entries(data).map(
  ([type, d]) =>
    EnvelopeBase.extend({ type: z.literal(type), data: d }) as z.ZodDiscriminatedUnionOption<"type">,
);

export const Event = z.discriminatedUnion(
  "type",
  variants as [
    z.ZodDiscriminatedUnionOption<"type">,
    ...z.ZodDiscriminatedUnionOption<"type">[],
  ],
);

type DataMap = { [K in keyof typeof data]: z.infer<(typeof data)[K]> };
type Envelope = z.infer<typeof EnvelopeBase>;
export type Event = {
  [K in keyof DataMap]: Omit<Envelope, "type"> & { type: K; data: DataMap[K] };
}[keyof DataMap];
export type EventType = Event["type"];

/**
 * What the store can get back from a backend, and what it cannot.
 *
 * A session's transcript is a cache: the adapter can re-read the backend's own
 * record and rebuild it. Permissions, questions, status changes and goals only
 * exist because strata saw them, so deleting those loses information no import
 * can recreate. Every event type is classified here rather than in a list per
 * consumer, so the store, the maintenance screen and the adapters cannot drift
 * on which half a row belongs to.
 */
export const EVENT_DATA_CLASS: Record<EventType, "rebuildable" | "local"> = {
  "session.started": "rebuildable",
  "session.updated": "rebuildable",
  "session.compacted": "rebuildable",
  "turn.user": "rebuildable",
  "turn.assistant": "rebuildable",
  "message.removed": "rebuildable",
  "tool.call": "rebuildable",
  "tool.result": "rebuildable",
  "file.changed": "rebuildable",
  // Ended, deleted, status and goal are observations: the backend's session
  // record does not replay them, and a rebuilt transcript would be missing the
  // fact that a run stopped or a goal was set.
  "session.ended": "local",
  "session.deleted": "local",
  "session.status": "local",
  "session.error": "local",
  "session.goal": "local",
  "session.agent": "local",
  "plan.updated": "local",
  "permission.requested": "local",
  "permission.resolved": "local",
  "question.asked": "local",
  "question.resolved": "local",
  // Never written: it exists so the type has a row and the store's exhaustive
  // tables do not need a special case. `isEphemeralEvent` is the answer to
  // "does this go to disk", and it is false for every row marked here.
  "tool.progress": "local",
};

export const REBUILDABLE_EVENT_TYPES = (Object.keys(EVENT_DATA_CLASS) as EventType[]).filter(
  (type) => EVENT_DATA_CLASS[type] === "rebuildable",
);

export const LOCAL_ONLY_EVENT_TYPES = (Object.keys(EVENT_DATA_CLASS) as EventType[]).filter(
  (type) => EVENT_DATA_CLASS[type] === "local",
);

export function eventDataClass(type: EventType): "rebuildable" | "local" {
  return EVENT_DATA_CLASS[type];
}

type DistOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
export type EventInput = DistOmit<Event, "seq" | "id"> & { id?: string };

export const EventInput = z.discriminatedUnion(
  "type",
  variants.map(
    (v) =>
      z.object({
        id: z.string().optional(),
        session_id: z.string(),
        ts: z.string().datetime({ offset: true }).optional(),
        source: Source,
        type: v.shape.type as z.ZodTypeAny,
        data: v.shape.data as z.ZodTypeAny,
      }) as z.ZodDiscriminatedUnionOption<"type">,
  ) as [
    z.ZodDiscriminatedUnionOption<"type">,
    ...z.ZodDiscriminatedUnionOption<"type">[],
  ],
);

export function parseEvent(e: unknown): Event {
  return Event.parse(e) as Event;
}
export function safeParseEvent(e: unknown): z.SafeParseReturnType<unknown, Event> {
  return Event.safeParse(e) as z.SafeParseReturnType<unknown, Event>;
}
/**
 * An event, with an id and a clock.
 *
 * `clock: false` leaves the event without a timestamp at all. That is not the
 * same as a timestamp of "now": a caller with no source clock has nothing to
 * say about when the event happened, and a filled-in clock says it was now.
 * The store reads a clock on a re-sent event as the source's own — that is
 * how a corrected timestamp replaces the one it holds — so a filled-in clock
 * on an event that has no source clock would rewrite a stored timestamp with
 * the moment of the re-send. The write stamps one instead, where the row is
 * actually created.
 */
export function makeEvent(
  input: Omit<EventInput, "id" | "ts"> & { id?: string; ts?: string },
  options?: { clock?: boolean },
): EventInput {
  const parsed = EventInput.parse(input);
  const id = parsed.id ?? ulid();
  if (options?.clock === false) return { ...parsed, id } as EventInput;
  return { ...parsed, id, ts: parsed.ts ?? new Date().toISOString() } as EventInput;
}

/** A mid-generation snapshot: shown while it lasts, superseded by the completed message, never stored. */
export function isStreamingSnapshot(e: { type: string; data: unknown }): boolean {
  return e.type === "turn.assistant" && (e.data as { partial?: unknown }).partial === true;
}

/**
 * Events that live only until the next one arrives.
 *
 * Not a classification the store acts on — it never sees these, because every
 * writer filters them first. It is the one function a new writer should call
 * so "this one is not an event log entry" is stated once instead of being
 * remembered in four places.
 */
export function isEphemeralEvent(e: { type: string }): boolean {
  return e.type === "tool.progress" || isStreamingSnapshot(e as { type: string; data: unknown });
}

/**
 * The agent that holds a session, plus the id it has there — the same key from
 * every channel. An ACP agent names itself in `agent`; a backend that is itself
 * the agent only has `backend`. `opencode acp` over stdio and `opencode serve`
 * over HTTP therefore agree on one session, which is what lets the layer treat
 * them as one instead of importing it twice.
 */
export function sessionIdentity(source: {
  backend: string;
  agent?: string;
  native_id?: string;
}): string | undefined {
  const native = source.native_id;
  if (!native) return undefined;
  return `${source.agent ?? source.backend}:${native}`;
}

export const DEFAULT_SECRET_PATTERNS: RegExp[] = [
  /AKIA[0-9A-Z]{16}/g,
  /sk-[A-Za-z0-9_-]{20,}/g,
  /ghp_[A-Za-z0-9]{36}/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /Bearer\s+[A-Za-z0-9._~+/-]+=*/g,
];

export interface RedactRules {
  paths?: string[];
  patterns?: RegExp[];
}

const REDACTED = "[redacted]";

export function redact(event: Event, rules: RedactRules): Event {
  const clone = structuredClone(event);
  const dataObj = clone.data as Record<string, unknown>;

  for (const path of rules.paths ?? []) {
    const segs = path.split(".");
    const walk = (node: unknown, i: number): void => {
      if (node === null || typeof node !== "object") return;
      const seg = segs[i]!;
      const entries =
        seg === "*"
          ? Object.values(node)
          : [((node as Record<string, unknown>)[seg])];
      for (const next of entries) {
        if (i === segs.length - 1) {
          if (seg === "*") {
            for (const k of Object.keys(node as object)) {
              (node as Record<string, unknown>)[k] = REDACTED;
            }
          } else if (seg in (node as Record<string, unknown>)) {
            (node as Record<string, unknown>)[seg] = REDACTED;
          }
        } else {
          walk(next, i + 1);
        }
      }
    };
    walk(dataObj, 0);
  }

  const pats = (rules.patterns ?? []).map(
    (p) => new RegExp(p.source, p.flags.includes("g") ? p.flags : p.flags + "g"),
  );
  const scrub = (node: unknown): void => {
    if (typeof node === "string") return;
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) {
        if (typeof node[i] === "string") {
          for (const p of pats) node[i] = (node[i] as string).replace(p, REDACTED);
        } else scrub(node[i]);
      }
    } else if (node !== null && typeof node === "object") {
      for (const [k, v] of Object.entries(node)) {
        if (typeof v === "string") {
          let s = v;
          for (const p of pats) s = s.replace(p, REDACTED);
          (node as Record<string, unknown>)[k] = s;
        } else scrub(v);
      }
    }
  };
  if (pats.length) scrub(dataObj);
  return clone;
}
