import { manifest } from "./manifest";

type JsonSchema = {
  type?: string;
  properties?: Record<string, JsonSchema>;
  items?: JsonSchema;
  additionalProperties?: boolean | JsonSchema;
};

const TOOL_SCHEMAS = new Map<string, JsonSchema>(
  manifest.tools.map((tool) => [tool.name, tool.input as JsonSchema]),
);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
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

function checkObject(
  tool: string,
  schema: JsonSchema | undefined,
  value: Record<string, unknown>,
  path: string,
): string | undefined {
  if (!schema || !schema.properties) return undefined;
  const props = schema.properties;
  if (schema.additionalProperties === false) {
    const unknown: string[] = [];
    for (const key of Object.keys(value)) {
      // Internal approval tokens injected by the host are never user input.
      if (path === "" && key.startsWith("__")) continue;
      if (!(key in props)) unknown.push(key);
    }
    if (unknown.length > 0) {
      const allowed = Object.keys(props).join(", ");
      const where = path ? `${path} of browser_${tool}` : `browser_${tool}`;
      const hint = extraHint(tool, path, unknown);
      return `Unexpected parameter(s) in ${where}: ${unknown.join(", ")}. Allowed: ${allowed || "(none)"}.${hint}`;
    }
  }

  for (const [key, childSchema] of Object.entries(props)) {
    const child = value[key];
    if (child === undefined) continue;
    const childPath = path ? `${path}.${key}` : key;
    if (isPlainObject(child) && childSchema.properties) {
      const err = checkObject(tool, childSchema, child, childPath);
      if (err) return err;
    } else if (Array.isArray(child) && childSchema.items?.properties) {
      for (let i = 0; i < child.length; i++) {
        const item = child[i];
        if (!isPlainObject(item)) continue;
        const err = checkObject(tool, childSchema.items, item, `${childPath}[${i}]`);
        if (err) return err;
      }
    }
  }
  return undefined;
}

/**
 * Enforce `additionalProperties: false` from the manifest's tool schemas at
 * runtime so typos or misplaced parameters (e.g. `at`/`replace` on
 * `fill_element` or `text` inside `fields[]`) fail loudly instead of being
 * silently ignored.
 */
export function validateBrowserToolInput(tool: string, input: Record<string, unknown>): string | undefined {
  const schema = TOOL_SCHEMAS.get(tool);
  if (!schema) return undefined;
  return checkObject(tool, schema, input, "");
}
