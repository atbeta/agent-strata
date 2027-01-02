import type { PendingAskTarget } from "./api";
import { APP_NAME } from "./app-name";

const SHELL = new Set(["bash", "pwsh", "powershell", "cmd", "shell"]);

export type PermissionView =
  | { kind: "command"; command: string }
  /** Paths an ask is about, with the command that would run in them. */
  | { kind: "paths"; paths: string[]; command?: string }
  | { kind: "diff"; path?: string; patch: string }
  | { kind: "url"; url: string }
  /** A fact the agent wants to keep: the text itself is the ask. */
  | { kind: "memory"; text: string }
  /** A peer session message with server-resolved target metadata. */
  | { kind: "session_send"; sessionId: string; message: string; target?: PendingAskTarget }
  /** Nothing to show: the ask is the tool and its name, and a `{}` box would be
   *  a frame around nothing. */
  | { kind: "empty" }
  | { kind: "json" };

function patterns(input: Record<string, unknown>): string {
  if (!Array.isArray(input.patterns)) return "";
  return input.patterns.filter((p): p is string => typeof p === "string" && p.length > 0).join("\n");
}

function patchOf(input: Record<string, unknown>): string | undefined {
  if (typeof input.diff === "string" && input.diff) return input.diff;
  const filediff = input.filediff;
  if (!filediff || typeof filediff !== "object") return undefined;
  const patch = (filediff as { patch?: unknown }).patch;
  return typeof patch === "string" && patch ? patch : undefined;
}

/**
 * The paths an ask names.
 *
 * Two shapes reach this. A tool that asks about a set of folders sends an
 * array (`directories`, `paths`). A tool that asks about one file sends it as
 * a single field next to its parent (`filepath`, `parentDir`), which is what
 * `external_directory` does — and reading only the arrays left that card as a
 * JSON dump with the path buried inside braces. The file comes first because
 * it is the thing being asked about; the parent is how the reader places it.
 */
function pathList(input: Record<string, unknown>): string[] {
  const out: string[] = [];
  const add = (value: unknown) => {
    if (typeof value !== "string" || !value) return;
    if (!out.includes(value)) out.push(value);
  };
  add(input.filepath);
  add(input.filePath);
  for (const key of ["directories", "paths"]) {
    const value = input[key];
    if (!Array.isArray(value)) continue;
    for (const item of value) add(item);
  }
  // The folder is worth a row of its own only when the file above it does not
  // already say where it is. `external_directory` sends both, and printing
  // `…/conf/config` under `…/conf/config/application.yml` repeats the path the
  // reader just read.
  const parent = typeof input.parentDir === "string" ? input.parentDir : input.parent_dir;
  if (typeof parent === "string" && parent) {
    const norm = (p: string) => p.replace(/[\\/]+/g, "/").replace(/\/+$/, "").toLowerCase();
    const holds = out.some((p) => norm(p).startsWith(`${norm(parent)}/`));
    if (!holds) add(parent);
  }
  return out;
}

/**
 * Whether there is anything to put in the card's body.
 *
 * A tool that takes no arguments still sends `input: {}`, and a tool that
 * takes one may send it empty. Rendering those as a JSON block drew an empty
 * framed box — the loudest thing on the card, saying nothing.
 */
function blank(input: Record<string, unknown>): boolean {
  const keys = Object.keys(input);
  if (keys.length === 0) return true;
  return keys.every((key) => {
    const value = input[key];
    return (
      value === undefined ||
      value === null ||
      value === "" ||
      (Array.isArray(value) && value.length === 0) ||
      (typeof value === "object" && value !== null && Object.keys(value).length === 0)
    );
  });
}

/** The one thing the card should show. Anything unrecognised stays a JSON dump. */
export function permissionView(ask: {
  tool: string;
  input: Record<string, unknown>;
  target?: PendingAskTarget;
}): PermissionView {
  const input = ask.input ?? {};
  if (ask.tool === "sessions_send") {
    const sessionId =
      ask.target?.session_id ?? (typeof input.session_id === "string" ? input.session_id : "");
    const message = typeof input.message === "string" ? input.message : "";
    if (sessionId || message) {
      return { kind: "session_send", sessionId, message, ...(ask.target ? { target: ask.target } : {}) };
    }
  }
  // A diff is the answer for an edit, and its path field must not be mistaken
  // for a folder list: the patch is what the reader is approving.
  if (ask.tool === "edit" || ask.tool === "write") {
    const patch = patchOf(input);
    if (patch) {
      const path =
        typeof input.filepath === "string" ? input.filepath : typeof input.filePath === "string" ? input.filePath : undefined;
      return { kind: "diff", path, patch };
    }
  }
  if (SHELL.has(ask.tool)) {
    const command = typeof input.command === "string" && input.command ? input.command : patterns(input);
    if (command) return { kind: "command", command };
  }
  // The fact the agent wants to keep is the whole ask. A JSON dump of the
  // tool's arguments put it between braces and quotes, which is the shape
  // nobody reads before deciding.
  if (ask.tool === "memory_add" || ask.tool === "memory_update") {
    const text = typeof input.text === "string" ? input.text : "";
    if (text) return { kind: "memory", text };
  }
  // Where an ask is about paths, the paths are the ask — even when a command
  // rides along. `external_directory` sends the file it wants to open, its
  // parent, and a probe command; the file is what the reader decides about.
  const paths = pathList(input);
  if (paths.length > 0) {
    const command = typeof input.command === "string" && input.command ? input.command : undefined;
    return { kind: "paths", paths, ...(command ? { command } : {}) };
  }
  // A tool that names a command is showing a command, whichever tool it is.
  // `dev_start` and a plugin's own ask both carry `command` and used to fall
  // through to the JSON dump, which put braces and quotes between the reader
  // and the one line they are being asked to approve.
  if (typeof input.command === "string" && input.command) {
    return { kind: "command", command: input.command };
  }
  if (ask.tool === "terminal_write" && typeof input.data === "string" && input.data) {
    return { kind: "command", command: input.data };
  }
  if (ask.tool === "webfetch") {
    const url = typeof input.url === "string" && input.url ? input.url : patterns(input);
    if (url) return { kind: "url", url };
  }
  return blank(input) ? { kind: "empty" } : { kind: "json" };
}

/** `waiting` is how many sessions currently need the user. */
export function windowTitle(waiting: number): string {
  return waiting > 0 ? `(${waiting}) ${APP_NAME}` : APP_NAME;
}
