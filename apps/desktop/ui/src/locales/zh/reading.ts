/** 读会话这一屏的所有文案：思考块、工具调用卡、载荷框和 JSON 树。 */
export default {
  // 工具动词。翻译的是"显示用的那个词"，不是工具本身的名字——未知工具
  // 走的是 `call.tool` 首字母大写回显，那条路径不经过这里。Bash/Read/Write
  // 这类词在中文界面里仍然是读者天天敲的术语，硬译反而更难认。
  "tool.verb.bash": "Bash",
  "tool.verb.code": "脚本",
  "tool.subcalls": "调用",
  "tool.verb.read": "Read",
  "tool.verb.write": "Write",
  "tool.verb.edit": "Edit",
  "tool.verb.glob": "Glob",
  "tool.verb.search": "Search",
  "tool.verb.fetch": "Fetch",
  "tool.verb.plan": "计划",
  "tool.verb.task": "子会话",
  "tool.verb.question": "提问",
  "tool.terminal.noOutput": "没有新输出",

  "tool.search.in": "在 {path} 中",
  "plan.items.one": "{n} 项",
  "plan.items.other": "{n} 项",

  // 耗时是单位，两种语言必须一模一样：`840ms`、`1.5s`、`12s`、`2m 05s`。
  "latency.ms": "{n}ms",
  "latency.s.tenth": "{n}s",
  "latency.s": "{n}s",
  "latency.m": "{m}m {s}s",
  "latency.h": "{h}h {m}m",

  "status.running": "运行中",
  "status.failed": "失败",
  "status.stopped": "已停止",
  "status.unfinished": "未完成",

  "tool.status.denied": "已拒绝",
  "tool.status.needs_permission": "需要授权",
  "tool.copyOutput": "复制输出",
  "tool.copyCommand": "复制命令",
  "tool.output.hide": "隐藏输出",
  "tool.output.show": "显示输出",

  // 授权这句话按语言拼：英文是 `Denied by you`（动词在前，中间还要一个
  // 空格），中文是 `你已拒绝`（人在前，动词紧贴，中间不能有空格）。语序不
  // 通用，所以 `permission.by` 是个有两个槽位的框架，两种语言各自决定怎么
  // 排；动词和人名先分别查出来，再一起填进去。`permission.reason` 来自
  // 后端，原样透传，不翻译。
  "permission.pending": "等待授权",
  "permission.denied": "已拒绝",
  "permission.allowed": "已允许",
  "permission.reason.default": "默认策略",
  "permission.by": "{actor}{verb}",
  "permission.with_reason": "{verb} — {reason}",
  "permission.actor.you": "你",
  "permission.actor.policy": "策略",
  "permission.actor.session": "本会话",

  "transcript.thinking": "思考中",
  "transcript.thought": "思考",
  "transcript.thoughtRun.one": "{n} 段思考",
  "transcript.thoughtRun.other": "{n} 段思考",
  "transcript.stopped": "已停止生成",
  "transcript.image": "图片",
  "transcript.image.view": "查看大图",
  "transcript.image.copy": "复制图片",
  "transcript.image.save": "保存图片…",
  "transcript.image.saved": "已保存到 {path}",
  "transcript.image.close": "关闭",
  "transcript.toolRun.one": "调用工具 {n} 次",
  "transcript.toolRun.other": "调用工具 {n} 次",
  "transcript.toolRun.read.one": "读取 {n} 个文件",
  "transcript.toolRun.read.other": "读取 {n} 个文件",
  "transcript.toolRun.edit.one": "编辑 {n} 个文件",
  "transcript.toolRun.edit.other": "编辑 {n} 个文件",
  "transcript.toolRun.search.one": "搜索 {n} 次",
  "transcript.toolRun.search.other": "搜索 {n} 次",
  "transcript.toolRun.shell.one": "执行 {n} 条命令",
  "transcript.toolRun.shell.other": "执行 {n} 条命令",
  "transcript.toolRun.more.one": "另有 {n} 次调用",
  "transcript.toolRun.more.other": "另有 {n} 次调用",

  "payload.copy": "复制",
  "payload.copied": "已复制",
  "payload.empty": "无",

  // 消息里代码块上的那个小按钮。它有自己的两个词，不复用 payload 的：那组词
  // 说的是工具的输入输出，这组说的是模型写下的代码，两边将来要改也能分开改。
  "code.copy": "复制",
  "code.copied": "已复制",

  "json.tree.collapse": "折叠",
  "json.tree.expand": "展开",

  // 折叠后的容器摘要。它是在描述数据而不是界面，所以两种语言逐字节相同，
  // 免得读起来不像 JSON 了。
  "json.summary.array": "[{n}]",
  "json.summary.object": "{{shown}}",
  "json.summary.object.truncated": "{{shown}, …}",
  "json.summary.object.empty": "{}",

  // mermaid 画不出来时的说明。句子本身已经说了"这是一段源码"，所以后面接的
  // 是引擎给的原因，不再重复"渲染失败"——读者要的是为什么，不是发生了什么。
  "diagram.failed": "无法渲染 Mermaid 图表，已显示源码。",

  // 运行状态行。转录不动的时候，这一行说 agent 在干什么——每个词都对应一件
  // 已经收到的事实，没有一件是猜的；连"不知道"也有自己的词，因为那才是这一行
  // 存在的理由。
  // 运行状态栏。每个词都对应已收到的事实；时间长短只驱动计时，从不把正常慢任务染成警示色。
  "run.phase.idle": "空闲",
  "run.phase.offline": "连接已断开，正在重连…",
  "run.phase.needsAuth": "等待你的授权",
  "run.phase.needsReply": "等待你的回答",
  "run.phase.retry": "第 {n} 次重试中",
  "run.phase.retrying": "重试中",
  "run.phase.compacting": "正在压缩上下文",
  "run.phase.tool": "正在运行 {tool}",
  "run.phase.streaming": "正在生成",
  "run.phase.thinking": "思考中",
  "run.phase.working": "正在处理…",
  "run.phase.awaiting": "等待模型响应…",

  "run.bar.running": "运行中",
  "run.bar.linkDown": "链路中断",
  "run.bar.reconnecting": "连接重连中…",
  "run.bar.quietFor": "无新输出 {time}",
  "run.bar.quietMinutes": "已 {n} 分钟无新输出",
  "run.bar.tipStage": "当前阶段",
  "run.bar.tipRunTime": "本次运行",
  "run.bar.tipLink": "连接心跳",
  "run.bar.heartbeatAgo": "{ago} 前收到",
  "run.bar.notYet": "尚未收到",
  "run.bar.jumpShort": "去处理",
} as const;
