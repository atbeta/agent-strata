import { evaluate, floorDecision, type Decision, type Policy } from "@agent-strata/policy";
import type { ToolCallResult, ToolEntry } from "@agent-strata/plugin-sdk";

export type AuthorizationResult =
  | { allow: true; result?: ToolCallResult }
  | { allow: false; status: number; error: string };

export function judgeToolCall(
  policy: Policy | undefined,
  tool: ToolEntry,
  input: Record<string, unknown>,
): Decision {
  const base: Decision = policy
    ? evaluate(policy, { tool: tool.name, input, plugin_id: tool.plugin_id })
    : { decision: "ask", reason: "no policy" };
  return floorDecision(base, tool.policy?.default);
}

export function createAuthorizer(deps: {
  policyFor(sessionId: string): Policy | undefined;
  askPermission(
    sessionId: string,
    tool: string,
    input: Record<string, unknown>,
    options?: { fresh?: boolean },
  ): Promise<"allow" | "deny">;
  approvalFor?(sessionId: string, tool: ToolEntry, input: Record<string, unknown>): Promise<"ask" | undefined>;
  approved?(sessionId: string, tool: ToolEntry, input: Record<string, unknown>): Promise<Record<string, unknown> | undefined>;
  nested?(
    sessionId: string,
    tool: ToolEntry,
    input: Record<string, unknown>,
  ): Promise<{ entry: ToolEntry; input: Record<string, unknown> }[]>;
  audit?(sessionId: string, tool: ToolEntry, verdict: Decision): void;
}) {
  const authorize = async (
    sessionId: string,
    tool: ToolEntry,
    input: Record<string, unknown>,
    beforeAsk?: () => ToolCallResult | undefined,
  ): Promise<AuthorizationResult> => {
    let verdict = judgeToolCall(deps.policyFor(sessionId), tool, input);
    let fresh = false;
    if (verdict.decision !== "deny" && (await deps.approvalFor?.(sessionId, tool, input)) === "ask") {
      fresh = true;
      verdict = { ...verdict, decision: "ask", reason: "plugin requires fresh approval" };
    }
    if (verdict.decision === "ask") {
      // A denied call never reaches the plugin. A terminal result never prompts, audits as asked, or dispatches.
      const result = beforeAsk?.();
      if (result) return { allow: true, result };
    }
    deps.audit?.(sessionId, tool, verdict);

    if (verdict.decision === "deny") {
      const why = verdict.reason ? `denied: ${verdict.reason}` : "denied by policy";
      return { allow: false, status: 403, error: why };
    }
    if (verdict.decision === "ask") {
      const decision = await deps.askPermission(sessionId, tool.name, input, fresh ? { fresh: true } : undefined);
      if (decision === "deny") return { allow: false, status: 403, error: "permission denied" };
      Object.assign(input, await deps.approved?.(sessionId, tool, input));
    }
    for (const step of (await deps.nested?.(sessionId, tool, input)) ?? []) {
      const allowed = await authorize(sessionId, step.entry, step.input);
      if (!allowed.allow) return allowed;
    }
    return { allow: true };
  };
  return authorize;
}
