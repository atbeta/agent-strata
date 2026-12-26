import { describe, expect, test } from "bun:test";
import { makeEvent, type EventInput } from "@agent-strata/schema";
import { OPENCODE_REBUILT_TYPES } from "@agent-strata/adapter-opencode";
import type { SessionView } from "@agent-strata/projector";
import {
  goalContinuation,
  goalFailureFatal,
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

  test("only failures a retry cannot fix are fatal", () => {
    expect(goalFailureFatal("provider returned 401")).toBe(true);
    expect(goalFailureFatal("Unauthorized")).toBe(true);
    expect(goalFailureFatal("invalid api key")).toBe(true);
    expect(goalFailureFatal("model not found")).toBe(true);
    expect(goalFailureFatal("context overflow")).toBe(true);
    expect(goalFailureFatal("prompt failed: 500")).toBe(false);
    expect(goalFailureFatal("rate limited")).toBe(false);
    expect(goalFailureFatal("fetch failed")).toBe(false);
    expect(goalFailureFatal("bad key", { statusCode: 401, name: "ProviderAuthError" })).toBe(true);
    expect(goalFailureFatal("bad key", { name: "ProviderAuthError" })).toBe(true);
  });
});

describe("a goal continues the session when it goes idle", () => {
  const sid = "opencode:ses_g";

  async function boot(routes: Record<string, (url: URL, req: Request) => Response | Promise<Response>> = {}) {
    const upstream = fakeOpencode({
      "/session/ses_g/prompt_async": () => new Response(null, { status: 204 }),
      "/session/ses_g/abort": () => new Response(null, { status: 200 }),
      ...routes,
    });
    const prompts = () => upstream.seen.filter((s) => s.path === "/session/ses_g/prompt_async");
    const svc = startService({ db: ":memory:", port: 0, goalRetryDelaysMs: [20, 20, 20] });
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
      rebuild(events?: EventInput[]) {
        svc.sink.replaceSession(
          sid,
          events ?? [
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

  const rebuiltWithReply = (text: string, msgId?: string): EventInput[] => [
    makeEvent({
      session_id: sid,
      type: "session.started",
      ts: "2026-01-01T00:00:10Z",
      source: { backend: "opencode" },
      data: { title: "g", workspace: "/repo" },
    } as EventInput),
    makeEvent({
      session_id: sid,
      type: "turn.user",
      ts: "2026-01-01T00:00:11Z",
      source: { backend: "opencode" },
      data: { turn_id: "t-old", content: [{ type: "text", text: "do it" }] },
    } as EventInput),
    makeEvent({
      session_id: sid,
      type: "turn.assistant",
      ts: "2026-01-01T00:00:12Z",
      source: { backend: "opencode" },
      data: {
        turn_id: "t-old",
        ...(msgId ? { msg_id: msgId } : {}),
        content: [{ type: "text", text }],
      },
    } as EventInput),
  ];

  const staleAfterRebuild = async (text: string, blocked: boolean, withMsgId = true) => {
    const run = await boot();
    run.append("turn.user", { turn_id: "t-old", content: [{ type: "text", text: "do it" }] }, "2026-01-01T00:00:00Z");
    run.append(
      "turn.assistant",
      {
        turn_id: "t-old",
        ...(withMsgId ? { msg_id: "m-old" } : {}),
        content: [{ type: "text", text }],
      },
      "2026-01-01T00:00:01Z",
    );
    await run.goal("PUT", "ship the fix");
    await run.waitFor(1);
    run.append("session.status", { state: "busy" }, "2026-01-01T00:00:02Z");
    run.rebuild(rebuiltWithReply(text, withMsgId ? "m-old" : undefined));
    run.append("session.status", { state: "idle" }, "2026-01-01T00:00:03Z");
    await run.waitFor(2);
    expect(run.prompts()).toHaveLength(2);
    const view = await run.view();
    expect(blocked ? view.goal_blocked : view.goal_met).toBeUndefined();
    run.stop();
    return run;
  };

  test("a rebuilt copy of an old GOAL MET does not complete a new goal", async () => {
    await staleAfterRebuild("GOAL MET", false);
  });

  test("a rebuilt copy of an old GOAL BLOCKED does not block a new goal", async () => {
    await staleAfterRebuild("GOAL BLOCKED: stale", true);
  });

  test("rebuild protection covers old replies without a message id", async () => {
    await staleAfterRebuild("GOAL MET", false, false);
    await staleAfterRebuild("GOAL BLOCKED: stale", true, false);
  });

  test("a new GOAL MET after the rebuild still completes the goal", async () => {
    const run = await boot();
    run.append("turn.user", { turn_id: "t-old", content: [{ type: "text", text: "do it" }] }, "2026-01-01T00:00:00Z");
    run.append(
      "turn.assistant",
      { turn_id: "t-old", msg_id: "m-old", content: [{ type: "text", text: "GOAL MET" }] },
      "2026-01-01T00:00:01Z",
    );
    await run.goal("PUT", "ship the fix");
    await run.waitFor(1);
    run.append("session.status", { state: "busy" }, "2026-01-01T00:00:02Z");
    run.rebuild(rebuiltWithReply("GOAL MET", "m-old"));
    run.append(
      "turn.assistant",
      { turn_id: "t-new", msg_id: "m-new", content: [{ type: "text", text: "GOAL MET" }] },
      "2026-01-01T00:00:04Z",
    );
    run.append("session.status", { state: "busy" }, "2026-01-01T00:00:05Z");
    run.append("session.status", { state: "idle" }, "2026-01-01T00:00:06Z");
    await Bun.sleep(40);
    expect((await run.view()).goal_met).toBe(true);
    expect(run.prompts()).toHaveLength(1);
    run.stop();
  });

  test("a session error at idle blocks the goal instead of looping", async () => {
    const run = await boot();
    await run.goal("PUT", "ship the fix");
    await run.waitFor(1);
    run.append("session.status", { state: "busy" }, "2026-01-01T00:00:02Z");
    run.append("turn.user", { turn_id: "t-fail", content: [{ type: "text", text: "continue" }] }, "2026-01-01T00:00:03Z");
    run.append(
      "turn.assistant",
      { turn_id: "t-fail", msg_id: "m-part", content: [{ type: "text", text: "partial" }] },
      "2026-01-01T00:00:04Z",
    );
    run.append("session.error", { error: { message: "provider returned 401" } }, "2026-01-01T00:00:05Z");
    run.append("session.status", { state: "idle" }, "2026-01-01T00:00:06Z");
    await Bun.sleep(60);
    expect(run.prompts()).toHaveLength(1);
    const view = await run.view();
    expect(view.goal_blocked).toBe(true);
    expect(view.goal_blocked_reason).toBe("provider returned 401");
    const resumed = await run.hold(false);
    expect(resumed.status).toBe(200);
    await run.waitFor(2);
    expect(run.prompts()).toHaveLength(2);
    // The old failure is still in the projection until the new run reports
    // busy. The kick is what proves this idle is not a second failure.
    run.append("session.status", { state: "idle" }, "2026-01-01T00:00:07Z");
    await Bun.sleep(40);
    expect(run.prompts()).toHaveLength(2);
    expect((await run.view()).goal_blocked).toBeUndefined();
    run.stop();
  });

  test("a session error without assistant output still blocks the goal", async () => {
    const run = await boot();
    await run.goal("PUT", "ship the fix");
    await run.waitFor(1);
    run.append("session.status", { state: "busy" }, "2026-01-01T00:00:02Z");
    run.append("session.error", { error: { message: "provider returned 401" } }, "2026-01-01T00:00:03Z");
    run.append("session.status", { state: "idle" }, "2026-01-01T00:00:04Z");
    await Bun.sleep(50);
    expect((await run.view()).goal_blocked).toBe(true);
    expect(run.prompts()).toHaveLength(1);
    run.stop();
  });

  test("a failed assistant message is the failure after it clears session_error", async () => {
    const run = await boot();
    await run.goal("PUT", "ship the fix");
    await run.waitFor(1);
    run.append("session.status", { state: "busy" }, "2026-01-01T00:00:02Z");
    run.append("session.error", { error: { message: "first report" } }, "2026-01-01T00:00:03Z");
    run.append(
      "turn.assistant",
      { turn_id: "t-fail", msg_id: "m-fail", content: [], error: "provider returned 401" },
      "2026-01-01T00:00:04Z",
    );
    run.append("session.status", { state: "idle" }, "2026-01-01T00:00:05Z");
    await Bun.sleep(50);
    const view = await run.view();
    expect(view.session_error).toBeUndefined();
    expect(view.goal_blocked).toBe(true);
    expect(view.goal_blocked_reason).toBe("provider returned 401");
    expect(run.prompts()).toHaveLength(1);
    run.stop();
  });

  test("new work after a session error is compaction recovery, not a failed run", async () => {
    const run = await boot();
    await run.goal("PUT", "ship the fix");
    await run.waitFor(1);
    run.append("session.status", { state: "busy" }, "2026-01-01T00:00:02Z");
    run.append("session.error", { error: { message: "context overflow" } }, "2026-01-01T00:00:03Z");
    run.append("session.status", { state: "busy" }, "2026-01-01T00:00:04Z");
    run.append(
      "turn.assistant",
      { turn_id: "t-ok", msg_id: "m-ok", content: [{ type: "text", text: "continuing" }] },
      "2026-01-01T00:00:05Z",
    );
    run.append("session.status", { state: "idle" }, "2026-01-01T00:00:06Z");
    await run.waitFor(2);
    expect(run.prompts()).toHaveLength(2);
    expect((await run.view()).goal_blocked).toBeUndefined();
    run.stop();
  });

  test("an abort reported by another client becomes an interrupted hold", async () => {
    const run = await boot();
    await run.goal("PUT", "ship the fix");
    await run.waitFor(1);
    run.append("session.status", { state: "busy" }, "2026-01-01T00:00:02Z");
    run.append(
      "turn.assistant",
      { turn_id: "t-stop", msg_id: "m-stop", content: [], error: "The operation was aborted." },
      "2026-01-01T00:00:03Z",
    );
    run.append("session.error", { error: null }, "2026-01-01T00:00:04Z");
    run.append("session.status", { state: "idle" }, "2026-01-01T00:00:05Z");
    await Bun.sleep(50);
    const view = await run.view();
    expect(view.goal_paused).toBe(true);
    expect(view.goal_interrupted).toBe(true);
    expect(view.goal_blocked).toBeUndefined();
    expect(run.prompts()).toHaveLength(1);
    run.stop();
  });

  test("an abort mapped with stop_reason stopped and no error still holds the goal", async () => {
    const run = await boot();
    await run.goal("PUT", "ship the fix");
    await run.waitFor(1);
    run.append("session.status", { state: "busy" }, "2026-01-01T00:00:02Z");
    // Real OpencodeMapper output for MessageAbortedError: closeOpenMessages
    // writes stop_reason "stopped" without error, then session.error clears it.
    run.append(
      "turn.assistant",
      {
        turn_id: "t-stop",
        msg_id: "m-stop",
        content: [{ type: "text", text: "half written" }],
        stop_reason: "stopped",
      },
      "2026-01-01T00:00:03Z",
    );
    run.append("session.error", { error: null }, "2026-01-01T00:00:04Z");
    run.append("session.status", { state: "idle" }, "2026-01-01T00:00:05Z");
    await Bun.sleep(50);
    const view = await run.view();
    expect(view.goal_paused).toBe(true);
    expect(view.goal_interrupted).toBe(true);
    expect(view.goal_blocked).toBeUndefined();
    expect(run.prompts()).toHaveLength(1);
    run.stop();
  });

  test("an unfinished message closed by an ordinary idle is not an abort", async () => {
    const run = await boot();
    await run.goal("PUT", "ship the fix");
    await run.waitFor(1);
    run.append("session.status", { state: "busy" }, "2026-01-01T00:00:02Z");
    run.append("turn.user", { turn_id: "t-live", content: [{ type: "text", text: "work" }] }, "2026-01-01T00:00:02Z");
    run.append(
      "turn.assistant",
      {
        turn_id: "t-live",
        msg_id: "m-live",
        content: [{ type: "text", text: "still working" }],
        stop_reason: "interrupted",
      },
      "2026-01-01T00:00:03Z",
    );
    run.append("session.status", { state: "idle" }, "2026-01-01T00:00:04Z");
    await run.waitFor(2);
    const view = await run.view();
    expect(view.goal_paused).toBeUndefined();
    expect(view.goal_interrupted).toBeUndefined();
    expect(view.goal_blocked).toBeUndefined();
    run.stop();
  });

  test("a failure next to an unanswered reader message does not mark the goal blocked", async () => {
    const run = await boot();
    await run.goal("PUT", "ship the fix");
    await run.waitFor(1);
    run.append("session.status", { state: "busy" }, "2026-01-01T00:00:02Z");
    run.append("session.error", { error: { message: "provider returned 401" } }, "2026-01-01T00:00:03Z");
    run.append(
      "turn.user",
      { turn_id: "t-reader", content: [{ type: "text", text: "try it this way instead" }] },
      "2026-01-01T00:00:04Z",
    );
    run.append("session.status", { state: "idle" }, "2026-01-01T00:00:05Z");
    await Bun.sleep(60);
    const view = await run.view();
    expect(view.goal_blocked).toBeUndefined();
    expect(run.prompts()).toHaveLength(1);
    run.stop();
  });

  test("an auth failure blocks even when the message does not say so", async () => {
    const run = await boot();
    await run.goal("PUT", "ship the fix");
    await run.waitFor(1);
    run.append("session.status", { state: "busy" }, "2026-01-01T00:00:02Z");
    run.append(
      "session.error",
      { error: { name: "ProviderAuthError", message: "bad key", statusCode: 401, isRetryable: false } },
      "2026-01-01T00:00:03Z",
    );
    run.append("session.status", { state: "idle" }, "2026-01-01T00:00:04Z");
    await Bun.sleep(80);
    const view = await run.view();
    expect(view.goal_blocked).toBe(true);
    expect(view.goal_blocked_reason).toBe("bad key");
    expect(run.prompts()).toHaveLength(1);
    run.stop();
  });

  test("a clean run clears the retry count even while a permission is pending", async () => {
    const run = await boot();
    await run.goal("PUT", "ship the fix");
    await run.waitFor(1);
    run.append("session.status", { state: "busy" }, "2026-01-01T00:00:02Z");
    run.append("session.error", { error: { message: "fetch failed" } }, "2026-01-01T00:00:03Z");
    run.append("session.status", { state: "idle" }, "2026-01-01T00:00:04Z");
    await run.waitFor(2);
    run.append("session.status", { state: "busy" }, "2026-01-01T00:00:05Z");
    run.append(
      "turn.assistant",
      { turn_id: "t-ok", msg_id: "m-ok", content: [{ type: "text", text: "continued" }] },
      "2026-01-01T00:00:06Z",
    );
    run.append(
      "permission.requested",
      { request_id: "perm_1", tool: "bash", input: {} },
      "2026-01-01T00:00:07Z",
    );
    run.append("session.status", { state: "idle" }, "2026-01-01T00:00:08Z");
    await Bun.sleep(40);
    expect(run.prompts()).toHaveLength(2);
    run.append("permission.resolved", { request_id: "perm_1", decision: "allow", by: "user" }, "2026-01-01T00:00:09Z");
    await run.waitFor(3);
    for (let attempt = 0; attempt < 3; attempt++) {
      run.append("session.status", { state: "busy" }, `2026-01-01T00:01:${String(10 + attempt * 3).padStart(2, "0")}Z`);
      run.append("session.error", { error: { message: "fetch failed" } }, `2026-01-01T00:01:${String(11 + attempt * 3).padStart(2, "0")}Z`);
      run.append("session.status", { state: "idle" }, `2026-01-01T00:01:${String(12 + attempt * 3).padStart(2, "0")}Z`);
      await run.waitFor(4 + attempt);
      expect((await run.view()).goal_blocked).toBeUndefined();
    }
    run.stop();
  });

  test("a failed abort puts a waiting retry back", async () => {
    const run = await boot({
      "/session/ses_g/abort": () => new Response(null, { status: 500 }),
    });
    await run.goal("PUT", "ship the fix");
    await run.waitFor(1);
    run.append("session.status", { state: "busy" }, "2026-01-01T00:00:02Z");
    run.append("session.error", { error: { message: "fetch failed" } }, "2026-01-01T00:00:03Z");
    run.append("session.status", { state: "idle" }, "2026-01-01T00:00:04Z");
    expect((await run.post(`/sessions/${encodeURIComponent(sid)}/abort`)).status).toBe(502);
    expect((await run.view()).goal_paused).toBeUndefined();
    await run.waitFor(2);
    expect(run.prompts()).toHaveLength(2);
    expect((await run.view()).goal_blocked).toBeUndefined();
    run.stop();
  });

  test("a finished abort does not hide a later failure from the retry count", async () => {
    let aborts = 0;
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const run = await boot({
      "/session/ses_g/abort": async () => {
        aborts += 1;
        if (aborts === 1) return new Response(null, { status: 200 });
        await held;
        return new Response(null, { status: 500 });
      },
    });
    await run.goal("PUT", "ship the fix");
    await run.waitFor(1);
    run.append("session.status", { state: "busy" }, "2026-01-01T00:00:02Z");
    run.append("session.error", { error: { message: "fetch failed" } }, "2026-01-01T00:00:03Z");
    run.append("session.status", { state: "idle" }, "2026-01-01T00:00:04Z");
    expect((await run.post(`/sessions/${encodeURIComponent(sid)}/abort`)).status).toBe(200);
    expect((await run.view()).goal_interrupted).toBe(true);
    expect((await run.post(`/sessions/${encodeURIComponent(sid)}/prompt`, { text: "keep going" })).status).toBe(200);
    run.append("session.status", { state: "busy" }, "2026-01-01T00:00:05Z");
    run.append("session.error", { error: { message: "fetch failed" } }, "2026-01-01T00:00:06Z");
    run.append("session.status", { state: "idle" }, "2026-01-01T00:00:07Z");
    await run.waitFor(3);
    run.append("session.status", { state: "busy" }, "2026-01-01T00:00:08Z");
    const aborting = run.post(`/sessions/${encodeURIComponent(sid)}/abort`);
    await Bun.sleep(20);
    run.append("session.error", { error: { message: "fetch failed" } }, "2026-01-01T00:00:09Z");
    run.append("session.status", { state: "idle" }, "2026-01-01T00:00:10Z");
    release();
    expect((await aborting).status).toBe(502);
    await run.waitFor(4);
    expect(run.prompts()).toHaveLength(4);
    run.append("session.status", { state: "busy" }, "2026-01-01T00:00:11Z");
    run.append("session.error", { error: { message: "fetch failed" } }, "2026-01-01T00:00:12Z");
    run.append("session.status", { state: "idle" }, "2026-01-01T00:00:13Z");
    let view: Record<string, unknown> = {};
    for (let i = 0; i < 40 && !view.goal_blocked; i++) {
      await Bun.sleep(15);
      view = await run.view();
    }
    expect(view.goal_blocked).toBe(true);
    expect(run.prompts()).toHaveLength(4);
    run.stop();
  });

  test("a refused abort recounts a failure that landed while it was outstanding", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const run = await boot({
      "/session/ses_g/abort": async () => {
        await held;
        return new Response(null, { status: 500 });
      },
    });
    await run.goal("PUT", "ship the fix");
    await run.waitFor(1);
    run.append("session.status", { state: "busy" }, "2026-01-01T00:00:02Z");
    run.append("session.error", { error: { message: "fetch failed" } }, "2026-01-01T00:00:03Z");
    run.append("session.status", { state: "idle" }, "2026-01-01T00:00:04Z");
    await run.waitFor(2);
    run.append("session.status", { state: "busy" }, "2026-01-01T00:00:05Z");
    const aborting = run.post(`/sessions/${encodeURIComponent(sid)}/abort`);
    await Bun.sleep(20);
    run.append("session.error", { error: { message: "fetch failed" } }, "2026-01-01T00:00:06Z");
    run.append("session.status", { state: "idle" }, "2026-01-01T00:00:07Z");
    release();
    expect((await aborting).status).toBe(502);
    expect((await run.view()).goal_paused).toBeUndefined();
    await run.waitFor(3);
    expect(run.prompts()).toHaveLength(3);
    expect((await run.view()).goal_blocked).toBeUndefined();
    run.stop();
  });

  test("a refused abort during a retry keeps the failure count", async () => {
    const run = await boot({
      "/session/ses_g/abort": () => new Response(null, { status: 500 }),
    });
    await run.goal("PUT", "ship the fix");
    await run.waitFor(1);
    for (let attempt = 0; attempt < 3; attempt++) {
      run.append("session.status", { state: "busy" }, `2026-01-01T00:00:${String(10 + attempt * 3).padStart(2, "0")}Z`);
      run.append("session.error", { error: { message: "fetch failed" } }, `2026-01-01T00:00:${String(11 + attempt * 3).padStart(2, "0")}Z`);
      run.append("session.status", { state: "idle" }, `2026-01-01T00:00:${String(12 + attempt * 3).padStart(2, "0")}Z`);
      await run.waitFor(attempt + 2);
    }
    run.append("session.status", { state: "busy" }, "2026-01-01T00:00:30Z");
    expect((await run.post(`/sessions/${encodeURIComponent(sid)}/abort`)).status).toBe(502);
    run.append("session.error", { error: { message: "fetch failed" } }, "2026-01-01T00:00:31Z");
    run.append("session.status", { state: "idle" }, "2026-01-01T00:00:32Z");
    let view: Record<string, unknown> = {};
    for (let i = 0; i < 40 && !view.goal_blocked; i++) {
      await Bun.sleep(15);
      view = await run.view();
    }
    expect(view.goal_blocked).toBe(true);
    expect(run.prompts()).toHaveLength(4);
    run.stop();
  });

  test("a refused reader send does not disturb a retry that already started", async () => {
    const run = await boot({
      "/session/ses_g/prompt_async": async (_url, req) => {
        const body = await req.text();
        if (body.includes("try the other path")) return new Response(null, { status: 500 });
        return new Response(null, { status: 204 });
      },
    });
    await run.goal("PUT", "ship the fix");
    await run.waitFor(1);
    for (let attempt = 0; attempt < 3; attempt++) {
      run.append("session.status", { state: "busy" }, `2026-01-01T00:00:${String(10 + attempt * 3).padStart(2, "0")}Z`);
      run.append("session.error", { error: { message: "fetch failed" } }, `2026-01-01T00:00:${String(11 + attempt * 3).padStart(2, "0")}Z`);
      run.append("session.status", { state: "idle" }, `2026-01-01T00:00:${String(12 + attempt * 3).padStart(2, "0")}Z`);
      await run.waitFor(attempt + 2);
    }
    run.append("session.status", { state: "busy" }, "2026-01-01T00:00:30Z");
    expect((await run.post(`/sessions/${encodeURIComponent(sid)}/prompt`, { text: "try the other path" })).status).toBe(502);
    run.append("session.error", { error: { message: "fetch failed" } }, "2026-01-01T00:00:31Z");
    run.append("session.status", { state: "idle" }, "2026-01-01T00:00:32Z");
    let view: Record<string, unknown> = {};
    for (let i = 0; i < 40 && !view.goal_blocked; i++) {
      await Bun.sleep(15);
      view = await run.view();
    }
    expect(view.goal_blocked).toBe(true);
    expect(run.prompts().filter((prompt) => prompt.body.includes("previous step failed"))).toHaveLength(3);
    run.stop();
  });

  test("the same failed run is counted once even if its message changes", async () => {
    const run = await boot();
    await run.goal("PUT", "ship the fix");
    await run.waitFor(1);
    run.append("session.status", { state: "busy" }, "2026-01-01T00:00:02Z");
    run.append("session.error", { error: { message: "first report" } }, "2026-01-01T00:00:03Z");
    run.append("session.status", { state: "idle" }, "2026-01-01T00:00:04Z");
    run.append(
      "turn.assistant",
      { turn_id: "t-fail", msg_id: "m-fail", content: [], error: "fetch failed" },
      "2026-01-01T00:00:05Z",
    );
    run.append("session.status", { state: "idle" }, "2026-01-01T00:00:06Z");
    await Bun.sleep(10);
    expect(run.prompts()).toHaveLength(1);
    await run.waitFor(2);
    expect(run.prompts()).toHaveLength(2);
    expect((await run.view()).goal_blocked).toBeUndefined();
    run.stop();
  });

  test("pausing a goal stops a waiting retry", async () => {
    const run = await boot();
    await run.goal("PUT", "ship the fix");
    await run.waitFor(1);
    run.append("session.status", { state: "busy" }, "2026-01-01T00:00:02Z");
    run.append("session.error", { error: { message: "fetch failed" } }, "2026-01-01T00:00:03Z");
    run.append("session.status", { state: "idle" }, "2026-01-01T00:00:04Z");
    expect((await run.hold(true)).status).toBe(200);
    await Bun.sleep(80);
    expect(run.prompts()).toHaveLength(1);
    expect((await run.view()).goal_paused).toBe(true);
    expect((await run.view()).goal_blocked).toBeUndefined();
    run.stop();
  });

  test("a reader message cancels a waiting retry", async () => {
    const run = await boot();
    await run.goal("PUT", "ship the fix");
    await run.waitFor(1);
    run.append("session.status", { state: "busy" }, "2026-01-01T00:00:02Z");
    run.append("session.error", { error: { message: "fetch failed" } }, "2026-01-01T00:00:03Z");
    run.append("session.status", { state: "idle" }, "2026-01-01T00:00:04Z");
    expect((await run.post(`/sessions/${encodeURIComponent(sid)}/prompt`, { text: "try the other path" })).status).toBe(200);
    await Bun.sleep(80);
    const bodies = run.prompts().map((prompt) => prompt.body);
    expect(bodies.filter((body) => body.includes("previous step failed"))).toHaveLength(0);
    expect(bodies.some((body) => body.includes("try the other path"))).toBe(true);
    run.stop();
  });

  test("a transient session error retries the goal instead of blocking it", async () => {
    const run = await boot();
    await run.goal("PUT", "ship the fix");
    await run.waitFor(1);
    run.append("session.status", { state: "busy" }, "2026-01-01T00:00:02Z");
    run.append("session.error", { error: { message: "provider returned 503" } }, "2026-01-01T00:00:03Z");
    run.append("session.status", { state: "idle" }, "2026-01-01T00:00:04Z");
    await Bun.sleep(10);
    expect((await run.view()).goal_blocked).toBeUndefined();
    expect(run.prompts()).toHaveLength(1);
    await run.waitFor(2);
    expect(run.prompts()).toHaveLength(2);
    expect(run.prompts().at(-1)!.body).toContain("provider returned 503");
    expect((await run.view()).goal_blocked).toBeUndefined();
    run.stop();
  });

  test("a transient failure blocks the goal only after the retries are spent", async () => {
    const run = await boot();
    await run.goal("PUT", "ship the fix");
    await run.waitFor(1);
    for (let attempt = 0; attempt < 4; attempt++) {
      run.append("session.status", { state: "busy" }, `2026-01-01T00:00:${String(10 + attempt * 3).padStart(2, "0")}Z`);
      run.append(
        "session.error",
        { error: { message: "fetch failed" } },
        `2026-01-01T00:00:${String(11 + attempt * 3).padStart(2, "0")}Z`,
      );
      run.append("session.status", { state: "idle" }, `2026-01-01T00:00:${String(12 + attempt * 3).padStart(2, "0")}Z`);
      if (attempt < 3) {
        await run.waitFor(attempt + 2);
        expect((await run.view()).goal_blocked).toBeUndefined();
      }
    }
    let view: Record<string, unknown> = {};
    for (let i = 0; i < 40 && !view.goal_blocked; i++) {
      await Bun.sleep(15);
      view = await run.view();
    }
    expect(view.goal_blocked).toBe(true);
    expect(view.goal_blocked_reason).toBe("fetch failed");
    expect(run.prompts()).toHaveLength(4);
    run.stop();
  });

  test("a successful run clears the transient failure count", async () => {
    const run = await boot();
    await run.goal("PUT", "ship the fix");
    await run.waitFor(1);
    run.append("session.status", { state: "busy" }, "2026-01-01T00:00:02Z");
    run.append("session.error", { error: { message: "fetch failed" } }, "2026-01-01T00:00:03Z");
    run.append("session.status", { state: "idle" }, "2026-01-01T00:00:04Z");
    await run.waitFor(2);
    run.append("session.status", { state: "busy" }, "2026-01-01T00:00:05Z");
    run.append(
      "turn.assistant",
      { turn_id: "t-ok", msg_id: "m-ok", content: [{ type: "text", text: "continued" }] },
      "2026-01-01T00:00:06Z",
    );
    run.append("session.status", { state: "idle" }, "2026-01-01T00:00:07Z");
    await run.waitFor(3);
    run.append("session.status", { state: "busy" }, "2026-01-01T00:00:08Z");
    run.append("session.error", { error: { message: "fetch failed" } }, "2026-01-01T00:00:09Z");
    run.append("session.status", { state: "idle" }, "2026-01-01T00:00:10Z");
    await Bun.sleep(10);
    expect((await run.view()).goal_blocked).toBeUndefined();
    await run.waitFor(4);
    expect(run.prompts()).toHaveLength(4);
    expect((await run.view()).goal_blocked).toBeUndefined();
    run.stop();
  });

  test("a continuation the backend refuses is retried, then blocks the goal", async () => {
    const run = await boot({
      "/session/ses_g/prompt_async": () => new Response(null, { status: 500 }),
    });
    await run.goal("PUT", "ship the fix");
    let view: Record<string, unknown> = {};
    for (let i = 0; i < 80 && !view.goal_blocked; i++) {
      await Bun.sleep(15);
      view = await run.view();
    }
    expect(view.goal_blocked).toBe(true);
    expect(typeof view.goal_blocked_reason).toBe("string");
    expect(run.prompts().length).toBe(4);
    run.stop();
  });

  test("a refused continuation does not block or retry after a reader message took over", async () => {
    let releaseKick!: () => void;
    const kickHeld = new Promise<void>((resolve) => {
      releaseKick = resolve;
    });
    const run = await boot({
      "/session/ses_g/prompt_async": async (_url, req) => {
        const body = await req.text();
        if (body.includes("ship the fix")) {
          await kickHeld;
          return new Response("provider returned 401", { status: 401 });
        }
        return new Response(null, { status: 204 });
      },
    });
    await run.goal("PUT", "ship the fix");
    await run.waitFor(1);
    run.append(
      "turn.user",
      { turn_id: "t-reader", content: [{ type: "text", text: "handle this first" }] },
      "2026-01-01T00:00:02Z",
    );
    releaseKick();
    await Bun.sleep(60);
    const view = await run.view();
    expect(view.goal_blocked).toBeUndefined();
    expect(run.prompts()).toHaveLength(1);
    run.stop();
  });

  test("a refused continuation during an in-flight abort lets the abort win", async () => {
    let releaseKick!: () => void;
    let releaseAbort!: () => void;
    const kickHeld = new Promise<void>((resolve) => {
      releaseKick = resolve;
    });
    const abortHeld = new Promise<void>((resolve) => {
      releaseAbort = resolve;
    });
    const run = await boot({
      "/session/ses_g/prompt_async": async () => {
        await kickHeld;
        return new Response("provider returned 401", { status: 401 });
      },
      "/session/ses_g/abort": async () => {
        await abortHeld;
        return new Response(null, { status: 200 });
      },
    });
    await run.goal("PUT", "ship the fix");
    await run.waitFor(1);
    const aborting = run.post(`/sessions/${encodeURIComponent(sid)}/abort`);
    await Bun.sleep(15);
    releaseKick();
    await Bun.sleep(30);
    releaseAbort();
    expect((await aborting).status).toBe(200);
    await Bun.sleep(40);
    const view = await run.view();
    expect(view.goal_blocked).toBeUndefined();
    expect(view.goal_paused).toBe(true);
    expect(view.goal_interrupted).toBe(true);
    run.stop();
  });

  test("a refused abort during a normal run replays the idle it suppressed", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const run = await boot({
      "/session/ses_g/abort": async () => {
        await held;
        return new Response(null, { status: 500 });
      },
    });
    await run.goal("PUT", "ship the fix");
    await run.waitFor(1);
    run.append("session.status", { state: "busy" }, "2026-01-01T00:00:02Z");
    const aborting = run.post(`/sessions/${encodeURIComponent(sid)}/abort`);
    await Bun.sleep(20);
    run.append(
      "turn.assistant",
      { turn_id: "t-ok", msg_id: "m-ok", content: [{ type: "text", text: "step 1 done" }] },
      "2026-01-01T00:00:03Z",
    );
    run.append("session.status", { state: "idle" }, "2026-01-01T00:00:04Z");
    await Bun.sleep(20);
    expect(run.prompts()).toHaveLength(1);
    release();
    expect((await aborting).status).toBe(502);
    await run.waitFor(2);
    expect(run.prompts()).toHaveLength(2);
    expect((await run.view()).goal_paused).toBeUndefined();
    run.stop();
  });

  test("a refused abort while a retry finishes cleanly clears retries and continues", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const run = await boot({
      "/session/ses_g/abort": async () => {
        await held;
        return new Response(null, { status: 500 });
      },
    });
    await run.goal("PUT", "ship the fix");
    await run.waitFor(1);
    run.append("session.status", { state: "busy" }, "2026-01-01T00:00:02Z");
    run.append("session.error", { error: { message: "fetch failed" } }, "2026-01-01T00:00:03Z");
    run.append("session.status", { state: "idle" }, "2026-01-01T00:00:04Z");
    await run.waitFor(2);
    run.append("session.status", { state: "busy" }, "2026-01-01T00:00:05Z");
    const aborting = run.post(`/sessions/${encodeURIComponent(sid)}/abort`);
    await Bun.sleep(20);
    run.append(
      "turn.assistant",
      { turn_id: "t-ok", msg_id: "m-ok", content: [{ type: "text", text: "recovered" }] },
      "2026-01-01T00:00:06Z",
    );
    run.append("session.status", { state: "idle" }, "2026-01-01T00:00:07Z");
    await Bun.sleep(20);
    expect(run.prompts()).toHaveLength(2);
    release();
    expect((await aborting).status).toBe(502);
    await run.waitFor(3);
    expect(run.prompts()).toHaveLength(3);
    expect(run.prompts().at(-1)!.body).not.toContain("previous step failed");
    run.stop();
  });

  test("a stray idle after a reader prompt cancelled a retry does not recount the old failure", async () => {
    const run = await boot();
    await run.goal("PUT", "ship the fix");
    await run.waitFor(1);
    run.append("session.status", { state: "busy" }, "2026-01-01T00:00:02Z");
    run.append("session.error", { error: { message: "fetch failed" } }, "2026-01-01T00:00:03Z");
    run.append("session.status", { state: "idle" }, "2026-01-01T00:00:04Z");
    expect((await run.post(`/sessions/${encodeURIComponent(sid)}/prompt`, { text: "take over" })).status).toBe(200);
    // Stray idle before the backend emits turn.user or busy; the old session_error is still projected.
    run.append("session.status", { state: "idle" }, "2026-01-01T00:00:05Z");
    await Bun.sleep(80);
    const bodies = run.prompts().map((prompt) => prompt.body);
    expect(bodies.filter((body) => body.includes("previous step failed"))).toHaveLength(0);
    expect(bodies.some((body) => body.includes("take over"))).toBe(true);
    run.stop();
  });

  test("ProviderAuthError still blocks immediately after turn.assistant clears session_error", async () => {
    const run = await boot();
    await run.goal("PUT", "ship the fix");
    await run.waitFor(1);
    run.append("session.status", { state: "busy" }, "2026-01-01T00:00:02Z");
    run.append(
      "session.error",
      { error: { name: "ProviderAuthError", message: "bad key", statusCode: 401, isRetryable: false } },
      "2026-01-01T00:00:03Z",
    );
    run.append(
      "turn.assistant",
      { turn_id: "t-fail", msg_id: "m-fail", content: [], error: "bad key" },
      "2026-01-01T00:00:04Z",
    );
    run.append("session.status", { state: "idle" }, "2026-01-01T00:00:05Z");
    await Bun.sleep(80);
    const view = await run.view();
    expect(view.session_error).toBeUndefined();
    expect(view.goal_blocked).toBe(true);
    expect(view.goal_blocked_reason).toBe("bad key");
    expect(run.prompts()).toHaveLength(1);
    run.stop();
  });

  test("overlapping reader sends keep the retry held until the last send finishes", async () => {
    let releaseFirst!: () => void;
    let releaseSecond!: () => void;
    const firstHeld = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const secondHeld = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });
    const run = await boot({
      "/session/ses_g/prompt_async": async (_url, req) => {
        const body = await req.text();
        if (body.includes("first try")) {
          await firstHeld;
          return new Response(null, { status: 500 });
        }
        if (body.includes("second try")) {
          await secondHeld;
          return new Response(null, { status: 204 });
        }
        return new Response(null, { status: 204 });
      },
    });
    await run.goal("PUT", "ship the fix");
    await run.waitFor(1);
    run.append("session.status", { state: "busy" }, "2026-01-01T00:00:02Z");
    run.append("session.error", { error: { message: "fetch failed" } }, "2026-01-01T00:00:03Z");
    run.append("session.status", { state: "idle" }, "2026-01-01T00:00:04Z");
    const first = run.post(`/sessions/${encodeURIComponent(sid)}/prompt`, { text: "first try" });
    const second = run.post(`/sessions/${encodeURIComponent(sid)}/prompt`, { text: "second try" });
    await Bun.sleep(15);
    releaseFirst();
    expect((await first).status).toBe(502);
    // The second send is still in flight; the retry must not wake while waiting on it.
    await Bun.sleep(60);
    expect(run.prompts().filter((prompt) => prompt.body.includes("previous step failed"))).toHaveLength(0);
    releaseSecond();
    expect((await second).status).toBe(200);
    await Bun.sleep(60);
    expect(run.prompts().filter((prompt) => prompt.body.includes("previous step failed"))).toHaveLength(0);
    run.stop();
  });

  test("overlapping reader sends replay an idle the accepted send suppressed", async () => {
    let releaseFirst!: () => void;
    let releaseSecond!: () => void;
    const firstHeld = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const secondHeld = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });
    const run = await boot({
      "/session/ses_g/prompt_async": async (_url, req) => {
        const body = await req.text();
        if (body.includes("first try")) {
          await firstHeld;
          return new Response(null, { status: 204 });
        }
        if (body.includes("second try")) {
          await secondHeld;
          return new Response(null, { status: 500 });
        }
        return new Response(null, { status: 204 });
      },
    });
    await run.goal("PUT", "ship the fix");
    await run.waitFor(1);
    // The reader's own sends land on the same route, so count the goal's own.
    const continuations = () => run.prompts().filter((prompt) => prompt.body.includes("The session has a goal"));
    const waitForContinuations = async (n: number) => {
      for (let i = 0; i < 40 && continuations().length < n; i++) await Bun.sleep(15);
    };
    run.append("session.status", { state: "busy" }, "2026-01-01T00:00:02Z");
    const first = run.post(`/sessions/${encodeURIComponent(sid)}/prompt`, { text: "first try" });
    const second = run.post(`/sessions/${encodeURIComponent(sid)}/prompt`, { text: "second try" });
    await Bun.sleep(15);
    // An idle between the two sends is suppressed: nothing may race them.
    run.append("session.status", { state: "idle" }, "2026-01-01T00:00:03Z");
    await Bun.sleep(20);
    expect(continuations()).toHaveLength(1);
    releaseFirst();
    expect((await first).status).toBe(200);
    releaseSecond();
    expect((await second).status).toBe(502);
    // The refused send is the last one out, so the idle it suppressed must replay.
    await waitForContinuations(2);
    expect(continuations()).toHaveLength(2);
    expect((await run.view()).goal_blocked).toBeUndefined();
    run.stop();
  });

  test("compacting after a kick is not a new run, so the next idle sends no second continuation", async () => {
    const run = await boot();
    await run.goal("PUT", "ship the fix");
    await run.waitFor(1);
    run.append("session.status", { state: "compacting" }, "2026-01-01T00:00:02Z");
    run.append("session.status", { state: "idle" }, "2026-01-01T00:00:03Z");
    await Bun.sleep(40);
    expect(run.prompts()).toHaveLength(1);
    // busy really is a new run: the idle after it continues.
    run.append("session.status", { state: "busy" }, "2026-01-01T00:00:04Z");
    run.append("session.status", { state: "idle" }, "2026-01-01T00:00:05Z");
    await run.waitFor(2);
    expect(run.prompts()).toHaveLength(2);
    run.stop();
  });

  test("compacting during an in-flight abort does not erase the idle that abort suppressed", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const run = await boot({
      "/session/ses_g/abort": async () => {
        await held;
        return new Response(null, { status: 500 });
      },
    });
    await run.goal("PUT", "ship the fix");
    await run.waitFor(1);
    run.append("session.status", { state: "busy" }, "2026-01-01T00:00:02Z");
    const aborting = run.post(`/sessions/${encodeURIComponent(sid)}/abort`);
    await Bun.sleep(20);
    run.append("session.status", { state: "idle" }, "2026-01-01T00:00:03Z");
    run.append("session.status", { state: "compacting" }, "2026-01-01T00:00:04Z");
    // The projection leaves the session idle and failed; nothing else will decide.
    run.append("session.error", { error: null }, "2026-01-01T00:00:05Z");
    await Bun.sleep(20);
    expect(run.prompts()).toHaveLength(1);
    release();
    expect((await aborting).status).toBe(502);
    await run.waitFor(2);
    expect(run.prompts()).toHaveLength(2);
    expect((await run.view()).goal_paused).toBeUndefined();
    run.stop();
  });

  test("a retry parked by a pending ask still wakes after a refused abort replayed its idle", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const run = await boot({
      "/session/ses_g/abort": async () => {
        await held;
        return new Response(null, { status: 500 });
      },
    });
    await run.goal("PUT", "ship the fix");
    await run.waitFor(1);
    run.append("session.status", { state: "busy" }, "2026-01-01T00:00:02Z");
    run.append("session.error", { error: { message: "fetch failed" } }, "2026-01-01T00:00:03Z");
    run.append("session.status", { state: "idle" }, "2026-01-01T00:00:04Z");
    // A pending ask parks the retry: its timer fires, nothing is sent, the entry stays.
    run.append("permission.requested", { request_id: "perm_1", tool: "bash", input: {} }, "2026-01-01T00:00:05Z");
    await Bun.sleep(60);
    expect(run.prompts().filter((prompt) => prompt.body.includes("previous step failed"))).toHaveLength(0);
    const aborting = run.post(`/sessions/${encodeURIComponent(sid)}/abort`);
    await Bun.sleep(20);
    run.append("permission.resolved", { request_id: "perm_1", decision: "allow", by: "user" }, "2026-01-01T00:00:06Z");
    run.append("session.status", { state: "idle" }, "2026-01-01T00:00:07Z");
    await Bun.sleep(20);
    expect(run.prompts()).toHaveLength(1);
    release();
    expect((await aborting).status).toBe(502);
    // The replayed idle is the same failed run, but the goal must not stop here.
    await run.waitFor(2);
    expect(run.prompts().filter((prompt) => prompt.body.includes("previous step failed"))).toHaveLength(1);
    expect((await run.view()).goal_blocked).toBeUndefined();
    run.stop();
  });

  test("a reader send overlapping an in-flight abort does not leave stale abort flags", async () => {
    let releaseAbort!: () => void;
    const abortHeld = new Promise<void>((resolve) => {
      releaseAbort = resolve;
    });
    const run = await boot({
      "/session/ses_g/abort": async () => {
        await abortHeld;
        return new Response(null, { status: 200 });
      },
    });
    await run.goal("PUT", "ship the fix");
    await run.waitFor(1);
    run.append("session.status", { state: "busy" }, "2026-01-01T00:00:02Z");
    run.append("session.error", { error: { message: "fetch failed" } }, "2026-01-01T00:00:03Z");
    run.append("session.status", { state: "idle" }, "2026-01-01T00:00:04Z");
    const aborting = run.post(`/sessions/${encodeURIComponent(sid)}/abort`);
    await Bun.sleep(15);
    expect((await run.post(`/sessions/${encodeURIComponent(sid)}/prompt`, { text: "keep going" })).status).toBe(200);
    releaseAbort();
    expect((await aborting).status).toBe(200);
    const view = await run.view();
    expect(view.goal_paused).toBeUndefined();
    expect(view.goal_interrupted).toBeUndefined();
    run.stop();
  });

  test("an abort holds the goal until the user sends their own prompt", async () => {
    const run = await boot();
    await run.goal("PUT", "ship the fix");
    await run.waitFor(1);
    expect((await run.post(`/sessions/${encodeURIComponent(sid)}/abort`)).status).toBe(200);
    expect((await run.view()).goal_paused).toBe(true);
    expect((await run.view()).goal_interrupted).toBe(true);
    run.append("session.status", { state: "idle" }, "2026-01-01T00:00:07Z");
    await Bun.sleep(50);
    expect(run.prompts()).toHaveLength(1);
    expect((await run.post(`/sessions/${encodeURIComponent(sid)}/prompt`, { text: "keep going" })).status).toBe(200);
    expect((await run.view()).goal_paused).toBeUndefined();
    expect((await run.view()).goal_interrupted).toBeUndefined();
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

  test("an explicit pause is not lifted by a message", async () => {
    const run = await boot();
    await run.goal("PUT", "ship the fix");
    await run.waitFor(1);
    expect((await run.hold(true)).status).toBe(200);
    expect((await run.post(`/sessions/${encodeURIComponent(sid)}/prompt`, { text: "still hold" })).status).toBe(200);
    run.append("session.status", { state: "busy" }, "2026-01-01T00:00:02Z");
    run.append("session.status", { state: "idle" }, "2026-01-01T00:00:03Z");
    await Bun.sleep(50);
    expect((await run.view()).goal_paused).toBe(true);
    // The first continuation and the reader's own message; nothing more.
    expect(run.prompts()).toHaveLength(2);
    run.stop();
  });

  test("a failed abort leaves the goal active", async () => {
    const run = await boot({
      "/session/ses_g/abort": () => new Response(null, { status: 500 }),
    });
    await run.goal("PUT", "ship the fix");
    await run.waitFor(1);
    expect((await run.post(`/sessions/${encodeURIComponent(sid)}/abort`)).status).toBe(502);
    expect((await run.view()).goal_paused).toBeUndefined();
    run.append("session.status", { state: "busy" }, "2026-01-01T00:00:02Z");
    run.append("session.status", { state: "idle" }, "2026-01-01T00:00:03Z");
    await run.waitFor(2);
    expect(run.prompts()).toHaveLength(2);
    run.stop();
  });

  test("pausing an interrupted goal makes a later message keep the hold", async () => {
    const run = await boot();
    await run.goal("PUT", "ship the fix");
    await run.waitFor(1);
    expect((await run.post(`/sessions/${encodeURIComponent(sid)}/abort`)).status).toBe(200);
    expect((await run.view()).goal_interrupted).toBe(true);
    expect((await run.hold(true)).status).toBe(200);
    expect((await run.view()).goal_paused).toBe(true);
    expect((await run.view()).goal_interrupted).toBeUndefined();
    expect((await run.post(`/sessions/${encodeURIComponent(sid)}/prompt`, { text: "do not resume" })).status).toBe(200);
    run.append("session.status", { state: "busy" }, "2026-01-01T00:00:02Z");
    run.append("session.status", { state: "idle" }, "2026-01-01T00:00:03Z");
    await Bun.sleep(50);
    expect((await run.view()).goal_paused).toBe(true);
    expect(run.prompts()).toHaveLength(2);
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
