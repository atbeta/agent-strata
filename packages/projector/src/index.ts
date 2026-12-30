import type { AssistantStep, ContentBlock, Event, SessionDiagnostic, SessionRetry, Usage } from "@agent-strata/schema";

export { runningShell, type RunningShell, type RunningShellView } from "./shell";

export interface PermissionInfo {
  request_id: string;
  decision?: "allow" | "deny";
  by?: "user" | "policy" | "auto";
  rule_id?: string;
  reason?: string;
}

export interface ToolCallView {
  call_id: string;
  tool: string;
  input: Record<string, unknown>;
  status: "pending" | "ok" | "error" | "interrupted";
  output?: string;
  latency_ms?: number;
  permission?: PermissionInfo;
  /** Declaration order among the calls of this assistant message, starting at 0. */
  order?: number;
  /** The assistant message this call belongs to, when the backend names one. */
  msg_id?: string;
  /** When the call was declared — the `tool.call` event's ts, not its result's. */
  ts?: string;
  child_session_id?: string;
  /** what the tool produced besides text — screenshots, files, web finds */
  attachments?: ContentBlock[];
  /**
   * Calls a Code Mode script made, as its result reported them. The script
   * itself is one `execute` call; these say which tools it actually used.
   */
  subcalls?: { tool: string; status?: string; input?: Record<string, unknown> }[];
}

export interface Turn {
  turn_id: string;
  user?: ContentBlock[];
  assistant: {
    content: ContentBlock[];
    msg_id?: string;
    partial?: boolean;
    model?: string;
    agent?: string;
    variant?: string;
    usage?: Usage;
    cost_usd?: number;
    latency_ms?: number;
    stop_reason?: string;
    /** When the event that produced this entry was written. */
    ts?: string;
    /** The event that wrote this entry, so a later goal can tell it is older. */
    seq?: number;
    /** set when the backend finished the message by failing, and there may be no text */
    error?: string;
    /** this message IS the compaction summary — label it, don't hide it */
    summary?: boolean;
    /** each model call the message ran — trace detail, never added to totals */
    steps?: AssistantStep[];
    /** the answer in the caller's json_schema, when the format asked for one */
    structured?: unknown;
  }[];
  tool_calls: ToolCallView[];
  /** this turn sits on the revert boundary, or after it */
  reverted?: boolean;
  /** a divider after this turn, carrying why the backend compacted when it says so */
  compaction?: { auto?: boolean; overflow?: boolean };
}

export interface Totals {
  input: number;
  output: number;
  reasoning: number;
  cache_read: number;
  cache_write: number;
  cost_usd: number;
  tool_calls: number;
  tool_errors: number;
  permissions_denied: number;
}

export interface QuestionOption {
  label: string;
  description: string;
}

export interface QuestionPrompt {
  request_id: string;
  questions: {
    question: string;
    header: string;
    options: QuestionOption[];
    multiple?: boolean;
    custom?: boolean;
  }[];
}

/** One change as the backend recorded it. */
interface ChangeRecord {
  change: FileChangeKind;
  diff?: string;
  call_id?: string;
  whole_file?: boolean;
}

type FileChangeKind = "add" | "modify" | "delete";

/** One recorded change to one file, with the text that changed if the backend sent it. */
export interface FileEditView {
  change: FileChangeKind;
  /** lines added and removed, counted out of the unified diff */
  additions: number;
  deletions: number;
  /** absent when the backend saw the file change but no call explains it — usually a shell command */
  diff?: string;
  /** the tool call that made the change */
  call_id?: string;
  /** index into SessionView.turns, or -1 when no call in this session made the change */
  turn_index: number;
  /** the diff covers the whole file rather than a region of it */
  whole_file?: boolean;
}

export interface FileChangeView {
  path: string;
  change: FileChangeKind;
  /** how many changes to this file the session recorded */
  count: number;
  /** summed across every change, so a lower bound when unexplained */
  additions: number;
  deletions: number;
  edits: FileEditView[];
  /** at least one recorded change has no diff to show */
  unexplained: boolean;
}

export interface SessionView {
  session_id: string;
  backend: string;
  workspace?: string;
  title?: string;
  parent_session_id?: string;
  /** the agent the session is using; the backend switches it for the whole conversation */
  agent?: string;
  /** hidden from the sidebar, same cut as the official desktop */
  archived?: boolean;
  deleted?: boolean;
  status: "active" | "completed" | "cancelled" | "error";
  /** backend is mid-generation, retrying, or compacting; last session.status wins */
  busy: boolean;
  /** current retry, including its safe recovery action; absent once work resumes or stops */
  retry?: SessionRetry;
  /** the backend is compacting this session right now, not merely recording a past compaction */
  compacting?: boolean;
  /** latest session-level failure; new work clears it, idle alone does not */
  session_error?: SessionDiagnostic;
  /** the message the revert boundary names; absent when there is none */
  revert_turn_id?: string;
  /** the last turn when the session last stopped working; calls still pending before it are orphans of that run */
  settled_turn_id?: string;
  /** what this session is working toward; absent when nobody set one */
  goal?: string;
  /** The model reported the goal met. A later goal event without `met` clears it. */
  goal_met?: boolean;
  /** The reader paused the goal. A later goal event without `paused` starts it again. */
  goal_paused?: boolean;
  /** The model reported itself blocked, or the run behind the goal failed. A later goal event without `blocked` resumes it. */
  goal_blocked?: boolean;
  /** Why the goal is blocked, when the report or failure said. */
  goal_blocked_reason?: string;
  /** The hold came from an abort rather than the reader's pause button. */
  goal_interrupted?: boolean;
  /** Seq of the goal event that set the current text, so an older reply cannot complete a goal that was just saved. */
  goal_seq?: number;
  /** The assistant reply current when the goal was written; a rebuilt copy of it is still stale. */
  goal_after_msg?: string;
  turns: Turn[];
  orphans: ToolCallView[];
  pending_permissions: PermissionInfo[];
  pending_questions: QuestionPrompt[];
  plan?: { content: string; status: PlanStatus }[];
  files_changed: FileChangeView[];
  totals: Totals;
}

type PlanStatus = "pending" | "in_progress" | "completed" | "cancelled";
const PLAN_STATUSES = new Set<unknown>(["pending", "in_progress", "completed", "cancelled"]);

const zeroTotals = (): Totals => ({
  input: 0,
  output: 0,
  reasoning: 0,
  cache_read: 0,
  cache_write: 0,
  cost_usd: 0,
  tool_calls: 0,
  tool_errors: 0,
  permissions_denied: 0,
});

/**
 * Count the added and removed lines in a unified diff. Counting here rather
 * than in each adapter means every backend that produces a diff gets the
 * numbers for free, including one we did not write.
 *
 * The `+++`/`---` file headers are the reason this cannot just count lines
 * that start with a sign: they appear before the first hunk, and so does any
 * header a diff might grow later. Everything up to the first `@@` is metadata.
 */
export function countPatchLines(patch: string): { additions: number; deletions: number } {
  let additions = 0;
  let deletions = 0;
  let inHunk = false;
  for (const line of patch.split("\n")) {
    if (line.startsWith("@@")) {
      inHunk = true;
      continue;
    }
    if (!inHunk) continue;
    if (line.startsWith("+")) additions++;
    else if (line.startsWith("-")) deletions++;
    // "\\ No newline at end of file" and context lines count as neither
  }
  return { additions, deletions };
}

/**
 * How much of an opening line may stand in as a title.
 *
 * The layout ellipsizes whatever does not fit the row, so this only has to be
 * long enough that the cut lands at the edge of the header or the sidebar
 * instead of in the middle of the sentence.
 */
const TITLE_EXCERPT = 80;

/**
 * How many characters OpenCode keeps when it names a session from the opening
 * line. The stored title is that slice plus one ellipsis, and nothing else.
 */
const AUTO_TITLE_CHARS = 20;

/**
 * OpenCode names an untitled session by keeping the first twenty characters of
 * the opening line and appending an ellipsis. That string is the whole title,
 * so the row stops after a few words. Only a title that is exactly that clip
 * — `opening.slice(0, 20) + "…"` — is widened back to the line. A name someone
 * chose stays as written, including one that ends in an ellipsis but is a
 * longer or shorter prefix than the automatic clip.
 */
function widenClippedTitle(title: string | undefined, opening: string | undefined): string | undefined {
  const line = opening?.trim().replace(/\s+/g, " ");
  if (!line) return title;
  const excerpt = line.slice(0, TITLE_EXCERPT);
  if (!title?.trim()) return excerpt;
  const clip = `${line.slice(0, AUTO_TITLE_CHARS)}…`;
  if (line.length > AUTO_TITLE_CHARS && title.trim() === clip) return excerpt;
  return title;
}

/** One shape for a path: separators unified, and a Windows drive path compared without case. */
function pathKey(path: string): string {
  const p = path.replace(/\\/g, "/");
  return /^[A-Za-z]:\//.test(p) ? p.toLowerCase() : p;
}

/**
 * A session that exists but has no events yet — the gap between "created" and
 * the first durable event. `projectSession` cannot answer there (its identity
 * fields come from the events), so callers that know the session is real hand
 * the reader this shape instead of an error.
 */
export function emptySessionView(sessionId: string, backend: string): SessionView {
  return {
    session_id: sessionId,
    backend,
    status: "active",
    busy: false,
    turns: [],
    orphans: [],
    pending_permissions: [],
    pending_questions: [],
    files_changed: [],
    totals: zeroTotals(),
  };
}

/** OpenCode mints fixed-width, timestamp-prefixed ascending message ids (`msg_<12 hex>...`). */
const ASCENDING_MSG_ID = /^msg_[0-9a-f]{12}/;

function isAscendingMsgId(id: string | undefined): id is string {
  return id !== undefined && ASCENDING_MSG_ID.test(id);
}

export function projectSession(events: Event[]): SessionView {
  const sorted = [...events].sort((a, b) => a.seq - b.seq);
  if (sorted.length === 0) throw new Error("no events");
  const sessionId = sorted[0]!.session_id;
  for (const e of sorted) {
    if (e.session_id !== sessionId) throw new Error("mixed session_ids");
  }

  const view: SessionView = {
    session_id: sessionId,
    backend: sorted[0]!.source.backend,
    status: "active",
    busy: false,
    turns: [],
    orphans: [],
    pending_permissions: [],
    pending_questions: [],
    files_changed: [],
    totals: zeroTotals(),
  };

  const turns = new Map<string, Turn>();
  // Earliest event seq where each msg_id appeared within a turn (assistant or tool.call).
  // A late-arriving assistant final (e.g. closed at idle or appended by a sync) must not
  // push an earlier tool-calling step behind the final reply that already landed.
  const firstMsgSeq = new Map<string, Map<string, number>>();
  const noteMsgSeq = (turnId: string, msgId: string | undefined, seq: number) => {
    if (msgId === undefined) return;
    let byMsg = firstMsgSeq.get(turnId);
    if (!byMsg) {
      byMsg = new Map();
      firstMsgSeq.set(turnId, byMsg);
    }
    const prev = byMsg.get(msgId);
    if (prev === undefined || seq < prev) byMsg.set(msgId, seq);
  };
  const calls = new Map<string, ToolCallView>();
  const requests = new Map<string, PermissionInfo>();
  // permission.requested can arrive before its tool.call (opencode emits
  // permission.asked first) — index by call_id so a late call still attaches
  const requestsByCall = new Map<string, PermissionInfo>();
  const files = new Map<string, { path: string; records: ChangeRecord[] }>();
  const questions = new Map<string, QuestionPrompt>();
  const orphanResults: { call_id: string; status: string; output?: string; latency_ms?: number }[] = [];
  const compacted: { message_id: string; auto?: boolean; overflow?: boolean }[] = [];
  // Message ids the backend has deleted. A user id is the turn; an assistant
  // id is one reply inside it. The events that wrote them stay in the log.
  const removedMessages = new Set<string>();

  const getTurn = (id: string): Turn => {
    let t = turns.get(id);
    if (!t) {
      t = { turn_id: id, assistant: [], tool_calls: [] };
      turns.set(id, t);
      view.turns.push(t);
    }
    return t;
  };

  for (const e of sorted) {
    switch (e.type) {
      case "session.started":
        view.workspace = e.data.workspace;
        view.title = e.data.title;
        if (e.data.parent_session_id) view.parent_session_id = e.data.parent_session_id;
        break;
      case "session.ended":
        view.status = e.data.reason;
        view.busy = false;
        delete view.retry;
        delete view.compacting;
        if (view.turns.length > 0) view.settled_turn_id = view.turns.at(-1)!.turn_id;
        break;
      case "session.status":
        view.busy = e.data.state !== "idle";
        if (e.data.state === "retry") view.retry = e.data.retry;
        else delete view.retry;
        if (e.data.state === "compacting") view.compacting = true;
        else delete view.compacting;
        // Active work supersedes an earlier failure; idle deliberately keeps it.
        if (e.data.state !== "idle") delete view.session_error;
        else if (view.turns.length > 0) view.settled_turn_id = view.turns.at(-1)!.turn_id;
        break;
      case "session.error":
        view.busy = false;
        delete view.retry;
        delete view.compacting;
        if (e.data.error) view.session_error = e.data.error;
        else delete view.session_error;
        if (view.turns.length > 0) view.settled_turn_id = view.turns.at(-1)!.turn_id;
        break;
      case "session.updated":
        if (e.data.title !== undefined) view.title = e.data.title;

        if (e.data.workspace !== undefined) view.workspace = e.data.workspace;
        // A backend that answers for the session again — a sync collected it —
        // undoes a deletion the store only heard about second-hand.
        delete view.deleted;
        if (e.data.archived !== undefined) view.archived = e.data.archived;
        if (e.data.parent_session_id) view.parent_session_id = e.data.parent_session_id;
        // Absent revert leaves the boundary; null clears it.
        if (e.data.revert !== undefined) {
          if (e.data.revert === null) delete view.revert_turn_id;
          else view.revert_turn_id = e.data.revert.turn_id;
        }
        break;
      case "session.compacted":
        compacted.push(e.data);
        break;
      case "session.deleted":
        view.deleted = true;
        view.busy = false;
        break;
      case "session.agent":
        view.agent = e.data.agent;
        break;
      case "session.goal":
        if (e.data.text) {
          view.goal = e.data.text;
          view.goal_seq = e.seq;
          if (e.data.met) view.goal_met = true;
          else delete view.goal_met;
          if (e.data.paused) view.goal_paused = true;
          else delete view.goal_paused;
          if (e.data.blocked) view.goal_blocked = true;
          else delete view.goal_blocked;
          if (e.data.reason) view.goal_blocked_reason = e.data.reason;
          else delete view.goal_blocked_reason;
          if (e.data.interrupted) view.goal_interrupted = true;
          else delete view.goal_interrupted;
          if (e.data.after_msg) view.goal_after_msg = e.data.after_msg;
          else delete view.goal_after_msg;
        } else {
          delete view.goal;
          delete view.goal_met;
          delete view.goal_paused;
          delete view.goal_blocked;
          delete view.goal_blocked_reason;
          delete view.goal_interrupted;
          delete view.goal_after_msg;
          delete view.goal_seq;
        }
        break;
      case "turn.user": {
        delete view.session_error;
        const t = getTurn(e.data.turn_id);
        t.user = e.data.content;
        break;
      }
      case "turn.assistant": {
        delete view.session_error;
        const t = getTurn(e.data.turn_id);
        noteMsgSeq(t.turn_id, e.data.msg_id, e.seq);
        const addUsage = (sign: 1 | -1, u?: Usage, cost?: number) => {
          if (u) {
            view.totals.input += sign * u.input;
            view.totals.output += sign * u.output;
            view.totals.reasoning += sign * (u.reasoning ?? 0);
            view.totals.cache_read += sign * (u.cache_read ?? 0);
            view.totals.cache_write += sign * (u.cache_write ?? 0);
          }
          view.totals.cost_usd += sign * (cost ?? 0);
        };
        // a snapshot with a msg_id already seen replaces that entry — this is
        // how streaming partials resolve into the final completed message
        const idx = e.data.msg_id
          ? t.assistant.findIndex((a) => a.msg_id === e.data.msg_id)
          : -1;
        if (idx >= 0) {
          const old = t.assistant[idx]!;
          // A re-import can append a partial snapshot after the finished
          // message. Applying it would mark a completed thought as still live.
          if (e.data.partial && old.partial !== true) break;
          addUsage(-1, old.usage, old.cost_usd);
          t.assistant[idx] = {
            content: e.data.content,
            msg_id: e.data.msg_id,
            partial: e.data.partial,
            model: e.data.model ?? old.model,
            agent: e.data.agent ?? old.agent,
            variant: e.data.variant ?? old.variant,
            usage: e.data.usage,
            cost_usd: e.data.cost_usd,
            latency_ms: e.data.latency_ms,
            stop_reason: e.data.stop_reason ?? old.stop_reason,
            ts: e.ts,
            seq: e.seq,
            error: e.data.error,
            summary: e.data.summary ?? old.summary,
            steps: e.data.steps ?? old.steps,
            // `null` is a real answer — the schema says `unknown`, and a
            // json_schema reply can legitimately be it. `??` would eat it.
            structured: e.data.structured !== undefined ? e.data.structured : old.structured,
          };
        } else {
          t.assistant.push({
            content: e.data.content,
            msg_id: e.data.msg_id,
            partial: e.data.partial,
            model: e.data.model,
            agent: e.data.agent,
            variant: e.data.variant,
            usage: e.data.usage,
            cost_usd: e.data.cost_usd,
            latency_ms: e.data.latency_ms,
            stop_reason: e.data.stop_reason,
            ts: e.ts,
            seq: e.seq,
            error: e.data.error,
            summary: e.data.summary,
            steps: e.data.steps,
            structured: e.data.structured,
          });
        }
        addUsage(1, e.data.usage, e.data.cost_usd);
        break;
      }
      case "message.removed":
        removedMessages.add(e.data.message_id);
        break;
      case "tool.call": {
        delete view.session_error;
        const known = calls.get(e.data.call_id);
        // A call the mapper learned more about after writing it — a task tool
        // names the session it opened one update after it starts running. The
        // same call_id restated is that update, not a second card, and it is
        // the only chance to attach the child while there is still something
        // to go and watch.
        if (known) {
          if (e.data.child_session_id) known.child_session_id = e.data.child_session_id;
          break;
        }
        const t = getTurn(e.data.turn_id);
        noteMsgSeq(t.turn_id, e.data.msg_id, e.seq);
        const call: ToolCallView = {
          call_id: e.data.call_id,
          tool: e.data.tool,
          input: e.data.input,
          status: "pending",
          order: e.data.order,
          msg_id: e.data.msg_id,
          ts: e.ts,
          child_session_id: e.data.child_session_id,
        };
        t.tool_calls.push(call);
        calls.set(e.data.call_id, call);
        const pendingReq = requestsByCall.get(e.data.call_id);
        if (pendingReq) {
          call.permission = pendingReq;
          requestsByCall.delete(e.data.call_id);
        }
        view.totals.tool_calls++;
        break;
      }
      case "tool.result": {
        delete view.session_error;
        const call = calls.get(e.data.call_id);
        if (!call) {
          orphanResults.push(e.data);
          break;
        }
        call.status = e.data.status;
        call.output = e.data.output;
        call.attachments = e.data.attachments;
        call.subcalls = e.data.subcalls;
        call.latency_ms = e.data.latency_ms;
        if (e.data.child_session_id) call.child_session_id = e.data.child_session_id;
        if (e.data.status === "error" || e.data.status === "interrupted")
          view.totals.tool_errors++;
        break;
      }
      case "permission.requested": {
        const p: PermissionInfo = { request_id: e.data.request_id };
        requests.set(p.request_id, p);
        if (e.data.call_id) {
          const call = calls.get(e.data.call_id);
          if (call) call.permission = p;
          else requestsByCall.set(e.data.call_id, p);
        } else view.pending_permissions.push(p);
        break;
      }
      case "permission.resolved": {
        const p = requests.get(e.data.request_id);
        if (p) {
          p.decision = e.data.decision;
          p.by = e.data.by;
          p.rule_id = e.data.rule_id;
          p.reason = e.data.reason;
          if (e.data.decision === "deny") view.totals.permissions_denied++;
        }
        break;
      }
      case "file.changed": {
        const key = pathKey(e.data.path);
        const f = files.get(key) ?? { path: e.data.path, records: [] };
        f.records.push({
          change: e.data.change,
          diff: e.data.diff,
          call_id: e.data.call_id,
          whole_file: e.data.whole_file,
        });
        files.set(key, f);
        break;
      }
      case "plan.updated":
        view.plan = e.data.entries;
        break;
      case "question.asked":
        questions.set(e.data.request_id, {
          request_id: e.data.request_id,
          questions: e.data.questions,
        });
        break;
      case "question.resolved":
        questions.delete(e.data.request_id);
        break;
    }
  }

  view.pending_questions = [...questions.values()];

  // A permission that has been answered is no longer pending, and the list
  // says so: it holds the asks that are still waiting for an answer. The
  // resolution set the decision on the entry, but the entry itself stayed —
  // so a consumer asking "is anything waiting?" read a card the reader had
  // already answered, and the reader's pane kept claiming it needed them.
  // An ask that arrives with a call id is attached to that call instead and
  // never reaches this list.
  view.pending_permissions = view.pending_permissions.filter((p) => p.decision === undefined);

  // Events arrive in the order the calls actually started, which for parallel
  // calls is not the order the assistant declared them. When the backend
  // stamped a declaration ordinal, restore that order so a reader sees the
  // sequence the model wrote about. Stable, so calls without an ordinal keep
  // their event order and stay after the ones that have one.
  //
  // The ordinal alone is not enough, and sorting on it alone was wrong in a way
  // that looked fine: it counts within one assistant message, and a turn can
  // hold several. Three messages declaring two, one and two calls produced
  // 0,0,1,1,2 across the turn, and sorting on that number interleaved the
  // messages with each other. So the message is the outer key and the ordinal
  // the inner one, which is also the grouping the transcript needs to put a
  // call beside the words that asked for it.
  // Keep assistant steps in their true execution order even when an earlier
  // step's durable final arrives late (idle close or append-mode catch-up after
  // the final reply already landed). When every entry carries OpenCode's
  // monotonic ascending id, that id orders even backfilled steps; otherwise the
  // earliest seq at which each msg_id appeared (including its tool.call) does.
  for (const t of view.turns) {
    if (t.assistant.length > 1) {
      const allAscending = t.assistant.every((a) => isAscendingMsgId(a.msg_id));
      const seen = firstMsgSeq.get(t.turn_id);
      t.assistant = t.assistant
        .map((a, i) => ({
          a,
          i,
          orderSeq: a.msg_id !== undefined ? (seen?.get(a.msg_id) ?? a.seq ?? i) : (a.seq ?? i),
        }))
        .sort((x, y) => {
          if (allAscending) {
            if (x.a.msg_id! < y.a.msg_id!) return -1;
            if (x.a.msg_id! > y.a.msg_id!) return 1;
            return x.i - y.i;
          }
          return x.orderSeq - y.orderSeq || x.i - y.i;
        })
        .map(({ a }) => a);
    }
    if (!t.tool_calls.some((c) => c.order !== undefined)) continue;
    const messageAt = new Map<string, number>();
    t.assistant.forEach((a, i) => {
      if (a.msg_id !== undefined) messageAt.set(a.msg_id, i);
    });
    const unknownMessage = t.assistant.length;
    const key = (c: ToolCallView) => (c.msg_id === undefined ? unknownMessage : (messageAt.get(c.msg_id) ?? unknownMessage));
    t.tool_calls = t.tool_calls
      .map((c, i) => ({ c, i }))
      .sort((a, b) => key(a.c) - key(b.c) || (a.c.order ?? Number.MAX_SAFE_INTEGER) - (b.c.order ?? Number.MAX_SAFE_INTEGER) || a.i - b.i)
      .map(({ c }) => c);
  }

  // A deleted user message takes its whole turn. A deleted assistant message
  // takes that reply and the calls it made. File edits of those calls leave
  // with them, including once the revert boundary itself has been cleared.
  const droppedCalls = new Set<string>();
  if (removedMessages.size > 0) {
    const forgetAssistant = (a: Turn["assistant"][number]) => {
      if (a.usage) {
        view.totals.input -= a.usage.input;
        view.totals.output -= a.usage.output;
        view.totals.reasoning -= a.usage.reasoning ?? 0;
        view.totals.cache_read -= a.usage.cache_read ?? 0;
        view.totals.cache_write -= a.usage.cache_write ?? 0;
      }
      view.totals.cost_usd -= a.cost_usd ?? 0;
    };
    const forgetCall = (c: ToolCallView) => {
      droppedCalls.add(c.call_id);
      calls.delete(c.call_id);
      view.totals.tool_calls -= 1;
      if (c.status === "error" || c.status === "interrupted") view.totals.tool_errors -= 1;
      if (c.permission?.decision === "deny") view.totals.permissions_denied -= 1;
    };
    const kept: Turn[] = [];
    for (const t of view.turns) {
      if (removedMessages.has(t.turn_id)) {
        for (const a of t.assistant) forgetAssistant(a);
        for (const c of t.tool_calls) forgetCall(c);
        continue;
      }
      const assistants: Turn["assistant"] = [];
      for (const a of t.assistant) {
        if (a.msg_id !== undefined && removedMessages.has(a.msg_id)) forgetAssistant(a);
        else assistants.push(a);
      }
      t.assistant = assistants;
      const tools: ToolCallView[] = [];
      for (const c of t.tool_calls) {
        if (c.msg_id !== undefined && removedMessages.has(c.msg_id)) forgetCall(c);
        else tools.push(c);
      }
      t.tool_calls = tools;
      if (t.user === undefined && t.assistant.length === 0 && t.tool_calls.length === 0) continue;
      kept.push(t);
    }
    view.turns = kept;
  }

  let opening: string | undefined;
  for (const t of view.turns) {
    const block = t.user?.find(
      (b) => (b.type === "text" && b.text.trim()) || (b.type === "subtask" && b.prompt.trim()),
    );
    const text = block?.type === "subtask" ? block.prompt : block?.type === "text" ? block.text : undefined;
    if (text?.trim()) {
      opening = text;
      break;
    }
  }
  view.title = widenClippedTitle(view.title, opening);

  if (view.status !== "active") {
    for (const c of calls.values()) {
      if (c.status === "pending") c.status = "interrupted";
    }
  }

  for (const o of orphanResults) {
    view.orphans.push({
      call_id: o.call_id,
      tool: "<unknown>",
      input: {},
      status: o.status as ToolCallView["status"],
      output: o.output,
      latency_ms: o.latency_ms,
    });
  }

  // A message id is the user turn_id, or an assistant msg_id when it names the reply.
  const messageTurn = (id: string): number => {
    const byTurn = view.turns.findIndex((t) => t.turn_id === id);
    if (byTurn >= 0) return byTurn;
    return view.turns.findIndex((t) => t.assistant.some((a) => a.msg_id === id));
  };
  if (view.revert_turn_id !== undefined) {
    const start = messageTurn(view.revert_turn_id);
    if (start >= 0) {
      for (let i = start; i < view.turns.length; i++) view.turns[i]!.reverted = true;
    }
  }
  // The table is the authority on the plan; the transcript is a copy of it.
  //
  // `/session/{id}/todo` reads the server's own `TodoTable`, which every
  // `todowrite` replaces wholesale — so it is the current list whatever the
  // history looks like. The `todowrite` calls in the transcript are only the
  // record of those writes, and they diverge from the table in both
  // directions: a compacted session loses the call entirely, a reverted turn
  // keeps its call while the table is never rolled back, and a list edited
  // from the TUI moves the table without leaving a call at all. Reading the
  // copy first meant showing a plan the server had already left behind.
  //
  // The transcript is still read, but only when no `plan.updated` arrived —
  // logs that predate the parts, and backends that emit no table at all. If
  // the server's list is ever wrong, that is the server's to answer for; a
  // reader that guessed differently would just be wrong in a second place.
  if (view.plan === undefined) {
    let derived: SessionView["plan"] | undefined;
    outer: for (let i = view.turns.length - 1; i >= 0; i--) {
      const turn = view.turns[i]!;
      if (turn.reverted) continue;
      for (let j = turn.tool_calls.length - 1; j >= 0; j--) {
        const call = turn.tool_calls[j]!;
        if (call.tool !== "todowrite" || call.status !== "ok") continue;
        const todos = call.input.todos;
        if (!Array.isArray(todos)) break outer;
        derived = todos.flatMap((t) =>
          typeof t === "object" && t !== null &&
          typeof (t as { content?: unknown }).content === "string" &&
          PLAN_STATUSES.has((t as { status?: unknown }).status)
            ? [{ content: (t as { content: string }).content, status: (t as { status: PlanStatus }).status }]
            : [],
        );
        break outer;
      }
    }
    if (derived !== undefined) view.plan = derived;
  }
  for (const c of compacted) {
    const i = messageTurn(c.message_id);
    if (i < 0) continue;
    const old = view.turns[i]!.compaction;
    view.turns[i]!.compaction = { auto: c.auto ?? old?.auto, overflow: c.overflow ?? old?.overflow };
  }

  const turnOfCall = new Map<string, number>();
  view.turns.forEach((t, i) => {
    for (const c of t.tool_calls) turnOfCall.set(c.call_id, i);
  });
  view.files_changed = [...files.values()].flatMap((f) => {
    const edits = f.records
      .map((r): FileEditView => {
        const lines = r.diff ? countPatchLines(r.diff) : { additions: 0, deletions: 0 };
        return {
          change: r.change,
          additions: lines.additions,
          deletions: lines.deletions,
          diff: r.diff,
          call_id: r.call_id,
          turn_index: r.call_id === undefined ? -1 : (turnOfCall.get(r.call_id) ?? -1),
          whole_file: r.whole_file,
        };
      })
      .filter(
        (e) =>
          (e.call_id === undefined || !droppedCalls.has(e.call_id)) &&
          (e.turn_index === -1 || !view.turns[e.turn_index]?.reverted),
      );
    if (edits.length === 0) return [];
    const latest = edits.at(-1)!;
    return [
      {
        path: f.path,
        change: latest.change,
        count: edits.length,
        additions: edits.reduce((n, e) => n + e.additions, 0),
        deletions: edits.reduce((n, e) => n + e.deletions, 0),
        edits,
        unexplained: edits.some((e) => !e.diff),
      },
    ];
  });
  return view;
}

export function aggregate(views: SessionView[]): {
  by_backend: Record<string, Totals>;
  by_model: Record<string, { input: number; output: number; cost_usd: number; turns: number }>;
  total: Totals;
} {
  const by_backend: Record<string, Totals> = {};
  const by_model: Record<string, { input: number; output: number; cost_usd: number; turns: number }> = {};
  const total = zeroTotals();

  const addTotals = (dst: Totals, src: Totals) => {
    for (const k of Object.keys(dst) as (keyof Totals)[]) dst[k] += src[k];
  };

  for (const v of views) {
    by_backend[v.backend] ??= zeroTotals();
    addTotals(by_backend[v.backend]!, v.totals);
    addTotals(total, v.totals);
    for (const turn of v.turns) {
      for (const a of turn.assistant) {
        const m = a.model ?? "unknown";
        by_model[m] ??= { input: 0, output: 0, cost_usd: 0, turns: 0 };
        by_model[m]!.input += a.usage?.input ?? 0;
        by_model[m]!.output += a.usage?.output ?? 0;
        by_model[m]!.cost_usd += a.cost_usd ?? 0;
        by_model[m]!.turns++;
      }
    }
  }
  return { by_backend, by_model, total };
}

export { filesKeyOf } from "./files-key";
