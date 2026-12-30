import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PluginContext, ToolCallRequest } from "@agent-strata/plugin-sdk";
import type { SessionView } from "@agent-strata/projector";
import { ScheduleEngine, type EngineDeps } from "../src/engine";
import { firstAt, nextClockAt, parseClock, parseWeekly, type Schedule } from "../src/model";
import { reconcileSchedulePermissions } from "../src/permissions";
import { ScheduleRunsFile } from "../src/runs-file";
import { SchedulesFile } from "../src/schedules-file";
import { createSchedulePlugin, manifest } from "../src/index";

const CALLER = "opencode:caller";
const OTHER = "opencode:other";
const WS = "/repo";

let NOW = Date.parse("2026-11-19T10:00:00");

const ctxOf = (dir: string): PluginContext =>
  ({
    pluginId: "schedule",
    resolveSession: (id: string) => (id.includes(":") ? id : `opencode:${id}`),
    dataDir: dir,
    config: {},
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    emit: () => {},
  }) as unknown as PluginContext;

function view(busy = false): SessionView {
  return {
    session_id: CALLER,
    backend: "opencode",
    workspace: WS,
    title: "standup",
    status: "active",
    busy,
    turns: [],
    orphans: [],
    pending_permissions: [],
    pending_questions: [],
    files_changed: [],
    totals: {},
  } as unknown as SessionView;
}

interface ControlCalls {
  created: { connectionId: string; title?: string; directory?: string }[];
  prompted: { sessionId: string; text: string }[];
}

function control(calls: ControlCalls = { created: [], prompted: [] }, busyIds: string[] = ["conn1"]) {
  return {
    calls,
    connections: () => busyIds.map((id) => ({ id, agent: "opencode", canPrompt: true })),
    connectionOf: (sessionId: string) => (sessionId === CALLER ? "conn1" : undefined),
    create: async (opts: { connectionId: string; title?: string; directory?: string }) => {
      calls.created.push(opts);
      return { sessionId: "opencode:sched_new" };
    },
    prompt: async (sessionId: string, text: string) => {
      calls.prompted.push({ sessionId, text });
    },
  };
}

function engineDeps(dir: string, over: Partial<EngineDeps> = {}): EngineDeps {
  const calls: ControlCalls = { created: [], prompted: [] };
  return {
    file: new SchedulesFile(join(dir, "schedules.json")),
    control: control(calls),
    view: () => view(false),
    workspaceOf: () => WS,
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    emit: () => {},
    now: () => NOW,
    catchupWindowMs: 30 * 60 * 1000,
    ...over,
  } as EngineDeps;
}

function seed(dir: string, over: Partial<Schedule>): Schedule {
  const s: Schedule = {
    id: `sch_${Math.random().toString(16).slice(2, 8)}`,
    name: "nightly",
    prompt: "do the thing",
    created_by: CALLER,
    created_at: new Date(NOW).toISOString(),
    enabled: true,
    when: { kind: "at", at: NOW - 1000 },
    target: { kind: "session", session_id: CALLER },
    next_at: new Date(NOW - 1000).toISOString(),
    ...over,
  };
  new SchedulesFile(join(dir, "schedules.json")).mutate((all) => {
    const i = all.findIndex((x) => x.id === s.id);
    if (i >= 0) all[i] = s;
    else all.push(s);
  });
  return s;
}

describe("model", () => {
  test("parseClock and parseWeekly accept the spelled formats only", () => {
    expect(parseClock("9:30")).toEqual({ hour: 9, minute: 30 });
    expect(parseWeekly("fri 18:00")).toEqual({ weekday: 5, hour: 18, minute: 0 });
    expect(parseWeekly("fri, mon, wed, mon 9:05")).toEqual({
      weekday: 1,
      weekdays: [1, 3, 5],
      hour: 9,
      minute: 5,
    });
    expect(() => parseClock("25:00")).toThrow();
    expect(() => parseWeekly("someday 10:00")).toThrow();
    expect(() => parseWeekly("mon,funday 10:00")).toThrow();
  });

  test("daily/weekly pick the next local occurrence strictly after now", () => {
    // NOW = 2026-11-19T10:00 local? Date used local time — pin via constructor args.
    const after = new Date(2026, 10, 19, 10, 0, 0); // a Thursday in local time
    const daily = nextClockAt({ kind: "daily", hour: 9, minute: 0 }, after);
    expect(new Date(daily!).getHours()).toBe(9);
    expect(daily! > after.getTime()).toBe(true);
    const weekly = nextClockAt({ kind: "weekly", weekday: 4, hour: 10, minute: 0 }, after);
    const d = new Date(weekly!);
    expect(d.getDay()).toBe(4); // Thursday
    expect(weekly! > after.getTime()).toBe(true);

    // Multi-weekday picks the soonest day strictly after `after`:
    // Thursday 10:00 -> Mon/Fri 09:00 lands on Friday (tomorrow) at 09:00.
    const multiNext = nextClockAt(
      { kind: "weekly", weekday: 1, weekdays: [1, 5], hour: 9, minute: 0 },
      after,
    );
    const m = new Date(multiNext!);
    expect(m.getDay()).toBe(5);
    expect(m.getDate()).toBe(20);
    expect(m.getHours()).toBe(9);

    // Thursday 10:00 -> Mon/Thu 10:00 has passed today's Thu slot, so Monday comes before next Thursday.
    const multiWrap = nextClockAt(
      { kind: "weekly", weekday: 1, weekdays: [1, 4], hour: 10, minute: 0 },
      after,
    );
    const w = new Date(multiWrap!);
    expect(w.getDay()).toBe(1);
    expect(w.getDate()).toBe(23);
  });

  test("firstAt arms a one-shot, an interval from now, a clock at its next beat", () => {
    expect(firstAt({ kind: "at", at: NOW + 5000 }, NOW)).toBe(NOW + 5000);
    expect(firstAt({ kind: "every", everyMs: 60000 }, NOW)).toBe(NOW + 60000);
  });
});

describe("engine", () => {
  test("a due one-shot prompts its session with the scheduled marker and retires", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sched-"));
    const calls: ControlCalls = { created: [], prompted: [] };
    const deps = engineDeps(dir, { control: control(calls) });
    const s = seed(dir, {});
    const engine = new ScheduleEngine(deps);
    await engine.runDue(false);
    await engine.stop();

    expect(calls.prompted).toHaveLength(1);
    expect(calls.prompted[0]!.sessionId).toBe(CALLER);
    expect(calls.prompted[0]!.text).toMatch(/^\[scheduled: nightly\] \[run: run_[a-f0-9]+]\n\ndo the thing$/);
    const saved = deps.file.load().find((x) => x.id === s.id)!;
    expect(saved.enabled).toBe(false);
    expect(saved.next_at).toBeNull();
    expect(saved.last_result).toBe("ok");
  });

  test("a busy session is skipped, not queued, and the interval moves on", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sched-"));
    const calls: ControlCalls = { created: [], prompted: [] };
    const deps = engineDeps(dir, {
      control: control(calls),
      view: () => view(true),
    });
    const s = seed(dir, { when: { kind: "every", everyMs: 3600000 } });
    const engine = new ScheduleEngine(deps);
    await engine.runDue(false);
    await engine.runDue(false); // a second due pass must not send anything either
    await engine.stop();

    expect(calls.prompted).toHaveLength(0);
    const saved = deps.file.load().find((x) => x.id === s.id)!;
    expect(saved.last_result).toBe("skipped-busy");
    expect(Date.parse(saved.next_at!)).toBeGreaterThan(NOW);
  });

  test("a successful fire after a busy skip does not inherit the skip note or code", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sched-"));
    const calls: ControlCalls = { created: [], prompted: [] };
    let busy = true;
    const deps = engineDeps(dir, {
      control: control(calls),
      view: () => view(busy),
    });
    const s = seed(dir, { when: { kind: "every", everyMs: 3600000 } });
    const engine = new ScheduleEngine(deps);
    await engine.runDue(false);
    busy = false;
    await engine.runNow(s.id);
    await engine.stop();

    const saved = deps.file.load().find((x) => x.id === s.id)!;
    expect(saved.last_result).toBe("ok");
    expect(saved.last_note).toBeUndefined();
    expect(saved.last_code).toBeUndefined();
  });

  test("a session parked on a person is skipped as waiting, not busy", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sched-"));
    const calls: ControlCalls = { created: [], prompted: [] };
    const deps = engineDeps(dir, {
      control: control(calls),
      view: () => ({
        ...view(true),
        pending_questions: [{ request_id: "q1" }],
      } as unknown as SessionView),
    });
    const s = seed(dir, { when: { kind: "every", everyMs: 3600000 } });
    const engine = new ScheduleEngine(deps);
    await engine.runDue(false);
    await engine.stop();

    expect(calls.prompted).toHaveLength(0);
    const saved = deps.file.load().find((x) => x.id === s.id)!;
    expect(saved.last_result).toBe("skipped-waiting");
    expect(saved.last_note).toContain("waiting on a person");
  });

  test("a fire does not prompt a target outside the creator's workspace", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sched-"));
    const calls: ControlCalls = { created: [], prompted: [] };
    const deps = engineDeps(dir, {
      control: control(calls),
      // the caller sits in /repo; the target lives in another repository
      view: (id: string) => ({
        ...view(false),
        session_id: id,
        workspace: id === CALLER ? WS : "/other-repo",
      }),
      workspaceOf: (id: string) => (id === CALLER ? WS : undefined),
    });
    const s = seed(dir, { target: { kind: "session", session_id: OTHER } });
    const engine = new ScheduleEngine(deps);
    await engine.runDue(false);
    await engine.stop();

    expect(calls.prompted).toHaveLength(0);
    const saved = deps.file.load().find((x) => x.id === s.id)!;
    expect(saved.last_result).toBe("failed");
    expect(saved.enabled).toBe(false);
  });

  test("startup catch-up: inside the window it fires once late; past it, missed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sched-"));
    const calls: ControlCalls = { created: [], prompted: [] };
    const deps = engineDeps(dir, { control: control(calls) });
    const recent = seed(dir, { next_at: new Date(NOW - 10 * 60 * 1000).toISOString() });
    const stale = seed(dir, {
      id: "sch_stale",
      name: "stale",
      when: { kind: "every", everyMs: 3600000 },
      next_at: new Date(NOW - 2 * 60 * 60 * 1000).toISOString(),
    });
    const engine = new ScheduleEngine(deps);
    await engine.start();
    await engine.stop();

    expect(calls.prompted).toHaveLength(1);
    const all = deps.file.load();
    expect(all.find((x) => x.id === recent.id)!.last_result).toBe("late");
    const staleRow = all.find((x) => x.id === stale.id)!;
    expect(staleRow.last_result).toBe("missed");
    expect(Date.parse(staleRow.next_at!)).toBeGreaterThan(NOW); // advanced, not replayed
  });

  test("a new_session target creates then prompts on the caller's connection", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sched-"));
    const calls: ControlCalls = { created: [], prompted: [] };
    const deps = engineDeps(dir, { control: control(calls) });
    seed(dir, { target: { kind: "new_session" } });
    const engine = new ScheduleEngine(deps);
    await engine.runDue(false);
    await engine.stop();

    expect(calls.created).toEqual([{ connectionId: "conn1", title: "schedule: nightly", directory: WS }]);
    expect(calls.prompted[0]!.sessionId).toBe("opencode:sched_new");
    expect(calls.prompted[0]!.text).toContain("[scheduled: nightly]");
  });

  test("a backend failure records failed, never crashes the loop", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sched-"));
    const broken = control({ created: [], prompted: [] });
    broken.prompt = async () => {
      throw new Error("backend offline");
    };
    const deps = engineDeps(dir, { control: broken });
    const s = seed(dir, {});
    const engine = new ScheduleEngine(deps);
    await engine.runDue(false);
    await engine.stop();

    const saved = deps.file.load().find((x) => x.id === s.id)!;
    expect(saved.last_result).toBe("failed");
    expect(saved.last_note).toContain("backend offline");
  });

  test("an unreadable target session disables the schedule instead of looping failures", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sched-"));
    const calls: ControlCalls = { created: [], prompted: [] };
    const deps = engineDeps(dir, {
      control: control(calls),
      view: () => {
        throw new Error("gone");
      },
    });
    const s = seed(dir, { when: { kind: "every", everyMs: 60000 } });
    const engine = new ScheduleEngine(deps);
    await engine.runDue(false);
    await engine.runDue(false);
    await engine.stop();

    expect(calls.prompted).toHaveLength(0);
    const saved = deps.file.load().find((x) => x.id === s.id)!;
    expect(saved.enabled).toBe(false);
    expect(saved.last_result).toBe("failed");
  });
});

describe("application routes and run history", () => {
  test("a manual run records history without advancing or retiring the schedule", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sched-"));
    const calls: ControlCalls = { created: [], prompted: [] };
    const runs = new ScheduleRunsFile(join(dir, "runs.json"));
    const deps = engineDeps(dir, { control: control(calls), runs });
    const nextAt = new Date(NOW + 3_600_000).toISOString();
    const s = seed(dir, {
      when: { kind: "at", at: NOW + 3_600_000 },
      next_at: nextAt,
      enabled: false,
    });
    const engine = new ScheduleEngine(deps);
    await engine.runNow(s.id);
    await engine.stop();

    expect(calls.prompted).toHaveLength(1);
    expect(deps.file.load()[0]).toMatchObject({ enabled: false, next_at: nextAt, last_result: "ok" });
    expect(runs.load()).toHaveLength(1);
    expect(runs.load()[0]).toMatchObject({ schedule_id: s.id, trigger: "manual", result: "ok", session_id: CALLER });
  });

  test("a poll skips candidates, a handoff and a workspace lookup reach beyond the global page", async () => {
    const sessions = Array.from({ length: 201 }, (_, i) => ({ session_id: `s${i}`, workspace: WS }));
    sessions.push({ session_id: OTHER, workspace: "/other" });
    let reads = 0;
    const p = createSchedulePlugin({
      control: control(),
      view: () => view(false),
      workspaceOf: () => WS,
      workspaces: async () => [WS, "/other"],
      listSessions: ({ sessionId, workspace, limit }) => {
        reads++;
        return sessions.filter((s) => (!workspace || workspace === s.workspace) &&
          (!sessionId || sessionId === s.session_id)).slice(0, limit);
      },
    });
    await p.initialize(ctxOf(mkdtempSync(join(tmpdir(), "sched-"))));
    try {
      const read = async (query: string) => {
        const url = new URL("/schedules" + query, "http://x");
        const response = await p.route!(new Request(url), url.pathname);
        return (await response!.json() as { candidates: typeof sessions }).candidates;
      };
      expect(await read("?candidates=0")).toEqual([]);
      expect(reads).toBe(0);
      expect(await read("/candidates?session=" + encodeURIComponent(OTHER))).toEqual([sessions.at(-1)!]);
      expect(await read("/candidates?workspace=/other")).toEqual([sessions.at(-1)!]);
      expect(await read("/candidates?workspace=/repo")).toHaveLength(201);
    } finally {
      await p.shutdown();
    }
  });

  test("repeated targets share a title lookup only for the current response", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sched-"));
    seed(dir, { id: "sch_a", enabled: false });
    seed(dir, { id: "sch_b", enabled: false });
    let reads = 0;
    const p = createSchedulePlugin({
      control: control(),
      view: () => ({ ...view(), title: String(++reads) }),
      workspaceOf: () => WS,
      workspaces: async () => [WS],
      listSessions: () => [],
    });
    await p.initialize(ctxOf(dir));
    try {
      for (const title of ["1", "2"]) {
        const response = await p.route!(new Request("http://x"), "/schedules");
        const data = await response!.json() as { schedules: { target_title: string }[] };
        expect(data.schedules.map((row) => row.target_title)).toEqual([title, title]);
      }
    } finally {
      await p.shutdown();
    }
  });

  test("the application route creates with an explicit workspace and lists global history", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sched-"));
    const calls: ControlCalls = { created: [], prompted: [] };
    const p = createSchedulePlugin({
      control: control(calls),
      view: () => view(false),
      workspaceOf: (id) => (id === CALLER ? WS : undefined),
      workspaces: async () => [WS],
      listSessions: () => [{ session_id: CALLER, title: "standup", workspace: WS }],
    });
    await p.initialize(ctxOf(dir));
    const made = await p.route!(
      new Request("http://x", {
        method: "POST",
        body: JSON.stringify({ name: "app", prompt: "p", daily: "09:30", workspace: WS, new_session: true }),
      }),
      "/schedules",
    );
    expect(made!.status).toBe(200);
    const created = (await made!.json()) as { schedule: Schedule };
    expect(created.schedule).toMatchObject({ created_by: "", workspace: WS, target: { kind: "new_session" } });

    await p.route!(new Request("http://x", { method: "POST" }), `/schedules/${created.schedule.id}/run`);
    const listed = await p.route!(new Request("http://x"), "/schedules");
    const body = (await listed!.json()) as { schedules: Schedule[]; runs: { trigger: string; session_id?: string }[] };
    expect(body.schedules[0]!.workspace).toBe(WS);
    expect(body.runs[0]).toMatchObject({ trigger: "manual", session_id: "opencode:sched_new" });
    expect(calls.created[0]).toMatchObject({ directory: WS, connectionId: "conn1" });
    await p.shutdown();
  });

  test("an unchanged workspace is accepted once its directory is no longer known", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sched-"));
    let known = [WS];
    const p = createSchedulePlugin({
      control: control(),
      view: () => view(false),
      workspaceOf: () => WS,
      workspaces: async () => known,
      listSessions: () => [],
    });
    await p.initialize(ctxOf(dir));
    const made = await p.route!(
      new Request("http://x", {
        method: "POST",
        body: JSON.stringify({ name: "app", prompt: "p", daily: "09:30", workspace: WS, new_session: true }),
      }),
      "/schedules",
    );
    expect(made!.status).toBe(200);
    const id = ((await made!.json()) as { schedule: Schedule }).schedule.id;

    // The project is gone from the list the app knows. Saving the schedule as
    // it stands must still work — otherwise the only way out is deleting it.
    known = [];
    const kept = await p.route!(
      new Request("http://x", { method: "PUT", body: JSON.stringify({ prompt: "p2", workspace: WS }) }),
      `/schedules/${id}`,
    );
    expect(kept!.status).toBe(200);
    expect(((await kept!.json()) as { schedule: Schedule }).schedule.prompt).toBe("p2");

    // Moving it is different: a new directory has to exist.
    const moved = await p.route!(
      new Request("http://x", { method: "PUT", body: JSON.stringify({ workspace: "/gone" }) }),
      `/schedules/${id}`,
    );
    expect(moved!.status).toBe(400);
    expect(((await moved!.json()) as { error: string }).error).toContain("unknown workspace");
    await p.shutdown();
  });

  test("the application route refuses an unknown workspace", async () => {
    const { p } = await (async () => {
      const dir = mkdtempSync(join(tmpdir(), "sched-"));
      const p = createSchedulePlugin({
        control: control(),
        view: () => view(false),
        workspaceOf: () => WS,
        workspaces: async () => [WS],
        listSessions: () => [],
      });
      await p.initialize(ctxOf(dir));
      return { p };
    })();
    const made = await p.route!(
      new Request("http://x", {
        method: "POST",
        body: JSON.stringify({ name: "app", prompt: "p", daily: "09:30", workspace: "/other", new_session: true }),
      }),
      "/schedules",
    );
    expect(made!.status).toBe(400);
    await p.shutdown();
  });
});

describe("permission reconciliation", () => {
  test("a tool ask preceding its frame is shown only on the latest scheduled turn", () => {
    const runs = new ScheduleRunsFile(join(mkdtempSync(join(tmpdir(), "sched-")), "runs.json"));
    const session = view(true);
    for (const id of ["prior", "current"]) {
      runs.append({
        id, schedule_id: "sch", trigger: "manual", result: "ok",
        ran_at: new Date(NOW).toISOString(), session_id: CALLER,
      });
      session.turns.push({
        turn_id: id, user: [{ type: "text", text: `[scheduled: task] [run: ${id}]\n\ngo` }],
        assistant: [], tool_calls: [],
      });
    }
    const live = { pendingToolAsk: () => ({ request_id: "ask", tool: "shell" }) };
    expect(reconcileSchedulePermissions(runs, () => session, NOW, live)).toBe(true);
    expect(runs.load()[0]!.execution_status).toBeUndefined();
    expect(runs.load()[1]).toMatchObject({
      execution_status: "waiting-permission", permission_request_id: "ask", permission_tool: "shell",
    });
    session.turns[1]!.tool_calls.push({
      call_id: "c", tool: "bash", status: "error", input: {},
      permission: { request_id: "ask", decision: "deny", by: "user" },
    });
    expect(reconcileSchedulePermissions(runs, () => session, NOW)).toBe(true);
    expect(runs.load()[1]).toMatchObject({ execution_status: "permission-denied", permission_request_id: "ask" });
  });

  test("a live ask past the cutoff uses the pending index and records its final decision", () => {
    const runs = new ScheduleRunsFile(join(mkdtempSync(join(tmpdir(), "sched-")), "runs.json"));
    runs.append({
      id: "run_long", schedule_id: "sch_long", trigger: "schedule", result: "ok",
      session_id: CALLER, ran_at: new Date(NOW).toISOString(),
    });
    let reads = 0;
    const permission: { request_id: string; decision?: "deny" } = { request_id: "p" };
    const read = () => {
      reads++;
      const session = view(true);
      session.turns.push({
        turn_id: "t", user: [{ type: "text", text: "[scheduled: task] [run: run_long]\n\ngo" }],
        assistant: [], tool_calls: [{ call_id: "c", tool: "read", status: "pending", input: {}, permission }],
      });
      return session;
    };
    expect(reconcileSchedulePermissions(runs, read, NOW)).toBe(true);
    for (const minute of [30, 31, 60]) {
      expect(reconcileSchedulePermissions(runs, read, NOW + minute * 60_000,
        { isPending: (session, id) => session === CALLER && id === "p" })).toBe(false);
    }
    expect(reads).toBe(1);
    expect(runs.load()[0]!.execution_status).toBe("waiting-permission");
    permission.decision = "deny";
    expect(reconcileSchedulePermissions(runs, read, NOW + 61 * 60_000, { isPending: () => false })).toBe(true);
    expect(runs.load()[0]!.execution_status).toBe("permission-denied");
    expect(reconcileSchedulePermissions(runs, read, NOW + 62 * 60_000)).toBe(false);
    expect(reads).toBe(2);
  });

  test("a stale wait is cleared once, even with the old unchecked flag", () => {
    const runs = new ScheduleRunsFile(join(mkdtempSync(join(tmpdir(), "sched-")), "runs.json"));
    runs.append({
      id: "run_stale", schedule_id: "sch_stale", trigger: "schedule", result: "ok",
      session_id: CALLER, ran_at: new Date(NOW).toISOString(), permission_checked: false,
      execution_status: "waiting-permission", permission_request_id: "old",
    });
    let reads = 0;
    const read = () => {
      reads++;
      const session = view(true);
      session.turns.push({
        turn_id: "t", user: [{ type: "text", text: "[scheduled: task] [run: run_stale]\n\ngo" }],
        assistant: [], tool_calls: [],
      });
      session.pending_permissions.push({ request_id: "old" });
      return session;
    };
    expect(reconcileSchedulePermissions(runs, read, NOW + 30 * 60_000)).toBe(true);
    expect(runs.load()[0]!.execution_status).toBeUndefined();
    expect(reconcileSchedulePermissions(runs, read, NOW + 31 * 60_000)).toBe(false);
    expect(reads).toBe(1);
  });

  test("a full batch shares one history read and does not starve the oldest run", () => {
    const path = join(mkdtempSync(join(tmpdir(), "sched-")), "runs.json");
    const batch = Array.from({ length: 101 }, (_, i) => ({
      id: "run_" + i, schedule_id: "sch_" + i, ran_at: new Date(NOW).toISOString(),
      result: "ok", trigger: "schedule", session_id: i === 0 ? OTHER : CALLER,
    }));
    writeFileSync(path, JSON.stringify({ runs: batch }));
    let loads = 0;
    class CountingFile extends ScheduleRunsFile {
      override load() {
        loads++;
        return super.load();
      }
    }
    const runs = new CountingFile(path);
    const ids: string[] = [];
    const read = (id: string) => {
      ids.push(id);
      return view(id === CALLER);
    };
    expect(reconcileSchedulePermissions(runs, read, NOW + 600_000)).toBe(false);
    expect(ids).toEqual([CALLER]);
    expect(reconcileSchedulePermissions(runs, read, NOW + 600_000)).toBe(true);
    expect(loads).toBe(2);
    expect(ids).toEqual([CALLER, OTHER, CALLER]);
    expect(runs.load().map((r) => r.id)).toEqual(batch.map((r) => r.id));
    expect(runs.load()[0]!.permission_checked).toBe(true);
  });

  test("tracks waiting, clears an allow, and persists a denial for the exact run", () => {
    const dir = mkdtempSync(join(tmpdir(), "sched-permission-"));
    const runs = new ScheduleRunsFile(join(dir, "runs.json"));
    runs.append({
      id: "run_wait",
      schedule_id: "sch_wait",
      trigger: "schedule",
      ran_at: new Date(NOW).toISOString(),
      result: "ok",
      session_id: CALLER,
    });
    runs.append({
      id: "run_other",
      schedule_id: "sch_other",
      trigger: "schedule",
      ran_at: new Date(NOW).toISOString(),
      result: "ok",
      session_id: CALLER,
    });
    const permission: { request_id: string; decision?: "allow" | "deny"; by?: "user" | "auto"; reason?: string } = {
      request_id: "perm_1",
    };
    const session = {
      ...view(true),
      turns: [{
        turn_id: "turn_1",
        user: [{ type: "text", text: "[scheduled: nightly] [run: run_wait]\n\ndo the thing" }],
        assistant: [],
        tool_calls: [{ call_id: "first", tool: "read", status: "ok", input: {} }, {
          call_id: "call_1",
          tool: "bash",
          input: {},
          status: "pending",
          permission,
        }],
      }],
    } as unknown as SessionView;

    expect(reconcileSchedulePermissions(runs, () => session, NOW)).toBe(true);
    expect(runs.load().find((run) => run.id === "run_wait")).toMatchObject({
      execution_status: "waiting-permission",
      permission_request_id: "perm_1",
      permission_tool: "bash",
    });
    expect(runs.load().find((run) => run.id === "run_other")!.execution_status).toBeUndefined();

    permission.decision = "allow";
    permission.by = "user";
    expect(reconcileSchedulePermissions(runs, () => session, NOW)).toBe(true);
    expect(runs.load().find((run) => run.id === "run_wait")!.execution_status).toBeUndefined();

    permission.decision = "deny";
    permission.by = "auto";
    permission.reason = "timeout";
    expect(reconcileSchedulePermissions(runs, () => session, NOW)).toBe(true);
    expect(runs.load().find((run) => run.id === "run_wait")).toMatchObject({
      execution_status: "permission-denied",
      permission_by: "auto",
      permission_reason: "timeout",
      permission_checked: true,
    });
    expect(reconcileSchedulePermissions(runs, () => session, NOW)).toBe(false);
  });

  test("a run whose turn is gone is watched, then settled", () => {
    const dir = mkdtempSync(join(tmpdir(), "sched-permission-"));
    const runs = new ScheduleRunsFile(join(dir, "runs.json"));
    runs.append({
      id: "run_gone",
      schedule_id: "sch_gone",
      trigger: "schedule",
      ran_at: new Date(NOW).toISOString(),
      result: "ok",
      session_id: CALLER,
      execution_status: "waiting-permission",
      permission_request_id: "perm_gone",
    });
    // Nothing in the session names the run: the turn it started was reverted
    // away, or the prompt never landed.
    const idle = view(false);
    const busy = view(true);

    // Young: the prompt may still be on its way, so the run is watched.
    expect(reconcileSchedulePermissions(runs, () => idle, NOW + 60_000)).toBe(false);
    expect(runs.load()[0]!.execution_status).toBe("waiting-permission");

    // Old but still running: a turn can still appear.
    expect(reconcileSchedulePermissions(runs, () => busy, NOW + 10 * 60_000)).toBe(false);

    // Old and idle: settled, and never scanned again.
    expect(reconcileSchedulePermissions(runs, () => idle, NOW + 10 * 60_000)).toBe(true);
    const settledRun = runs.load()[0]!;
    expect(settledRun.execution_status).toBeUndefined();
    expect(settledRun.permission_request_id).toBeUndefined();
    expect(settledRun.permission_checked).toBe(true);
    expect(reconcileSchedulePermissions(runs, () => idle, NOW + 20 * 60_000)).toBe(false);
  });

  test("a run in a session that cannot be read is settled too", () => {
    const dir = mkdtempSync(join(tmpdir(), "sched-permission-"));
    const runs = new ScheduleRunsFile(join(dir, "runs.json"));
    runs.append({
      id: "run_unreadable",
      schedule_id: "sch_unreadable",
      trigger: "schedule",
      ran_at: new Date(NOW).toISOString(),
      result: "ok",
      session_id: CALLER,
      execution_status: "waiting-permission",
      permission_request_id: "perm_unreadable",
    });
    const unreadable = () => {
      throw new Error("no events");
    };
    expect(reconcileSchedulePermissions(runs, unreadable, NOW + 60_000)).toBe(false);
    expect(reconcileSchedulePermissions(runs, unreadable, NOW + 10 * 60_000)).toBe(true);
    expect(runs.load()[0]!.permission_checked).toBe(true);
  });
});

describe("tools", () => {
  async function plugin(dir = mkdtempSync(join(tmpdir(), "sched-"))) {
    const calls: ControlCalls = { created: [], prompted: [] };
    const p = createSchedulePlugin({
      control: control(calls),
      view: () => view(false),
      workspaceOf: (id) => (id === CALLER || id === OTHER ? WS : undefined),
      workspaces: async () => [WS],
      listSessions: () => [{ session_id: CALLER, title: "standup", workspace: WS }],
    });
    await p.initialize(ctxOf(dir));
    return { p, calls, dir };
  }
  const req = (tool: string, input: Record<string, unknown> = {}, sessionId = CALLER): ToolCallRequest => ({
    tool,
    sessionId,
    input,
    signal: new AbortController().signal,
  });

  test("create validates name, prompt, and exactly one timing", async () => {
    const { p } = await plugin();
    expect((await p.callTool(req("create", { prompt: "x", at: "2027-01-01T00:00:00Z" }))).isError).toBe(true);
    expect((await p.callTool(req("create", { name: "x", at: "2027-01-01T00:00:00Z" }))).isError).toBe(true);
    expect((await p.callTool(req("create", { name: "x", prompt: "y" }))).output).toContain("one of at");
    const two = await p.callTool(req("create", { name: "x", prompt: "y", at: "2027-01-01T00:00:00Z", daily: "09:00" }));
    expect(two.isError).toBe(true);
    const past = await p.callTool(req("create", { name: "x", prompt: "y", at: "2020-01-01T00:00:00Z" }));
    expect(past.output).toContain("in the past");
    const tooFast = await p.callTool(req("create", { name: "x", prompt: "y", every_minutes: 1 }));
    expect(tooFast.output).toContain("≥ 5");
    const notANumber = await p.callTool(req("create", { name: "x", prompt: "y", every_minutes: "soon" }));
    expect(notANumber.output).toContain("≥ 5");
    await p.shutdown();
  });

  test("a one-shot instant arrives as epoch milliseconds, the way the panel sends it", async () => {
    const { p } = await plugin();
    const at = Date.now() + 86_400_000;
    const made = await p.callTool(req("create", { name: "once", prompt: "p", at }));
    expect(made.isError).toBeFalsy();
    expect(made.output).toContain(`once at ${new Date(at).toISOString()}`);
    const digits = await p.callTool(req("create", { name: "digits", prompt: "p", at: String(at) }));
    expect(digits.output).toContain("ISO-8601");
    await p.shutdown();
  });

  test("an interval arrives as digits, the way a session's tool call sends it", async () => {
    const { p } = await plugin();
    // The call does not deliver a JSON number. These are the shapes that
    // were refused with the same "must be a number" line.
    const digits = await p.callTool(req("create", { name: "digits", prompt: "p", every_minutes: "30" }));
    expect(digits.isError).toBeFalsy();
    expect(digits.output).toContain("every 30m");
    const scientific = await p.callTool(req("create", { name: "scientific", prompt: "p", every_minutes: "60e0" }));
    expect(scientific.isError).toBeFalsy();
    expect(scientific.output).toContain("every 1h");
    const five = await p.callTool(req("create", { name: "five", prompt: "p", every_minutes: "5" }));
    expect(five.isError).toBeFalsy();
    expect(five.output).toContain("every 5m");
    const updated = await p.callTool(req("update", { name: "digits", every_minutes: "15" }));
    expect(updated.isError).toBeFalsy();
    expect(updated.output).toContain("every 15m");
    const stillShort = await p.callTool(req("update", { name: "five", every_minutes: "4" }));
    expect(stillShort.output).toContain("≥ 5");
    await p.shutdown();
  });

  test("a target outside the creator's workspace is refused", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sched-"));
    const calls: ControlCalls = { created: [], prompted: [] };
    const p = createSchedulePlugin({
      control: control(calls),
      // the caller sits in /repo; the other session lives in another repository
      view: (id: string) => ({
        ...view(false),
        session_id: id,
        workspace: id === CALLER ? WS : "/other-repo",
      }),
      workspaceOf: (id: string) => (id === CALLER ? WS : id === OTHER ? "/other-repo" : undefined),
      workspaces: async () => [WS],
      listSessions: () => [{ session_id: CALLER, title: "standup", workspace: WS }],
    });
    await p.initialize(ctxOf(dir));
    const out = await p.callTool(
      req("create", { name: "cross", prompt: "p", daily: "09:30", session_id: OTHER }),
    );
    expect(out.isError).toBe(true);
    expect(out.output).toContain("not in this workspace");
    await p.shutdown();
  });

  test("a session's tool call cannot choose a workspace, known or not", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sched-"));
    const calls: ControlCalls = { created: [], prompted: [] };
    const p = createSchedulePlugin({
      control: control(calls),
      view: (id: string) => ({
        ...view(false),
        session_id: id,
        workspace: id === CALLER ? WS : "/other-repo",
      }),
      workspaceOf: (id: string) => (id === CALLER ? WS : id === OTHER ? "/other-repo" : undefined),
      // Both directories are known, so what refuses the call is the boundary
      // and not the list of projects.
      workspaces: async () => [WS, "/other-repo"],
      listSessions: () => [],
    });
    await p.initialize(ctxOf(dir));

    const named = await p.callTool(
      req("create", { name: "cross", prompt: "p", daily: "09:30", session_id: OTHER, workspace: "/other-repo" }),
    );
    expect(named.isError).toBe(true);
    expect(named.output).toContain("a session cannot set workspace");

    const spawned = await p.callTool(
      req("create", { name: "spawn", prompt: "p", daily: "09:30", new_session: true, workspace: "/other-repo" }),
    );
    expect(spawned.isError).toBe(true);
    expect(spawned.output).toContain("a session cannot set workspace");

    // An update is the same door: a schedule the session owns may not be
    // moved into another workspace either.
    await p.callTool(req("create", { name: "mine", prompt: "p", daily: "09:30" }));
    const moved = await p.callTool(req("update", { name: "mine", workspace: "/other-repo" }));
    expect(moved.isError).toBe(true);
    expect(moved.output).toContain("a session cannot set workspace");

    expect((await p.callTool(req("list"))).output).not.toContain("cross");
    await p.shutdown();
  });

  test("create persists; list and view read it back", async () => {
    const { p, dir } = await plugin();
    const out = await p.callTool(req("create", { name: "standup", prompt: "summarise", daily: "09:30" }));
    expect(out.output).toContain("daily 09:30");
    const list = await p.callTool(req("list"));
    expect(list.output).toContain("standup");
    const v = await p.callTool(req("view", { name: "standup" }));
    expect(v.output).toContain("prompt: summarise");
    // the file on disk is the same truth another instance would load
    expect(new SchedulesFile(join(dir, "schedules.json")).load()[0]!.name).toBe("standup");
    await p.shutdown();
  });

  test("update and delete are owner-only", async () => {
    const { p } = await plugin();
    await p.callTool(req("create", { name: "mine", prompt: "p", every_minutes: 30 }));
    const stranger = await p.callTool(req("update", { name: "mine", prompt: "hacked" }, OTHER));
    expect(stranger.output).toContain("no such schedule");
    const strangerDel = await p.callTool(req("delete", { name: "mine" }, OTHER));
    expect(strangerDel.isError).toBe(true);

    const upd = await p.callTool(req("update", { name: "mine", prompt: "better", enabled: false }));
    expect(upd.output).toContain("updated");
    expect(upd.output).toContain("disabled");
    const del = await p.callTool(req("delete", { name: "mine" }));
    expect(del.output).toContain("deleted");
    expect((await p.callTool(req("list"))).output).toBe("(no schedules)");
    await p.shutdown();
  });

  test("the target session can edit and delete a schedule the application created for it", async () => {
    const { p } = await plugin();
    const made = await p.route!(
      new Request("http://x", {
        method: "POST",
        body: JSON.stringify({ name: "outside", prompt: "p", daily: "09:30", session_id: OTHER }),
      }),
      "/schedules",
    );
    expect(made!.status).toBe(200);
    const body = (await made!.json()) as { schedule: Schedule };
    expect(body.schedule.created_by).toBe("");
    expect(body.schedule.target).toEqual({ kind: "session", session_id: OTHER });

    // Neither the creator nor the target is this caller: it stays invisible.
    const stranger = await p.callTool(req("delete", { id: body.schedule.id }, CALLER));
    expect(stranger.output).toContain("no such schedule");

    const edited = await p.callTool(req("update", { id: body.schedule.id, enabled: false }, OTHER));
    expect(edited.isError).toBeFalsy();
    expect(edited.output).toContain("(disabled)");

    const deleted = await p.callTool(req("delete", { id: body.schedule.id }, OTHER));
    expect(deleted.isError).toBeFalsy();
    expect(deleted.output).toContain("deleted");
    expect((await p.callTool(req("list"))).output).toBe("(no schedules)");
    await p.shutdown();
  });

  test("the application route toggles and deletes a schedule regardless of owner", async () => {
    const { p } = await plugin();
    const created = await p.callTool(req("create", { name: "theirs", prompt: "p", every_minutes: 30 }));
    const id = /sch_[a-z0-9]+/.exec(created.output)![0]!;
    const toggle = await p.route!(new Request("http://x", { method: "POST" }), `/schedules/${id}/toggle`);
    expect(toggle!.status).toBe(200);
    expect((await p.callTool(req("view", { id }))).output).toContain("(disabled)");
    const del = await p.route!(new Request("http://x", { method: "DELETE" }), `/schedules/${id}`);
    expect(del!.status).toBe(200);
    expect((await p.callTool(req("list"))).output).toBe("(no schedules)");
    await p.shutdown();
  });

  test("the application route makes a schedule and edits it", async () => {
    const { p } = await plugin();
    const made = await p.route!(
      new Request(`http://x?session=${CALLER}`, {
        method: "POST",
        body: JSON.stringify({ name: "standup", prompt: "summarise", daily: "09:30" }),
      }),
      "/schedules",
    );
    expect(made!.status).toBe(200);
    const body = (await made!.json()) as { schedule: Schedule };
    expect(body.schedule.name).toBe("standup");
    expect(body.schedule.created_by).toBe(CALLER);
    expect(body.schedule.target).toEqual({ kind: "session", session_id: CALLER });

    // The panel owns every schedule, so it may edit one it did not make.
    const edited = await p.route!(
      new Request(`http://x?session=${CALLER}`, {
        method: "PUT",
        body: JSON.stringify({ prompt: "summarise the week" }),
      }),
      `/schedules/${body.schedule.id}`,
    );
    expect(edited!.status).toBe(200);
    const after = (await edited!.json()) as { schedule: Schedule };
    expect(after.schedule.prompt).toBe("summarise the week");
    await p.shutdown();
  });

  test("the application route stores, validates, and clears custom model on new_session schedules", async () => {
    const { p } = await plugin();
    const bad = await p.route!(
      new Request("http://x", {
        method: "POST",
        body: JSON.stringify({
          name: "bad-model",
          prompt: "p",
          workspace: WS,
          daily: "09:00",
          new_session: true,
          model: "missing-slash",
        }),
      }),
      "/schedules",
    );
    expect(bad!.status).toBe(400);

    const created = await p.route!(
      new Request("http://x", {
        method: "POST",
        body: JSON.stringify({
          name: "daily-model",
          prompt: "p",
          workspace: WS,
          daily: "09:00",
          new_session: true,
          model: "anthropic/claude-sonnet-4",
        }),
      }),
      "/schedules",
    );
    expect(created!.status).toBe(200);
    const createdBody = (await created!.json()) as { schedule: Schedule };
    expect(createdBody.schedule.model).toEqual({ providerID: "anthropic", modelID: "claude-sonnet-4" });

    const cleared = await p.route!(
      new Request("http://x", {
        method: "PUT",
        body: JSON.stringify({ model: null }),
      }),
      `/schedules/${createdBody.schedule.id}`,
    );
    expect(cleared!.status).toBe(200);
    const clearedBody = (await cleared!.json()) as { schedule: Schedule };
    expect(clearedBody.schedule.model).toBeUndefined();
    await p.shutdown();
  });

  test("the application route names the session it acts for", async () => {
    const { p } = await plugin();
    const noSession = await p.route!(
      new Request("http://x", {
        method: "POST",
        body: JSON.stringify({ name: "x", prompt: "y", daily: "09:30" }),
      }),
      "/schedules",
    );
    expect(noSession!.status).toBe(400);
    const noBody = await p.route!(
      new Request(`http://x?session=${CALLER}`, { method: "POST" }),
      "/schedules",
    );
    expect(noBody!.status).toBe(400);
    await p.shutdown();
  });

  test("readResource serves the schedules the panel asks for", async () => {
    const { p } = await plugin();
    await p.callTool(req("create", { name: "a", prompt: "p", daily: "08:00" }));
    const res = await p.readResource!({ key: "schedules", sessionId: CALLER });
    expect(res.mime).toBe("application/json");
    expect(JSON.parse(String(res.body)).schedules[0].name).toBe("a");
    await p.shutdown();
  });

  test("a session ending disables schedules pointed at it", async () => {
    const { p } = await plugin();
    await p.callTool(req("create", { name: "aimed", prompt: "p", every_minutes: 30 }));
    await p.callTool(req("create", { name: "elsewhere", prompt: "p", every_minutes: 30, session_id: OTHER }));
    await p.sessionEnded!(CALLER);
    const list = await p.callTool(req("list"));
    const aimed = list.output.split("\n").find((l) => l.includes("aimed"))!;
    expect(aimed).toContain("disabled");
    expect(list.output).toContain("elsewhere");
    await p.shutdown();
  });

  test("manifest policy: writes follow the posture, reads allow; the app owns the panel", async () => {
    const { p } = await plugin();
    const policyOf = (n: string) => manifest.tools.find((t) => t.name === n)!.policy;
    expect(policyOf("create")).toEqual({ default: "allow", risk: "write" });
    expect(policyOf("update")).toEqual({ default: "allow", risk: "write" });
    expect(policyOf("delete")).toEqual({ default: "allow", risk: "write" });
    expect(policyOf("list")).toEqual({ default: "allow", risk: "read" });
    expect(policyOf("view")).toEqual({ default: "allow", risk: "read" });
    expect(manifest.panel).toBeUndefined();
    expect(manifest.provides).not.toContain("panel");
    await p.shutdown();
  });

  describe("the panel's shape of a schedule", () => {
    test("a weekly timing may be given as a weekday and a clock, not as English", async () => {
      // The panel holds a weekday as the number it is and a clock as two
      // halves; it has no English weekday to give. The tool still spells it
      // out, and both land on the same thing.
      const { p } = await plugin();
      const made = await p.callTool(
        req("create", { name: "weekly", prompt: "p", weekly: { weekday: 5, hour: 18, minute: 30 } }),
      );
      expect(made.isError).toBeFalsy();
      const seen = await p.callTool(req("view", { name: "weekly" }));
      expect(seen.output).toContain("fri 18:30");
      await p.shutdown();
    });

    test("a weekly timing with a bad weekday is refused", async () => {
      const { p } = await plugin();
      const made = await p.callTool(
        req("create", { name: "weekly", prompt: "p", weekly: { weekday: 9, hour: 18, minute: 30 } }),
      );
      expect(made.isError).toBe(true);
      expect(made.output).toContain("weekday");
      const emptyDays = await p.callTool(
        req("create", { name: "weekly-empty", prompt: "p", weekly: { weekdays: [], hour: 18, minute: 30 } }),
      );
      expect(emptyDays.isError).toBe(true);
      expect(emptyDays.output).toContain("weekday");
      await p.shutdown();
    });

    test("a weekly timing may select multiple weekdays from either panel or tool", async () => {
      const { p } = await plugin();
      const fromPanel = await p.callTool(
        req("create", { name: "mwf", prompt: "p", weekly: { weekdays: [5, 1, 3, 1], hour: 9, minute: 0 } }),
      );
      expect(fromPanel.isError).toBeFalsy();
      const seenPanel = await p.callTool(req("view", { name: "mwf" }));
      expect(seenPanel.output).toContain("mon,wed,fri 09:00");

      const fromTool = await p.callTool(
        req("create", { name: "tuth", prompt: "p", weekly: "thu, tue 14:15" }),
      );
      expect(fromTool.isError).toBeFalsy();
      const seenTool = await p.callTool(req("view", { name: "tuth" }));
      expect(seenTool.output).toContain("tue,thu 14:15");
      await p.shutdown();
    });

    test("a rename takes effect", async () => {
      // The update tool accepts a name and the tools say it may change one,
      // so a renamed schedule has to answer to its new name.
      const { p } = await plugin();
      await p.callTool(req("create", { name: "old", prompt: "p", every_minutes: 30 }));
      const list = await p.callTool(req("list"));
      const id = list.output.split("\n")[0]!.split(" ")[0]!;
      const updated = await p.callTool(req("update", { id, name: "new" }));
      expect(updated.isError).toBeFalsy();
      const after = await p.callTool(req("list"));
      expect(after.output).toContain("new");
      expect(after.output).not.toContain("old");
      await p.shutdown();
    });

    test("a rename onto a taken name is refused", async () => {
      const { p } = await plugin();
      await p.callTool(req("create", { name: "first", prompt: "p", every_minutes: 30 }));
      await p.callTool(req("create", { name: "second", prompt: "p", every_minutes: 30 }));
      const list = await p.callTool(req("list"));
      const id = list.output.split("\n")[0]!.split(" ")[0]!;
      const clash = await p.callTool(req("update", { id, name: "second" }));
      expect(clash.isError).toBe(true);
      expect(clash.output).toContain("already taken");
      expect(clash.output).not.toMatch(/sch_[a-z0-9]+/);
      await p.shutdown();
    });

    test("the resource names the target session and offers the ones it may reach", async () => {
      const { p } = await plugin();
      await p.callTool(req("create", { name: "aimed", prompt: "p", every_minutes: 30 }));
      const read = await p.readResource!({ key: "schedules", sessionId: CALLER });
      const body = JSON.parse(String(read.body)) as {
        schedules: { target_title?: string }[];
        candidates: { session_id: string }[];
      };
      expect(body.schedules[0]!.target_title).toBe("standup");
      expect(body.candidates.map((c) => c.session_id)).toContain(CALLER);
      await p.shutdown();
    });

    test("an empty workspace still scopes candidates by the requesting session", async () => {
      const dir = mkdtempSync(join(tmpdir(), "sched-"));
      const calls: ControlCalls = { created: [], prompted: [] };
      const reads: { workspace?: string; limit?: number }[] = [];
      const p = createSchedulePlugin({
        control: control(calls),
        view: () => view(false),
        workspaceOf: (id) => (id === CALLER ? WS : undefined),
        workspaces: async () => [WS],
      listSessions: (opts) => {
          reads.push(opts);
          return [];
        },
      });
      await p.initialize(ctxOf(dir));
      await p.readResource!({ key: "schedules", sessionId: CALLER });
      expect(reads).toEqual([{ workspace: WS, limit: 200 }]);
      await p.shutdown();
    });
  });
});


describe("the engine's last run", () => {
  test("carries a code beside the note, so a reader can be shown a sentence", async () => {
    // The note is English prose for the log; the code is what a window
    // can translate. A busy session says so in both.
    const dir = mkdtempSync(join(tmpdir(), "sched-"));
    const calls: ControlCalls = { created: [], prompted: [] };
    const deps = engineDeps(dir, {
      control: control(calls),
      view: () => view(true),
    });
    const s = seed(dir, { when: { kind: "every", everyMs: 3600000 } });
    const engine = new ScheduleEngine(deps);
    await engine.runDue(false);
    await engine.stop();

    const saved = deps.file.load().find((x) => x.id === s.id)!;
    expect(saved.last_result).toBe("skipped-busy");
    expect(saved.last_code).toBe("busy");
    expect(saved.last_note).toContain("busy");
  });
});



describe("engine deadlines", () => {
  test("a hung operation times out and the next due schedule still fires", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sched-deadline-"));
    const first = seed(dir, { name: "first" });
    const second = seed(dir, { name: "second" });
    const deps = engineDeps(dir, {
      operationTimeoutMs: 20,
      control: {
        ...control(),
        prompt: async (_sessionId: string, text: string, opts?: { signal?: AbortSignal }) => {
          const signal = opts?.signal;
          if (!text.includes("first")) return;
          return new Promise<void>((_resolve, reject) => {
            if (signal?.aborted) reject(signal.reason);
            else signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
          });
        },
      },
    });
    const engine = new ScheduleEngine(deps);

    await engine.runDue(false);
    await engine.stop();

    expect(deps.file.load().find((row) => row.id === first.id)).toMatchObject({
      last_result: "failed",
      last_note: "schedule operation timed out",
    });
    expect(deps.file.load().find((row) => row.id === second.id)?.last_result).toBe("ok");
  });

  test("stop aborts the current operation and does not fire the next schedule", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sched-stop-"));
    const first = seed(dir, { name: "first" });
    const second = seed(dir, { name: "second" });
    let aborted = false;
    const prompted: string[] = [];
    const deps = engineDeps(dir, {
      control: {
        ...control(),
        prompt: async (_sessionId: string, text: string, opts?: { signal?: AbortSignal }) => {
          const signal = opts?.signal;
          prompted.push(text);
          return new Promise<void>((_resolve, reject) => {
            signal?.addEventListener("abort", () => {
              aborted = true;
              reject(signal.reason);
            }, { once: true });
          });
        },
      },
    });
    const engine = new ScheduleEngine(deps);
    const due = engine.runDue(false);

    await engine.stop();
    await due;

    expect(aborted).toBe(true);
    expect(prompted).toHaveLength(1);
    expect(deps.file.load().find((row) => row.id === first.id)).toMatchObject({
      last_result: "failed",
      last_note: "schedule stopped",
    });
    expect(deps.file.load().find((row) => row.id === second.id)?.last_run_at).toBeUndefined();
  });

  test("new_session schedule forwards custom model to control.prompt", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sched-model-"));
    const promptedModels: unknown[] = [];
    const deps = engineDeps(dir, {
      control: {
        ...control(),
        prompt: async (_sessionId, _text, opts) => {
          promptedModels.push(opts?.model);
        },
      },
    });
    seed(dir, {
      name: "model-run",
      target: { kind: "new_session", connection_id: "c1" },
      model: { providerID: "anthropic", modelID: "claude-sonnet-4" },
    });
    const engine = new ScheduleEngine(deps);
    await engine.runDue(false);
    await engine.stop();
    expect(promptedModels).toEqual([{ providerID: "anthropic", modelID: "claude-sonnet-4" }]);
  });
});
