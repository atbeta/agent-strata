import { describe, expect, test } from "bun:test";
import {
  phaseShows,
  QUIET_FIGURE_MS,
  RECONNECT_GRACE_MS,
  runFacts,
  runPhase,
  STALL_AFTER_MS,
  STALL_DANGER_MS,
  type RunPhaseInput,
} from "./run-phase";

const NOW = 1_700_000_000_000;

/** A run that has said nothing at all yet. */
const base = (over: Partial<RunPhaseInput> = {}): RunPhaseInput => ({
  busy: true,
  now: NOW,
  ...over,
});

describe("naming the wait", () => {
  test("a session that is not busy has nothing to say", () => {
    const p = runPhase(base({ busy: false, lastEventAt: NOW - 60_000 }));
    expect(p.kind).toBe("idle");
    expect(phaseShows(p, "silent")).toBe(false);
    expect(phaseShows(p, "always")).toBe(false);
  });

  test("busy with nothing started is the model being waited on", () => {
    const p = runPhase(base());
    expect(p.kind).toBe("awaiting");
    expect(p.tone).toBe("muted");
    expect(phaseShows(p, "silent")).toBe(true);
  });

  test("a dead stream outranks everything the frozen view still claims", () => {
    const p = runPhase(base({ streamAlive: false, liveText: true, runningTool: "bash" }));
    expect(p.kind).toBe("offline");
    expect(p.tone).toBe("danger");
    expect(phaseShows(p, "silent")).toBe(true);
  });

  test("an error the browser is still repairing is not a dead connection", () => {
    // A laptop waking, a service restarting, a socket dropped and reopened:
    // `onerror` fires for all of them, and the transcript is still there. A red
    // line in that gap is the one thing this phase must not do.
    const p = runPhase(
      base({ streamAlive: false, lastFrameAt: NOW - (RECONNECT_GRACE_MS - 1), liveText: true }),
    );
    expect(p.kind).toBe("streaming");
  });

  test("an error with no frame since is a connection that really is down", () => {
    const p = runPhase(base({ streamAlive: false, lastFrameAt: NOW - RECONNECT_GRACE_MS }));
    expect(p.kind).toBe("offline");
  });

  test("a stream that never delivered a frame is dead the moment it errors", () => {
    expect(runPhase(base({ streamAlive: false })).kind).toBe("offline");
  });

  test("a live stream is never called broken, however long it has been quiet", () => {
    expect(runPhase(base({ streamAlive: true, lastFrameAt: NOW - 10 * 60_000 })).kind).toBe("awaiting");
  });

  test("an unknown stream is not a dead one", () => {
    expect(runPhase(base({ streamAlive: undefined })).kind).toBe("awaiting");
  });

  test("waiting on a person is never a stall, however long it sits", () => {
    const p = runPhase(base({ needsInput: true, lastEventAt: NOW - 10 * 60_000 }));
    expect(p.kind).toBe("needs-input");
    // The card above the composer already says it; only 「总是」 repeats it.
    expect(phaseShows(p, "silent")).toBe(false);
    expect(phaseShows(p, "always")).toBe(true);
  });

  test("a named retry outranks the silence that follows from it", () => {
    const p = runPhase(
      base({ retry: { attempt: 2, message: "overloaded" }, lastEventAt: NOW - 60_000 }),
    );
    expect(p.kind).toBe("retry");
    expect(p.label).toBe("run.phase.retry");
    expect(p.vars).toEqual({ n: 2 });
    expect(phaseShows(p, "silent")).toBe(true);
  });

  test("a first attempt has no number to report", () => {
    const p = runPhase(base({ retry: { attempt: 0, message: "overloaded" } }));
    expect(p.label).toBe("run.phase.retrying");
    expect(p.vars).toBeUndefined();
  });

  test("compaction is named, not counted as silence", () => {
    const p = runPhase(base({ compacting: true, lastEventAt: NOW - 60_000 }));
    expect(p.kind).toBe("compacting");
    expect(phaseShows(p, "silent")).toBe(true);
  });
});

describe("the silence", () => {
  test("a run that put something on screen and went quiet is named as nothing", () => {
    const p = runPhase(base({ lastEventAt: NOW - STALL_AFTER_MS, produced: true }));
    expect(p.kind).toBe("stalled");
    expect(p.tone).toBe("pending");
    expect(p.quietMs).toBe(STALL_AFTER_MS);
    expect(phaseShows(p, "silent")).toBe(true);
  });

  test("a run that has produced nothing yet is not called a stall", () => {
    // There is no output for "no new output" to be true of, so it keeps the
    // words it had while it was waiting. What it may not do is name the
    // model's state: the app cannot see that.
    const p = runPhase(base({ lastEventAt: NOW - STALL_AFTER_MS }));
    expect(p.kind).toBe("no-response");
    expect(p.label).toBe("run.phase.awaiting");
    expect(p.tone).toBe("pending");
    expect(p.quietMs).toBe(STALL_AFTER_MS);
    expect(phaseShows(p, "silent")).toBe(true);
  });

  test("a long silence earns the colour the reader has to look at", () => {
    expect(runPhase(base({ lastEventAt: NOW - STALL_DANGER_MS, produced: true })).tone).toBe("danger");
    expect(runPhase(base({ lastEventAt: NOW - STALL_DANGER_MS })).tone).toBe("danger");
  });

  test("under the threshold it is still only a wait", () => {
    expect(runPhase(base({ lastEventAt: NOW - (STALL_AFTER_MS - 1) })).kind).toBe("awaiting");
  });

  test("a cold open of a running session never invents a stall", () => {
    // No event and no run start: the app has no clock to stand behind.
    const p = runPhase(base());
    expect(p.kind).toBe("awaiting");
    expect(p.quietMs).toBeUndefined();
  });

  test("the silence is measured from the run's start when no event ever came", () => {
    const p = runPhase(base({ runStartedAt: NOW - 30_000 }));
    expect(p.kind).toBe("no-response");
    expect(p.quietMs).toBe(30_000);
  });

  test("the later of the two clocks wins, so an event resets the count", () => {
    const p = runPhase(base({ runStartedAt: NOW - 120_000, lastEventAt: NOW - 3_000 }));
    expect(p.kind).toBe("awaiting");
    expect(p.quietMs).toBeUndefined();
  });

  test("the threshold is the reader's", () => {
    expect(runPhase(base({ lastEventAt: NOW - 30_000, stallAfterMs: 60_000 })).kind).toBe("awaiting");
    expect(runPhase(base({ lastEventAt: NOW - 30_000, stallAfterMs: 10_000, produced: true })).kind).toBe("stalled");
  });

  test("a figure under five seconds is noise and is left off", () => {
    expect(runPhase(base({ lastEventAt: NOW - (QUIET_FIGURE_MS - 1) })).quietMs).toBeUndefined();
    expect(runPhase(base({ lastEventAt: NOW - QUIET_FIGURE_MS })).quietMs).toBe(QUIET_FIGURE_MS);
  });

  test("a clock ahead of the event's reads as zero, not a negative", () => {
    expect(runPhase(base({ lastEventAt: NOW + 5_000 })).quietMs).toBeUndefined();
  });
});

describe("work that is visibly happening", () => {
  test("a running tool names itself, and only 「总是」 draws it", () => {
    const p = runPhase(base({ runningTool: "bash" }));
    expect(p.kind).toBe("tool");
    expect(p.vars).toEqual({ tool: "bash" });
    expect(phaseShows(p, "silent")).toBe(false);
    expect(phaseShows(p, "always")).toBe(true);
  });

  test("prose and a thought are told apart", () => {
    expect(runPhase(base({ liveText: true })).kind).toBe("streaming");
    expect(runPhase(base({ liveThinking: true })).kind).toBe("thinking");
  });

  test("a silent tool call is still a stall, because the row cannot say so", () => {
    // The tool row's ticker counts the call; only this line can say that
    // nothing has arrived. A call in flight means the turn has a call, so this
    // run has put something on screen.
    const p = runPhase(base({ runningTool: "bash", lastEventAt: NOW - 60_000, produced: true }));
    expect(p.kind).toBe("stalled");
  });

  test("off draws nothing at all", () => {
    expect(phaseShows(runPhase(base()), "off")).toBe(false);
    expect(phaseShows(runPhase(base({ streamAlive: false })), "off")).toBe(false);
  });
});

describe("the evidence behind the line", () => {
  test("every field is a value the app received", () => {
    const facts = runFacts(
      base({
        lastEventAt: NOW - 4_000,
        lastEventType: "tool.call",
        lastFrameAt: NOW - 1_000,
        streamAlive: true,
        runStartedAt: NOW - 30_000,
        runningTool: "bash",
        queued: 2,
      }),
    );
    expect(facts.lastEventType).toBe("tool.call");
    expect(facts.lastEventAgoMs).toBe(4_000);
    expect(facts.lastFrameAgoMs).toBe(1_000);
    expect(facts.streamAlive).toBe(true);
    expect(facts.waitedMs).toBe(30_000);
    expect(facts.runningTool).toBe("bash");
    expect(facts.queued).toBe(2);
    expect(facts.busy).toBe(true);
  });

  test("what was never received is absent rather than zero", () => {
    const facts = runFacts(base());
    expect(facts.lastEventAgoMs).toBeUndefined();
    expect(facts.lastFrameAgoMs).toBeUndefined();
    expect(facts.streamAlive).toBeUndefined();
    expect(facts.waitedMs).toBeUndefined();
    expect(facts.queued).toBe(0);
    expect(facts.stallAfterMs).toBe(STALL_AFTER_MS);
  });

  test("a retry countdown needs a real instant behind it", () => {
    const real = runFacts(base({ retry: { attempt: 2, message: "x", next: NOW + 8_000 } }));
    expect(real.retryInMs).toBe(8_000);
    expect(real.attempt).toBe(2);
    expect(real.retryMessage).toBe("x");
    // A fixture's clock, or a server that disagrees about the epoch.
    const fake = runFacts(base({ retry: { attempt: 2, message: "x", next: 1_000 } }));
    expect(fake.retryInMs).toBeUndefined();
  });

  test("a retry already past its next attempt counts as due now", () => {
    expect(runFacts(base({ retry: { attempt: 1, message: "x", next: NOW - 5_000 } })).retryInMs).toBe(0);
  });
});
