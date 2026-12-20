# CC GUI 行内摘要 · 11 个 CLI 适配评估

[返回设计稿索引](../README.md) · [打开交互稿](index.html)

本评估记录 2026-12-12 实施前的基线。源码链接指向工作区文件，复查当时的行为请使用 Git 版本 `690c2c6fd`。范围以 [聊天选择器](../../../webview/src/components/ChatInputBox/types.ts) 和 [AI Bridge 分发入口](../../../ai-bridge/channel-manager.js) 为准。Antigravity CLI 的内部标识为 `gemini`。

当前交互稿使用演示数据。下文的 42 次调用来自评估时的回放。

**建议统一使用行内摘要，按能力逐步启用。** 所有 CLI 都有展示普通工具活动的路径。当前最大风险是工具与返回结果对应错误，以及同一轮被拆成多条消息后失去折叠状态。可以共用界面和交互规则，个别数据缺口需在各自的转换层处理。

## 实测差异

1. 把评估时回放的 42 个操作按记录顺序和原始工具类别传给当时的 [groupBlocks](../../../webview/src/components/MessageItem/groupBlocks.ts)。保留原型的六段边界，排除正文。六段分别生成 **13、1、4、9、3、1** 个展示单元，共 **31** 个。目标是 **6** 个。第一段的 6 条命令被分成 3 批，10 次网页搜索各自独立。第五段的两条命令和两张图也会分成三块。这个结果是分组函数的输出，不代表在线插件实测的 DOM 数量。
2. 将同一序列“命令 → 纯工具回执 → 正文 → 读文件”交给 [mergeConsecutiveAssistantMessages](../../../webview/src/utils/messageUtils.ts)。普通流式样例共用一个 `__turnId`，得到 3 条助手消息。无轮次标记的历史样例、同线程同轮的原生 Codex 样例各得到 1 条。三种情况下，用户都应看到前后两个活动组。只在一个 MessageItem 内记录当前组会漏掉跨消息的切换。
3. [工具分类](../../../webview/src/utils/toolConstants.ts) 中，`WebSearch`、`imageView`、`Write`、`ReadFile`、`Shell` 被分到 single。它们仍有机会被其他渲染器识别。测试中 `mcp__ide__read_file` 能识别为读文件，`mcp__jetbrains_ide__read_file` 不能。应优先使用明确的工具类型和命名空间，未知名称保留原名与参数。
4. 使用模拟 Kimi 可执行文件发送边界样例。两次无 ID 的 Shell 均得到 `kimi-tool-Shell`，带 `is_error: true` 的结果在此输入下被转为 false，正文与 tool_calls 同帧时只发出调用。该样例验证了转换器的行为，不代表每个 Kimi 版本都会产生这种输入。另测共用 marker 工具函数，连续两次无 ID 的调用均得到 `tool-1`。
5. [内容归一化](../../../webview/src/utils/contentBlockNormalize.ts) 仅把类型、ID、名称和输入放进工具块。样例附加的 timestamp 和 startedAt 均未保留。[结果索引](../../../webview/src/hooks/useChatComputations.ts) 用 tool_use_id 查找，重复 ID 有覆盖风险。不能用当前时间、整条合并消息时间或前端动画时长替代每条调用的真实时间。

## 逐项判断

风险等级是对本次改造所需验证工作的判断。高表示至少有一项容易丢失内容、错配结果或改变交互的路径，不代表该 CLI 整体不稳定。

| CLI | 风险 | 当前数据特点 | 上线前必须验证 |
|---|---|---|---|
| [Claude Code](../../../ai-bridge/services/claude/stream-event-processor.js) | 中 | SDK 工具块与用户侧回执并存，并行工具可能分多条返回 | 并行乱序、跨消息切组、Write 与 Edit、Task 子代理、权限拒绝、恢复后不重复 |
| [Codex](../../../ai-bridge/services/codex/codex-item-projection.js) | 高 | 原生条目快照、旧记录回放、命令包装与轮询、网页和图片、异步提问 | 原生与旧历史、分页前插、迟到结果、轮询去重。回放里的人工命令标题不能作为原生字段依赖 |
| [Grok CLI](../../../ai-bridge/services/grok/grok-event-normalizer.js) | 高 | ACP 更新和编辑许可、写入事件可能在轮末合成一对记录。[历史工具结果](../../../src/main/java/com/github/claudecodegui/provider/grok/GrokHistoryReader.java)中有写死 is_error=false 的分支 | 补发更新原行，拒绝不显示为成功，不凭缺失字段恢复失败状态 |
| [Kimi CLI](../../../ai-bridge/services/kimi/message-service.js) | 高 | 增长快照、按调用 ID 和参数去重。缺 ID、正文与工具同帧、错误字段需要额外验证 | 见上方模拟输入，补真实版本样本。历史空内容可能没有回执，不能一直转圈 |
| [OpenCode](../../../ai-bridge/services/opencode/message-service.js) | 中 | 兼容只发终态和分阶段事件，优先 callID。[历史恢复](../../../src/main/java/com/github/claudecodegui/provider/opencode/OpenCodeHistoryReader.java)可能跳过空输出 | 只有完成事件也只展示一次，空输出和缺结果分开处理 |
| [PI CLI](../../../ai-bridge/services/pi/message-service.js) | 中 | 明确开始和结束，传原始工具名与参数，缺 ID 会进入共用兜底 | 同名并发调用、路径参数、空 ID、终止后无结束事件 |
| [OMP CLI](../../../ai-bridge/services/omp/tool-mapping.js) | 高 | 一次操作能拆为多个任务或编辑区段，部分操作等结果到达才展示 | 模拟双任务得到 a 和 a#2，edit 开始阶段返回 null。调用数、文件数和修改次数分开，保留任务、表单和审批 |
| [DeepSeek Harness](../../../ai-bridge/services/dsh/events.js) | 中高 | 调用和回执的 ID、错误来源有多个位置，缺 ID 有固定兜底。[历史](../../../ai-bridge/services/dsh/history-service.js)按行还原 | 多轮同名调用、迟到回执、无输出、审批与提问，缺少明确关联时不猜配 |
| [Antigravity CLI](../../../ai-bridge/services/gemini/persistent-agy-service.js) | 高 | ACP 持续更新，同 ID 可补参数；另有[命令行及存储快照路径](../../../ai-bridge/services/gemini/message-service.js)，参数常为 PascalCase | 两条路径都测。参数补齐不新增行，重连后不串索引，保留 ask_question、invoke_subagent 和 update_steps |
| [MiniMax Code](../../../ai-bridge/services/minimax/message-service.js) | 中高 | 多种事件格式，部分中间状态无参数，只有完成时可能补发调用；部分结果仅传内容 | 同一调用只计一次，状态 4/5 不生成多行，明确区分未知与成功，验证缺 ID 的同名调用 |
| [ZCode](../../../ai-bridge/services/zcode/zcode-event-normalizer.js) | 中高 | 参数片段和状态经两条通道汇合，轮末可补齐未结束工具；[历史](../../../ai-bridge/services/zcode/history-service.js)按角色拆分 | 片段合并、取消、轮末补发、重载配对。合成结果不能当成真实命令输出或退出码 |

## 统一交互规则

- **开始与切换**。首条可见普通调用到达即展开。命令、搜索、文件、图片可在同一组内混排，按首次出现的顺序排列。出现正文后保留上一组展开，直到下个可见组真正开始才收起。工具完成、回执、同 ID 参数更新、隐藏轮询和空思考都不能单独触发切换。
- **显式操作优先**。用户手动展开的旧组保留，手动关掉的当前组不因下一条结果重开。最后一组在正文完成后保留，用户上滚不抢回底部。新会话与其他 CLI 不继承临时状态。历史首次展示建议只展开最近一组，载入更早页不播放入场动画、不改当前选择。
- **失败层级**。普通命令失败仅在展开的具体行标识，摘要没有失败数、红点或额外提醒。需要用户继续处理的审批、问题、登录或整轮失败独立可见。回执缺失的历史记录不显示运行中，不伪造成功。
- **文件与链接**。复用 [文件图标](../../../webview/src/utils/fileIcons.ts) 与 [插件文件链接](../../../webview/src/styles/less/components/message.less)。Vue、Java、图片按真实文件名取图标，未知扩展名用通用图标。正文文件链接保留绿色点线，文件行沿用正常文字色。真实路径与显示名分开，IDE 打开、行号定位和图片预览仍走现有入口。
- **真实数据优先**。命令描述复用 [presentCommand](../../../webview/src/utils/commandPresentation.ts)，先用可信描述，再用结构化动作，最后简化命令。原始内容按现有权限和脱敏规则提供。时间缺失时不占位，不为文案调用额外模型。CLI 只提供终态时直接展示完成记录，不补演运行过程。
- **动效和性能**。保留 200ms 收放、减少动态效果与键盘操作。普通列表跟随外层滚动，避免多个 3 行高的独立滚动区。折叠时不挂载大段输出和图片，详情按需加载。测试长批次、快速切组、复制、选中文字、缩放和上翻历史时的视口稳定性。

## 推荐落地顺序

1. **先固定行为测试**。用脱敏原始记录或合成事件构建回放，不把当前用户的对话、路径和截图提交到测试目录。每个 CLI 至少准备一组实时事件与对应历史，覆盖混合调用、正文续写、用户接管、终止与重开。把上方 42 → 6 的顺序作为一份独立回归样例。
2. **在共用展示层分组**。沿用 [MessageItem 过滤](../../../webview/src/components/MessageItem/MessageItem.tsx)，在 [消息列表](../../../webview/src/components/MessageList.tsx) 或共用 Hook 维护同轮当前组与手动状态，覆盖多个 MessageItem。用 CLI、会话、轮次和首个稳定调用标识定位组，区分父子任务。禁止用数组下标或文件名长期定位。缺 ID 在入口生成不冲突的稳定标识，无法确定配对时保留未关联状态。
3. **保留专用功能**。普通活动共用一套行内列表。编辑可使用紧凑文件行，但文件差异、撤销和变更统计继续由原组件处理。子代理、审批、提问、审查报告独立展示。计划与内部轮询沿用过滤规则。未知工具保留通用详情，不能静默丢弃。避免直接修改供撤销、用量、状态面板和历史导出共用的原消息。
4. **处理旧偏好**。已有[批量命令和编辑默认折叠设置](../../../webview/src/i18n/locales/zh.json)。建议新会话默认自动跟随，手动操作优先，保留已明确选择的默认收起偏好，编辑差异偏好独立。混合组无法由单一旧设置解释，需统一设置文案和多语言翻译。
5. **分批上线**。先在 Codex、Claude Code、PI 和 OpenCode 验证不同消息形态，再逐个验证剩余 7 个。评审阶段保留内部切换开关，无需给用户维护 11 套视图。各 CLI 均满足实时与重载数量、顺序、配对一致，待处理动作可达，文件操作无回归后再统一默认开启。

## 本轮验证边界

| 范围 | 通过 | 跳过 | 失败 |
|---|---:|---:|---:|
| 前端 Vitest，消息、工具、流式更新、滚动、审批与提问等 48 个测试文件 | 876 | 0 | 0 |
| Node 桥接层，选定的事件、历史、工具映射及相关回放 | 629 | 1 | 0 |
| Java 历史读取和注入等 20 个测试类 | 251 | 1 | 0 |
| 合计 | 1756 | 2 | 0 |

跳过项为 MiniMax 样本缺少推理事件，以及非 Windows 环境没有执行 WSL 图片恢复测试。另做了上文的分组、消息合并、调用身份和 Kimi 模拟输入探针。通过数反映现有实现的基线，未逐一连接 11 个真实 CLI，也没有把新原型接入生产组件运行。尚需在 JetBrains JCEF 内验证滚动、动画、IDE 文件跳转和实际权限流程。
