import { DevStopResult } from "@agent-strata/api";
import { DisplayError } from "../errors";
import { t } from "../i18n";
import { apiFetch, getJson, getPluginJson, throwOnError } from "./request";

/**
 * A command a session left running — a dev server, a watcher.
 *
 * The service owns it, which is why it has an id that outlives a turn. `pid` is
 * absent only when the spawn never produced one.
 *
 * The table outlives the process, so "not running" is not one thing: a command
 * that was stopped is stopped, one that vanished on its own is lost, and one
 * that was found still running after a restart — an orphan, cleaned up — is
 * neither.
 */
export interface DevProcess {
  id: string;
  session_id: string;
  command: string;
  cwd: string;
  pid?: number;
  started_at: number;
  exit_code: number | null;
  stopped: boolean;
  error?: string;
  last_line?: string;
  /** Where it is in its life. */
  state?: "running" | "stopped" | "lost" | "orphaned";
  /** Set when state is lost: whether the process and its port are still there. */
  lost?: {
    process: "gone" | "reused";
    port_held?: boolean;
    port_holders?: number[];
  };
  /** The port it was asked to serve on, when the caller named one. */
  port?: number;
  /** Whether it has proved it can serve. */
  ready?: "yes" | "no" | "unknown";
  /** How long the port took to answer, when it answered. */
  ready_ms?: number;
  /** When it stopped, for a record that outlived its process. */
  stopped_at?: number;
}

export interface DevLogLine {
  seq?: number;
  at: number;
  stream: "out" | "err";
  text: string;
}

export function listDevProcesses(sessionId: string): Promise<{ processes: DevProcess[] }> {
  // The dev commands are the "dev" plugin's private routes now. The paths moved
  // with the capability; nothing else about this read changed.
  return getPluginJson(
    `/plugins/dev/processes?session=${encodeURIComponent(sessionId)}`,
    { processes: [] },
    { signal: AbortSignal.timeout(10_000) },
  );
}

/**
 * Every command every session left running.
 *
 * The overview answers "what is on port 3000" without knowing which session
 * started it, so the read is deliberately unscoped: the service keeps one
 * table and a reader with four sessions should not have to ask four times.
 */
export function listAllDevProcesses(): Promise<{ processes: DevProcess[] }> {
  return getPluginJson(`/plugins/dev/processes`, { processes: [] }, { signal: AbortSignal.timeout(10_000) });
}

export async function readDevLogs(
  processId: string,
  tail = 200,
): Promise<{ process: DevProcess; lines: DevLogLine[] }> {
  return getJson(`/plugins/dev/processes/${encodeURIComponent(processId)}/logs?tail=${tail}`, {
    signal: AbortSignal.timeout(10_000),
  });
}

/** Drop a finished process record; the service refuses one that is still running. */
export async function deleteDevProcess(processId: string): Promise<void> {
  const res = await apiFetch(`/plugins/dev/processes/${encodeURIComponent(processId)}`, { method: "DELETE" });
  if (!res.ok) await throwOnError(res);
}

/**
 * How long a restart may take before the page stops waiting for it.
 *
 * Deliberately not the 10s the other dev routes use: those answer from the
 * service's table in milliseconds, while this one waits on the service doing
 * work. `manager.restart` stops the old tree and then runs the command again,
 * and `entry.run` blocks until the named port accepts a connection — up to
 * `DEFAULT_WAIT_MS` (30s) in `packages/plugin-dev-process/src/entry.ts`. A 10s
 * ceiling would fail a slow-but-healthy start here while the service kept
 * spawning it, so the timeout sits above the backend's own worst case and only
 * trips when the request is genuinely lost. Timing out is still an error rather
 * than a spinner that never stops: the rejection reaches the panel, which
 * reports it and clears the row's pending state.
 */
const RESTART_TIMEOUT_MS = 35_000;

/** Restart a background process with its original command, directory, and port. */
export async function restartDevProcess(processId: string): Promise<DevProcess> {
  const res = await apiFetch(`/plugins/dev/processes/${encodeURIComponent(processId)}/restart`, {
    method: "POST",
    signal: AbortSignal.timeout(RESTART_TIMEOUT_MS),
  });
  if (!res.ok) await throwOnError(res);
  return (await res.json()) as DevProcess;
}

export async function stopDevProcess(processId: string): Promise<DevStopResult> {
  const res = await apiFetch(`/plugins/dev/processes/${encodeURIComponent(processId)}/stop`, { method: "POST" });
  if (!res.ok) await throwOnError(res);
  const result = DevStopResult.parse(await res.json());
  if (result.clean) return result;
  // The service says what survived, so the reader is told what survived
  // rather than being shown a stop that did not happen.
  const leftovers: string[] = [];
  if (result.residual.length > 0) leftovers.push(t("error.devResidual", { pids: result.residual.join(", ") }));
  if (result.port !== undefined && result.port_free === false) {
    leftovers.push(t("error.devPort", { port: result.port }));
  }
  throw new DisplayError(leftovers.length > 0 ? leftovers.join(" ") : t("error.devStop"));
}
