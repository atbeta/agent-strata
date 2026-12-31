import type { Event, FilePartInput, OpencodeClient } from "@opencode-ai/sdk/v2";
import type { OpencodePromptPart } from "./types";

/** How long a command may take to fail before it counts as started. */
export const COMMAND_START_MS = 1_500;

/** Shown when a prompt was refused or never accepted. Callers must not repeat the text. */
export const PROMPT_NOT_ACCEPTED = "prompt was not accepted";

export class UnknownCommandError extends Error {
  constructor(name: string) {
    super(`unknown command: /${name}`);
    this.name = "UnknownCommandError";
  }
}

/**
 * A message that can no longer be withdrawn.
 *
 * It has been delivered out of the session's inbox, so it is an ordinary
 * message in the record now: only a revert undoes it, and this build says so
 * rather than pretending the withdrawal worked.
 */
export class InboxGoneError extends Error {
  readonly code = "inbox-gone";
  constructor() {
    super("the agent has already picked this message up");
    this.name = "InboxGoneError";
  }
}

function inboxIdOf(item: unknown): string | undefined {
  if (!item || typeof item !== "object") return undefined;
  const id = (item as { id?: unknown }).id;
  return typeof id === "string" ? id : undefined;
}

export function errorMessage(e: unknown): string {
  if (e instanceof Error && e.message) return e.message;
  const data = (e as { data?: { message?: unknown } })?.data;
  if (data && typeof data.message === "string" && data.message) return data.message;
  const direct = (e as { message?: unknown })?.message;
  if (typeof direct === "string" && direct) return direct;
  const text = typeof e === "string" ? e : JSON.stringify(e);
  return !text || text === "{}" ? "opencode server error" : text;
}

export function promptFailure(err: unknown, text: string): string {
  const name = err instanceof Error ? err.name : "";
  if (name === "TimeoutError" || name === "AbortError") return PROMPT_NOT_ACCEPTED;
  const message = errorMessage(err);
  const sample = text.trim().slice(0, 80);
  if (!message || message.length > 300 || (sample.length >= 12 && message.includes(sample))) return PROMPT_NOT_ACCEPTED;
  return message;
}

export interface PromptDispatchDeps {
  client: OpencodeClient;
  rawFetch: typeof fetch;
  authHeaders?: Record<string, string>;
  baseUrl: string;
  apiVersion?: "v1" | "v2";
  defaultDirectory?: string;
  promptAcceptMs: number;
  deleteRequestMs: number;
  abortSignal: AbortSignal;
  handleEvent: (evt: Event) => void;
}

export function createPromptDispatch(deps: PromptDispatchDeps) {
  const { client, rawFetch, authHeaders, baseUrl, apiVersion, defaultDirectory, promptAcceptMs, deleteRequestMs, abortSignal } =
    deps;

  async function sendPromptOnce(
    sessionID: string,
    parts: OpencodePromptPart[],
    promptOpts?: {
      model?: { providerID: string; modelID: string };
      agent?: string;
      variant?: string;
      directory?: string;
      signal?: AbortSignal;
      messageId?: string;
    },
    reuseMessage = false,
  ): Promise<boolean> {
    const said = parts.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
    const directory = promptOpts?.directory ?? defaultDirectory;
    let outgoing = parts;
    const messageId = promptOpts?.messageId;
    if (messageId && apiVersion !== "v2") {
      if (!reuseMessage) {
        try {
          const existing = await client.session.message({
            sessionID,
            messageID: messageId,
            ...(directory ? { directory } : {}),
          });
          if (existing.data) return false;
        } catch {
          // A missing message is the ordinary answer here; so is a server that
          // cannot answer the read. Neither is evidence the prompt landed.
        }
      }
      let stamped = false;
      outgoing = parts.map((part) => {
        if (stamped || part.type !== "text") return part;
        stamped = true;
        return { ...part, id: `prt_${messageId.slice(4)}` };
      });
    }
    let sent: Awaited<ReturnType<typeof client.session.promptAsync>>;
    const timeout = AbortSignal.timeout(promptAcceptMs);
    const started = performance.now();
    const promptCtx = {
      sessionID,
      directory,
      model: promptOpts?.model ? `${promptOpts.model.providerID}/${promptOpts.model.modelID}` : undefined,
      agent: promptOpts?.agent,
      variant: promptOpts?.variant,
    };
    try {
      sent = await client.session.promptAsync(
        {
          sessionID,
          directory,
          model: promptOpts?.model,
          agent: promptOpts?.agent,
          ...(promptOpts?.variant ? ({ variant: promptOpts.variant } as object) : {}),
          ...(promptOpts?.messageId ? { messageID: promptOpts.messageId } : {}),
          parts: outgoing,
        },
        { signal: promptOpts?.signal ? AbortSignal.any([timeout, promptOpts.signal]) : timeout },
      );
    } catch (err) {
      const why = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
      console.error(
        `opencode prompt not accepted after ${Math.round(performance.now() - started)} ms: ${why}`,
        promptCtx,
      );
      throw new Error(promptFailure(err, said), { cause: err });
    }
    if ("error" in sent && sent.error) {
      console.error(`opencode prompt refused: ${errorMessage(sent.error)}`, promptCtx);
      throw new Error(promptFailure(sent.error, said));
    }
    const status = sent.response?.status;
    if (status !== undefined && status >= 400) {
      console.error(`opencode prompt refused with status ${status}`, promptCtx);
      throw new Error(promptFailure(status, said));
    }
    return true;
  }

  async function command(
    sessionID: string,
    c: {
      command: string;
      arguments: string;
      agent?: string;
      model?: { providerID: string; modelID: string };
      variant?: string;
      directory?: string;
      parts?: FilePartInput[];
    },
  ) {
    const directory = c.directory ?? defaultDirectory;
    const listed = await client.command.list({ directory });
    if (listed.error) throw new Error(errorMessage(listed.error));
    if (!(listed.data ?? []).some((x) => x.name === c.command)) throw new UnknownCommandError(c.command);
    const run = client.session.command({
      sessionID,
      directory,
      command: c.command,
      arguments: c.arguments,
      agent: c.agent,
      model: c.model ? `${c.model.providerID}/${c.model.modelID}` : undefined,
      variant: c.variant,
      parts: c.parts,
    });
    const early = await Promise.race([
      run.then(
        (r) => ({ r }),
        (thrown: unknown) => ({ thrown }),
      ),
      Bun.sleep(COMMAND_START_MS).then(() => undefined),
    ]);
    if (early === undefined) {
      const report = (err: unknown) => {
        if (!abortSignal.aborted) console.error(`opencode command /${c.command} failed:`, err);
      };
      void run.then((r) => r.error && report(r.error), report);
      return;
    }
    if ("thrown" in early) throw early.thrown;
    if (early.r.error) throw new Error(errorMessage(early.r.error));
  }

  async function shell(
    sessionID: string,
    cmd: string,
    shellOpts?: {
      agent?: string;
      model?: { providerID: string; modelID: string };
      directory?: string;
    },
  ) {
    const directory = shellOpts?.directory ?? defaultDirectory;
    let agent = shellOpts?.agent;
    if (!agent) {
      const listed = await client.app.agents({ directory });
      agent = (listed.data ?? []).find((a) => a.mode !== "subagent" && a.hidden !== true)?.name;
      if (!agent) throw new Error("no agent to run a shell command as");
    }
    const run = client.session.shell({
      sessionID,
      directory,
      agent,
      model: shellOpts?.model,
      command: cmd,
    });
    const early = await Promise.race([
      run.then(
        (r) => ({ r }),
        (thrown: unknown) => ({ thrown }),
      ),
      Bun.sleep(COMMAND_START_MS).then(() => undefined),
    ]);
    if (early === undefined) {
      const report = (err: unknown) => {
        if (!abortSignal.aborted) console.error(`opencode shell failed:`, err);
      };
      void run.then((r) => r.error && report(r.error), report);
      return;
    }
    if ("thrown" in early) throw early.thrown;
    if (early.r.error) throw new Error(errorMessage(early.r.error));
  }

  async function cancelInbox(sessionID: string, inboxID: string) {
    const cleanBase = baseUrl.replace(/\/+$/, "");
    const inbox = `${cleanBase}${apiVersion === "v2" ? "/api" : ""}/session/${encodeURIComponent(sessionID)}/inbox`;
    let queued: boolean | undefined;
    try {
      const listed = await rawFetch(new Request(inbox, { headers: authHeaders, signal: AbortSignal.timeout(deleteRequestMs) }));
      if (listed.ok) {
        const body: unknown = await listed.json().catch(() => undefined);
        const items = Array.isArray(body)
          ? body
          : Array.isArray((body as { data?: unknown } | undefined)?.data)
            ? (body as { data: unknown[] }).data
            : undefined;
        if (items) queued = items.some((item) => inboxIdOf(item) === inboxID);
      }
    } catch {
      // Reading the inbox is a way to be sure, not a precondition: the
      // delete below still runs and still fails loudly when it cannot.
    }
    if (queued === false) throw new InboxGoneError();
    const res = await rawFetch(
      new Request(`${inbox}/${encodeURIComponent(inboxID)}`, {
        method: "DELETE",
        headers: authHeaders,
        signal: AbortSignal.timeout(deleteRequestMs),
      }),
    );
    if (!res.ok) {
      const text = (await res.text()).trim();
      if (res.status === 404) throw new Error("this server cannot withdraw a queued message");
      throw new Error(text && text.length <= 300 ? text : `withdrawing the queued message failed (${res.status})`);
    }
    if (queued !== true) return;
    deps.handleEvent({
      id: `inbox-cancel:${sessionID}:${inboxID}`,
      type: "message.removed",
      properties: { sessionID, messageID: inboxID },
    } as Event);
  }

  return { sendPromptOnce, command, shell, cancelInbox };
}
