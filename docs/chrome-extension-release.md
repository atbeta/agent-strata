# Chrome 扩展分发：先内部安装，Chrome Web Store 暂缓

> **当前决定（2026-12-19）**：首次发版只走内部渠道——扩展随桌面应用安装，用户在 Chrome 里用「加载已解压的扩展程序」。Chrome Web Store 申请推迟到功能稳定后再做。下面第 3 节的商店文案、权限理由、隐私披露和测试步骤保留备用，不是现在的发版阻塞；商店草稿和它给的公钥（`extension/store-key.txt`）已经留下，本地扩展 ID 已固定。

- **首发只给核心用户**：`browser` 插件保持 `default: "disabled"`；全新安装不列出 `browser_*` 工具、不响应插件路由，启用入口只在「设置 → 插件 → Chrome 浏览器」里由读者自己打开。开关的选择跨重启保留。
- **内部渠道（已完成）**：扩展随桌面应用安装包发布。`build.rs` 编译时把 `extension/dist` 的每个文件通过 `include_bytes!` 嵌进 shell；**进程启动时、Tauri 创建任何窗口之前**（`main()` 第一件事）就写到应用数据目录下的 `chrome-extension/`（默认 `~/.agent-strata/chrome-extension`，Windows 是 `%USERPROFILE%\.agent-strata\chrome-extension`），`setup` 和设置页的每次 `chrome_extension_folder` / `open_chrome_extension_folder` 调用会再幂等复验一次。`install()` 有进程内互斥锁，写完校验 `manifest.json` 存在，失败会返回错误而不是把空目录当成功；设置页显示的是失败的原始错误而不是一直停在「正在准备…」。设置 → 插件 → Chrome 浏览器 会显示路径、`打开扩展目录`、`复制路径`，并在插件运行时给出「加载已解压的扩展程序」三步。
- **Chrome 应用商店（待上传）**：`bun run extension` 会同时在 `packages/plugin-browser/extension/` 输出可上传的 zip（文件在压缩包根部，不含外层目录）。本文下半部分是提交时所需的文案、权限理由、隐私披露和测试步骤。

## 1. 内部安装的机制

```text
bun run extension
   └─ packages/plugin-browser/extension/dist/{manifest.json,background.js,...,icons/*}
        └─ apps/desktop/src-tauri/build.rs  (每次 Rust 构建前也会自动跑一次)
             └─ $OUT_DIR/extension_files.rs  (每个文件的 include_bytes!)
                  └─ src/chrome_extension.rs：install() 写到 <dataDir>/chrome-extension
                       ├─ setup() 启动时写一次
                       └─ Tauri 命令 chrome_extension_folder / open_chrome_extension_folder
                            └─ BrowserSettings 的「安装 Chrome 扩展」区域
```

- 写入是逐文件比较、临时文件 + rename 的：内容没变的文件不动；变了的整文件替换，Chrome 不会读到半个脚本。空目录会被补齐，缺文件（含 `manifest.json`）会被恢复；`install()` 有 Rust 用例（`cargo test` 里的 `chrome_extension::tests`，含空目录修复与并发调用）。
- 目录放在**用户数据目录**而不是应用包内：Chrome 记住的是载入时的绝对路径，`tauri dev`、安装位置、macOS App Translocation 都会改变包内路径；稳定目录让 app 更新只需要在 `chrome://extensions` 点一次「重新加载」。
- 未开商店 key 前，Chrome 用「绝对路径」推导 unpacked 扩展 ID。路径稳定 → 同一台机器上 ID 稳定，配对照常；不同机器 ID 不同也没有关系（每台机器各自配对）。拿到商店条目的公钥后按下节对齐成商店 ID。
- 打包链：`.github/workflows/ci.yml` 的 check job 跑 `bun run extension`（顺带验证 zip）；rust job 和 `desktop-release.yml` 也各跑一次（`build.rs` 里还有兜底，单独跑 `cargo test` 也会自动构建）。
- 限制（都是「加载已解压」的固有代价）：需要开开发者模式；app 更新后要手点重新加载；没有静默更新。扩展的 `chrome.storage.local`（配对 token、clientId、停止时间戳）不受影响，不需要重新配对——除非 ID 因换 key 改变。

## 2. 让内部 ID 和商店 ID 对齐（官方流程）

Chrome 商店条目的 ID 由**该条目自己的公钥**决定。正确顺序不是自己生成一把 key，而是：

1. 在 Chrome Web Store 开发者后台 `Add new item`，上传当前 `bun run extension` 产出的 zip（**不发布**，只建草稿）。
2. 打开该条目的 **Package** 标签 → **View public key**。复制 `BEGIN/END PUBLIC KEY` 之间的 base64（去掉换行）。
3. 写入 `packages/plugin-browser/extension/store-key.txt`（一行 base64）。
4. `bun run extension`。`build.ts` 会把这个值注入 `dist/manifest.json` 的 `key` 字段。**上传用的 store zip 会去掉 `key`**（Chrome Web Store 会拒：清单文件中不得包含 “key” 字段），商店条目自身的 Package 页已经持有这把公钥。此后本地 `dist/` 加载的扩展 ID = 商店条目 ID。
5. 已经装过内部版的机器：`chrome://extensions` 移除旧的 unpacked 项 → 对同一个 `chrome-extension/` 目录重新「加载已解压的扩展程序」。ID 变了，需要重新配对一次；之后两条渠道的 ID 一致，不再变化。
6. 以后提交新版本照旧上传 `strata-extension-<version>.zip`（不带 `key`）；`dist/` 继续带 `key` 给本地加载用。如果换了大版本公钥，以控制台 **View public key** 为准，改 `store-key.txt` 重建，重复第 5 步。

引用：[Chrome `manifest.key` 文档](https://developer.chrome.com/docs/extensions/reference/manifest/key)（「Keep a consistent extension ID」）。

## 3. （以后）Chrome Web Store 申请：填写清单

前置：开启两步验证的 Google 账号、Chrome Web Store 开发者账号（一次性注册费，以控制台为准）、一个公开可访问的隐私政策 URL、支持链接、桌面端下载地址、录屏。下面带 `⟨待填⟩` 的要在提交当天换成真实地址。

### 3.1 文案

- **Item name**：`Strata Handoff`（中文语境写作「Strata 交接」；扩展 prod_name 与 Chrome 内显示名保持 `Strata Handoff`，App 的插件目录仍按能力叫「Chrome 浏览器」）
- **Short description（≤132 字符）**：`Hand a Chrome tab to your Agent Strata session: read, click, type and screenshot it. Local only.`
  中文（如添加 zh 本地化）：`把正在使用的 Chrome 标签页交给 Agent Strata 会话：读取、点击、填写、截图。仅在本机工作。`
- **Category**：Developer Tools
- **Language**：English（如果控制台支持多语言，再补中文）
- **Detailed description**：

```text
Strata Handoff connects Chrome to the Agent Strata desktop app on the same computer. Nothing is shared with Strata until you explicitly hand a tab to a session.

· Hand a tab over from Chrome's right-click menu, or authorize one from Strata's settings page.
· One click hands over a tab; every local session can use it. No per-session picker, no permission checkboxes.
· An authorized tab can be read, clicked, typed into, screenshotted, and checked for console and network diagnostics.
· Each session remembers the page it last used; browser_tabs marks it as that session's current page.
· No Chrome tab-group chip is added. A controlled tab is shown by a small dot on the extension's own toolbar badge and in its popup page list.
· Navigation to another origin stays in the same tab grant; reloading invalidates old element references.
· Stop from Chrome's popup or right-click menu. Stop takes effect in the extension even if the desktop app is not responding; tabs stay open.
· Local file uploads (explicit paths only) and in-page script execution are available through Agent Strata's tools on authorized tabs; incognito windows and browser-internal pages are not supported.
· Data stays on this machine: the extension talks only to Strata's local service (loopback WebSocket). No analytics, no ads, no third-party servers.

Requires the Agent Strata desktop app (free) for pairing. Without it the extension does nothing.
```

- **Screenshots**：至少 1 张 1280×800（或在控制台要求的尺寸内）：①设置 → 插件 → Chrome 浏览器 的配对与授权页面；②Chrome 右键菜单「交给 Agent Strata」与 popup 里的一键授权；③popup 里已授权页面与「全部停止」；④一次真实会话里 `browser_snapshot_page` 的工具结果。**别用设计稿/合成图冒充真实界面**——审核会对照。
- **Small promotional image**：440×280（可选，按控制台要求）。
- **Privacy policy URL**：把 [chrome-extension-privacy-policy.md](chrome-extension-privacy-policy.md) 发布为公开网页后的地址 `⟨待填⟩`。
- **Support URL**：`⟨待填，例如仓库 issues⟩`；**Homepage URL**：Agent Strata 产品页 `⟨待填⟩`。

### 3.2 权限理由（Permission justification，逐项粘贴）

- **debugger**
  `The extension only uses chrome.debugger on a tab the user has explicitly handed to Agent Strata (Chrome right-click → Hand to Agent Strata, or the extension popup / settings page). That authorization is per tab and shared by the local sessions the user runs; there is no session picker or permission checkbox. On that tab it reads the accessibility structure, captures screenshots, reads console/network diagnostics, attaches explicit local files to file inputs/drop zones, runs requested page scripts, and dispatches real mouse/keyboard input for the agent. It never attaches to a tab the user did not hand over. It detaches when the user stops/releases the page, disables the plugin, or on disconnect. Stop in Chrome takes effect in the extension even if the desktop app is unreachable. Without debugger these operations are not possible for a tab the user chose to share.`
- **tabs**
  `Lists the titles and URLs of the user's normal http(s) tabs so the reader (only the reader; not the AI) can choose which tab to hand over. Incognito and chrome:// pages are excluded. An agent only ever sees tabs the reader has handed to Agent Strata; such a tab is shared by the local sessions that pass the local-only session gate.`
- **storage**
  `Stores the pairing credential issued by the local Strata service, a random install id, and the local "stopped" timestamps. These stay in chrome.storage.local on this machine.`
- **alarms**
  `Wakes the MV3 service worker every 30 seconds to reconnect the local WebSocket after Chrome suspends it.`
- **contextMenus**
  `Adds the right-click entries “Hand to Agent Strata…”, “stop & release this page” and “stop all automation”.`
- **webNavigation**
  `Learns which page opened a new tab (onCreatedNavigationTarget only), so that when the agent's own action on a handed-over tab opens another tab, the agent can be told and can ask to take it over. Only tabs opened from a handed-over tab during the agent's action or within 5 seconds after it are reported; all other events are ignored, and no browsing history is recorded.`
- **offscreen**
  `Creates a short-lived offscreen document (reason DOM_PARSER) to clean HTML the agent pastes into a rich-text editor: scripts, frames, event handlers and script URLs are removed before the HTML reaches the page. A service worker has no DOM parser, and the page's own parser can be blocked by its Trusted Types policy. The document loads no remote content and closes when the paste is prepared.`
- **downloads**
  `Confirms only downloads newly triggered by an agent action on an authorized tab. CDP events are associated with the tab and action time window; Chrome download events update only those records. The extension returns the file name/path, state and byte counts to the local service. It does not list unrelated download history or read downloaded file contents.`
- **clipboardRead**
  `After a fresh user approval for each paste, a short-lived focused extension window reads the current text clipboard once so a password or token can be pasted without exposing it to the agent. The value is used directly for that paste and is absent from tool input/output, action history and audit logs. The clipboard is not changed and no clipboardWrite permission is requested.`
- **Host permissions**: none requested. **Remote code**: no — everything is bundled; no script is loaded from a server. **Web-accessible resources**: none.

### 3.3 Privacy practices 标签

- **Single purpose**：`Let the reader hand selected Chrome tabs to Agent Strata on the same computer and let their sessions read and operate them.`
- **需要勾选的数据类型**：Website content、Web history、User activity。（按控制台当时的分类为准；页面结构、截图、console/network 摘要、标签标题和 URL 都可能经过这里。）
- **说明文字（Data usage）**：

```text
The extension processes tab titles/URLs to show the tab picker, and page content the user explicitly grants (page structure, transient UI notices, screenshots, console messages, and network summaries/details). When requested on an authorized tab, network request/response headers (which may include cookies) and text/JSON response bodies (cached in memory up to 512 KB per item) can be read, and explicit local files named by the user's session can be attached to file inputs or drop zones on that page. It sends page diagnostics only to the Agent Strata service on the same computer over a loopback WebSocket. The desktop app stores tool results in the local session record and, when the user runs a conversation, includes them in that conversation's context for the AI model provider the user has configured. The developer does not receive or sell this data, and does not use it for advertising, analytics or any unrelated purpose. Password-field values are never collected.
```

- 隐私政策里要跟这里说的是同一件事（下面这份文件可直接发布）。
- 确认「不向第三方出售数据」「不用于与单一用途无关的目的」「不用于信用评估」等承诺。

### 3.4 Test instructions（给审核员）

```text
Strata Handoff cannot be tried without the Agent Strata desktop app (free, macOS/Windows/Linux): ⟨下载地址⟩. A 60-second walkthrough video: ⟨链接⟩.

1. Install and open Agent Strata. Open Settings → Plugins → Chrome browser. Turn on "Chrome browser" and press "Generate pairing code".
2. Install Strata Handoff. Open its popup, keep the service address 127.0.0.1:7700, enter the pairing code, press Pair.
3. Open any http(s) page (e.g. https://example.com) and right-click → "Hand to Agent Strata". One click is the whole grant: no session picker and no permission checkboxes.
4. In the desktop app open any session and send: "Call browser_snapshot_page on the page and tell me its interactive elements." Approve the permission prompt if it appears. The tool returns a list of elements with refs; browser_tabs marks this session's current page.
5. Stop: right-click the page → "Agent Strata: stop & release this page", or open the popup → "Stop everything". Further browser tool calls are refused until the page is granted again; the tab stays open.

The extension is also usable on macOS/Windows in the same way. No remote code, no third-party network requests: the only connection is ws://127.0.0.1:7700/plugins/browser/bridge (or the configured local port).
```

### 3.5 可见性与审核

- **Visibility = Public**（公开）：审核通过后会出现在 Chrome Web Store 搜索结果里。想先在圈子内验证，也可以在 Distribution 临时改选 **Unlisted**（不搜得到、但拿到链接可装），通过后再切回 Public——切换后重新发布，通常要再过一次发布审核。
- 提交前先把草稿按第 2 节拿到公钥、重建并重传 **不带 `key` 的 zip**（`bun run extension` 的产物本来就会去掉它；别再手工把 `key` 塞回上传包）。
- 审核重点/预期：`debugger` + `tabs` 是最需要解释的两项（上面已写到「一次做扎实」）；找得到可试用的桌面端下载地址和测试步骤，会显著减少来回。
- 通过后把商店链接（`https://chromewebstore.google.com/detail/...`）填进 `apps/desktop/ui/src/browser-api.ts` 的 `CHROME_EXTENSION_STORE_URL`，设置页会自动出现「从 Chrome 应用商店安装」。

### 3.6 提交日 TODO 清单

- [ ] 注册/登录 Chrome Web Store 开发者账号（两步验证已开）
- [ ] 上传 zip 建草稿，Package → View public key → 写 `store-key.txt` → `bun run extension` → 重新上传 **不带 key** 的 zip
- [ ] 填 3.1 文案和截图
- [ ] 隐私政策发布为公网 URL 并填进 Privacy 标签
- [ ] 权限理由 3.2 逐项粘贴
- [ ] 填 3.4 Test instructions，录 60 秒视频
- [ ] Visibility 选 Public（想先验证也可以先 Unlisted 再切 Public），提交
- [ ] 通过后填 `CHROME_EXTENSION_STORE_URL`，发版
