import { describe, expect, test } from "bun:test";
import { allowTool, autoAccept, type Decision, type Policy } from "@agent-strata/policy";
import type { ToolEntry } from "@agent-strata/plugin-sdk";
import { manifest as sessionsManifest } from "@agent-strata/plugin-sessions";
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

  test("sessions_* writes: an exact allow for a read does not reach them, a wildcard or plugin rule does", () => {
    const entry = (name: string): ToolEntry => {
      const declared = sessionsManifest.tools.find((t) => t.name === name)!;
      return tool({ plugin_id: "sessions", tool: name, name: `sessions_${name}`, policy: declared.policy });
    };
    // what "always allow" on a sessions_list card writes
    const remembered = allowTool(policy("ask"), "sessions_list");
    expect(judgeToolCall(remembered, entry("list"), {}).decision).toBe("allow");
    expect(judgeToolCall(remembered, entry("create"), {}).decision).toBe("ask");
    expect(judgeToolCall(remembered, entry("send"), {}).decision).toBe("ask");
    expect(judgeToolCall(autoAccept(remembered), entry("create"), {}).decision).toBe("ask");
    // a rule the reader wrote for the whole plugin is the reader's intent
    const wildcard = policy("ask", [{ id: "all-sessions", effect: "allow", tool: "sessions_*" }]);
    expect(judgeToolCall(wildcard, entry("create"), {})).toMatchObject({ decision: "allow", rule_id: "all-sessions" });
    const byPlugin = policy("ask", [{ id: "plugin", effect: "allow", tool: "*", plugin_id: "sessions" }]);
    expect(judgeToolCall(byPlugin, entry("send"), {})).toMatchObject({ decision: "allow", rule_id: "plugin" });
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
});
