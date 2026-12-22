// The firing loop.
//
// One timer, always aimed at the soonest next_at — re-armed after every run
// and every mutation, so a wake also self-heals after sleep or a long delay
// (setTimeout tops out around 24.8 days; the clamp below wakes well inside
// that). A fire never queues: a session that is busy answers "skipped-busy"
// and the schedule advances to its next beat instead of piling prompts on a
// turn that is already running.
//
// What a fire is allowed to do is the point of the injected surface: prompt
// an existing session or create one — the exact two verbs `sessionControl`
// exposes, which take the same code paths a user's prompt does. The timer is
// the plugin's own code (policy does not gate it — see the platform doc), so
// it may do nothing else.

import { randomBytes } from "node:crypto";
import type { Logger, PluginEvent } from "@agent-strata/plugin-sdk";
import type { SessionView } from "@agent-strata/projector";
import { followingAt, type RunResult, type RunTrigger, type Schedule, type ScheduleModel } from "./model";
import type { ScheduleRunsFile } from "./runs-file";
import type { SchedulesFile } from "./schedules-file";

export interface ScheduleControl {
  connections(): { id: string; agent: string; canPrompt: boolean }[];
  connectionOf(sessionId: string): string | undefined;
  create(opts: { connectionId: string; title?: string; directory?: string }, signal?: AbortSignal): Promise<{ sessionId: string }>;
  prompt(sessionId: string, text: string, opts?: { signal?: AbortSignal; model?: ScheduleModel }): Promise<void>;
}

export interface EngineDeps {
  file: SchedulesFile;
  runs?: ScheduleRunsFile;
  control: ScheduleControl;
  /** live session view — the busy check before a prompt lands */
  view(sessionId: string): SessionView;
  /** the creating session's workspace, for new-session targets */
  workspaceOf(sessionId: string): string | undefined;
  logger: Logger;
  emit(event: PluginEvent): void;
  now(): number;
  /** a missed fire still runs when it is this recent (default 30 min) */
  catchupWindowMs: number;
  /** one create/prompt may not hold the whole firing loop longer than this */
  operationTimeoutMs?: number;
}

/** Never arm further out than this — the timer cap and sleep drift both live inside it. */
const REARM_CAP_MS = 6 * 60 * 60 * 1000;
const OPERATION_TIMEOUT_MS = 30_000;

interface FireOptions {
  trigger: RunTrigger;
  advance: boolean;
  runId?: string;
  scheduledAt?: string;
  sessionId?: string;
}

export class ScheduleEngine {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly firing = new Set<string>();
  private readonly inflight = new Set<AbortController>();
  private stopped = true;
  private generation = 0;

  constructor(private readonly deps: EngineDeps) {}

  /** Arm the loop and settle whatever was missed while the service was down. */
  async start(): Promise<void> {
    this.stopped = false;
    await this.runDue(true);
    this.rearm();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.generation += 1;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    for (const controller of this.inflight) controller.abort(new Error("schedule stopped"));
  }

  /** The soonest pending wake, for callers that just changed the table. */
  rearm(): void {
    if (this.stopped) return;
    if (this.timer) clearTimeout(this.timer);
    const now = this.deps.now();
    const next = this.deps.file
      .load()
      .filter((s) => s.enabled && s.next_at !== null)
      .map((s) => Date.parse(s.next_at!))
      .reduce((min, at) => Math.min(min, at), Number.POSITIVE_INFINITY);
    if (!Number.isFinite(next)) {
      this.timer = undefined;
      return;
    }
    const delay = Math.min(Math.max(next - now, 0), REARM_CAP_MS);
    this.timer = setTimeout(() => {
      void this.runDue(false).finally(() => this.rearm());
    }, delay);
    (this.timer as { unref?: () => void }).unref?.();
  }

  /**
   * Fire everything due. On startup (`catchup`) a beat missed while the
   * service was down runs once inside the window and is otherwise marked
   * `missed`; either way the schedule advances — never a backlog replay.
   */
  async runDue(catchup: boolean): Promise<void> {
    const generation = this.generation;
    const now = this.deps.now();
    for (const s of this.deps.file.load()) {
      if (generation !== this.generation) return;
      if (!s.enabled || s.next_at === null || this.firing.has(s.id)) continue;
      const due = Date.parse(s.next_at);
      if (due > now) continue;
      if (catchup && now - due > this.deps.catchupWindowMs) {
        this.deps.file.mutate((all) => {
          const cur = all.find((x) => x.id === s.id);
          if (cur) this.settle(cur, now, "missed", "service was down past the catch-up window", "missed-window");
        });
        continue;
      }
      await this.fire(s.id, catchup ? "late" : "ok");
    }
  }

  /**
   * Settle a skipped fire, naming the kind of busy.
   *
   * A session with an open question or permission ask is not working — it is
   * parked until a person answers, which can be hours. "Busy" reads as a beat
   * that was simply crowded out; the reader debugging a run that never
   * progresses deserves the difference.
   */
  private settleSkip(s: Schedule, now: number, sessionId: string, options?: FireOptions): void {
    let waiting = false;
    try {
      const view = this.deps.view(sessionId);
      waiting =
        view.pending_questions.length > 0 || view.pending_permissions.some((p) => p.decision === undefined);
    } catch {
      // An unreadable target has its own verdict upstream; a skip here is just busy.
    }
    const next: FireOptions = options
      ? { ...options, sessionId }
      : { trigger: "schedule", advance: true, scheduledAt: s.next_at ?? undefined, sessionId };
    if (waiting) this.settle(s, now, "skipped-waiting", "session was waiting on a person; not queued", "waiting", next);
    else this.settle(s, now, "skipped-busy", "session was busy; not queued", "busy", next);
  }

  /** Mark a schedule's last result and, for a timed fire, advance its next beat. */
  private settle(
    s: Schedule,
    now: number,
    result: RunResult,
    note?: string,
    code?: string,
    options: FireOptions = { trigger: "schedule", advance: true, scheduledAt: s.next_at ?? undefined },
  ): void {
    s.last_run_at = new Date(now).toISOString();
    s.last_result = result;
    s.last_note = note;
    s.last_code = code;
    if (options.advance) {
      if (s.when.kind === "at") {
        s.enabled = false;
        s.next_at = null;
      } else {
        s.next_at = isoOrNull(followingAt(s.when, now));
      }
    }
    this.deps.runs?.append({
      id: options.runId ?? `run_${randomBytes(6).toString("hex")}`,
      schedule_id: s.id,
      trigger: options.trigger,
      scheduled_at: options.scheduledAt,
      ran_at: s.last_run_at,
      result,
      note,
      code,
      session_id: options.sessionId ?? (s.target.kind === "session" ? s.target.session_id : undefined),
    });
  }

  /** Exercise the same dispatch path without changing the schedule's next beat. */
  async runNow(id: string): Promise<void> {
    if (this.firing.has(id)) throw new Error("schedule is already running");
    await this.fire(id, "ok", { trigger: "manual", advance: false });
  }

  private operation<T>(work: Promise<T>, controller: AbortController): Promise<T> {
    if (controller.signal.aborted) return Promise.reject(controller.signal.reason);
    return new Promise<T>((resolve, reject) => {
      const abort = () => reject(controller.signal.reason);
      controller.signal.addEventListener("abort", abort, { once: true });
      work.then(resolve, reject).finally(() => controller.signal.removeEventListener("abort", abort));
    });
  }

  private async fire(
    id: string,
    result: RunResult,
    options: FireOptions = { trigger: "schedule", advance: true },
  ): Promise<void> {
    this.firing.add(id);
    const controller = new AbortController();
    this.inflight.add(controller);
    const deadline = setTimeout(
      () => controller.abort(new Error("schedule operation timed out")),
      this.deps.operationTimeoutMs ?? OPERATION_TIMEOUT_MS,
    );
    const now = this.deps.now();
    try {
      const s = this.deps.file.load().find((x) => x.id === id);
      const timed = options.trigger === "schedule";
      if (!s || (timed && (!s.enabled || s.next_at === null))) return;
      let note: string | undefined;
      const runOptions: FireOptions = {
        ...options,
        runId: options.runId ?? `run_${randomBytes(6).toString("hex")}`,
        scheduledAt: options.scheduledAt ?? (timed ? s.next_at ?? undefined : undefined),
      };

      if (s.target.kind === "session") {
        let busy = false;
        try {
          busy = this.deps.view(s.target.session_id).busy;
        } catch {
          // the target is gone — say so on the schedule rather than lose it silently
          this.deps.file.mutate((all) => {
            const cur = all.find((x) => x.id === id);
            if (cur) {
              if (timed) cur.enabled = false;
              this.settleDisabled(
                cur,
                "failed",
                `target session ${s.target.kind === "session" ? s.target.session_id : "?"} is not readable`,
                "target-unreadable",
                runOptions,
              );
            }
          });
          this.deps.emit({ type: "changed" });
          return;
        }
        // The scope is checked here too, not only where the target was
        // named: the session may have moved out of the creator's
        // workspace since, and a fire must not cross that line.
        const targetId = s.target.session_id;
        if (!this.inScope(s, targetId)) {
          this.deps.file.mutate((all) => {
            const cur = all.find((x) => x.id === id);
            if (cur) {
              if (timed) cur.enabled = false;
              this.settleDisabled(
                cur,
                "failed",
                `target session ${targetId} is outside this schedule's workspace`,
                "target-out-of-scope",
                runOptions,
              );
            }
          });
          this.deps.emit({ type: "changed" });
          return;
        }
        if (busy) {
          this.deps.file.mutate((all) => {
            const cur = all.find((x) => x.id === id);
            if (cur) this.settleSkip(cur, now, targetId, runOptions);
          });
          this.deps.emit({ type: "changed" });
          return;
        }
      }

      try {
        if (s.target.kind === "new_session") {
          const conn =
            s.target.connection_id ??
            this.deps.control.connectionOf(s.created_by) ??
            this.deps.control.connections().find((candidate) => candidate.canPrompt)?.id;
          if (!conn) throw new Error("no connection to create a session on");
          const directory = s.workspace ?? this.deps.workspaceOf(s.created_by);
          const created = await this.operation(
            this.deps.control.create(
              {
                connectionId: conn,
                title: `schedule: ${s.name}`,
                directory,
              },
              controller.signal,
            ),
            controller,
          );
          note = `new session ${created.sessionId}`;
          runOptions.sessionId = created.sessionId;
          await this.operation(
            this.deps.control.prompt(created.sessionId, this.text(s, runOptions.runId!), {
              signal: controller.signal,
              ...(s.model ? { model: s.model } : {}),
            }),
            controller,
          );
        } else {
          // Re-checked: the session may have turned busy between the check
          // above and this prompt. A prompt that lands on a running turn is
          // what a human's own send does too, but the engine promised not
          // to.
          if (this.busy(s.target.session_id)) {
            const targetId = s.target.session_id;
            this.deps.file.mutate((all) => {
              const cur = all.find((x) => x.id === id);
              if (cur) this.settleSkip(cur, now, targetId, runOptions);
            });
            this.deps.emit({ type: "changed" });
            return;
          }
          await this.operation(this.deps.control.prompt(s.target.session_id, this.text(s, runOptions.runId!), { signal: controller.signal }), controller);
        }
        this.deps.file.mutate((all) => {
          const cur = all.find((x) => x.id === id);
          if (cur) this.settle(cur, now, result, note, undefined, runOptions);
        });
      } catch (error) {
        this.deps.file.mutate((all) => {
          const cur = all.find((x) => x.id === id);
          if (cur) this.settle(cur, now, "failed", error instanceof Error ? error.message : String(error), "failed", runOptions);
        });
      }
      this.deps.emit({ type: "changed" });
    } finally {
      clearTimeout(deadline);
      this.inflight.delete(controller);
      this.firing.delete(id);
    }
  }

  /** A target configuration failure still reports what happened to the run. */
  private settleDisabled(
    s: Schedule,
    result: RunResult,
    note: string,
    code: string,
    options: FireOptions = { trigger: "schedule", advance: true, scheduledAt: s.next_at ?? undefined },
  ): void {
    this.settle(s, this.deps.now(), result, note, code, { ...options, advance: false });
    if (options.advance) s.next_at = null;
  }

  /**
   * A target is in scope when it is the creator's own session or shares
   * the creator's workspace - the rule the plugin applies when the
   * target is named, checked again here because a session can change
   * its workspace, and because the rule must hold at the moment the
   * prompt actually goes out.
   */
  private inScope(s: Schedule, sessionId: string): boolean {
    if (sessionId === s.created_by) return true;
    const ws = s.workspace ?? this.deps.workspaceOf(s.created_by);
    if (ws === undefined) return false;
    try {
      return this.deps.view(sessionId).workspace === ws;
    } catch {
      return false;
    }
  }

  /** Whether a session is running a turn right now. */
  private busy(sessionId: string): boolean {
    try {
      return this.deps.view(sessionId).busy;
    } catch {
      return false;
    }
  }

  private text(s: Schedule, runId: string): string {
    return `[scheduled: ${s.name}] [run: ${runId}]\n\n${s.prompt}`;
  }
}

function isoOrNull(at: number | null): string | null {
  return at === null ? null : new Date(at).toISOString();
}
