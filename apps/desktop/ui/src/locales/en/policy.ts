/**
 * Policy editor. The effect names are words in the interface and wire values on
 * the way out: the option text is translated, `value=` stays allow / deny / ask.
 * The condition operators (glob / regex / equals) and `when` belong to the
 * backend DSL and are identical in both languages.
 */
export default {
  "policy.hint": "Custom rules take precedence. Permission policies do not provide sandbox isolation.",
  "policy.loading": "Loading permission policy…",

  "policy.default.label": "When no rule matches",
  "policy.posture.ask": "Ask each time",
  "policy.posture.allow": "Allow",
  "policy.posture.deny": "Deny",
  "policy.posture.ask.hint": "Ask before each tool call.",
  "policy.posture.allow.hint": "Allow calls by default, including commands that cannot be parsed. Some tools still require approval unless explicitly allowed.",
  "policy.posture.deny.hint": "Deny calls. Sessions cannot override this setting.",

  "policy.rules.title": "Custom rules",
  "policy.rules.count.one": "{n} rule",
  "policy.rules.count.other": "{n} rules",
  "policy.rules.emptyTitle": "No custom rules",
  "policy.rules.empty": "Add a rule to allow, deny, or request approval for specific tool calls.",

  "policy.field.ruleId": "Rule ID",
  "policy.field.tool": "Tool",
  "policy.field.toolHint": "bash, * or edit*",
  "policy.field.reason": "Reason",
  "policy.field.reasonPlaceholder": "Reason shown to the agent (optional)",
  "policy.rule.effect.allow": "Allow",
  "policy.rule.effect.deny": "Deny",
  "policy.rule.effect.ask": "Ask",

  "policy.conditions.title": "Conditions",
  "policy.conditions.hint": "All conditions must match",
  "policy.conditions.add": "Add condition",

  "policy.action.remove": "Remove",
  "policy.action.clear": "Clear rules",
  "policy.action.clearing": "Clearing…",
  "policy.action.save": "Save policy",
  "policy.action.saving": "Saving…",
  "policy.action.addRule": "Add rule",

  "policy.test.title": "Verify rules",
  "policy.test.tool": "Tool",
  "policy.test.input": "Input (JSON)",
  "policy.test.hint": "Test the current draft with a simulated call. The tool will not run.",
  "policy.test.run": "Run test",
  "policy.test.via": " via ",

  "policy.advanced.title": "Advanced",
  "policy.advanced.hint": "Configuration file and destructive actions",
  "policy.file.title": "Configuration file",
  "policy.file.hint": "For manual editing and troubleshooting.",
  "policy.file.copy": "Copy path",
  "policy.file.copied": "Copied",
  "policy.danger.title": "Reset permission policy",
  "policy.danger.hint": "Remove every custom rule and restore asking each time.",
  "policy.clear.title": "Clear every rule?",
  "policy.clear.description": "All custom rules will be deleted and the default will reset to “Ask each time”. This cannot be undone.",
  "policy.dirty": "You have unsaved changes",

  "policy.notice.saved": "Policy saved and applied to active connections.",
  "policy.notice.cleared": "Rules cleared. The default is now “Ask each time”.",
  "policy.err.invalidJson": "Input is not valid JSON",
} as const;
