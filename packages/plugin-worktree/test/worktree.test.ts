import { describe, expect, test } from "bun:test";
import type { PluginContext, ToolCallRequest } from "@agent-strata/plugin-sdk";
import { createWorktreePlugin, manifest, type WorktreeHost } from "../src/index";

const ctx = {
  pluginId: "worktree",
  resolveSession: (id: string) => id,
  dataDir: "/tmp",
  config: {},
  logger: { debug() {}, info() {}, warn() {}, error() {} },
  emit: async () => {},
} as unknown as PluginContext;

function request(input: Record<string, unknown>): ToolCallRequest {
  return { tool: "delegate", sessionId: "opencode:caller", input, signal: new AbortController().signal };
}

describe("worktree_delegate", () => {
  test("follows the reader's posture for creating a worktree and explains the delegation boundary", () => {
    const tool = manifest.tools[0]!;
    expect(tool.policy?.default).toBe("allow");
    expect(tool.description).toContain("user asks for isolated or parallel work");
    expect(tool.description).toContain("current session stays");
    expect(manifest.id).toBe("worktree");
  });

  test("delegates the complete task and returns the new session and paths", async () => {
    let seen: { sessionId: string; task: string; name?: string } | undefined;
    const host: WorktreeHost = {
      workspaceOf: () => "/repo",
      delegate: async (sessionId, task, name) => {
        seen = { sessionId, task, name };
        return { sessionId: "opencode:child", directory: "/worktrees/ember-otter", branch: "strata/ember-otter", repo: "/repo" };
      },
    };
    const plugin = createWorktreePlugin(host);
    await plugin.initialize(ctx);
    const result = await plugin.callTool(request({ task: "Implement the isolated feature", name: "feature-x" }));
    expect(result.isError).toBeUndefined();
    expect(seen).toEqual({ sessionId: "opencode:caller", task: "Implement the isolated feature", name: "feature-x" });
    expect(result.output).toContain("session_id: opencode:child");
    expect(result.output).toContain("directory: /worktrees/ember-otter");
    expect(result.output).toContain("current session remains");
  });

  test("refuses an empty task or a session without a workspace before acting", async () => {
    let calls = 0;
    const plugin = createWorktreePlugin({
      workspaceOf: () => undefined,
      delegate: async () => {
        calls++;
        throw new Error("must not act");
      },
    });
    await plugin.initialize(ctx);
    expect((await plugin.callTool(request({ task: "  " }))).output).toContain("task is required");
    expect((await plugin.callTool(request({ task: "do work" }))).output).toContain("no workspace");
    expect(calls).toBe(0);
  });
});
