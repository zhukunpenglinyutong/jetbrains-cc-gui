# CC GUI 第二轮代码质量审计与优先级

2026-12-13 · 对照 `12b9a686a` 和 `e70d1978f` · [第一轮实施与验收](2026-12-13-code-quality.md) · [第二轮执行计划与新对话指令](2026-12-13-code-quality-round-2.md)

**建议先处理 Gemini 工具事件配对，再处理聊天结束时的消息归属。** 两处都频繁变动，都能用固定输入和事件顺序检验。第一轮已减少重复工作，但复杂判断仍集中在少数函数。下一轮应看维护一个规则需要理解多少状态，以及测试能否独立捕获错误。

## 第一轮改变了什么

| 同口径指标 | 第一轮前 | 第一轮后 |
| --- | ---: | ---: |
| 纳入的源码文件 | 1,496 | 1,504 |
| 识别的函数、方法和匿名回调 | 20,405 | 20,424 |
| 分支计数达到 20 的函数 | 319 | 318 |
| 分支计数达到 40 的函数 | 50 | 50 |
| 超过 1,000 行的文件 | 44 | 44 |
| 超过 2,000 行的文件 | 7 | 7 |

- Gemini 的 `onLine` 从 416 行、149 个判断点降至 386 行、132 个判断点。用量结算已独立，工具配对和终止处理仍互相影响。
- 前端 `messageCallbacks.ts` 从 1,571 行降至 1,055 行。迁出的 `completeCodexHistoryPage` 和 `applyInterTurnMessage` 分别保持 28 和 21 个判断点。分页与跟进消息的代码更易定位，内部判断数量没变。
- 第一轮的 Q10 仍缺 Windows 最终插件内嵌包校验及解压入口验证。Q19 在 macOS IDEA 2024.3.1 后台测试中出现分离窗口空白，归因未定。将这两项保留在原计划，避免与重构混在同一提交。

## 选哪些地方先改

变更次数取第一轮开始前的 200 个非合并提交，按文件统计。跨度包含嵌套函数，判断点按函数单独统计。

| 候选 | 文件变更次数 | 核心函数 | 跨度（行） | 判断点 |
| --- | ---: | --- | ---: | ---: |
| [Gemini 事件处理](../../ai-bridge/services/gemini/message-service.js#L2651) | 10 | `onLine` | 386 | 132 |
| [聊天结束](../../webview/src/hooks/windowCallbacks/registerCallbacks/streamingCallbacks.ts#L545) | 11 | `onStreamEnd` | 468 | 51 |
| [结束时更新消息](../../webview/src/hooks/windowCallbacks/registerCallbacks/streamingCallbacks.ts#L783) | 同上 | `setMessages` 回调 | 188 | 49 |
| [Markdown 注释](../../webview/src/nativeMarkdownAnnotations/index.ts#L259) | 10 | `render` | 293 | 75 |
| [窗口释放](../../src/main/java/com/github/claudecodegui/ui/toolwindow/ClaudeChatWindow.java#L3431) | 15 | `disposeWindowResources` | 144 | 31 |

窗口释放与分离窗口问题有关联风险，先保留现状。另一个例子是 2,858 行的 `CodemossSettingsService.java`，历史窗口中变更 4 次，单方法最多 16 个判断点。只按行数排序会把它排在聊天收尾之前。

## 建议的三个独立任务

一次只实施一项。先核对当前代码和现有测试，再补缺失的行为用例。改动前后使用同一数据，记录输出差异、受影响函数和实际测试结果。遵循 [消息顺序与身份](../testing/chat-message-invariants.md)、[会话隔离](../testing/session-isolation.md) 和 [仓库验证要求](../../AGENTS.md)。这些任务尚未实施。

### 1. Gemini 工具事件如何找到对应的调用

- 从 `onLine` 的 `step_index` 和 `pendingUnnamedToolIds` 入手。只处理带序号的代次前缀与无序号事件的先进先出配对。队列仍由单次发送持有，保留切换会话时的清理位置。
- 先在 [消息服务测试](../../ai-bridge/services/gemini/message-service.test.js) 固定两个无序号调用交错结束、缺失 ACTIVE、同一序号跨代复用、迟到 ACTIVE 和重复终态。对比调用 ID、参数及结果的完整有序序列。
- 保留看门狗、数据库读取、用量结算和事件发送时机。跑 Gemini 定向测试与完整桥接测试。若提取后必须把整组会话状态传给新模块，缩小范围。

### 2. 聊天结束时，更新已有消息还是追加新消息

- 先在 [流式回调测试](../../webview/src/hooks/windowCallbacks/registerCallbacks/streamingCallbacks.test.ts) 和 [窗口集成测试](../../webview/src/hooks/useWindowCallbacks.test.ts) 核实回放、旧序号、跨会话迟到事件及工具循环导致 UUID 变化的行为。
- 只隔离末条助手消息的归属判断。保留 React 更新回调读取最新消息的时机、最后一次快照合并顺序和原生 Provider 的独立处理。
- 验收时逐项比较消息数量、顺序、身份、完整正文与结束状态。跑聊天定向、完整 Webview 和四尺寸 E2E，包含重载后重复文本用例。

### 3. Markdown 注释的显示与提交范围

- 从 `render` 中筛选已完成、孤立和可提交批注的逻辑开始，核对界面可见集合和实际提交的 ID。保留输入框节点、输入法合成、超时重试和请求 ID 的生命周期。
- 用 [交互测试](../../webview/src/nativeMarkdownAnnotations/nativeMarkdownInteraction.test.ts) 覆盖过滤条件、切换选区、超时重试和重复渲染。跑完整 Webview 与对应 Java Markdown 测试，确认发送与接收规则一致。

## 统计口径与局限

统计 Git 跟踪的 `src/main/java`、`webview/src` 及整个 `ai-bridge` 下 Java、JS 和 TS 系列源码。沿用 [代码规模提醒脚本](../../scripts/changed-source-size.mjs) 的目录及文件排除规则，另排除样式与声明文件。此前粗统计的 45 个千行文件、8 个两千行文件只覆盖桥接服务子目录，并包含变更日志、类型声明及测试辅助文件。两套数值不能直接相减。

使用本地 JDK 21 和项目现有 TypeScript 解析器读取语法树。每个 if、循环、非默认 case 分支、catch、三元表达式、逻辑与或逻辑或各记一次。嵌套函数独立计数，Java 方法和 lambda 分开统计。计数用于定位需阅读的代码，不能代替认知复杂度、覆盖率或缺陷率。20 和 40 只用于分组，不作为 CI 门槛。

变更记录使用 `git log -200 --no-merges --format= --name-only 12b9a686a`，按当时路径累计，未追溯重命名。新文件没有此前记录，不能据此认定其维护风险低。两版使用同一历史窗口，避免把第一轮集中拆分当作日常维护频率。
