# 网页模式把插件交给已有的 OpenCode

日期：2026-12-05　基线：`c75e4b6`（初稿写于变基前的 `5ea4516`，内容相同）　状态：待评估，未实现

## 问题

网页模式（`STRATA_WEB=1`）只连接一个已经在跑的 `opencode serve`，自己不拉起 OpenCode。Strata 的插件（终端、记忆、定时、会话、后台、开发进程）要进模型的工具表，靠的是 OpenCode 进程里的 shim，不是「服务和 OpenCode 在不在同一台机器」。

shim 今天只由桌面壳安装：

- 写入 `<OpenCode 配置>/plugin/strata-shim.ts`，v2 再写 `strata-shim-v2.ts`（`apps/desktop/src-tauri/src/plugin_install.rs`）。
- 服务起来之后写 `<配置>/strata-service.json`，内容是 `http://127.0.0.1:<端口>` 和能力令牌。
- 桌面自己拉起的 OpenCode 还会通过环境变量 `STRATA_SERVICE_URL` / `STRATA_API_TOKEN` 拿到同一对信息。

网页服务不做这两步。因此即使用宿主机上的 `opencode serve`，探测也看不到 Strata 的工具，界面把这台后端标成不支持插件。

shim 找服务的顺序已经定死，本方案不改它：

1. 进程环境里的 `STRATA_SERVICE_URL`（有则同时读 `STRATA_API_TOKEN`）。
2. 否则读 shim 旁边的 `strata-service.json`，并且先 `GET /health`。这一结果在该 OpenCode 进程里只探一次，失败也会被记住。

## 目标

网页服务在能看见 OpenCode 配置目录时，做桌面壳已经在做的安装和握手。已有的 `opencode serve` 重启一次之后，插件工具出现在它的工具表里。

## 非目标

- 不由网页服务再 spawn 一个 OpenCode。机器上已经有的 serve（账号、模型、端口）继续是那一个。
- 不改 shim 的五条约束：无 import、单一 export、没有服务时不注册工具、握手文件加环境变量、加载时不绑定会话。
- 不把「地址是不是回环」改成插件能力的判断。探测到工具表里有 Strata 的工具就是支持；探测没有结果时，仍用现在的回环 / 非回环猜测。
- 不改终端的两条路：连的是回环，就在 Strata 进程里开本地 shell；连的是其它地址，就用 OpenCode 自己的 PTY。同一台机器若用局域网地址去连，终端仍走后者。

## 设计

### 何时安装

只在设置了 `STRATA_OPENCODE_CONFIG_DIR` 时安装。这个变量服务里已经有，用来找全局技能。网页模式没有它就什么都不写。

不默认写 `~/.config/opencode`。网页进程的用户和 `opencode serve` 的用户经常不是同一个，写到错误的家目录等于没装，还可能盖住别人的配置。目录要显式指到那套 OpenCode 实际读取的配置。容器则把宿主机的这个目录挂进来。

桌面壳的安装器不动。两边若指向同一目录，后启动的那次握手会盖住前一次的地址。服务器上没有桌面壳，这只在同一台开发机上同时跑两边时发生。

### 写什么

与桌面壳相同的两个文件，内容来自仓库里的 `plugins/strata-shim.ts` 和 `plugins/strata-shim-v2.ts`：

| API | 写入 | 删掉 |
| --- | --- | --- |
| v2 | 两份都写。v2 服务忽略 v1 文件的加载失败，用 v2 那份 | 无 |
| v1 | 只写 `strata-shim.ts` | `strata-shim-v2.ts`，避免 v1 把对象导出当成插件去加载 |

版本来源，按这个顺序：

1. `STRATA_OPENCODE_API=v1|v2`，操作者已经知道。
2. 否则等这次连接上报的 `apiVersion`，连上再写。

OpenCode 还没连上时不猜。猜错版本会留下一份该服务拒绝加载的文件。

握手文件 `strata-service.json` 与桌面壳同形：`url`、`token`，模式 `0600`。每次启动按当前值重写。OpenCode 已经在跑时不会重读它，所以重写只保证下一次启动读到新内容。

### 令牌和密码分开

浏览器密码是给人的 cookie。shim 只会带 `Authorization: Bearer`。

- 已有 `STRATA_API_TOKEN` 时，握手就用它。
- 没有时，在数据目录生成 `api-token`（与桌面壳同一个文件名，模式 `0600`），下次启动接着用，不每次换新。
- 现有准入不变：配置了密码或令牌时，二者有一个即可。健康检查和 MCP ticket 仍不要求它们。

因此可以只对浏览器设密码，同时让 shim 用令牌。这个令牌和密码一样能调用 API，它是一份凭证，不是给浏览器看的。

### 握手里的地址

`url` 必须是 **OpenCode 进程**能打开的地址，不是网页服务自己看见的监听地址。

- `STRATA_SHIM_URL` 优先。容器里的服务、宿主机上的 OpenCode，就写成宿主机能访问到的那个端口。
- 未设置时写 `http://127.0.0.1:<本次端口>`。两边都在宿主机上、服务又听回环时，这是对的。

容器内部的 `127.0.0.1` 不会出现在握手里，除非操作者显式把它写成 `STRATA_SHIM_URL`。

### 重启一次

shim 是 OpenCode 启动时加载的。握手结果（包括「当时 /health 没应答」）会留在该进程里直到退出。

所以：第一次写完文件之后，把现有的 `opencode serve` 重启一次。之后只重启网页服务，插件还在；改了端口、令牌或 `STRATA_SHIM_URL`，要再重启一次 OpenCode，它才会改去连新地址。

服务在日志里写一行：配置目录、写了哪份 shim、握手地址、以及「需要重启 OpenCode 一次」。不替操作者重启那个进程。

## 部署时对应的两种摆法

**同一台宿主机，`bun run web`。** `STRATA_OPENCODE_CONFIG_DIR` 指向这套 OpenCode 的配置（通常是 `~/.config/opencode`）。不设 `STRATA_SHIM_URL`。重启一次 `opencode serve`。

**网页服务在容器里，OpenCode 在宿主机。** 把宿主机的 OpenCode 配置目录挂进容器，`STRATA_OPENCODE_CONFIG_DIR` 指到挂载点。`STRATA_SHIM_URL` 写成 OpenCode 能访问的发布地址。重启一次宿主机上的 `opencode serve`。

两种摆法都不新增 OpenCode 进程。`STRATA_OPENCODE_URL` 仍是「去连哪一个已经在跑的 serve」。

## 怎样算做成了

- 未设置 `STRATA_OPENCODE_CONFIG_DIR` 时，配置目录里的文件与启动前一致。
- 设了目录且版本为 v2：两份 shim 都在，`strata-service.json` 的 `url` 和 `token` 与本次启动一致，文件模式是 `0600`。
- 版本为 v1：只有 v1 shim，v2 文件不在。
- 只设了密码、没设 `STRATA_API_TOKEN`：数据目录里有稳定的 `api-token`，用它带 Bearer 可以调用 `/plugins/tools`，用密码 cookie 也可以。
- 连上一个加载了 shim 的 OpenCode 之后，`/connections` 里该连接的 `plugins` 为 true，不论 `baseUrl` 是不是回环。
- 桌面壳的安装和握手测试仍然按原来的断言通过。

## 要拍板的点

1. **只在显式目录时安装**，还是在网页模式且默认 `~/.config/opencode` 可写时也装。本方案选前者，避免写错用户。
2. **不自动重启 OpenCode。** 若希望服务在写完后打一声现成的重启命令，那是另一步，本方案不含。
3. **生成的 `api-token` 与桌面壳同名、放在数据目录。** 两边不会同时写同一个数据目录；若会，需要另换文件名。
4. **握手文件的属主。** `0600` 只对写它的用户可读。容器里的服务以容器内 uid 写入挂载目录，宿主机上的 `opencode serve` 若是另一个用户，就读不到 `strata-service.json`，shim 静默不注册工具。要么让操作者把容器 uid 对齐到 OpenCode 的用户，要么允许配置文件模式（例如 `0640` 加共用组），并在日志里写出文件属主，免得「装了却没有工具」查不出原因。
5. **握手里放什么令牌。** 现在的设计复用全权限 API 令牌，它会落在宿主机的 OpenCode 配置目录里，任何能读该目录的进程都拿到整套 API。shim 只需要插件相关的端点；另发一枚只认这些端点的令牌，泄露面就只剩插件。代价是服务端多一条准入规则。
