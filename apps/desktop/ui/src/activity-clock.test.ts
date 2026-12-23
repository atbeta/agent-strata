import { beforeEach, describe, expect, test } from "bun:test";
import {
  lastEventOf,
  lastFrameAt,
  noteFrame,
  resetActivityClock,
  setStreamAlive,
  streamAlive,
} from "./activity-clock";

const NOW = 1_700_000_000_000;

beforeEach(() => {
  resetActivityClock();
});

describe("a session's own clock", () => {
  test("an event is remembered with what it was", () => {
    noteFrame({ session_id: "a", type: "tool.call" }, NOW);
    expect(lastEventOf("a")).toEqual({ at: NOW, type: "tool.call" });
  });

  test("another session's traffic says nothing about this one", () => {
    noteFrame({ session_id: "b", type: "turn.assistant" }, NOW);
    expect(lastEventOf("a")).toBeUndefined();
  });

  test("an event with no session is not session activity", () => {
    noteFrame({ type: "tool.progress" }, NOW);
    expect(lastEventOf("a")).toBeUndefined();
  });

  test("a dev server's output does not keep a stalled session looking alive", () => {
    noteFrame({ session_id: "a", type: "dev.output" }, NOW);
    expect(lastEventOf("a")).toBeUndefined();
  });

  test("a sync's ticks describe an import, not a conversation", () => {
    noteFrame({ session_id: "a", type: "sync.progress" }, NOW);
    expect(lastEventOf("a")).toBeUndefined();
  });

  test("the newest event wins", () => {
    noteFrame({ session_id: "a", type: "tool.call" }, NOW);
    noteFrame({ session_id: "a", type: "tool.result" }, NOW + 1_000);
    expect(lastEventOf("a")).toEqual({ at: NOW + 1_000, type: "tool.result" });
  });

  test("a clock that steps backwards cannot make silence look shorter", () => {
    noteFrame({ session_id: "a", type: "tool.call" }, NOW);
    noteFrame({ session_id: "a", type: "tool.result" }, NOW - 60_000);
    expect(lastEventOf("a")?.at).toBe(NOW);
  });

  test("the value read is the newest one, published or not", () => {
    // The signal republishes at most once a second; a reader asking in between
    // still has to be told the truth rather than the last published copy.
    noteFrame({ session_id: "a", type: "tool.call" }, NOW);
    noteFrame({ session_id: "a", type: "tool.result" }, NOW + 500);
    expect(lastEventOf("a")).toEqual({ at: NOW + 500, type: "tool.result" });
  });
});

describe("the wire", () => {
  test("any frame proves the stream is delivering", () => {
    noteFrame({ session_id: "a", type: "tool.call" }, NOW);
    expect(lastFrameAt()).toBe(NOW);
  });

  test("a frame with no session, and one nothing could parse, both count", () => {
    // The service's heartbeat is an SSE comment and never reaches `onmessage`,
    // so the frames that do arrive are the only proof the wire is up.
    noteFrame(undefined, NOW);
    expect(lastFrameAt()).toBe(NOW);
    noteFrame(undefined, NOW + 1_000);
    expect(lastFrameAt()).toBe(NOW + 1_000);
    expect(lastEventOf("a")).toBeUndefined();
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

describe("bounding what is remembered", () => {
  test("sessions nobody has written to for half an hour are forgotten", () => {
    noteFrame({ session_id: "old", type: "tool.call" }, NOW);
    // Enough recent sessions to cross the cap, all of them newer.
    for (let i = 0; i < 401; i += 1) {
      noteFrame({ session_id: `s${i}`, type: "tool.call" }, NOW + 60 * 60_000);
    }
    expect(lastEventOf("old")).toBeUndefined();
    expect(lastEventOf("s400")).toBeDefined();
  });

  test("when everything is recent the newest are the ones kept", () => {
    for (let i = 0; i < 401; i += 1) {
      noteFrame({ session_id: `s${i}`, type: "tool.call" }, NOW + i);
    }
    expect(lastEventOf("s0")).toBeUndefined();
    expect(lastEventOf("s400")).toBeDefined();
  });
});

test("a JSON wire heartbeat advances the wire clock without touching any session clock", () => {
  noteFrame({ session_id: "s", type: "tool.call" }, NOW + 1000);
  const sessionBefore = lastEventOf("s");
  noteFrame({ type: "service.heartbeat" }, NOW + 10_000);
  expect(lastFrameAt()).toBe(NOW + 10_000);
  expect(lastEventOf("s")).toEqual(sessionBefore);
});
