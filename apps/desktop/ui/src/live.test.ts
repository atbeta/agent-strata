import { describe, expect, test } from "bun:test";
import { isServiceHeartbeat, withEventHeartbeatUrl } from "./live";
import {
  applyStreamingSnapshot,
  isStreamingSnapshot,
  liveKind,
  mergeViewTail,
  runInProgress,
  SEND_GRACE_MS,
  turnMarks,
} from "./live";
import type { SessionView, Turn, ViewTail } from "./api";

const base = (): SessionView => ({
  session_id: "s",
  backend: "opencode",
  status: "active",
  busy: false,
  orphans: [],
  pending_questions: [],
  turns: [
    {
      turn_id: "u1",
      user: [{ type: "text", text: "hi" }],
      assistant: [{ content: [{ type: "text", text: "done" }], msg_id: "a1" }],
      tool_calls: [],
    },
  ],
  pending_permissions: [],
  files_changed: [],
  totals: {
    input: 0, output: 0, cost_usd: 0, tool_calls: 0, cache_read: 0, cache_write: 0,
    reasoning: 0, tool_errors: 0, permissions_denied: 0,
  },
});

describe("whether the composer is in a run", () => {
  test("busy is a run, and so is a prompt still on its way", () => {
    expect(runInProgress({ busy: true, now: 0 })).toBe(true);
    expect(runInProgress({ handover: 1_000, now: 1_000 })).toBe(true);
  });

  test("an idle session is not a run", () => {
    // A partial left open after the backend went idle used to count. Stop
    // stayed on the button, and abort could not retire a message that had
    // already finished.
    expect(runInProgress({ busy: false, now: 0 })).toBe(false);
    expect(runInProgress({ now: 0 })).toBe(false);
  });

  test("a handover that has run out of time is not a reason to keep queueing", () => {
    // The line this whole thing came down to. `busy` is the fact and it is only
    // ever cleared by an idle the backend may never send; a second local latch
    // beside it, waiting on that same event with no deadline, is what left the
    // composer queueing into a session nobody was in. Bounded, it can only ever
    // cost a follow-up that goes out a moment early.
    expect(runInProgress({ handover: 1_000, now: 1_000 + SEND_GRACE_MS - 1 })).toBe(true);
    expect(runInProgress({ handover: 1_000, now: 1_000 + SEND_GRACE_MS })).toBe(false);
    expect(runInProgress({ handover: 1_000, busy: false, now: 1_000 + SEND_GRACE_MS })).toBe(false);
    // A stuck `busy` is still a run: that is the projection's word, and the
    // adapter is what has to correct it.
    expect(runInProgress({ handover: 1_000, busy: true, now: 1_000 + SEND_GRACE_MS })).toBe(true);
  });
});

describe("streaming snapshots in the reader's view", () => {
  test("a new message joins its turn as still being written", () => {
    const v = applyStreamingSnapshot(base(), { turn_id: "u1", msg_id: "a2", content: [{ type: "text", text: "wri" }] });
    expect(v.turns[0]!.assistant).toHaveLength(2);
    expect(v.turns[0]!.assistant[1]).toMatchObject({ msg_id: "a2", partial: true });
  });

  test("a later snapshot replaces the earlier one", () => {
    const once = applyStreamingSnapshot(base(), { turn_id: "u1", msg_id: "a2", content: [{ type: "text", text: "wri" }] });
    const twice = applyStreamingSnapshot(once, { turn_id: "u1", msg_id: "a2", content: [{ type: "text", text: "writing" }] });
    expect(twice.turns[0]!.assistant).toHaveLength(2);
    expect(twice.turns[0]!.assistant[1]!.content).toEqual([{ type: "text", text: "writing" }]);
  });

  test("a finished message is left alone", () => {
    const v = base();
    expect(applyStreamingSnapshot(v, { turn_id: "u1", msg_id: "a1", content: [] })).toBe(v);
  });

  test("an unseen turn is not created from a partial", () => {
    const v = base();
    expect(applyStreamingSnapshot(v, { turn_id: "u2", msg_id: "b1", content: [{ type: "text", text: "x" }] })).toBe(v);
    expect(v.turns.map((t) => t.turn_id)).toEqual(["u1"]);
  });

  test("a turn still streams when only queued messages follow it", () => {
    const v = base();
    v.turns.push({ turn_id: "u2", user: [{ type: "text", text: "next" }], assistant: [], tool_calls: [] });
    const late = applyStreamingSnapshot(v, {
      turn_id: "u1",
      msg_id: "a2",
      content: [{ type: "text", text: "still going" }],
    });
    expect(late).not.toBe(v);
    expect(late.turns[0]!.assistant[1]).toMatchObject({ msg_id: "a2", partial: true });
    expect(late.turns[1]).toBe(v.turns[1]);
  });

  test("an old turn cannot stream back in once a later turn has activity", () => {
    const v = base();
    v.turns.push({
      turn_id: "u2",
      user: [{ type: "text", text: "next" }],
      assistant: [{ content: [], msg_id: "a2" }],
      tool_calls: [],
    });
    const late = applyStreamingSnapshot(v, {
      turn_id: "u1",
      msg_id: "a2",
      content: [{ type: "text", text: "old again" }, { type: "thinking", text: "old thought" }],
    });
    expect(late).toBe(v);
    expect(v.turns[0]!.assistant).toHaveLength(1);
  });

  /**
   * The transcript rebuilds a row only when that row's own turn is a different
   * object, and identity is how it knows. Streaming touches one turn at a time,
   * so untouched turns have to survive as themselves: hand back copies of them
   * and every visible row is torn down and rebuilt on every token, which is the
   * cost this pins shut.
   */
  test("only the turn being written comes back as a new object", () => {
    const v = base();
    v.turns.push({ turn_id: "u2", user: [], assistant: [], tool_calls: [] });
    const next = applyStreamingSnapshot(v, { turn_id: "u2", msg_id: "b1", content: [{ type: "text", text: "x" }] });
    expect(next.turns[0]).toBe(v.turns[0]);
    expect(next.turns[1]).not.toBe(v.turns[1]);
  });

  test("only streaming snapshot frames are recognised", () => {
    expect(isStreamingSnapshot({ type: "turn.assistant", data: { partial: true } })).toBe(true);
    expect(isStreamingSnapshot({ type: "turn.assistant", data: {} })).toBe(false);
    // A heartbeat, or a frame split across chunks: the handler parsed nothing.
    expect(isStreamingSnapshot(undefined)).toBe(false);
  });
});

describe("a view's tail laid over the one the reader holds", () => {
  const held = (): SessionView => {
    const v = base();
    v.turns.push({ turn_id: "u2", user: [{ type: "text", text: "next" }], assistant: [], tool_calls: [] });
    v.files_changed = [
      { path: "/a", change: "modify", count: 1, additions: 1, deletions: 0, edits: [], unexplained: false },
    ] as unknown as SessionView["files_changed"];
    return v;
  };
  const tail = (over: Partial<ViewTail> = {}): ViewTail => {
    const { files_changed: _files, ...rest } = base();
    return {
      ...rest,
      turns: [
        {
          turn_id: "u2",
          user: [{ type: "text", text: "next" }],
          assistant: [{ content: [{ type: "text", text: "on it" }], msg_id: "a2" }],
          tool_calls: [],
        },
      ],
      turn_offset: 1,
      prev_turn_id: "u1",
      files_key: "1:1",
      ...over,
    };
  };

  test("turns from the offset on are replaced and the ones before are kept", () => {
    const v = held();
    const merged = mergeViewTail(v, tail())!;
    expect(merged.turns.map((t) => t.turn_id)).toEqual(["u1", "u2"]);
    expect(merged.turns[0]).toBe(v.turns[0]);
    expect(merged.turns[1]!.assistant[0]!.msg_id).toBe("a2");
  });

  test("a tail without files keeps the reader's files", () => {
    const v = held();
    expect(mergeViewTail(v, tail())!.files_changed).toBe(v.files_changed);
  });

  test("a tail with files replaces them", () => {
    expect(mergeViewTail(held(), tail({ files_changed: [] }))!.files_changed).toEqual([]);
  });

  test("a tail from another session is refused", () => {
    expect(mergeViewTail(held(), tail({ session_id: "other" }))).toBeUndefined();
  });

  test("a tail that starts past what the reader holds asks for the full view", () => {
    expect(mergeViewTail(held(), tail({ turn_offset: 5, prev_turn_id: "u9" }))).toBeUndefined();
  });

  test("a tail after a turn the reader does not have asks for the full view", () => {
    expect(mergeViewTail(held(), tail({ prev_turn_id: "other" }))).toBeUndefined();
  });

  test("the merged view carries none of the tail's bookkeeping", () => {
    const merged = mergeViewTail(held(), tail()) as unknown as Record<string, unknown>;
    expect(merged.turn_offset).toBeUndefined();
    expect(merged.prev_turn_id).toBeUndefined();
    expect(merged.files_key).toBeUndefined();
  });
});

describe("a message waiting for the agent", () => {
  const turn = (id: string): Turn => ({
    turn_id: id,
    user: [{ type: "text", text: id }],
    assistant: [],
    tool_calls: [],
  });
  /** The agent is still writing this answer. */
  const streaming = (id: string, msg: string): Turn => ({
    ...turn(id),
    assistant: [{ content: [{ type: "text", text: "…" }], msg_id: msg, partial: true }],
  });
  /** The answer is closed, and the call it asked for has not come back. */
  const calling = (id: string): Turn => ({
    ...turn(id),
    assistant: [{ content: [], msg_id: "a1" }],
    tool_calls: [{ call_id: "c1", tool: "bash", input: {}, status: "pending" }],
  });

  test("a message sent while the agent is writing is queued", () => {
    expect([...turnMarks([streaming("u1", "a1"), turn("u2")]).queued]).toEqual(["u2"]);
  });

  test("a message sent into an idle session is not queued", () => {
    expect(turnMarks([turn("u1")]).queued.size).toBe(0);
  });

  test("the message stops being queued once the agent starts on it", () => {
    const turns = [
      { ...turn("u1"), assistant: [{ content: [], msg_id: "a1" }] },
      streaming("u2", "a2"),
    ];
    expect(turnMarks(turns).queued.size).toBe(0);
  });

  test("a message behind a finished answer is not queued", () => {
    const turns = [{ ...turn("u1"), assistant: [{ content: [], msg_id: "a1" }] }, turn("u2")];
    expect(turnMarks(turns).queued.size).toBe(0);
  });

  test("a busy session queues every message waiting behind a finished answer", () => {
    const turns = [{ ...turn("u1"), assistant: [{ content: [], msg_id: "a1" }] }, turn("u2"), turn("u3")];
    expect([...turnMarks(turns, undefined, true).queued]).toEqual(["u2", "u3"]);
  });

  test("an idle session leaves a message behind a finished answer unqueued", () => {
    const turns = [{ ...turn("u1"), assistant: [{ content: [], msg_id: "a1" }] }, turn("u2"), turn("u3")];
    expect(turnMarks(turns, undefined, false).queued.size).toBe(0);
  });

  test("while a run is opening its first message, only the ones behind it are queued", () => {
    expect([...turnMarks([turn("u1"), turn("u2"), turn("u3")], undefined, true).queued]).toEqual(["u2", "u3"]);
  });

  test("the single message a busy session is opening is not queued", () => {
    expect(turnMarks([turn("u1")], undefined, true).queued.size).toBe(0);
  });

  test("a call still running keeps the turn working and the message behind it queued", () => {
    // The backend closes the assistant message before the call it asked for
    // runs, so the turn is working with nothing partial left in it. OpenCode's
    // badge is built on the same unfinished-message read, which is still open
    // while that call runs.
    const turns = [calling("u1"), turn("u2")];
    const marks = turnMarks(turns);
    expect(marks.working).toBe("u1");
    expect([...marks.queued]).toEqual(["u2"]);
  });

  test("orphan calls at the settled turn do not suppress awaiting on a newly sent turn", () => {
    const turns = [calling("u1"), turn("u2")];
    const marks = turnMarks(turns, "u1");
    expect(marks.working).toBeUndefined();
    expect(marks.queued.size).toBe(0);
  });

  test("orphan calls before the settled turn do not suppress awaiting on a newly sent turn", () => {
    const turns = [calling("u0"), { ...turn("u1"), assistant: [{ content: [], msg_id: "a1" }] }, turn("u2")];
    const marks = turnMarks(turns, "u1");
    expect(marks.working).toBeUndefined();
    expect(marks.queued.size).toBe(0);
  });

  test("a settled turn that is no longer in the view falls back to the whole transcript", () => {
    const turns = [streaming("u1", "a1"), turn("u2")];
    const marks = turnMarks(turns, "reverted-away");
    expect(marks.working).toBe("u1");
    expect([...marks.queued]).toEqual(["u2"]);
  });

  test("a partial in the settled turn is fresh work in the same turn", () => {
    // LiveOverlay drops partials when the run settles, so one still streaming
    // there is a run that has resumed in that turn — not an orphan of the old one.
    const turns = [streaming("u1", "a1"), turn("u2")];
    const marks = turnMarks(turns, "u1");
    expect(marks.working).toBe("u1");
    expect([...marks.queued]).toEqual(["u2"]);
  });

  test("a pending call in the settled turn without a partial stays an orphan", () => {
    const turns = [calling("u1")];
    const marks = turnMarks(turns, "u1");
    expect(marks.working).toBeUndefined();
    expect(marks.queued.size).toBe(0);
  });

  test("work after the settled turn is the run now", () => {
    const turns = [{ ...turn("u1"), assistant: [{ content: [], msg_id: "a1" }] }, streaming("u2", "a2"), turn("u3")];
    const marks = turnMarks(turns, "u1");
    expect(marks.working).toBe("u2");
    expect([...marks.queued]).toEqual(["u3"]);
  });
});

describe("what a live message is writing", () => {
  const withContent = (content: Turn["assistant"][number]["content"], partial = true): Turn => ({
    turn_id: "u1",
    user: [{ type: "text", text: "hi" }],
    assistant: [{ content, msg_id: "a1", ...(partial ? { partial: true } : {}) }],
    tool_calls: [],
  });

  test("prose is what the reader can see", () => {
    expect(liveKind(withContent([{ type: "text", text: "hello" }]))).toBe("text");
  });

  test("a thought with no prose yet is a different wait", () => {
    expect(liveKind(withContent([{ type: "thinking", text: "hmm" }]))).toBe("thinking");
  });

  test("prose outranks a thought beside it", () => {
    expect(
      liveKind(withContent([{ type: "thinking", text: "hmm" }, { type: "text", text: "hi" }])),
    ).toBe("text");
  });

  test("a message that has started and written nothing is still the first-token wait", () => {
    expect(liveKind(withContent([]))).toBeUndefined();
    expect(liveKind(withContent([{ type: "text", text: "   " }]))).toBeUndefined();
  });

  test("a closed message is not live, whatever it holds", () => {
    expect(liveKind(withContent([{ type: "text", text: "done" }], false))).toBeUndefined();
  });

  test("a turn with no assistant message says nothing", () => {
    expect(liveKind({ turn_id: "u1", assistant: [], tool_calls: [] })).toBeUndefined();
  });
});

describe("event heartbeats for wire liveness", () => {
  test("withEventHeartbeatUrl adds heartbeat=event while keeping existing query params", () => {
    expect(withEventHeartbeatUrl("http://127.0.0.1:7700/stream?token=tok123")).toBe(
      "http://127.0.0.1:7700/stream?token=tok123&heartbeat=event",
    );
    expect(withEventHeartbeatUrl("/api/stream?token=tok123")).toBe("/api/stream?token=tok123&heartbeat=event");
  });

  test("only service.heartbeat is treated as a wire heartbeat", () => {
    expect(isServiceHeartbeat("service.heartbeat")).toBe(true);
    expect(isServiceHeartbeat("service.connected")).toBe(false);
    expect(isServiceHeartbeat("turn.assistant")).toBe(false);
    expect(isServiceHeartbeat(undefined)).toBe(false);
  });
});
