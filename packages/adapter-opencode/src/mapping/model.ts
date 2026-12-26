import type { Sink } from "../types";
import type { Part } from "@opencode-ai/sdk/v2";
import {
  REBUILDABLE_EVENT_TYPES,
  type AssistantStep,
  type ContentBlock,
  type EventInput,
  type EventType,
  type RetryAction,
  type SessionDiagnostic,
} from "@agent-strata/schema";

export const SHELL_PERMS = new Set(["bash", "pwsh", "powershell", "cmd", "shell"]);

// OpenCode clocks are unix milliseconds. Fixture and synthetic values below
// this are not real instants, so those events keep the ingest clock.
const REAL_INSTANT_MS = 1_000_000_000_000;

export function sourceTime(ms?: number): string | undefined {
  if (ms == null || !Number.isFinite(ms) || ms < REAL_INSTANT_MS) return undefined;
  return new Date(ms).toISOString();
}

/** A content part's clock, kept only when the stamps are real instants. */
export function contentTimes(time?: { start: number; end?: number }): {
  started_ms?: number;
  ended_ms?: number;
} {
  const started_ms =
    time != null && Number.isFinite(time.start) && time.start >= REAL_INSTANT_MS ? time.start : undefined;
  const ended_ms =
    time?.end != null && Number.isFinite(time.end) && time.end >= REAL_INSTANT_MS ? time.end : undefined;
  return {
    ...(started_ms !== undefined ? { started_ms } : {}),
    ...(ended_ms !== undefined ? { ended_ms } : {}),
  };
}

/** One shape for a path: separators unified, and a Windows drive path compared without case. */
export function pathKey(path: string): string {
  const p = path.replace(/\\/g, "/");
  return /^[A-Za-z]:\//.test(p) ? p.toLowerCase() : p;
}

/** The sentence a failed assistant message carries. OpenCode puts it on the message, not in a part. */
export function assistantFailure(error: unknown): string | undefined {
  if (!error || typeof error !== "object") return undefined;
  const data = (error as { data?: { message?: unknown } }).data;
  if (data && typeof data.message === "string" && data.message.trim()) return data.message;
  const name = (error as { name?: unknown }).name;
  return typeof name === "string" && name ? name : undefined;
}

export function textField(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/**
 * What a deliberate stop looks like on the wire: OpenCode reports the abort it
 * ran as a session error. It is not a failure — a run that ended on the
 * reader's word must not paint the session as crashed, so the diagnostic is
 * dropped while the session stills the same way a real error would.
 */
function abortMessage(message: string): boolean {
  const text = message.trim().toLowerCase();
  return text === "aborted" || text === "the operation was aborted" || text === "the operation was aborted.";
}

/**
 * A stop the reader asked for, as opposed to a provider failure that happens
 * to be named `AbortError`. OpenCode's own abort is `MessageAbortedError`.
 * A bare `AbortError` only counts when the message is the abort wording —
 * matching the name alone swallowed unrelated provider failures.
 */
export function abortedDiagnostic(d: SessionDiagnostic): boolean {
  if (d.name === "MessageAbortedError") return true;
  if (d.name === "AbortError") return abortMessage(d.message);
  if (d.name !== undefined) return false;
  return abortMessage(d.message);
}

/** Only diagnostics that are safe to persist and show. Provider payloads and metadata stay behind. */
export function sessionDiagnostic(error: unknown): SessionDiagnostic {
  const outer = error && typeof error === "object" ? (error as Record<string, unknown>) : {};
  const data = outer.data && typeof outer.data === "object" ? (outer.data as Record<string, unknown>) : {};
  const name = textField(outer.name);
  const message = textField(data.message) ?? name ?? "Unknown session error";
  const statusCode = typeof data.statusCode === "number" && Number.isInteger(data.statusCode) ? data.statusCode : undefined;
  const retries = typeof data.retries === "number" && Number.isInteger(data.retries) && data.retries >= 0 ? data.retries : undefined;
  return {
    message,
    ...(name ? { name } : {}),
    ...(statusCode !== undefined ? { statusCode } : {}),
    ...(typeof data.isRetryable === "boolean" ? { isRetryable: data.isRetryable } : {}),
    ...(retries !== undefined ? { retries } : {}),
    ...(textField(data.ref) ? { ref: textField(data.ref) } : {}),
    ...(textField(data.providerID) ? { providerID: textField(data.providerID) } : {}),
  };
}

export function recoveryAction(action: unknown): RetryAction | undefined {
  if (!action || typeof action !== "object") return undefined;
  const raw = action as Record<string, unknown>;
  const out: RetryAction = {
    ...(textField(raw.reason) ? { reason: textField(raw.reason) } : {}),
    ...(textField(raw.provider) ? { provider: textField(raw.provider) } : {}),
    ...(textField(raw.title) ? { title: textField(raw.title) } : {}),
    ...(textField(raw.message) ? { message: textField(raw.message) } : {}),
    ...(textField(raw.label) ? { label: textField(raw.label) } : {}),
    ...(textField(raw.link) ? { link: textField(raw.link) } : {}),
  };
  return Object.keys(out).length > 0 ? out : undefined;
}

// Deltas arrive per token; a reader needs about twenty frames a second.
export const STREAM_SNAPSHOT_MS = 50;

/** Bump when the mapping changes; stored sessions mapped by an older version are rebuilt. */
export const OPENCODE_MAPPER_VERSION = "opencode-18";

/** The event types an import reproduces from OpenCode's own record of a session. */
export const OPENCODE_REBUILT_TYPES: EventType[] = [...REBUILDABLE_EVENT_TYPES];

export type ToolPart = Extract<Part, { type: "tool" }>;

/**
 * Which family of frames wrote a part id.
 *
 * A v2 server can describe one block through more than one family: its own
 * `message.part.*` frames carry the block under the backend's part id, while
 * `session.text.*` / `session.reasoning.*` describe the same block by its
 * ordinal and get an id synthesised here. An import replays the stored record
 * under a third id. Each family keys the same block differently, so a message
 * that hears two of them holds that block twice.
 */
export type PartSource = "part" | "session" | "import";

/** A block that is its text: text and thinking, and nothing else. */
type TextBlock = Extract<ContentBlock, { type: "text" | "thinking" }>;

function mergeTextBlocks(a: TextBlock, b: TextBlock): TextBlock {
  const [long, short] = a.text.length >= b.text.length ? [a, b] : [b, a];
  return {
    ...long,
    ...(long.started_ms === undefined && short.started_ms !== undefined
      ? { started_ms: short.started_ms }
      : {}),
    ...(long.ended_ms === undefined && short.ended_ms !== undefined
      ? { ended_ms: short.ended_ms }
      : {}),
  };
}

/**
 * One block per logical part.
 *
 * Two text-bearing blocks of one type that came from different families and
 * stand in a prefix relation are the same block seen twice — one family
 * streams it while the other only brackets it, so the shorter is the longer
 * mid-write. They are paired by how well their texts agree, best match first,
 * and a family contributes at most one block to a group: a model that writes
 * the same words twice writes two parts, and two parts of one family are never
 * merged. Pairing by position within the type instead would mis-pair whenever
 * one family missed a part — a live bus that carries only the second of two
 * thoughts would pair it with the first, and the reader would see the same
 * words twice. A pair whose texts do not line up is left alone — a duplicate
 * that cannot be recognised costs a row, a sentence that disappears costs the
 * reader the answer.
 */
export function collapseRepeatedBlocks(
  entries: readonly { id: string; block: ContentBlock }[],
  sources?: Map<string, PartSource>,
): ContentBlock[] {
  const rows = entries.map(({ id, block }) => ({
    block,
    source: sources?.get(id) ?? ("part" as PartSource),
  }));
  const texts = rows
    .map((row, index) => ({ index, source: row.source, block: row.block }))
    .filter((row): row is { index: number; source: PartSource; block: TextBlock } =>
      row.block.type === "text" || row.block.type === "thinking",
    );
  const byIndex = new Map(texts.map((row) => [row.index, row]));

  /** Every text block starts in a group of its own; a pair joins two groups. */
  const group = new Map<number, number>();
  const members = new Map<number, number[]>();
  for (const row of texts) {
    group.set(row.index, row.index);
    members.set(row.index, [row.index]);
  }

  const pairs: { a: number; b: number; score: number; exact: boolean }[] = [];
  for (let i = 0; i < texts.length; i++) {
    for (let j = i + 1; j < texts.length; j++) {
      const a = texts[i]!;
      const b = texts[j]!;
      if (a.source === b.source || a.block.type !== b.block.type) continue;
      const [short, long] = a.block.text.length <= b.block.text.length ? [a, b] : [b, a];
      if (!long.block.text.startsWith(short.block.text)) continue;
      pairs.push({
        a: a.index,
        b: b.index,
        score: short.block.text.length,
        exact: short.block.text.length === long.block.text.length,
      });
    }
  }
  // The texts that agree most are the likeliest to be one block; an exact
  // match beats a longer prefix of something else.
  pairs.sort(
    (x, y) => y.score - x.score || Number(y.exact) - Number(x.exact) || x.a - y.a || x.b - y.b,
  );

  for (const pair of pairs) {
    const ga = group.get(pair.a)!;
    const gb = group.get(pair.b)!;
    if (ga === gb) continue;
    const inA = new Set(members.get(ga)!.map((index) => byIndex.get(index)!.source));
    const inB = new Set(members.get(gb)!.map((index) => byIndex.get(index)!.source));
    // One family describes a part once: two of its blocks are two parts.
    if ([...inA].some((source) => inB.has(source))) continue;
    const joined = members.get(ga)!;
    for (const index of members.get(gb)!) {
      joined.push(index);
      group.set(index, ga);
    }
    members.delete(gb);
  }

  /** A group whose texts do not all line up is left exactly as it was. */
  const merged = new Map<number, TextBlock>();
  for (const [id, list] of members) {
    if (list.length < 2) continue;
    const blocks = list.map((index) => byIndex.get(index)!.block);
    const longest = blocks.reduce((a, b) => (a.text.length >= b.text.length ? a : b));
    if (!blocks.every((block) => longest.text.startsWith(block.text))) continue;
    merged.set(id, blocks.reduce(mergeTextBlocks));
  }

  const done = new Set<number>();
  const out: ContentBlock[] = [];
  for (let index = 0; index < rows.length; index++) {
    const id = group.get(index);
    if (id === undefined || !merged.has(id)) {
      out.push(rows[index]!.block);
      continue;
    }
    if (done.has(id)) continue;
    done.add(id);
    out.push(merged.get(id)!);
  }
  return out;
}

export interface ToolTrack {
  emittedCall: boolean;
  emittedResult: boolean;
  order: number;
  /** latest state of a part seen before its message named the turn */
  deferred?: ToolPart;
  /** the newest state this part was seen in, so a stall check can tell a running tool from a waiting one */
  status?: string;
  /** the child session this call opened, once any update has named one */
  child?: string;
}

export interface MsgState {
  role?: string;
  parentID?: string;
  created?: number;
  completed?: number;
  parts: Map<string, ContentBlock>;
  /**
   * Which family of frames wrote each part id, so a block two families
   * described can be recognised as one when the content is built. Ids written
   * before this was kept read as the backend's own `message.part.*` frames.
   */
  partSources?: Map<string, PartSource>;
  toolParts: Map<string, ToolTrack>;
  emittedAssistant: boolean;
  streamRetired?: boolean;
  /**
   * Parts first stored after streaming was retired. Later updates of those
   * parts are the reply arriving late, and they stay. A part that was already
   * stored is left alone — a replay after idle must not rewrite it.
   */
  lateParts?: Set<string>;
  /** message.updated declared this a compaction summary while parts still stream */
  summary?: boolean;
  lastStreamAt?: number;
  /** parts a live delta has extended */
  streamed?: Set<string>;
  patchSeen?: Set<string>;
  /** files a successful edit or write in this message already reported, by pathKey */
  editedPaths?: Set<string>;
  /** compaction parts this message already emitted, by part.id */
  compactionSeen?: Set<string>;
  /** one entry per model call this message ran, keyed by the step part's id */
  steps?: Map<string, AssistantStep>;
  /**
   * When the latest image part of this user message arrived, and whether
   * that picture is still waiting to be stored. v1 sends each part as its
   * own event and never marks the last one. A message waiting behind
   * another run is released one snapshot window after the stamp; the hold
   * drops when the turn goes out, so a later bookkeeping frame cannot
   * release the same picture again.
   */
  userImageAt?: number;
  userImageHold?: boolean;
  /**
   * A close path (idle or error) already wrote this message's durable final
   * with `stop_reason: "interrupted"`. A real completion may still arrive and
   * replace it — unlike an ordinary final, an interrupted one is not the last
   * word.
   */
  interrupted?: boolean;
  /**
   * Settled and already stored; its parts were let go to keep memory flat over
   * a long connection. Later part frames are ignored: re-applying one to an
   * empty part list would write a shorter version of what is stored.
   */
  pruned?: boolean;
  /**
   * A part of this user message arrived from the inbox before the backend's
   * record included the message. The stored turn says so, and a rebuild keeps
   * it until that record has the same turn id.
   */
  inboxHeld?: boolean;
}

export type TodoPlanEntry = {
  content: string;
  status: "pending" | "in_progress" | "completed" | "cancelled";
};

const VALID_TODO_STATUSES = new Set(["pending", "in_progress", "completed", "cancelled"]);

export function normalizeTodoEntries(
  todos: readonly { content: string; status: string }[],
): TodoPlanEntry[] {
  return todos
    .filter((t) => VALID_TODO_STATUSES.has(t.status))
    .map((t) => ({
      content: t.content,
      status: t.status as TodoPlanEntry["status"],
    }));
}

export interface MapperOptions {
  directory?: string;
  now?: () => number;
  /**
   * Where an attachment too big to inline goes. See `attachmentBlocks` and
   * `fileBlock`. Absent means the old behaviour: a tool's reference is kept
   * without its bytes, and a picture the reader sent stays inline.
   */
  spill?: (mime: string, base64: string) => string | undefined;
  lastSessionUpdate?: Sink["lastSessionUpdate"];
  /**
   * The latest stored `plan.updated` for a session, so a restarted mapper
   * generation dedups unchanged tables and advances past prior plan counters
   * instead of colliding with an older event id.
   */
  lastPlan?: (casfId: string) => { id: string; entries: { content: string; status: string }[] } | null;
}

export type SessionEventFactory<T> = (
  session: T,
  kind: EventInput["type"],
  data: unknown,
  id?: string,
  ts?: string,
) => EventInput;
