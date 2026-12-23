import { createSignal } from "solid-js";
import { t, type MessageKey } from "./i18n";

/**
 * A failure the service described with a stable code.
 *
 * The code is the part a reader can be shown a translated sentence for; the
 * message is the English note the service wrote for the log. A wire that
 * carried prose alone would force the other side to match on English to
 * localise anything, and a reworded sentence would break that match.
 */
export class ServiceError extends Error {
  readonly code: string | undefined;
  constructor(message: string, code?: string, readonly status?: number) {
    super(message);
    this.name = "ServiceError";
    this.code = code;
  }

  static http(status: number, message?: string, code?: string): ServiceError {
    const fallback = status === 499 || status === 503 ? t("api.err.busy") : t("api.err.service", { status });
    return new ServiceError(message ?? fallback, code, status);
  }
}

/** Only for messages built locally from UI strings. Never wrap a backend response. */
export class DisplayError extends Error {}

const CODE_TEXT: Record<string, MessageKey> = {
  connection_not_found: "error.connectionMissing",
  workspace_invalid: "error.workspace",
  workspace_unknown: "error.workspace",
  skill_exists: "error.skillExists",
  skill_id: "skills.form.id.invalid",
  skill_not_found: "skills.notFound",
  skill_readonly: "error.skillReadonly",
  skill_symlink: "skills.readonly.symlink",
  skill_size: "error.skillSize",
  skill_path: "error.skillPath",
  mcp_name: "mcp.add.name.invalid",
  mcp_command: "mcp.add.command.invalid",
  mcp_url: "mcp.add.url.invalid",
  mcp_readonly: "settings.mcp.remoteReadonly",
  mcp_parse: "settings.mcp.err.parse",
  mcp_not_found: "settings.mcp.err.notFound",
  mcp_auth_code: "mcp.auth.failed",
  missing: "path.err.missing",
  outside: "path.err.outside",
  "not-absolute": "path.err.notAbsolute",
  "not-a-string": "path.err.notAString",
  "not-local": "path.err.notLocal",
  "vscode-missing": "files.err.vscodeMissing",
  "cursor-missing": "files.err.cursorMissing",
  "inbox-gone": "message.queued.gone",
  backup_busy: "error.backupBusy",
  backup_unavailable: "error.backupUnavailable",
  backup_disk_low: "error.backupDiskLow",
  backup_failed: "error.backupFailed",
};

/** Keep raw service details available to the caller, never in a user-facing fallback. */
export function explain(err: unknown, fallback: MessageKey = "error.action"): string {
  if (err instanceof DisplayError) return err.message;
  if (err instanceof ServiceError) {
    if (err.code && Object.hasOwn(CODE_TEXT, err.code)) return t(CODE_TEXT[err.code]!);
    if (err.status === 408 || err.status === 504) return t("error.timeout");
    if (err.status === 499 || err.status === 503) return t("error.busy");
    if (err.status) return t("error.status", { message: t(fallback), status: err.status });
  }
  if (err instanceof Error && err.name === "TimeoutError") return t("error.timeout");
  const message = err instanceof Error ? err.message : err;
  if (message === "Load failed" || message === "Failed to fetch" ||
      message === "NetworkError when attempting to fetch resource.") {
    return t("error.serviceUnreachable");
  }
  return t(fallback);
}

/**
 * How long a one-line action result stays on screen.
 *
 * Long enough to read twice, short enough that it cannot outlive the thing it
 * reports on — an error that never leaves is how "broken" starts meaning
 * "happened once, a while ago".
 */
const FADE_MS = 10_000;

/**
 * A single action's result line — an error or a quiet confirmation.
 *
 * News, not a status: it answers for {@link FADE_MS} and steps aside on its
 * own, and the next attempt replaces it or clears it early. Every button that
 * can fail gets the same line and the same goodbye.
 *
 * Not for problems that persist: a load that failed, a value still invalid, a
 * backend still down are states, and a state stays until it heals — putting
 * one here would hide the problem, not report it.
 */
export function fadeSignal<T>(empty: T, ms = FADE_MS): [get: () => T, set: (v: T) => void] {
  const [value, setValue] = createSignal<T>(empty);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const set = (v: T) => {
    clearTimeout(timer);
    setValue(() => v);
    timer = v === empty ? undefined : setTimeout(() => setValue(() => empty), ms);
  };
  return [value, set];
}

/**
 * The same line, one per element — a list of rows keeps each row's failure
 * under that row rather than collapsing them into a single global slot. An
 * empty text clears the key, same as passing the empty value to
 * {@link fadeSignal}.
 */
export function fadeKeyed(ms = FADE_MS): [
  get: () => Record<string, string>,
  set: (key: string, text: string) => void,
] {
  const [map, setMap] = createSignal<Record<string, string>>({});
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const clear = (key: string) => {
    setMap((m) => {
      if (!(key in m)) return m;
      const next = { ...m };
      delete next[key];
      return next;
    });
  };
  const set = (key: string, text: string) => {
    clearTimeout(timers.get(key));
    timers.delete(key);
    if (!text) {
      clear(key);
      return;
    }
    setMap((m) => ({ ...m, [key]: text }));
    timers.set(
      key,
      setTimeout(() => {
        timers.delete(key);
        clear(key);
      }, ms),
    );
  };
  return [map, set];
}
