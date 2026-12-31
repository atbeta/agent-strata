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

export const OPENCODE_VERIFIED_BASELINES: Record<OpencodeApiVersion, string> = {
  v1: "1.18.29",
  v2: "2.4.0",
};

export type OpencodeCompatibilityStatus =
  | "verified"
  | "outdated"
  | "prerelease"
  | "major_mismatch"
  | "unverified_major"
  | "unparsed";

export interface OpencodeVersionCompatibility {
  status: OpencodeCompatibilityStatus;
  version: string;
  apiVersion?: OpencodeApiVersion;
  baseline?: string;
}

const PRERELEASE_TAG =
  /(?:^|[.-])(?:alpha|beta|rc|canary|nightly|dev|pre|preview|snapshot)(?:[.-]|\d|$)/i;

function parseSemverTuple(raw: string): {
  major: number;
  minor: number;
  patch: number;
  suffix?: string;
} | undefined {
  const match = /^v?(\d+)\.(\d+)(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(raw);
  if (!match) return undefined;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3] ?? "0"),
    ...(match[4] ? { suffix: match[4] } : {}),
  };
}

function compareTuples(
  a: { major: number; minor: number; patch: number },
  b: { major: number; minor: number; patch: number },
): number {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  return a.patch - b.patch;
}

/**
 * Classify a detected OpenCode version against the verified baselines without
 * blocking startup. Enterprise patch suffixes such as `1.18.29-h3` count as
 * release builds on their numeric tuple, whereas `-alpha/-beta/-rc/-canary`
 * suffixes are treated as pre-release tags.
 */
export function evaluateOpencodeVersion(
  rawVersion: string | undefined,
  expectedApi?: OpencodeApiVersion,
): OpencodeVersionCompatibility | undefined {
  if (!rawVersion) return undefined;
  const trimmed = rawVersion
    .trim()
    .replace(/^(?:opencode|OpenCode)\s+/i, "")
    .replace(/^v/i, "");
  if (!trimmed) return undefined;
  const parsed = parseSemverTuple(trimmed);
  if (!parsed) {
    return {
      status: "unparsed",
      version: trimmed,
      ...(expectedApi
        ? { apiVersion: expectedApi, baseline: OPENCODE_VERIFIED_BASELINES[expectedApi] }
        : {}),
    };
  }
  if (
    (expectedApi === "v1" && parsed.major === 2) ||
    (expectedApi === "v2" && parsed.major === 1)
  ) {
    return {
      status: "major_mismatch",
      version: trimmed,
      apiVersion: expectedApi,
      baseline: OPENCODE_VERIFIED_BASELINES[expectedApi],
    };
  }
  if (parsed.major === 0) {
    const api = expectedApi ?? "v1";
    return {
      status: "outdated",
      version: trimmed,
      apiVersion: api,
      baseline: OPENCODE_VERIFIED_BASELINES[api],
    };
  }
  if (parsed.major >= 3) {
    const api = expectedApi ?? "v2";
    return {
      status: "unverified_major",
      version: trimmed,
      ...(expectedApi ? { apiVersion: expectedApi } : {}),
      baseline: OPENCODE_VERIFIED_BASELINES[api],
    };
  }
  const api: OpencodeApiVersion = parsed.major === 2 ? "v2" : "v1";
  const baseline = OPENCODE_VERIFIED_BASELINES[api];
  const baseTuple = parseSemverTuple(baseline)!;
  const cmp = compareTuples(parsed, baseTuple);
  const isPrerelease = parsed.suffix ? PRERELEASE_TAG.test(parsed.suffix) : false;
  if (cmp < 0 || (cmp === 0 && isPrerelease)) {
    return { status: "outdated", version: trimmed, apiVersion: api, baseline };
  }
  if (isPrerelease) {
    return { status: "prerelease", version: trimmed, apiVersion: api, baseline };
  }
  return { status: "verified", version: trimmed, apiVersion: api, baseline };
}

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
