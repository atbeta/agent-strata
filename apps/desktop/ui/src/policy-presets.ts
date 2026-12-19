import type { PolicyRule } from "./api";
import type { MessageKey } from "./locales/zh";

export interface PolicyPreset {
  id: string;
  titleKey: MessageKey;
  descKey: MessageKey;
  rule: PolicyRule;
}

/**
 * Curated guardrails and common allow-rules that match the policy engine's
 * shell-segment and filePath conventions. Adding a preset inserts a regular
 * PolicyRule that the reader can further edit or remove.
 */
export const POLICY_PRESETS: readonly PolicyPreset[] = [
  {
    id: "preset:deny-rm-rf",
    titleKey: "policy.preset.denyRmRf.title",
    descKey: "policy.preset.denyRmRf.desc",
    rule: {
      id: "preset:deny-rm-rf",
      effect: "deny",
      tool: "bash",
      reason: "Block forced recursive deletion (rm -rf)",
      when: {
        command: { matches: "(^|\\s)rm\\s+.*(-[^\\s]*r[^\\s]*f|-[^\\s]*f[^\\s]*r)" },
      },
    },
  },
  {
    id: "preset:deny-git-force-push",
    titleKey: "policy.preset.denyForcePush.title",
    descKey: "policy.preset.denyForcePush.desc",
    rule: {
      id: "preset:deny-git-force-push",
      effect: "deny",
      tool: "bash",
      reason: "Block force-pushing Git history",
      when: {
        command: { matches: "^git\\s+push\\b.*(\\s-f\\b|--force\\b|--force-with-lease\\b)" },
      },
    },
  },
  {
    id: "preset:ask-git-destructive",
    titleKey: "policy.preset.askGitDestructive.title",
    descKey: "policy.preset.askGitDestructive.desc",
    rule: {
      id: "preset:ask-git-destructive",
      effect: "ask",
      tool: "bash",
      reason: "Confirm before discarding uncommitted Git changes",
      when: {
        command: { matches: "^git\\s+(reset\\s+--hard|clean\\s+-[^\\s]*f|checkout\\s+--\\s)" },
      },
    },
  },
  {
    id: "preset:ask-env-edit",
    titleKey: "policy.preset.askEnvEdit.title",
    descKey: "policy.preset.askEnvEdit.desc",
    rule: {
      id: "preset:ask-env-edit",
      effect: "ask",
      tool: "edit*",
      reason: "Confirm before modifying .env files",
      when: {
        filePath: { matches: "(^|/)\\.env(\\..+)?$" },
      },
    },
  },
  {
    id: "preset:allow-git-read",
    titleKey: "policy.preset.allowGitRead.title",
    descKey: "policy.preset.allowGitRead.desc",
    rule: {
      id: "preset:allow-git-read",
      effect: "allow",
      tool: "bash",
      reason: "Allow read-only Git inspection commands",
      when: {
        command: { matches: "^git\\s+(status|diff|log|branch|show|rev-parse)\\b" },
      },
    },
  },
  {
    id: "preset:allow-tests",
    titleKey: "policy.preset.allowTests.title",
    descKey: "policy.preset.allowTests.desc",
    rule: {
      id: "preset:allow-tests",
      effect: "allow",
      tool: "bash",
      reason: "Allow running tests, linters, and typechecks",
      when: {
        command: { matches: "^(bun|pnpm|npm|yarn|cargo|pytest|go)\\s+(test|check|run\\s+(test|typecheck|lint))\\b" },
      },
    },
  },
];

/** Generate a non-colliding default ID for a newly added custom rule. */
export function nextRuleId(existingIds: readonly string[]): string {
  const taken = new Set(existingIds.map((id) => id.trim()));
  for (let i = 1; i < 10_000; i++) {
    const candidate = `rule-${i}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `rule-${Date.now()}`;
}
