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

export type ConnectionPlacement = "embed" | "external";

/** What `/connections` says the backends are doing, once it has answered. */
export type ConnectionPhaseName = "connected" | "attaching" | "failed" | "missing" | "idle";

export interface ConnectionAttempt {
  endpoint: string;
  backend: string;
  phase: "retrying" | "failed";
  error?: string;
  placement?: ConnectionPlacement;
}

export interface Connection {
  id: string;
  backend: string;
  baseUrl: string;
  name?: string;
  directory?: string;
  /** OpenCode only: the shell spawned this server, or it is someone else's. */
  placement?: ConnectionPlacement;
  /**
   * Where the server's machine is: this one (its files are editable here, a
   * terminal spawns locally) or another. Says nothing about plugins — that
   * is `plugins`.
   */
  tier?: "local" | "remote";
  /**
   * Whether the backend's agent carries the app's plugin tools, guards and
   * prompt contributions: probed from its own tool table, with locality only
   * as the fallback when the probe could not answer.
   */
  plugins?: boolean;
  /** the source colour its sessions are drawn with in the list; absent for the local engine */
  color?: number;
  /** the service's own sync word: "starting" until the run begins, counts only while "syncing" */
  sync?: "starting" | "syncing" | "idle";
  syncDone?: number;
  syncTotal?: number;
  capabilities?: {
    prompt: boolean;
    abort: boolean;
    models: boolean;
    agents: boolean;
    import: boolean;
    manage?: boolean;
    /** live workspace state this backend can be read for; absent for a backend with none */
    extension?: "opencode";
  };
}

export interface ConnectionsResponse {
  connections: Connection[];
  attempts?: ConnectionAttempt[];
  phase?: ConnectionPhaseName;
}

export interface VcsInfo {
  /** null outside a git repository */
  branch?: string | null;
  default_branch?: string | null;
}

export interface WorkspaceInfo {
  directory: string;
  name?: string;
  /** set when the directory is a linked git worktree — `repo` is the main checkout */
  worktree?: { repo: string; branch?: string };
  /** the repository's main checkout, set whenever the directory sits inside a repo at all */
  repo?: string;
  /** Visible root sessions in this directory, including ones the sidebar page has not loaded. */
  sessions?: number;
  /** Latest timestamp among visible root sessions in this directory, so off-page directories keep their recency order. */
  last_ts?: string;
  /** Every root here is archived or deleted. The archive holds what is left; the project list does not. */
  dormant?: boolean;
}

export interface WorktreeCreated {
  directory: string;
  branch: string;
  repo: string;
}

export type ReviewDiff = {
  file?: string;
  patch?: string;
  additions: number;
  deletions: number;
  status?: "added" | "deleted" | "modified";
};

export type FileNode = {
  name: string;
  path: string;
  absolute: string;
  type: "file" | "directory";
  ignored: boolean;
};

export type FileBody = {
  type: "text" | "binary";
  content: string;
  encoding?: "base64";
  mimeType?: string;
};

/** What the service says about one path. */
export type PathProbe = { path: string; ok: boolean; code?: string };
