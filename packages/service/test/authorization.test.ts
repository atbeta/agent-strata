import { describe, expect, test } from "bun:test";
import { allowTool, autoAccept, type Decision, type Policy } from "@agent-strata/policy";
import type { ToolEntry } from "@agent-strata/plugin-sdk";
import { manifest as sessionsManifest } from "@agent-strata/plugin-sessions";
import { manifest as worktreeManifest } from "@agent-strata/plugin-worktree";
import { createAuthorizer, judgeToolCall } from "../src/authorization";

const policy = (defaultDecision: Policy["default"] = "ask", rules: Policy["rules"] = []): Policy => ({
  version: 1,
  default: defaultDecision,
  rules,
});

const tool = (overrides: Partial<ToolEntry> = {}): ToolEntry => ({
  plugin_id: "echo",
  tool: "say",
  name: "echo_say",
  description: "say something",
  input: { type: "object" },
  ...overrides,
});

describe("tool authorization", () => {
  test("asks without a policy and applies the manifest floor", () => {
    expect(judgeToolCall(undefined, tool(), {})).toEqual({ decision: "ask", reason: "no policy" });
    expect(judgeToolCall(policy("allow"), tool({ policy: { default: "ask" } }), {})).toMatchObject({
      decision: "ask",
      reason: 'plugin requires at least "ask"',
    });
  });

  test("an allow floor follows the posture, and ask floors do not", () => {
    const write = tool({ name: "schedule_create", policy: { default: "allow" } });
    expect(judgeToolCall(policy("ask"), write, {}).decision).toBe("ask");
    expect(judgeToolCall(policy("allow"), write, {}).decision).toBe("allow");
    expect(judgeToolCall(autoAccept(policy("ask")), write, {}).decision).toBe("allow");
    const risky = tool({ name: "echo_risky", policy: { default: "ask" } });
    expect(judgeToolCall(policy("allow"), risky, {}).decision).toBe("ask");
  });

  test("auto does not lift a manifest floor, but an explicit allow does", () => {
    const risky = tool({ policy: { default: "ask" } });
    expect(judgeToolCall(autoAccept(policy()), risky, {}).decision).toBe("ask");
    const allowed = policy("ask", [{ id: "allow-echo", effect: "allow", tool: "echo_say" }]);
    expect(judgeToolCall(autoAccept(allowed), risky, {})).toMatchObject({
      decision: "allow",
      rule_id: "allow-echo",
    });
  });

  test("sessions_* writes follow the reader's posture: ask asks, allow and auto allow, deny denies", () => {
    const entry = (name: string): ToolEntry => {
      const declared = sessionsManifest.tools.find((t) => t.name === name)!;
      return tool({ plugin_id: "sessions", tool: name, name: `sessions_${name}`, policy: declared.policy });
    };
    for (const name of ["create", "send"]) {
      expect(judgeToolCall(policy("ask"), entry(name), {}).decision).toBe("ask");
      expect(judgeToolCall(policy("allow"), entry(name), {}).decision).toBe("allow");
      expect(judgeToolCall(autoAccept(policy("ask")), entry(name), {}).decision).toBe("allow");
      expect(judgeToolCall(policy("deny"), entry(name), {}).decision).toBe("deny");
    }
    // "always allow" on a sessions_list card covers that tool only
    const remembered = allowTool(policy("ask"), "sessions_list");
    expect(judgeToolCall(remembered, entry("list"), {}).decision).toBe("allow");
    expect(judgeToolCall(remembered, entry("create"), {}).decision).toBe("ask");
    // an explicit deny still wins over a global allow
    const denied = policy("allow", [{ id: "no-send", effect: "deny", tool: "sessions_send" }]);
    expect(judgeToolCall(denied, entry("send"), {})).toMatchObject({ decision: "deny", rule_id: "no-send" });
    const wildcard = policy("ask", [{ id: "all-sessions", effect: "allow", tool: "sessions_*" }]);
    expect(judgeToolCall(wildcard, entry("create"), {})).toMatchObject({ decision: "allow", rule_id: "all-sessions" });
  });

  test("worktree_delegate follows the reader's posture like the session writes", () => {
    const declared = worktreeManifest.tools.find((t) => t.name === "delegate")!;
    const entry = tool({ plugin_id: "worktree", tool: "delegate", name: "worktree_delegate", policy: declared.policy });
    expect(judgeToolCall(policy("ask"), entry, {}).decision).toBe("ask");
    expect(judgeToolCall(policy("allow"), entry, {}).decision).toBe("allow");
    expect(judgeToolCall(autoAccept(policy("ask")), entry, {}).decision).toBe("allow");
    expect(judgeToolCall(policy("deny"), entry, {}).decision).toBe("deny");
  });

  test("denies without asking and audits the verdict", async () => {
    const audits: Decision[] = [];
    let asks = 0;
    const authorize = createAuthorizer({
      policyFor: () => policy("deny"),
      askPermission: async () => {
        asks++;
        return "allow";
      },
      audit: (_session, _tool, verdict) => audits.push(verdict),
    });

    expect(await authorize("opencode:s1", tool(), {})).toEqual({
      allow: false,
      status: 403,
      error: "denied: default",
    });
    expect(asks).toBe(0);
    expect(audits).toHaveLength(1);
    expect(audits[0]?.decision).toBe("deny");
  });

  test("dynamic approval overrides an allow and attaches a private dispatch credential", async () => {
    const input: Record<string, unknown> = {};
    const audits: Decision[] = [];
    let asks = 0;
    let fresh: boolean | undefined;
    const authorize = createAuthorizer({
      policyFor: () => policy("allow"),
      approvalFor: async () => "ask",
      approved: async () => ({ __approval: "one-use" }),
      askPermission: async (_session, _tool, _input, options) => {
        asks++;
        fresh = options?.fresh;
        return "allow";
      },
      audit: (_session, _tool, verdict) => audits.push(verdict),
    });
    expect(await authorize("opencode:s1", tool(), input)).toEqual({ allow: true });
    expect(asks).toBe(1);
    expect(fresh).toBe(true);
    expect(input.__approval).toBe("one-use");
    expect(audits[0]?.decision).toBe("ask");
  });

  test("composite calls authorize every expanded step with its own policy and approval", async () => {
    const child = tool({ plugin_id: "browser", tool: "click_element", name: "browser_click_element", policy: { default: "allow" } });
    const childInput: Record<string, unknown> = { ref: "e1" };
    const asked: string[] = [];
    const authorize = createAuthorizer({
      policyFor: () => policy("allow"),
      approvalFor: async (_session, entry) => entry.name === child.name ? "ask" : undefined,
      approved: async (_session, entry) => entry.name === child.name ? { __approval: "child-ticket" } : undefined,
      nested: async (_session, entry) => entry.tool === "batch" ? [{ entry: child, input: childInput }] : [],
      askPermission: async (_session, name) => {
        asked.push(name);
        return "allow";
      },
    });
    const outer = tool({ plugin_id: "browser", tool: "batch", name: "browser_batch", policy: { default: "allow" } });
    expect(await authorize("opencode:s1", outer, {})).toEqual({ allow: true });
    expect(asked).toEqual(["browser_click_element"]);
    expect(childInput.__approval).toBe("child-ticket");
  });

  test("a nested deny stops the composite without asking for the denied step", async () => {
    const child = tool({ plugin_id: "browser", tool: "click_element", name: "browser_click_element" });
    let asks = 0;
    const authorize = createAuthorizer({
      policyFor: () => policy("allow", [{ id: "no-click", effect: "deny", tool: "browser_click_element" }]),
      nested: async (_session, entry) => entry.tool === "batch" ? [{ entry: child, input: {} }] : [],
      askPermission: async () => {
        asks++;
        return "allow";
      },
    });
    const outer = tool({ plugin_id: "browser", tool: "batch", name: "browser_batch", policy: { default: "allow" } });
    expect(await authorize("opencode:s1", outer, {})).toEqual({
      allow: false,
      status: 403,
      error: "denied: matched rule no-click",
    });
    expect(asks).toBe(0);
  });

  test("an ask resolves to the reader's decision", async () => {
    for (const [answer, allowed] of [["allow", true], ["deny", false]] as const) {
      const authorize = createAuthorizer({
        policyFor: () => undefined,
        askPermission: async () => answer,
      });
      const result = await authorize("opencode:s1", tool(), {});
      expect(result.allow).toBe(allowed);
      if (!allowed) expect(result).toEqual({ allow: false, status: 403, error: "permission denied" });
    }
  });

  test("beforeAsk short-circuits an ask without prompting or auditing, and never runs on deny", async () => {
    const audits: Decision[] = [];
    let asks = 0;
    let preflights = 0;
    const shortCircuit = { output: JSON.stringify({ error: "busy" }), isError: true };
    const authorizeAsk = createAuthorizer({
      policyFor: () => policy("ask"),
      askPermission: async () => {
        asks++;
        return "allow";
      },
      audit: (_session, _tool, verdict) => audits.push(verdict),
    });
    const res = await authorizeAsk("opencode:s1", tool(), {}, () => {
      preflights++;
      return shortCircuit;
    });
    expect(res).toEqual({ allow: true, result: shortCircuit });
    expect(preflights).toBe(1);
    expect(asks).toBe(0);
    expect(audits).toHaveLength(0);

    const authorizeDeny = createAuthorizer({
      policyFor: () => policy("deny"),
      askPermission: async () => "allow",
    });
    const denied = await authorizeDeny("opencode:s1", tool(), {}, () => {
      preflights++;
      return shortCircuit;
    });
    expect(denied).toEqual({ allow: false, status: 403, error: "denied: default" });
    expect(preflights).toBe(1);
  });
});
