# 插件化平台：落地状态

## 当前实现（v0.60.1）

[内置注册表](../packages/service/src/plugins/builtin.ts) 列出后台任务、开发进程、终端、浏览器、记忆、会话、工作树和调度。OpenCode 分别使用 [v1 shim](../plugins/strata-shim.ts) 和 [v2 shim](../plugins/strata-shim-v2.ts)。

主干的浏览器插件通过 Strata Handoff 扩展和本机 Bridge 连接正在使用的 Chrome，默认关闭。授权模式、配对和重连见下文「Chrome 浏览器插件（连接正在使用的 Chrome）已落地」。工具清单以 [manifest](../packages/plugin-browser/src/manifest.ts) 为准。运行 `bun test packages/plugin-browser` 验证插件逻辑，再用 `bun run extension` 和 `bun run test:browser-e2e` 验证真实 Chrome。

## M0–M3 阶段记录

> 以下到 Chrome 扩展一节之前保留 [原方案](plugin-platform.md) 的验收历史。涉及 BrowserManager、自建 Chrome 和右栏投屏的路径与测试仅适用于旧原型。

M0–M3 全部落地并通过检查（typecheck / lint / 包测试 / UI 测试 / cargo 测试）。侧车已实测能编译、启动、并在编译产物里跑通插件的工具。

当时的投屏原型保留在 `local/browser-plugin` 分支。右栏帧路径会卡死，相关问题与处理记录见文末。

**底座第一期（foundation）已落地**：只铺底座、不加插件——store 的 workspace 过滤、session 操作抽取为 `session-ops.ts`、内置插件注入面 `BuiltinOptions.sessions`（只读）/ `sessionControl`（与 HTTP 路由同路径的 create/prompt）、`panel.resource` 契约。

**底座之上已出厂两个插件。** `plugin-sessions`（「会话管理」）给 agent 同工作区的跨后端会话：`sessions_list`/`search`/`read` 只读，范围就是 workspace——别处的会话一律答"不存在"；`search` 与读者全局搜索共用 `store.searchSessionsAsync`：支持标题精确/前缀/包含匹配、`kind: all/title/message/tool`、归档开关（默认隐藏归档/删除会话）、隐藏来源过滤、异步分块不阻塞事件循环；结果按会话分页（标题 > 用户/助手消息 > 工具，默认预览最多 3 条且同时有消息命中时不拿工具命中占预览位），每条 hit 带类型与 `turn N (from_turn=M)` 锚点，索引重建/同步中会标注结果可能不完整；`sessions_create`/`send`（`allow` 下限：跟随读者的全局策略与会话自动放行，默认策略为询问时询问）/`status`（allow）让一个根会话在同连接下新建并联络另一个独立根会话（默认在当前工作区；操作范围为所有工作区时 `workspace` 可选指定其他工作区），`archive`（allow/write，archive 或 archived:false 恢复自己创建的会话，释放 8 个未归档名额，仅限 links 里直接创建的会话，后端需 `manage`），`list` 加 `created_by: "current"` 列出自己建的。操作范围设置（`scope`，workspace/global，默认 workspace）同时约束读取与创建：global 时 `create` 可传 `workspace`（绝对路径，写入 links 并用于后续 send/archive 的目录校验），workspace 范围下跨工作区创建回 `out_of_scope`，archive 仅限范围内由调用方创建的会话，send 的额外范围由 `contactScope` 控制；连接始终是调用方自己的连接。global 时 `list`/`created_by` 行会多带一列 workspace。子会话、自治会话（定时任务）不能调用，被创建者也不能反向创建。关系表是插件数据目录下的 `links.json`（tmp + rename、0600，坏文件改名留证后从空表起），只存「谁建了谁、每次投递的状态」，不存会话标题和状态；会话级资源 `links` 给桌面端画「已创建 / 来源会话」条，状态点与标题读页面已有的会话行，关系变动经 `/stream` 的 `sessions.links.changed` 通知。投递正文带 `[from session: <id>]` 前缀，桌面端渲染为「来自 <标题>」。结果诚实分级：OpenCode 用插件生成的 messageId 在超时后回查是否落地（`submitted`/`unknown`/`failed`），ACP 在本地记录投递的 messageId，匹配到对应轮次时 `last_delivery.landed` 为 true，无法匹配时为 null；ACP 异步失败现在落一条 `session.error`，`status` 才能报出来。空会话（建了但没发消息）重启后靠关系表里的 workspace/连接重新认领。`relay.test.ts`、`links.test.ts`、`sessions-plugin.test.ts`（真 HTTP + ask/allow + 重启）钉住这些。

**会话间消息**默认仅限自建会话（`contactScope: created`）。启用 `workspace` 后，使用同一后端连接的同工作区空闲主会话也可接收消息。子会话、自治会话、已归档或等待用户回应的目标不在扩展范围内。发送会启动新一轮执行，所有目标共用 `sessions_send` 权限规则，包括已有的「始终允许」和会话临时自动授权。需要单独配置时，在「权限 → 自定义规则」中填写工具名 `sessions_send`。拒绝规则优先。连续转发最多两跳，经过自建会话也会累计，用户发言后重新计数。非自建会话之间每对每十分钟最多发送六条消息。发送记录保存在 `contacts.json`，桌面端将双向联系合并为「相关会话」。服务级回归测试见 `session-contact.test.ts`。

`plugin-schedule`（`schedule_create`/`list`/`view`/`update`/`delete` + 应用内「自动化」页面）是第一个自治型内置插件：定时器只经 `sessionControl` 投 prompt（`[scheduled: <name>]` 前缀），忙则跳过不排队，错过只在 30 分钟窗口内补一次，增删改默认 ask、仅创建者可改可删。

**原生交互终端已落地。** `plugin-terminal` 用 Bun 原生 PTY（POSIX `openpty` / Windows ConPTY）提供 `terminal_create/list/read/write/signal/close`，agent 与用户底部 dock、右栏 Terminal 面板共享 terminal id。`service/src/plugins/upgrade.ts` 提供通用插件 WS 分发；有界 byte ring 支持 attach 重放，WS/panel 关闭只退订，显式 close、session/目录/插件清理才终止进程。终端只有 `mode: user/shared`：agent 创建默认 shared，用户创建默认 user；tab 前置单人/用户+Agent 组合图标点击切换，超长名称仅在实际截断时显示完整 Tip。user 对 agent 不可见，shared 下用户和 agent 都可读写，输入不改变模式，close 对双方都是真正关闭。write 合并输出等待，并以 `submit:true` 在 PTY 层补 Enter，绕开上游对行尾空白的裁剪；read/write 返回 `wait_reason`，静默仍不代表命令完成；read 始终使用最新 next_offset，避免旧游标重复输出；signal 在 POSIX 发往 TTY 前台进程组并拒杀 shell 自身，Windows 仅 SIGINT；close 返回 exited/unconfirmed，不把超时包装成完全清理。create/write 与 `dev_start` 一样使用 `allow` floor：普通默认策略询问，session auto 放行；create 的 command、write 的换行完整命令行与 submit:true 的命令都走 bash policy，auto 不覆盖 deny。配额只计 running，exited 保留 5 分钟且最多 32 条后回收。`terminal-plugin.test.ts` 跑真实工具 + WS 重连、cursor 分页、write/read 等待、共享双方写入、用户专用/共享切换与可见性；`real-pty.test.ts` 验证前台 job 信号；`lifecycle.test.ts` 验证 running 配额、退出 TTL 与 exited 上限。指引区分真实/生产秘密与任务明确提供的开发/测试凭据。agent 默认及带 command 的 shell 均不加载 zsh/bash/fish 用户配置，面板 shell 保持不变。`terminal-policy.test.ts` 验证普通模式询问、auto 下 create/write 放行及 deny 仍生效，`plugin-websocket.test.ts` 验证通用分发与 query token。跨 service/app 重启接管没有做，需要独立 supervisor；旧 OpenCode `/pty` 代理仍保留。

**持久记忆已落地。** `plugin-memory` 提供 `memory_add/list/search/update/remove`，把「值得延续的约定与偏好」记在**应用自己的数据目录**里，而不是项目里的 AGENTS.md——它比仓库高一层，不进提交、不随仓库分发，也不必和同事共享同一份噪音。**它默认不运行**（manifest 的 `default: "disabled"`）：这个插件收集的是读者自己的偏好，没有人事先同意过，装上应用不等于同意开始记录，所以它出厂即关，等读者在设置里打开。全局（关于读者的偏好）与工作区（这个项目的惯例）两层，互不可见：工作区记忆只对本工作区的会话可见，全局记忆在所有工作区可见。存储是两份普通 JSON（`memory/global.json`、`memory/workspaces/<key>.json`）加一份工作区索引；写入走临时文件 + rename，读取按 size+mtime 缓存，所以手改文件下一轮就生效；JSON 坏了只报错不覆盖，写入前还会再确认文件没被手改过，避免默默吃掉别人的修改；两个作用域各存各的，一个文件坏了不连累另一个的记忆照常注入，写失败的条目也不算数。注入走 `hooks.systemPrompt`：一段每轮不变的协议（何时该存、怎么改、怎么删）加上启用中记忆的快照，条目带 id。协议部分是固定的（671 字符），快照只在记忆变了时变，prompt cache 因此不抖。预算是**注入总量的硬上限**（协议、条目、省略说明都算进去），不是「条目的额度」——只有这样「记忆占多少上下文」才有确定答案；放不下的条目被省略，并告诉模型还有多少条没显示（它可以自己去 `memory_list` 取）。预算先扣固定协议，剩下的按 60/40 分给工作区与全局：工作区更具体所以先填，但封了顶，60 条长的工作区笔记挤不掉全局偏好；同一作用域内最新的先填，过期记忆最危险。**没有启用中的记忆时完全不注入**——从不用记忆的读者不为一轮固定协议付费。同 `key` 覆盖而不是叠加，`enabled: false` 保留但不注入，`maxEntries`/`maxEntryChars` 封顶。读者在设置 → 插件里打开「持久记忆」的详情就能看到全部条目，可编辑、停用、忘掉（删除要确认）；agent 的写入经 policy，`allow` floor，与 `dev_start` 一样由读者的规则决定——加一条 `{ tool: "memory_*", effect: "allow" }` 就不再问。**禁用与忘掉是两件事**：禁用后插件不再提供工具、不再注入、不再响应路由，但写下的记忆原样留在 `plugins/memory/` 下，重新启用原样回来；`memory-disable.test.ts` 把这条边界钉住（工具表为空、提示词里没有记忆、路由 404、重新启用后记忆回来）。设置页在禁用时不再渲染注定失败的控件，而是说明「插件没有运行」并给一条重新启用的路。清空是另一个动作：`DELETE /plugins/memory/memories?scope=…` 清空一个范围，`scope=all` 连所有工作区一起清空，文件被清空而不删除。**会话整理**（从已结束的 session 提炼记忆）没做，那是 v2：CASF 里有可回放的证据、`sessions` 也能读，但「什么值得被提炼成一条记忆」的边界要另定。

方案里 M0–M3 的**验收条目**逐条都有对应用例，不只是"功能跑通了"：

| 验收条目 | 用例 |
| --- | --- |
| `dev_*` 行为不变、拦截与 GUIDANCE 不变 | `dev-service.test.ts`（policy/ask/workdir/port/restart 全量迁到新路由） |
| echo = 一个包 + 一行注册 | `plugin-echo` + `builtin.ts` 两行；`plugins.test.ts` 用它跑遍所有贡献面 |
| 无 service 的 OpenCode 不受影响 | `shim.test.ts`「registers no tools and stands out of the way」 |
| `deny`/`ask`/auto 对插件工具生效 | `plugins.test.ts` + `dev-service.test.ts` |
| `plugin_id` 进 `evaluate` | `policy.test.ts`「a rule can name a plugin」+ `plugins.test.ts`「a policy rule can be scoped to a plugin」 |
| manifest `ask` 不被 auto 放行、能被显式规则放行 | `plugins.test.ts`（`echo_risky` 两个方向） |
| ACP 会话能看到并调用插件工具 | `acp-plugins.test.ts`（fixture 回显 `session/new` 收到的 MCP server，再真调一次） |
| echo 经 shim 与 MCP 双路跑通 | `shim.test.ts` + `acp-plugins.test.ts` |
| browser__* 完成 navigate/snapshot/click/screenshot | `plugin-browser.test.ts` + `packages/plugin-browser` |
| session 结束清理 tab | `browser-lifecycle.test.ts` |
| service 重启接管已有 Chrome | `packages/plugin-browser`「a second manager adopts a window a crash left running」 |
| 不修改 `KINDS` 也能显示 `browser_*` | `plugin-registry.test.ts` + `transcript-format.ts` 的插件优先 |
| 面板关闭/崩溃不影响主界面 | `plugin-panel.tsx` 的 fallback + `plugin-registry` 失败保留旧值 |

```
bun run typecheck     # 21 projects
bun run lint          # 0 warnings
bun test packages     # 1238 tests (4 skipped)
bun run test:ui       # bun + vitest UI tests
cargo test --locked   # 91 tests (apps/desktop/src-tauri)
bun run sidecar       # 65.0 MB, includes every builtin plugin
```

## 代码落点

| 方案里的位置 | 实际文件 |
| --- | --- |
| `packages/plugin-sdk` | `src/index.ts`（manifest zod + `StrataPlugin` + 名字拆分）、`src/version.ts`（`engines.strata` 区间） |
| `packages/service/src/plugins/` | `host.ts`（registry/生命周期/guards/timeout/hooks）、`routes.ts`（HTTP 面）、`upgrade.ts`（插件 WS）、`call.ts`（请求解析）、`builtin.ts`（一行一个）、`mcp.ts`（ACP 的 MCP 面）、`tickets.ts`（per-session endpoint） |
| `packages/plugin-dev-process` | `src/index.ts`（manifest + 工具 + 面板路由）、`src/dev-process.ts`（原管理器整体搬入）、`src/guidance.ts`（GUIDANCE + `detaches`） |
| `packages/plugin-terminal` | `src/index.ts`（工具/HTTP/WS）、`manager.ts`（PTY 生命周期）、`output.ts`（byte ring）、`native.ts`（Bun PTY 与进程树清理） |
| `packages/plugin-memory` | `src/index.ts`（manifest + 工具 + 设置页路由）、`store.ts`（JSON 存储、原子写、mtime 缓存）、`render.ts`（提示词协议与预算）、`workspace.ts`（工作区键） |
| `packages/plugin-browser` | `src/index.ts`（22 个工具 + 资源 + panel 路由）、`src/manager.ts`（BrowserManager）、`src/cdp.ts`（自写 CDP 客户端）、`src/snapshot.ts`（页面内快照/动作表达式） |
| `packages/plugin-echo` | 参考插件：每类贡献各一份，用来证明"一个包 + 一行" |
| `plugins/strata-shim.ts` | 唯一安装的 OpenCode 插件（取代 `dev-process.ts`） |
| UI | `plugin-registry.ts`（渲染器/面板注册表）、`plugin-panel.tsx`（typed panel）、`plugin-progress.ts`（`tool.progress` join）、`plugin-settings.tsx`（目录—详情）、`plugin-settings-registry.tsx`（一方设置组件注册表） |

## 与方案的偏差（都记了原因）

1. **浏览器不用 Playwright，自己讲 CDP。** 方案 §8 的预案是"进不了产物就上子进程"。实测是 `bun build --compile` 直接失败在 `chromium-bidi`/`electron`（1.55、1.64 都一样）。子进程会把 MCP 协议面提前到 M2，代价比自写客户端大得多：CDP 是 JSON over WebSocket，Bun 自带 WebSocket。`cdp.ts` ~300 行，打包体积 65MB。
   - 保留：持久 profile、重启接管、多 tab、ref 快照、截图、console/pageerror/failed request、panel 的 trusted input。
   - 放弃：Playwright 的自动等待与选择器引擎。动作前会先用 ref 找元素、滚动到可见，找不到就报错——本来也要求每次动作后重新快照。

2. **`browser_navigate_page` 的 manifest floor 是 `allow`。** 方案 §5.2 写的是 `ask`，但 floor 对"不再询问"（auto stance）是不可抬升的，结果是读者每打开一个页面就被问一次——而这正是他们打开那个开关的原因。导航是这个能力的主路径，不是需要逐次确认的 `eval` 一类动作；把关交给 policy 文档、`net` guard，以及"没有策略时默认 ask"。`browser_eval` / `browser_attach` 保持 `ask`。

3. **浏览器默认 headless、页面尺寸跟随右栏。** 原方案 §5.3 只说"面板是 `screencast` 类型化贡献"，没说浏览器窗口本身该不该可见；照字面实现成可见窗口是过度解读，且和面板重复。现在窗口是纯实现细节。代价：需要人工登录的站点要靠 `STRATA_BROWSER_PROFILE` 预先准备 profile。

3. **`dev` 插件的 manifest `policy.default` 是 `allow`，不是 `ask`。** 方案 §5.2 写着 `dev_start` 默认 `ask`。按方案的合并语义（显式规则 > manifest floor > 其余），`ask` floor 会把**读者已经写 allow 规则**的命令也压回 ask，这与"读者显式规则仍生效"矛盾。真正的语义由 policy 引擎承担：`dev_start` 在 `SHELL_TOOLS` 里，命令照样被拆段分析，引擎的 floor 照样 ask。floor 只该"对没人表态的工具提高下限"，`echo_risky` 是它的测试用例。同样的理由，`sessions_create`/`send` 与 `worktree_delegate`（2026-12-19）也是 `allow` floor：它们只新建分支、目录或会话，不删不改现有工作区；`ask` floor 会让读者设了全局默认允许或会话自动放行之后仍被逐次询问。`ask` floor 只留给不可逆或越出本机的动作。

4. **`Decision` 加了 `overridable`，没有加 `source`；规则多了 `plugin_id`。** 方案说"`rule_id` 的存在与否就是 provenance"。这对"是否命中规则"成立，但区分不了"文档 default 说了 allow"和"文档什么都没说所以默认 allow"——而 floor 只需要在后者生效。`overridable: true` 标在 default / 引擎 floor / auto stance 上，`floorDecision()` 只在它上面加严。

5. **`/plugins/mcp` 的 session 用 ticket，不是 session id。** agent 手里拿着这个 URL，里面要是能写 session id，就等于给了它"以任意 session 调工具"的能力。ticket 由 service 侧铸造、绑一个 casf session、随 session 关闭失效。

6. **`SessionEnded` 之外的 lifecycle 钩子。** SDK 多了 `sessionEnded` 和 `releaseDirectory`：dev 的命令要跟着 session 清，Chrome 里占着要删的目录的 tab 要让路。方案里这两件事写在 §5.1 的"生命周期语义"里，但没有对应的接口位。

## 用户可见行为

- 设置 → 插件改为目录—详情：`#/settings/plugins/<id>` 可深链接；宽屏双栏、窄屏列表与详情分级。目录显示图标、短摘要、状态点和开关，完整描述与设置/能力/关于在详情里分栏，重启只出现在关于。普通字段仍由 Schema 自动画；`background` 与 `memory` 通过 `ui.settings.component` 选择编译期注册组件，未知名称有可读回退，`process` 插件声明主窗口组件会被拒绝。
- 右栏多了插件面板 tab（browser 的 screencast）。帧走 `/plugins/browser/events`，指针/滚轮/键盘走 `/plugins/browser/panel/input`，坐标是**比例**不是像素。
- **画面是两路合成的**，这是和官方做法对齐后的结论：
  - **动**用 `Page.startScreencast`。Chrome 每次绘制推一帧（实测本机 ~58fps），service **逐帧立刻 ack**（协议上 ack 就是流控，排队 ack 会让流停在一帧），再按面板的 12fps 节流后才转发。协议只能输出页面 CSS 尺寸的图（`maxWidth/maxHeight` 只能缩不能放大，`deviceScaleFactor` 对它无效），所以流帧是"看得见动作"，不是"读得清小字"。
  - **静**时补一张 `Page.captureScreenshot`，按面板 `devicePixelRatio`（限 2）出图，停在最后一次绘制后 220ms 发。实测：面板 700×900、2x → 流帧 700×900（约 20KB），静止帧 1400×1800（约 180KB）。
  - 这样滚动/打字不再像幻灯片（原来 3fps 定时截图），停下时又是清晰的一帧，成本是每次静止一张截图而不是每帧一张。
- **浏览器是 headless 的，页面只活在右栏里。** 一开始做成可见窗口是错的：面板和窗口显示同一个页面，等于让读者看两个地方。现在启动固定带 `--headless=new`，面板把自身 CSS 尺寸（`ResizeObserver`）报给 service，service 用 `Emulation.setDeviceMetricsOverride` 把页面**按面板宽度重新排版**——不是把 1280 宽的页面缩小，所以字号是真实浏览器在窄栏里的大小。面板变化（拖右栏、改窗口）会重新协商，帧随之重启。
- 登录态靠**持久 profile**（`<data>/browser-profile`）。headless 下没法人工在那个窗口里登录，所以 `STRATA_BROWSER_PROFILE` 可以指向一个你手动登录过的 profile 目录。
- 工具行能显示 `tool.progress`（百分比或一句消息），结束即清。
- 工具渲染：manifest 的 `ui.toolRenderers` 生效，未声明的一律回落到 `wrench`（插件工具用 `fork` 标记"这不是内置的"）。
- dev 的 `/dev*` 路由**移到了** `/plugins/dev/processes*`，UI 已同步；旧的 `/dev` 不再存在。

## 验证方式

```bash
# 平台本身
bun test packages/service/test/plugins.test.ts           # 注册/生命周期/工具/资源/events/hooks/floor/guards
bun test packages/service/test/shim.test.ts              # 通用 shim：无 service 全惰性、有则纯转发
bun test packages/service/test/acp-plugins.test.ts       # ACP session 拿到 MCP endpoint，能列能调
bun test packages/service/test/plugin-progress.test.ts   # 内存事件、abort、timeout
bun test packages/service/test/progress-stream.test.ts   # progress 真的到 /stream，且不进 store
bun test packages/service/test/plugin-browser.test.ts    # browser_* 过 service（真的开 Chrome，headless）
bun test packages/service/test/browser-lifecycle.test.ts # session 结束/disable/正常关闭的清理
bun test packages/plugin-browser                         # manager 对真 Chrome，含崩溃后接管
bun test packages/plugin-sdk                             # manifest 与版本区间
bun test packages/plugin-memory                          # store / 提示词预算 / 插件接线
bun test packages/service/test/memory-plugin.test.ts     # 记忆过 service：工具、注入、设置页、policy
bun test packages/service/test/memory-disable.test.ts     # 禁用边界：不注入不响应、数据仍在、清空
bun test packages/service/test/plugin-default-off.test.ts # 出厂即关的插件：默认不跑、重启后仍按读者的选择

# 编译产物里的真实链路（手动）
bun run sidecar
STRATA_PORT=7791 ./apps/desktop/src-tauri/binaries/strata-service-* &
curl -s localhost:7791/plugins | jq -r '.plugins[] | "\(.id) \(.state)"'
```

## 检视意见的处理（第二轮）

审阅提出的 3 个严重问题 + 4 个次要问题，全部确认属实并修复；每条都有能失败的用例。

| # | 问题 | 修法 | 用例 |
| --- | --- | --- | --- |
| 1 | `/plugins/mcp` 在带 token 的桌面环境全部 401 | 该路径改为**凭 ticket 授权**（URL 即凭证），ticket 不认时由 route 回 403 | `acp-plugins.test.ts`「the MCP endpoint when the service has a token」（带 `apiToken`，无 header 调通；去掉修复即红） |
| 2 | net guard 比插件契约严，`localhost:3000` 打不开 | URL 解析收进 SDK `parseHttpUrl`，host 与插件共用一套归一化 | `plugin-sdk` 单测 + `plugin-browser.test.ts`「a bare host:port passes the guard」 |
| 3 | echo 参考插件随产品出厂 | 从 `builtinPlugins` 移除，测试通过 `ServiceOpts.plugins` 注册 | `plugins.test.ts`「what a fresh install ships」（只有 dev + browser） |
| 4 | `tool.progress` 缺 fallback join；shim 读 `context.callID` 而非 `context.id` | host 在派发前用 session 的待决 `tool.call` 补齐 join 键；shim 两个字段都读 | `progress-join.test.ts` 三条（fallback / 显式优先 / 无待决不丢） |
| 5 | 旧握手文件 `strata-dev-process.json` 不清理 | Rust `RETIRED_HANDSHAKES` 在安装时删除（里面存着上一轮的 token） | `plugin_install.rs` 安装用例断言旧文件消失 |
| 6 | `evaluate` 的非字符串 command 分支丢 `plugin_id` | 该分支补传 | `policy.test.ts`「plugin_id survives every branch」 |
| 7 | `toolKind` 注释与实现相反；两个死接口 | 注释改为描述真实顺序，并写明不变量由 manifest 校验保证；删掉 `usePluginRegistry`、`PluginRouteDeps.policyFor` | typecheck + lint |

第三轮（真机反馈）：右栏 Browser tab 一直是"等待插件画面"。

原因是 `screencast` 在没有 tab 时直接返回，**而且不装定时器**：读者在 agent 还没导航前就点开 Browser tab 是常态，那一次 cast 就此放弃，之后没有任何东西再启动它。修法：cast 在没有页面时保持运行，`shoot` 等页面出现再拍；面板路由的 session 也走 `ctx.resolveSession`，避免面板和工具调用用两种写法命名同一个会话。用例：`plugin-browser.test.ts`「a panel opened before the agent navigates still gets its first frame」（HTTP 全程：cast → SSE → navigate → 等帧）。

顺带发现并修的一个洞（#2 的延伸）：`file:/etc/passwd` 只写一个斜杠时，旧的"只有 `//` 才算 scheme"规则把它读成主机 `file`，会真的去网络请求。现在冒号后不是端口数字就按 scheme 处理并拒绝。

### 第四轮检视（外部）

| # | 问题 | 结论 | 修法 / 用例 |
| --- | --- | --- | --- |
| 1 | `hooks.beforeTool: ["shell"]` 永远不触发 | **属实，且旧 `dev-process.ts` 就有**。本机 1.18.30 二进制里只注册 `bash` 和 `powershell` | 声明改成 `SHELL_TOOL_IDS`（bash / powershell / shell / execute / terminal），`beforeToolCall` 用同一集合；用例 `plugins.test.ts`「the shell guard names the tools that exist」（去掉修复即红） |
| 1b | （由此暴露）policy 的 `SHELL_TOOLS` 没有 `powershell` | 属实，Windows 上所有命令都跳过了 shell 分析 | 加入 `SHELL_TOOLS`；用例 `policy.test.ts`「a command that arrives as powershell」 |
| 2 | `mcp` 没被当作保留 id | 属实，会造成"半影子"插件 | `PluginId` refine 排除 `mcp`；用例在 manifest validation |
| 3 | `manifest.test.ts` 偶发失败 | 12 次单独重跑未复现，判断为旧转译缓存 | 未改代码，记录在案 |
| 4a | `toolTable()` 每次 dispatch 全量重建，且一个插件抛异常拖垮全表 | 属实 | 按插件缓存（生命周期变化时失效）+ per-plugin try/catch；用例 `plugins.test.ts`「one broken plugin does not take the table with it」 |
| 4b | events 的 session 过滤语义（未声明 session = 全局） | 属实的语义说明 | 在过滤处写明，不改行为 |

### 右栏真的能用了（第五轮）

- **键盘。** 面板的帧区可获得焦点，按键走 `Input.dispatchKeyEvent`，带修饰键位（alt 1 / ctrl 2 / meta 4 / shift 8），所以 ctrl+a、ctrl+click 这类是它们本来该是的样子。
- **文本与输入法。** 帧上叠一个透明 `<textarea>`：canvas 收不到文本也收不到 IME，真输入框可以。每次插入整段转发（`Input.insertText`），中文一次组合完成是一整串，不是那串按键。
- **拖拽。** 指针按下/移动/抬起分成三条消息，移动时带 `buttons`，页面才知道手势还在进行——否则每次拖拽都读成"悬停后取消"。
- **地址栏只读。** 右上角显示页面地址（只读字段，可选中复制），**不能改**：导航归 agent，读者自己跳转会让 agent 在看的页面和读者看的不是同一个。旁边的按钮是重连帧流，不是刷新页面。

## Chrome 浏览器插件（连接正在使用的 Chrome）已落地

按 [chrome-browser-plugin.md](chrome-browser-plugin.md) 的方案 1 交付：Chrome 扩展 **Strata Handoff**（中文语境「Strata 交接」）+ 编进 service 的本机 Bridge，把读者**正在用、已登录**的标签页交给 Agent Strata——授权按标签页、所有可用会话共享。旧的「插件自己启动 Chrome + 右栏投屏」仍只在本地分支，未合回。

**组成**

- [浏览器插件](../packages/plugin-browser/src/index.ts) 负责工具注册，[Bridge](../packages/plugin-browser/src/bridge.ts) 负责配对、授权和工具调度，[存储模块](../packages/plugin-browser/src/store.ts) 保存配对和同一次 Chrome 运行内的恢复信息。
- `packages/plugin-browser/extension/`：MV3 扩展，`bun run extension` 用 Bun.build 输出 `extension/dist`（`background.js popup.html ui.css icons/`）。独立制品，不进 sidecar。右键菜单三项（交给 Agent Strata / 停止并释放此页面 / 全部停止）、popup（配对、当前标签页一键授权、已授权页面、逐页停止、全部停止、解除配对）、badge/title。没有会话选择页。`browser_open` 建的标签**不进 Chrome 标签组**（`Strata` 标签组 chip 即便一个也占半条 tab 的宽度；已去掉 `tabGroups` 权限）。受控状态改用极简标记：被授权页签的工具栏 Strata 图标上一个蓝点 `●`（连接异常仍是琥珀 `!`），popup 与设置页保留授权页列表。升级后首次收到 state 时对 `createdBy: agent` 的旧分组调 `chrome.tabs.ungroup` 清理（不需要 tabGroups 权限；用户自己给页签分的组不动）。
- `packages/plugin-browser/extension/src/page-scripts.ts`：页面快照/点击/填写/等待的表达式；`background.ts` 是 service worker（单条 WS、0.5 分钟 alarm 重连、20s 应用层 ping、`chrome.debugger`；无 tabGroups）。
- `apps/desktop/ui/src/browser-settings.tsx` + `browser-api.ts`：设置 → 插件 → Chrome 浏览器：连接状态、配对码倒计时（2s 轮询）、已配对扩展与撤销、授权列表（重试/释放）、选标签页授权（只选页签）、全部停止。中英 i18n。

**配对与准入**

- 设置页生成 8 位配对码（`XXXX-XXXX`，5 分钟、一次性）；扩展弹窗输入服务地址（默认 `127.0.0.1:7700`，可改，必须是回环）与配对码。
- 新 manifest 字段 `selfAuthenticatedUpgrade: ["/bridge"]`。service 只对 **WebSocket upgrade + 声明的子路径** 跳过全局 token 与页面 Origin 门（Chrome 扩展的 `chrome-extension://` Origin 不属于 shell origin；扩展也拿不到全局 token）。插件自己做剩下的检查：对端是回环（含 `::ffff:127.0.0.1`）、`Host` 是回环名、`Origin` 是 32 位 `chrome-extension` id、token/配对码与协议版本（当前 1）。`upgrade()` 的第三参现在带 `{peer}`。
- 配对凭据与扩展 ID 绑定：另一个扩展 id 拿同一个 token 也不认。撤销配对立即删凭据、关连接、清掉它的授权（离线配对的已保存 grants 也按凭据里记录的 `browserClientId` 清掉）。扩展在 `hello` 里带一个 `chrome.storage.session` 的 `browserSessionId`：同一 Chrome 运行内的 WS 断线重连、插件 disable/enable、service 重启都恢复已保存的 grants（`bridge.json` 的 `resume` 记录，仅在 session id 相同时恢复，不会把旧 tab id 交给新标签）；Chrome 重启后 session id 变化，旧 grants 丢弃、用 storage 里的 token 自动重连但 grants 为空。`idleMs` 默认 0，不再 1 小时自动回收。

**授权模型**

- **两种授权模式**（2026-12-19 增加，`POST /access-mode` / 扩展 `access-mode.set` 切换，存 `bridge.json` 的 `accessMode`）：`strict` 是「逐页移交」——列表只含读者手动移交（或 `browser_open` 创建）的页；`shared` 是「共享所有标签页」——连接中的扩展上报的每个普通 http(s) tab 自动生成 `createdBy: "shared"` 的 grant，`browser_tabs` 和所有工具直接可用，无需逐页移交；新配对默认 `shared`，旧版无该字段的 `bridge.json` 按 `strict` 迁移。共享 grant 不在 `applyState` 时自动 attach（只标蓝点给已 attach/显式授权的页），首次工具调用才挂 debugger。共享模式下单个 tab 被停止/释放会记入 `excluded`（存 resume 记录），不会被下一次 tabs 事件重新加回；读者再次显式授权或切回 strict→shared 清空。**全部停止** 会清空所有 grants、excluded 和 resume，并把模式切回 `strict`（要恢复共享需再切一次 `shared`）；插件 disable 保留配对与 resume，重连后同一 Chrome 会话恢复。`browser_tabs` 列出全部可用页（`p_…` page id，Chrome tab id 从不交给模型）；任何通过会话边界的会话都能使用。`browser_open` 新建的 tab 有「会话创建」标记，只有它能被 `browser_close` 关；读者交的页只能 `browser_release`。删除会话不再回收共享页（它只清掉该会话的当前页指针）。
- **“这个页签我在用”= 每会话当前页指针。** 会话选一次 `page` 就记住它；只有一个共享页时也会自动选上；之后 tool 可省略 `page`；`browser_tabs` / `browser_status` 把它标成 “this session's current page”。它是便利指针不是锁：其它会话也能同时使用同一页。`browser_open` 自动把它设成本会话的当前页。
- 截图、控制台和网络没有独立授权开关。网络摘要只展示方法、去掉查询参数与片段的地址、状态等字段。按序号读取请求详情的范围与限制见下文 1.3。
- 快照给可交互元素打 `data-strata-ref`，window 上放随机 doc id；动作前核对 ref 所属文档与当前文档，刷新/导航后旧 ref 报 stale（扩展 `Page.frameNavigated` 时清 refDoc）。**跨来源导航不再暂停**：页签本身就是授权；`browser_open` 本来就能直接开任意 URL，确认来源只是额外摩擦。导航后 `grant.origin` 跟着新来源更新并保持 active；非 http(s) 页面会暂停，等标签回到 http(s) 自动恢复。调试器被 DevTools 等占用 → `blocked` + 可读原因，设置页「重试」；attach 失败同理。JS dialog 自动取消（不替用户 accept）并在下一次 snapshot 里说明；密码字段的值从不进 snapshot。
- 服务端 `browserSessionBlocked` 根据 `webMode` 和 `isLocalSession` 拒绝网页端和非本机后端。优先看 driver 的 machineTier，driver 不在时回退到会话记录的 origin，来源未知时拒绝。本机目标自动续跑、定时任务、子会话与手动会话共享标签页授权，均遵循工具策略和逐次审批。

**扩展侧接管**

- popup / 右键的停止不依赖 bridge 回答：先写本地 `stops` 时间戳（storage.local），清本地 grants、detach，再尽力发 `grant.stop-all` / `grant.revoke`。bootstrap 的 `hello` 带上 `stoppedAt` / `stoppedTabs`，服务端也会按时间戳撤销；收到迟到的旧 state 也会按时间戳过滤掉。后台指令在执行前再次查本地 grants / stops / 当前 tab 的 origin。`browser_wait_for` 循环在中途停止时立即退出。

**平台共用改动**

- `/plugins/mcp` 的 `tools/call` 结果：`attachments` 中的 image 变成 MCP `{type:"image", data, mimeType}` 块（mime 只允许 png/jpeg/webp/gif）；超过 4 MB base64 的图用文本说明替代，不截断 base64；text-only 结果形状不变。service 的 MCP execute 不再丢 `attachments`。
- `plugin-sdk` 的 `upgrade(req, subpath, context?)` 加了 `PluginUpgradeContext.peer`；`PluginManifest` 加了 `selfAuthenticatedUpgrade`。
- **OpenCode v2 Code Mode 修复**：v2 shim 的插件工具以前返回 `{ output }`，但没声明 `output` schema；OpenCode 2.4.3 在 Code Mode 会报 `Tool result declared output without an output schema`（`schedule_*`/`terminal_*`/`browser_*` 全中）。现在返回 `{ content }`（字符串或内容块）——与官方 v2 工具示例一致；`shim-v2.test.ts` 断言答案有 `content` 且没有 `output`。
- **browser 工具的最终命名（无任何品牌前缀）**：OpenCode 2.4.3 自带一个 `browser` namespace（内置浏览器工具），其有效名占用了我们原来的 9 个名字：`browser_snapshot`、`browser_wait`、`browser_click`、`browser_fill`、`browser_press`、`browser_scroll`、`browser_navigate`、`browser_screenshot`、`browser_console`。OpenCode 注册表按有效名作 key，这 9 个注册被静默丢弃，曾只剩 status/tabs/open/network/release/close，模型退回去用 `mcp-local` 的 Playwright 工具。最终修复：**不设 namespace**（shim 的 `options` 只有 `codemode: false`，模型可见名不再带 `strata_` 或任何品牌），browser manifest 把这 9 个工具改为不冲突的名字：`snapshot_page`、`wait_for`、`click_element`、`fill_element`、`press_key`、`scroll_page`、`navigate_page`、`take_screenshot`、`console_messages`；另外 6 个保持 `status/tabs/open/network/release/close`。所以实际工具卡名是 `browser_snapshot_page`、`browser_click_element`、`browser_take_screenshot`……，全部是 direct tools；`ui.toolRenderers` 的 key 与工具名同步。测试/文档里的工具名一并更新。若不重命名，唯一替代是加 namespace 前缀，但那会把品牌或别的前缀带进工具名。1.1 新增的 7 个同样避开了 OpenCode 的 43 个内置名：本想叫 `evaluate` / `trace`，但 `browser_evaluate`、`browser_trace.*` 已被占，所以是 `evaluate_script`、`record_trace`；`protocol.test.ts` 用那 43 个名字做撞名回归。
- **白牌化（AgentCarrier 等）对这条链路的影响**：白牌机制（`scripts/brand.ts`，`STRATA_BRAND_*`）只改 `productName` / `identifier` / `dataDir` / 图标 / About 链接，不参与插件 manifest 或工具注册；工具名现在只由 plugin id `browser` 与 manifest 的工具名决定，不再含 `strata` 或商品名，所以换成 AgentCarrier 不会改名、也不会改变/丢失这些工具。需要知道的边界：浏览器扩展本身仍叫 **Strata Handoff**，扩展弹窗、安装说明、工具描述和若干桥接错误文案里仍有硬编码的 “Strata / Agent Strata”；它们不影响功能与配对，但在白牌构建里是未接品牌变量的文案（如果要一并品牌化，需要把产品名注入扩展与 service——当前品牌变量只在 Tauri/UI 层生效）。扩展 ID / 配对存储 / 数据目录：`dataDir` 由品牌决定，配对状态随该目录隔离，扩展固定扩展 ID 和固定端口 `7700` 不变。
- **截图 “Tool result missing” 修复**：v2 `Tool.Content` 的 file 块字段是 `{ type:"file", uri, mime }`，而 v1 shim 的附件形状用 `url`；v2 shim 一直发的是 `url`，OpenCode 在模型请求转换时结果整块丢失（会话里那三次 `browser_take_screenshot` 一直停在 running，模型只看到 “Tool result missing”）。已改成 `uri`。同时补上 v2→DSH 的最后一公里：OpenCode 把文件放在 tool state 的 `content` 数组（不是 v1 的 `attachments`），v2 client 现在把其中 `type:"file"` 的块转成旧 FilePart 形状，`toolEvents` 才会产出 CASF `tool.result.attachments`，会话 UI 才画得出图。
- **OpenCode 1.x 保持支持**：v1 走独立的 `plugins/strata-shim.ts`（legacy plugin API，工具本来就直接注册，没有 Code Mode，也没有内置 `browser` namespace）；它读同一张工具表，所以上面九个重命名对 v1 同样生效，工具名是 `browser_snapshot_page`、`browser_click_element`…，没有 `strata_` 前缀。用真实 **OpenCode 1.19.6**（独立 HOME/项目）跑过：v1 shim 正常加载，`/experimental/tool/ids` 恰好列出全部 15 个 `browser_*`（当时的数目）、`dev_*`、`terminal_*`。`shim.test.ts` 有 v1 的浏览器工具名回归断言（现为 22 个）。
- **会话里为什么只看到 “Bash execute”**：OpenCode 2 的 Code Mode 把多次工具调用包在一个 `execute` 调用里（内置浏览器和 `mcp-local` 等仍是 Code Mode 工具，所以还会有这类行）。OpenCode 在 tool part 的 `metadata.toolCalls` 里记下内层调用，但 v2 client 把存储消息转成 v1 形状时只保留了 `structured/content/result`，**丢掉了 `state.metadata`**——所以内层调用一直没进会话记录。现在保留 `toolCalls` 并沿用 `tool.result.subcalls`（schema + projector `ToolCallView.subcalls`），transcript 在该行下面显示实际调用的工具名（如 `mcp-local.browser_snapshot_page`）；`execute` 行也改叫「脚本 / Script」并显示代码首行（之前被当成 shell 的 “Bash execute”），展开区展示脚本代码。
- `scripts/typecheck.ts` 加 `packages/plugin-browser`（现在 21 projects）；`bun.lock` 只加 `plugin-browser`、`@types/chrome`、`@types/har-format` 三条。

**验证**

```bash
bun run extension                              # → packages/plugin-browser/extension/dist
bun test packages/plugin-browser               # manifest / 协议 / 升级门（回环、Host、Origin）/ 配对码过期与重用
bun test packages/service/test/browser-plugin.test.ts  # 真服务 + 假扩展：配对、grant、全部工具、占页、暂停、释放/关闭、会话删除、disable、撤销
bun test packages/service/test/browser-default-off.test.ts  # 默认关闭 / 核心用户手动打开并跨重启保留
bun run test:browser-e2e                       # 真 Chrome for Testing：配对→snapshot/fill/click/wait/screenshot/console/network→同源与跨源导航→open/close→1.1 能力（见下）→全部停止（Strata 与 Chrome 两侧）→Chrome 重启重连
bun run typecheck && bun run lint
bun test packages && bun run test:ui
```

**分发（首次发版先走内部安装；Chrome Web Store 申请暂缓，材料留档）**：首发只给核心用户——插件保持 `default: "disabled"`，新装不出现 `browser_*` 工具和路由，设置 → 插件 → Chrome 浏览器 里由读者手动打开；打开/关闭的选择跨重启保留（`browser-default-off.test.ts`）。`build.rs` 把 `extension/dist` 的文件用 `include_bytes!` 嵌进 shell，进程启动时（`main()` 第一件事、任何窗口创建之前）写到 `<dataDir>/chrome-extension`；`install()` 进程内互斥并校验写出的 manifest，setup 与设置页每次调用会幂等复验，失败时设置页显示错误而不是无限「正在准备…」。Tauri 的 `chrome_extension_folder` / `open_chrome_extension_folder` 给设置页显示路径与打开文件夹。`bun run extension` 同时输出商店上传用的 zip，CI 与 release 都会跑它。已建过商店草稿并把它的公钥放进 `extension/store-key.txt`：`dist/manifest.json` 带 `key`，内部加载的扩展 ID 固定成 `lndagcppgdooccceilpjdggoaclllgac`。以后重新申请时，上传用 zip 会去掉 `key`（商店不接受清单里有 key）。提交文案、权限理由、隐私披露、Test instructions 与 TODO 清单留在 [chrome-extension-release.md](chrome-extension-release.md)，隐私政策原文在 [chrome-extension-privacy-policy.md](chrome-extension-privacy-policy.md)；`CHROME_EXTENSION_STORE_URL` 商店真正通过后再填。

`test:browser-e2e` 用 Playwright 缓存里的 Chrome for Testing（或 `CHROME_PATH` 指定）；新版正式 Chrome 忽略 `--load-extension` —— 这就是为什么脚本默认优先找测试版二进制。真机验证覆盖：点击改真 DOM、密码值不进 snapshot、reload 后旧 ref 失效、跨来源导航保持 active（不暂停/不确认）、后台标签滚轮、Chrome 重启重连后无旧授权；当前没有做真实 ACP agent 读截图、扩展商店发布/自动更新、composer 引用。

**1.1：数据抽取、响应式、mock、可恢复导航、auto-wait、取证（2026-12-19）**

针对实测反馈的短板逐条补齐。扩展版本升到 1.1.0：旧扩展收到新方法会回 `UNKNOWN_METHOD`，bridge 把它变成 `extension_outdated`（409），提示到 chrome://extensions 重新加载。

- **读正文**：`browser_read_text`（text：innerText，压掉连续空行；html：克隆后去掉 script/style、密码 value 与 `data-strata-ref`），可按 ref/selector 限定元素，`offset`/`max_chars` 分页并给出下一页 offset；附带 Content-Type。httpbin 那类 JSON 不必再截图看图。
- **执行脚本**：`browser_evaluate_script`（risk `exec`）。函数形式直接调用（给 ref/selector 时把元素作参数传入）；其它按 REPL 模式执行，支持多语句和顶层 `await`，完成值是 Promise 时再按句柄等待；DOM 节点返回描述而不是空对象；输出上限 50k 字符，`eval_timeout_ms` 默认 10s。可用于 localStorage 与非 HttpOnly 的 `document.cookie`。
- **视口仿真**：`browser_resize`（宽、高、DPR、mobile+touch，`reset` 恢复）。媒体查询与截图都按仿真尺寸。
- **拦截/mock**：`browser_route`（Fetch 域，只作用于这个标签页）：fulfill（status/headers/body 或 json，≤2MB）、abort（指定 net 错误原因）、continue（合并 `request_headers`——给请求带 Cookie/Authorization 而不碰 Chrome 的 cookie jar）；glob URL、`times` 次数、最新的规则优先；`browser_unroute` 删单个或 `all`，不给 id 时列出规则和命中数。HttpOnly cookie 的写入有意不做。
- **首屏可见**：`browser_open` 先建 `about:blank` 标签、挂上调试器、再 `Page.navigate`，首个文档自己的请求、首屏资源和控制台都在记录里；返回主文档 HTTP 状态。
- **导航可恢复**：`browser_navigate_page` 支持 `action: back|forward|reload`（`ignore_cache`），结果带主文档状态码。空 body 的 4xx/5xx 落到 Chrome 错误页时报告 `HTTP 500` 但不算失败，页面保持 active、可读、可后退；连接被拒等网络级失败返回 isError 并说明原因（如 `net::ERR_CONNECTION_REFUSED`），随后普通导航即可恢复。暂停（非 http）的页也允许导航出来；调试器若被放掉，改用 tabs API 移动标签后重新 attach。
- **auto-wait + locator**：click/fill/press 接受 `selector`（CSS，必须唯一）或 ref，在 `timeout_ms`（默认 5s，≤30s）内等元素出现、可见、可用、未被遮挡且位置稳定；超时报出具体原因（例如 `another element would receive the click: <div#cover>`）。`browser_wait_for` 增加 `text_gone` 与 `selector`+`state`（attached/detached/visible/hidden）。`browser_snapshot_page({locators:true})` 给每个元素生成 Playwright 风格 locator（getByTestId/getByRole(name, exact)/getByPlaceholder/…，重复的加 `.nth(i)`）和唯一 CSS。
- **取证**：`browser_record_trace` start/stop 存 Chrome trace JSON（含截图胶片，可拖进 DevTools Performance 或 Perfetto 回放）；`browser_save_pdf` 存 PDF。都走 `ReturnAsStream` 分块读取，写入 `<dataDir>/artifacts`（0700，单件 ≤200MB，只保留最近 30 个），工具返回文件路径。
- **没做录屏**：后台标签不绘制，`Page.startScreencast` 拿不到帧，把它切到前台又违背“不抢读者焦点”；Bun 侧也没有编码器。回放取证用 trace 的截图胶片代替。network 列表仍不存响应体。

真机 e2e（`test:browser-e2e`）为以上每条都有断言：open 首屏请求/控制台、JSON 正文、表达式/语句/异常、元素限定与 html 格式、分页、locator、selector 填写、空 500 → 后退、连接被拒 → 恢复、reload 状态码、375×740@2x 断点与截图像素、mock/abort/最新优先/命中数、请求头注入与撤销、延迟且被遮挡按钮的 auto-wait、遮挡报错、selector 状态等待、trace 事件数、PDF 魔数。

**1.2：交互补齐（2026-12-19）**

- **点击变体**：`browser_click_element` 增加 `button`（left/right/middle）、`click_count`（1–3，2 为双击）、`modifiers`（alt/control/meta/shift，例如 Ctrl 多选）；CDP 按点击次数发多组 press/release，右键触发 `contextmenu`、双击触发 `dblclick`。
- **悬浮**：`browser_hover_element` 用真实 `mouseMoved` 移到元素中心（复用 auto-wait 的可见/未被遮挡/稳定检查，支持 `dwell_ms` 打开延迟），触发 CSS `:hover`、mouseenter/mouseover 与悬停才出现的浮层。
- **拖拽**：`browser_drag_element` 以 `ref`/`selector` 为源、`to_ref`/`to_selector` 为目标，先滚动源元素并检查目标在视口内，再发 `mousePressed → 多步 mouseMoved(buttons=1) → mouseReleased`（可配 `steps`、`hold_ms`）；真实 Chrome e2e 同时验证了鼠标监听拖拽和原生 HTML5 `draggable`（`dragstart`/`dragover`/`drop`）。目标不在视口内会报可读错误，不自动滚走源元素。
- **弹窗策略**：`click_element` / `fill_element` / `press_key` 增加可选的 `dialog: { action: "accept"|"dismiss", prompt_text? }`，一次性作用于该动作期间打开的原生 JS 对话框（`confirm`/`prompt` 等），动作输出回报 `type/message/accepted/prompt_text`。没有传 `dialog` 时仍沿用默认自动取消并回报；prompt 只有 accept 时传 `promptText`。
- 工具数 22 → 24（新增 `hover_element`、`drag_element`），扩展版本 1.2.0；`browser-chrome-e2e.ts` 覆盖双击、右键、modifiers、hover 浮层、鼠标拖拽与 HTML5 拖拽、confirm 接受/取消与 prompt 文本。本轮不含文件上传与拖文件（见后续计划）。

**1.3：网络单请求详情 + 快照补可点击元素（2026-12-19）**

- **`browser_network` 单请求详情**：传 `seq`（列表里的 `#编号`）只看一条请求，返回完整 URL（含 query）、请求头/响应头（按 Chrome 记录的字段原样返回，可能含 `Cookie`/`Authorization`/`Set-Cookie`，已在工具说明标注敏感）、请求体与响应体。响应体按 `max_chars`（默认 20000，≤100000）截断并标出总字符数；二进制响应只报字节数不返回内容；Chrome 已丢弃 body 时返回 `unavailable` 原因。扩展经 `Network.getResponseBody` 惰性取 body，`requestWillBeSentExtraInfo`/`responseReceivedExtraInfo` 补全原始头部（Cookie 等），请求体在事件时留存（单条上限 32KB），列表模式输出不变。旧扩展（<1.3）调详情会得到 `extension_outdated`。
- **快照覆盖非语义可点击元素**：`snapshot_page` 仍在原生控件/ARIA 角色之外，额外收录可见且带文本（或 aria-label）的 `cursor: pointer` 元素与 JS 属性 `el.onclick` 元素（如无 role 的 div/li 导航项），占同一 `max_elements` 上限、同一套 ref 与 locator 生成，可直接 `click_element`。会跳过已在 ref 内的后代、包含 ref 的包裹容器和超长文本块（>240 字符），避免整页指针样式吞成一个巨型控件；纯事件委托且无 pointer/onclick 痕迹的 div 仍只能用 selector/evaluate_script。
- 未新增工具（工具数仍 24），扩展/插件版本 1.3.0；真机 e2e 新增：`/api` 详情（头、body、完整 URL）、POST 请求头与请求体、无 role 的 `cursor:pointer` 导航 div 与 `el.onclick` div 均拿到 ref 并点击生效。

**1.4：跨源 iframe、文件上传、工程化交互与可观测性补齐（2026-12-21）**

- **帧枚举与跨源 OOPIF 定向**：新增 `browser_list_frames`（避开 OpenCode 2.4.3 内置 `browser_frames` 占位），通过 `Target.setAutoAttach({ flatten: true })` 覆盖主帧、同源子帧、跨源 OOPIF 及嵌套 OOPIF，分配稳定别名 `f0`/`f1`/… 与帧前缀引用 `f1:e4`。`snapshot_page`/`read_text`/`evaluate_script`/`click_element`/`fill_element`/`press_key`/`wait_for`/`scroll_page`/`take_screenshot`/`set_files`/`drop_files`/`fill_form_fields` 均支持 `frame` 参数，跨帧坐标经 `DOM.getFrameOwner` 自动换算。主帧导航和子会话 detach 时级联清理旧文档的 child sessions，且 `list_frames` 仅返回从主帧可达的活跃帧。
- **文件上传与拖拽**：新增 `browser_set_files` 与 `browser_drop_files`，支持隐藏 `<input type="file">` 写入、同源/跨源 iframe 上传、`accept`/`multiple` 校验（可用 `check_accept: false` 跳过）以及 `paths: []` 清空（页面上下文清 `value` + `DataTransfer` 并回读核验），以及无 input 拖拽区的 `Input.dispatchDragEvent` 真实 `File[]` 投递。
- **批量填表**：新增 `browser_fill_form_fields`（避开 OpenCode 2.4.3 内置 `browser_fill_form` 占位），单次填充文本/textarea/contenteditable/select/checkbox/radio/file 并支持跨帧字段；checkbox/radio 通过原生 `click()` 触发完整 `click → input → change`，兼容 React 18 / Vue 3 受控组件。
- **点击/滚动工程化**：`click_element` 支持可见文本定位（`text` + `exact`，歧义报错）、`force: true`（跳过遮挡与稳定性等待，用于持续动画元素）与 `position: { x, y }`；`scroll_page` 支持容器 `selector` 与横向滚动。
- **瞬态文本与 OOPIF 网络/控制台**：新增 `browser_text_events`，通过 `MutationObserver` + CDP `Runtime.addBinding("__strataTextEvent")` 被动捕获短生命周期 toast/snackbar/aria-live/role=alert 与 JS 对话框，按 `executionContextId` 归因到真实所在帧（含同源 iframe），相同文案短时连续弹出按节点与批次去重而不再全局 500ms 吞掉；OOPIF 子会话同步开启 `Network.enable` 与 `Log.enable`，带帧别名汇入 `browser_network` / `browser_console_messages`。
- **快照消歧、响应体缓存与元素截图**：`snapshot_page` 自动为同名按钮附带行/卡片上下文 `ctx="..."`，新增 `detail: "interactive" | "with-text" | "tree"`；扩展主动按 LRU（单条 ≤512KB、总量 ≤20MB）缓存文本/JSON XHR/Fetch/Document 响应体，主页面 reload 后仍可读旧 seq 详情；`take_screenshot` 支持元素裁剪（含 OOPIF）与 `format: "png" | "jpeg" | "webp"` + `quality`。
- **前台激活与运行边界**：新增 `browser_activate` 切换前台标签并采样 rAF 帧率；后台标签提示区分 `visibilityState=hidden` 与 focus-emulated 非激活页。独立 `run_code` 暂未引入（由 `browser_evaluate_script` 覆盖）。工具数 24 → 30，扩展/插件版本 1.4.0。

**1.6：任务闭环、人工接管与受限场景能力（2026-12-23）**

- **`browser_emulate`**：color_scheme/reduced_motion/forced_colors、online/offline/slow-3g/fast-3g、cpu_rate；只改指定字段，reset 清媒体/网络/CPU，viewport 仍由 resize 独立管理，release/stop/detach 随运行时清除。
- **`browser_downloads`**：`Page.downloadWillBegin/Progress` 只在受控页动作时间窗内记录，按 frame 所属 tab 归属；Chrome downloads 事件只更新已关联记录，工具不列用户既有历史、不读文件；输出的 `File:` 将主目录前缀脱敏为 `~`，其他自定义目录保留。测试 Chrome 的下载目录固定在临时 profile。
- **受保护来源**：设置 `protectedOrigins` 接受逗号/换行分隔的精确 http(s) origin，非法值使启动失败并可见。统一 authorizer 新增动态 `approvalFor`、批准后的内部 `approved` 凭据和 `nested` 展开；动态 ask 不被静态 allow/auto 绕过。Bridge 签发 30 秒、tab+tool 绑定的一次性票据，扩展消费；直接 Bridge 调用无票据同样拒绝，frame 目标保守要求审批。batch 在执行每个受保护步骤前重新签发该步骤票据。
- **`browser_paste_secret`**：每次真实权限问答；动态新鲜审批在权限卡片隐藏“始终允许”，服务端也忽略该 scope。Chrome 要求剪贴板读取文档聚焦，因此批准后短暂打开聚焦的扩展小窗、读取一次、关闭，再经 paste/insertText 写入；不返回内容、长度或字段值，history/审计不含秘密和 selector，clipboard 不变。新增 `clipboardRead`，不申请 clipboardWrite。
- **`browser_batch`**：1–12 个白名单步骤，禁止 batch 嵌套及 navigate/open/evaluate/route/close；宿主先逐步跑 deny/allow/动态审批并把票据保留在展开计划中，Bridge 顺序执行前为每步重新签发一次性票据并逐步写 history。失败、取消、90 秒预算或 main-frame navEpoch 改变即停。
- **`browser_handoff`**：给页面显示纯文本原因与恢复提示，然后走扩展本地 `stops`、detach、`grant.revoke`；paused/blocked 页也可交还（无 debugger 时横幅失败不影响释放）；Bridge 在 shared 模式把 tab 加入排除列表并持久化，标签页不关闭，后续动作拒绝，读者显式 re-grant 才恢复。横幅注入失败不影响停止。未增加全局快捷键。
- **`browser_doctor`**：只读汇总扩展版本、grant/attach、脱敏文档地址、最近 5 个失败请求与控制台错误、pending/route/emulation/trace 状态及本会话最近失败；paused/blocked 页也可诊断，不返回 headers/body，不执行修复。
- **运行期指引**：manifest 启用现有 `systemPrompt` hook，注入快照 → expect/assert → history/doctor → handoff 的短流程，以及未知写操作不自动重试、动作已执行但 expect 失败时也不自动重试；`sessionBlocked` 命中的网页端和非本机会话不注入。
- **响应等待与断言**：新增 `browser_wait_response` 和 `browser_assert`。响应按完整 URL glob、方法、状态与 frame 匹配，可传 `after` 排除旧请求；`browser_assert` 默认从最近一次动作前的网络序号开始匹配（可显式 `after`，`0` 查缓冲历史）；先查最近 250 条网络缓冲再等待，快速响应不会丢。断言复用 `wait_for` 的 text/text_gone/selector/state/url_contains，失败返回 `isError`，不执行任意 JavaScript。
- **动作级 `expect`**：click/fill/press/navigate 可在同一调用里要求响应和页面条件。Bridge 在动作前通过现有网络列表记录序号基线，动作成功后并行等待两类条件；动作失败则不检查 expect；动作成功但条件失败时结果说明动作已执行，history 记 `unverified` / `expectation_failed`。shared 页签内响应只表示序号窗口内匹配，不声称已证明请求与动作的因果关系。
- **结构化失败**：工具错误保留可读消息，并追加 `Failure: {code, action, actionSent, outcome, retryable, hint}`。扩展明确的前置错误标为 `not_sent`；已发送请求的异常、超时与中断标为 `unknown`，写操作不自动重试。
- **动作历史**：`browser_history` 每会话内存保留最近 50 次调用，记录工具、opaque page id、耗时、outcome（含 `unverified`）、code 和 retryable，可限页/只看失败；不记录输入文本、selector、URL、Cookie、headers 或 body，会话删除时清除。
- **版本与验证**：工具数 30 → 39，插件/扩展统一为 1.6.0，所有新增能力最低版本均为 1.6.0。1.5.1 对 wait/assert/expect、handoff/doctor、仿真/下载/batch 均在派发前拒绝，秘密粘贴不能签发票据。相关单元覆盖基线顺序、部分 expect 失败、写操作 unknown 不重试、stale ref 的 not_sent、history 隔离/脱敏、blocked 诊断、shared handoff 排除与 re-grant、动态审批及 nested deny；真实 Chrome 验证快速响应 expect、断言、doctor、横幅/撤权、CSS 媒体、offline/恢复、重命名下载、受保护 deny/allow、batch 两次独立审批、秘密粘贴与受保护脚本审批。新增权限为 `downloads` 和 `clipboardRead`。

**1.5.1：单目标富文本、粘贴兜底与快照过滤（2026-12-22）**

- **单目标 `html`**：`browser_fill_element` 单字段支持 `html` 布尔；`true` 交给 `insert_html` 同路径（需要 contenteditable，且不能同时传 `dialog`），`false`/省略为纯文本，与 `fields[].html` 语义一致；`fields` 批次出现顶层 `html` 时明确报错。
- **`insert_html` 兜底与 `at:"end"`**：paste 未被 `preventDefault` 时回退 `document.execCommand("insertHTML")`（复用已选选区；只有 handled 或 fallback 才算成功）；`replace:false` 默认仍按当前光标/选区插入，新增 `at:"end"` 先折叠到编辑器末尾再插（仅 `replace:false` 有效，需扩展 1.5.1+）。
- **`snapshot_page` 的 `filter`**：一个或多个大小写不敏感子串，匹配控件的 role、tag 或可访问名；支持字符串/数组，先过滤再计数与分页（`offset` 页保留过滤后的全局序号），不做正则避免页面侧 ReDoS；结果头与下一页提示带 filter；需扩展 1.5.1+。工具数仍 30，插件/扩展 1.5.1。

**1.5：快照分页与容器聚焦（2026-12-22）**

- **`snapshot_page` 新增 `root` 与 `offset`**：`root` 接受唯一 CSS 选择器或上一轮快照的元素 ref（ref 随本次快照消费；`root` 内的 ref 从 `e1` 重新编号），只列举该容器内的交互控件；`offset`（0–10000，默认 0）与 `max_elements`（1–500，默认 200）配合分页，`offset` 页保留全局序号（例如第 201 个控件是 `e201`）。`root` / `offset` 需扩展 1.5+；旧扩展仍按原样快照并给出升级提示。
- **尾部控件不再系统性丢失**：候选仍按文档顺序（原生/ARIA 控件在前，`cursor:pointer` / `onclick` 自定义控件随后），但截断输出会给出下一页 `offset`，并提示未列出的控件仍可用 `selector` 或可见文本直接操作——长列表底部的分页器、页脚合计、向导末尾提交按钮可以用 `root` 聚焦或 `offset` 翻到，不再被前 200 项截断挡在门外。缺失/不唯一/非法的 `root` 返回 `BAD_ROOT`，不会清掉已有 ref。
- **`press_key` 逐字键入**：新增 `text`（≤1000 字符，与 `key` 互斥）与 `delay_ms`（0–500 ms，总等待 ≤20 秒）选项，以真实 `Input.dispatchKeyEvent` keydown/keyup 逐字符输入；`\r`/`\n`/`\t` 映射 Enter/Tab，支持 CJK 字符。用于只监听 keydown/keyup 或要求每键延迟的 chips / ng-select / typeahead；`fill_element` 仍是 focus + 原生 setter + input/change（不产生键盘事件），对 ng-select 的 `(input)="filter(...)"` 路径可用。
- **`text_events` 等待 toast**：新增 `text`（子串过滤，≤500 字符）与 `wait_ms`（0–30000 ms）；先查已捕获的环形缓冲（已从 DOM 消失的 toast 仍可命中），没有匹配时再阻塞等待新事件，超时返回普通无匹配结果。动作后单次调用即可等待延迟出现的 1–3 秒 aria-live/toast；服务侧 `timeout_ms` 相应升到 45 秒。
- **控制台等级过滤**：`browser_console_messages` 新增 `level`（`error` / `warning` / `info` / `log` / `debug`，支持单值或数组；`warn`→`warning`、`verbose`/`trace`→`debug`、`console.assert` 计入 `error`；其余 CDP 类型如 `dir`/`dirxml`/`table`/`count`/分组/计时全部归入 `log`），扩展侧先按 `after` 与等级过滤再取最后 `limit` 条，无匹配时输出说明等级。`level` 需扩展 1.5+。
- **`insert_html` 富文本粘贴**：新增 `browser_insert_html`，面向 Quill 等 contenteditable 富文本：focus → `replace` 默认 true 时全选 → 派发合成 `ClipboardEvent("paste")` 同时携带 `text/html` 与 `text/plain`，走编辑器自身 clipboard 路径而不是 `innerHTML` 赋值；等待内容变化（默认 1500ms，可配 0–5000）后回读 `innerHTML`（最多展示 4000 字符）、段落块数、列表数与列表项数。粘贴前在页面内用 DOMParser 消毒：移除 script/style/iframe/form 等标签，去掉 `on*` / `srcdoc` / `formaction` 属性和 `javascript:` / `vbscript:` / `data:` URL。目标必须是 contenteditable；未处理 paste（事件未被 `preventDefault`）时返回 `PASTE_UNHANDLED`，不再用“DOM 变了”兜底。`fill_element` 对 contenteditable 仍是纯文本（`textContent`），返回 `contenteditable: true, paragraphs: 1` 并在输出提示 newlines/lists 被压平、应改用 `browser_insert_html`。反馈里的 `browser_type` 已由 `browser_press_key {text, delay_ms}` 覆盖，不另设重名工具。
- **`fill_element` 统一单字段与批量**：`browser_fill_form_fields` 并入 `browser_fill_element` 并从工具清单移除（工具数 31 → 30）。`fill_element` 既可单字段 `ref/selector + text`，也可 `fields`（1–50 项）批量：每项支持 `value`（string/boolean）、`paths`（文件）、`mode: "text" | "paste" | "keys"` 与 `html` 简写、`delay_ms` / `wait_ms`；`text` 走原生 setter + input/change（contenteditable 仍为纯文本），`paste` 走消毒后的 contenteditable 剪贴板粘贴，`keys` 先全选已有内容再逐字符真实键击（仅限可文本选择的输入或 contenteditable，`number`/`date` 等明确报错并提示改用 `text`，不会清空字段）。每项都会尝试并返回一行 JSON `{"selector","ok","mode","paragraphs"?,"lists"?,"listItems"?,"error"?}`；单项失败不掩盖后续项，存在失败时整体 `isError`，`mode` 还包含文件的 `files`；批量模式不接受 `dialog`（单字段才支持）。旧名 `fill_form_fields` 仍在 bridge 中作为无清单直连兼容入口保留。
- **边界**：`detail: "tree"` 的无障碍大纲仍是整帧范围（`root` / `offset` 只作用于交互控件列表）；工具数 30，扩展/插件版本 1.5.0；真机 e2e 用 600 按钮 + 页脚分页器验证默认截断提示、`offset` 分页拿到尾部 `e601`–`e603` 并点击、`root=ref` / `root=#pager` 聚焦后 ref 从 `e1` 编号并可点击；另验证 `fill_element` 打开 ng-select 风格候选、`press_key(text)` 触发真实 keydown/keyup（含中文字符）、`text_events(wait_ms)` 等到 1.2 秒延迟 toast 且超时/缓冲区命中行为正确、`console_messages(level=...)` 对 error/warning/log/info 与 `console.assert` 的分级过滤、`insert_html` 的段落/列表粘贴/消毒/默认替换/未处理 paste 报错，以及 `fill_element {fields}` 的批量 text/paste/keys 模式、逐项 JSON 结果与部分失败继续执行。

**1.5：等待、离页与粘贴的可靠性（2026-12-21）**

- **等待不再误报**：`browser_wait_for` 与 `browser_text_events(wait_ms)` 期间页面跳转、或服务推送新的授权状态，不再被当成「授权已失效」；授权按 `id` 比较，跳转中的瞬时执行错误会继续等到新文档。
- **批量填表有总预算**：`fill_element {fields}` 的自动等待共用 38 秒，50 秒后不再开始新字段，剩余字段逐项返回失败；服务侧等待 55 秒，已填的结果不会因为整体超时而丢失。
- **`evaluate_script` 只执行一次**：表达式先编译判断再执行，返回函数时才调用它；有副作用的脚本不再跑两遍。
- **对话框应答只对应目标动作**：`fill_element` 先等字段就绪，再设定 `dialog` 应答，等待期间出现的无关弹窗按默认方式取消。
- **未保存的页面**：`browser_navigate_page` 与 `browser_close` 遇到「离开此网站？」时立即返回「仍在原页、未丢弃任何内容」，不再卡满超时；`discard_unsaved: true`（需扩展 1.5+）才会放弃修改。`page: "all"` 关闭时，其余页面照常关闭。下载链接与 204 返回「仍在原页」，不再谎报已导航。
- **粘贴清洗移到扩展的 offscreen 文档**：新增 `offscreen` 权限（无安装警告）。启用 Trusted Types 的页面会拦截 `DOMParser`，CDP 隔离环境也不例外；清洗会重复到结果稳定，避免清洗后再解析又生成危险标签。
- **`keys` 模式拒绝会误触的按键**：单行输入框里的换行会提交表单，制表符会跳到下一个字段，两者都改为明确报错。
- **边界**：工具数仍为 30；升级后需在 `chrome://extensions` 重新加载扩展。

**1.5：开放的 Shadow DOM（2026-12-21）**

- **组件内部可读可操作**：快照、`ref` / `selector` / `text` 定位、点击与遮挡检查、各种填写模式、富文本粘贴、`browser_wait_for`、`browser_read_text`（文本与 HTML）、`browser_text_events` 都会进入嵌套的开放 shadow root。文本按读者看到的顺序输出，插槽内容放在插槽的位置，隐藏内容不输出；HTML 用 `<template shadowrootmode="open">` 表示组件内部，脚本、样式和密码值照旧去掉。
- **选择器规则**：文档自身有匹配时只用文档的匹配，原来唯一的选择器不会因此变得不唯一；文档没有匹配时才查找各个 shadow root。`宿主 >>> 内部` 指定进入哪个组件，快照的 `css` 建议在需要时会给出这种写法。
- **可见性**：收起的 `<details>` 里的控件不再当作可见控件列出。
- **边界**：封闭（closed）的 shadow root 仍不可见。没有 shadow root 的页面走原来的原生路径；1 万个控件的合成页面上，快照从 76 ms 变为 88 ms。没有新参数，工具数仍为 30。

**1.5：新标签页接管与跨域 iframe 的接口模拟（2026-12-21）**

- **动作打开的新标签页会被告知**：点击、按键、脚本等动作进行中或结束后 5 秒内，若该页打开了新标签页（`target=_blank`、`window.open`、先开空窗口再跳转），当次或下一次工具结果会说明。逐页移交模式只给出站点（不含路径和参数）与一次性编号 `t_…`；共享模式直接给出页面编号。
- **接管要明确执行**：`browser_open {"tab": "t_…"}` 只接受本会话动作打开的标签页，10 分钟内有效，标签页关闭或全部停止后失效；接管后等同于本会话用 `browser_open` 打开的页面，可以用 `browser_close` 关闭。扩展侧也会核对该标签页确由动作打开，隐身窗口不接管。
- **来源判定用 `webNavigation`**：`tabs.onCreated` 的 `openerTabId` 在 `window.open` 时缺失，读者按 Ctrl+T 时却会出现，不能作依据。新增的 `webNavigation` 权限与已有的 `tabs` 属于同一条安装警告，升级不会要求重新确认。
- **`browser_route` 覆盖跨域 iframe**：规则同步到所有子会话，嵌套 iframe 也包括在内。有规则时新出现的子框架先暂停、启用拦截后再继续，首个请求也能被模拟；没有规则时不暂停。Worker 会立即放行，它们自己发出的请求不保证被拦截。
- **边界**：按时间窗口归属，用户本人在动作后 5 秒内从同一页面点开的标签页也会被当作动作打开的来报告；其余由用户打开的标签页不报告。工具数仍为 30。

**已记录的已知小问题（不阻塞使用）**

- ~~首次 click 偶尔“报告 clicked 但没生效”~~（1.1 已修）：原因是 `scroll-behavior: smooth` 页面上 `scrollIntoView` 还没停，坐标是旧的。现在滚动用 `behavior: "instant"`，并且点击前要求两次相隔 60ms 读到的方框一致（见下方 auto-wait）。
- 本轮同时修了两件实测确认的问题：**后台标签的滚轮超时**（attach 时 `Emulation.setFocusEmulationEnabled`，否则 `Input.dispatchMouseEvent` 30s 不回）、以及**跨来源导航被多余地暂停/要求确认**（页签即授权，`browser_open` 本就能任意打开 URL；现在导航后更新 `grant.origin` 并保持 active，确认按钮/`pendingOrigin` 已删）。

**首版与设计稿的偏差（历史记录，授权恢复和超时以本节开头的现行规则为准）**

- **授权模型改成「选页签即共享」**（2026-12-19）：原设计的「按会话独占 + read/interactive + 截图/控制台/网络三个开关」全部取消；所有通过会话边界的会话共享已授权页，改用每会话当前页指针表达“这个页签我在用”。理由：选会话+一堆权限开关太劝退，核心体验是“把这一页交出去”。
- 首版只做 15 个工具 + 附件截图（1.1 增到 22 个，1.2 增到 24 个），没有 resources、没有 panel、没有 composer `@`/`+` 引用（设计稿把 composer 列为 fast-follow）、没有投屏。
- 授权**不落盘**：设计稿说「授权记录存插件数据目录」，但验收要求重启后不恢复旧授权，所以 grants 只在内存，配对凭据才持久化；平台已有 `[plugin-audit]` 工具决策日志，没有单独的逐次授权审计文件。
- 占用超时固定为 1 小时空闲（`idleMs`），没做成设置项。
- 可解压加载的 extension ID 随解压路径而定（正式分发/固定 key 没做）；配对时钉住的正是这个 id。
- 在 `--load-extension` 被忽略的正式 Chrome 上无法自动化验证扩展加载；真机脚本因此用 Chrome for Testing。

## 浏览器插件（本地分支 `local/browser-plugin`）

> [连接正在使用的 Chrome](chrome-browser-plugin.md) 记录了另一条产品路线，采用 Chrome 扩展和本机 Bridge。该方案已交付（见上节），下列问题与测试记录针对旧版投屏实现。

旧分支实现了 15 个工具、CDP 客户端和 `screencast` 面板，配套服务和 UI 测试针对该原型。

分支上尚未解决的问题，按发现顺序：

1. **帧率与解码**（已修）：`<img src="data:…">` 在主线程解 JPEG，流的速率超过解码速率就堆积。改成 `createImageBitmap`（线程外解码）+ 只允许一个解码在飞（新帧替换待解码帧）+ 转发帧率 20→12。
2. **画布尺寸**（已修）：画布原来按图片尺寸重建 backing store，流帧（CSS 尺寸）和静止帧（DPR 尺寸）交替时每秒重分配二十次。
3. **页面对话框**（已修）：`alert/confirm/prompt` 会冻住页面渲染器，没人回答就永久停帧。现在订阅 `Page.javascriptDialogOpening` 并回答。
4. **右栏整体失去响应**（部分修）：指针捕获悬挂、面板抛错带倒同一批响应式更新、断流无法与"页面没重绘"区分 —— 三条都已处理（window 拖拽、`ErrorBoundary`、4 秒断流重连）。**但没有拿到可重复的现场**，所以只能算"堵住了已知路径"，不能算"证明已修"。

该原型当时缺少可重复的右栏卡死用例，后续采用了扩展方案。

## 没做的

- **M4**：`entry.kind: "process"`、`~/.agent-strata/plugins/` 扫描、scoped token、安装授权 UI、`iframe` panel kind。契约里的位置都留着（`entry` 是 discriminated union，`McpServer` 的传输面已具备）。
- **`tool.progress` 的最后一跳**：插件 emit → 宿主 → `/stream` → UI 的 store → 行内文本，前四段都有自动化用例（`progress-stream.test.ts` + `plugin-progress.test.ts`）；缺的是"行内真的渲染出百分比"那一段 DOM 断言，因为 `test:ui` 没有挂载整套 transcript 的 harness。
- **面板的进一步交互**：主干的面板契约只有数据面板在用；帧面板的输入（点击、滚轮、键盘、输入法、拖拽、光标）随浏览器插件一起放在 `local/browser-plugin`。
- **Chrome 浏览器插件的后续**：composer 的标签页引用（设计里的 fast-follow）、扩展的商店分发/更新策略/固定扩展 key、真实 ACP agent 读截图的端到端验证、逐次授权的独立审计日志。
- **PTY 的跨 service/app 重启接管**：当前只保证断线、面板卸载和 session/tab 切换后的重连；真正的重启接管需要独立 supervisor。
