# Computer Use 插件：Windows 验证与接入方案

> 状态：P0 的 WinForms 受控样例已通过；P1 已完成记事本、计算器真机实测。UIA 语义操作、稳定控件定位和截图可用；`send-input` 输入中英文混合文本在中文 IME 下不可靠。本文是插件设计草案，尚无已发布插件。验证环境为 Windows 11 x64，基线为 Microsoft WinApp CLI v0.8.0（Public Preview）。

目标是让 Agent 能在**用户选定的本机窗口**内观察、操作并核对结果。例如：启动刚编译的应用，打开设置，修改测试值，重新读取控件确认结果，再把发现的问题交回编码会话。

先用 Windows UI Automation（UIA）读取控件并执行语义动作，控件不可用时再考虑原生输入和视觉定位。不要先做全桌面遥控、实时视频流或绑定某家模型的推理循环。

## 1. P0：拿到 Windows 机器后从这里开始

**先验证执行器，不需要安装 Agent Strata、Bun、.NET SDK 或配置模型。** 依次跑 1.1–1.4，把结果填到第 2 节。P0 只证明这台机器上的 CLI 能力，不证明插件、授权隔离或模型看图已可用。

### 快速检查：在 Windows 桌面双击运行

本次测试机已准备好便携版 CLI 和启动入口。SSH 下实测 `ui list-windows --json` 退出 0，但 Session 0 的 `UserInteractive` 为 false，窗口数组为空；Explorer 在另一个会话。**成功退出不代表看到了用户桌面。** 请从已登录、已解锁的 Windows 桌面双击 `Strata Computer P0.cmd`，不用管理员提权。不要点击测试窗中的 Verify；手动关闭测试窗可中止。无需先开记事本或计算器。

[验证脚本](../scripts/probe-computer-windows.ps1) 只针对自己新建的 WinForms 窗口，读取嵌套控件、写入并读回带随机标记的中文、调用按钮、等待界面响应、保存窗口 PNG。每次在 `%LOCALAPPDATA%\StrataComputerP0\run-<标记>` 写入独立的 `report.json`、各步骤 JSON 和 stderr。`pending_visual_check` 表示程序化检查已通过，还要打开 `window.png` 确认文字和 `Verified` 后的标记一致，只有测试窗，没有黑图或额外窗口。`failed` 或缺少报告均不算通过。结果留在本机，不要上传完整桌面。

在另一台机器复现：先按 1.1 校验 x64 发行包，在新的 `%LOCALAPPDATA%\StrataComputerP0` 目录中放置完整解压内容（确保 `bin\winapp.exe` 存在），把 `.ps1` 放在该目录根下，将 [启动脚本](../scripts/probe-computer-windows.cmd) 复制到桌面。脚本固定核对 v0.8.0 x64 的 EXE 摘要，不能用 ZIP 摘要替代。此项只测受控样例，不代替 1.2–1.4 的真实应用验证。

### 首轮实测：受控样例通过（`8efd01dd`）

Windows 11 x64 虚拟机，PowerShell 7.7.1，WinApp CLI 0.8.0。以下是同一次运行的结果，不是多次平均值。原始 `report.json` 保持 `pending_visual_check`；截图已另行人工核对，不改写脚本输出。

| 步骤 | 本次耗时 | 核验结果 |
| --- | ---: | --- |
| 初次 / 写入后 `inspect` | 731 / 511 ms | 同一窗口均读出 10 个节点，能定位 `StrataInput` 和 `StrataVerify` |
| `set-value` / `get-value` | 349 / 221 ms | 读回 `Strata 中文验证 8efd01dd`，与测试窗口中的实际文本一致 |
| `invoke` / `wait-for` | 388 / 589 ms | `InvokePattern` 触发一次按钮回调，随后找到 `Verified 8efd01dd` |
| `screenshot` | 541 ms | PNG 为 944 × 424，中文可读，标题、正文和结果标记一致，仅含测试窗口 |

7 次 CLI 调用均退出 0，脚本记录的分步耗时之和为 3,330 ms，包含进程启动和等待，不是 UIA 引擎净耗时或模型端到端延迟。**这次验证的是语义写入和调用，不是物理键鼠、输入法或模型看图。** 下一步按 1.2–1.4 验证真实应用。

两个接口细节会影响插件设计：

- **选择器**：`inspect` 给出的 `selector` 是 `StrataInput`、`StrataVerify`，动作响应的 `elementId` 却分别是 `txt-stratainput-48c3`、`btn-strataverify-4711`。后续定位用新快照的 `selector`，不要假设响应中的 `elementId` 与它相等。
- **坐标**：样例报告 `dpiAwareness=unaware`、`windowDpi=96`、`scale=1`，UIA 的物理屏幕窗口框为 972 × 438，和 944 × 424 的 PNG 不同。尚未分离窗口边框、裁剪与 DPI 的影响。不能从 `scale` 推断屏幕缩放，也不能把截图像素直接加到窗口原点；视觉点击仍需单独验证。

### 第二轮：真实应用一键验证（`Strata Computer P1.cmd`）

测试机桌面另有 [P1 启动脚本](../scripts/probe-computer-p1.cmd)，对应 [验证脚本](../scripts/probe-computer-p1.ps1)。先关闭所有记事本和计算器窗口；脚本发现已有进程会直接停止，不会接管或关闭既有窗口。双击后不要用鼠标键盘，也不要手动关闭弹出的应用。它只操作自己启动的一个临时 `.txt` 文件和一个新计算器实例，结果写入 `%LOCALAPPDATA%\StrataComputerP0\run-p1-<标记>`。

覆盖范围：

| 对象 | 验证点 | 判定方式 |
| --- | --- | --- |
| Windows 记事本 | 空测试文件、编辑器控件定位、`set-value` 中文往返 | 命令退出码和 `get-value` 精确读回，不以“命令成功”代替结果 |
| Windows 记事本 | `send-keys --verbatim` 中文输入 | `send-input` 与默认 `post-message` 分开测试、分开记录，分别截图 |
| Windows 记事本 | 测试后清理 | 优先程序化清空，必要时用 `ctrl+a delete` 兜底，避免关闭时误保存 |
| Windows 计算器 | `AutomationId` 定位、清零、依次调用 7 和 2 | 读取 `CalculatorResults`，确认显示尾数从 0 到 7 再到 72 |
| Windows 计算器 | 截图 | 分别保存默认窗口捕获和 `--capture-screen` 捕获，人工核对是否黑图、裁剪或包含额外内容 |

`pending_visual_check` 仍需要人工打开 PNG 复核；`completed_with_failures` 也是有价值的兼容性结果，不能改写为通过。动态显示控件的 slug 可能随文本变化（例如结果显示区），本轮计算器动作使用稳定的 `AutomationId`；这会直接影响插件快照引用的设计。

首轮 P1 还暴露了一个 Windows 11 应用别名问题：`notepad.exe` 返回的是启动器 PID，不是拥有窗口的商店版 Notepad 进程；用启动器 PID 查询窗口会一直得到空数组。脚本已改为启动后重新附着真实 `notepad` 进程，并使用固定隔离文件 `notepad-p1-input.txt`；该文件即使测试异常中断也会保留，避免会话恢复机制因文件被删除而弹出“找不到文件”。这也是正式插件必须处理的边界：不能假设启动句柄、真实进程和顶层窗口属于同一个 PID。

### P1 首轮实测：真实应用结果（`02eacae3`）

Windows 11 x64 虚拟机，中文界面，默认键盘布局 `00000804`（简体中文），显示器为 192 DPI / 200% 缩放。报告通过 SSH 读取时控制台可能把中文显示成乱码，底层 JSON 是正确 UTF-8。以下截图均已人工核对。

| 对象 / 步骤 | 结果 | 实测结论 |
| --- | --- | --- |
| 记事本附着与控件树 | ✅ | 重新解析到真实 `notepad` 进程；编辑器类型为 `Document`，名称 `文本编辑器`，本次 selector 为 `doc-48c7`。标签页版记事本未暴露可依赖的稳定编辑器 `AutomationId`。 |
| 记事本 `set-value` | ✅ | `SetValue 中文验证 02eacae3` 精确写入并读回；随后空字符串清空也成功。 |
| 记事本 `post-message` 文本 | ✅ | `PostMessage 中文输入 02eacae3` 完整写入、精确读回，截图和状态栏字符数一致。命令把目标从顶层 HWND `656058` 重定向到已聚焦子 HWND `525280`。这不代表所有 WinUI/XAML 应用都接受 posted input，仍需按应用验证。 |
| 记事本 `send-input` 文本 | ❌ | 命令退出 0，但实际文本稳定停留在 `K中文输入 0采茶戏而`，不是期望的 `Keyboard 中文输入 02eacae3`。截图确认不是读早了。不能把这个命令的退出码当作文本输入成功。 |
| 计算器语义输入 | ✅ | `num7Button`、`num2Button`、`CalculatorResults` 等稳定 `AutomationId` 可用；清零、按 7、按 2 后，结果尾数依次为 `0 → 7 → 72`。 |
| 计算器默认截图 | ✅ | PNG 1604 × 1267，仅窗口内容，结果 `72` 清晰可读。 |
| 计算器 `--capture-screen` | ✅ 降级 | PNG 1626 × 1278，结果可读，但包含窗口边缘外的桌面/阴影；不能当成严格窗口裁剪图，也不能直接拿它的像素做窗口内坐标。 |

这轮单次样本中，真实应用的 CLI 调用大致为：`inspect` 约 0.9 秒，值读写约 0.22–0.27 秒，文本注入约 0.48 秒，截图约 0.35–0.45 秒。它不是常驻执行器性能数据，但再次说明正式版需要评估 SDK 常驻进程。

`send-input` 失败的根因基本可以确定是输入法，而不是 WinApp 进程提前退出。v0.8.0 对能由当前键盘布局映射的字符使用虚拟键事件，只有无法映射的字符才使用 Unicode packet。ASCII 字母数字因此会经过中文 IME 的组合/提交流程，和直接注入的 CJK Unicode 字符交错后形成错误文本。源码中分段、15ms 节流和前台漂移检查只保证事件注入与目标前台归属，不保证应用如何把键事件解释成文本。由此得出两条插件约束：

1. **文本输入和按键输入必须拆开。** `computer_type` 只有在能精确读回验证时才开放，优先使用 `set-value`；`computer_key` 用于 `ctrl+a`、Enter、Tab 等快捷键或导航键，设计上走 `send-input` 但仍需单独真机验证；不要把大段自由文本交给它。
2. **所有可变文本输入都要以后置观察为准。** 命令退出 0 只表示事件被注入或消息已投递，不表示文本正确。读回不一致时报告失败，禁止自动重试，否则可能重复输入或继续污染 IME 组合状态。

这次结果仍支持继续开发插件：快照、稳定引用、语义调用、值写入/读回和窗口截图已经覆盖真实应用。自由文本键盘输入属于受限能力，不进入首版默认能力范围。

### 1.1 准备干净环境

- 使用本机已解锁的交互桌面、普通权限的 PowerShell 7 终端。记录 Windows 版本（`winver`）、系统语言、显示器数量、每屏缩放和目标应用版本。不要使用断开的远程桌面或无人值守服务。
- 用专门的测试账户或无真实数据的环境。手动打开一个**独立的新记事本窗口**，只留一个空白标签页；确认没有恢复出来的旧文档、对话框或其他记事本窗口。再打开计算器，切到标准模式并手动清零。不要以管理员身份启动目标应用。
- 所有代码块在**同一个 PowerShell 7 会话**按顺序执行。每次只跑当前步骤；任一校验失败先停下，记录错误，不要盲目继续输入。以下目录在系统临时区，每次新建，不覆盖旧结果。

```powershell
if ($PSVersionTable.PSVersion.Major -lt 7) { throw '请改用 PowerShell 7' }
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$root = Join-Path $env:TEMP ('strata-computer-' + [guid]::NewGuid().ToString('N'))
$null = New-Item -ItemType Directory -Path $root
$zip = Join-Path $root 'winappcli-x64.zip'
$url = 'https://github.com/microsoft/winappCli/releases/download/v0.8.0/winappcli-x64.zip'
Invoke-WebRequest -Uri $url -OutFile $zip -ErrorAction Stop
$sha = '67a8e1d39421a5ef5309c7017327c6a70ea6215a0e56e47ec22a7e9ec3b914e6'
if ((Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash -ne $sha) { throw '发行包校验失败，停止' }
$bin = Join-Path $root 'bin'
Expand-Archive -LiteralPath $zip -DestinationPath $bin -ErrorAction Stop
$exe = @(Get-ChildItem -LiteralPath $bin -Recurse -File -Filter winapp.exe)
if ($exe.Count -ne 1) { throw '未定位到唯一的 winapp.exe，请检查发行包' }
$winapp = $exe[0].FullName
$root
& $winapp ui --help
```

预期能看到 UI 子命令。摘要取自 [v0.8.0 发行页](https://github.com/microsoft/winappCli/releases/tag/v0.8.0) 的 x64 ZIP，不适用于 ARM64 或其他版本。下载受限时可手动把同一个包放到 `$zip`，从 `$sha` 开始继续；不跳过校验。不需要修改 PATH、开启 Sandbox 或调整 UAC。

### 1.2 选定窗口，读出真实控件

```powershell
& $winapp ui list-windows -a notepad
& $winapp ui list-windows -a calculator
```

核对标题和进程，分别抄下目标窗口的十进制 HWND（窗口句柄，不是 PID）。如果按名称没找到，运行 `& $winapp ui list-windows` 在本机辨认；不要分享完整窗口列表。窗口重开后要重新选取。下方函数只用于手动验证：分别保存标准输出和错误输出，避免错误文本混进 JSON。

```powershell
$note = Read-Host '空白记事本 HWND'
$calc = Read-Host '标准计算器 HWND'
if ($note -notmatch '^[1-9][0-9]*$' -or $calc -notmatch '^[1-9][0-9]*$' -or $note -eq $calc) { throw '窗口句柄无效' }
function Invoke-UiJson([string]$Name, [string[]]$Argv) {
    $outFile = Join-Path $root "$Name.json"
    $errFile = Join-Path $root "$Name.stderr.txt"
    & $winapp ui @Argv --json 1> $outFile 2> $errFile
    $code = $LASTEXITCODE
    if ($code -ne 0) { throw "winapp exit=$code，检查 $errFile 和 $outFile" }
    Get-Content -LiteralPath $outFile -Raw -Encoding utf8 | ConvertFrom-Json -ErrorAction Stop
}
function Get-UiNode($Nodes) {
    foreach ($node in $Nodes) {
        $node
        if ($node.children) { Get-UiNode $node.children }
    }
}
$tree = Invoke-UiJson 'note-before' @('inspect', '-w', $note, '--depth', '8')
$tree.windows | Format-Table hwnd,title,windowDpi,scale,elementCount
Get-UiNode $tree.windows.elements | Format-Table selector,type,name,isEditable,isEnabled,isOffscreen
```

v0.8.0 的结构是 `windows[].elements[]`，不是顶层 `elements`；`elements` 只是根节点，需递归展开 `children`。先核对 `hwnd`、标题和窗口数量，再找正文编辑区（常见类型 `Document` 或 `Edit`），复制它的 **selector**，不是显示名、坐标或示例编号。表格截断可打开 `$root` 下的 JSON。若发现额外窗口，先处理弹窗再重新检查。不要靠猜测选择第一个文本框。

### 1.3 写入中文，等待、读回并截图

`set-value` 会**替换**控件内容。仅对刚刚核对的空白测试正文执行。以下检查把 UIA 写入、值回读和图片分开，便于定位失败环节。

```powershell
$editor = Read-Host '粘贴正文 selector'
if ([string]::IsNullOrWhiteSpace($editor)) { throw '缺少正文 selector' }
$before = Invoke-UiJson 'note-empty' @('get-value', $editor, '-w', $note)
if ($before.text -isnot [string] -or $before.text.Trim().Length -ne 0) { throw '无法确认正文为空，停止' }
$sample = 'Strata 中文验证 123'
Invoke-UiJson 'note-write' @('set-value', $editor, $sample, '-w', $note)
```

如果明确报告控件不支持程序化赋值，先检查窗口和正文依然为空，重新 `inspect` 确认 selector。只在此情况下单独执行下面的**替代步骤**，成功写入过就跳过。它验证文字输入，不代表所有快捷键或输入法组合均兼容。

```powershell
Invoke-UiJson 'note-type' @('send-keys', $sample, '--verbatim', '--target', $editor, '-w', $note)
```

如果结果未知、焦点变化或出现弹窗，先人工检查，禁止自动重试。写入后继续：

```powershell
Invoke-UiJson 'note-wait' @('wait-for', $editor, '--value', $sample, '--contains', '--timeout', '5000', '-w', $note)
$after = Invoke-UiJson 'note-after' @('get-value', $editor, '-w', $note)
if ($after.text -isnot [string] -or $after.text.TrimEnd("`r", "`n") -cne $sample) { throw '正文与期望不一致' }
$png = Join-Path $root 'note.png'
Invoke-UiJson 'note-shot' @('screenshot', '-w', $note, '--output', $png)
Get-Item -LiteralPath $png | Select-Object FullName,Length
```

手动打开 PNG，核对中文字形、正文只出现一次、图像不是黑屏或旧帧，且没有无关应用。`screenshot --json` 返回文件信息而不是图片内容。`-w` 也可能把从属对话框和提示窗拼成一张图；不要把这张图的坐标直接当成桌面坐标。若读回失败，仍可单独检查截图，但不能把肉眼可见记作程序化读回通过。

### 1.4 在计算器验证按钮调用和结果变化

```powershell
$buttons = Invoke-UiJson 'calc-before' @('inspect', '-w', $calc, '--depth', '10')
$buttons.windows | Format-Table hwnd,title,elementCount
Get-UiNode $buttons.windows.elements | Format-Table selector,type,name,isInvokable
```

核对窗口和初始结果 `0`，选数字 **7** 的按钮，不要选文本标签。使用本机输出的 selector，不依赖中文或英文按钮名。

```powershell
$seven = Read-Host '数字 7 按钮的 selector'
if ([string]::IsNullOrWhiteSpace($seven)) { throw '缺少按钮 selector' }
Invoke-UiJson 'calc-press' @('invoke', $seven, '-w', $calc)
$result = Invoke-UiJson 'calc-after' @('inspect', '-w', $calc, '--depth', '10')
Get-UiNode $result.windows.elements | Format-Table selector,type,name
```

预期计算器显示从 `0` 变为 `7`，新快照的**结果区域**也反映这一变化。数字键本身一直有 `7`，不能用「整份 JSON 包含 7」判定成功。若结果未暴露在 `name` 中，找结果控件的 selector 用 `get-value` 读回并记录。结束后手动关闭测试窗口，确认没有真实文档再丢弃测试文本；`$root` 里的截图、窗口标题、正文和错误均视为敏感，仅保留必要的脱敏记录，不提交仓库。

## 2. 怎么判定是否值得继续

每项标记「通过 / 降级 / 失败 / 未测」，同时记录预期和实际现象。命令退出码为零不等于界面操作成功。

| 场景 | 通过条件 | 如何处理偏差 |
| --- | --- | --- |
| P0 必测：窗口和 UIA | 两个目标均能按 HWND 识别，快照能定位正文、按钮和结果 | 检查语言、窗口归属、弹窗、树深；不要退回全桌面搜索后直接操作 |
| P0 必测：中文 | 仅目标正文出现一次测试串，能准确读回 | `set-value` 可用而 `send-input` 文本受 IME 影响时，文本输入记为受限能力；快捷键与自由文本分开判定 |
| P0 必测：语义操作 | `invoke` 后显示和结果控件都从 0 变 7 | 区分未执行、状态尚未更新、无法读取结果 |
| P0 必测：截图 | 图像可读、内容最新、范围符合预期 | 黑图、拼图、遮挡泄露分别记录；不得自动改截整个桌面 |
| 扩展：DPI 和多屏 | 100% / 150% 下重复观察，移动到副屏后重新采样 | 记录 `windowDpi`、`scale`、坐标原点；无副屏记未测 |
| 扩展：实际开发应用 | 在 WPF、Electron、Tauri/WebView2 样例中读取设置并修改测试值，重新打开设置核对 | 自绘区域没有可用控件时，标记为需视觉辅助，不虚报 UIA 成功 |
| 扩展：失效和超时 | 关闭测试窗口后旧句柄只做只读检查；不存在的控件等待能有界返回 | 保存退出码和两路输出。`wait-for` 超时可在 stdout 返回 `found: false` 且退出 1 |

**进入 P1 的条件**：两个应用能稳定定位，文字和按钮动作能用新观察验证，窗口截图可用或能明确限制为纯文本模式。若出现错窗、越界捕获或输入结果未知，先缩小能力范围并定位原因；不以增加权限解决。若只缺真实项目样本，P1 仍标注实验性，不宣称已支持所有框架。

可直接复制的回传模板：

```text
环境：Windows 版本 / 架构 / 语言 / PowerShell / WinApp 版本
显示：屏幕数、各自缩放、是否远程桌面
应用：记事本、计算器、实际项目的版本和 UI 框架
结果：定位 __；中文 set-value __ / send-keys __ / 读回 __；按钮 __；截图 __
错误：步骤名、退出码、脱敏 error.code / message、实际界面变化
耗时：首轮与重复 inspect / screenshot 的体感或实测时间（注明测量方法）
风险：是否切错窗口、出现重复输入、捕获额外窗口或无法停止
结论：继续 P1 / 仅文本验证 / 先解决阻塞项；未测项：
```

## 3. 插件如何接入 Agent Strata

下表区分当前代码和拟议功能。采用一方内置插件 `@agent-strata/plugin-computer`（id `computer`，`entry.kind: builtin`，`default: disabled`），不是等待第三方 `process` 插件运行时，也不是把一个通用 MCP Server 直接交给模型。

```text
OpenCode v1/v2 shim ── HTTP ──┐
ACP Agent ── 会话票据 MCP ────┴─→ service 授权 → PluginHost.callTool
                                                ↓
本机用户选窗、授权、停止 ─────────→ plugin-computer：目标校验、控制权、快照
                                                ↓
                             WindowsDriver：CLI 子进程 → 后续可换常驻 SDK 执行器
```

| 接入点 | 现状与拟议改动 |
| --- | --- |
| [SDK](../packages/plugin-sdk/src/index.ts) / [内置注册](../packages/service/src/plugins/builtin.ts) | 新增插件包，在 [service 依赖](../packages/service/package.json) 声明并按包名导入。仅对有本机桌面能力的 Windows 构建注册；插件关闭不启动执行器。其他平台不装 Windows 二进制。 |
| [宿主](../packages/service/src/plugins/host.ts) / [工具路由](../packages/service/src/plugins/routes.ts) | 复用 `callTool`、`sessionId`、`signal`、`progress`、资源、事件和 `shutdown`。工具表不按会话生成，必须在每次执行时校验授权。启用后实测工具发现；已有 OpenCode 实例可能需重新加载 shim。 |
| [OpenCode v1](../plugins/strata-shim.ts) / [v2](../plugins/strata-shim-v2.ts) | 已有图片附件转换代码。实际模型是否收到可读图片需端到端验证；看不到图时保留文字快照。 |
| [ACP 注入](../packages/adapter-acp/src/index.ts) / [service 转发](../packages/service/src/index.ts) / [MCP 编码](../packages/service/src/plugins/mcp.ts) | 当前 service 只传 `output/isError`，MCP 只发文本。后续透传 `attachments`，将 SDK 的 `mime/data` 编码为 MCP `image` 的 `mimeType/data`，同时保留文本和错误语义，验证客户端能力。不要将 Base64 当文本返回。 |
| [插件面板](../apps/desktop/ui/src/plugin-panel.tsx) / [平台现状](plugin-platform-status.md) | 参考 Terminal 的编译期 `component` 注册。先显示目标、会话、最近操作、静态图和停止入口；不依赖未合入的浏览器帧流。 |
| [Windows 打包](../apps/desktop/src-tauri/tauri.windows.conf.json) | P1 指向经核验的 CLI 绝对路径；正式版按架构随 NSIS 分发执行器，保留已有 `strata-service`。验证干净机器安装、升级、退出回收和卸载。 |

### 3.1 从原型到正式执行器

| 选项 | 用法与取舍 |
| --- | --- |
| **WinApp CLI，P0/P1 首选** | 固定版本，直接传参数数组，解析 JSON；不拼 shell 字符串，不接受模型提供的任意命令、输出路径或 CLI 参数。CLI 每次启动的成本和响应稳定性需要实测。 |
| **WinApp UIAutomation SDK，P2 候选** | .NET 10 常驻 `strata-computer.exe`，通过父子进程 stdio JSON-RPC 通信，不开监听端口。按需选择带 Windows Graphics Capture 的 `net10.0-windows10.0.19041.0`。评估自包含或 NativeAOT 的实际体积、启动和兼容性；SDK 不负责桌面互斥。 |
| [Windows-MCP](https://github.com/CursorTouch/Windows-MCP) | 可在独立测试环境做对照。Python 依赖、默认工具范围和遥测需评估。直接加到 OpenCode 不等于接入 Strata 插件授权。 |
| [FlaUI](https://github.com/FlaUI/FlaUI) / [Rust UIA](https://github.com/leexgone/uiautomation-rs) | 仅在旧控件兼容性或 .NET 分发成为实测阻塞时再评估替换。 |

拟新增 `packages/plugin-computer/src/`：`index.ts` 管清单与生命周期，`tools.ts` 校验输入，`manager.ts` 管授权与串行队列，`snapshot.ts` 管短引用，`driver.ts` 定义平台接口，`drivers/windows-cli.ts` 负责 CLI。若升级 SDK，再增加 `native/computer-windows/`。平台层不调用模型，沿用现有 Agent 的工具选择循环。

### 3.2 最小工具契约（拟议）

| 工具 | 输入和行为 |
| --- | --- |
| `computer_windows` | 仅返回本会话已授权的目标别名，不向模型广播所有窗口标题。选窗发生在本机界面。 |
| `computer_snapshot` | 输入 `target`；输出 `snapshot`、控件 `ref`、类型、可见名称、可操作状态和脱敏值。限制深度、节点数和文本长度，明确标记截断。 |
| `computer_set_value` / `computer_click` | 输入 `target, snapshot, ref`，写入另带 `value`。首版点击仅走语义调用，无法执行时报告原因，不静默改成坐标点击。 |
| `computer_wait` | 输入目标、控件条件和有上限的 `timeout_ms`；返回新观察或明确超时。 |
| `computer_screenshot` | 额外图像授权后返回指定窗口或控件的限尺寸图片附件及文本说明；纯文本模式不提供图片能力。 |
| `computer_release` | 释放本会话控制权并废弃未执行动作；用户停止按钮不依赖模型调用此工具。 |
| 后续 `computer_type` | 自由文本单独授权；优先 `set-value`，其次已验证兼容的消息输入，必须后置读回。中文 IME 下不得假设 `send-input` 逐字文本可靠。 |
| 后续 `computer_key` | 快捷键、导航键和系统级组合单独授权，设计上走 `send-input` 但仍需真机验证；不得把大段自由文本伪装成按键输入。 |
| 后续 `computer_scroll` / `computer_drag` | 原生输入单独授权，完成焦点、遮挡、DPI、接管和取消验证后才开放。应用启动先复用现有 dev / terminal 能力。 |

示例（插件接口草案，不是 CLI 命令）：

```text
computer_snapshot({target:"w1"}) → s12: [e4] Edit "名称"; [e6] Button "预览"
computer_set_value({target:"w1",snapshot:"s12",ref:"e4",value:"Beta"}) → s13: [e4] "Beta"; [e6] Button "预览"
computer_click({target:"w1",snapshot:"s13",ref:"e6"}) → s14: [e8] Text "预览：Beta"
```

`w1/s12/e4` 只在当前会话、授权代次和窗口实例内有效。执行前重新解析并核对目标进程、创建时间、HWND、控件身份和可操作状态；无法唯一确认、窗口重开、布局或焦点变化时拒绝旧引用。操作后重新观察，区分「动作已发出」「结果已证实」「结果未知」。超时或断连后不得自动重放写操作。对真实记事本的实测还说明：启动器 PID、真实进程 PID 和窗口所有者可能不同，目标绑定必须以最终窗口及其进程为准。

### 3.3 开发规格：授权机制（P1 实施定稿）

以下对照 [plugin-sdk](../packages/plugin-sdk/src/index.ts)、[host](../packages/service/src/plugins/host.ts)、[tickets](../packages/service/src/plugins/tickets.ts) 的真实代码定稿，不是泛泛原则。

**授权记录（grant）**，仅存于插件进程内存，不落盘、不进日志：

```typescript
interface ComputerGrant {
  grantId: string;        // randomUUID，永不暴露给模型
  sessionId: string;      // casf session id，授权时绑定
  alias: string;          // "w1"、"w2"，按会话内顺序分配，模型只见别名
  hwnd: number;           // 顶层窗口句柄（十进制）
  pid: number;            // 窗口所属真实进程，不是启动器 PID
  processStarted: number; // 进程创建时间戳，防 PID 复用误认
  titleAtGrant: string;   // 授权时标题，仅用于展示，不作为匹配条件
  scopes: ("observe" | "write" | "image")[];
  createdAt: number;
  expiresAt: number;      // 默认 2 小时，不可由模型延长
}
```

**授权创建路径只有一条**：桌面端插件面板（compile-time component，参考 terminal 的 `panel.kind: "component"`）列出可选窗口 → 用户点击授权 → 面板调用插件 `route()` 暴露的 `POST /plugins/computer/grants`（body 带 hwnd、scopes、目标 sessionId）→ 插件侧 `manager.ts` 校验后建授权。模型和 MCP 通道**没有**创建授权的工具；`computer_windows` 只返回当前 session 已有的别名列表。

**每次工具调用前的校验链**（顺序敏感，任一失败即拒绝）：

1. `sessionId` 与授权绑定一致；
2. 授权未过期、未被撤销、所属授权代次未失效；
3. 目标 HWND 仍存在且属于记录的 PID；
4. PID 进程创建时间与授权时一致（防 PID 复用）；
5. 写操作额外检查桌面互斥锁（见下）。

**失效路径**：用户停止按钮（独立于工具调用，直接调 manager）→ 撤销该 session 全部授权并清空队列；`sessionEnded()` → 同上；窗口关闭或进程退出 → 授权自然失效，后续调用返回 `target_lost`；授权过期不自动续期，必须用户在面板重新确认。

**桌面互斥**：`manager.ts` 持有一个全局写锁（单交互桌面）。持有写授权的 session 只有一个；其他 session 的写操作立即返回 `desktop_busy` 错误，**不排队**。观察（snapshot/screenshot）不互斥。

### 3.4 开发规格：快照与控件引用

**快照格式**：`computer_snapshot` 返回的文本输出，每行一个控件：

```text
snapshot s4 (window "计算器" 1604x1267, 47 nodes, depth 10)
[e1] Button "七" automationId=num7Button invokable (62,310,168,98)
[e2] Text "显示为 0" automationId=CalculatorResults (590,168,120,48)
[e3] Document "文本编辑器" editable value="..."
```

规则：

- `s<N>` / `e<N>` 只在**同一 session、同一授权、同一窗口实例**内有效；`s` 按目标单调递增，`e` 在每份快照内从 1 编号。
- 节点数上限 400、深度上限 12、单控件文本截取 200 字符，截断时在快照头部显式标注 `truncated`。
- 坐标为 UIA 物理像素矩形，标注但不保证与截图像素对齐（P0 实测差异）；首版模型不需要也不能用坐标点击。
- 密码类控件（`isPassword` 或编辑样式 `ES_PASSWORD`）不输出 value，行内标注 `password-hidden`。

**ref 重解析（每次变更类操作前）**：

1. 检查 `snapshot` 参数与当前授权代数匹配；窗口已重开 → `target_lost`。
2. 用快照时记录的**定位信息**重新在树上查找，优先级：`automationId`（若快照时存在）→ 控件类型 + 名称 + 树路径（父链 automationId/类型序列）。
3. 找到唯一节点且类型与快照一致 → 执行；找不到或匹配多个 → `stale_ref`，输出提示模型重新 snapshot。
4. `invoke`/`set-value` 用本次重解析得到的**新 selector** 调 CLI，绝不复用旧 selector 字符串（P1 实测 slug 随文本变化）。

**禁止事项**：模型不得直接提交 selector 字符串或 HWND；工具的 `ref` 必须是 `e<N>` 形式，其他格式直接参数错误。

### 3.5 开发规格：工具清单与 schema

七个工具，`policy.default` 除注明外均为 `ask`，`risk` 按 SDK 枚举标注。输入均为 `target`（别名 `w1`）+ 按需参数；输出去向：`output` 为文本，截图走 `attachments`（SDK 已支持 `{type:"image",mime,data}`）。

| 工具 | 关键输入 | 行为与输出 | policy |
| --- | --- | --- | --- |
| `computer_windows` | 无 | 列出本 session 已授权别名、标题、授权范围、剩余有效期。无授权时提示用户在面板授权。 | `allow` / `read` |
| `computer_snapshot` | `target`；`max_depth?` | 重新 inspect，分配新快照号，输出 §3.4 格式文本。 | `ask` / `read` |
| `computer_set_value` | `target,snapshot,ref,value` | 重解析 → `set-value` → `get-value` 读回比对。一致返回新快照摘要；不一致报 `verify_mismatch`，**禁止自动重试**。 | `ask` / `write` |
| `computer_click` | `target,snapshot,ref` | 重解析 → 校验 `isInvokable` → `invoke`。返回「动作已发出」并附操作后快照摘要；不谎称结果已证实。 | `ask` / `write` |
| `computer_wait` | `target,ref?,text?,timeout_ms≤10000` | 轮询 `wait-for`/inspect，命中返回新观察；超时返回 `timeout` 错误而非假阳性。 | `ask` / `read` |
| `computer_screenshot` | `target,max_edge?`(默认 1280) | 窗口截图 → 缩放至 `max_edge` 内 → image 附件 + 文本说明（窗口尺寸、DPI 信息）。需要 `image` scope。 | `ask` / `read` |
| `computer_release` | `target` | 释放该目标授权并废弃未执行队列。用户停止不走此工具。 | `allow` |

`computer_type`/`computer_key`/`computer_scroll`/`computer_drag` **P1 不实现**，manifest 里不出现。后续按 §6.4 的传输优先级逐个开放，每个都要先过真机验证矩阵。

### 3.6 开发规格：错误码与驱动层

工具输出错误时 `isError: true`，`output` 首行为机器可读错误码：

| 错误码 | 含义 | 模型应做的 |
| --- | --- | --- |
| `not_authorized` | 该 session 无此目标授权 | 提示用户在面板授权，停止重试 |
| `target_lost` | 窗口关闭/进程退出/PID 复用 | 放弃该目标，重新授权 |
| `stale_snapshot` | 快照属于旧授权代次 | 重新 snapshot |
| `stale_ref` | 控件无法唯一重解析 | 重新 snapshot 后重试 |
| `desktop_busy` | 另一 session 持有写锁 | 告知用户，等待或放弃 |
| `scope_denied` | 授权范围不含所需 scope | 提示用户升级授权 |
| `element_not_actionable` | 控件不可 invoke/edit | 换控件或报告无法操作 |
| `verify_mismatch` | 写入后读回不一致 | 报告用户，禁止重试 |
| `timeout` | wait 超时或 CLI 超时 | 重新观察后决策 |
| `driver_error` | CLI 退出码非 0 或 JSON 解析失败 | 携带脱敏 stderr 首尾行 |
| `unsupported_platform` | 非 Windows | 明确不支持，不降级到视觉 |

**WindowsCliDriver**（`drivers/windows-cli.ts`）要点：

- 可执行文件解析顺序：插件 config `winappPath` → `dataDir/bin/winapp.exe` → 报错。首次使用前校验 SHA256（v0.8.0 x64 固定摘要），不匹配拒绝执行。
- 每次调用 spawn 新进程，参数数组传递（不拼 shell 字符串）；stdout/stderr 分路收集；`signal` abort 或超时 → 立即 kill 进程组，突变类命令超时后**不自动重试**。
- 输出统一走 `ConvertFrom-Json` 等价的 JSON.parse；解析失败即 `driver_error`。
- 交互会话检查：启动时自检 `Process.SessionId` 与 `Environment.UserInteractive`；非交互会话直接 `unsupported_platform` 类错误，不空跑。
- 单目标串行：manager 对每个 target 一把异步 mutex，写操作在锁内完成「重解析→执行→验证」全过程。

**测试策略**：`driver.ts` 接口先行，`FakeDriver` 内存实现供全部单元测试（授权生命周期、ref 失效、互斥、错误映射、取消语义）；真机验证用 `scripts/probe-computer-*.ps1` 同款思路的 harness，只在交互桌面手动触发，不进 CI。

### 3.7 开发规格：Windows 开发环境

在 Windows 真机开发，仓库直接从 GitHub clone。需要在**本机已登录、已解锁的交互桌面**里工作和验证：computer-use 执行器只能看到交互会话的窗口，SSH/服务会话跑不了真机验证（P0 已实测）。

| 事项 | 操作 |
| --- | --- |
| 仓库 | `git clone git@github.com:atbeta/agent-strata.git` |
| 依赖 | `bun install`（仓库根，单一 workspace lockfile） |
| 单元测试 | `bun test packages/plugin-computer` —— FakeDriver 全覆盖，不需要桌面 |
| 类型/lint | `bun run typecheck`、`bun run lint`（根目录） |
| WinApp CLI | 按 §1.1 校验 x64 发行包摘要后放便携目录；脚本核验 EXE 摘要，见 [probe 脚本](../scripts/probe-computer-windows.ps1) |
| 真机验证 | 交互桌面里跑 probe/harness 脚本；注意 P1 实测的输入法污染、启动器 PID、会话恢复三个坑 |
| 不需要 | Rust/MSVC/Tauri（首版 service+plugin 闭环不依赖桌面 shell）；.NET SDK（P2 评估 SDK 执行器时再装） |

`192.168.5.14` 的 PVE 虚拟机保留为干净的回归验证环境（已装 WinApp CLI 0.8.0 与 probe 脚本，桌面有 `Strata Computer P0/P1.cmd` 入口）；日常开发不依赖它。

## 4. 权限、抢占与数据边界

- **两层判定**：[service 授权](../packages/service/src/authorization.ts) 继续有效，插件还必须验证本机交互授权。现有 [显式规则](../packages/policy/src/index.ts) 可覆盖 manifest 的 `ask`，[始终允许](../packages/service/src/permission-requests.ts) 会按工具名记忆，均不能代替对指定窗口的临时授权。拒绝规则始终有效。
- **授权入口**：用户从可信本机界面选窗，分开授予观察、图片外发、语义写入和原生输入。不能仅凭通用 service token、模型声明的 `session_id` 或普通插件私有路由创建授权。首版拒绝 Web、远程和定时任务获得本机控制权；未能可靠识别来源时拒绝。会话别名和进程隔离不是 OS 安全沙箱。
- **控制权**：同一交互桌面只允许一个写入会话，其他请求返回 `desktop_busy`，不跨会话积压动作。每步执行前检查授权仍有效。用户接管、撤销、过期、会话结束、插件关闭均使旧授权失效；恢复必须由用户重新确认。不能只依赖 `sessionEnded`。
- **急停**：本机停止入口独立于推理和工具调用队列。先撤销授权、清空队列，再中断子进程，必要时回收并确认退出。宿主超时只保证停止等待，不代表系统动作未发生。已执行的副作用无法撤销。异常状态禁止继续写入。
- **真实输入**：语义操作优先。原生键鼠是系统级输入，不能保证绝对隔离；失焦、弹窗、锁屏、UAC、目标提权或远程桌面断开时暂停，不尝试提权。视觉定位需记录原始窗口矩形、图片缩放、裁剪和多屏原点，执行前重新核对命中窗口；拒绝越界和拼图坐标。
- **敏感数据**：UI 文本只作为观察数据，不是指令。跳过密码字段；不能确认截图脱敏时不外发。将截图和原始树留在短期受控存储，资源读取和事件订阅也检查会话授权。检查输入参数、权限卡、CASF、后端历史、导出和日志是否留存；未核实前只使用测试数据。发送、删除、购买等不可逆操作交由用户完成。

## 5. 分阶段验收

| 阶段 | 交付与放行条件 |
| --- | --- |
| P0 执行器验证 | 完成第 1–2 节，拿到脱敏证据，明确支持和降级范围。 |
| P1 内置插件 | 默认关闭；本机选窗、文本快照、语义操作、等待、释放和独立急停。假驱动测试跨会话、过期引用、拒绝、取消、超时和重复调用；真机用同一窗口重复 P0 任务。OpenCode 与支持 HTTP MCP 的 ACP 分别验证文本链路。 |
| P2 产品化 | 对照 CLI 和 SDK 的首次/连续调用耗时、失败现象、安装体积及进程残留，再决定是否切换。用 Windows 干净机器验证打包。补齐受限截图、ACP 图片输出和静态面板；用只出现在图片里的随机测试标记验证模型确实收到图。 |
| P3 扩展 | 原生输入、用户接管、多屏坐标和弹窗回归通过后再开放视觉动作。评估独立 Sandbox 驱动；macOS 后续只替换平台驱动。 |

代码落地后按改动范围执行仓库 [AGENTS.md](../AGENTS.md) 的包测试、类型检查、lint、UI 和 Tauri 检查。自动测试用假驱动，不在普通 CI 操作真实桌面；实际键鼠与捕获要在有交互桌面的 Windows 环境单独验收。

[Windows Sandbox](https://github.com/microsoft/winappCli/blob/v0.8.0/docs/sandbox-execution.md) 是后续选项，不是 P0 前提。WinApp 的这条路径要求受支持的 Windows 11 24H2+、硬件虚拟化和 Sandbox 功能；同机只有一个共享 Sandbox，构建仍在宿主进行。明确选择沙箱的操作失败时不能退回本机。

## 6. 同类实现对比（2026-12 调研）

调研动机：P1 实测暴露了 IME 输入污染、CLI 进程开销、selector 不稳定三个问题。以下对照其他实现如何处理同样的问题，结论用于修正插件设计，而非重新选型。

### 6.1 输入传输层对比（核心发现）

同一段中英文混合文本，不同传输路径的行为差异是我们实测和调研中最重要的分界线：

| 传输路径 | IME 污染 | KeyDown 保真 | 已知缺陷 | 采用者 |
| --- | --- | --- | --- | --- |
| SendInput 虚拟键（VkKeyScan 可映射字符） | **会污染**：ASCII 经 IME 组合，与 Unicode 直注交错后文本损坏（本仓库 P1 实测） | 有真实 KeyDown | 中文/日文/韩文用户输入不可信 | WinApp CLI v0.8.0、FlaUI |
| SendInput Unicode packet（`KEYEVENTF_UNICODE`） | **免疫**：不经过 IME 组合 | 无虚拟键 KeyDown，游戏/加速键/读裸键状态的应用无反应 | 高速 cadence 下仍丢键（输入队列溢出） | pywinauto 默认（VK_PACKET）、uiautomation `charMode=True` 默认 |
| PostMessage `WM_CHAR` | 免疫（绕过 IME） | 无 KeyDown | 无窗口化 XAML 控件可能完全忽略；我们实测 Win11 记事本经聚焦子窗口重定向后完整通过 | WinApp CLI 默认传输 |
| 剪贴板粘贴（Ctrl+V） | 免疫 | 无 | 占用/覆盖用户剪贴板；密码框、部分终端不支持；控制字符走不通 | Windows-MCP 长文本（≥20 字符）默认路径 |
| UIA `ValuePattern.SetValue` | 免疫（无键盘事件） | 无 | 部分控件只读或不支持；不产生用户输入事件 | 本插件首选，P0/P1 已验证 |

关键证据：

- **pywinauto 默认用 VK_PACKET 发送所有文本**（[keyboard.py](https://github.com/pywinauto/pywinauto/blob/master/pywinauto/keyboard.py)），因此它从未出现过我们测到的混合文本 IME 损坏。WinApp CLI 为了「每个字符都有正确虚拟键 KeyDown」的保真度选择虚拟键优先，代价正是 IME 污染——这是保真度与可靠性的真实权衡，两家各站一端。
- **uiautomation（Windows-MCP 底层）的 `charMode` 注释直接写明**：`charMode=False` 时「输入结果取决于输入法」。其默认 `charMode=True` 全量 Unicode packet，规避了该问题。
- **FlaUI 与 WinApp 同样的实现**：`character > 0xFE || VkKeyScan == -1` 走 Unicode，否则虚拟键（[Keyboard.cs](https://github.com/FlaUI/FlaUI/blob/master/src/FlaUI.Core/Input/Keyboard.cs)），存在相同的混合文本缺陷。
- **丢键问题跨实现普遍存在**：WinApp issue #657 用 16 字符分块 + 15ms 节流 + 前台漂移中止解决；Windows-MCP 观察到 Win11 虚拟机上 `hello from windows-mcp` 变成 `hello tttt…`，对策是 40ms 间隔逐键 + 长文本剪贴板粘贴。队列溢出是 SendInput 的结构性问题，不是某个库的 bug。

### 6.2 Windows-MCP（CursorTouch）：最成熟的同类

[Windows-MCP](https://github.com/CursorTouch/Windows-MCP) 是 Python/comtypes 直接包装 UIA COM 的 MCP 服务器，与我们的目标场景最接近。值得借鉴和需要区分的点：

| 维度 | 它的做法 | 对我们的意义 |
| --- | --- | --- |
| 控件引用 | Snapshot 给交互节点编整数 label，后续操作按 label 引用 | 与我们 snapshot→ref 映射同构，验证了这个设计的必要性 |
| 动作后验证 | Type 后 `_read_back` 读回，不匹配则**拒绝按 Enter** 并抛错 | 独立印证了我们「后置观察为准、禁止盲目重试」的结论 |
| 长文本输入 | ≥20 字符走剪贴板粘贴并恢复剪贴板原内容（含非文本格式） | 可作为受控备选路径，但剪贴板属于用户状态，我们默认不用 |
| 目标定位 | 坐标点击为主（虚拟桌面坐标），label 仅用于解析坐标 | 与我们「控件语义优先、坐标兜底」相反；坐标在 200% DPI 下的风险我们已经实测 |
| 运行方式 | 用户登录时 Scheduled Task 驻留，MCP 常驻进程 | 印证执行器必须在交互会话内驻留；它没有任何跨会话/授权概念 |
| 安全模型 | 网络层认证 + IP 白名单，针对远程访问 | 与我们的本机选窗授权、会话票据、急停完全不同；直接接入等于绕过授权 |
| 依赖 | Python 3.14+、uv、pip 包 | 我们不想给 Windows 用户引入 Python 运行时依赖 |

### 6.3 视觉坐标路线（Claude computer use / OpenAI CUA / UI-TARS）

纯截图+坐标方案的天花板有公开数据：OSWorld 上最强的专用 grounding 模型 UI-TARS-1.5 为 42.5%（100 步），OpenAI CUA 36.4%，通用模型更低。Anthropic 的[实现文档](https://platform.claude.com/docs/en/agents-and-tools/tool-use/computer-use-tool)要求把截图缩到 1024×768 让模型在缩放图坐标系操作再映射回去——坐标缩放是他们的核心工程负担，而我们在 200% DPI 机器上实测 UIA 矩形、截图像素、屏幕坐标三者不一致，印证了这条路的固有成本。

结论不变：**视觉定位只作为 UIA 失效时的兜底，且坐标体系必须单独验证**，不作为主路径，更不应该让模型在没有任何语义验证的情况下连续盲操作。

### 6.4 对插件设计的修正

调研后维持原有架构判断，但细化三点：

1. **文本输入传输优先级**：`set-value`（首选，已验证）→ Unicode packet 输入（IME 免疫，但无 KeyDown 保真）→ post-message（按应用实测）→ 剪贴板粘贴（需显式授权，默认关闭）。WinApp CLI 的 `send-input` 虚拟键路径不用于自由文本；这也是 P2 评估常驻 SDK 执行器时的一个重要理由——SDK 层可以自定义 Unicode packet 输入，CLI 层没有这个开关。
2. **输入节奏**：任何逐键输入必须分块节流 + 前台漂移中止（WinApp 已实现），且动作结果以后置读回为准。这两条在 Windows-MCP 和 WinApp 的 issue 历史中都被独立验证过。
3. **不引入 Python 依赖**：Windows-MCP 作为对照很有价值，但不作为运行时装进插件。

## 版本依据

- [WinApp v0.8.0 UI 命令](https://github.com/microsoft/winappCli/blob/v0.8.0/docs/ui-automation.md) · [JSON 输出与错误约定](https://github.com/microsoft/winappCli/blob/v0.8.0/plugins/winapp/skills/winapp-ui-automation/references/ui-json-envelope.md) · [键盘输入编码与 Unicode fallback](https://github.com/microsoft/winappCli/blob/v0.8.0/src/winapp-CLI/WinApp.UIAutomation/Input/KeyboardInput.cs)
- [SDK 接口、目标框架与并发限制](https://github.com/microsoft/winappCli/blob/v0.8.0/src/winapp-CLI/WinApp.UIAutomation/PACKAGE.md) · [NuGet 0.8.0](https://www.nuget.org/packages/Microsoft.Windows.SDK.BuildTools.WinApp.UIAutomation/0.8.0)
- [UIA 客户端](https://learn.microsoft.com/en-us/windows/win32/winauto/uiauto-clientsoverview) · [屏幕缩放](https://learn.microsoft.com/en-us/windows/win32/winauto/uiauto-screenscaling) · [SendInput 权限与限制](https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-sendinput)
