import { connectAcpAgent, type OnAsk } from "@agent-strata/adapter-acp";
import type { PolicySource } from "@agent-strata/policy";
import { makeEvent, type EventInput } from "@agent-strata/schema";
import type { BackendDriver, BackendSink } from "./driver";

export async function connectAcpDriver(opts: {
  sink: BackendSink;
  command: string;
  args?: string[];
  cwd?: string;
  agentName: string;
  name?: string;
  policy?: PolicySource;
  onAsk?: OnAsk;
  /** A per-session MCP endpoint, if the service has plugin tools to hand out. */
  openMcp?: () => { name: string; url: string; headers?: Record<string, string>; bind(casfSessionId: string): void } | undefined;
}): Promise<BackendDriver> {
  const agent = await connectAcpAgent({
    command: opts.command,
    args: opts.args,
    cwd: opts.cwd,
    agentName: opts.agentName,
    sink: opts.sink,
    policy: opts.policy,
    onAsk: opts.onAsk,
    openMcp: opts.openMcp,
  });
  const prefix = `acp:${opts.agentName}:`;
  const endpoint = `acp://${[opts.command, ...(opts.args ?? [])].join(" ")}`;
  const status = (casfId: string, state: "busy" | "idle") =>
    opts.sink.append([
      makeEvent({
        session_id: casfId,
        source: { backend: "acp", agent: opts.agentName },
        type: "session.status",
        data: { state },
      } as EventInput),
    ]);
  // The prompt call returned long before the turn failed, so the session's
  // own record is the only place left to say it did.
  const failed = (casfId: string, error: unknown) => {
    // A JSON-RPC error says "Internal error" and keeps the agent's words in `data`.
    const details = (error as { data?: { details?: unknown } } | undefined)?.data?.details;
    const message =
      typeof details === "string" && details ? details : error instanceof Error ? error.message : String(error);
    opts.sink.append([
      makeEvent({
        session_id: casfId,
        source: { backend: "acp", agent: opts.agentName },
        type: "session.error",
        data: {
          error: {
            message,
            ...(error instanceof Error && error.name !== "Error" ? { name: error.name } : {}),
          },
        },
      } as EventInput),
    ]);
  };
  const unsupported = (what: string) => async (): Promise<never> => {
    throw new Error(`${what} is not supported over ACP`);
  };
  return {
    id: `${prefix}${endpoint}`,
    backend: "acp",
    agent: opts.agentName,
    baseUrl: endpoint,
    name: opts.name ?? opts.agentName,
    directory: opts.cwd,
    capabilities: { prompt: true, abort: true, models: false, agents: false, import: false, manage: false },
    stop: () => {
      void agent.close();
    },
    async createSession(sess) {
      const casfId = await agent.newSession(sess?.directory ?? opts.cwd ?? process.cwd());
      return { casfId, nativeId: casfId.slice(prefix.length) };
    },
    async prompt(nativeId, parts, promptOpts) {
      const text = parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("\n\n");
      const casfId = prefix + nativeId;
      if (!agent.recorder.sessionByCasf(casfId)) {
        throw new Error("this ACP session belongs to an earlier run of the agent and cannot be continued");
      }
      status(casfId, "busy");
      // ACP's prompt resolves when the turn ends; the HTTP call must not wait for that
      void agent
        .prompt(casfId, text, promptOpts?.messageId)
        .catch((e) => {
          console.error(`acp prompt ${casfId} failed: ${e}`);
          failed(casfId, e);
        })
        .finally(() => status(casfId, "idle"));
    },
    abort: (nativeId) => agent.cancel(prefix + nativeId),
    listModels: async () => [],
    listAgents: async () => [],
    listWorkspaces: async () => (opts.cwd ? [{ directory: opts.cwd }] : []),
    indexSessions: async () => [],
    sync: async () => 0,
    rebuild: unsupported("rebuild"),
    importSession: unsupported("import"),
    rename: unsupported("rename"),
    archive: unsupported("archive"),
    deleteSession: unsupported("delete"),
    nativeId: (casfId) => (casfId.startsWith(prefix) ? casfId.slice(prefix.length) : undefined),
  };
}
