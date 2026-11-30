import { describe, expect, test } from "bun:test";
import { makeEvent, type EventInput } from "@agent-strata/schema";
import { OPENCODE_REBUILT_TYPES } from "@agent-strata/adapter-opencode";
import type { SessionView } from "@agent-strata/projector";
import {
  goalContinuation,
  goalIsMet,
  hasUnansweredMessage,
  nextPlanStep,
  shouldContinueGoal,
} from "../src/goal";
import { startService } from "../src/index";
import { fakeOpencode } from "./fake-opencode";

describe("whether a goal should continue", () => {
  const ready = {
    goal: "ship it",
    busy: false,
    status: "active" as const,
    pending: false,
    paused: false,
    kicked: false,
  };

  test("an idle session with a goal continues, and a met one does not", () => {
    expect(shouldContinueGoal(ready)).toBe(true);
    expect(shouldContinueGoal({ ...ready, goal: undefined })).toBe(false);
    expect(shouldContinueGoal({ ...ready, busy: true })).toBe(false);
    expect(shouldContinueGoal({ ...ready, paused: true })).toBe(false);
    expect(shouldContinueGoal({ ...ready, kicked: true })).toBe(false);
    expect(shouldContinueGoal({ ...ready, pending: true })).toBe(false);
    expect(shouldContinueGoal({ ...ready, status: "completed" })).toBe(false);
    // The reader spoke and the agent has not answered yet. A continuation on
    // top of that would be the last message, and the agent answers the last
    // message — the reader's would never be answered.
    expect(shouldContinueGoal({ ...ready, unanswered: true })).toBe(false);
    expect(shouldContinueGoal({ ...ready, met: true })).toBe(false);
    expect(shouldContinueGoal({ ...ready, held: true })).toBe(false);
    expect(goalIsMet("GOAL MET")).toBe(true);
    expect(goalIsMet("done\nGOAL MET")).toBe(true);
    expect(goalIsMet("not yet")).toBe(false);
    expect(nextPlanStep([
      { content: "done already", status: "completed" },
      { content: "  write the test  ", status: "in_progress" },
      { content: "then the page", status: "pending" },
    ])).toBe("write the test");
    expect(nextPlanStep([{ content: "then the page", status: "pending" }])).toBe("then the page");
    expect(nextPlanStep([{ content: "done", status: "completed" }])).toBeUndefined();
    expect(goalContinuation("ship it", "write the test")).toContain("write the test");
    expect(goalContinuation("ship it")).not.toContain("Next plan item");
  });
});

describe("a goal continues the session when it goes idle", () => {
  const sid = "opencode:ses_g";

  async function boot() {
    const upstream = fakeOpencode({
      "/session/ses_g/prompt_async": () => new Response(null, { status: 204 }),
      "/session/ses_g/abort": () => new Response(null, { status: 200 }),
    });
    const prompts = () => upstream.seen.filter((s) => s.path === "/session/ses_g/prompt_async");
    const svc = startService({ db: ":memory:", port: 0 });
    const base = `http://127.0.0.1:${svc.port}`;
    const post = (path: string, body?: unknown) =>
      fetch(`${base}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    await post("/connect", { baseUrl: upstream.baseUrl, directory: "/conn" });
    svc.store.append([
      makeEvent({
        session_id: sid,
        type: "session.started",
        ts: "2026-01-01T00:00:00Z",
        source: { backend: "opencode" },
        data: { title: "g", workspace: "/repo" },
      } as EventInput),
    ]);
    const goal = (method: "PUT" | "DELETE", text?: string) =>
      fetch(`${base}/sessions/${encodeURIComponent(sid)}/goal`, {
        method,
        headers: { "content-type": "application/json" },
        body: method === "PUT" ? JSON.stringify({ text }) : undefined,
      });
    const hold = (paused: boolean) =>
      fetch(`${base}/sessions/${encodeURIComponent(sid)}/goal`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ paused }),
      });
    const waitFor = async (n: number) => {
      for (let i = 0; i < 40 && prompts().length < n; i++) await Bun.sleep(15);
    };
    return {
      prompts,
      waitFor,
      goal,
      hold,
      post,
      base,
      stop() {
        svc.stop();
        upstream.stop();
      },
      append(type: EventInput["type"], data: Record<string, unknown>, ts: string) {
        svc.store.append([
          makeEvent({
            session_id: sid,
            type,
            ts,
            source: { backend: "opencode" },
            data,
          } as EventInput),
        ]);
      },
      rebuild() {
        svc.sink.replaceSession(
          sid,
          [
            makeEvent({
              session_id: sid,
              type: "session.started",
              ts: "2026-01-01T00:00:10Z",
              source: { backend: "opencode" },
              data: { title: "g", workspace: "/repo" },
            } as EventInput),
          ],
          { replaceTypes: OPENCODE_REBUILT_TYPES },
        );
      },
      view: () => fetch(`${base}/sessions/${encodeURIComponent(sid)}/view`).then((r) => r.json()),
    };
  }

  test("setting a goal on an idle session sends one continuation, and a second idle does not", async () => {
    const run = await boot();
    const res = await run.goal("PUT", "ship the fix");
    expect(res.status).toBe(200);
    await run.waitFor(1);
    expect(run.prompts()).toHaveLength(1);
    expect(run.prompts()[0]!.body).toContain("ship the fix");
    expect(run.prompts()[0]!.body).toContain("GOAL MET");
    run.append("session.status", { state: "idle" }, "2026-01-01T00:00:01Z");
    expect(run.prompts()).toHaveLength(1);
    run.stop();
  });

  test("busy then idle sends the next step, and GOAL MET stops it", async () => {
    const run = await boot();
    await run.goal("PUT", "ship the fix");
    await run.waitFor(1);
    run.append("session.status", { state: "busy" }, "2026-01-01T00:00:02Z");
    run.append("session.status", { state: "idle" }, "2026-01-01T00:00:03Z");
    await run.waitFor(2);
    expect(run.prompts()).toHaveLength(2);
    run.append(
      "turn.assistant",
      { turn_id: "t-met", content: [{ type: "text", text: "GOAL MET" }] },
      "2026-01-01T00:00:04Z",
    );
    run.append("session.status", { state: "busy" }, "2026-01-01T00:00:05Z");
    run.append("session.status", { state: "idle" }, "2026-01-01T00:00:06Z");
    expect(run.prompts()).toHaveLength(2);
    expect((await run.view()).goal).toBe("ship the fix");
    expect((await run.view()).goal_met).toBe(true);
    expect((await run.post(`/sessions/${encodeURIComponent(sid)}/prompt`, { text: "what changed?" })).status).toBe(200);
    run.append(
      "turn.assistant",
      { turn_id: "t-after", content: [{ type: "text", text: "the login page" }] },
      "2026-01-01T00:00:07Z",
    );
    run.append("session.status", { state: "busy" }, "2026-01-01T00:00:08Z");
    run.append("session.status", { state: "idle" }, "2026-01-01T00:00:09Z");
    await Bun.sleep(40);
    // The user's own question is one prompt. The finished goal does not add another.
    expect(run.prompts()).toHaveLength(3);
    expect((await run.view()).goal_met).toBe(true);
    run.stop();
  });

  test("saving the goal again clears the completion and continues", async () => {
    const run = await boot();
    await run.goal("PUT", "ship the fix");
    await run.waitFor(1);
    run.append("session.status", { state: "busy" }, "2026-01-01T00:00:02Z");
    run.append(
      "turn.assistant",
      { turn_id: "t-met", content: [{ type: "text", text: "GOAL MET" }] },
      "2026-01-01T00:00:03Z",
    );
    run.append("session.status", { state: "idle" }, "2026-01-01T00:00:04Z");
    await Bun.sleep(40);
    expect((await run.view()).goal_met).toBe(true);
    expect(run.prompts()).toHaveLength(1);
    const again = await run.goal("PUT", "ship the tests");
    expect(again.status).toBe(200);
    await run.waitFor(2);
    expect(run.prompts()).toHaveLength(2);
    expect(run.prompts().at(-1)!.body).toContain("ship the tests");
    expect((await run.view()).goal).toBe("ship the tests");
    expect((await run.view()).goal_met).toBeUndefined();
    run.stop();
  });

  test("an abort holds the goal until the user sends their own prompt", async () => {
    const run = await boot();
    await run.goal("PUT", "ship the fix");
    await run.waitFor(1);
    expect((await run.post(`/sessions/${encodeURIComponent(sid)}/abort`)).status).toBe(200);
    run.append("session.status", { state: "idle" }, "2026-01-01T00:00:07Z");
    await Bun.sleep(50);
    expect(run.prompts()).toHaveLength(1);
    expect((await run.post(`/sessions/${encodeURIComponent(sid)}/prompt`, { text: "keep going" })).status).toBe(200);
    run.append("session.status", { state: "busy" }, "2026-01-01T00:00:08Z");
    run.append("session.status", { state: "idle" }, "2026-01-01T00:00:09Z");
    await run.waitFor(3);
    expect(run.prompts()).toHaveLength(3);
    expect(run.prompts().at(-1)!.body).toContain("ship the fix");
    expect(await fetch(`${run.base}/sessions/${encodeURIComponent(sid)}/goal`).then((r) => r.json())).toMatchObject({
      text: "ship the fix",
    });
    run.stop();
  });

  test("clearing the goal stops it, and a rebuild does not drop it while it is set", async () => {
    const run = await boot();
    await run.goal("PUT", "ship the fix");
    await run.waitFor(1);
    expect((await run.view()).goal).toBe("ship the fix");
    run.rebuild();
    expect(OPENCODE_REBUILT_TYPES).not.toContain("session.goal");
    expect((await run.view()).goal).toBe("ship the fix");
    expect((await run.goal("DELETE")).status).toBe(200);
    expect((await run.view()).goal).toBeUndefined();
    run.append("session.status", { state: "busy" }, "2026-01-01T00:00:11Z");
    run.append("session.status", { state: "idle" }, "2026-01-01T00:00:12Z");
    await Bun.sleep(40);
    expect(run.prompts().filter((s) => s.body.includes("ship the fix"))).toHaveLength(1);
    run.stop();
  });

  test("pausing a goal keeps the text and stops continuation until it is resumed", async () => {
    const run = await boot();
    await run.goal("PUT", "ship the fix");
    await run.waitFor(1);
    const paused = await run.hold(true);
    expect(paused.status).toBe(200);
    expect((await run.view()).goal).toBe("ship the fix");
    expect((await run.view()).goal_paused).toBe(true);
    expect((await run.view()).goal_met).toBeUndefined();
    run.append("session.status", { state: "busy" }, "2026-01-01T00:00:02Z");
    run.append("session.status", { state: "idle" }, "2026-01-01T00:00:03Z");
    await Bun.sleep(40);
    expect(run.prompts()).toHaveLength(1);
    const resumed = await run.hold(false);
    expect(resumed.status).toBe(200);
    await run.waitFor(2);
    expect(run.prompts()).toHaveLength(2);
    expect((await run.view()).goal_paused).toBeUndefined();
    expect((await run.view()).goal).toBe("ship the fix");
    run.stop();
  });

  test("a continuation names the unfinished plan item", async () => {
    const run = await boot();
    await run.goal("PUT", "ship the fix");
    await run.waitFor(1);
    run.append(
      "plan.updated",
      {
        entries: [
          { content: "already shipped", status: "completed" },
          { content: "write the pause control", status: "in_progress" },
          { content: "then the board", status: "pending" },
        ],
      },
      "2026-01-01T00:00:02Z",
    );
    run.append("session.status", { state: "busy" }, "2026-01-01T00:00:03Z");
    run.append("session.status", { state: "idle" }, "2026-01-01T00:00:04Z");
    await run.waitFor(2);
    expect(run.prompts()).toHaveLength(2);
    expect(run.prompts().at(-1)!.body).toContain("write the pause control");
    expect(run.prompts().at(-1)!.body).not.toContain("already shipped");
    run.stop();
  });

  test("a blank goal is refused", async () => {
    const run = await boot();
    expect((await run.goal("PUT", "   ")).status).toBe(400);
    run.stop();
  });

  test("the continuation carries the unattended-run contract", async () => {
    const run = await boot();
    await run.goal("PUT", "ship the fix");
    await run.waitFor(1);
    expect(run.prompts()[0]!.body).toContain("unattended");
    expect(run.prompts()[0]!.body).toContain("GOAL BLOCKED");
    run.stop();
  });

  test("a GOAL BLOCKED reply stops the loop, and resume clears it", async () => {
    const run = await boot();
    await run.goal("PUT", "ship the fix");
    await run.waitFor(1);
    run.append("session.status", { state: "busy" }, "2026-01-01T00:00:02Z");
    run.append(
      "turn.assistant",
      { turn_id: "t-blocked", content: [{ type: "text", text: "I cannot reach the registry.\nGOAL BLOCKED: need registry credentials" }] },
      "2026-01-01T00:00:03Z",
    );
    run.append("session.status", { state: "idle" }, "2026-01-01T00:00:04Z");
    await Bun.sleep(40);
    expect(run.prompts()).toHaveLength(1);
    const view = await run.view();
    expect(view.goal_blocked).toBe(true);
    expect(view.goal_blocked_reason).toBe("need registry credentials");
    // A further idle does not continue a blocked goal either.
    run.append("session.status", { state: "busy" }, "2026-01-01T00:00:05Z");
    run.append("session.status", { state: "idle" }, "2026-01-01T00:00:06Z");
    await Bun.sleep(40);
    expect(run.prompts()).toHaveLength(1);
    // Resume lifts the block and the loop starts again.
    const resumed = await run.hold(false);
    expect(resumed.status).toBe(200);
    await run.waitFor(2);
    expect(run.prompts()).toHaveLength(2);
    expect((await run.view()).goal_blocked).toBeUndefined();
    expect((await run.view()).goal_blocked_reason).toBeUndefined();
    run.stop();
  });

  test("an older GOAL BLOCKED does not block a freshly saved goal", async () => {
    const run = await boot();
    run.append(
      "turn.assistant",
      { turn_id: "t-old", content: [{ type: "text", text: "GOAL BLOCKED: stale report" }] },
      "2026-01-01T00:00:01Z",
    );
    await run.goal("PUT", "ship the fix");
    await run.waitFor(1);
    run.append("session.status", { state: "busy" }, "2026-01-01T00:00:02Z");
    run.append("session.status", { state: "idle" }, "2026-01-01T00:00:03Z");
    await run.waitFor(2);
    expect((await run.view()).goal_blocked).toBeUndefined();
    expect(run.prompts()).toHaveLength(2);
    run.stop();
  });

  test("pausing a blocked goal is refused rather than lifting the block", async () => {
    const run = await boot();
    await run.goal("PUT", "ship the fix");
    await run.waitFor(1);
    run.append("session.status", { state: "busy" }, "2026-01-01T00:00:02Z");
    run.append(
      "turn.assistant",
      { turn_id: "t-blocked", content: [{ type: "text", text: "GOAL BLOCKED: need credentials" }] },
      "2026-01-01T00:00:03Z",
    );
    run.append("session.status", { state: "idle" }, "2026-01-01T00:00:04Z");
    await Bun.sleep(40);
    expect((await run.view()).goal_blocked).toBe(true);
    expect((await run.hold(true)).status).toBe(409);
    expect((await run.view()).goal_blocked).toBe(true);
    expect((await run.view()).goal_paused).toBeUndefined();
    run.stop();
  });
});

describe("a message the agent has not answered", () => {
  const turn = (over: Partial<SessionView["turns"][number]> = {}): SessionView["turns"][number] => ({
    turn_id: "t1",
    user: [{ type: "text", text: "hi" }],
    assistant: [],
    tool_calls: [],
    ...over,
  });

  test("the reader's message with nothing after it is unanswered", () => {
    expect(hasUnansweredMessage({ turns: [turn()] })).toBe(true);
  });

  test("a message the agent answered is not waiting", () => {
    expect(
      hasUnansweredMessage({
        turns: [turn({ assistant: [{ content: [{ type: "text", text: "hello" }] }] })],
      }),
    ).toBe(false);
  });

  test("nothing said is nothing waiting", () => {
    expect(hasUnansweredMessage({ turns: [] })).toBe(false);
  });
});
