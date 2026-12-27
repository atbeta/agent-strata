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

export const PermissionResponse = z.object({
  decision: z.enum(["allow", "deny"]),
  scope: z.enum(["once", "always"]).optional(),
}).strict();
export type PermissionResponse = z.infer<typeof PermissionResponse>;

export const QuestionResponse = z.object({
  decision: z.enum(["reply", "reject"]),
  answers: z.array(z.array(z.string())).optional(),
}).strict();
export type QuestionResponse = z.infer<typeof QuestionResponse>;

export const DevStopResult = z.object({
  stopped: z.boolean(),
  clean: z.boolean(),
  residual: z.array(z.number()),
  port: z.number().optional(),
  port_free: z.boolean().optional(),
  /**
   * The HTTP stop route adds this. The process table's own answer does not.
   * Optional so that answer still types as this schema; present whenever the
   * body came off the wire.
   */
  ok: z.boolean().optional(),
}).strict();
export type DevStopResult = z.infer<typeof DevStopResult>;

export interface ProviderPrompt {
  type: "text" | "select";
  key: string;
  message: string;
  placeholder?: string;
  options?: { label: string; value: string }[];
  when?: { key: string; op: "eq" | "neq"; value: string };
}

export interface ProviderMethod {
  index: number;
  type: "api" | "oauth";
  label: string;
  prompts?: ProviderPrompt[];
}

export interface ApiProvider {
  id: string;
  name: string;
  connected: boolean;
  methods: ProviderMethod[];
  canKey: boolean;
}

export interface OAuthStart {
  url: string;
  method: "auto" | "code";
  instructions: string;
  /** v2's OAuth attempt, carried into the callback. */
  attempt?: string;
}

export type OpencodeLaunchMode = "embed" | "external";
export type OpencodeApiVersion = "v1" | "v2";
export type OpencodeLaunchState =
  | "starting"
  | "running"
  | "missing"
  | "restarting"
  | "stopped"
  | "external"
  | "authRequired"
  | "authFailed"
  | "unmanaged";
export type OpencodeRuntimeSource = "setting" | "env" | "path" | "missing" | "external";

export interface OpencodeRuntime {
  source: OpencodeRuntimeSource;
  bin?: string;
  version?: string;
  error?: string;
  /** Unix seconds; the UI formats it in the reader's zone. */
  checked_at?: number;
}

export interface OpencodeLaunch {
  mode: OpencodeLaunchMode;
  apiVersion: OpencodeApiVersion;
  state: OpencodeLaunchState;
  url?: string;
  runtime?: OpencodeRuntime;
  generation?: string;
}
