import type { FilePartInput, TextPartInput } from "@opencode-ai/sdk/v2";
import type { EventInput, EventType } from "@agent-strata/schema";
import type { Store, AppendOptions } from "@agent-strata/store";

export interface Sink {
  append(events: EventInput[], opts?: AppendOptions): unknown;
  /** live-only state such as a message still being written; never stored */
  publish?(events: EventInput[]): void;
  replaceSession?(
    sessionId: string,
    events: EventInput[],
    opts: { replaceTypes: EventType[]; mapper?: string },
  ): unknown;
  /** record which mapping wrote a session strata watched from its creation */
  markMapped?(sessionId: string, mapper: string): void;
  /**
   * The transcript revision the sink last recorded for a session, absent
   * until one is marked. Lets a sync skip re-reading a transcript the store
   * already holds, across restarts where memory would have forgotten it.
   */
  sessionRevision?(sessionId: string): number | null;
  markRevision?(sessionId: string, rev: number): void;
  /**
   * Whether this session's log already holds the message.
   *
   * A tail import may append only when its oldest message is here. The id is
   * the backend's message id, and `sessionId` is the store's (`opencode:…`).
   */
  hasMessage?(sessionId: string, messageId: string): boolean;
  /**
   * The turn a stored message belongs to, when the tail page no longer
   * contains the user message that opened it.
   */
  messageTurn?(sessionId: string, messageId: string): string | null;
  /**
   * What the store's projection still says about a session's run.
   *
   * A correction at connect time has to act on sessions this connection never
   * watched, so it cannot answer that question from its own memory. The store
   * can, and it is the only thing that survives a restart — which is exactly
   * when a run cut off mid-write leaves its `busy` behind. Like the rest of
   * this interface it is asked under the store's id — `opencode:ses_…`, not
   * the backend's bare `ses_…`.
   */
  sessionRunning?(sessionId: string): { running: boolean; seq: number; ts?: string };
  /**
   * Every session the projection still calls running, with its workspace.
   *
   * The same question asked of the whole store at once. A correction at
   * connect time acts on sessions this process never watched — that is the
   * shape of the failure — and asking one at a time meant a query per stored
   * session before the check could start. `workspace` rides along so the
   * caller can make sure the backend instance it asks is the right one.
   */
  runningSessions?(): {
    session_id: string;
    /** the adapter that wrote it; this one only corrects its own */
    backend: string;
    seq: number;
    ts?: string;
    workspace?: string;
    origin?: string;
  }[];
  /**
   * Keep an attachment's bytes somewhere the reader can fetch them later.
   *
   * A tool result carrying a screenshot larger than the inline cap cannot put
   * the picture in the event: every reader of the transcript would pay to load
   * it, and the event would be megabytes. It used to drop the bytes and keep
   * the filename, which left nothing to look at. This hands them to the sink
   * instead and returns the id the block refers to.
   *
   * Returns undefined when the sink has nowhere to put them; the block then
   * degrades exactly as it did before.
   */
  spillAttachment?(mime: string, base64: string): string | undefined;
  /**
   * The events already stored for a session. A rebuild uses them to keep a
   * user turn the live bus held and the backend's record does not have yet.
   */
  readEvents?(sessionId: string): EventInput[];
  lastSessionUpdate?: Store["lastSessionUpdate"];
  /**
   * The latest stored `plan.updated` event for a session, so a restarted
   * mapper generation advances past prior plan counters instead of colliding.
   */
  lastPlan?(sessionId: string): { id: string; entries: { content: string; status: string }[] } | null;
}

/** What the caller knows about a session before this adapter re-reads it. */
export interface OpencodeSyncGuard {
  /** its stored events were written by an older mapping, so rebuild rather than append */
  stale?: (casfId: string) => boolean;
  /** another channel is driving it now; it is left to that channel untouched */
  taken?: (casfId: string) => boolean;
  /** this server just answered for it, so it owns the session */
  claimed?: (casfId: string) => void;
  /**
   * The live local sessions this driver owns (native id + the workspace they
   * were stored under). Sync diffs it against what the crawl found: a session
   * deleted while nobody was listening arrives as silence, so each miss gets
   * one direct lookup before it is believed gone.
   */
  local?: () => { id: string; directory?: string }[];
  /** a local session the reconcile pass confirmed the upstream deleted */
  reconciled?: (casfId: string) => void;
  /** whether the store already holds the session, deleted ones included */
  known?: (casfId: string) => boolean;
  /**
   * The sync is about to write something the reader will see change: a
   * session the store does not hold, a transcript the live stream did not
   * carry, or a rebuild. A crawl that only confirms what the store already
   * says never calls it. May be called more than once.
   */
  importing?: () => void;
  /** sessions read so far / sessions found; fires once discovery knows the total */
  progress?(done: number, total: number): void;
}

/** A piece of a prompt as OpenCode's prompt endpoint takes it. */
export type OpencodePromptPart = TextPartInput | FilePartInput;

export type OnAsk = (
  req: Extract<EventInput, { type: "permission.requested" }>,
) => Promise<{ decision: "allow" | "deny"; scope?: "once" | "always"; external?: boolean }>;

export type OnQuestion = (
  req: Extract<EventInput, { type: "question.asked" }>,
) => Promise<{ decision: "reply" | "reject"; answers?: string[][]; external?: boolean }>;
