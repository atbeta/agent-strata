import { describe, expect, test } from "bun:test";
import {
  phaseShows,
  QUIET_FIGURE_MS,
  QUIET_NOTICE_MS,
  RECONNECT_GRACE_MS,
  runFacts,
  runPhase,
  type RunPhaseInput,
} from "./run-phase";

const NOW = 1_700_000_000_000;
const base = (over: Partial<RunPhaseInput> = {}): RunPhaseInput => ({ busy: true, now: NOW, ...over });

describe("the activity bar phase rules", () => {
  test("an idle session says nothing in every mode", () => {
    const p = runPhase(base({ busy: false, lastEventAt: NOW - 60_000 }));
    expect(p.kind).toBe("idle");
    for (const mode of ["off", "alerts", "always"] as const) expect(phaseShows(p, mode)).toBe(false);
  });

  test("always mode stays steady across every running phase; alerts shows alerts and long silence; off never shows", () => {
    const cases: Array<[RunPhaseInput, boolean, boolean]> = [
      // [input, shownInAlways, shownInAlerts]
      [base({ lastEventAt: NOW - 1_000 }), true, false], // awaiting
      [base({ produced: true, lastEventAt: NOW - 45_000 }), true, false], // working
      [base({ produced: true, lastEventAt: NOW - (QUIET_NOTICE_MS - 1_000) }), true, false], // quiet below threshold
      [base({ produced: true, runningTool: "bash", lastEventAt: NOW - QUIET_NOTICE_MS }), true, true], // long silence
      [base({ liveThinking: true }), true, false],
      [base({ liveText: true }), true, false],
      [base({ runningTool: "bash" }), true, false],
      [base({ compacting: true }), true, false],
      [base({ streamAlive: false }), true, true],
      [base({ retry: { attempt: 1, message: "x" } }), true, true],
      [base({ needsInput: true }), true, true],
    ];
    for (const [input, alwaysShown, alertShown] of cases) {
      const p = runPhase(input);
      expect(phaseShows(p, "off")).toBe(false);
      expect(phaseShows(p, "always")).toBe(alwaysShown);
      expect(phaseShows(p, "alerts")).toBe(alertShown);
    }
  });

  test("a dead stream outranks tools and input, and a recent frame stays inside reconnect grace", () => {
    expect(runPhase(base({ streamAlive: false, liveText: true, runningTool: "bash", needsInput: true })).kind).toBe("offline");
    expect(runPhase(base({ streamAlive: false })).tone).toBe("danger");
    expect(runPhase(base({ streamAlive: false, lastFrameAt: NOW - (RECONNECT_GRACE_MS - 1), liveText: true })).kind).toBe("streaming");
    expect(runPhase(base({ streamAlive: false, lastFrameAt: NOW - RECONNECT_GRACE_MS })).kind).toBe("offline");
    expect(runPhase(base({ streamAlive: true, lastFrameAt: NOW - 10 * 60_000 })).kind).toBe("awaiting");
    expect(runPhase(base({ streamAlive: undefined })).kind).toBe("awaiting");
  });

  test("needs-input separates permission approval from an answer and never changes to error", () => {
    const auth = runPhase(base({ needsInput: true, pendingAuth: true, lastEventAt: NOW - 10 * 60_000 }));
    expect(auth.kind).toBe("needs-input");
    expect(auth.label).toBe("run.phase.needsAuth");
    expect(auth.tone).toBe("pending");
    expect(phaseShows(auth, "alerts")).toBe(true);

    const reply = runPhase(base({ needsInput: true, pendingAuth: false }));
    expect(reply.label).toBe("run.phase.needsReply");
  });

  test("retry and compaction are named from backend facts", () => {
    const retry = runPhase(base({ retry: { attempt: 2, message: "overloaded" }, lastEventAt: NOW - 60_000 }));
    expect(retry.kind).toBe("retry");
    expect(retry.vars).toEqual({ n: 2 });
    expect(runPhase(base({ retry: { attempt: 0, message: "x" } })).label).toBe("run.phase.retrying");

    const compact = runPhase(base({ compacting: true, lastEventAt: NOW - 60_000 }));
    expect(compact.kind).toBe("compacting");
    expect(compact.tone).toBe("live");
  });

  test("a running tool never turns warning or danger however long it has been quiet", () => {
    for (const ms of [0, 30_000, 90_000, 10 * 60_000]) {
      const p = runPhase(base({ runningTool: "bash", lastEventAt: NOW - ms, produced: true }));
      expect(p.kind).toBe("tool");
      expect(p.tone).toBe("live");
      expect(p.vars).toEqual({ tool: "bash" });
    }
  });

  test("long silence in normal work never changes tone to warning or danger", () => {
    const produced = runPhase(base({ lastEventAt: NOW - QUIET_NOTICE_MS * 5, produced: true }));
    expect(produced.kind).toBe("working");
    expect(produced.label).toBe("run.bar.running");
    expect(produced.tone).toBe("live");

    const fresh = runPhase(base({ lastEventAt: NOW - QUIET_NOTICE_MS * 5 }));
    expect(fresh.kind).toBe("awaiting");
    expect(fresh.label).toBe("run.phase.awaiting");
    expect(fresh.tone).toBe("muted");
    expect(fresh.tone).not.toBe("pending");
    expect(fresh.tone).not.toBe("danger");
  });

  test("prose and thought are distinct stages; quietMs math uses the newer clock and omits short figures", () => {
    expect(runPhase(base({ liveText: true })).kind).toBe("streaming");
    expect(runPhase(base({ liveThinking: true })).kind).toBe("thinking");
    expect(runPhase(base({ runStartedAt: NOW - 30_000 })).quietMs).toBe(30_000);
    expect(runPhase(base({ runStartedAt: NOW - 120_000, lastEventAt: NOW - 3_000 })).quietMs).toBe(3_000);
    expect(runPhase(base({ lastEventAt: NOW - (QUIET_FIGURE_MS - 1) })).quietMs).toBeUndefined();
    expect(runPhase(base({ lastEventAt: NOW - QUIET_FIGURE_MS })).quietMs).toBe(QUIET_FIGURE_MS);
    expect(runPhase(base({ lastEventAt: NOW + 5_000 })).quietMs).toBeUndefined();
    expect(runPhase(base()).quietMs).toBeUndefined();
    expect(runPhase(base({ lastEventAt: NOW - 10_000 })).runMs).toBeUndefined();
    expect(runPhase(base({ runStartedAt: NOW - 20_000, lastEventAt: NOW - 2_000 })).runMs).toBe(20_000);
  });
});

describe("run facts", () => {
  test("received values are kept and missing clocks are omitted", () => {
    const facts = runFacts(
      base({
        lastEventAt: NOW - 4_000,
        lastEventType: "tool.call",
        lastFrameAt: NOW - 2_000,
        streamAlive: true,
        runStartedAt: NOW - 30_000,
        runningTool: "bash",
        queued: 2,
      }),
    );
    expect(facts).toMatchObject({
      lastEventType: "tool.call",
      lastEventAgoMs: 4_000,
      lastFrameAgoMs: 2_000,
      streamAlive: true,
      waitedMs: 30_000,
      runningTool: "bash",
      queued: 2,
      busy: true,
    });

    const empty = runFacts(base());
    expect(empty.lastEventAgoMs).toBeUndefined();
    expect(empty.lastFrameAgoMs).toBeUndefined();
    expect(empty.waitedMs).toBeUndefined();
  });

  test("retry countdown requires a real epoch and clamps overdue retries to zero", () => {
    const real = runFacts(base({ retry: { attempt: 2, message: "x", next: NOW + 8_000 } }));
    expect(real.retryInMs).toBe(8_000);
    expect(runFacts(base({ retry: { attempt: 2, message: "x", next: 1_000 } })).retryInMs).toBeUndefined();
    expect(runFacts(base({ retry: { attempt: 1, message: "x", next: NOW - 5_000 } })).retryInMs).toBe(0);
  });
});
