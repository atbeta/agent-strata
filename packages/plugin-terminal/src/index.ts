import type {
  PluginContext,
  PluginManifest,
  PluginSocket,
  ResourceRequest,
  ResourceResult,
  StrataPlugin,
  ToolCallRequest,
  ToolCallResult,
} from "@agent-strata/plugin-sdk";
import { PtyManager } from "./manager";
import { terminalText } from "./output";
import { listShells, shellArgv, shellByName, shellsPlatform, terminalSize, terminalTitle } from "./shells";
import type {
  PtyInfo,
  PtyReadPage,
  PtyShell,
  RemotePtyApi,
  TerminalKey,
  TerminalSignal,
  TerminalWaitReason,
} from "./types";
import { existsSync } from "node:fs";
import { pathInside, resolveWorkdir } from "./workspace";
import { RemotePtyManager } from "./remote";

export const manifest: PluginManifest = {
  id: "terminal",
  name: "Interactive terminals",
  version: "1.0.0",
  description: "Persistent interactive PTYs shared by the agent and the user panel.",
  summary: "Share interactive terminals with the agent",
  icon: "terminal",
  entry: { kind: "builtin" },
  provides: ["tools", "resources", "panel"],
  permissions: { shell: true, capabilities: ["workspace", "terminal.remote"] },
  tools: [
    {
      name: "create",
      description: [
        "Create an interactive pseudo-terminal only when the program needs terminal input,",
        "such as a REPL, SSH, or an interactive prompt. For a one-shot non-interactive",
        "command, use the regular shell. For a dev server or watcher, use `dev_start`.",
        "The terminal survives panel and socket disconnects until terminal_close or session cleanup.",
      ].join("\n"),
      input: {
        type: "object",
        properties: {
          command: { type: "string", description: "Interactive command to run. Omit for the default shell." },
          workdir: { type: "string", description: "Directory relative to the session workspace." },
          title: { type: "string" },
          rows: { type: "number" },
          cols: { type: "number" },
        },
      },
      policy: { default: "allow", risk: "exec" },
      guards: { workdir: "workspace" },
      timeout_ms: 30_000,
    },
    {
      name: "write",
      description: [
        "Write text or control keys to a shared interactive terminal, then collect new output.",
        "For shell commands, set submit:true to press Enter after data; do not rely on a trailing",
        "newline, which an upstream tool host may trim. data may be empty when only Enter or key is needed.",
        "Use `key` for special keys (enter, tab, escape, backspace, ctrl+c, ctrl+d, ctrl+z, ctrl+l, up, down, left, right).",
        "wait_ms defaults to 1000 and quiet_ms to 200; set wait_ms to 0 to return immediately.",
        "Pass `until` (substring) to wait until matching output appears or wait_ms elapses.",
        "The response includes output, next_offset, and wait_reason. output_idle is not command completion.",
      ].join("\n"),
      input: {
        type: "object",
        properties: {
          terminal_id: { type: "string" },
          data: { type: "string", description: "Raw terminal input. Use submit:true rather than a trailing newline for commands." },
          key: {
            type: "string",
            enum: ["enter", "tab", "escape", "backspace", "ctrl+c", "ctrl+d", "ctrl+z", "ctrl+l", "up", "down", "left", "right"],
            description: "Optional named control/navigation key to send (appended after data when both are set).",
          },
          submit: { type: "boolean", description: "Press Enter after data. Safe for an empty data string." },
          until: { type: "string", description: "Return as soon as newly collected output contains this text (wait_reason: matched)." },
          max_bytes: { type: "number" },
          wait_ms: { type: "number", description: "Maximum wait for output; default 1000, maximum 30000." },
          quiet_ms: { type: "number", description: "Quiet window after new output; default 200." },
        },
        required: ["terminal_id"],
      },
      policy: { default: "allow", risk: "exec" },
      timeout_ms: 45_000,
    },
    {
      name: "read",
      description: [
        "Read a shared terminal after a byte offset, with ANSI display controls removed.",
        "For a process_id created by `dev_start`, use `dev_logs` instead.",
        "Always pass the newest next_offset from the previous read or write; an older cursor repeats",
        "output by design. A successful write already returns new output, so do not immediately",
        "read it again. When no new output is available, wait_ms waits and quiet_ms settles a burst.",
        "Pass `until` (substring) to wait until matching output appears rather than settling on output_idle.",
        "wait_reason reports output_idle, matched,",
        "timeout, session_exit, or aborted. output_idle only means no PTY output arrived in",
        "that window; it is not a command-completion signal. An interactive shell has no",
        "portable command boundary. For a long command, increase wait_ms; for process exit,",
        "inspect terminal.status and exit_code. Carriage returns overwrite the current line,",
        "and runs of blank lines collapse to one. It is still a linear text stream, not a screen snapshot:",
        "an SSH banner stays, and ps or ss are not split into fields. Use non-interactive batch",
        "modes for TUI programs and an explicit echo of $? when an exit code is needed.",
        "Separate sections with printable markers, not clear.",
      ].join("\n"),
      input: {
        type: "object",
        properties: {
          terminal_id: { type: "string" },
          offset: { type: "number", description: "Pass next_offset from the previous read." },
          until: { type: "string", description: "Return as soon as collected output contains this text (wait_reason: matched)." },
          max_bytes: { type: "number" },
          wait_ms: { type: "number", description: "Maximum wait for new output; default 1000, maximum 30000." },
          quiet_ms: { type: "number", description: "Quiet window after new output; default 200." },
        },
        required: ["terminal_id"],
      },
      policy: { default: "allow", risk: "read" },
      timeout_ms: 45_000,
    },
    {
      name: "list",
      description: "List terminals shared with the agent. User-only terminals are private.",
      input: { type: "object", properties: {} },
      policy: { default: "allow", risk: "read" },
    },
    {
      name: "signal",
      description: [
        "Signal the foreground process group of a shared terminal.",
        "Supports SIGINT, SIGTERM, SIGKILL, SIGTSTP, and SIGHUP on POSIX; Windows supports SIGINT.",
        "Refuses to signal the shell itself; use terminal_close for that.",
      ].join("\n"),
      input: {
        type: "object",
        properties: {
          terminal_id: { type: "string" },
          signal: { type: "string", enum: ["SIGINT", "SIGTERM", "SIGKILL", "SIGTSTP", "SIGHUP"] },
        },
        required: ["terminal_id", "signal"],
      },
      policy: { default: "allow", risk: "exec" },
      timeout_ms: 30_000,
    },
    {
      name: "close",
      description: "Close a shared terminal and report whether process-tree exit was confirmed.",
      input: {
        type: "object",
        properties: { terminal_id: { type: "string" } },
        required: ["terminal_id"],
      },
      policy: { default: "allow" },
      timeout_ms: 30_000,
    },
  ],
  resources: [{ key: "terminals", mime: "application/json", scope: "session" }],
  panel: { id: "terminal", title: "Terminal", kind: "component", icon: "terminal", resource: "terminals" },
  ui: {
    toolRenderers: {
      create: { kind: "terminal", icon: "terminal" },
      write: { kind: "terminal", icon: "terminal" },
      read: { kind: "terminal", icon: "terminal" },
      list: { kind: "terminal", icon: "terminal" },
      signal: { kind: "terminal", icon: "terminal" },
      close: { kind: "terminal", icon: "terminal" },
    },
  },
};

const TOOLS = new Set(["create", "write", "read", "list", "signal", "close"]);

const KEY_SEQUENCES: Record<TerminalKey, string> = {
  enter: "\r",
  tab: "\t",
  escape: "\x1b",
  backspace: "\x7f",
  "ctrl+c": "\x03",
  "ctrl+d": "\x04",
  "ctrl+z": "\x1a",
  "ctrl+l": "\x0c",
  up: "\x1b[A",
  down: "\x1b[B",
  right: "\x1b[C",
  left: "\x1b[D",
};

export interface TerminalPluginOptions {
  workspaceOf?(sessionId: string): string | undefined;
  /**
   * The backend binding for a session whose workspace lives on the backend's
   * machine, or undefined for anything local. A session with a binding gets
   * its terminals there; the shell the reader sees is a shell on the machine
   * the files are on.
   */
  remoteOf?(sessionId: string): { api: RemotePtyApi; directory: string } | undefined;
  manager?: PtyManager;
  remoteManager?: RemotePtyManager;
}

export function createTerminalPlugin(options: TerminalPluginOptions = {}): StrataPlugin {
  let terminals: PtyManager | undefined;
  let remoteTerminals: RemotePtyManager | undefined;
  let contextResolver: (given: string) => string = (given) => given;
  let workspaceLookup: (sessionId: string) => string | undefined = options.workspaceOf ?? (() => undefined);
  let remoteLookup: TerminalPluginOptions["remoteOf"] = options.remoteOf;

  const manager = (sessionId: string): PtyManager | RemotePtyManager => {
    const remote = remoteLookup?.(sessionId);
    if (remote) {
      if (!remoteTerminals) throw new Error("the terminal plugin was called before it initialized");
      return remoteTerminals;
    }
    if (!terminals) throw new Error("the terminal plugin was called before it initialized");
    return terminals;
  };

  const managers = (): (PtyManager | RemotePtyManager)[] =>
    [terminals, remoteTerminals].filter((m): m is PtyManager | RemotePtyManager => m !== undefined);

  const workspace = (sessionId: string): string => {
    const directory = workspaceLookup(sessionId);
    if (!directory) throw new Error("this session has no workspace, so there is nowhere to open a terminal");
    return directory;
  };

  const create = async (
    sessionId: string,
    input: { command?: string; workdir?: string; shell?: unknown; title?: unknown; rows?: unknown; cols?: unknown },
    origin: "agent" | "user",
  ): Promise<PtyInfo> => {
    const remote = remoteLookup?.(sessionId);
    const shells = remote ? await remote.api.shells(remote.directory).catch(() => [] as PtyShell[]) : listShells();
    if (remote && shells.length === 0) throw new Error("the backend did not offer any shells");
    const platform: NodeJS.Platform = remote ? shellsPlatform(shells) : process.platform;
    const shell = shellByName(shells, input.shell, platform);
    if (!shell) throw new Error("unknown shell");
    const root = workspace(sessionId);
    const cwd = remote ? resolveRemoteWorkdir(root, input.workdir) : resolveWorkdir(root, input.workdir);
    // posix_spawn reports a missing cwd as ENOENT on the shell itself, which
    // sends everyone hunting for an executable that exists. Say which is which.
    if (!remote && !existsSync(cwd)) {
      throw new Error(`the working directory does not exist on this machine: ${cwd}`);
    }
    const command = typeof input.command === "string" && input.command.trim() ? input.command : undefined;
    const size = terminalSize(input.rows ?? 24, input.cols ?? 240);
    return manager(sessionId).create({
      sessionId,
      title: terminalTitle(input.title) ?? command?.slice(0, 40) ?? shell.name,
      argv: shellArgv(shell, command, platform, { profile: origin === "user" }),
      command: command ?? shell.path,
      cwd,
      mode: origin === "agent" ? "shared" : "user",
      ...size,
      ...(origin === "agent" ? { env: { ENV: "" } } : {}),
      ...(remote ? { remote } : {}),
    });
  };

  return {
    async initialize(context: PluginContext) {
      contextResolver = context.resolveSession;
      if (!options.workspaceOf) {
        const ws = context.capability?.<{ workspaceOf?: (sessionId: string) => string | undefined }>("workspace");
        if (ws?.workspaceOf) workspaceLookup = ws.workspaceOf;
      }
      if (!options.remoteOf) {
        const remote = context.capability?.<{ remoteOf?: TerminalPluginOptions["remoteOf"] }>("terminal.remote");
        if (remote?.remoteOf) remoteLookup = remote.remoteOf;
      }
      terminals = options.manager ?? new PtyManager();
      remoteTerminals = options.remoteManager ?? new RemotePtyManager();
      const announce = (info: PtyInfo) => {
        context.emit({
          type: "terminal.changed",
          data: {
            session_id: info.session_id,
            terminal_id: info.id,
            status: info.status,
            mode: info.mode,
          },
        });
      };
      terminals.onChange(announce);
      remoteTerminals.onChange(announce);
    },

    listTools() {
      return manifest.tools.map((tool) => ({ name: tool.name, description: tool.description, input: tool.input }));
    },

    async callTool(req: ToolCallRequest): Promise<ToolCallResult> {
      if (!TOOLS.has(req.tool)) return { output: `unknown tool ${req.tool}`, isError: true };
      try {
        if (req.tool === "create") {
          const info = await create(req.sessionId, {
            command: typeof req.input.command === "string" ? req.input.command : undefined,
            workdir: typeof req.input.workdir === "string" ? req.input.workdir : undefined,
            title: req.input.title,
            rows: req.input.rows,
            cols: req.input.cols,
          }, "agent");
          return { output: JSON.stringify({ terminal: info, next_offset: manager(req.sessionId).readAgent(req.sessionId, info.id).next_offset }) };
        }
        if (req.tool === "list") return { output: JSON.stringify({ terminals: manager(req.sessionId).listAgent(req.sessionId) }) };
        const id = typeof req.input.terminal_id === "string" ? req.input.terminal_id : "";
        if (!id) throw new Error("terminal_id is required");
        manager(req.sessionId).getAgent(req.sessionId, id);
        if (req.tool === "write") {
          if (req.input.data !== undefined && typeof req.input.data !== "string") {
            throw new Error("data must be a string");
          }
          if (req.input.submit !== undefined && typeof req.input.submit !== "boolean") {
            throw new Error("submit must be a boolean");
          }
          const keySeq = optionalKey(req.input.key);
          const rawData = typeof req.input.data === "string" ? req.input.data : "";
          if (req.input.data === undefined && keySeq === undefined && req.input.submit !== true) {
            throw new Error("data, key, or submit is required");
          }
          if (rawData.length > 64 * 1024) throw new Error("terminal input is too large");
          const submitSuffix = req.input.submit === true && keySeq !== "\r" ? "\r" : "";
          const payload = `${rawData}${keySeq ?? ""}${submitSuffix}`;
          const offset = manager(req.sessionId).readAgent(req.sessionId, id).next_offset;
          const written = manager(req.sessionId).write(req.sessionId, id, payload, "agent");
          const maxBytes = optionalInteger(req.input.max_bytes, "max_bytes") ?? 16 * 1024;
          const waitMs = Math.min(optionalInteger(req.input.wait_ms, "wait_ms") ?? 1000, 30_000);
          const quietMs = Math.min(optionalInteger(req.input.quiet_ms, "quiet_ms") ?? 200, waitMs);
          const until = optionalUntil(req.input.until);
          const page = await readWithWait(
            manager(req.sessionId), req.sessionId, id, offset,
            Math.min(Math.max(maxBytes, 1), 64 * 1024), waitMs, quietMs, req.signal, until, rawData,
          );
          return { output: JSON.stringify({ written, terminal: manager(req.sessionId).getAgent(req.sessionId, id), ...pageOutput(page) }) };
        }
        if (req.tool === "read") {
          const offset = optionalInteger(req.input.offset, "offset");
          const maxBytes = optionalInteger(req.input.max_bytes, "max_bytes") ?? 16 * 1024;
          const waitMs = Math.min(optionalInteger(req.input.wait_ms, "wait_ms") ?? 1000, 30_000);
          const quietMs = Math.min(optionalInteger(req.input.quiet_ms, "quiet_ms") ?? 200, waitMs);
          const until = optionalUntil(req.input.until);
          const page = await readWithWait(
            manager(req.sessionId), req.sessionId, id, offset,
            Math.min(Math.max(maxBytes, 1), 64 * 1024), waitMs, quietMs, req.signal, until,
          );
          return { output: JSON.stringify({ terminal: manager(req.sessionId).getAgent(req.sessionId, id), ...pageOutput(page) }) };
        }
        if (req.tool === "signal") {
          const signal = req.input.signal;
          if (typeof signal !== "string" || !["SIGINT", "SIGTERM", "SIGKILL", "SIGTSTP", "SIGHUP"].includes(signal)) {
            throw new Error("unknown terminal signal");
          }
          await manager(req.sessionId).signal(req.sessionId, id, signal as TerminalSignal, "agent");
          return { output: JSON.stringify({ terminal: manager(req.sessionId).getAgent(req.sessionId, id), signal }) };
        }
        if (req.tool === "close") {
          const result = await manager(req.sessionId).close(req.sessionId, id, "agent");
          return { output: JSON.stringify({ terminal_id: id, ...result }) };
        }
        throw new Error(`unknown tool ${req.tool}`);
      } catch (error) {
        return { output: error instanceof Error ? error.message : String(error), isError: true };
      }
    },

    async route(req: Request, subpath: string): Promise<Response | undefined> {
      const url = new URL(req.url);
      const requested = url.searchParams.get("session");
      if (!requested) return Response.json({ error: "session required" }, { status: 400 });
      let sessionId: string;
      try {
        sessionId = resolveSession(requested);
      } catch {
        return Response.json({ error: "not found" }, { status: 404 });
      }
      const one = /^\/terminals\/([\w.-]+)(?:\/(size|mode))?$/.exec(subpath);
      try {
        if (subpath === "/terminals" && req.method === "GET") {
          const remote = options.remoteOf?.(sessionId);
          const shells = remote ? await remote.api.shells(remote.directory).catch(() => [] as PtyShell[]) : listShells();
          return Response.json({ sessions: manager(sessionId).list(sessionId), shells });
        }
        if (subpath === "/terminals" && req.method === "POST") {
          const body = (await req.json().catch(() => ({}))) as { shell?: unknown; title?: unknown };
          return Response.json(await create(sessionId, { shell: body.shell, title: body.title }, "user"));
        }
        if (!one) return undefined;
        const id = one[1]!;
        if (subpath === `/terminals/${id}` && req.method === "DELETE") {
          const result = await manager(sessionId).close(sessionId, id);
          return Response.json(result);
        }
        if (subpath === `/terminals/${id}/size` && req.method === "POST") {
          const body = (await req.json().catch(() => ({}))) as { rows?: unknown; cols?: unknown };
          const size = terminalSize(body.rows, body.cols);
          await manager(sessionId).resize(sessionId, id, size.rows, size.cols);
          return Response.json({ ok: true });
        }
        if (subpath === `/terminals/${id}/mode` && req.method === "POST") {
          const body = (await req.json().catch(() => ({}))) as { mode?: unknown };
          if (body.mode !== "user" && body.mode !== "shared") {
            return Response.json({ error: "invalid mode" }, { status: 400 });
          }
          return Response.json(manager(sessionId).setMode(sessionId, id, body.mode));
        }
        return Response.json({ error: "method not allowed" }, { status: 405 });
      } catch (error) {
        return Response.json({ error: error instanceof Error ? error.message : String(error) }, { status: 400 });
      }
    },

    async upgrade(req: Request, subpath: string) {
      const hit = /^\/terminals\/([\w.-]+)\/connect$/.exec(subpath);
      if (!hit) return undefined;
      const requested = new URL(req.url).searchParams.get("session");
      if (!requested) return Response.json({ error: "session required" }, { status: 400 });
      let sessionId: string;
      try {
        sessionId = resolveSession(requested);
      } catch {
        return Response.json({ error: "not found" }, { status: 404 });
      }
      const id = hit[1]!;
      try {
        manager(sessionId).get(sessionId, id);
      } catch {
        return Response.json({ error: "not found" }, { status: 404 });
      }
      let unsubscribe: (() => void) | undefined;
      return {
        handlers: {
          open(ws: PluginSocket) {
            const attached = manager(sessionId).attach(sessionId, id, (event) => {
              if (event.type === "data") ws.send(event.data);
              else ws.close();
            });
            unsubscribe = attached.unsubscribe;
            if (attached.replay.byteLength > 0) ws.send(attached.replay);
            if (attached.info.status === "exited") ws.close();
          },
          message(_ws: PluginSocket, message: string | Uint8Array) {
            manager(sessionId).write(sessionId, id, message);
          },
          close() {
            unsubscribe?.();
          },
        },
      };
    },

    async readResource(req: ResourceRequest): Promise<ResourceResult> {
      if (req.key !== "terminals" || !req.sessionId) throw new Error("no such resource");
      return {
        mime: "application/json",
        body: JSON.stringify({ sessions: manager(req.sessionId).listAgent(req.sessionId) }),
      };
    },

    async sessionEnded(sessionId) {
      await Promise.all(managers().map((m) => m.closeSession(sessionId)));
    },

    async releaseDirectory(directory) {
      await Promise.all(managers().map((m) => m.closeInside(directory, pathInside)));
    },

    async shutdown() {
      await Promise.all(managers().map((m) => m.closeAll()));
      terminals = undefined;
      remoteTerminals = undefined;
    },
  };

  function resolveSession(given: string): string {
    return contextResolver(given);
  }
}

interface ReadResult extends PtyReadPage {
  new_output: boolean;
  output_idle: boolean;
  timed_out: boolean;
  wait_reason: TerminalWaitReason;
}

function pageOutput(page: ReadResult) {
  return {
    output: terminalText(page.data),
    next_offset: page.next_offset,
    dropped: page.dropped,
    new_output: page.new_output,
    output_idle: page.output_idle,
    timed_out: page.timed_out,
    wait_reason: page.wait_reason,
  };
}

const SCAN_CHUNK_BYTES = 16 * 1024;

/**
 * If a raw byte chunk ends inside an incomplete ANSI escape sequence, return
 * how many trailing bytes to hold until the next chunk arrives so `terminalText`
 * does not split CSI/OSC controls across incremental scan reads.
 */
function trailingIncompleteEscapeBytes(bytes: Uint8Array): number {
  const start = Math.max(0, bytes.byteLength - 64);
  let esc = -1;
  for (let i = bytes.byteLength - 1; i >= start; i -= 1) {
    if (bytes[i] === 0x1b) {
      esc = i;
      break;
    }
  }
  if (esc < 0) return 0;
  const tailLen = bytes.byteLength - esc;
  if (tailLen === 1) return 1;
  const next = bytes[esc + 1]!;
  if (next === 0x5b) {
    // CSI: ESC [ ... final byte 0x40-0x7e
    for (let i = esc + 2; i < bytes.byteLength; i += 1) {
      const b = bytes[i]!;
      if (b >= 0x40 && b <= 0x7e) return 0;
    }
    return tailLen;
  }
  if (next === 0x5d) {
    // OSC: ESC ] ... BEL (0x07) or ST (ESC \)
    for (let i = esc + 2; i < bytes.byteLength; i += 1) {
      if (bytes[i] === 0x07) return 0;
      if (bytes[i] === 0x1b && i + 1 < bytes.byteLength && bytes[i + 1] === 0x5c) return 0;
    }
    return tailLen;
  }
  // 2/3-byte ESC sequence: ESC (intermediates 0x20-0x2f)* final 0x30-0x7e
  for (let i = esc + 1; i < bytes.byteLength; i += 1) {
    const b = bytes[i]!;
    if (b >= 0x30 && b <= 0x7e) return 0;
    if (b < 0x20 || b > 0x2f) return 0;
  }
  return tailLen;
}

/**
 * Locate an echoed copy of `needle` near the start of `buf`, tolerating soft
 * line wraps (`\n`) inserted by the terminal inside long command lines.
 */
function matchEchoWithWraps(
  buf: string,
  needle: string,
): { kind: "matched"; end: number } | { kind: "partial" } | { kind: "none" } {
  const maxStart = Math.min(buf.length, 256);
  let hasPartial = false;
  for (let start = 0; start < maxStart; start += 1) {
    if (buf[start] !== needle[0]) continue;
    let bi = start;
    let ni = 0;
    while (bi < buf.length && ni < needle.length) {
      if (buf[bi] === needle[ni]) {
        bi += 1;
        ni += 1;
      } else if (buf[bi] === "\n" && needle[ni] !== "\n") {
        bi += 1;
      } else {
        break;
      }
    }
    if (ni === needle.length) return { kind: "matched", end: bi };
    if (bi === buf.length) hasPartial = true;
  }
  return hasPartial ? { kind: "partial" } : { kind: "none" };
}

/**
 * Incremental substring matcher for `until`.
 *
 * Processes newly arriving bytes once (decoupled from `max_bytes` pagination),
 * commits complete lines so `terminalText` folds `\r`, `\b`, ANSI controls, and
 * trailing spaces with full line context, and strips initial command echoes
 * (including kernel + shell line-editor double echo right after PTY spawn) when
 * `ignoreEcho` itself contains `until`.
 */
function createUntilMatcher(until: string, ignoreEcho?: string): { push(chunk: Uint8Array): boolean } {
  const echoNeedle = ignoreEcho ? ignoreEcho.replace(/\r\n?/g, "\n").replace(/\n+$/, "") : "";
  // When `echoNeedle` is longer than `until`, a newly spawned shell may echo
  // the command once in kernel tty echo and once in zle/readline after printing
  // its prompt; allow stripping up to 2 leading echoes without risking a match
  // on the shorter real output line.
  const maxEchoes = echoNeedle.length > until.length ? 2 : 1;
  let echoPending = echoNeedle.length > 0 && echoNeedle.includes(until);
  let echoStripped = 0;
  let echoBuf = "";
  let tail = "";
  let lineCarry = new Uint8Array(0);
  const carryLimit = Math.max(4096, echoNeedle.length * 4 + 1024);
  const carryKeep = Math.max(until.length * 4 + 64, 512);

  const feedText = (text: string): boolean => {
    if (!text) return false;
    const combined = tail + text;
    if (combined.includes(until)) return true;
    tail = until.length > 1 ? combined.slice(-(until.length - 1)) : "";
    return false;
  };

  const processCommitted = (decoded: string): boolean => {
    if (!decoded) return false;
    if (!echoPending) return feedText(decoded);

    echoBuf += decoded;
    while (echoPending) {
      const hit = matchEchoWithWraps(echoBuf, echoNeedle);
      if (hit.kind === "matched") {
        echoStripped += 1;
        echoBuf = echoBuf.slice(hit.end);
        if (echoStripped >= maxEchoes) {
          echoPending = false;
          const rest = echoBuf;
          echoBuf = "";
          return feedText(rest);
        }
        continue;
      }
      if (hit.kind === "partial" && echoBuf.length < echoNeedle.length + 512) {
        return false;
      }
      // If `until` appeared without matching the written command prefix (e.g.
      // `stty -echo` or real output after a single echo) or output grew past
      // any plausible echo window, evaluate buffered text normally.
      if (echoBuf.includes(until) || echoBuf.length >= echoNeedle.length + 512) {
        echoPending = false;
        const flushed = echoBuf;
        echoBuf = "";
        return feedText(flushed);
      }
      return false;
    }
    return false;
  };

  const peekIncomplete = (decoded: string): boolean => {
    if (!decoded) return false;
    if (!echoPending) return (tail + decoded).includes(until);
    let candidate = echoBuf + decoded;
    let stripped = echoStripped;
    while (stripped < maxEchoes) {
      const hit = matchEchoWithWraps(candidate, echoNeedle);
      if (hit.kind === "matched") {
        stripped += 1;
        candidate = candidate.slice(hit.end);
        continue;
      }
      if (hit.kind === "partial" && candidate.length < echoNeedle.length + 512) {
        return false;
      }
      break;
    }
    return (tail + candidate).includes(until);
  };

  return {
    push(chunk: Uint8Array): boolean {
      if (chunk.byteLength === 0) return false;
      let merged = chunk;
      if (lineCarry.byteLength > 0) {
        merged = new Uint8Array(lineCarry.byteLength + chunk.byteLength);
        merged.set(lineCarry, 0);
        merged.set(chunk, lineCarry.byteLength);
        lineCarry = new Uint8Array(0);
      }

      let lastNl = -1;
      for (let i = merged.byteLength - 1; i >= 0; i -= 1) {
        if (merged[i] === 0x0a) {
          lastNl = i;
          break;
        }
      }
      if (lastNl >= 0) {
        const committed = merged.subarray(0, lastNl + 1);
        if (processCommitted(terminalText(committed))) return true;
        merged = merged.subarray(lastNl + 1);
      }

      if (merged.byteLength > carryLimit) {
        let safeCut = merged.byteLength - carryKeep;
        while (safeCut > 0 && (merged[safeCut]! & 0xc0) === 0x80) safeCut -= 1;
        const holdEsc = trailingIncompleteEscapeBytes(merged.subarray(0, safeCut));
        safeCut = Math.max(0, safeCut - holdEsc);
        if (safeCut > 0) {
          if (processCommitted(terminalText(merged.subarray(0, safeCut)))) return true;
          merged = merged.subarray(safeCut);
        }
      }

      if (merged.byteLength > 0) {
        lineCarry = new Uint8Array(merged);
        const holdEsc = trailingIncompleteEscapeBytes(lineCarry);
        const complete = holdEsc > 0 ? lineCarry.subarray(0, lineCarry.byteLength - holdEsc) : lineCarry;
        if (complete.byteLength > 0 && peekIncomplete(terminalText(complete))) return true;
      }
      return false;
    },
  };
}

async function readWithWait(
  manager: PtyManager | RemotePtyManager,
  sessionId: string,
  id: string,
  offset: number | undefined,
  maxBytes: number,
  waitMs: number,
  quietMs: number,
  signal: AbortSignal,
  until?: string,
  ignoreEcho?: string,
): Promise<ReadResult> {
  const info = manager.getAgent(sessionId, id);
  const matcher = until !== undefined && offset !== undefined ? createUntilMatcher(until, ignoreEcho) : undefined;
  let scanOffset = offset ?? 0;
  const advanceScan = (): boolean => {
    if (!matcher) return false;
    while (true) {
      const chunk = manager.read(sessionId, id, scanOffset, SCAN_CHUNK_BYTES);
      if (chunk.data.byteLength === 0) return false;
      scanOffset = chunk.next_offset;
      if (matcher.push(chunk.data)) return true;
      if (chunk.data.byteLength < SCAN_CHUNK_BYTES) return false;
    }
  };

  if (matcher) {
    if (advanceScan()) {
      const page = manager.read(sessionId, id, offset, maxBytes);
      return {
        ...page,
        new_output: page.data.byteLength > 0,
        output_idle: info.status === "exited",
        timed_out: false,
        wait_reason: "matched",
      };
    }
  } else if (until !== undefined) {
    const immediate = manager.read(sessionId, id, offset, maxBytes);
    if (immediate.data.byteLength > 0 && terminalText(immediate.data).includes(until)) {
      return {
        ...immediate,
        new_output: true,
        output_idle: info.status === "exited",
        timed_out: false,
        wait_reason: "matched",
      };
    }
  }

  if (offset === undefined || waitMs === 0 || info.status === "exited") {
    const immediate = manager.read(sessionId, id, offset, maxBytes);
    const waitReason: TerminalWaitReason = info.status === "exited"
      ? "session_exit"
      : signal.aborted ? "aborted" : "output_idle";
    return {
      ...immediate,
      new_output: immediate.data.byteLength > 0,
      output_idle: immediate.data.byteLength === 0 || info.status === "exited",
      timed_out: false,
      wait_reason: waitReason,
    };
  }

  return new Promise<ReadResult>((resolve) => {
    let finished = false;
    let sawData = false;
    let lastDataAt = 0;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    let quiet: ReturnType<typeof setTimeout> | undefined;
    let unsubscribe = () => {};

    const finish = (waitReason: TerminalWaitReason) => {
      if (finished) return;
      finished = true;
      if (deadline) clearTimeout(deadline);
      if (quiet) clearTimeout(quiet);
      unsubscribe();
      signal.removeEventListener("abort", onAbort);
      const page = manager.read(sessionId, id, offset, maxBytes);
      resolve({
        ...page,
        new_output: page.data.byteLength > 0,
        output_idle: !sawData || info.status === "exited" || Date.now() - lastDataAt >= quietMs,
        timed_out: waitReason === "timeout",
        wait_reason: waitReason,
      });
    };
    const onAbort = () => finish("aborted");
    const armQuiet = () => {
      // When waiting for an explicit `until` substring, do not settle early on
      // a pause between bursts — wait until the pattern lands or wait_ms expires.
      if (until !== undefined) return;
      if (quiet) clearTimeout(quiet);
      quiet = setTimeout(() => finish("output_idle"), quietMs);
    };
    const checkUntil = () => {
      if (!matcher) return false;
      if (advanceScan()) {
        finish("matched");
        return true;
      }
      return false;
    };
    const attached = manager.attach(sessionId, id, (event) => {
      if (event.type === "exit") {
        if (!checkUntil()) finish("session_exit");
        return;
      }
      sawData = true;
      lastDataAt = Date.now();
      if (checkUntil()) return;
      armQuiet();
    });
    unsubscribe = attached.unsubscribe;
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) {
      finish("aborted");
      return;
    }
    if (matcher) {
      const before = scanOffset;
      if (advanceScan()) {
        sawData = true;
        lastDataAt = Date.now();
        finish("matched");
        return;
      }
      if (scanOffset > before || scanOffset > offset) {
        sawData = true;
        lastDataAt = Date.now();
      }
    } else {
      const afterAttach = manager.read(sessionId, id, offset, maxBytes);
      if (afterAttach.data.byteLength > 0) {
        sawData = true;
        lastDataAt = Date.now();
        armQuiet();
      }
    }
    if (attached.info.status === "exited") {
      finish("session_exit");
      return;
    }
    deadline = setTimeout(() => finish("timeout"), waitMs);
  });
}

function optionalKey(value: unknown): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") throw new Error("key must be a string");
  const normalized = value.toLowerCase() as TerminalKey;
  const seq = KEY_SEQUENCES[normalized];
  if (!seq) throw new Error(`unknown terminal key: ${value}`);
  return seq;
}

function optionalUntil(value: unknown): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") throw new Error("until must be a string");
  if (value.length > 1024) throw new Error("until pattern is too long");
  return value;
}

function optionalInteger(value: unknown, name: string): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string" && value.trim() === "") return undefined;
  if (typeof value !== "number" && typeof value !== "string") {
    throw new Error(`${name} must be a non-negative integer`);
  }
  const numeric = Number(value);
  if (!Number.isSafeInteger(numeric) || numeric < 0) {
    throw new Error(`${name} must be a non-negative integer`);
  }
  return numeric;
}

export { PtyManager } from "./manager";
export { OutputRing, terminalText } from "./output";
export { listShells, shellArgv, shellByName, terminalSize, terminalTitle } from "./shells";
export type {
  PtyCloseResult,
  PtyEvent,
  PtyInfo,
  PtyProcess,
  PtyReadPage,
  PtyShell,
  PtySpawnInput,
  RemotePtyApi,
  TerminalActor,
  TerminalKey,
  TerminalManager,
  TerminalMode,
  TerminalSignal,
  TerminalWaitReason,
} from "./types";
export { RemotePtyManager } from "./remote";
export { pathInside, resolveWorkdir } from "./workspace";
export default createTerminalPlugin;

/**
 * The workspace of a remote session does not exist here, so the local
 * filesystem checks in resolveWorkdir would lie. This is the same rule —
 * the target must stay inside the workspace — done textually.
 */
export function resolveRemoteWorkdir(workspace: string, workdir?: string): string {
  const root = workspace.replace(/[/\\]+$/, "") || "/";
  const trimmed = workdir?.trim();
  if (!trimmed) return root;
  const sep = root.includes("\\") && !root.includes("/") ? "\\" : "/";
  const out: string[] = [];
  for (const seg of trimmed.split(/[/\\]+/)) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (out.length === 0) throw new Error(`workdir must stay inside the session workspace (${root})`);
      out.pop();
    } else {
      out.push(seg);
    }
  }
  return out.length ? `${root}${sep}${out.join(sep)}` : root;
}
