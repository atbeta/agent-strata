# Agent Strata 如何连接正在使用的 Chrome

**推荐方案 1，由 Strata 维护 Chrome 扩展和本机连接服务（Bridge）。** 让用户把已登录的标签页交给指定会话，在 Chrome 里看见谁在操作，随时停止并收回页面。方案 2 通过 Chrome 官方的 Model Context Protocol（MCP）服务自动连接，留作高级调试备选。两条路线都能使用现有登录状态，决定取舍的是多会话协作和用户在浏览器里的控制权。

> 本文记录产品与架构建议，供桌面端、插件和服务开发者评审。代码基线为 `main` 的 `04d0b369`（v0.50.3）。**2026-12-18 更新：方案 1 已按本文落地**——实现、偏差与验证命令见 [plugin-platform-status.md](plugin-platform-status.md) 的「Chrome 浏览器插件（连接正在使用的 Chrome）已落地」一节。**2026-12-19 再改**：产品决定把授权简化为「选标签页即可、所有可用会话共享、不再分只读/可操作和截图/控制台/网络开关；每会话记住它的当前页」；随后又增加「逐页移交（strict）」与「共享所有标签页（shared，新配对默认）」两种模式，并让 grants 随同一 Chrome 运行（`browserSessionId`）在断线/插件重启/service 重启后恢复、取消 1 小时闲置回收。下文关于「按会话」「只读/可操作」「单独授权」的段落是原始设计依据，已不适用，以 status 为准。

## 用户如何交出并收回一个标签页

假设你已经在 Chrome 登录测试后台，想让「前端排错」会话查明保存按钮为何失效，同时让「回归测试」会话检查本地开发页面。

1. 在 **设置 → 插件 → Chrome 浏览器** 启用插件。安装 Strata 扩展后，在扩展弹窗中输入桌面端生成的一次性配对码。两端显示已连接，此时会话还看不到任何页面。
2. 在「前端排错」的 **+ → 引用 Chrome 标签页** 或 `@` 菜单选中后台页面。也可以在 Chrome 右键选择 **交给 Agent Strata**，再选择目标会话。发送前确认页面、会话和只读或可操作权限。
3. 会话先读取页面结构。需要复现点击、检查失败请求时，界面说明将执行的动作和会返回的数据。扩展默认保留原窗口，后台操作不主动切换焦点；不新建标签组（标签组 chip 太占标签栏），受控页只用工具栏扩展图标上的小圆点标识。
4. 「回归测试」可在另一个标签页并行工作。Agent 新建的页面按会话分组。若两个会话都想操作同一页，后来的会话收到占用提示，等待释放或请求用户移交。
5. 在 Chrome 扩展弹窗或 Strata 中点 **停止并释放**，立即阻止后续动作，保留原标签页。**全部停止** 对所有会话生效。已经提交到网站的操作无法靠停止撤销。

浏览器负责显示页面。Strata 展示连接状态、页面归属、最近动作和按需截图。首版不做实时投屏，也不要求用户再登录一个由 Strata 启动的 Chrome。composer 的标签页引用分期交付，首版授权经设置页与 Chrome 右键完成。

## 为什么选择扩展

比较时优先考虑日常协作、可见性、撤权和调试能力。开发用时不参与排序。

| 决策项 | 方案 1 · Strata 扩展 + 本机 Bridge | 方案 2 · Chrome DevTools MCP 自动连接 |
| --- | --- | --- |
| 使用已有登录状态 | 在安装扩展的 Chrome 配置中操作指定页 | 连接用户允许调试的 Chrome 实例 |
| 首次使用与重连 | 安装扩展、配对，凭据有效时可自动重连 | Chrome 144+ 开启远程调试，连接时由 Chrome 请求用户许可 |
| 授权粒度 | 逐页交给指定会话，只读与可操作分开 | 连接许可覆盖整个 profile：全部标签页、Cookie 与存储，没有逐页授权 |
| 数据外发 | 无第三方遥测，审计脱敏 | 官方服务默认向 Google 上报用量统计、向 CrUX 发送性能追踪 URL，需 `--no-usage-statistics`、`--no-performance-crux` 显式关闭 |
| 从浏览器交付任务 | 可增加右键入口、会话选择器和选区引用 | 自动连接本身没有 Strata 的右键入口 |
| 多会话并发 | 服务与扩展可同时检查页面归属，浏览器内可显示会话分组 | 宿主也可实现独占管理，需另做浏览器内的归属展示与接管入口 |
| 操作中止 | 扩展可在本机服务失联时独立停止执行 | 可断开调试连接，逐会话停止需要宿主实现 |
| 调试能力 | `chrome.debugger` 仅开放部分 Chrome DevTools Protocol（CDP）域 | 适合深入调试，具体能力取决于官方工具集 |
| 维护成本 | 需维护扩展发布、权限说明、协议版本和跨平台兼容 | 可跟随官方服务更新，需管理运行环境和连接授权 |

方案 1 的主要代价是长期维护两端。即使采用方案 2，要在 Chrome 内提供 Strata 右键入口和独立停止按钮，仍要维护扩展。因此主线只维护一种连接方式，避免两个控制端争用同一页面。

若未来主要场景变成性能追踪，或扩展缺少必需的 CDP 域，再评估官方方案。官方 [自动连接方案](https://developer.chrome.com/docs/devtools/agents/use-cases/auto-connect)需要在 `chrome://inspect/#remote-debugging` 开启调试。Chrome 136 起，[默认用户数据目录会忽略传统远程调试启动参数](https://developer.chrome.com/blog/remote-debugging-port)，不能假设日常 Chrome 已开放 9222 端口。

扩展侧能力可查阅 Chrome 的 [debugger](https://developer.chrome.com/docs/extensions/reference/api/debugger)、[tabs](https://developer.chrome.com/docs/extensions/reference/api/tabs) 和 [contextMenus](https://developer.chrome.com/docs/extensions/reference/api/contextMenus) 文档。企业策略、受限页面和调试器冲突都可能阻止附着，界面需要解释原因。

扩展侧有三件实现事实要提前算进去。MV3 的后台是 service worker，空闲会被 Chrome 回收；WebSocket 活跃可以延寿（Chrome 116+），但保活与重连必须按 SW 生命周期设计，上游的 offscreen 文档说明这是实际踩过的坑。附着时 Chrome 显示「正在调试此浏览器」提示条，用户可一键取消——正好是浏览器内的接管入口。商店对 `debugger` 权限的警告文案会影响安装转化，分发渠道决策要把它算进去。

## 哪些实现值得复用

### DSH Chrome Use

[dsh-chrome-use](https://github.com/tao1020/dsh-chrome-use) 采用 MIT 许可。[现有扩展](https://chromewebstore.google.com/detail/dsh-chrome-use/anobmlnjdeahldefeikjdmmnckphpdhc)和 Bridge 展示了配对、重连、标签页独占和多宿主操作的可行设计。优先评估复用配对协议、动作参数校验、页面快照、并发测试和控件测试页（11 组控件，覆盖 iframe、阴影 DOM 与页面对话框）。引入源码前固定版本，审查依赖和数据流，保留许可及版权声明。

上游的[独立 JSON 运行器](https://github.com/tao1020/dsh-chrome-use/blob/main/docs/standalone-runner.md)用常驻 Node.js 进程逐行收发 JSON。[运行器源码](https://github.com/tao1020/dsh-chrome-use/blob/main/scripts/dev.mjs)允许调用方传入 `owner`。它没有提供 MCP 工具发现，直接安装 npm 包不会让 Strata 获得浏览器工具。

正式产品由 Strata 维护扩展身份、更新渠道、配对凭据和协议。目标是把 Bridge 编进现有 Bun 服务，让安装包在没有系统 Node.js 的机器上运行。上游运行器可作联调参考，其并发、取消和打包行为仍需单独检验。不要沿用允许宿主访问全部普通标签页的配对语义。

### 仓库里的旧浏览器插件

[插件平台原方案](plugin-platform.md)第 5 节描述了由插件启动 Chrome、管理独立配置并在右栏投屏的路径。[平台现状](plugin-platform-status.md)记录了右栏失去响应的问题。旧实现留在本地分支 `local/browser-plugin`，本次查看的提交为 `406954a4`。其他克隆可能没有这个分支。

| 历史代码 | 对本方案的价值 |
| --- | --- |
| `packages/plugin-browser/src/snapshot.ts` | 复用元素引用、快照和动作结果校验的设计 |
| `src/manager.ts` 与 `test/browser.test.ts` | 参考会话清理、断线处理、外部标签页只释放的规则及测试 |
| `src/cdp.ts` 与旧版 `attach` | 参考协议语义。旧版依赖调试端口并遍历页面，新实现只附着已授权页 |
| 右栏帧流、虚拟视口和输入转发 | 不纳入本方案。无需为侧栏调整用户页面的尺寸或转发鼠标键盘事件 |

## 组件如何分工

浏览器连接由运行在用户电脑上的 Strata Service 持有。OpenCode 和支持 Agent Client Protocol（ACP）的后端共用同一套工具策略。扩展独立检查页面归属和停止状态。

```text
OpenCode v1/v2                  ACP Agent
      │ Strata shim                  │ MCP
      └──────────────┬───────────────┘
                     ▼
         本机 Service · 插件宿主与审批
                     │
Strata 桌面端  ↔  plugin-browser · 会话授权与 Bridge
                     │ 已认证的本机 WebSocket
                     ▼
             Strata Chrome 扩展
              ├─ 右键菜单、工具栏小圆点、停止按钮
              └─ chrome.debugger → 已授权的标签页
```

| 代码位置 | 现有能力与需要补齐的部分 |
| --- | --- |
| [插件 SDK](../packages/plugin-sdk/src/index.ts) 和 [内置插件注册表](../packages/service/src/plugins/builtin.ts) | 新增 `@agent-strata/plugin-browser`，默认关闭（host 对 `default: "disabled"` 有一等支持，memory 插件是先例）。沿用工具、图片附件、设置、会话回收和停用接口 |
| [插件宿主](../packages/service/src/plugins/host.ts) | 复用审批、超时、取消和网络目标检查。插件另行校验页面授权、当前来源和占用者 |
| [插件 WS 分发](../packages/service/src/plugins/upgrade.ts) 和 [会话票据](../packages/service/src/plugins/tickets.ts) | Bridge 复用现有服务端口的 WS 升级路径，不另开端口、不改 shell。`host.upgrade` 不做认证，回环、身份与凭据校验在插件内完成；配对凭据参照票据模式独立铸造 |
| [OpenCode v1](../plugins/strata-shim.ts) 和 [v2](../plugins/strata-shim-v2.ts) | 已有工具注册和附件映射。v1 工具表在加载时一次性注册（memory 等现有插件同样如此），v2 逐轮刷新；不为刷新改动面向全部用户的 shim，产品语义写明「启用后新会话生效」 |
| [ACP 的 MCP 接口](../packages/service/src/plugins/mcp.ts) | HTTP 工具路由已返回附件，是 service 的 execute 接线把它丢弃、MCP 只包文本。补透传、图片内容映射和大小限制；对结果形状是纯增量，现有纯文本插件行为不变，由 ACP 与插件平台用例兜底。未支持图片的后端应提示模型无法查看截图 |
| [插件设置](../apps/desktop/ui/src/plugin-settings-registry.tsx) 和 [输入框](../apps/desktop/ui/src/session-composer.tsx) | 首版做设置页的配对、撤销、会话授权与 Chrome 右键移交；composer 的 `@`/`+` 引用要扩触发类型，属热路径且与在途改动同文件，作为 fast-follow 分期落地。页面选择列表只在本机界面展示 |
| [桌面服务构建](../scripts/build-sidecar.ts) | 打包由 import 驱动，无需改构建脚本；不捆绑浏览器二进制，更新增量小。验证 Bun 编译产物中的连接、重连和关闭，检查安装包能否独立运行 |

Bridge 复用现有 service 端口的插件 WS 升级路径，不另开端口。service 在 web 模式可能绑定非回环地址，「只监听回环」由插件在 `upgrade()` 内强制：校验对端是回环地址、`Origin` 是配对时钉死的扩展 ID（unpacked 开发版的 ID 不同）、`Host` 防 DNS rebinding。Bridge 使用独立凭据，双方完成认证并协商协议版本。不要向扩展发放 Strata 的全局服务令牌。空闲时通过事件更新状态，不持续抓图、读取 DOM 或轮询全部标签页。

## 配对、授权和占用分别保证什么

**配对只确认设备上的两个程序可以通信。** 扩展拥有较广的调试权限，产品必须在每次请求时核对授权。工具栏小圆点只用于展示，无法隔离同一 Chrome 配置里的账号、Cookie 或网站存储。

| 层次 | 允许的行为 | 失效条件 |
| --- | --- | --- |
| 配对 | 本机服务和指定扩展交换控制消息。配对码短时有效、只用一次 | 撤销配对后旧凭据失效，自动重连停止 |
| 授权 | 用户把某个页面以只读或可操作模式交给特定会话。截图和调试数据单独控制 | 撤权、跨来源导航、页面关闭、会话删除或插件停用 |
| 独占 | 一个会话可持有多个页面，同一页面同时只属于一个会话。不同页面可以并行 | 主动释放、用户移交、连接中断或占用超时 |
| 动作 | 每个动作绑定会话、连接、页面和当前文档版本。执行前再次核验 | 页面刷新使旧元素引用失效，停止使排队中的动作失效 |

服务从可信调用上下文取得会话身份，禁止模型自报 `owner`。标签页编号、粘贴的引用或对话历史都不能单独授予权限。跨来源导航保持授权（页签即授权；确认来源已取消），新窗口与弹出的登录页不继承原页权限：会话的动作进行中或结束后 5 秒内由该页打开的新标签页，结果里只报告它的站点和一个一次性编号，该会话用 `browser_open` 的 `tab` 参数明确接管后才获得授权；其他标签页不报告，也不能这样接管。

切换会话只改变当前查看的任务，后台会话可以继续操作自己的页面。当前 [`sessionEnded` 调用点](../packages/service/src/session-routes.ts)覆盖会话删除，不能据此推断关掉分屏就会释放页面。需另外处理主动停止、超时、扩展断开和进程退出（进程退出有 host `stopAll` → 插件 `shutdown` 的现成钩子）。重连后仅恢复通信，重新确认页面归属，禁止重放未确认的写操作。

### 首版工具与数据边界

第一版让 Agent 能读取指定页面、复现问题、核对结果并交还控制权。工具名沿用平台的 `browser_*` 约定。

| 工具建议 | 允许范围 |
| --- | --- |
| `browser_status`、`browser_tabs` | 仅返回连接状态及本会话已获授权的页面，隐藏其他标签页的标题与网址 |
| `browser_snapshot_page`、`browser_wait_for` | 返回受限长度的页面结构、可交互元素引用和等待结果，过滤密码及敏感输入值 |
| `browser_click_element`、`browser_fill_element`、`browser_press_key`、`browser_scroll_page` | 限已授权的可操作页面。拒绝过期引用，动作后重新核对页面状态 |
| `browser_open`、`browser_navigate_page` | 只允许普通 HTTP(S) 页面。校验目标地址，导航后更新 grant.origin |
| `browser_take_screenshot`、`browser_console_messages`、`browser_network` | 按需授权。截图可能包含私人内容。网络列表默认只返回方法、脱敏路径、状态和耗时；传 `seq` 取单请求详情时返回完整 URL（含 query）、请求/响应头与 body（可能含 Cookie 等敏感值，工具说明已标注，body 按 `max_chars` 截断、二进制只报字节数） |
| `browser_release`、`browser_close` | 可释放本会话持有的页面。关闭仅限该会话创建的页面，用户原有页面始终保留 |

首版排除任意 JavaScript 执行、原始 CDP 命令、凭据读取、文件上传、隐身窗口和浏览器内部页面。

> 1.1（2026-12-19）放开了其中的 JavaScript 执行：`browser_evaluate_script` 风险级别为 `exec`，走统一权限（读者全局默认允许或显式规则才放行）；同时加了 `browser_read_text`、`browser_resize`、`browser_route`/`browser_unroute`（只作用于本标签页，不写 Chrome cookie jar）、`browser_record_trace`、`browser_save_pdf`。
>
> 1.4（2026-12-21）补齐了跨源 iframe（OOPIF）定向（`browser_list_frames` 与 `fN:` 引用）、显式路径文件上传与拖拽（`browser_set_files`、`browser_drop_files`，配合企业内网/DLP 边界放行本机文件，支持空数组清空）、批量填表（`browser_fill_form_fields`）、瞬态文本被动捕获（`browser_text_events`）、标签页激活（`browser_activate`）、快照重名消歧与 `detail` 模式、XHR/Fetch 响应体主动 LRU 缓存、以及元素级/JPEG/WebP 截图。原始 CDP 命令、凭据读取、HttpOnly cookie 写入仍不做；独立 `run_code` 工具暂不引入（页面脚本由 `browser_evaluate_script` 覆盖，后续按产品拍板再议）。细节见 [plugin-platform-status.md](plugin-platform-status.md) 的「1.4」一节。
>
> 1.5（2026-12-22）补齐长页面快照的可达性与输入/等待/控制台/富文本细节：`browser_snapshot_page` 新增 `root`（唯一 CSS 选择器或上一轮快照的元素 ref）与 `offset`（0–10000）参数，可分页读取超过 `max_elements`（默认 200）的长列表，或只快照一个容器；截断输出会给出下一页 `offset`，并提示可用 `selector` / 可见文本直接定位未列出的控件。`root` 内 ref 从 `e1` 重新编号，`offset` 页保留全局序号（如 `e201`）；`detail: "tree"` 的无障碍大纲仍是整帧范围。`browser_press_key` 新增 `text`（≤1000 字符）与 `delay_ms`（0–500 ms）逐字真实按键输入；`browser_text_events` 新增 `text` 子串过滤与 `wait_ms`（≤30000 ms）阻塞等待（先查已捕获缓冲，再等新事件）；`browser_console_messages` 新增 `level` 过滤（`error` / `warning` / `info` / `log` / `debug`，可传单值或数组）；新增 `browser_insert_html` 通过合成 `paste`（`text/html` + `text/plain`）向 contenteditable 富文本编辑器插入经消毒的段落/列表 HTML（非 `innerHTML` 赋值），返回段落/列表计数与 innerHTML；`browser_fill_form_fields` 并入 `browser_fill_element` 的 `fields` 批量模式（`mode: text|paste|keys`、逐项 JSON 结果）。这些新增参数/工具需要扩展 1.5+。细节见 [plugin-platform-status.md](plugin-platform-status.md) 的「1.5」一节。
>
> 1.5 同时修正了可靠性：等待跨越页面跳转、批量填表总预算、页面脚本只执行一次、对话框应答只对应目标动作；`browser_navigate_page` 与 `browser_close` 遇到未保存的修改会留在原页并说明，`discard_unsaved: true` 才放弃修改；富文本清洗移到扩展的 offscreen 文档（新增 `offscreen` 权限），启用 Trusted Types 的页面也能粘贴。细节见 [plugin-platform-status.md](plugin-platform-status.md) 的「1.5：等待、离页与粘贴的可靠性」一节。
>
> 1.5 还支持开放的 Shadow DOM：快照、定位、填写、等待、读取和提示捕获都能进入 Web Components；选择器在文档自身没有匹配时才查找组件内部，`宿主 >>> 内部` 可指定组件。封闭的 shadow root 仍不可见。细节见 [plugin-platform-status.md](plugin-platform-status.md) 的「1.5：开放的 Shadow DOM」一节。
>
> 1.5 起，动作打开新标签页时会在结果里说明，并可用 `browser_open {tab}` 接管；`browser_route` 覆盖跨域 iframe，包括它们最早发出的请求。新增 `webNavigation` 权限。细节见 [plugin-platform-status.md](plugin-platform-status.md) 的「1.5：新标签页接管与跨域 iframe 的接口模拟」一节。
>
> 1.5.1（2026-12-22）对齐四个一致性细节：`browser_fill_element` 单目标新增 `html: true`（`text` 按富文本 HTML 走 `insert_html` 的消毒 + 剪贴板粘贴路径，`html:false` 仍为纯文本；`fields` 用每项 `html`）；`browser_insert_html` 在页面未处理 paste 时回退 `document.execCommand("insertHTML")`（无 paste 监听的 contenteditable 也可用），并新增 `at: "end"`（配合 `replace:false` 追加到编辑器末尾；默认 `caret` 为当前光标/选区插入）；`browser_snapshot_page` 新增 `filter`（role / tag / 可访问名的大小写不敏感子串过滤，字符串或数组，`offset`/`max_elements` 基于过滤后的集合；不做正则避免 ReDoS）。`at` / `filter` 需扩展 1.5.1+。
>
> 1.6（2026-12-23）补任务闭环与恢复：新增 `browser_wait_response`（完整 URL glob、方法、状态、frame、`after` 序号、最长 30 秒等待，先查已有缓冲再等新响应，结果不带 headers/body）与 `browser_assert`（页面条件与响应条件共用等待语义，未满足返回 `isError`）；`click_element` / `fill_element` / `press_key` / `navigate_page` 新增 `expect`，动作前先记录网络序号基线，再并行验证响应与页面条件。新增 `browser_history`，每会话内存保留最近 50 次调用的工具、页面、耗时、结果和错误码，不记录输入正文、selector、URL、Cookie、headers 或 body。所有抛出的工具失败保留可读消息并追加 `Failure: {code, action, actionSent, outcome, retryable, hint}`；已发出或结果未知的写操作禁止自动重试，明确的前置错误（如 stale ref）标为 `not_sent`。这些能力与后续人工接管、场景能力同属一次 1.6.0 发布。
>
> 同一 1.6 发布补人工接管与只读诊断：新增 `browser_handoff`，在页面顶部显示纯文本原因后复用扩展本地停止、detach 和撤权路径；shared 模式下该页持续排除，只有读者显式重新授权才能恢复，标签页保持打开。新增 `browser_doctor`，可诊断 paused/blocked 页，汇总扩展、grant、attach、文档、最近失败请求、控制台错误和会话 history，返回 network/console 的 seq 指针，不自动修复。插件通过现有 `systemPrompt` hook 注入简短工作流（快照 → 动作 expect → assert；失败查 history/doctor；人工步骤 handoff；结果未知不重试），网页端和远程后端会话不注入。人工接管与诊断不使用独立版本门槛，1.6.0 即可使用。
>
> 同一 1.6 发布补受限场景能力：新增 `browser_emulate`（媒体、offline/弱网、CPU，按 tab 隔离，reset/release/stop/detach 恢复，不复位 viewport）、`browser_downloads`（CDP 按 frame + 动作时间窗关联，只查询匹配下载 id，不列既有历史、不读文件内容）、`browser_paste_secret` 和白名单 `browser_batch`。插件新增 `protectedOrigins` 精确 origin 设置；统一 authorizer 支持插件动态审批、批准后的一次性内部凭据及嵌套调用展开，HTTP/MCP 共用。受保护写入/脚本必须新鲜审批，Bridge 签发 30 秒、绑定 tab/tool 的票据，扩展动作前消费；framed 动作保守审批。秘密粘贴每次强制审批，短暂打开聚焦的扩展小窗满足 Chrome 剪贴板读取限制，内容不进参数、结果、history 或审计。batch 最多 12 步、总预算 90 秒，宿主先逐步执行策略/审批，再顺序执行，失败、取消或导航即停。扩展新增 `downloads` 与 `clipboardRead` 权限，不申请 clipboardWrite。工具数 30 → 39，扩展/插件统一为 1.6.0，所有新增能力的最低扩展版本均为 1.6.0。
>
> 1.6.2（2026-12-23）修复契约漂移与输入路由缺陷：`browser_console_messages.level` 对齐 schema 与 bridge（接受 `all`/`debug`/`warn`/`verbose` 单值或非空数组，默认/`all` 均为不过滤）；`browser_route` 的 `json` 兼容预序列化 JSON 字符串（合法 JSON 字符串原样发送、不再二次编码，普通字符串编码为 JSON 字符串），拒绝 `json`+`body` 同传，`body` 默认 `text/plain`，`action` 缺省为 `fulfill`，`method` 真正按 HTTP 方法过滤（大小写不敏感，需扩展 1.6.2+，旧扩展直接拒绝而不扩大拦截）；`browser_press_key` 对全选（`ctrl+a`/`meta+a`）及 `copy`/`cut`/`paste`/`undo`/`redo` 标准组合键通过 CDP `commands` 执行浏览器编辑命令（1.6.2+，同时保留可信 keydown）；`browser_batch` 要求动作参数包在 `step.input` 内，描述与 systemPrompt 给出显式示例，动作缺目标/缺参在执行任何步骤前统一预检并以 `isError` 返回（不再产生部分副作用）；`browser_drag_element` 支持 `expect`、报告是否观察到 DOM `drop` 事件、先把目标滚入视口再滚源并重读目标坐标。`validateBrowserToolInput` 补齐 `type`/`enum`/`required`/`anyOf`/`oneOf` 校验（`fill_element.fields[].value` 非 string/boolean、`snapshot_page.filter` 非 string/string[] 均在预检拒绝），HTTP 直调与 agent 运行时 schema 接受集合一致；`browser_batch` 预检前按各步骤目标工具的 schema 将嵌套 `input` 中被弱模型加引号的整数/数字/布尔字面量（如 `"400"`）恢复为原始类型（`string` 字段与 `"true"` 这类存在 string|boolean 歧义的值不盲转，仍交严格校验），审批展开与执行共用同一份归一化参数；`pluginRoute` 对授权阶段抛出的 4xx 业务错误返回对应状态码与干净消息，不再逃逸成带 `BrowserError:` 前缀的 500。
>
> 1.6 复核修正（2026-12-23）：`browser_downloads` 展示的 `File:` 仅把主目录前缀脱敏为 `~`，其他自定义目录原样保留；`browser_assert` 的响应条件默认只匹配最近一次动作之后的请求，可用 `after` 指定序号（`0` 可查缓冲历史）；动作成功但 `expect` 失败时明确提示动作已执行，history 记为 `unverified` / `expectation_failed`；paused/blocked 页也可 `browser_handoff` 释放；`browser_batch` 在每一步执行前重新签发一次性审批票据，避免 30 秒票据被前面步骤、确认或等待耗掉；动态要求新鲜审批的权限卡片不再显示“始终允许”。
>
>
> **升级提示（扩展需刷新到 1.6.2）**：桌面应用升级只会把新版扩展文件写入 `<dataDir>/chrome-extension`，Chrome 里已加载的 unpacked 扩展不会自动重载。升级后请到 `chrome://extensions` 找到 Agent Handoff 扩展点一次「重新加载」（或直接重启 Chrome）。在刷新前，旧 1.6.1 扩展上只有两类调用会被版本门槛拦下并返回 `extension_outdated`（409，`actionSent:false`，消息内明确提示去 `chrome://extensions` 刷新）：一是 `press_key` 的 `ctrl`/`meta` 加 `a`/`c`/`x`/`v`/`z`（含 `shift+z`）/`y` 原生编辑组合键（改走 keydown `commands` 参数，只发一次 keydown，不再像 1.6.1 裸按键那样全选失效；其他普通按键与 `text` 输入不受影响）；二是 `browser_route` 新增的 `method` 参数（0.57.0 尚无此参数，老调用不传它不受影响）。发布说明或升级引导中应提醒用户完成这一次刷新。
> **运行边界与硬约束**：
> - **后台标签节流**：Chrome 会节流未激活/隐藏标签页的 `requestAnimationFrame` 与定时器。附着时默认开启 `Emulation.setFocusEmulationEnabled` 以维持基本交互，但做视觉/过渡/动画时序校验前应调用 `browser_activate` 将标签页切到前台。
> - **被动观测不回溯**：`browser_text_events`、`browser_network`、`browser_console_messages` 仅记录附着（attach）之后发生的事件，无法回溯首次附着前的页面历史（用 `browser_open` 新开页签会先附着再导航，因此包含首屏）。
> - **调试器独占（DevTools 冲突）**：Chrome 的 `chrome.debugger` 同一标签页只允许一个调试器附着；若用户在同一标签页打开 DevTools，扩展会被迫分离，需关闭 DevTools 后重试。
> - **权限边界**：工具策略中的自动批准不能扩大页面授权。点击和按键也可能提交数据，无法判断后果的写操作应暂停，请用户确认或接管。停止后如动作结果未知，显示「结果未确认」，不自动重试。

网页文字与控制台内容按外部输入处理，不能据此扩大工具权限。页面快照和截图可能进入模型上下文及会话记录，授权界面应说明数据去向。审计只记会话、操作类型、脱敏来源、授权决定和结果。配对凭据、输入正文、Cookie、请求头和响应正文不得进入审计日志。

本机桌面会话共享同一套标签页授权，包括目标自动续跑、定时任务及其子会话。逐页移交模式下，只有手动移交或会话打开的标签页可用。共享模式下，所有普通 HTTP(S) 标签页自动加入。受保护站点的写入和脚本执行、剪贴板秘密粘贴仍需逐次确认，超时拒绝。服务端拒绝网页端、远程后端和来源不明的会话。

## 对现有安装的影响

已启用插件的用户升级后，已有的标签页授权也适用于本机目标自动续跑和定时任务。原有授权模式保持不变。

- **默认关闭，随版本静默发布。** 升级后只多一个关闭的设置条目：无新工具、无提示词注入、无路由与 WS 端点——host 只转发运行中的插件。出厂即关与禁用边界（工具表为空、路由 404、数据保留）已有 memory 插件的用例先例。
- **无迁移、无新端口、无 shell 改动。** 配对凭据与授权记录存插件自有数据目录，不动 events.db；Bridge 复用现有端口；不捆绑浏览器二进制，更新增量小。回滚就是设置里的开关：禁用后工具与路由消失、数据保留，重新启用恢复；降级到旧版本无视插件目录，无害。
- **共享路径的行为改动只有 MCP 附件透传一处**，对结果形状纯增量，现有纯文本插件不受影响；注册表与设置组件是加行，composer 引用分期落地，避开在途改动与热路径回归。
- **扩展是独立制品。** 商店审核与 app 发布解耦，协议版本协商兜住扩展与服务的版本错配；未安装扩展的用户，浏览器环境不受任何影响。

## 交付验收

用已登录的测试账号和可控站点验收下列行为。任一越权、误关标签页或停止后仍执行新动作的情况都阻止发布。

| 场景 | 通过条件 |
| --- | --- |
| 首次配对与撤销 | 默认关闭。过期码、重复使用的码及撤销后的旧凭据均无法连接。配对后未授权的会话看不到页面 |
| 存量安装升级 | 默认关闭升级后无新工具、注入与路由；禁用后工具与路由消失、数据保留，重新启用恢复 |
| 两会话并发 | A、B 在不同页面独立操作。同页竞争只允许一方成功。即使知道对方的页面编号也无法读取、点击或关闭 |
| 导航与刷新 | 刷新后旧引用失效。弹窗和调试器被占用时停止后续动作，界面解释如何恢复 |
| 浏览器内接管 | 在 Chrome 点「全部停止」后，即使桌面端无响应，扩展也拒绝排队和新到的动作。用户原有页面仍在 |
| 崩溃与重启 | 重启 Chrome 或服务可恢复已配对连接。不会重发提交、恢复旧授权或占用错误的页面 |
| 数据与后端 | 两版 OpenCode 和 ACP 分别验证文本、截图和取消。未获授权的远程、自动化及子会话均被拒绝 |
| 安装与运行 | 在无系统 Node.js 的干净环境测试正式安装包。核对扩展版本不匹配、端口冲突、后台不抢焦点、空闲无帧流 |

发布前还需确定扩展分发渠道与更新策略（含商店审核周期）、支持的 Chrome 和操作系统版本、多 Chrome profile 的配对与授权粒度、占用超时时间、截图大小与保留期限，以及 ACP 图片兼容范围。MV3 后台保活与重连、Bun 编译产物里的 WS 行为是最早的两个验证项。以上是待验证项，不能从上游扩展已有的能力直接推断 Strata 已支持。
