/**
 * 策略编辑器。效果名既是界面词也是传给后端的取值：界面上要翻译，`value=` 里仍是
 * allow / deny / ask。条件运算符（glob / regex / equals）和 when 是后端 DSL 的
 * 字面词，两种语言下都保持原样。
 */
export default {
  "policy.hint": "自定义规则优先。权限策略不能替代沙箱隔离。",
  "policy.loading": "正在读取权限策略…",

  "policy.default.label": "未匹配规则时",
  "policy.posture.ask": "逐项确认",
  "policy.posture.allow": "默认允许",
  "policy.posture.deny": "默认拒绝",
  "policy.posture.ask.hint": "每次调用工具前请求确认。",
  "policy.posture.allow.hint": "默认允许调用，包括无法解析的命令。部分工具仍需确认，除非已为其设置允许规则。",
  "policy.posture.deny.hint": "拒绝调用。会话无法临时更改此设置。",

  "policy.rules.title": "自定义规则",
  "policy.rules.count.one": "{n} 条规则",
  "policy.rules.count.other": "{n} 条规则",
  "policy.rules.emptyTitle": "暂无自定义规则",
  "policy.rules.empty": "添加规则可为特定工具设置允许、拒绝或询问。",

  "policy.field.ruleId": "规则 ID",
  "policy.field.tool": "工具",
  "policy.field.toolHint": "bash、* 或 edit*",
  "policy.field.reason": "原因",
  "policy.field.reasonPlaceholder": "向智能体说明原因（可选）",
  "policy.rule.effect.allow": "允许",
  "policy.rule.effect.deny": "拒绝",
  "policy.rule.effect.ask": "询问",

  "policy.conditions.title": "条件",
  "policy.conditions.hint": "需满足全部条件",
  "policy.conditions.add": "添加条件",

  "policy.action.remove": "移除",
  "policy.action.clear": "清空规则",
  "policy.action.clearing": "正在清空…",
  "policy.action.save": "保存策略",
  "policy.action.saving": "正在保存…",
  "policy.action.addRule": "添加规则",

  "policy.test.title": "验证规则",
  "policy.test.tool": "工具",
  "policy.test.input": "输入（JSON）",
  "policy.test.hint": "模拟工具调用以验证当前规则草稿，不会执行工具。",
  "policy.test.run": "运行验证",
  "policy.test.via": "来自规则 ",

  "policy.advanced.title": "高级设置",
  "policy.advanced.hint": "配置文件与危险操作",
  "policy.file.title": "配置文件",
  "policy.file.hint": "用于手动编辑或排查问题。",
  "policy.file.copy": "复制路径",
  "policy.file.copied": "已复制",
  "policy.danger.title": "重置权限策略",
  "policy.danger.hint": "删除全部自定义规则，并恢复为逐项确认。",
  "policy.clear.title": "清空全部规则？",
  "policy.clear.description": "所有自定义规则将被删除，默认策略将恢复为「逐项确认」。此操作无法撤销。",
  "policy.dirty": "有未保存的更改",

  "policy.notice.saved": "策略已保存，当前连接立即生效。",
  "policy.notice.cleared": "规则已清空，已恢复为「逐项确认」。",
  "policy.err.invalidJson": "输入不是有效的 JSON",
} as const;
