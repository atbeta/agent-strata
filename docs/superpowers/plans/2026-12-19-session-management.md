# 会话管理：规划与实施

2026-12-19 · 规划已定稿，待实施 · 基于 `b3c60c10` 及当前工作区（`builtin.ts`、`service/src/index.ts` 等有未提交改动，实施前先落地或 rebase）

本文取代同名初稿。初稿的方向保留；这一版逐条对过代码，补上了遗漏的先例（schedule 插件、消息 ID 去重），修正了身份校验的结论，并拆成可以逐项执行的任务。

## 1. 目标

用户在会话 A 里说「另开一个会话分析长会话滚动卡顿，先别改代码，我留在这里继续讨论架构」。A 调用 `sessions_create`，用户在 A 里批准后，Strata 在同一工作区、同一后端连接上创建独立的根会话 B，投递任务，并在 A 里留下 B 的入口。界面焦点留在 A。

用户可以随时打开 B 直接说话。回到 A 说「看看性能分析有什么结论」，A 能找到自己创建的 B、查看状态、读取结果、在 B 空闲时追加一条消息。

**第一阶段验收：用户能接手 B，A 能找回 B。** 自动回报属于第三阶段。

## 2. 现状：能直接复用的部分

| 能力 | 位置 | 本计划怎么用 |
| --- | --- | --- |
| 只读的 `sessions` 内置插件（list / search / read，`scope` 设置） | [plugin-sessions/src/index.ts](../../../packages/plugin-sessions/src/index.ts) | 原地扩展，ID 与设置不变 |
| 新建会话并投递任务（`create` → `prompt`）、记录 `created_by`、在插件 `dataDir` 持久化、目标忙时跳过、带 signal 和超时 | [schedule engine.ts:278-298](../../../packages/plugin-schedule/src/engine.ts#L278-L298) | **最接近的先例**，持久化和忙碌判断照它做 |
| `sessionControl`：`connections` / `connectionOf` / `create` / `prompt` | [session-ops.ts:76-104](../../../packages/service/src/session-ops.ts#L76-L104)、[builtin.ts](../../../packages/service/src/plugins/builtin.ts) | 注入 sessions 插件；`prompt` 需要补 `messageId` |
| 分步失败时报告「已经做成了什么」 | [worktree-delegate.ts](../../../packages/service/src/worktree-delegate.ts) | 错误文案风格 |
| 消息 ID 去重：OpenCode 把 `messageId` 存为消息 ID，重发同一 ID 只落一次；该轮的 `turn_id` 就是这个 ID | [session-routes.ts:342-376](../../../packages/service/src/session-routes.ts#L342-L376)、[message-id.ts](../../../apps/desktop/ui/src/message-id.ts) | 投递去重和「是否已送达」核对 |
| 会话状态：`busy`、`pending_permissions`、`pending_questions`、`session_error`、`retry`、`compacting`、`archived`、`deleted` | [projector SessionView](../../../packages/projector/src/index.ts#L138-L181) | `sessions_status` 的数据来源 |
| 插件工具审批待处理（不在 view 里） | `permissionRequests.pendingToolAsk`，[service/src/index.ts:393](../../../packages/service/src/index.ts#L393) | 判断 B 是否在等审批 |
| 无人值守判断（目标运行中或定时触发） | [goal.ts:151](../../../packages/service/src/goal.ts#L151) `sessionAutonomous`，已作为 `isAutonomousSession` 注入内置插件 | 只允许用户在用的会话发起写操作 |
| 会话级插件资源（`scope: "session"`）和插件 SSE 事件 | [plugins/routes.ts:207](../../../packages/service/src/plugins/routes.ts#L207)、[plugin-panel.tsx:159](../../../apps/desktop/ui/src/plugin-panel.tsx#L159) | A / B 两侧显示关联会话 |
| 传输前缀在界面上剥掉（`[scheduled: …]`） | [transcript-format.ts:31-55](../../../apps/desktop/ui/src/transcript-format.ts#L31-L55) | B 首条消息的来源前缀 |
| `#/session/<编码后的 ID>` 路由 | [schedule-row.tsx:53](../../../apps/desktop/ui/src/schedule-row.tsx#L53) | 打开 B 的链接 |

### 已确认的限制

- **原生子会话只读**：带 `parent_session_id` 的会话在详情页只读（[session-detail.tsx:312](../../../apps/desktop/ui/src/session-detail.tsx#L312)），所以 A → B 关系不能借用这个字段。
- **ACP 不传标题**：`createSession` 只用 `directory`（[acp-driver.ts:53-56](../../../packages/service/src/acp-driver.ts#L53-L56)）。
- **ACP 的 `prompt` 发出就返回**：执行失败只写 console（[acp-driver.ts:57-69](../../../packages/service/src/acp-driver.ts#L57-L69)）；服务重启后，旧进程里的会话直接拒绝续用。
- **ACP 只记录工具种类，不记录工具名**：`tool` 取的是 ACP 的 `kind`（[adapter-acp/src/index.ts:166-190](../../../packages/adapter-acp/src/index.ts#L166-L190)）。界面不能靠工具名在 ACP 会话里识别 `sessions_create` 那一行。
- **MCP 路径每次调用生成随机 `callId`**（[mcp.ts:183](../../../packages/service/src/plugins/mcp.ts#L183)），重试没法按 callId 去重。OpenCode shim 会传 OpenCode 自己的 call ID（[strata-shim-v2.ts:213-224](../../../plugins/strata-shim-v2.ts#L213-L224)）。

## 3. 关键决策

### D1 · 沿用 `sessions` 插件，改显示名
显示名改为「会话管理 / Session Management」，ID、启用状态、`scope` 设置、三个读取工具都不变。写工具也加在这个插件里。

### D2 · A → B 关系单独保存
关系存在插件 `dataDir` 里，不写 `parent_session_id`。这条关系只表示「谁发起了创建」：不改变树形归属，不级联停止、归档或删除。B 在侧边栏和详情页里就是一个普通根会话。

### D3 · 身份与信任模型（修正初稿）
初稿要求「在 HTTP 路径上核验调用来源与会话的绑定，无法确认就拒绝写入」。对过代码后，这一条不作为前置条件：

- **MCP（ACP）**：会话身份来自每会话一张、不可猜的票据（[tickets.ts](../../../packages/service/src/plugins/tickets.ts)），本身可信。
- **HTTP（OpenCode shim）**：`session_id` 是 shim 从 OpenCode 的工具上下文里取的，不在模型可控的工具参数里，模型没法通过调用工具伪造来源。
- 只有拿到 API token 的进程才能绕过 shim 伪造 `session_id`；而这样的进程本来就能直接调 `POST /sessions` 和 `/sessions/:id/prompt`（[session-routes.ts:199-215](../../../packages/service/src/session-routes.ts#L199-L215)）。在插件路由上再加绑定校验，挡不住它。
- 真正的防线是**默认询问**：审批卡片出现在 A 的面板里（`authorize(sessionId=A)`），伪造的调用会在 A 里弹出用户没预料到的审批。

所以首版的信任级别和 `worktree_delegate`、schedule 一致，不新增前置任务。

### D4 · 写操作的边界

| 规则 | 判定方式 |
| --- | --- |
| 只能在 A 自己的工作区和连接上创建 | `workspaceOf(A)` 和 `connectionOf(A)` 必须都有值，否则拒绝，不回退到其他连接 |
| A 必须是用户在用的根会话 | `view(A).parent_session_id` 为空，且 `isAutonomousSession(A)` 为假 |
| 不允许递归创建 | A 在关系表里作为**目标**出现过（即 A 本身是插件创建的 B），就拒绝。用户接手 B 之后也不例外，规则不随交互变化 |
| 只能给 A 直接创建的 B 发消息 | 关系表里有 `source === A && target === B` |
| 发消息前重新核对 | B 未归档、未删除；`workspaceOf(B)` 等于记录里的工作区；`connectionOf(B)` 等于记录里的连接 |
| 目标不忙才发 | `busy`、待审批（含 `pendingToolAsk`）、待回答任一为真就拒绝，并返回具体状态。首版不排队，也不用 OpenCode 的 inbox |
| 数量上限 | 每个 A 同时最多 1 个进行中的创建；每个 A 累计最多 8 个未归档的 B（常量，见 §10） |
| 正文长度 | `prompt` / `message` 最多 20,000 字符 |
| 看不见和不存在一样 | 超出范围的目标和不存在的目标返回同一条错误 |

### D5 · 和 schedule 的权限差异：记录在案，本次不动
`schedule_create` 带 `session_id` 能往其他会话投递，带 `new_session` 能新开会话，比 D4 宽。本计划不收紧 schedule，只在 §9 记为后续事项。schedule 是有意的「定时」语义，单独评估。

### D6 · 投递去重和送达核对靠 `messageId`
- 插件在发送**之前**生成一个 OpenCode 格式的 `messageId`（`msg_` + 时间戳 + 随机串，格式同 [message-id.ts](../../../apps/desktop/ui/src/message-id.ts)，要能通过路由里的 `^msg_[A-Za-z0-9_-]{1,64}$`），先存盘，再经 `sessionControl.prompt(..., { messageId })` 发出。
- 结果不明（超时、崩溃）时，看 B 的 view 里有没有 `turn_id === messageId` 的轮次：有就是已送达，没有就保持 `unknown`。**禁止自动重发。**
- 同一个 A 同一个 `callId` 的重复调用直接复用上次结果（只对 OpenCode 有效，MCP 的 callId 是随机的）。
- ACP 会忽略 `messageId`，送达状态最多只能到 `submitted`。

### D7 · A 里的入口用会话级资源，不靠工具名
ACP 记录的是工具种类，不是工具名（§2），所以按工具名给 `sessions_create` 那一行加链接，只对 OpenCode 有效。首版改为：

- 插件声明会话级资源 `links`：读 A 时返回「A 创建的会话」，读 B 时返回「B 的创建者」。关系变化时插件发一个 `links.changed` 事件。
- 会话详情页头部加一条「关联会话」：A 里显示「已创建 N 个会话」并逐个链接到 B（带标题和状态点）；B 里显示「由 A 创建」并链接回 A。

工具行链接（仅 OpenCode）留作可选增强（任务 T9）。

### D8 · 策略升级不需要迁移
- **2026-12-19 修订**：写工具改为 `allow` 下限，与 terminal、memory、`dev_start` 一致——读者的全局「默认允许」和会话自动放行直接生效，默认策略为询问时照常询问，显式 deny 仍优先。原先的 `ask` 下限让全局默认允许也拦不住审批，等于脱离了统一权限管理。
- 审批里点「始终允许」会写入**确切工具名**的规则（[permission-requests.ts:290](../../../packages/service/src/permission-requests.ts#L290) `rememberAlways(ask.tool)`），不会覆盖新加的 `sessions_create` / `sessions_send`。
- 手写的 `sessions_*`、`*` 或 `plugin_id: sessions` 放行规则，会按 `floorDecision` 的显式优先规则覆盖默认的 `ask`（[policy/src/index.ts:578](../../../packages/policy/src/index.ts#L578)）。这视为用户本意，在更新说明里点明。
- 用测试锁住这两种行为（任务 T2）。

### D9 · B 收到的正文带来源前缀
格式为 `[from session: <A 的完整 ID>]\n\n<正文>`。这个前缀只供模型阅读；界面参照 `splitScheduledPrompt` 把它剥掉，换成一个链接回 A 的标签。来源的权威记录是关系表，不是正文里的前缀。这个前缀不以 `[scheduled:` 开头，所以 B 不会被 `sessionAutonomous` 误判成无人值守。

## 4. 工具契约

写工具和状态查询的返回值都是可解析的 JSON 文本，放在 `ToolCallResult.output` 里。出错时 `isError: true`，`output` 同样是 JSON：`{ "error": "<code>", "message": "<给人看的说明>", ...已知字段 }`。

| 工具 | 输入 | 默认策略 |
| --- | --- | --- |
| `sessions_list` | 原有参数，外加 `created_by?: "current"` | allow / read |
| `sessions_search`、`sessions_read` | 不变 | allow / read |
| `sessions_create` | `title?: string`、`prompt?: string` | **allow / write**（下限，跟随读者策略） |
| `sessions_send` | `session_id: string`、`message: string` | **allow / write**（下限，跟随读者策略） |
| `sessions_status` | `session_ids: string[]`（1–20 个） | allow / read |

### `sessions_create`

```json
{ "title": "长会话滚动性能", "prompt": "仅分析 WebKit 下长会话滚动卡顿。请给出复现步骤、证据和建议，先不要修改代码。" }
```

```json
{
  "session_id": "opencode:ses_example",
  "created": true,
  "delivery": "submitted",
  "message_id": "msg_0193f2c1a8b04Xk2…",
  "note": "B 在后台运行。用 sessions_status 查看进度，用 sessions_read 读取结果。"
}
```

`delivery` 的取值：`not_requested`（没有 prompt）、`submitted`、`failed`、`unknown`、`cancelled`（发送前 A 被中止）。

错误码：`no_workspace`、`no_connection`、`cannot_create`（连接不支持 prompt）、`not_root`、`autonomous`、`recursive`、`limit`、`too_long`、`create_failed`、`create_unknown`（后端可能已经建了会话，但不知道 ID），以及 `relation_failed`（B 已建好但关系没存上；带 `session_id`，不再投递）。

### `sessions_send`

返回 `{ "session_id", "delivery", "message_id" }`。

错误码：`not_found`（不存在、超出范围、不是 A 直接创建的，三者同码）、`busy` / `awaiting_permission` / `awaiting_answer`（附 `state`）、`archived`、`disconnected`、`moved`（工作区或连接与记录不符）、`too_long`、`send_failed`、`send_unknown`。

### `sessions_status`

每个会话返回一项：

```json
{
  "session_id": "opencode:ses_example",
  "title": "长会话滚动性能",
  "created_by_you": true,
  "connection": "connected",
  "activity": "idle",
  "waiting": [],
  "error": null,
  "last_delivery": { "message_id": "msg_…", "delivery": "submitted", "landed": true, "replied": true }
}
```

| 字段 | 取值和来源 |
| --- | --- |
| `connection` | `connected` / `disconnected` / `unknown`，看 `connectionOf` 和连接是否在线 |
| `activity` | `running` / `idle` / `retrying` / `compacting` / `unknown`，来自 view |
| `waiting` | `permission` / `question` / `tool_approval`，来自 `pending_permissions`、`pending_questions`、`pendingToolAsk` |
| `error` | `session_error` 的摘要 |
| `last_delivery.landed` | 只有带 `message_id` 的 OpenCode 投递才能判断 |
| `last_delivery.replied` | 落地的那一轮已有助手回复，且该轮不在进行中 |

看不见的 ID 返回 `{ "session_id", "error": "not_found" }`。工具说明里写明：空闲只代表此刻没在执行，任务完没完成要用 `sessions_read` 读那一轮。

### 工具说明要点（写进 manifest）
- 写工具只在用户明确要求「另开 / 继续一个独立会话」时使用；一次性的调查优先用后端的原生子会话；需要隔离文件改动用 `worktree_delegate`。
- B 只收到传给它的正文，看不到 A 的上下文，必要背景要写进 `prompt`。
- 沿用连接不保证沿用 A 的模型、Agent 或权限配置。
- 不接受目录、连接、模型或创建者参数。

## 5. 数据模型

文件：`<plugin dataDir>/links.json`。写法照 schedule 的 `SchedulesFile`：先写临时文件再原子替换，所有修改走一个串行的 `mutate`。

```ts
interface LinksFile {
  version: 1;
  links: Link[];
}

interface Link {
  id: string;                 // 本地记录 ID（uuid），先于 B 存在
  source: string;             // A 的完整会话 ID
  target?: string;            // B 的完整会话 ID，创建成功后写入
  connection_id: string;
  workspace: string;
  title?: string;             // 请求时的标题；ACP 不会真正用上
  call_id?: string;           // 有稳定 callId 时用于去重
  state: "creating" | "created" | "create_failed" | "create_unknown";
  created_at: string;
  error?: string;
  deliveries: Delivery[];
}

interface Delivery {
  message_id: string;
  call_id?: string;
  tool: "create" | "send";
  state: "sending" | "submitted" | "failed" | "unknown" | "cancelled";
  at: string;
  error?: string;
}
```

正文不存进关系表，它已经在 B 的会话记录里。

**服务重启后的恢复**（插件 `initialize` 时执行一次）：
- `state: "creating"` → `create_unknown`；
- `Delivery.state: "sending"` → 如果 B 的 view 里有 `turn_id === message_id` 就改为 `submitted`，否则改为 `unknown`。

## 6. 流程

```mermaid
sequenceDiagram
  participant A as 会话 A 的 Agent
  participant R as 工具路由与授权
  participant P as sessions 插件
  participant S as Service sessionControl
  participant B as 后端
  A->>R: sessions_create(title, prompt)
  R->>R: 默认 ask，在 A 中弹出审批
  R->>P: callTool(sessionId=A, callId)
  P->>P: 校验 D4，callId 去重
  P->>P: 写 Link(state=creating)
  P->>S: create(connection of A, workspace of A)
  S->>B: createSession
  B-->>S: B 的 ID
  S-->>P: sessionId=B
  P->>P: 写 target=B, state=created，发 links.changed
  P->>P: 生成 messageId，写 Delivery(sending)
  P->>S: prompt(B, 带前缀的正文, messageId)
  S->>B: prompt
  P->>P: Delivery 改为 submitted 或 failed
  P-->>A: 返回 JSON 结果
```

**中止**：
- `createSession` 返回之前 A 被中止：记为 `create_unknown`。
- 返回之后被中止：关系照样保存，跳过投递，记为 `cancelled`。
- 投递过程中被中止：记为 `unknown`，之后按 D6 的办法核对。

## 7. 故障处理

| 情况 | 行为 |
| --- | --- |
| A 没有工作区，或连接断开、不能创建 | 调后端之前就拒绝，不回退到其他连接 |
| 后端创建报错 | `create_failed`，不重试 |
| 创建超时或中止，结果不明 | `create_unknown`；不自动重建；提示用户到侧边栏确认 |
| B 已创建，关系保存失败 | 返回 B 的 ID 和 `relation_failed`，不再投递；用户可以直接打开 B |
| B 已创建，首条消息被明确拒绝 | 保留 B，`delivery: failed`；A 可以之后用 `sessions_send` 重试 |
| 投递超时，结果不明 | `unknown`；OpenCode 按 `messageId` 核对；不自动重发 |
| ACP 投递后后台执行失败 | 首版：`submitted`，失败经 `session_error` 在 `sessions_status` 里体现（依赖 T7） |
| ACP 会话属于旧进程 | `send_failed`，原样透传驱动给的说明 |
| B 正忙、等审批或等回答 | 返回具体状态，不排队，不抢占用户输入 |
| 同一 A、同一 callId 重复调用 | 返回第一次的结果，不再执行 |

## 8. 第一阶段实施任务

按顺序做；每项都要单独过检查。路径相对仓库根目录。

### T1 · `sessionControl.prompt` 支持 `messageId`
- `packages/service/src/session-ops.ts`：`prompt(sessionId, text, opts?: { signal?: AbortSignal; messageId?: string })`，`messageId` 透传给 `sendPrompt`。
- `packages/service/src/plugins/builtin.ts`：`sessionControl` 的类型里补上 `signal`（schedule 已经在传）和 `messageId`。
- 检查 `packages/plugin-schedule` 和 `worktree-delegate.ts` 里的同名接口，只加参数，行为不变。
- 测试：service 测试里用 fake driver 断言 `messageId` 和 `directory` 都到了 `driver.prompt`。

### T2 · Manifest 与策略
- `packages/plugin-sessions/src/index.ts`：
  - `name` / `description` / `summary` 改成会话管理；
  - 新增 `create`、`send`（`ask` / `write`）和 `status`（`allow` / `read`）；`list` 加 `created_by`；
  - `provides` 加 `resources`，声明 `resources: [{ key: "links", scope: "session", mime: "application/json" }]`；
  - 更新文件头注释和 `SessionsHost` 上「a plugin that reads sessions cannot create one」的说法。
- `packages/plugin-sessions/test/sessions.test.ts`：
  - 断言每个工具的 `policy`；
  - 断言原有三个读取工具的名字和输入 schema 不变；
  - 断言 `scope` 设置不变。
- `packages/policy` 或 service 测试：
  - 精确名规则 `sessions_list: allow` 不影响 `sessions_create`，结果仍是 `ask`；
  - `sessions_*: allow` 会放行 `sessions_create`（锁定 D8）。

### T3 · 关系存储 `links.ts`
- 新建 `packages/plugin-sessions/src/links.ts`：读写 §5 的文件，提供 `mutate`、按 source / target / callId 查询，以及 `recover(view)`。
- 新建 `packages/plugin-sessions/src/message-id.ts`：生成 OpenCode 格式的 ID，附格式测试。
- 新建 `packages/plugin-sessions/test/links.test.ts`：
  - 原子写入（中途失败不会留下半个文件）；
  - 重启恢复的两条规则；
  - 并发 `mutate` 串行执行；
  - 文件损坏时整份另存为 `.corrupt-<ts>`，以空表启动并写日志。

### T4 · Host 扩展与注入
- `SessionsHost` 增加以下字段（都是可选的，缺了就关闭写工具，返回 `unsupported`）：

  ```ts
  control?: {
    connectionOf(id: string): string | undefined;
    connectionOnline(connectionId: string): boolean;
    canPrompt(connectionId: string): boolean;
    create(opts: { connectionId: string; title?: string; directory: string }, signal?: AbortSignal): Promise<{ sessionId: string }>;
    prompt(id: string, text: string, opts: { signal?: AbortSignal; messageId: string }): Promise<void>;
  };
  isAutonomousSession?(id: string): boolean;
  pendingToolAsk?(id: string, view: SessionView): { request_id: string; tool: string } | undefined;
  ```

- `packages/service/src/plugins/builtin.ts`：sessions 插件的 `create` 改为传入 `control`（由 `options.sessionControl` 适配）、`isAutonomousSession`、`pendingToolAsk`。改注释，删掉「cannot create one」。
- `packages/service/src/index.ts`：确认 `builtinPlugins({...})` 已提供这几项（`isAutonomousSession`、`pendingToolAsk`、`sessionControl` 都已存在），只需要补 `connectionOnline` / `canPrompt` 的来源（`conns.get(id)` 和 `capabilities.prompt`）。
- 遵守包边界：插件只从 `@agent-strata/*` 导入类型。

### T5 · `sessions_create`
- 依次执行：
  1. D4 校验；
  2. callId 去重；
  3. 写 `creating`；
  4. `control.create`；
  5. 写 `created`，`emit({ type: "links.changed", data: { session_id: A } })`；
  6. 有 `prompt` 时写 `Delivery(sending)`，再 `control.prompt`；
  7. 更新 Delivery 状态；
  8. 返回 JSON。
- 进行中的创建用 `Map<sourceId, Promise>` 限制并发，进程内即可。
- 单元测试（fake host）：
  - 正常创建：有 prompt 和没有 prompt 两种；
  - 违反 D4 的每一条；
  - 同 callId 重复调用；
  - create 抛错；
  - create 挂起后被中止；
  - 关系保存失败（注入会失败的 mutate）；
  - prompt 抛错；
  - prompt 中途被中止；
  - B 收到的正文带前缀。

### T6 · `sessions_send`、`sessions_status`、`list.created_by`、`links` 资源
- `send`：校验关系和 D4 的「重新核对」「目标不忙」，然后和 T5 第 6–7 步一样发送。
- `status`：按 §4 组装；可读范围沿用 `readScope`；`landed` / `replied` 按 `message_id` 在 view 里找对应轮次。
- `list` 的 `created_by: "current"`：先从关系表取出 A 创建的目标 ID 集合，逐个 `view` 并按 `readScope` 过滤，**再分页**；不走 `host.list`。
- `readResource("links", A)`：返回 `{ created: [{ session_id, title, activity }], created_by?: { session_id, title } }`。
- 单元测试：
  - 发给自己、发给原生子会话、发给非直接创建的会话、发给已归档会话；
  - 目标忙、等审批、等回答；
  - 工作区或连接变了；
  - `status` 里混有看不见的 ID；
  - 分页边界。

### T7 · ACP 异步失败落盘（需要先确认做法）
- 目标：`acp-driver.ts` 里 `agent.prompt` 被 reject 时，除了写 console，还要往会话事件流里写一条 session error 事件，让 `view.session_error` 能读到。
- 先查清 `packages/adapter-acp` 的 recorder 有没有写错误事件的入口（`session.ended` 已带 `error`）。如果需要改 schema，单独评审。
- 这一项不阻塞 T5 / T6；没做完之前，ACP 的状态里不显示异步失败，在工具说明和更新说明里写清楚。

### T8 · 桌面端
- 文案：
  - `apps/desktop/ui/src/locales/{zh,en}/shell.ts`：`plugin.sessions.name` / `summary` / `description`；`scope.description` 改成「读取范围；写操作始终限定在当前工作区和连接」。
  - 同步更新 `plugin-display.test.ts`。
  - 判断设置放在哪一节时，按 label 和实际内容判断，不按 id（见 AGENTS.md）。
- 关联会话条：
  - 在 `session-detail.tsx` 头部读 `sessions` 插件的 `links` 资源，读法参照 `plugin-panel.tsx`；订阅插件事件刷新；插件被禁用时不渲染。
  - 链接用 `#/session/${encodeURIComponent(id)}`，不自动跳转。
- 来源前缀：
  - `transcript-format.ts` 新增 `splitRelayedPrompt`，正则 `^\[from session: ([^\]]+)\]\r?\n\r?\n`；`userMessageText` 同时剥掉两种前缀。
  - 在用户消息上渲染「来自 <A 的标题>」标签，链接回 A。
  - 加 `transcript-format.test.ts` 用例。
- 组件测试 `*.vtest.tsx`：
  - A 显示 B 的链接；
  - B 显示来源标签；
  - B 可以输入（不是只读）；
  - 原生子会话仍然只读。

### T9 · 可选：OpenCode 工具行链接
- 只在 `call.tool === "sessions_create"`、输出能解析成 JSON、`session_id` 是字符串时，在工具行里加「打开会话」链接。ACP 不做（§2）。
- 可以推迟到第二阶段，不影响验收。

### T10 · 文档与验证
- 更新 `docs/plugin-platform.md` 和 `docs/plugin-platform-status.md` 里关于 sessions 插件的描述（提交前 grep `Session memory` / `会话记忆`）。
- 跑 `bun run typecheck`、`bun run lint`、`bun run audit`、`bun test packages`、`bun run test:ui`。
- 手动场景：
  - **OpenCode**：走通 §1 的完整流程，包括在 B 里直接输入、在 A 里 status / read / send、拒绝审批、B 忙时 send、重启 dev 后在 A 里 `list created_by`。
  - **ACP**：创建、投递、`title` 被忽略、重启后 send 返回旧进程错误。
- `packages/service/**` 改动后要重启 `tauri dev`（AGENTS.md）。

## 9. 验收清单

- [ ] 原插件 ID、启用状态、读取范围和三个读取工具保持兼容（T2）。
- [ ] 从 A 能创建空会话或带任务的 B；A 保持前台；B 能独立打开和输入；A 能列出 B、查看状态、读取结果、追加消息（T5、T6、T8）。
- [ ] 覆盖：拒绝审批、跨工作区、同路径不同连接、递归创建、重复 callId、目标忙、部分失败、重启后查找；原生子会话仍只读（T5、T6、T8）。
- [ ] OpenCode 和 ACP 分别验证创建、投递和失败提示（T10）。
- [ ] 策略行为与 D8 一致（T2）。
- [ ] 四项检查和 UI 测试全部通过。

**后续事项（不在本计划内）**：
- 收紧或对齐 schedule 的跨会话写入边界（D5）；
- MCP 路径的稳定 callId。

## 10. 后续阶段

### 第二阶段 · 选择执行环境与交接上下文
- 增加 `sessions_connections`，按能力开放后端、模型和 Agent 的选择。
- 跨连接之前明确目标机器、目录映射和交接内容；不能假定两台机器上同名路径是同一个项目。
- 用 `sessions_fork` 复制选定的历史，用 `sessions_handoff` 发送摘要：从 [session-routes.ts](../../../packages/service/src/session-routes.ts) 的 fork / handoff 里提取共享操作，按驱动能力开放。
- 按需增加停止、重命名和归档；删除只保留在用户界面里。

### 第三阶段 · 任务回报
- 给 `create` / `send` 加可选参数 `notify_when_idle`。订阅绑定到具体的 `Delivery.message_id`：只有 B 里出现 `turn_id === message_id` 的轮次、并且这一轮结束之后，才算完成。这样可以避免把新会话刚建好时的空闲误报成完成。ACP 没有这个锚点，要另找判定方式。
- 审批等待、失败、断连分别提示。
- 首选给 A 发一次性通知；自动触发 A 新一轮推理需要单独授权并去重，避免会话之间互相唤醒。
- 验收：
  - 同一个空闲事件重复到达；
  - B 被用户接手后继续对话；
  - A 正忙；
  - 服务重启。
- 每次委派最多回报一次，只关联这一次任务；之后用户在 B 里的私人对话不随通知回传。

## 11. 待定参数

| 项 | 建议值 | 说明 |
| --- | --- | --- |
| 每个 A 最多几个未归档的 B | 8 | 防止 Agent 失控地派发；超出返回 `limit` |
| 单条正文上限 | 20,000 字符 | 与 `sessions_read` 的 `max_chars` 上限一致 |
| `sessions_status` 一次最多查几个 | 20 | |
| 关联会话条的位置 | 详情页头部 | 也可以放进右侧信息面板，看 T8 实现时的版面再定 |
