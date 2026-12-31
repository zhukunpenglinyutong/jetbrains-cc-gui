# UI prototypes · 交互设计稿

Search by feature or keyword. To interact with a design, open its local `index.html` in a browser. GitHub displays the HTML source.

按需求名称或关键词查找。GitHub 里显示的是源码，在本地用浏览器打开对应目录的 `index.html` 即可交互。

| Updated 更新日期 | Feature 需求 | Status 状态 | Links 入口与资料 |
| --- | --- | --- | --- |
| 2026-12-31 | Remote SSH sessions · Runs on picker, SSH connections, key / password / PEM sign-in · 远程 SSH 会话 | Implemented 已实现 | [Picker](2026-12-31-remote-ssh-sessions/index.html) · [Add connection](2026-12-31-remote-ssh-sessions/index.html?scene=add) · [Test failed](2026-12-31-remote-ssh-sessions/index.html?scene=failed) · [Locked after start](2026-12-31-remote-ssh-sessions/index.html?scene=locked) · [Screenshots: picker](2026-12-31-remote-ssh-sessions/assets/1-runs-on-picker.png) · [dialog](2026-12-31-remote-ssh-sessions/assets/3a-add-ssh-connection-top.png) · [Settings](2026-12-31-remote-ssh-sessions/assets/5-settings-ssh-connections.png) |
| 2026-12-26 | SDK dependencies · Claude Code SDK 版本选择、更新与回退、Codex CLI 迁移入口 | Implemented 已实现 | 采用[紧凑列表](2026-12-26-sdk-dependencies/index.html?v=2) · [原图对比](2026-12-26-sdk-dependencies/index.html?v=2&view=368&compare=original) · [320px 更新失败](2026-12-26-sdk-dependencies/index.html?v=2&view=320&scene=error) |
| 2026-12-26 | Settings lists · Skills、MCP 服务器与 Hooks 窄栏布局、筛选与启停 | Implemented 已实现 | 采用[分组折叠](2026-12-26-settings-lists/index.html?v=2) · [320px 浅色预览](2026-12-26-settings-lists/index.html?v=2&view=320&theme=light) |
| 2026-12-26 | Settings previews · IDE 窄栏设置、场景分组、Kubai 单色线性图标、交互预览弹窗 | Draft 草稿 | [按场景](2026-12-26-settings-preview/index.html) · [AI 生成提交信息](2026-12-26-settings-preview/index.html?item=commit) · [320px 通知预览](2026-12-26-settings-preview/index.html?view=320&item=ask) · [操作 GIF](2026-12-26-settings-preview/assets/preview.gif) |
| 2026-12-17 | Queue recovery · 队列备份提示、失败重试与待发消息恢复 | Implemented 已实现 | 采用[静默备份](2026-12-16-queue-recovery/index.html) · [失败重试](2026-12-16-queue-recovery/index.html?scene=error) · [恢复队列](2026-12-16-queue-recovery/index.html?scene=reopen) · [逐条核对](2026-12-16-queue-recovery/index.html?scene=review) · [原版对照](2026-12-16-queue-recovery/index.html?compare=original) · [PR #2162](https://github.com/zhukunpenglinyutong/jetbrains-cc-gui/pull/2162) |
| 2026-12-16 | Usage image sharing · 窄栏截图分享、插件二维码与 PNG 导出 | Implemented 已实现 | 采用日落海报 · [移动端交互稿](2026-12-16-usage-share/index.html) · [320px 窄栏](2026-12-16-usage-share/index.html?view=320) · [宽屏](2026-12-16-usage-share/index.html?view=wide) |
| 2026-12-16 | Usage statistics · 按来源同步、用量趋势、模型排行、热力图与项目分析 | Draft 草稿 | [来源同步](2026-12-16-usage-sync/index.html) · [320px 窄栏](2026-12-16-usage-sync/index.html?view=narrow) · [浅色双栏](2026-12-16-usage-sync/index.html?view=wide&theme=light) |
| 2026-12-16 | CLI update progress · CLI 紧凑更新提示与阶段进度 | Implemented 已实现 | 采用[单行状态条](2026-12-16-cli-update-progress/index.html) · [横向步骤条](2026-12-16-cli-update-progress/index.html?v=2) · [工具栏按钮](2026-12-16-cli-update-progress/index.html?v=3) |
| 2026-12-15 | CLI updates · CLI 一键更新与聊天提醒 | Implemented 已实现 | 采用输入框上沿 · [交互稿](2026-12-15-cli-updates/index.html) · [对话中更新](2026-12-15-cli-updates/index.html#rail-chat-busy) · [CLI 设置](2026-12-15-cli-updates/index.html#rail-settings-ready) |
| 2026-12-12 | Conversation navigation · 窄栏提问目录与轮次跳转 | Implemented 已实现 | [交互稿](2026-12-12-conversation-navigation/index.html) · 采用对话区左侧目录 |
| 2026-12-12 | Conversation flow · 对话过程、行内摘要与底部任务 | Implemented 已实现 | [交互稿](2026-12-12-conversation-process/index.html) · [计划与后台任务](2026-12-12-conversation-process/index.html#scene-6) · [提问与审批](2026-12-12-conversation-process/index.html#scene-8) · [11 个 CLI 适配评估](2026-12-12-conversation-process/cli-inline-assessment.md) |

## Filing rules · 归档规则

1. **One folder per request.** Use `YYYY-MM-DD-<feature>` with the first draft date and a short lowercase English name separated by hyphens. Keep the path stable across revisions.

   **一个需求一个目录。** 日期取首次建稿日，功能名用小写英文单词和短横线。修改同一需求时沿用原目录，文件夹日期保持不变。

2. **One current entry.** Use `index.html` for the interactive design. Keep alternatives in the same page or link to them from it. For a static or external design, use a local `README.md` with a preview or a design link.

   **一个需求一个主入口。** 交互稿用 `index.html`，多套方案在页内切换或由该页导航。只有静态图或外部设计链接时，用需求目录里的 `README.md` 收录预览或链接。

3. **Update the table with the design.** Put the most recently updated entry first. Include a searchable title, status, relative links and any related issue or plan. Track revisions in Git. When a design is superseded, link its replacement.

   **同步维护上方索引。** 最近更新的需求排在最前，写明名称、状态、相对链接和已有的 Issue 或计划。历史版本通过 Git 回看，避免 `final-v2` 等副本。旧方案被独立需求替代时，在原条目中链接新稿。

4. **Verify before sharing.** Use demo data, relative asset paths and a local browser check. Keep real conversations, credentials, personal paths and test output out of the archive.

   **交付前验证。** 使用演示数据和相对路径，从本地打开主入口，检查主要交互、窄栏和资源加载。真实会话、密钥、个人路径与自动化测试产物不入档。

## Layout · 目录示例

```text
docs/prototypes/
├── README.md
└── 2026-12-12-conversation-process/
    ├── index.html
    └── cli-inline-assessment.md
```

Optional assets go in the feature’s `assets/` folder. Keep supporting notes beside the entry. Feature plans belong in [docs/plans](../plans/), and README illustrations in [docs/illustrations](../illustrations/).

用到配图或字体时，在需求目录内建立 `assets/`。评估与设计说明放在主入口旁。需求与实施计划放在 [docs/plans](../plans/)，项目首页配图源文件放在 [docs/illustrations](../illustrations/)。

## New entry · 新条目模板

Use one status per entry. 可选状态为 Draft 草稿、Approved 已确认、Implemented 已实现、Superseded 已替代。

```md
| YYYY-MM-DD | Feature name · 需求名称与关键词 | Draft 草稿 | [交互稿](YYYY-MM-DD-feature-name/index.html) |
```
