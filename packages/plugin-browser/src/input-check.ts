import { manifest } from "./manifest";

type JsonSchema = {
  type?: string | string[];
  properties?: Record<string, JsonSchema>;
  required?: string[];
  items?: JsonSchema;
  enum?: unknown[];
  anyOf?: JsonSchema[];
  oneOf?: JsonSchema[];
  minItems?: number;
  additionalProperties?: boolean | JsonSchema;
};

const TOOL_SCHEMAS = new Map<string, JsonSchema>(
  manifest.tools.map((tool) => [tool.name, tool.input as JsonSchema]),
);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function matchesType(type: string, value: unknown): boolean {
  switch (type) {
    case "object":
      return isPlainObject(value);
    case "array":
      return Array.isArray(value);
    case "string":
      return typeof value === "string";
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "boolean":
      return typeof value === "boolean";
    case "null":
      return value === null;
    default:
      return true;
  }
}

function matchesEnum(value: unknown, allowed: readonly unknown[]): boolean {
  return allowed.some((candidate) =>
    Object.is(candidate, value) || (isPlainObject(candidate) && isPlainObject(value) && JSON.stringify(candidate) === JSON.stringify(value)) ||
    (Array.isArray(candidate) && Array.isArray(value) && JSON.stringify(candidate) === JSON.stringify(value)),
  );
}

function whereLabel(tool: string, path: string): string {
  return path ? `${path} of browser_${tool}` : `browser_${tool}`;
}

/**
 * Contextual guidance for the most frequent parameter mix-ups across
 * `fill_element` and `insert_html`, so a caller that guessed the wrong key
 * gets the exact working shape on the very first failure.
 */
function extraHint(tool: string, path: string, unknown: readonly string[]): string {
  const has = (k: string) => unknown.includes(k);
  if (tool === "fill_element" && path === "") {
    if (has("at") || has("replace")) {
      return ' For replace:false or at:"end"|"new-block" placement, call browser_insert_html({ ref|selector, html, replace: false, at }).';
    }
    if (has("value")) {
      return ' Single-field fill_element uses "text" (not "value"); batch mode uses fields: [{ ref|selector, value|paths, mode? }].';
    }
  }
  if (tool === "fill_element" && path.startsWith("fields[")) {
    if (has("text")) {
      return ' Batch items in fields[] use "value" (string|boolean) or "paths" (string[]), not "text".';
    }
    if (has("at") || has("replace")) {
      return ' Batch fill_element always replaces each field; use browser_insert_html({ ref|selector, html, replace: false, at }) for partial/append inserts.';
    }
  }
  if (tool === "insert_html" && path === "" && (has("text") || has("value"))) {
    return ' browser_insert_html takes the markup in "html" (string), not "text" or "value".';
  }
  return "";
}

function checkValue(
  tool: string,
  schema: JsonSchema | undefined,
  value: unknown,
  path: string,
): string | undefined {
  if (!schema) return undefined;
  if (schema.anyOf || schema.oneOf) {
    const branches = schema.oneOf ?? schema.anyOf!;
    const matches = branches.filter((branch) => checkValue(tool, branch, value, path) === undefined);
    if (schema.oneOf ? matches.length === 1 : matches.length >= 1) return undefined;
    if (tool === "snapshot_page" && path === "filter") {
      return "Invalid value for filter of browser_snapshot_page: filter must be a non-empty string or an array of up to 20 strings.";
    }
    const expected = branches
      .map((branch) => {
        if (branch.enum) return branch.enum.join("|");
        if (branch.items?.enum) return `array of (${branch.items.enum.join("|")})`;
        return branch.type ?? "value";
      })
      .join(" or ");
    const kind = schema.oneOf ? "exactly one of" : "";
    return `Invalid value for ${whereLabel(tool, path)}: expected ${kind} ${expected}, got ${JSON.stringify(value) ?? String(value)}.`.replace("expected  ", "expected ");
  }
  if (value === undefined) return undefined;
  if (schema.type) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((type) => matchesType(type, value))) {
      const hint =
        tool === "fill_element" && path === "html"
          ? " To insert HTML use text with html: true (boolean), or call browser_insert_html({ ref|selector, html })."
          : "";
      return `Wrong type for ${whereLabel(tool, path)}: expected ${types.join(" or ")}, got ${Array.isArray(value) ? "array" : typeof value}.${hint}`;
    }
  }
  if (schema.enum && !matchesEnum(value, schema.enum)) {
    return `Invalid value for ${whereLabel(tool, path)}: ${JSON.stringify(value) ?? String(value)}. Allowed: ${schema.enum.join(", ")}.`;
  }
  if (isPlainObject(value)) {
    if (!schema.properties) return undefined;
    const props = schema.properties;
    if (schema.required && value !== undefined) {
      const missing = schema.required.filter((key) => value[key] === undefined);
      if (missing.length > 0) {
        return `Missing required parameter(s) in ${whereLabel(tool, path)}: ${missing.join(", ")}.`;
      }
    }
    if (schema.additionalProperties === false) {
      const unknown: string[] = [];
      for (const key of Object.keys(value)) {
        // Internal approval tokens injected by the host are never user input.
        if (path === "" && key.startsWith("__")) continue;
        if (!(key in props)) unknown.push(key);
      }
      if (unknown.length > 0) {
        const allowed = Object.keys(props).join(", ");
        const hint = extraHint(tool, path, unknown);
        return `Unexpected parameter(s) in ${whereLabel(tool, path)}: ${unknown.join(", ")}. Allowed: ${allowed || "(none)"}.${hint}`;
      }
    }
    for (const [key, childSchema] of Object.entries(props)) {
      const child = value[key];
      if (child === undefined) continue;
      const childPath = path ? `${path}.${key}` : key;
      const err = checkValue(tool, childSchema, child, childPath);
      if (err) return err;
    }
    return undefined;
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) {
      return `Too few items in ${whereLabel(tool, path)}: expected at least ${schema.minItems}.`;
    }
    if (schema.items) {
      for (let i = 0; i < value.length; i++) {
        const err = checkValue(tool, schema.items, value[i], `${path}[${i}]`);
        if (err) return err;
      }
    }
  }
  return undefined;
}

/**
 * Enforce the manifest's tool schemas at runtime so the direct HTTP route and
 * agent runtimes (which already decode against the manifest) accept the same
 * inputs instead of failing later inside a tool with a misleading error.
 */
export function validateBrowserToolInput(tool: string, input: Record<string, unknown>): string | undefined {
  const schema = TOOL_SCHEMAS.get(tool);
  if (!schema) return undefined;
  return checkValue(tool, schema, input, "");
}

const INT_LITERAL = /^[+-]?\d+$/;
const NUM_LITERAL = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;

export function normalizeSchemaValue(schema: JsonSchema | undefined, value: unknown): unknown {
  if (!schema || value === undefined || value === null) return value;
  if (schema.anyOf || schema.oneOf) {
    // Never coerce a value that already satisfies the union, regardless of branch order.
    if (checkValue("", schema, value, "") === undefined) return value;
    for (const branch of (schema.oneOf ?? schema.anyOf)!) {
      const candidate = normalizeSchemaValue(branch, value);
      if (checkValue("", schema, candidate, "") === undefined) return candidate;
    }
    return value;
  }
  const types = schema.type === undefined ? [] : Array.isArray(schema.type) ? schema.type : [schema.type];
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (types.includes("integer") && INT_LITERAL.test(trimmed)) {
      const n = Number(trimmed);
      if (Number.isSafeInteger(n)) return n;
    }
    if (types.includes("number") && NUM_LITERAL.test(trimmed)) {
      const n = Number(trimmed);
      if (Number.isFinite(n)) return n;
    }
    if (types.includes("boolean") && (trimmed === "true" || trimmed === "false")) {
      return trimmed === "true";
    }
    return value;
  }
  if (isPlainObject(value)) {
    if (!schema.properties) return value;
    const out: Record<string, unknown> = { ...value };
    for (const [key, childSchema] of Object.entries(schema.properties)) {
      if (key in out) out[key] = normalizeSchemaValue(childSchema, out[key]);
    }
    return out;
  }
  if (Array.isArray(value) && schema.items) {
    return value.map((item) => normalizeSchemaValue(schema.items, item));
  }
  return value;
}

/**
 * Tool-callers sometimes hand nested, untyped parameter bags (like batch
 * `steps[].input`) over with primitive values quoted: `"400"` for an integer
 * or `"true"` for a boolean. Restore those exact shapes from the target
 * tool's own schema before strict pre-validation runs. Strings for string
 * fields and non-numeric strings for numbers are left untouched so genuine
 * type errors still fail validation before anything executes.
 */
export function normalizeBrowserToolInput(
  tool: string,
  input: Record<string, unknown>,
): Record<string, unknown> {
  const schema = TOOL_SCHEMAS.get(tool);
  if (!schema) return input;
  return normalizeSchemaValue(schema, input) as Record<string, unknown>;
}
