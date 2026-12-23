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

const SECRET_KEY_RE =
  /(?:password|passwd|secret|api[-_]?key|access[-_]?key|private[-_]?key|credential|authorization|cookie|bearer)/i;
const SECRET_TOKEN_KEY_RE = /token$/i;

function isSecretKey(key: string): boolean {
  return SECRET_KEY_RE.test(key) || SECRET_TOKEN_KEY_RE.test(key);
}

function alreadyRedacted(value: string): boolean {
  return value === "[REDACTED]" || value === "[REDACTED_KEY]";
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
      /(\bauthorization["']?\s*[:=]\s*["']?(?:(?:bearer|basic)\s+)?)(\[REDACTED(?:_KEY)?\]|[^\s"',;}\]]+)/gi,
      (match, prefix: string, val: string) => (alreadyRedacted(val) ? match : `${prefix}[REDACTED]`),
    );
    out = out.replace(
      /(\bBearer\s+)(\[REDACTED(?:_KEY)?\]|[A-Za-z0-9._~+/=-]{8,})/g,
      (match, prefix: string, val: string) => (alreadyRedacted(val) ? match : `${prefix}[REDACTED]`),
    );

    // 3. URL embedded credentials: scheme://user:pass@host -> scheme://[REDACTED]@host
    out = out.replace(
      /([a-z][a-z0-9+.-]*:\/\/)([^/\s@:@]+:[^/\s@]+)@/gi,
      "$1[REDACTED]@",
    );

    // 4. Key-value secrets in query strings, env dumps, JSON fields (idempotent, spares numeric token counts).
    out = out.replace(
      /(\b[a-z0-9_-]*(?:password|passwd|secret|api[-_]?key|access[-_]?key|private[-_]?key|credential|cookie|token)(["']?\s*[:=]\s*["']?))(\[REDACTED(?:_KEY)?\]|[^\s&"',;}\]]+)/gi,
      (match, prefix: string, _sep: string, val: string) => {
        if (alreadyRedacted(val)) return match;
        if (/token["']?\s*[:=]/i.test(prefix) && /^\d+$/.test(val)) return match;
        return `${prefix}[REDACTED]`;
      },
    );

    // 5. Common API key shapes (OpenAI / Anthropic / similar `sk-...` tokens,
    //    GitHub / Slack tokens and AWS key IDs that appear without a key label).
    out = out.replace(/\bsk-[A-Za-z0-9_-]{16,}\b/g, "[REDACTED_KEY]");
    out = out.replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, "[REDACTED_KEY]");
    out = out.replace(/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, "[REDACTED_KEY]");
    out = out.replace(/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, "[REDACTED_KEY]");
    out = out.replace(/\bAKIA[0-9A-Z]{16}\b/g, "[REDACTED_KEY]");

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
      if (typeof v === "string" && isSecretKey(k)) {
        out[k] = "[REDACTED]";
      } else {
        out[k] = redactValue(v, redact);
      }
    }
    return out;
  }
  return value;
}
