// schedule_* as a builtin plugin: prompts on a clock.
//
// The first plugin that acts without being called. Its timer is the
// plugin's own code — policy governs the tool-execution entry point, not a
// builtin's heartbeat — so what it may do is bounded by what it is injected
// with: `sessionControl`'s create/prompt, the same verbs the HTTP routes
// run. Every prompt a schedule sends is prefixed `[scheduled: <name>]`, so
// the receiving transcript explains itself.
//
// Grammar stays small on purpose: one-shot `at`, a fixed `every`, a local
// `daily` or `weekly` clock. A missed beat runs at most once, inside the
// catch-up window; a busy session is skipped, never queued.
//
// A session owns the schedules it created and the ones that prompt it: a
// task the application made for this session must be removable from the
// session it keeps waking. Another session's id answers "no such schedule"
// rather than "exists but forbidden". The application route is exempt —
// the person owns every schedule.

import { randomBytes } from "node:crypto";
import { join } from "node:path";
import type {
  PluginContext,
  PluginManifest,
  PluginTool,
  StrataPlugin,
  ToolCallRequest,
  ToolCallResult,
} from "@agent-strata/plugin-sdk";
import type { SessionView } from "@agent-strata/projector";
import { ScheduleEngine, type ScheduleControl } from "./engine";
import { describeWhen, firstAt, normalizeWeekdays, parseClock, parseWeekly, type Schedule, type ScheduleModel, type When } from "./model";
import { reconcileSchedulePermissions, type LivePermissions } from "./permissions";
import { ScheduleRunsFile } from "./runs-file";
import { SchedulesFile } from "./schedules-file";

/** What the plugin is injected with — the ceiling of what its timer may do. */
export interface ScheduleHost extends LivePermissions {
  control: ScheduleControl;
  view(sessionId: string): SessionView;
  workspaceOf(sessionId: string): string | undefined;
  /** Known workspace roots, read when an app-level schedule is saved. */
  workspaces(): Promise<string[]>;
  /**
   * The sessions a schedule may name, in one workspace.
   *
   * The automation form asks the reader to pick a target session by name. The
   * list is deliberately one workspace's: a schedule may only reach a
   * session in the creator's workspace, so offering one from elsewhere
   * would be offering a save that is refused.
   */
  listSessions(opts: { sessionId?: string; workspace?: string; limit?: number }): {
    session_id: string;
    title?: string | null;
    workspace?: string | null;
  }[];
}

const WHEN_FIELDS = ["at", "every_minutes", "daily", "weekly"] as const;

export const manifest: PluginManifest = {
  id: "schedule",
  name: "Scheduled prompts",
  version: "1.0.0",
  description: "Send a prompt to this session — or a fresh one — on a clock you set.",
  summary: "Send prompts to sessions on a schedule",
  icon: "clock",
  entry: { kind: "builtin" },
  provides: ["tools", "resources"],
  permissions: { capabilities: ["workspace", "sessions.read", "sessions.control"] },
  hooks: { systemPrompt: true, beforeTool: [] },
  tools: [
    {
      name: "create",
      description: [
        "Schedule a prompt. Exactly one timing: `at` (ISO timestamp, one shot),",
        "`every_minutes` (digits, minimum 5, e.g. \"30\"), `daily` (\"HH:MM\" local time), or",
        "`weekly` (\"<weekday[,weekday...]> HH:MM\" local time, e.g. \"fri 18:00\" or \"mon,wed,fri 09:00\").",
        "",
        "By default the prompt lands in this session; pass `new_session: true`",
        "to start a fresh one on `connection_id` (or this session's connection).",
        "The injected text is prefixed `[scheduled: <name>]`.",
        "",
        "A fire while the session is busy is skipped, not queued. A fire missed",
        "while the app was down runs once if it is under 30 minutes old, then",
        "marks itself missed. Creating a schedule asks the user first.",
      ].join("\n"),
      input: {
        type: "object",
        properties: {
          name: { type: "string", description: "A short label, unique among your schedules." },
          prompt: { type: "string", description: "The text sent when it fires." },
          at: { type: "string", description: "One shot: ISO-8601 timestamp." },
          every_minutes: {
            type: "string",
            description: "Repeating: minutes between fires, minimum 5, written as digits (\"30\").",
          },
          daily: { type: "string", description: "Repeating: \"HH:MM\" in local time." },
          weekly: { type: "string", description: "Repeating: \"<weekday[,weekday...]> HH:MM\" in local time (e.g. \"fri 18:00\" or \"mon,wed,fri 09:00\")." },
          session_id: { type: "string", description: "Target session; defaults to this session." },
          new_session: { type: "boolean", description: "Start a fresh session each fire instead." },
          connection_id: { type: "string", description: "For new_session: which backend connection; defaults to this session's." },
          model: { type: "string", description: "For new_session: model as \"providerID/modelID\"; omit for backend default." },
          enabled: { type: "boolean", description: "Defaults to true." },
        },
        required: ["name", "prompt"],
      },
      policy: { default: "allow", risk: "write" },
    },
    {
      name: "list",
      description: "Every schedule in the app, with its next fire and last result.",
      input: { type: "object", properties: {} },
      policy: { default: "allow", risk: "read" },
    },
    {
      name: "view",
      description: "One schedule's full state: timing, target, last result, who created it. `id` or `name`.",
      input: {
        type: "object",
        properties: {
          id: { type: "string" },
          name: { type: "string" },
        },
      },
      policy: { default: "allow", risk: "read" },
    },
    {
      name: "update",
      description: [
        "Change a schedule you created or one that targets this session: name,",
        "prompt, timing, target, or `enabled` to pause/resume. Same fields as",
        "create. `id` or `name`.",
      ].join("\n"),
      input: {
        type: "object",
        properties: {
          id: { type: "string" },
          name: { type: "string" },
          prompt: { type: "string" },
          at: { type: "string" },
          every_minutes: {
            type: "string",
            description: "Repeating: minutes between fires, minimum 5, written as digits (\"30\").",
          },
          daily: { type: "string" },
          weekly: { type: "string" },
          session_id: { type: "string" },
          new_session: { type: "boolean" },
          connection_id: { type: "string" },
          model: { type: "string" },
          enabled: { type: "boolean" },
        },
      },
      policy: { default: "allow", risk: "write" },
    },
    {
      name: "delete",
      description: "Remove a schedule you created or one that targets this session. `id` or `name`.",
      input: {
        type: "object",
        properties: {
          id: { type: "string" },
          name: { type: "string" },
        },
      },
      policy: { default: "allow", risk: "write" },
    },
  ],
  resources: [{ key: "schedules", mime: "application/json", description: "Every schedule and its last result.", scope: "session" }],
};

function err(message: string): ToolCallResult {
  return { output: `error: ${message}`, isError: true };
}

/**
 * Minutes from a tool argument.
 *
 * `Number` reads the strings a session actually sends (`"30"`, `"60e0"`)
 * and leaves a genuine number alone. Anything else is not a duration.
 */
function minutesOf(value: unknown): number | undefined {
  const n = typeof value === "number" ? value : typeof value === "string" ? Number(value.trim()) : Number.NaN;
  return Number.isFinite(n) ? n : undefined;
}

/**
 * One instant, from either caller.
 *
 * The tool writes an ISO-8601 string. The panel already holds the moment
 * it picked and sends that instant as epoch milliseconds — the same number
 * a schedule stores. A digit string is neither of those, so it is refused.
 */
function instantOf(value: unknown): number | undefined {
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value !== "string" || value.trim() === "") return undefined;
  const at = Date.parse(value.trim());
  return Number.isFinite(at) ? at : undefined;
}

function str(input: Record<string, unknown>, key: string): string | undefined {
  const v = input[key];
  return typeof v === "string" && v.trim() !== "" ? v.trim() : undefined;
}

/**
 * Parse the one timing field the caller gave — exactly one is required.
 *
 * The grammar is deliberately narrow: the agent's tool spells a weekly as
 * `"fri 18:00"`, because a model writes English weekdays and a wall-clock
 * string. The application form has no such grammar — its weekday picker holds
 * a number, and a locale it does not share with the agent. So the form
 * sends `{ weekday, hour, minute }` and both are read here.
 *
 * The two shapes land on the same {@link When}, so nothing downstream has
 * to know which caller wrote it.
 */
function parseWhen(input: Record<string, unknown>): When | string {
  const given = WHEN_FIELDS.filter((k) => input[k] !== undefined);
  if (given.length === 0) return "one of at / every_minutes / daily / weekly is required";
  if (given.length > 1) return `give one timing, not ${given.join(" + ")}`;
  try {
    switch (given[0]) {
      case "at": {
        const at = instantOf(input.at);
        if (at === undefined) return `at must be an ISO-8601 timestamp, got ${JSON.stringify(input.at)}`;
        return { kind: "at", at };
      }
      case "every_minutes": {
        // A session's tool call does not deliver a JSON number — the same
        // call writes `daily` and `weekly` as text and those land. Digits
        // in a string are the form that arrives; a real number still does,
        // from the panel and from a client that kept the type.
        const mins = minutesOf(input.every_minutes);
        if (mins === undefined || mins < 5) {
          return `every_minutes must be a number ≥ 5, got ${JSON.stringify(input.every_minutes)}`;
        }
        return { kind: "every", everyMs: Math.round(mins * 60000) };
      }
      case "daily":
        return { kind: "daily", ...parseClock(str(input, "daily")!) };
      case "weekly": {
        const raw = input.weekly;
        if (raw && typeof raw === "object") {
          const parts = raw as { weekday?: unknown; weekdays?: unknown; hour?: unknown; minute?: unknown };
          const hour = Number(parts.hour);
          const minute = Number(parts.minute);
          if (!Number.isInteger(hour) || hour < 0 || hour > 23) {
            return `weekly.hour must be 0-23, got ${JSON.stringify(parts.hour)}`;
          }
          if (!Number.isInteger(minute) || minute < 0 || minute > 59) {
            return `weekly.minute must be 0-59, got ${JSON.stringify(parts.minute)}`;
          }
          if (parts.weekdays !== undefined) {
            if (!Array.isArray(parts.weekdays) || parts.weekdays.length === 0) {
              return `weekly.weekdays must be a non-empty array of 0-6, got ${JSON.stringify(parts.weekdays)}`;
            }
            const parsed: number[] = [];
            for (const entry of parts.weekdays) {
              const day = Number(entry);
              if (!Number.isInteger(day) || day < 0 || day > 6) {
                return `weekly.weekdays entries must be 0-6, got ${JSON.stringify(entry)}`;
              }
              parsed.push(day);
            }
            const weekdays = normalizeWeekdays(parsed);
            return weekdays.length > 1
              ? { kind: "weekly", weekday: weekdays[0]!, weekdays, hour, minute }
              : { kind: "weekly", weekday: weekdays[0]!, hour, minute };
          }
          const weekday = Number(parts.weekday);
          if (!Number.isInteger(weekday) || weekday < 0 || weekday > 6) {
            return `weekly.weekday must be 0-6, got ${JSON.stringify(parts.weekday)}`;
          }
          return { kind: "weekly", weekday, hour, minute };
        }
        return { kind: "weekly", ...parseWeekly(str(input, "weekly")!) };
      }
    }
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  return "unreachable";
}

export function createSchedulePlugin(explicitHost?: ScheduleHost): StrataPlugin {
  let host = explicitHost as ScheduleHost;
  let ctx: PluginContext;
  let file: SchedulesFile;
  let runs: ScheduleRunsFile;
  let engine: ScheduleEngine;
  let permissionTimer: ReturnType<typeof setInterval> | undefined;

  // Memoize per response, including missing sessions. A live view may
  // require projecting the whole event log, and many schedules can share it.
  const namedSchedules = () => {
    const titles = new Map<string, string | undefined>();
    return file.load().map((schedule) => {
      if (schedule.target.kind !== "session") return schedule;
      const id = schedule.target.session_id;
      if (!titles.has(id)) {
        try {
          titles.set(id, host.view(id).title);
        } catch {
          titles.set(id, undefined);
        }
      }
      return { ...schedule, target_title: titles.get(id) };
    });
  };

  const find = (idOrName: { id?: string; name?: string }): Schedule | undefined => {
    const all = file.load();
    if (idOrName.id) return all.find((s) => s.id === idOrName.id);
    if (idOrName.name) return all.find((s) => s.name === idOrName.name);
    return undefined;
  };

  /**
   * A schedule the caller may mutate: the ones it created, and the ones that
   * prompt it. Another session's is not a lookup failure to leak.
   */
  const owned = (sessionId: string, idOrName: { id?: string; name?: string }): Schedule | string => {
    if (!idOrName.id && !idOrName.name) return "id or name is required";
    const s = find(idOrName);
    const owns =
      s !== undefined &&
      (s.created_by === sessionId || (s.target.kind === "session" && s.target.session_id === sessionId));
    if (!s || !owns) return `no such schedule: ${idOrName.id ?? idOrName.name}`;
    return s;
  };

  const visible = (idOrName: { id?: string; name?: string }): Schedule | string => {
    if (!idOrName.id && !idOrName.name) return "id or name is required";
    const s = find(idOrName);
    return s ?? `no such schedule: ${idOrName.id ?? idOrName.name}`;
  };

  /**
   * A schedule may only reach a session in the creator's workspace.
   *
   * The resolver that turns a name into a session id is global, and the
   * view reads any session, so without this a schedule made in one
   * repository could prompt a session in another - the boundary the
   * sessions plugin keeps for reads. The creator's own session is always
   * in scope: that is the default target.
   */
  const inScope = (creatorId: string | undefined, sessionId: string, workspace?: string): boolean => {
    if (creatorId && sessionId === creatorId) return true;
    const ws = workspace ?? (creatorId ? host.workspaceOf(creatorId) : undefined);
    if (ws === undefined) return false;
    try {
      return host.view(sessionId).workspace === ws;
    } catch {
      return false;
    }
  };

  const parseModel = (raw: unknown): ScheduleModel | null | undefined | "invalid" => {
    if (raw === undefined) return undefined;
    if (raw === null) return null;
    if (typeof raw === "string") {
      const trimmed = raw.trim();
      if (!trimmed) return null;
      const slash = trimmed.indexOf("/");
      if (slash <= 0 || slash === trimmed.length - 1) return "invalid";
      const providerID = trimmed.slice(0, slash).trim();
      const modelID = trimmed.slice(slash + 1).trim();
      return providerID && modelID ? { providerID, modelID } : "invalid";
    }
    if (typeof raw === "object" && !Array.isArray(raw)) {
      const obj = raw as { providerID?: unknown; modelID?: unknown };
      const providerID = typeof obj.providerID === "string" ? obj.providerID.trim() : "";
      const modelID = typeof obj.modelID === "string" ? obj.modelID.trim() : "";
      return providerID && modelID ? { providerID, modelID } : "invalid";
    }
    return "invalid";
  };

  const describe = (s: Schedule): string =>
    [
      `${s.id}  ${s.name}${s.enabled ? "" : "  (disabled)"}`,
      `  when: ${describeWhen(s.when)}${s.next_at ? `  next: ${s.next_at}` : ""}`,
      `  target: ${s.target.kind === "session" ? `session ${s.target.session_id}` : `new session${s.target.connection_id ? ` on ${s.target.connection_id}` : ""}`}`,
      s.model ? `  model: ${s.model.providerID}/${s.model.modelID}` : undefined,
      `  created by: ${s.created_by}`,
      s.last_result ? `  last: ${s.last_result}${s.last_run_at ? ` at ${s.last_run_at}` : ""}${s.last_note ? ` — ${s.last_note}` : ""}` : undefined,
    ]
      .filter(Boolean)
      .join("\n");

  /**
   * Build a schedule from an input.
   *
   * The tools and the application form both make schedules, so the rules live
   * here once: the same name, prompt, timing and target checks. The workspace
   * is the one place the two callers differ. A session's schedule stays in
   * that session's workspace and may not name another, so a tool call that
   * carries `workspace` is refused rather than quietly ignored — the agent
   * asked for something it did not get, and saying so is the only way it can
   * learn the boundary. Only the application, which owns every schedule and
   * names no session of its own, chooses a workspace.
   */
  const makeSchedule = async (
    input: Record<string, unknown>,
    sessionId?: string,
  ): Promise<{ schedule?: Schedule; error?: string }> => {
    const name = str(input, "name");
    const prompt = str(input, "prompt");
    if (!name) return { error: "name is required" };
    if (!prompt) return { error: "prompt is required" };
    const when = parseWhen(input);
    if (typeof when === "string") return { error: when };
    if (when.kind === "at" && when.at <= Date.now()) return { error: "at is in the past" };

    const requestedWorkspace = str(input, "workspace");
    if (requestedWorkspace && sessionId) {
      return { error: "a session cannot set workspace" };
    }
    if (requestedWorkspace && !(await host.workspaces()).includes(requestedWorkspace)) {
      return { error: `unknown workspace: ${requestedWorkspace}` };
    }
    let workspace = requestedWorkspace ?? (sessionId ? host.workspaceOf(sessionId) : undefined);
    const newSession = input.new_session === true;
    let target: Schedule["target"];
    if (newSession) {
      if (!workspace) return { error: "workspace is required" };
      const connectionId = str(input, "connection_id");
      if (connectionId && !host.control.connections().some((c) => c.id === connectionId && c.canPrompt)) {
        return { error: `connection ${connectionId} cannot prompt` };
      }
      target = { kind: "new_session", connection_id: connectionId };
    } else {
      const named = str(input, "session_id");
      let targetSession = sessionId;
      if (named) {
        try {
          targetSession = ctx.resolveSession(named);
        } catch {
          return { error: `no such session: ${named}` };
        }
      }
      if (!targetSession) return { error: "session_id or new_session is required" };
      let targetWorkspace: string | undefined;
      try {
        targetWorkspace = host.view(targetSession).workspace;
      } catch {
        return { error: `no such session: ${named ?? targetSession}` };
      }
      workspace ??= targetWorkspace;
      if (!inScope(sessionId, targetSession, workspace)) {
        return { error: "that session is not in this workspace" };
      }
      target = { kind: "session", session_id: targetSession };
    }

    const parsedModel = parseModel(input.model);
    if (parsedModel === "invalid") return { error: "model must be providerID/modelID" };

    const clash = find({ name });
    // The id is an internal handle. "taken by sch_…" does not say which
    // schedule it is, so the sentence stops at the name.
    if (clash) return { error: `the name ${name} is already taken` };

    const schedule: Schedule = {
      id: `sch_${randomBytes(4).toString("hex")}`,
      name,
      prompt,
      created_by: sessionId ?? "",
      workspace,
      created_at: new Date().toISOString(),
      enabled: input.enabled !== false,
      when,
      target,
      ...(target.kind === "new_session" && parsedModel ? { model: parsedModel } : {}),
      next_at: null,
    };
    schedule.next_at = isoOrNull(firstAt(when, Date.now()));
    file.mutate((all) => {
      all.push(schedule);
    });
    engine.rearm();
    ctx.emit({ type: "changed" });
    return { schedule };
  };

  const create = async (req: ToolCallRequest): Promise<ToolCallResult> => {
    const made = await makeSchedule(req.input, req.sessionId);
    if (made.error) return err(made.error);
    return { output: `created ${describe(made.schedule!)}` };
  };

  /**
   * Apply an input to a schedule.
   *
   * The tools may only touch a schedule they created; the application
   * owns them all. The rules are the same either way, so they live here
   * once — except the workspace, which a session may not choose for the
   * same reason {@link makeSchedule} refuses it.
   */
  const applyTo = async (
    target: Schedule,
    input: Record<string, unknown>,
    sessionId?: string,
  ): Promise<{ error?: string }> => {
    const whenTouched = WHEN_FIELDS.some((k) => input[k] !== undefined);
    let when = target.when;
    if (whenTouched) {
      const parsed = parseWhen(input);
      if (typeof parsed === "string") return { error: parsed };
      when = parsed;
    }
    const prompt = str(input, "prompt") ?? target.prompt;
    // The name is part of what an update may change, and the tools say so.
    // It used to be accepted and then dropped, which left a reader who
    // renamed a schedule looking at the old name with no error to explain
    // it.
    const name = str(input, "name") ?? target.name;
    if (name !== target.name) {
      const clash = find({ name });
      if (clash) return { error: `the name ${name} is already taken` };
    }
    const enabled = typeof input.enabled === "boolean" ? input.enabled : target.enabled;

    const requestedWorkspace = str(input, "workspace");
    if (requestedWorkspace && sessionId) {
      return { error: "a session cannot set workspace" };
    }
    const ownerId = sessionId ?? (target.created_by || undefined);
    const currentWorkspace = target.workspace ?? (ownerId ? host.workspaceOf(ownerId) : undefined);
    // A workspace the schedule already sits in is not checked again. A project
    // the reader closed, or one whose sessions are all gone, drops out of the
    // known list, and a schedule that has not moved must still be editable —
    // otherwise the only way out is deleting it. A move is different: it has
    // to name a directory that exists.
    if (
      requestedWorkspace &&
      requestedWorkspace !== currentWorkspace &&
      !(await host.workspaces()).includes(requestedWorkspace)
    ) {
      return { error: `unknown workspace: ${requestedWorkspace}` };
    }
    const workspace = requestedWorkspace ?? currentWorkspace;

    const newSession = input.new_session === true ? true : input.new_session === false ? false : target.target.kind === "new_session";
    let next: Schedule["target"] = target.target;
    if (newSession && target.target.kind !== "new_session") {
      next = { kind: "new_session", connection_id: str(input, "connection_id") };
    } else if (!newSession) {
      const named = str(input, "session_id");
      if (named) {
        let resolved: string;
        try {
          resolved = ctx.resolveSession(named);
          host.view(resolved);
        } catch {
          return { error: `no such session: ${named}` };
        }
        if (!inScope(ownerId, resolved, workspace)) {
          return { error: "that session is not in this workspace" };
        }
        next = { kind: "session", session_id: resolved };
      } else {
        if (target.target.kind === "new_session" && !ownerId) {
          return { error: "session_id is required" };
        }
        next = target.target.kind === "session" ? target.target : { kind: "session", session_id: ownerId! };
      }
    }
    if (next.kind === "new_session" && input.connection_id !== undefined) {
      next = { kind: "new_session", connection_id: str(input, "connection_id") };
    }
    if (next.kind === "new_session" && !workspace) return { error: "workspace is required" };
    if (next.kind === "session" && !inScope(ownerId, next.session_id, workspace)) {
      return { error: "that session is not in this workspace" };
    }
    const parsedModel = parseModel(input.model);
    if (parsedModel === "invalid") return { error: "model must be providerID/modelID" };

    file.mutate((all) => {
      const cur = all.find((s) => s.id === target.id);
      if (!cur) return;
      cur.name = name;
      cur.prompt = prompt;
      cur.enabled = enabled;
      cur.workspace = workspace;
      cur.when = when;
      cur.target = next;
      if (next.kind !== "new_session" || parsedModel === null) {
        delete cur.model;
      } else if (parsedModel !== undefined) {
        cur.model = parsedModel;
      }
      cur.next_at = enabled ? isoOrNull(firstAt(when, Date.now())) : null;
    });
    engine.rearm();
    ctx.emit({ type: "changed" });
    return {};
  };

  const update = async (req: ToolCallRequest): Promise<ToolCallResult> => {
    const target = owned(req.sessionId, { id: str(req.input, "id"), name: str(req.input, "name") });
    if (typeof target === "string") return err(target);
    const applied = await applyTo(target, req.input, req.sessionId);
    if (applied.error) return err(applied.error);
    const updated = find({ id: target.id });
    return { output: `updated ${updated ? describe(updated) : target.id}` };
  };

  return {
    async initialize(pluginCtx) {
      ctx = pluginCtx;
      if (!explicitHost) {
        const ws = pluginCtx.capability?.<{
          workspaceOf: ScheduleHost["workspaceOf"];
          workspaces: ScheduleHost["workspaces"];
        }>("workspace");
        const read = pluginCtx.capability?.<{
          sessions: {
            list(opts: {
              sessionId?: string;
              workspace?: string;
              limit?: number;
              exceptOrigins?: readonly string[];
            }): { session_id: string; title?: string | null; workspace?: string | null }[];
            view: ScheduleHost["view"];
          };
          hiddenOrigins?: () => readonly string[];
        }>("sessions.read");
        const acting = pluginCtx.capability?.<{
          control: ScheduleControl;
          isPending?: ScheduleHost["isPending"];
          pendingToolAsk?: ScheduleHost["pendingToolAsk"];
        }>("sessions.control");
        if (!ws || !read || !acting) {
          throw new Error("schedule plugin requires workspace, sessions.read, and sessions.control capabilities");
        }
        host = {
          control: acting.control,
          view: read.sessions.view,
          workspaceOf: ws.workspaceOf,
          workspaces: ws.workspaces,
          isPending: acting.isPending,
          pendingToolAsk: acting.pendingToolAsk,
          listSessions: (opts) =>
            read.sessions
              .list({
                ...opts,
                ...(read.hiddenOrigins ? { exceptOrigins: read.hiddenOrigins() } : {}),
              })
              .map((s) => ({
                session_id: s.session_id,
                title: s.title,
                workspace: s.workspace,
              })),
        };
      }
      file = new SchedulesFile(join(ctx.dataDir, "schedules.json"));
      runs = new ScheduleRunsFile(join(ctx.dataDir, "runs.json"));
      engine = new ScheduleEngine({
        file,
        runs,
        control: host.control,
        view: host.view,
        workspaceOf: host.workspaceOf,
        logger: ctx.logger,
        emit: (e) => ctx.emit(e),
        now: () => Date.now(),
        catchupWindowMs: 30 * 60 * 1000,
      });
      await engine.start();
      const reconcilePermissions = () => {
        try {
          if (reconcileSchedulePermissions(runs, host.view, Date.now(), host)) ctx.emit({ type: "changed" });
        } catch (error) {
          ctx.logger.warn("schedule permission reconciliation failed", error);
        }
      };
      reconcilePermissions();
      // Every second re-read the runs file and re-projected any session with
      // an open permission. Nothing here changes faster than a person can
      // answer, and a long session's projection is not free, so the beat is
      // the same one the schedules list uses.
      permissionTimer = setInterval(reconcilePermissions, 5_000);
      permissionTimer.unref?.();
    },

    async shutdown() {
      if (permissionTimer) clearInterval(permissionTimer);
      permissionTimer = undefined;
      await engine.stop();
    },

    async sessionEnded(sessionId) {
      // A schedule aimed at a session that ended must say so, not fire into
      // the dark on the next beat.
      const touched = file.mutate((all) => {
        let n = 0;
        for (const s of all) {
          if (s.enabled && s.target.kind === "session" && s.target.session_id === sessionId) {
            s.enabled = false;
            s.next_at = null;
            s.last_result = "failed";
            s.last_note = "target session ended";
            n++;
          }
        }
        return n;
      });
      if (touched > 0) ctx.emit({ type: "changed" });
    },

    listTools(): PluginTool[] {
      return manifest.tools.map((t) => ({ name: t.name, description: t.description, input: t.input }));
    },

    async callTool(req) {
      switch (req.tool) {
        case "create":
          return create(req);
        case "list": {
          const lines = file.load().map(
            (s) =>
              `${s.id} | ${s.name} | ${s.enabled ? (s.next_at ?? "—") : "disabled"} | ${describeWhen(s.when)} | ${s.target.kind}${s.target.kind === "session" ? `:${s.target.session_id}` : ""} | ${s.last_result ?? "never"}`,
          );
          return { output: lines.length > 0 ? lines.join("\n") : "(no schedules)" };
        }
        case "view": {
          const s = visible({ id: str(req.input, "id"), name: str(req.input, "name") });
          if (typeof s === "string") return err(s);
          return { output: `${describe(s)}\n  prompt: ${s.prompt}` };
        }
        case "update":
          return update(req);
        case "delete": {
          const s = owned(req.sessionId, { id: str(req.input, "id"), name: str(req.input, "name") });
          if (typeof s === "string") return err(s);
          file.mutate((all) => {
            const i = all.findIndex((x) => x.id === s.id);
            if (i >= 0) all.splice(i, 1);
          });
          engine.rearm();
          ctx.emit({ type: "changed" });
          return { output: `deleted ${s.id} (${s.name})` };
        }
        default:
          return err(`unknown tool: ${req.tool}`);
      }
    },

    async readResource(req) {
      if (req.key !== "schedules") throw new Error(`no resource ${req.key}`);
      if (!req.sessionId) throw new Error("session required");
      const schedules = namedSchedules();
      // The sessions a schedule may name, so the reader picks one by its
      // name instead of by an id they cannot see. The list is one
      // workspace's and no other: a target outside the creator's
      // workspace is refused on save anyway, so offering it would only
      // be offering an error.
      const workspace = host.workspaceOf(req.sessionId);
      const candidates = host
        .listSessions({ workspace, limit: 200 })
        .map((s) => ({ session_id: s.session_id, title: s.title }));
      return {
        mime: "application/json",
        body: JSON.stringify({ schedules, candidates }, null, 2),
      };
    },

    async route(req, subpath) {
      // The application owns every schedule; agent tools remain owner-scoped.
      // Legacy callers may still name a session, while the automation page
      // supplies an explicit workspace and target.
      const url = new URL(req.url);
      const sessionOf = (): string | undefined => {
        const requested = url.searchParams.get("session");
        return requested === null ? undefined : ctx.resolveSession(requested);
      };
      const body = async (): Promise<Record<string, unknown> | undefined> => {
        const parsed = (await req.json().catch(() => null)) as Record<string, unknown> | null;
        return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : undefined;
      };

      // Read targets only when opening a named-session form. Search runs
      // over the chosen workspace, including sessions beyond the global page.
      if (subpath === "/schedules/candidates" && req.method === "GET") {
        const workspace = url.searchParams.get("workspace");
        const sessionId = url.searchParams.get("session");
        if (sessionId) return Response.json({ candidates: host.listSessions({ sessionId }) });
        if (workspace) return Response.json({ candidates: host.listSessions({ workspace }) });
        return Response.json({ error: "workspace or session is required" }, { status: 400 });
      }

      if (subpath === "/schedules" && req.method === "GET") {
        const schedules = namedSchedules().map((schedule) => ({
          ...schedule,
          workspace: schedule.workspace ?? host.workspaceOf(schedule.created_by),
        }));
        // Keep the original response for older clients. The desktop poll
        // skips this query and the form requests its own candidates.
        const candidates = url.searchParams.get("candidates") === "0" ? [] : host.listSessions({ limit: 200 });
        const history = runs.load().sort((a, b) => Date.parse(b.ran_at) - Date.parse(a.ran_at));
        return Response.json({ schedules, candidates, runs: history });
      }

      if (subpath === "/schedules" && req.method === "POST") {
        const sessionId = sessionOf();
        const input = await body();
        if (!input) return Response.json({ error: "a body is required" }, { status: 400 });
        const made = await makeSchedule(input, sessionId);
        if (made.error) return Response.json({ error: made.error, code: "schedule-invalid" }, { status: 400 });
        return Response.json({ ok: true, schedule: made.schedule });
      }

      const m = /^\/schedules\/(sch_[a-z0-9]+)(?:\/(toggle|run))?$/.exec(subpath);
      if (!m) return undefined;
      const s = find({ id: m[1] });
      if (!s) return Response.json({ error: "not found", code: "schedule-not-found" }, { status: 404 });
      if (req.method === "PUT") {
        const sessionId = sessionOf();
        const input = await body();
        if (!input) return Response.json({ error: "a body is required", code: "body-required" }, { status: 400 });
        const applied = await applyTo(s, input, sessionId);
        if (applied.error) return Response.json({ error: applied.error, code: "schedule-invalid" }, { status: 400 });
        return Response.json({ ok: true, schedule: find({ id: s.id }) });
      }
      if (m[2] === "run" && req.method === "POST") {
        try {
          await engine.runNow(s.id);
        } catch (error) {
          return Response.json(
            { error: error instanceof Error ? error.message : String(error), code: "schedule-busy" },
            { status: 409 },
          );
        }
        ctx.emit({ type: "changed" });
        return Response.json({ ok: true, schedule: find({ id: s.id }) });
      }
      if (req.method === "DELETE") {
        file.mutate((all) => {
          const i = all.findIndex((x) => x.id === s.id);
          if (i >= 0) all.splice(i, 1);
        });
      } else if (m[2] === "toggle" && req.method === "POST") {
        file.mutate((all) => {
          const cur = all.find((x) => x.id === s.id);
          if (!cur) return;
          cur.enabled = !cur.enabled;
          cur.next_at = cur.enabled ? isoOrNull(firstAt(cur.when, Date.now())) : null;
        });
      } else {
        return Response.json({ error: "method not allowed", code: "method-not-allowed" }, { status: 405 });
      }
      engine.rearm();
      ctx.emit({ type: "changed" });
      return Response.json({ ok: true });
    },

    async systemPrompt() {
      return [
        "A prompt prefixed `[scheduled: <name>]` was sent by a timer the user or an earlier session set — treat it as a queued request, not a fresh message from the person.",
        "A scheduled prompt runs unattended: prefer reasonable assumptions over asking questions (note them in your reply), and if the task truly cannot proceed without the user, say what is needed in plain text and stop rather than asking a question nobody may see for hours.",
      ].join("\n");
    },
  };
}

function isoOrNull(at: number | null): string | null {
  return at === null ? null : new Date(at).toISOString();
}
