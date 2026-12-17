### Language norms（语言规范）

Use English for new code comments, PR titles and PR descriptions. Gradually translate existing Chinese comments as you update the code.

新增代码注释、PR 标题和描述请使用英文。修改代码时，请逐步将原有中文注释译成英文。

#### Commit messages（提交信息规范）

Every new commit message must be **entirely in English**, including the subject, body and any footer notes. Before committing, review AI-generated drafts and translate any Chinese text. When squashing or merging a PR, check the final message for text copied from the PR or earlier commits.

新提交的标题、正文和尾部说明**必须全部使用英文**。提交前请检查 AI 生成的草稿，将中文内容译成英文。合并 PR 或压缩提交时，也要检查从 PR 或历史提交中自动带入的文字。

Prefer `type(scope): summary` with a short imperative summary. An English prefix alone is insufficient.

推荐使用 `type(scope): summary` 格式，用简短的英文祈使句概括改动。仅用英文写类型和范围、用中文写摘要，仍不符合规范。

- ✅ `fix(remote): sync sessions after reconnecting`
- ❌ `fix(remote): 重连后同步会话`

---

### Version Number Specification（发版序号规范）

The current store version is v0.1.4. If developing v0.1.5, the intermediate transition version numbers should be:
v0.1.5-beta1, v0.1.5-beta2, v0.1.5-beta3, ..., until v0.1.5

当前商店版本号为v0.1.4 如果 要开发 v0.1.5版本，那么中间的过渡版本为：
v0.1.5-beta1，v0.1.5-beta2，v0.1.5-beta3，..... 直到 v0.1.5

---

### Branch Merge Guidelines（分支合并规范）

- `main` is the stable/release branch. Do **not** open PRs against `main` by default.
- Active development happens on the **current version branch**, named `feature/vX.Y.Z` (for example, the current target is `feature/v0.5.2`).
- All community PRs must target the **latest in-progress version branch** (not `main`, not `develop`, and not an older `feature/v*` branch unless fixing that release).
- After you open a PR, an AI review report is generated. Medium-risk and high-risk findings must be fixed in the PR before it can be merged.

- `main` 为稳定/发版分支，**默认不要**直接向 `main` 提 PR。
- 日常开发在**当前版本分支**上进行，命名为 `feature/vX.Y.Z`（例如当前目标分支为 `feature/v0.5.2`）。
- 社区 PR 必须合并到**当前正在迭代的最新版本分支**（不要合到 `main`、`develop`，也不要合到已结束的旧 `feature/v*` 分支，除非是专门修那个版本）。
- 提交 PR 后会生成 PR AI 审查报告；若存在中风险或高风险问题，必须在 PR 中修复后才可合并。

### Third-party service endpoints and provider presets（第三方服务端点与服务商预设）

- Do not submit a PR that introduces or replaces a third-party service endpoint, provider preset, API base URL, model gateway, authentication endpoint, telemetry destination, webhook, or remote callback without documented, explicit, prior maintainer approval.
- An unapproved submission is merge-blocking and may be closed. Passing tests, successful builds, public documentation, or similarity to an existing provider does not make it acceptable.
- An approved proposal must disclose the service owner, purpose, exact destination hosts, authentication flow, data categories transmitted, privacy implications, and user-visible behavior. Approval of one host does not extend to other hosts or later endpoint changes.
- This policy covers indirect endpoint additions through generated configuration, redirects, fallback hosts, and runtime-resolved values. Ordinary documentation hyperlinks are not service endpoints unless the application uses them for network communication.

- 未经维护者有记录的事先明确批准，不要提交新增或替换第三方服务端点、服务商预设、API 基础地址、模型网关、认证端点、遥测目的地、Webhook 或远程回调的 PR。
- 未经批准的提交将阻塞合并，并可能被直接关闭。测试通过、构建成功、存在公开文档或模仿已有服务商，均不能作为放行理由。
- 已获批准的方案必须说明服务所有者、用途、精确目标主机、认证流程、传输的数据类别、隐私影响及用户可见行为。批准一个主机不代表批准其他主机或后续端点变更。
- 本规范同样约束通过生成配置、重定向、回退主机和运行时动态值间接引入端点的行为。普通文档超链接不属于服务端点，除非程序实际通过它进行网络通信。

---

### UI prototypes（交互设计稿）

Check the [prototype index](docs/prototypes/README.md) before creating a design. Use one `docs/prototypes/YYYY-MM-DD-<feature>/` directory per request. Keep the current interactive design at `index.html` and update the index in the same change. Link the entry from the relevant issue or PR.

新增设计稿前先查[交互设计稿索引与规范](docs/prototypes/README.md)。每个需求使用一个 `docs/prototypes/YYYY-MM-DD-<feature>/` 目录，当前交互稿固定为 `index.html`。新增或调整设计时同步更新索引，并在相关 Issue 或 PR 中附上入口。

---

### Version Iteration Planning Specification（版本迭代规划规范）

A feature planning issue will be created for each minor version (at the level of v0.1.4, v0.1.5, etc.). Once all modifications are completed, a release will be published, followed by development work for the next minor version iteration. Community developers can also submit PRs based on the current minor version iteration todolist for merging.

后续每个小版本会创建一个功能规划issues（指的是v0.1.4，v0.1.5这种级别的版本功能规划）
全部修改完成之后进行发版，然后进行下个小版本的迭代开发工作
社区开发人员也可以根据当前小版本迭代todolist来进行PR合并

status（状态）
- 🟢 in-progress（进行中 ）
- 🟡 todo（待开始 ）
- 🔴 延期到下个版本
- ✅ 已完成

priority（优先级）
- P0（阻塞性问题）
- P1 （高优先级）
- P2（中优先级）
- P3（低优先级）

labels（类型）
- feat（新功能开发）
- enhancement（功能增强）
- bugfix（Bug修复）
- documentation（文档相关）
- tech-debt（技术债务）
- testing（测试相关）

