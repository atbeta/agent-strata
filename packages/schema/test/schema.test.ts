import { describe, expect, test } from "bun:test";
import {
  DEFAULT_SECRET_PATTERNS,
  EVENT_DATA_CLASS,
  EVENT_TYPES,
  LOCAL_ONLY_EVENT_TYPES,
  REBUILDABLE_EVENT_TYPES,
  eventDataClass,
  makeEvent,
  parseEvent,
  safeParseEvent,
  redact,
  sessionIdentity,
  type Event,
} from "../src/index";

const base = {
  id: "01J000000000000000000000AA",
  session_id: "s1",
  seq: 1,
  ts: "2025-01-01T00:00:00.000Z",
  source: { backend: "opencode" },
};

const fixtures: Record<string, unknown> = {
  "session.started": { workspace: "/repo", title: "t", model: "m" },
  "session.ended": { reason: "completed" },
  "session.status": { state: "busy" },
  "session.updated": { title: "renamed", workspace: "/repo", archived: true },
  "session.deleted": {},
  "session.goal": { text: "ship the fix" },
  "session.agent": { agent: "plan" },
  "session.compacted": { message_id: "m1", auto: true, overflow: true },
  "session.error": { error: { message: "boom", name: "ProviderError", isRetryable: true } },
  "turn.user": {
    turn_id: "t1",
    content: [
      { type: "text", text: "hi" },
      { type: "subtask", prompt: "find the auth flow", description: "locate auth", agent: "explore" },
    ],
  },
  "turn.assistant": {
    turn_id: "t1",
    content: [{ type: "thinking", text: "hmm" }],
    model: "claude",
    usage: { input: 1, output: 2 },
    cost_usd: 0.01,
    latency_ms: 5,
    stop_reason: "end",
    summary: true,
    steps: [{ reason: "stop", usage: { input: 1, output: 2 }, cost_usd: 0.01 }],
    structured: { answer: 42 },
  },
  "message.removed": { message_id: "u1" },
  "tool.call": { turn_id: "t1", call_id: "c1", tool: "bash", input: { command: "ls" } },
  "tool.result": {
    call_id: "c1",
    status: "ok",
    output: "done",
    latency_ms: 3,
    attachments: [{ type: "image", mime: "image/png", data: "c2hvdA==" }],
  },
  "permission.requested": {
    request_id: "r1",
    call_id: "c1",
    tool: "bash",
    input: { command: "rm" },
    options: ["allow", "deny"],
  },
  "permission.resolved": {
    request_id: "r1",
    decision: "allow",
    by: "user",
    scope: "once",
    rule_id: "x",
    reason: "ok",
  },
  "file.changed": { path: "a.ts", change: "modify", diff: "@@" },
  "plan.updated": { entries: [{ content: "do", status: "pending" }] },
  "question.asked": {
    request_id: "q1",
    questions: [
      {
        question: "Which runtime?",
        header: "Runtime",
        options: [{ label: "bun", description: "Bun" }],
        multiple: false,
      },
    ],
  },
  "question.resolved": { request_id: "q1", decision: "reply", answers: [["bun"]] },
  // Memory-only: the fixture exists so the type is exercised, and the store's
  // own test proves it is never written down.
  "tool.progress": { call_id: "c1", message: "halfway", percent: 50, plugin_id: "browser" },
};

describe("what a rebuild can get back", () => {
  test("every event type is classified exactly once", () => {
    expect(new Set([...REBUILDABLE_EVENT_TYPES, ...LOCAL_ONLY_EVENT_TYPES])).toEqual(
      new Set(EVENT_TYPES),
    );
    for (const type of EVENT_TYPES) {
      const cls = eventDataClass(type);
      expect(cls === "rebuildable" || cls === "local").toBe(true);
      expect(EVENT_DATA_CLASS[type]).toBe(cls);
    }
  });

  test("permissions, questions, status and goals are the local-only half", () => {
    for (const type of [
      "permission.requested",
      "permission.resolved",
      "question.asked",
      "question.resolved",
      "session.status",
      "session.error",
      "session.goal",
      "session.ended",
      "session.deleted",
      "plan.updated",
    ] as const) {
      expect(eventDataClass(type)).toBe("local");
    }
  });

  test("the transcript and file changes are rebuildable", () => {
    for (const type of [
      "session.started",
      "session.updated",
      "session.compacted",
      "turn.user",
      "turn.assistant",
      "message.removed",
      "tool.call",
      "tool.result",
      "file.changed",
    ] as const) {
      expect(eventDataClass(type)).toBe("rebuildable");
    }
  });
});

describe("schema", () => {
  test("text and thoughts keep the clocks the backend reported", () => {
    const start = Date.parse("2026-10-22T10:00:00.000Z");
    const content = [
      { type: "thinking", text: "hmm", started_ms: start, ended_ms: start + 4200 },
      { type: "text", text: "answer", started_ms: start + 4200, ended_ms: start + 5000 },
    ];
    const e = parseEvent({
      ...base,
      type: "turn.assistant",
      data: { turn_id: "t1", content },
    });
    expect(e.data).toEqual({ turn_id: "t1", content });
  });

  test("valid fixture per event type parses", () => {
    for (const [type, data] of Object.entries(fixtures)) {
      const e = parseEvent({ ...base, type, data });
      expect(e.type as string).toBe(type);
      expect(e.data).toEqual(data as never);
    }
    expect([...EVENT_TYPES].sort() as unknown).toEqual(Object.keys(fixtures).sort());
  });

  test("unknown type rejected", () => {
    expect(safeParseEvent({ ...base, type: "nope", data: {} }).success).toBe(false);
  });

  test("collections that arrive over the wire are bounded", () => {
    const block = { type: "text", text: "x" };
    expect(() =>
      parseEvent({
        ...base,
        type: "turn.user",
        data: { turn_id: "t", content: Array.from({ length: 10_001 }, () => block) },
      }),
    ).toThrow();
  });

  test("tool.call keeps its declaration order and tolerates its absence", () => {
    // zod strips keys the schema does not declare, so this field only exists
    // because it was added to the schema. The round trip is the whole contract.
    const withOrder = parseEvent({
      ...base,
      type: "tool.call",
      data: { turn_id: "t1", call_id: "c1", tool: "bash", input: {}, order: 7 },
    });
    expect((withOrder.data as { order?: number }).order).toBe(7);

    const withoutOrder = parseEvent({
      ...base,
      type: "tool.call",
      data: { turn_id: "t1", call_id: "c1", tool: "bash", input: {} },
    });
    expect((withoutOrder.data as { order?: number }).order).toBeUndefined();
  });

  test("tool.call rejects a negative declaration order", () => {
    const r = safeParseEvent({
      ...base,
      type: "tool.call",
      data: { turn_id: "t1", call_id: "c1", tool: "bash", input: {}, order: -1 },
    });
    expect(r.success).toBe(false);
  });

  test("image requires exactly one of data/uri", () => {
    const img = (o: object) => ({ ...base, type: "turn.user", data: { turn_id: "t", content: [{ type: "image", mime: "image/png", ...o }] } });
    expect(() => parseEvent(img({}))).toThrow();
    expect(() => parseEvent(img({ data: "a", uri: "u" }))).toThrow();
    expect(parseEvent(img({ data: "a" })).type).toBe("turn.user");
    expect(parseEvent(img({ uri: "u" })).type).toBe("turn.user");
  });

  test("negative usage rejected", () => {
    const e = {
      ...base,
      type: "turn.assistant",
      data: { turn_id: "t", content: [], usage: { input: -1, output: 0 } },
    };
    expect(() => parseEvent(e)).toThrow();
  });

  test("extra data keys stripped", () => {
    const e = parseEvent({
      ...base,
      type: "session.ended",
      data: { reason: "completed", extra: "junk" },
    });
    expect(e.data).toEqual({ reason: "completed" });
    expect("extra" in e.data).toBe(false);
  });

  test("ts must be ISO-8601", () => {
    const e = (ts: string) => ({ ...base, ts, type: "session.ended", data: { reason: "completed" } });
    expect(() => parseEvent(e("yesterday"))).toThrow();
    expect(() => parseEvent(e("not a date"))).toThrow();
    expect(parseEvent(e("2026-10-08T03:00:00Z")).ts).toBe("2026-10-08T03:00:00Z");
    expect(parseEvent(e("2026-10-08T03:00:00+08:00")).ts).toBe("2026-10-08T03:00:00+08:00");
  });

  test("makeEvent defaults id and ts", () => {
    const e = makeEvent({
      session_id: "s",
      source: { backend: "b" },
      type: "session.ended",
      data: { reason: "completed" },
    });
    expect(e.id).toBeTruthy();
    expect(e.ts).toBeTruthy();
    const e2 = makeEvent({ ...e, ts: undefined });
    expect(e2.id! >= e.id!).toBe(true);
  });

  test("redact paths including wildcard", () => {
    const e = parseEvent({
      ...base,
      type: "turn.user",
      data: {
        turn_id: "t",
        content: [
          { type: "image", mime: "m", data: "SECRET" },
          { type: "text", text: "hello" },
        ],
      },
    });
    const r = redact(e, { paths: ["content.*.data"] });
    const content = (r.data as { content: { data?: string; text?: string }[] }).content;
    expect(content[0]!.data).toBe("[redacted]");
    expect(content[1]!.text).toBe("hello");
    expect(r.id).toBe(e.id);
  });

  test("redact patterns in nested strings", () => {
    const e = parseEvent({
      ...base,
      type: "tool.result",
      data: { call_id: "c", status: "ok", output: "key=AKIA" + "A".repeat(16) + " end" },
    });
    const r = redact(e, { patterns: DEFAULT_SECRET_PATTERNS });
    expect((r.data as { output: string }).output).toBe("key=[redacted] end");
  });

  test("redact does not mutate input", () => {
    const e: Event = parseEvent({
      ...base,
      type: "tool.result",
      data: { call_id: "c", status: "ok", output: "ghp_" + "a".repeat(36) },
    });
    const before = JSON.stringify(e);
    redact(e, { patterns: DEFAULT_SECRET_PATTERNS, paths: ["output"] });
    expect(JSON.stringify(e)).toBe(before);
  });
});

describe("sessionIdentity", () => {
  test("an ACP session and an HTTP session of the same agent share one identity", () => {
    // `opencode acp` drives OpenCode over stdio while `opencode serve` is
    // connected over HTTP; both name the same session, so both must resolve to
    // the identity that says they are one session.
    expect(sessionIdentity({ backend: "acp", agent: "opencode", native_id: "ses_x" })).toBe(
      "opencode:ses_x",
    );
    expect(sessionIdentity({ backend: "opencode", native_id: "ses_x" })).toBe("opencode:ses_x");
  });

  test("agents that merely share a session id stay apart", () => {
    expect(sessionIdentity({ backend: "acp", agent: "claude-code", native_id: "ses_x" })).toBe(
      "claude-code:ses_x",
    );
    expect(sessionIdentity({ backend: "opencode", native_id: "ses_x" })).not.toBe(
      sessionIdentity({ backend: "acp", agent: "claude-code", native_id: "ses_x" }),
    );
  });

  test("a source without a native id has no identity to share", () => {
    expect(sessionIdentity({ backend: "opencode" })).toBeUndefined();
    expect(sessionIdentity({ backend: "acp", agent: "opencode" })).toBeUndefined();
    expect(sessionIdentity({ backend: "opencode", native_id: "" })).toBeUndefined();
  });
});
