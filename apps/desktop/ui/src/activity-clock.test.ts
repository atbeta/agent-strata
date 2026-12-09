import { beforeEach, describe, expect, test } from "bun:test";
import {
  clearRunStart,
  lastEventOf,
  lastFrameAt,
  noteRunStart,
  noteStreamEvent,
  noteStreamFrame,
  noteStreamRaw,
  resetActivityClock,
  runStartOf,
  setStreamAlive,
  streamAlive,
} from "./activity-clock";

const NOW = 1_700_000_000_000;

beforeEach(() => {
  resetActivityClock();
});

describe("a session's own clock", () => {
  test("an event is remembered with what it was", () => {
    noteStreamEvent({ session_id: "a", type: "tool.call" }, NOW);
    expect(lastEventOf("a")).toEqual({ at: NOW, type: "tool.call" });
  });

  test("another session's traffic says nothing about this one", () => {
    noteStreamEvent({ session_id: "b", type: "turn.assistant" }, NOW);
    expect(lastEventOf("a")).toBeUndefined();
  });

  test("an event with no session is not session activity", () => {
    noteStreamEvent({ type: "tool.progress" }, NOW);
    expect(lastEventOf("a")).toBeUndefined();
  });

  test("a dev server's output does not keep a stalled session looking alive", () => {
    noteStreamEvent({ session_id: "a", type: "dev.output" }, NOW);
    expect(lastEventOf("a")).toBeUndefined();
  });

  test("a sync's ticks describe an import, not a conversation", () => {
    noteStreamEvent({ session_id: "a", type: "sync.progress" }, NOW);
    expect(lastEventOf("a")).toBeUndefined();
  });

  test("the newest event wins", () => {
    noteStreamEvent({ session_id: "a", type: "tool.call" }, NOW);
    noteStreamEvent({ session_id: "a", type: "tool.result" }, NOW + 1_000);
    expect(lastEventOf("a")).toEqual({ at: NOW + 1_000, type: "tool.result" });
  });

  test("a clock that steps backwards cannot make silence look shorter", () => {
    noteStreamEvent({ session_id: "a", type: "tool.call" }, NOW);
    noteStreamEvent({ session_id: "a", type: "tool.result" }, NOW - 60_000);
    expect(lastEventOf("a")?.at).toBe(NOW);
  });
});

describe("the wire", () => {
  test("any frame proves the stream is delivering", () => {
    noteStreamFrame(NOW);
    expect(lastFrameAt()).toBe(NOW);
  });

  test("liveness is unknown until the stream says something", () => {
    expect(streamAlive()).toBeUndefined();
    setStreamAlive(true);
    expect(streamAlive()).toBe(true);
    setStreamAlive(false);
    expect(streamAlive()).toBe(false);
  });

  test("saying the same thing twice changes nothing", () => {
    setStreamAlive(false);
    setStreamAlive(false);
    expect(streamAlive()).toBe(false);
  });
});

describe("a run with no event to count from", () => {
  test("the start is marked once and not restarted", () => {
    noteRunStart("a", NOW);
    noteRunStart("a", NOW + 5_000);
    expect(runStartOf("a")).toBe(NOW);
  });

  test("a finished run stops counting", () => {
    noteRunStart("a", NOW);
    clearRunStart("a");
    expect(runStartOf("a")).toBeUndefined();
  });

  test("clearing a run that never started is not a change", () => {
    clearRunStart("a");
    expect(runStartOf("a")).toBeUndefined();
  });
});

describe("a raw frame, before anything has parsed it", () => {
  test("a partial message is the liveliest frame there is", () => {
    noteStreamRaw(JSON.stringify({ type: "turn.assistant", session_id: "a", data: { partial: true } }), NOW);
    expect(lastEventOf("a")).toEqual({ at: NOW, type: "turn.assistant" });
  });

  test("a frame that is not JSON is not a session's activity", () => {
    noteStreamRaw(": hb", NOW);
    expect(lastEventOf("a")).toBeUndefined();
  });

  test("a split frame is not a session's activity either", () => {
    noteStreamRaw('{"type":"tool.c', NOW);
    expect(lastEventOf("a")).toBeUndefined();
  });
});

describe("bounding what is remembered", () => {
  test("sessions nobody has written to for half an hour are forgotten", () => {
    noteStreamEvent({ session_id: "old", type: "tool.call" }, NOW);
    // Enough recent sessions to cross the cap, all of them newer.
    for (let i = 0; i < 401; i += 1) {
      noteStreamEvent({ session_id: `s${i}`, type: "tool.call" }, NOW + 60 * 60_000);
    }
    expect(lastEventOf("old")).toBeUndefined();
    expect(lastEventOf("s400")).toBeDefined();
  });

  test("when everything is recent the newest are the ones kept", () => {
    for (let i = 0; i < 401; i += 1) {
      noteStreamEvent({ session_id: `s${i}`, type: "tool.call" }, NOW + i);
    }
    expect(lastEventOf("s0")).toBeUndefined();
    expect(lastEventOf("s400")).toBeDefined();
  });
});
