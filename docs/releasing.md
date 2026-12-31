# 发布与协同维护手册

本文面向参与 Agent Strata 日常维护与发版的研发同学，确保多人均可按同一标准完成检查、正式发布、按需灰度与紧急回退。

## 1. 发布形态

| 形态 | 标签格式 | GitHub Release 行为 |
|---|---|---|
| **开发验证（Dev）** | `main` 分支源码 / 本地构建 | 不发 Release，本地自用与 CI 门禁验证 |
| **正式版（Upstream）** | `vX.Y.Z` | 构建 Windows NSIS 与签名公证 macOS DMG，发布 GitHub Release |
| **白牌版（Branded）** | `vX.Y.Z-branded` | 读取 GitHub `branded` 环境中的 `STRATA_BRAND_*` 变量（详见 [white-label.md](white-label.md)）；若仅分发 Windows，可在环境或仓库变量设置 `STRATA_SKIP_MACOS=1` |

- 如某次改动较大希望先给小范围种子用户试装，可在发版后直接在 GitHub Release 页面勾选 **Set as a pre-release**，验证稳定后再取消勾选或发布下一个补丁版，无需额外的预发布标签通道。

## 2. 发版前验证清单

1. **本地全量门禁**（在仓库根目录依次通过）：
   ```bash
   bun run typecheck
   bun run lint
   bun run audit
   bun test packages
   bun run test:ui
   (cd apps/desktop/src-tauri && cargo test --locked)
   ```
   若本次改动涉及 `packages/plugin-browser/extension`、桥接协议或页面脚本，还需在本地执行：
   ```bash
   bun run extension && bun run test:browser-e2e
   ```
2. **全量回归与长会话性能基线**：
   - 推送或合入 `main` 后确认 `CI`（含 `check`、`rust`、`browser-e2e`）全绿。
   - 涉及会话投影、流式渲染或重大升级前，在 GitHub Actions 手动触发 **`Regression & Bench`** 工作流（或本地在 `apps/desktop/ui` 运行 `bun run bench --engines webkit --flows A,C,F,Z`），确认退出码为 `0` 且无明显帧耗时退化。

## 3. 版本号更新与打标流程

三个位置的版本号必须保持一致（`packages/plugin-sdk/test/manifest.test.ts` 会自动校验）：

1. `apps/desktop/src-tauri/tauri.conf.json` 中的 `"version"`
2. `apps/desktop/src-tauri/Cargo.toml` 中的 `version`（更新后在 `apps/desktop/src-tauri` 执行一次 `cargo check` 更新 `Cargo.lock`）
3. `packages/plugin-sdk/src/version.ts` 中的 `STRATA_VERSION`

提交并打标：

```bash
git commit -m "chore(release): 0.62.0"
git tag v0.62.0
git push origin main v0.62.0
```

白牌构建在相同提交上推送 `v0.62.0-branded` 即可。

## 4. 故障分级处置与回退 SOP

发布后若收到异常反馈，优先索取用户的 `strata-report-*.zip` 脱敏诊断包，按影响面分级处置：

1. **单一可选插件故障（如浏览器扩展、记忆、工作树、定时任务异常）**
   - **无需紧急回滚整个客户端**：指引受影响用户在「设置 → 内置能力」中暂时关闭对应插件即可恢复核心编码工作，修复后通过下一个补丁版（如 `0.62.1`）交付。
2. **核心链路回归（无法启动、会话消息异常、连接大面积失败、数据库迁移故障）**
   - **第一步（止血）**：在 GitHub Releases 将有问题的正式版标记为 Pre-release（或撤下下载入口），确保上一稳定版保持 Latest 状态。
   - **第二步（用户侧恢复）**：指引已升级用户覆盖安装上一稳定版安装包。
     - 若本次版本未提升 Store `SCHEMA_VERSION`，旧版可直接无缝读取全部历史数据。
     - 若本次版本提升了 `SCHEMA_VERSION`，旧版启动时会触发非阻塞降级保护（不破坏高版本表结构）；若用户需完全还原升级前数据库，引导其在「设置 → 关于 → 本地数据 → 选择备份…」中恢复升级前自动生成的 `pre-migrate-*.db` 快照。

## 5. 各层演进速度守则

评审 PR 时按以下层次把握变更门槛：

- **极度谨慎（必须带迁移/回退与边界单测）**：CASF 事件 Schema、Store 表结构与迁移、会话归属与撤回状态机、Policy 权限裁决。
- **契约化演进**：`@agent-strata/api`、`@agent-strata/plugin-sdk`（保持向后兼容，跨插件协作走 `permissions.capabilities` / `permissions.peers`，不直接读写其他插件目录；新增内置插件在 `packages/service/src/plugins/builtin.ts` 与 `assembly.ts` 完成接线，避免堆入 `service/src/index.ts`）。
- **高频迭代**：内置可选插件、OpenCode Adapter 上游适配、UI 视觉与交互打磨。
