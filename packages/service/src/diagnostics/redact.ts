/**
 * Redact secrets and user-identifying paths before error records or diagnostic
 * bundles are written to disk or exported.
 */

export interface RedactorOptions {
  homeDir?: string;
  /** Exact secret strings known to this process (e.g. apiToken, passwords). */
  literals?: readonly (string | undefined)[];
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function createRedactor(opts: RedactorOptions = {}): (input: string) => string {
  const home = opts.homeDir ?? process.env.HOME ?? process.env.USERPROFILE ?? "";
  const homeRe =
    home.length > 1 ? new RegExp(escapeRegExp(home), "g") : undefined;

  const literals = [...new Set((opts.literals ?? []).filter((s): s is string => typeof s === "string" && s.length >= 6))]
    .sort((a, b) => b.length - a.length);
  const literalRes = literals.map((s) => new RegExp(escapeRegExp(s), "g"));

  return (input: string): string => {
    if (!input) return input;
    let out = input;

    // 1. Known process literals first (exact token / password matches).
    for (const re of literalRes) {
      out = out.replace(re, "[REDACTED]");
    }

    // 2. Basic/Bearer/plain Authorization headers and standalone Bearer tokens.
    out = out.replace(
      /(\bauthorization["']?\s*[:=]\s*["']?(?:(?:bearer|basic)\s+)?)[^\s"',;}\]]+/gi,
      "$1[REDACTED]",
    );
    out = out.replace(/(\bBearer\s+)[A-Za-z0-9._~+/=-]{8,}/g, "$1[REDACTED]");

    // 3. URL embedded credentials: scheme://user:pass@host -> scheme://[REDACTED]@host
    out = out.replace(
      /([a-z][a-z0-9+.-]*:\/\/)([^/\s@:@]+:[^/\s@]+)@/gi,
      "$1[REDACTED]@",
    );

    // 4. Key-value secrets in query strings, env dumps, JSON fields (including compound names like clientSecret, accessKey, privateKey).
    out = out.replace(
      /(\b[a-z0-9_-]*(?:password|passwd|secret|api[-_]?key|access[-_]?key|private[-_]?key|credential|auth[-_]?token|token|cookie)["']?\s*[:=]\s*["']?)[^\s&"',;}\]]+/gi,
      "$1[REDACTED]",
    );

    // 5. Common API key shapes (OpenAI / Anthropic / similar `sk-...` tokens).
    out = out.replace(/\bsk-[A-Za-z0-9_-]{16,}\b/g, "[REDACTED_KEY]");

    // 6. User home directory -> `~`.
    if (homeRe) {
      out = out.replace(homeRe, "~");
    }

    return out;
  };
}

/** Recursively redact every string inside a JSON-compatible value. */
export function redactValue(value: unknown, redact: (text: string) => string): unknown {
  if (typeof value === "string") return redact(value);
  if (Array.isArray(value)) return value.map((item) => redactValue(item, redact));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (/(password|passwd|secret|token|api[-_]?key|access[-_]?key|private[-_]?key|credential|authorization|cookie|bearer)/i.test(k)) {
        out[k] = "[REDACTED]";
      } else {
        out[k] = redactValue(v, redact);
      }
    }
    return out;
  }
  return value;
}
