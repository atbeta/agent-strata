// The service's plugin shim for OpenCode.
//
// One file, installed into every OpenCode on the machine. It knows nothing
// about any capability: it asks the service what tools exist and registers
// them, forwards calls, and stands aside when there is no service. Adding a
// capability never comes back here — that is the whole point of the plugin
// system, and this file is where the discipline is easiest to break.
//
// Five properties are deliberate, each from a failure the previous version had:
//
// 1. No imports. This runs inside the user's own OpenCode config, where
//    `@opencode-ai/plugin` and `zod` are not resolvable. A plugin that fails
//    to import fails to load, and a plugin that fails to load looks exactly
//    like "the model ignores the tool".
//
// 2. One export. OpenCode treats every export as a plugin, so a second named
//    export would register everything twice.
//
// 3. Inert without the shell. This runs in every OpenCode the user starts,
//    including ones that never heard of this app. No service means no tools
//    and no hooks — never a tool that fails on use, and never a guard that
//    blocks work with nothing to offer in its place.
//
// 4. A file, plus the environment. The shell names this file through
//    `OPENCODE_CONFIG_CONTENT` for a server it started, and leaves a
//    handshake beside the file for a server it did not.
//
// 5. No session at load time. The tool table is registered once, without a
//    session; `context.sessionID` arrives with each execute and is what the
//    call forwards. A table that varied by session could not be registered
//    here at all.

const TOOLS_PATH = "/plugins/tools"
const HANDSHAKE = "strata-service.json"

/** Said when the shell is not running, so a model knows what is missing. */
const NO_SERVICE =
  "The desktop shell is not running, so there is no service behind the " +
  "strata tools. Start the app, or use the tools this OpenCode already has."

let resolved

/**
 * Where the service is, and the token that says we are allowed to ask.
 *
 * The shell that started the service hands the token on in the environment,
 * and leaves it in the handshake file for a server it did not start. A plugin
 * without one is talking to a service that asks for nothing.
 */
async function serviceTarget() {
  const fromEnv = process.env.STRATA_SERVICE_URL
  if (fromEnv) return { url: fromEnv, token: process.env.STRATA_API_TOKEN || "" }
  if (resolved) return resolved
  resolved = await probeHandshake()
  return resolved
}

/** The handshake file, if a live service is actually behind it. */
async function probeHandshake() {
  try {
    const [{ readFile }, { dirname, join }, { fileURLToPath }] = await Promise.all([
      import("node:fs/promises"),
      import("node:path"),
      import("node:url"),
    ])
    // Resolved from this file, not from a guessed platform path: the handshake
    // sits beside the plugin that reads it, wherever the installer put them.
    // `<config>/plugin/strata-shim.ts` → `<config>/strata-service.json`.
    const here = fileURLToPath(import.meta.url)
    const file = join(dirname(join(here, "..")), HANDSHAKE)
    const raw = await readFile(file, "utf8")
    const parsed = JSON.parse(raw)
    const url = parsed && typeof parsed.url === "string" ? parsed.url : ""
    if (!url) return undefined
    // A crash leaves the file behind. Only a service that answers is one this
    // plugin can hand work to.
    const res = await fetch(new URL("/health", url), { signal: AbortSignal.timeout(700) })
    if (!res.ok) return undefined
    const token = parsed && typeof parsed.token === "string" ? parsed.token : ""
    return { url, token }
  } catch {
    return undefined
  }
}

/** Whether the shell is there right now. Never throws. */
async function available() {
  try {
    const target = await serviceTarget()
    return target !== undefined
  } catch {
    return false
  }
}

async function send(path, init, target) {
  const headers = { "content-type": "application/json", ...init?.headers }
  // The service may want the token the shell gave it. The handshake is the
  // fallback for a server this shell did not start.
  if (target.token) headers["authorization"] = "Bearer " + target.token
  return fetch(new URL(path, target.url), { ...init, headers })
}

/** A 401 means the service restarted with a new per-launch token; re-read the handshake once. */
async function refreshedTarget(current) {
  const next = await probeHandshake()
  if (!next) return undefined
  const clean = (url) => String(url || "").replace(/\/+$/, "")
  if (current && clean(next.url) !== clean(current.url)) return undefined
  if (current && next.token === current.token) return undefined
  if (!process.env.STRATA_SERVICE_URL) resolved = next
  return next
}

async function call(path, init) {
  const target = await serviceTarget()
  if (!target) throw new Error(NO_SERVICE)
  let response = await send(path, init, target)
  if (response.status === 401) {
    const fresh = await refreshedTarget(target)
    if (fresh) {
      try {
        await response.body?.cancel()
      } catch {
        // Ignore stream cancellation errors when retrying with a fresh token.
      }
      response = await send(path, init, fresh)
    }
  }
  const text = await response.text()
  let body
  try {
    body = text.length > 0 ? JSON.parse(text) : undefined
  } catch {
    throw new Error("service answered " + response.status + ": " + text.slice(0, 200))
  }
  if (!response.ok) {
    const detail =
      body && typeof body === "object" && "error" in body ? String(body.error) : "service answered " + response.status
    throw new Error(detail)
  }
  return body
}

/**
 * The tool table, once per plugin load.
 *
 * A failure here is not fatal: OpenCode starts on machines with no shell, and
 * a shim that throws would take the user's other plugins with it.
 */
async function toolTable() {
  try {
    const table = await call(TOOLS_PATH)
    return Array.isArray(table?.tools) ? table.tools : []
  } catch {
    return []
  }
}

/**
 * OpenCode 1.x's `fromPlugin` only preserves `required` vs optional fields and
 * avoids double-wrapping `properties` when every entry of `tool.args` is a
 * Zod v4 schema (`"_zod" in value`). Static imports cannot be used here (rule
 * 1), so try dynamic resolution at load time and fall back to the raw JSON
 * Schema when Zod v4 is unavailable.
 */
async function loadZod() {
  const isZodV4 = (candidate) => {
    if (!candidate || typeof candidate.string !== "function" || typeof candidate.object !== "function") {
      return false
    }
    try {
      const probe = candidate.string()
      return Boolean(probe && typeof probe === "object" && "_zod" in probe)
    } catch {
      return false
    }
  }
  const loaders = [
    async () => (await import("@opencode-ai/plugin"))?.tool?.schema,
    async () => {
      const mod = await import("zod")
      return mod?.z ?? mod?.default
    },
    async () => {
      const [{ join }, { pathToFileURL }] = await Promise.all([import("node:path"), import("node:url")])
      const configDir = process.env.XDG_CONFIG_HOME
        ? join(process.env.XDG_CONFIG_HOME, "opencode")
        : process.env.HOME
          ? join(process.env.HOME, ".config", "opencode")
          : ""
      if (!configDir) return undefined
      const mod = await import(pathToFileURL(join(configDir, "node_modules", "zod", "index.js")).href)
      return mod?.z ?? mod?.default
    },
  ]
  for (const load of loaders) {
    try {
      const z = await load()
      if (isZodV4(z)) return z
    } catch {
      // Try next candidate or fall back cleanly.
    }
  }
  return undefined
}

function buildObjectShape(z, schema) {
  const shape = {}
  const props = schema && typeof schema === "object" && schema.properties && typeof schema.properties === "object"
    ? schema.properties
    : {}
  const required = new Set(Array.isArray(schema?.required) ? schema.required : [])
  for (const [key, prop] of Object.entries(props)) {
    let field = jsonSchemaToZod(z, prop)
    if (!required.has(key) && typeof field.optional === "function") field = field.optional()
    shape[key] = field
  }
  return shape
}

function jsonSchemaToZod(z, node) {
  if (!node || typeof node !== "object") return z.unknown()
  let out
  const branches = Array.isArray(node.anyOf) ? node.anyOf : Array.isArray(node.oneOf) ? node.oneOf : undefined
  if (branches && branches.length > 0) {
    const mapped = branches.map((branch) => jsonSchemaToZod(z, branch))
    out = mapped.length === 1 ? mapped[0] : z.union(mapped)
  } else if (Array.isArray(node.enum) && node.enum.length > 0) {
    if (node.enum.every((item) => typeof item === "string")) {
      out = z.enum(node.enum)
    } else if (node.enum.length === 1) {
      out = z.literal(node.enum[0])
    } else {
      out = z.union(node.enum.map((item) => z.literal(item)))
    }
  } else {
    switch (node.type) {
      case "string": {
        let s = z.string()
        if (typeof node.minLength === "number" && typeof s.min === "function") s = s.min(node.minLength)
        if (typeof node.maxLength === "number" && typeof s.max === "function") s = s.max(node.maxLength)
        out = s
        break
      }
      case "integer":
      case "number": {
        let n = z.number()
        if (node.type === "integer" && typeof n.int === "function") n = n.int()
        if (typeof node.minimum === "number" && typeof n.min === "function") n = n.min(node.minimum)
        if (typeof node.maximum === "number" && typeof n.max === "function") n = n.max(node.maximum)
        out = n
        break
      }
      case "boolean":
        out = z.boolean()
        break
      case "null":
        out = z.null()
        break
      case "array": {
        const item = node.items && !Array.isArray(node.items) ? jsonSchemaToZod(z, node.items) : z.unknown()
        let a = z.array(item)
        if (typeof node.minItems === "number" && typeof a.min === "function") a = a.min(node.minItems)
        if (typeof node.maxItems === "number" && typeof a.max === "function") a = a.max(node.maxItems)
        out = a
        break
      }
      case "object": {
        if (node.properties && typeof node.properties === "object") {
          let o = z.object(buildObjectShape(z, node))
          if (node.additionalProperties === true && typeof o.passthrough === "function") o = o.passthrough()
          else if (
            node.additionalProperties &&
            typeof node.additionalProperties === "object" &&
            typeof o.catchall === "function"
          ) {
            o = o.catchall(jsonSchemaToZod(z, node.additionalProperties))
          }
          out = o
        } else if (node.additionalProperties && typeof node.additionalProperties === "object") {
          out = z.record(z.string(), jsonSchemaToZod(z, node.additionalProperties))
        } else {
          out = z.record(z.string(), z.unknown())
        }
        break
      }
      default:
        out = z.unknown()
        break
    }
  }
  if (typeof node.description === "string" && node.description.length > 0 && typeof out.describe === "function") {
    out = out.describe(node.description)
  }
  return out
}

function opencodeArgs(z, input) {
  const fallback = input && typeof input === "object" ? input : { type: "object", properties: {} }
  if (!z) return fallback
  try {
    return buildObjectShape(z, fallback)
  } catch {
    return fallback
  }
}

/**
 * One OpenCode tool from one table row.
 *
 * The description carries a line naming the plugin: a model looking at
 * `dev_start` should be able to tell it is not a builtin, because the
 * permission card for it names the plugin too.
 */
function opencodeTool(tool, z) {
  return {
    description: tool.description + "\n\n(Provided by the \"" + tool.plugin_id + "\" plugin.)",
    args: opencodeArgs(z, tool.input),
    async execute(args, context) {
      const body = {
        session_id: context.sessionID,
        input: args && typeof args === "object" ? args : {},
      }
      // A backend that names its call id can be joined to the CASF row; one
      // that cannot is left for the host to match up. `id` is the field a
      // stable OpenCode sets on a tool's context; `callID` is the name in the
      // shim's own history and in some forks, so both are read.
      const callID =
        typeof context.id === "string" && context.id.length > 0
          ? context.id
          : typeof context.callID === "string" && context.callID.length > 0
            ? context.callID
            : undefined
      if (callID) body.call_id = callID
      let result
      try {
        result = await call(
          "/plugins/" + encodeURIComponent(tool.plugin_id) + "/tools/" + encodeURIComponent(tool.tool),
          { method: "POST", body: JSON.stringify(body), signal: context.abort },
        )
      } catch (e) {
        // A cancellation is not a tool failure the model should retry; say so
        // plainly and let the turn end.
        if (context.abort && context.abort.aborted) return "Cancelled."
        return "The " + tool.plugin_id + " plugin's " + tool.tool + " did not run: " + (e && e.message ? e.message : String(e))
      }
      if (result && result.is_error) {
        return typeof result.output === "string" && result.output.length > 0
          ? result.output
          : "The " + tool.plugin_id + " plugin's " + tool.tool + " failed."
      }
      const output = result && typeof result.output === "string" ? result.output : ""
      const attachments = Array.isArray(result?.attachments) ? result.attachments : []
      if (attachments.length === 0) return output
      // OpenCode takes an output string or a file part; a screenshot that
      // cannot be handed over as a part still has to reach the reader, so the
      // refusal is stated rather than silently dropping the picture.
      return {
        output,
        attachments: attachments.map((a) => ({
          type: "file",
          mime: a.mime,
          url: "data:" + a.mime + ";base64," + a.data,
        })),
      }
    },
  }
}

export default async () => {
  const [tools, z] = await Promise.all([toolTable(), loadZod()])

  const registered = {}
  for (const tool of tools) {
    if (!tool || typeof tool.name !== "string" || typeof tool.plugin_id !== "string") continue
    if (typeof tool.tool !== "string") continue
    registered[tool.name] = opencodeTool(tool, z)
  }

  return {
    tool: registered,

    /**
     * The plugin's veto, asked before the call runs.
     *
     * Only when the shell is there: a guard with no alternative would block
     * work the reader asked for. A service that cannot answer fails open for
     * the same reason.
     */
    "tool.execute.before": async (input, output) => {
      if (!(await available())) return
      let verdict
      try {
        verdict = await call("/hooks/before-tool", {
          method: "POST",
          body: JSON.stringify({
            session_id: input.sessionID,
            tool: input.tool,
            input: output.args && typeof output.args === "object" ? output.args : {},
          }),
        })
      } catch {
        // The service went away between the check and the call. Let the call
        // itself report that, rather than turning it into a confusing refusal.
        return
      }
      if (verdict && verdict.allow === false) throw new Error(verdict.message || "refused by a plugin")
    },

    /**
     * The contributed system prompt, folded into the one system message.
     *
     * Read fresh each turn: a plugin enabled in the app after this OpenCode
     * started contributes from the next message, even though its *tools* are
     * only registered on the next OpenCode launch.
     *
     * Chat templates and the AI SDK both want a single system message at the
     * start of the request. A second entry becomes a second system message,
     * which those templates reject. The text is appended to the first entry.
     */
    "experimental.chat.system.transform": async (input, output) => {
      if (!output || !Array.isArray(output.system)) return
      // Inert without the shell. This file runs in every OpenCode on the
      // machine, including ones that never heard of this app, and one of those
      // must be handed back exactly the prompt it built.
      if (!(await available())) return
      let contributed = ""
      try {
        const answer = await call("/hooks/system-prompt?session=" + encodeURIComponent(input.sessionID ?? ""))
        contributed = answer && typeof answer.text === "string" ? answer.text : ""
      } catch {
        contributed = ""
      }
      if (contributed) {
        // One copy per prompt: a transform that runs twice in one request must
        // not double the guidance.
        const marker = contributed.split("\n", 1)[0] || contributed.slice(0, 40)
        if (!output.system.some((entry) => typeof entry === "string" && entry.includes(marker))) {
          output.system.push(contributed)
        }
      }
      foldSystemList(output.system)
    },
  }
}

/**
 * Join every system fragment into the first one. The array is mutated in place.
 *
 * OpenCode 1 hands this hook `string[]` and joins them itself before the
 * request goes out, so this is about the shape and not about the text. An entry
 * that is not a string is a shape this server does not send: the array is left
 * exactly as it was rather than dropping what cannot be read here.
 */
function foldSystemList(system) {
  if (!Array.isArray(system) || system.length <= 1) return
  const texts = []
  for (const entry of system) {
    if (typeof entry !== "string") return
    const text = entry.trim()
    if (text) texts.push(text)
  }
  system.length = 0
  if (texts.length) system.push(texts.join("\n\n"))
}
