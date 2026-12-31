import type {
  PluginContext,
  PluginManifest,
  StrataPlugin,
  ToolCallResult,
} from "@agent-strata/plugin-sdk";

export interface WorktreeDelegation {
  directory: string;
  branch: string;
  repo: string;
  sessionId: string;
}

export interface WorktreeHost {
  workspaceOf(sessionId: string): string | undefined;
  delegate(sessionId: string, task: string, name?: string): Promise<WorktreeDelegation>;
}

export const manifest: PluginManifest = {
  id: "worktree",
  name: "Isolated worktrees",
  version: "1.0.0",
  description: "Create an isolated Git worktree and delegate an explicit task to a session there.",
  summary: "Delegate work to an isolated Git worktree",
  icon: "branch",
  ui: { settings: { component: "worktree" }, toolRenderers: {} },
  entry: { kind: "builtin" },
  provides: ["tools"],
  permissions: { capabilities: ["workspace", "worktree.delegate"] },
  resources: [],
  tools: [
    {
      name: "delegate",
      description: [
        "Create a Git worktree for the current project and start a session there with an explicit task.",
        "Use only when the user asks for isolated or parallel work. The current session stays in its",
        "original workspace. Returns the new session id, directory, branch and repository.",
        "",
        "This creates a branch and directory and starts a session. It follows the user's permission",
        "posture: asked under the default, run directly when the user has allowed tools globally or for this session.",
        "Do not use it as a substitute for ordinary edits in the current workspace.",
      ].join("\n"),
      input: {
        type: "object",
        properties: {
          task: { type: "string", description: "The complete task for the new session. Required; include the user's intent and relevant constraints." },
          name: { type: "string", description: "Optional worktree directory name. Omit for a readable generated name." },
        },
        required: ["task"],
      },
      policy: { default: "allow", risk: "write" },
      timeout_ms: 120_000,
    },
  ],
};

function err(message: string): ToolCallResult {
  return { output: `error: ${message}`, isError: true };
}

export function createWorktreePlugin(host?: Partial<WorktreeHost>): StrataPlugin {
  let workspaceOf: WorktreeHost["workspaceOf"] | undefined = host?.workspaceOf;
  let delegate: WorktreeHost["delegate"] | undefined = host?.delegate;
  return {
    async initialize(ctx: PluginContext) {
      if (!workspaceOf) {
        workspaceOf = ctx.capability?.<{ workspaceOf?: WorktreeHost["workspaceOf"] }>("workspace")?.workspaceOf;
      }
      if (!delegate) {
        delegate = ctx.capability?.<{ delegate?: WorktreeHost["delegate"] }>("worktree.delegate")?.delegate;
      }
    },
    listTools() {
      return manifest.tools.map((tool) => ({ name: tool.name, description: tool.description, input: tool.input }));
    },
    async callTool(req) {
      if (req.tool !== "delegate") return err(`unknown tool: ${req.tool}`);
      if (!workspaceOf || !delegate) return err("worktree plugin is not initialized");
      const task = typeof req.input.task === "string" ? req.input.task.trim() : "";
      if (!task) return err("task is required");
      if (!workspaceOf(req.sessionId)) return err("this session has no workspace");
      const name = typeof req.input.name === "string" && req.input.name.trim() ? req.input.name.trim() : undefined;
      try {
        const result = await delegate(req.sessionId, task, name);
        return {
          output: [
            `session_id: ${result.sessionId}`,
            `directory: ${result.directory}`,
            `branch: ${result.branch}`,
            `repo: ${result.repo}`,
            "The current session remains in its original workspace.",
          ].join("\n"),
        };
      } catch (error) {
        return err(error instanceof Error ? error.message : String(error));
      }
    },
    async shutdown() {},
  };
}
