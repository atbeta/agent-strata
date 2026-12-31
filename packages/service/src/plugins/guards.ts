import { isAbsolute, relative, resolve, sep } from "node:path";
import { hostAllowed, parseHttpUrl, type PluginManifest, type ToolGuard } from "@agent-strata/plugin-sdk";

/** A guard refused the call. The route turns this into a 403, not a tool error. */
export class GuardError extends Error {}

export function safeJson(value: unknown): string {
  try {
    const text = JSON.stringify(value);
    return text.length > 2_000 ? `${text.slice(0, 2_000)}…` : text;
  } catch {
    return String(value);
  }
}

export function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  label?: string,
  onTimeout?: () => void,
): Promise<T> {
  return new Promise<T>((resolvePromise, rejectPromise) => {
    const timer = setTimeout(() => {
      onTimeout?.();
      rejectPromise(new Error(label ? `${label} timed out after ${ms}ms` : `timed out after ${ms}ms`));
    }, ms);
    (timer as unknown as { unref?: () => void }).unref?.();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolvePromise(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        rejectPromise(error);
      },
    );
  });
}

/** Whether `target` (a relative or absolute path) stays inside `root`. */
export function insidePath(root: string, target: string): boolean {
  const base = resolve(root);
  const full = isAbsolute(target) ? resolve(target) : resolve(base, target);
  const rel = relative(base, full);
  return rel === "" || (!rel.startsWith("..") && !rel.includes(`..${sep}`));
}

export function checkPluginGuards(opts: {
  manifest: PluginManifest | undefined;
  guards: Record<string, ToolGuard>;
  input: Record<string, unknown>;
  sessionId: string;
  workspaceOf: (sessionId: string) => string | undefined;
}): string | undefined {
  for (const [field, guard] of Object.entries(opts.guards)) {
    const value = opts.input[field];
    if (value === undefined) continue;
    if (guard === "workspace") {
      if (typeof value !== "string") return `${field} must be a path`;
      const root = opts.workspaceOf(opts.sessionId);
      if (!root) return `this session has no workspace, so ${field} cannot be checked`;
      if (!insidePath(root, value)) return `${field} must stay inside the session workspace`;
      continue;
    }
    if (guard === "net") {
      // The same parse the plugin itself uses, so a tool documented to take
      // `host:port` is not refused here before the plugin sees it.
      const parsed = parseHttpUrl(value);
      if (parsed.error) return `${field}: ${parsed.error}`;
      const host = parsed.host!;
      const allowed = opts.manifest?.permissions.net;
      // No allowlist means the manifest did not say which hosts are its
      // business; the guard then only holds the scheme and credential rules,
      // which is what a declaration of `net` without entries means.
      if (allowed && allowed.length > 0 && !hostAllowed(host, allowed)) {
        return `${field}: ${host} is not in this plugin's network allowlist`;
      }
      continue;
    }
  }
  return undefined;
}
