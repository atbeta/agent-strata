import { z } from "zod";

/** Fields shared by full list rows and the lightweight archive response. */
export interface SessionListSummary {
  session_id: string;
  backend: string;
  workspace: string | null;
  title: string | null;
  started_at: string;
  last_ts: string;
  last_seq: number;
}

/** One GET /sessions?archived=1&summary=1 page, before UI pagination merges rows. */
export interface ArchiveSummaryPage {
  sessions: { summary: SessionListSummary; archived: true }[];
  more: boolean;
  nextOffset?: number;
}

/** Which server a stored session came from, as a reader tells servers apart. */
export interface SessionSource {
  /** the app's own engine: drawn without a colour */
  local?: true;
  /** index into the source palette; absent for the local engine */
  color?: number;
  name: string;
  connected: boolean;
}

/** One full-text hit inside a session. `snippet` brackets its matches: "…lo[ad]ing…". */
export interface SearchHit {
  seq: number;
  ts: string;
  type: string;
  message_id?: string | null;
  /** Which turn the hit belongs to. Tool results name their call instead. */
  turn_id: string | null;
  call_id: string | null;
  snippet: string;
}

export type GlobalSearchKind = "all" | "title" | "message" | "tool";

export interface GlobalSearchHit extends SearchHit {
  event_id: string;
  message_id: string | null;
}

export interface GlobalSearchSession {
  summary: SessionListSummary;
  archived: boolean;
  title_match: "exact" | "prefix" | "contains" | null;
  match_count: number;
  hits: GlobalSearchHit[];
  hits_truncated: boolean;
}

export interface GlobalSearchResponse {
  sessions: GlobalSearchSession[];
  more: boolean;
  partial: boolean;
  syncing: boolean;
}

export interface TurnPair {
  a_turn: { turn_id: string; first_user_text: string | null } | null;
  b_turn: { turn_id: string; first_user_text: string | null } | null;
  same_prompt: boolean;
  tools: { only_a: string[]; only_b: string[]; shared: string[] };
  delta: { input: number; output: number; cost_usd: number; duration_ms: number | null };
}

/** Authoritative server-resolved target metadata for cross-session asks (never model-supplied). */
export interface PendingAskTarget {
  session_id: string;
  title?: string | null;
  workspace?: string | null;
  /** True when the target session runs with auto-accept or a default-allow policy. */
  auto_accept?: boolean;
}

export interface PendingAsk {
  /** True for shared-policy requests, false for backend requests. Absent on older services. */
  local?: boolean;
  /** This tool needs fresh approval every call; "always allow" does not apply. */
  fresh?: boolean;
  request_id: string;
  session_id: string;
  tool: string;
  input: Record<string, unknown>;
  asked_at: string;
  call_id?: string;
  /** Server-resolved target session info (e.g. for `sessions_send`). */
  target?: PendingAskTarget;
}

export interface StrataEvent {
  id: string;
  session_id: string;
  backend: string;
  type: string;
  seq: number;
  ts: string;
  data: Record<string, unknown>;
}

export interface OptionsResponse {
  models: {
    providerID: string;
    modelID: string;
    name: string;
    variants?: string[];
    context?: number;
  }[];
  agents: { name: string; mode?: string }[];
}

/** One piece of a prompt; paths are relative to the session's workspace. */
export type PromptPart =
  | { type: "text"; text: string }
  | { type: "file_ref"; path: string; mention?: { start: number; end: number } }
  | { type: "attachment"; mime: string; url: string; filename?: string };

/** A command takes its words as arguments, so its files cannot point into any text. */
export type CommandPart =
  | Extract<PromptPart, { type: "attachment" }>
  | { type: "file_ref"; path: string; mention?: never };

export interface SessionCapabilities {
  connected: boolean;
  /** the connection driving this session, when one is */
  connection_id?: string;
  prompt?: boolean;
  abort?: boolean;
  commands?: boolean;
  /** a leading `!` runs a shell command with the agent answering */
  shell?: boolean;
  attachments?: boolean;
  /** rename, archive, delete */
  manage?: boolean;
  revert?: boolean;
  fork?: boolean;
  summarize?: boolean;
  share?: boolean;
  /** take a message back out of a running session's queue */
  inbox?: boolean;
  extension?: "opencode";
}

export interface CommandInfo {
  name: string;
  description?: string;
  /** "builtin" marks a command this app runs itself; the rest come from the backend. */
  source?: "command" | "mcp" | "skill" | "builtin";
  /** the command cannot run until the reader types something after the name */
  argument?: boolean;
  hints?: string[];
}

export interface PromptChoice {
  model?: { providerID: string; modelID: string };
  agent?: string;
  variant?: string;
}

export const PermissionResponse = z
  .object({
    decision: z.enum(["allow", "deny"]),
    scope: z.enum(["once", "always"]).optional(),
  })
  .strict();
export type PermissionResponse = z.infer<typeof PermissionResponse>;

export const QuestionResponse = z
  .object({
    decision: z.enum(["reply", "reject"]),
    answers: z.array(z.array(z.string())).optional(),
  })
  .strict();
export type QuestionResponse = z.infer<typeof QuestionResponse>;
