##### **2026年12月28日（v0.7.4）**

English:

🔧 Improvements
- **Enable the floating selection toolbar per project** in Settings → Behavior. It is now off by default.
- **Keep dropdown menus aligned with the input toolbar** when the chat panel is resized.

🐛 Fixes
- **Keep messages and attachments available for retry** if Node.js verification fails or you stop a send during verification. Switching sessions no longer redirects a pending send to the new session.
- **Keep approvals, answers and plan decisions tied to the displayed request** when multiple dialogs arrive together.
- **Keep late output from a previous turn out of the current reply** and prevent old loading updates from sending the next queued message early.
- **Protect drafts and images during window recovery** and hide more sensitive values in Hook previews.

中文：

🔧 改进
- **按项目开启选区浮动工具栏**。工具栏现默认关闭，可在「设置 → 行为」中开启。
- **调整聊天面板大小时，下拉菜单跟随输入工具栏移动**。

🐛 修复
- **Node.js 检测失败或检测期间停止发送时，保留消息和附件供重试**。切换会话后，待发消息不会误发到新会话。
- **权限确认、问题回答和计划审批只对当前显示的请求生效**，多个弹窗同时到达时也能按顺序处理。
- **避免上一轮迟到的内容混入当前回复**，防止旧的加载状态让队列提前发送下一条消息。
- **窗口恢复时保护草稿和图片**，并在 Hook 预览中隐藏更多敏感值。

##### **2026年12月26日（v0.7.3）**

English:

✨ Features
- **Search across Settings** with Ctrl+K or ⌘K. Find an option by keyword and jump to its panel. Settings now opens on Appearance.
- **Try settings before changing them**. Click a setting’s name to test send shortcuts, listen to notification sounds or compare how tool groups look expanded and collapsed. Previews leave your preferences unchanged.
- **Add instructions while Codex is working** (#2216). Choose “Insert into the running turn” on a queued message. Chat marks confirmed insertions, and you can retry unconfirmed messages from the queue.
- **Ask about selected code** (#2224). Use the floating toolbar to send a reference to CC GUI or ask a question. You can turn off the toolbar for each project.
- **Expand tool groups by default** (#2220) across all CLIs, including in past conversations. You can still collapse individual groups.

🔧 Improvements
- **Browse collapsible lists in Settings**. Skills are grouped by scope, MCP servers by connection status and Hooks by event. Search or filter each list to narrow the results.
- **Compare installed and target SDK versions** side by side. Updates default to the latest stable release. Rolling back or uninstalling an SDK requires confirmation.
- **See local dates on messages and compaction summaries** (#2201), including when you reopen a conversation.
- **Resize the chat panel more smoothly** with fewer unnecessary redraws.
- **Recover a frozen Windows chat tab** while keeping the active session. If your draft arrives after you start typing, you can add it to your input or discard it.

🐛 Fixes
- **Avoid overwriting MCP changes from another window** (#2207). If the server configuration has changed, refresh it before editing the address or command.
- **Keep answers and approvals next to the original Claude requests** (#2219). Cancelling approval during a permission change restores plan mode.
- **Prevent duplicate long prompts when loading older Codex conversations**. Inserting a message into a long conversation can now reuse the history index.
- **Prevent accidental new chats** when a saved session ID contains a line break (#2227).
- **Show OpenCode reasoning separately from reply text** and mark failed tool calls correctly (#2228).
- **Avoid repeated sign-in prompts during Antigravity quota checks**. Automatic checks pause when sign-in is required. You can retry after signing in.
- **Show DSH connection errors** without starting a second host when authentication fails.
- **Copy readable local file paths** from chat links, preserving spaces and Chinese characters.
- **Show Codex, DSH and Grok question dialogs in your interface language** (#2222).

中文：

✨ 新功能
- **跨页面搜索设置**。在设置中按 Ctrl+K 或 ⌘K，输入关键词即可跳转到对应页面。打开设置时默认显示“外观”。
- **设置支持交互预览**。点击设置项名称，可以试用发送快捷键、试听提示音，或对比工具分组展开和收起时的效果。预览不会更改已保存的设置。
- **在 Codex 回复过程中补充指令**（#2216）。在排队消息上选择“插入当前回合”，无需中断回复。对话会标记已确认插入的消息，未确认送达的消息可在队列中重试。
- **选中代码后直接提问**（#2224）。通过浮动工具栏将代码引用发送到 CC GUI，或针对选中内容提问。可按项目关闭工具栏。
- **默认展开工具分组**（#2220）。该选项适用于所有 CLI，也对历史会话生效。仍可手动收起单个分组。

🔧 优化
- **分组管理 Skills、MCP 服务和 Hooks**。三个列表分别按作用域、连接状态和触发事件分组，支持折叠、搜索和筛选。
- **并排查看 SDK 的已安装版本和目标版本**。更新时默认选择最新稳定版，回退或卸载前会请求确认。
- **消息与压缩摘要显示本地日期**（#2201），重新打开历史会话后也能查看。
- **调整聊天面板大小时更流畅**，减少了不必要的重绘和画面抖动。
- **在 Windows 上恢复卡住的聊天标签页**，保留当前会话。如果草稿恢复时你已开始输入，可以将草稿追加到新内容后，也可以丢弃草稿。

🐛 修复
- **避免覆盖其他窗口对 MCP 服务的修改**（#2207）。如果服务配置已变更，需要先刷新再修改地址或命令。
- **在 Claude 会话中，回答和审批记录紧跟对应的请求显示**（#2219）。切换权限期间取消审批时，恢复计划模式。
- **修复加载旧版 Codex 历史时重复显示大段输入的问题**。在长会话中插入消息时，还可以复用历史索引。
- **避免恢复会话时误开新对话**（#2227）。会话 ID 含有换行符时，插件会拒绝该恢复请求。
- **OpenCode 的推理过程与回复正文分开显示**，工具调用失败时也能正确标记（#2228）。
- **避免查询 Antigravity 额度时反复弹出登录提示**。需要登录时会暂停自动查询，登录后可手动重试。
- **DSH 连接失败时显示具体原因**，认证失败时不再重复启动服务。
- **从聊天链接复制本地文件路径时保留空格和中文**，粘贴后可直接使用。
- **Codex、DSH 和 Grok 的提问对话框跟随界面语言**（#2222）。

##### **2026年12月22日（v0.7.2）**

English:

✨ Features
- **Choose Claude Opus 5.6 or Sonnet 5.6** in the model picker. Sonnet 5.5 is now the default. Saved selections of the built-in Opus 5 and Sonnet 5 models move to their respective 5.5 versions. Custom model IDs stay unchanged (by @zhukunpenglinyutong)

🔧 Improvements
- **Keep your draft when switching CLIs**. The new conversation opens with your unsent text, file references and screenshots ready to edit. Selecting the current CLI again keeps the conversation open (by @zhukunpenglinyutong)
- **Switch how token counts appear** in Settings → Usage Statistics. Click “Total tokens” to cycle through compact numbers, Chinese units and full counts. Charts and daily totals follow your choice, and the dashboard remembers it next time (by @zhukunpenglinyutong)

🐛 Fixes
- **Keep permission modes separate after restoring a tab** (#2204). When you switch from a restored Claude chat to Codex or Gemini, the first message uses that CLI’s own permissions even if Claude was in Full Auto mode (by @GGMGG, @zhukunpenglinyutong)
- **Retry settings that fail to load at startup** (#2204), including the send shortcut and streaming preference. When you switch Claude or Codex chats, late responses from the previous session can no longer overwrite the current provider or model list (by @GGMGG, @zhukunpenglinyutong)
- **Keep new Codex messages visible while loading older ones** (#2205). The chat puts out-of-order batches back in sequence, ignores duplicates and lets you retry an incomplete page without losing newer replies (by @GGMGG, @zhukunpenglinyutong)
- **Show the result of a Skills refresh only after it finishes** (#2208). If a refresh fails, Claude and Codex keep the last complete list for the current workspace. Codex now uses the same list in Settings and chat suggestions, so switching workspaces clears old skill paths (by @GGMGG, @zhukunpenglinyutong)

中文：

✨ 新功能
- **Claude 模型列表新增 Opus 5.6 和 Sonnet 5.6**。默认模型改为 Sonnet 5.5。此前选用的内置 Opus 5 和 Sonnet 5 会分别迁移到 Opus 5.5 和 Sonnet 5.5，自定义模型 ID 保持不变（by @zhukunpenglinyutong）

🔧 优化
- **切换 CLI 时保留草稿**。新对话会保留尚未发送的文字、文件引用和截图，可以继续编辑。再次选择当前 CLI 时，原对话保持不变（by @zhukunpenglinyutong）
- **恢复 Token 数字格式切换**。在“设置 → 使用统计”中点击“Token 总数”，可在 K/M/B 等缩写、万/亿等中文单位和完整数字之间切换。图表和每日明细同步更新，下次打开时保留所选格式（by @zhukunpenglinyutong）

🐛 修复
- **恢复标签页后，各 CLI 保留各自的权限模式**（#2204）。即使恢复的 Claude 对话开启了“全自动”，切换到 Codex 或 Gemini 后，第一条消息也会使用对应 CLI 的权限设置（by @GGMGG、@zhukunpenglinyutong）
- **启动时读取设置失败会自动重试**（#2204），避免发送快捷键、流式输出等设置未生效。切换 Claude 或 Codex 会话后，旧会话延迟返回的结果不会再覆盖当前供应商或模型列表（by @GGMGG、@zhukunpenglinyutong）
- **向上翻阅 Codex 历史记录时保留最新消息**（#2205）。分批加载的消息会按原顺序显示，重复收到的内容只显示一次。历史页加载不完整时可以重试，期间收到的新回复也会保留（by @GGMGG、@zhukunpenglinyutong）
- **Skills 列表刷新完成后再提示结果**（#2208）。刷新失败时，Claude 和 Codex 会保留当前工作区上次加载的完整列表。Codex 设置页与聊天输入框的补全建议共用同一份列表，切换工作区后不会再引用旧路径（by @GGMGG、@zhukunpenglinyutong）

---

##### **2026年12月20日（v0.7.1）**

English:

- Recover pending messages and attachments when reopening a conversation. Messages whose delivery is uncertain require an explicit retry.
- Ask Claude a side question with /btw and follow up in a separate panel. Side questions respect the selected model’s reasoning settings and stay out of the main conversation.
- Keep Claude questions and replies in order across automatic context compaction, including when you stop a reply or receive a delayed history update.
- Preserve selected file paths when editing queued messages or inserting instructions into a running Claude turn.
- Keep streamed text, thinking and tool calls in order in Codex and Gemini. Mixed right-to-left and left-to-right chat text now follows each paragraph’s direction.
- Remove empty queue backups and isolate damaged cache files so other projects can still save their queues.

中文：

- 重新打开会话时，可以恢复待发送的消息和附件。发送状态不明确的消息需要手动确认重试。
- 使用 /btw 向 Claude 旁问，在独立面板中继续追问。旁问遵循所选模型的推理设置，不会写入主对话。
- Claude 自动压缩上下文后，即使中途停止生成或延迟收到历史记录，也能保留问题和分段回答的顺序，避免内容消失或重复。
- 编辑排队消息或向正在执行的 Claude 任务插入指令时，保留所选文件的实际路径。
- 修复 Codex 和 Gemini 流式回复中文字、思考和工具调用的顺序问题。混排不同书写方向的文字时，聊天区会按段落确定方向。
- 自动清理空队列备份，隔离损坏的缓存文件，避免影响其他项目保存队列。

---

##### **2026年12月16日（v0.7）**

English:

✨ Features
- **View usage statistics locally** in Settings → Usage. CC GUI reads logs from Claude Code, Codex, Antigravity, DSH, Gemini CLI and OpenCode without a separate TokenTracker installation. Pause and resume a scan or retry a single source. Filter token usage by date and source, compare models and projects, and export daily totals as CSV. Cost estimates use offline reference prices; when some models have no price, the total shows the priced part as a lower bound (≥). Usage stays in the statistics after the CLI deletes old logs. The CSV excludes project names, file paths and chat content. History from the previous TokenTracker dashboard isn't imported, and CC GUI no longer uses a globally installed `tokentracker-cli` (by @zhukunpenglinyutong)
- **Add instructions while Claude is working** (#2155, #2186). On supported Claude CLI versions, choose “Insert into the running turn” on a queued message to correct or clarify your request without stopping the reply. A badge shows whether Claude took the message in this turn, started a new turn or has yet to confirm delivery. The message keeps its place in the conversation after a reload (by @57ggfk, @saligia3173, @zhukunpenglinyutong)
- **Search earlier questions across pages** in long Claude and Codex conversations. The Question directory finds prompts even on pages you haven’t loaded. Open a result to see the reply and its tool output, then use “Back to latest messages” to return to the conversation (by @zhukunpenglinyutong)
- **Get CLI update reminders in chat**. Skip a version or snooze the reminder for 24 hours. If you installed Codex through Homebrew, you can update it now or after the current reply. The notice shows the update stage and elapsed time, and checks the installed version before reporting success (by @zhukunpenglinyutong)
- **Show your IDEA background image in chat**. Turn on “Use IDEA background image” to follow the IDE wallpaper and its opacity as you resize the panel. If no image is available, the chat uses your saved background color (by @zhukunpenglinyutong)

🔧 Improvements
- **Send messages sooner in large projects** (#2172). The IDE limits how long it waits for editor context. If you press Stop while it’s still gathering context, the message stays unsent. Quick Fix checks that the original code still matches before applying an edit (by @saligia3173, @zhukunpenglinyutong)
- **Claude spends less time waiting for MCP servers** (#2154). By default, Claude waits up to one second at startup and lets slower servers finish connecting in the background. An explicit `CLAUDE_CODE_MCP_STARTUP_WAIT_MS` setting still takes precedence (by @saligia3173, @zhukunpenglinyutong)
- **Scroll more smoothly during replies**. The chat handles regular scrolling separately from Ctrl+wheel zoom and keeps tool rows in place as new text arrives (by @zhukunpenglinyutong)
- **Read long commands and their output more easily** (#2179). Commands scroll across the full available width and appear separately from their output. Text, icons and copy buttons line up in file edits and background tasks (by @saligia3173, @zhukunpenglinyutong)
- **Save chat history directly from the IDE**. Choose where to save the formatted JSON file without passing the entire conversation through the chat view. DSH exports now read the selected DSH session even if Claude has a session with the same ID (by @zhukunpenglinyutong)
- **Choose a chat for Markdown review comments** from a popup when several tabs are open (#2186). If the selected tab switches conversations while the popup is open, the plugin stops the transfer to keep comments out of the wrong chat (by @saligia3173)
- **Codex checks multiple subagent statuses together**. If a session scan fails, subagents with cached results keep their status (by @zhukunpenglinyutong)

🐛 Fixes
- **Codex asks before editing files in Suggest Mode** (#2166), including when executing an approved plan. Restoring settings or retrying a plan keeps the approval requirement. Read-only commands can run directly, and the sandbox may block some shell writes outright (by @Weirdo-W, @zhukunpenglinyutong)
- **Codex counts only confirmed MCP file edits** (#2175). Failed edits and dry runs stay out of file totals and undo history. Changes to the final newline now appear correctly in previews and can be undone (by @saligia3173, @zhukunpenglinyutong)
- **Reloading chat mid-reply preserves thinking and text** (#2154). Claude and ZCode keep the order of thinking, tool calls and reply text. New text continues in the right reply, and Stop remains available (by @saligia3173)
- **Claude keeps repeated text while streaming** (#2182). A fragment that starts like the previous one no longer loses its opening words. Replayed copies of the full text no longer duplicate parts of a reply or thinking block (by @xqnode, @zhukunpenglinyutong)
- **Claude subscription usage appears again** (#2176). The five-hour and seven-day windows reset independently. Switching to an API key or a third-party provider no longer shows the previous Claude subscription’s quota (by @Zulfiddinovich, @zhukunpenglinyutong)
- **DSH 0.3.0-rc.2 can list and open sessions again** (#2181). The plugin recognizes the new model catalog endpoint and still supports DSH 0.2.x (by @hesixian, @zhukunpenglinyutong)
- **File links preserve plus signs** (#2183). Clicking a chat link to a path such as `C++/main.cpp` now opens the correct file (by @xqnode)
- **Temporary directory checks respect folder boundaries** (#2187). A path such as `/tmp-project` no longer gets rewritten as if it were inside `/tmp` (by @751836594, @zhukunpenglinyutong)
- **Typing and resizing no longer leave stale text on screen** when the IDE combines several chat redraws into one (by @zhukunpenglinyutong)

中文：

✨ 新功能
- **在本机查看使用统计**。打开“设置 → 使用统计”，无需另装 TokenTracker，即可汇总 Claude Code、Codex、Antigravity、DSH、Gemini CLI 和 OpenCode 的本地日志。同步可暂停、继续，也可单独重试某个来源。可按日期和来源筛选 Token 用量，对比各模型和项目，或将每日汇总导出为 CSV。费用按离线参考价估算，部分模型缺少单价时，总额只计已知部分并标为下限（≥）。CLI 删除旧日志后，已统计的用量仍会保留。CSV 不含项目名、文件路径或对话内容。原 TokenTracker 面板的历史数据不会导入，CC GUI 也不再使用全局安装的 `tokentracker-cli`（by @zhukunpenglinyutong）
- **在 Claude 回复期间补充指令**（#2155、#2186）。使用支持此功能的 Claude CLI 时，在排队消息旁点击“插入当前回合”，无需停止回复就能补充要求或纠正方向。消息标记会显示指令已插入本回合、已另开一轮处理，或尚未确认送达。重新加载后，消息仍留在插入时的位置（by @57ggfk、@saligia3173、@zhukunpenglinyutong）
- **跨页搜索之前的提问**。在 Claude 和 Codex 的长对话中，“提问目录”也能搜到尚未加载的历史页。点击结果即可查看当时的回复和工具输出，再点“返回最新消息”回到对话末尾（by @zhukunpenglinyutong）
- **在聊天中接收 CLI 更新提醒**。可跳过当前版本或选择 24 小时后再提醒。通过 Homebrew 安装的 Codex 支持一键更新，可立即开始或等本轮回复结束后再更新。提醒栏会显示更新阶段和耗时，核对安装版本后再提示成功（by @zhukunpenglinyutong）
- **聊天区支持跟随 IDEA 背景图**。开启“跟随 IDEA 背景图”后，调整面板大小时，背景图仍与 IDE 对齐并保持原有透明度。没有可用图片时，聊天区使用已保存的背景色（by @zhukunpenglinyutong）

🔧 优化
- **缩短大型项目中发送消息的等待时间**（#2172）。IDE 会限制收集编辑器上下文的等待时间，收集期间点击停止即可取消发送。快速修复在应用修改前会核对原选区的代码是否仍然匹配（by @saligia3173、@zhukunpenglinyutong）
- **减少 Claude 首条消息等待 MCP 服务启动的时间**（#2154）。默认最多等待 1 秒，连接较慢的服务会在后台继续连接。如果已设置 `CLAUDE_CODE_MCP_STARTUP_WAIT_MS`，仍以该设置为准（by @saligia3173、@zhukunpenglinyutong）
- **流式回复时滚动更流畅**。普通滚动与 Ctrl+滚轮缩放分开处理。回复文字更新时，无需重复绘制已有的工具记录（by @zhukunpenglinyutong）
- **长命令和输出更易阅读**（#2179）。命令可在整行宽度内横向滚动，并与输出分开显示。文件编辑和后台任务中的文字、图标及复制按钮也已对齐（by @saligia3173、@zhukunpenglinyutong）
- **直接通过 IDE 保存对话记录**。选择保存位置后，IDE 会直接写入排版好的 JSON 文件，无需将整段对话传到聊天页面。导出 DSH 会话时，即使 Claude 有同 ID 的会话，也会读取选中的 DSH 记录（by @zhukunpenglinyutong）
- **通过弹出列表选择接收 Markdown 评审批注的对话**（#2186）。打开多个标签页时，如果所选标签页在选择期间切换了会话，插件会取消本次发送，避免将批注发到其他对话（by @saligia3173）
- **批量查询 Codex 子代理状态**。即使扫描会话失败，已有缓存的子代理仍会保留各自的状态（by @zhukunpenglinyutong）

🐛 修复
- **Codex 建议模式在修改文件前请求确认**（#2166）。执行已批准的计划、恢复设置或重试计划时，仍会保留文件修改审批。只读命令可直接执行，部分 Shell 写入可能被沙箱直接拒绝（by @Weirdo-W、@zhukunpenglinyutong）
- **Codex 只统计已确认成功的 MCP 文件修改**（#2175）。失败的编辑和仅预演的操作不会计入文件变更统计或撤销记录。文件末尾换行符的变化也能正确预览和撤销（by @saligia3173、@zhukunpenglinyutong）
- **回复中途重新加载聊天页面后保留思考过程和正文**（#2154）。Claude 和 ZCode 的思考、工具调用与正文保持原有顺序，后续文字会接在正确的回复中，停止按钮仍可使用（by @saligia3173）
- **修复 Claude 流式输出重复或漏字的问题**（#2182）。相邻片段开头相同时，不再误删后一个片段的开头。重复收到完整内容时，也不会在回复或思考过程中重复显示同一段文字（by @xqnode、@zhukunpenglinyutong）
- **恢复 Claude 订阅额度显示**（#2176）。5 小时和 7 天的额度按各自周期重置。切换到 API 密钥或第三方供应商后，不再显示之前的 Claude 订阅额度（by @Zulfiddinovich、@zhukunpenglinyutong）
- **使用 DSH 0.3.0-rc.2 时可以正常查看和打开历史会话**（#2181）。插件已适配新版模型目录接口，同时兼容 DSH 0.2.x（by @hesixian、@zhukunpenglinyutong）
- **文件链接保留路径中的加号**（#2183）。点击聊天中的 `C++/main.cpp` 等链接时，可以打开正确的文件（by @xqnode）
- **临时目录按完整目录名匹配**（#2187）。例如，工具不会再把 `/tmp-project` 误当成 `/tmp` 的子目录并改写路径（by @751836594、@zhukunpenglinyutong）
- **修复输入文字或调整面板大小时的残影**。IDE 合并多次界面刷新时，聊天区也能显示最新内容（by @zhukunpenglinyutong）

---

##### **2026年12月11日（v0.6.9）**

English:

✨ Features
- **Zoom only the conversation** (#1333, #2149): Ctrl+wheel and trackpad pinch zoom only the message list, from 50% to 200% in 10% steps, and Ctrl+0 resets it to 100%. The input box and header keep their size, and the level is kept after a restart. These gestures no longer zoom the whole plugin; the font size in Settings still scales everything (by @VirtualVapor502, @zhukunpenglinyutong)
- **Antigravity asks for tool approval in the IDE** (#2148): when an agy tool needs approval, the IDE permission dialog now asks you, instead of agy denying the request before you see it. Stop cancels the turn even while it is starting, and a `/compact` turn shows its summary and token counts. A model or mode that agy rejects shows a notice. Older agy versions keep the previous behavior (by @gujuji996, @zhukunpenglinyutong)
- **Antigravity Auto mode and a separate Sandbox switch** (#2152): agy's Auto mode is in the mode picker, and the mode can be changed while a session is running. Sandbox is now its own switch in the model menu, so it works with any mode; tabs that used the old Sandbox mode move to Default with Sandbox on. When a change cannot apply to the running turn, a notice says it applies from the next turn (by @gujuji996, @zhukunpenglinyutong)
- **Tabs show when a chat waits for you** (#2156): a tab whose chat is waiting for a permission, a question or a plan approval shows an amber dot with a tooltip, and goes back to its previous status after you answer. This is only inside the IDE; there is no system notification yet (by @probaku1234)
- **Jump to an earlier question** from the Question directory. Hover over the turn counter to browse, or click it to search your questions. Press Enter to jump to the first match (by @zhukunpenglinyutong)
- **Review tool activity alongside each reply**. Commands, searches, file operations and screenshots appear in collapsible groups. Expand a step to inspect its output, keep a group open or turn on “Collapse tool summaries by default” for all CLIs (by @zhukunpenglinyutong)
- **Handle questions, permissions and plan approvals in one panel** at the bottom of the chat. It shows how many requests are waiting and keeps your draft answer or plan feedback when you collapse it (by @zhukunpenglinyutong)
- **Preview images in chat**. Click a draft attachment, a screenshot from a tool or a local image embedded in a Markdown reply to see it at a larger size (by @zhukunpenglinyutong)
- **Choose which queued message to send next** with Send now. It requests a stop and waits for the current turn to finish before sending the selected message (by @zhukunpenglinyutong)
- **Browse history for the current CLI** in collapsible date groups. Search by title or session ID, filter by favorites and sort within each group by recency, message count or file size. Copy the session ID from the row menu to resume a chat in the CLI (#2161, by @GGMGG, @zhukunpenglinyutong)
- **Check remaining subscription quota** at a glance. Click the ring to keep usage pace, reset time and any forecast of running out early in view. Click the period label to switch between available quota windows (by @zhukunpenglinyutong)
- **Right-to-left text in the chat** (#2122, #2139): Persian, Arabic and Hebrew text in replies, lists, quotes, tables, sent messages and the input box now shows right to left, and English blocks stay left to right. Code and math always stay left to right. Each block takes its direction from its first word, so a block that starts with English, such as a file name, stays left to right. There is no manual switch (by @hebulin, @zhukunpenglinyutong)

🔧 Improvements
- **Long conversations stay responsive while a reply streams**: the chat reuses settled history and does less work for each streamed piece, for both Claude and Codex. Clearing or switching a conversation now frees the memory the old one held (by @zhukunpenglinyutong)
- **Settings layout**: Usage sits next to Providers, Permissions is in the tools group, Community is in the maintenance group, and pet settings are under Other. The CLI list is split into installed and not installed tools, one row each; click a row to see its description, path and links. The docs and changelog links on the Community page are icon buttons (by @zhukunpenglinyutong)
- **Stop Claude background tasks between replies**. The empty input shows how many tasks are still running and offers Stop. Type a message or add an attachment to bring back Send (by @zhukunpenglinyutong)
- **Codex history loads the next page in advance** as you scroll toward the end of the list (by @zhukunpenglinyutong)
- **Chat text defaults to 90%** when no font size preference is saved (by @zhukunpenglinyutong)
- **The Community page in the Chinese interface** links to the author's AI coding course at nengyongai.cn (by @zhukunpenglinyutong)
- **README sponsors section** (by @zhukunpenglinyutong)

🐛 Fixes
- **Repeated prompts keep their own replies and attachments**: sending the same text twice, such as "continue", keeps two separate turns, attachments stay with the message they were sent with, and a late history update no longer drops or repeats the newer message. After switching sessions, tabs or windows, history and replies from the old session no longer show in the new one, and Stop no longer cuts the reply already shown. One cause of a sent message showing as two identical bubbles is also fixed (by @zhukunpenglinyutong)
- **Background project windows no longer blank or reload by themselves** (#1943, #2134): with several project windows open, the chat in a window you were not using was reloaded about once a minute and could be blank when you came back. Time in the background no longer counts as a freeze. A chat that really freezes is still reloaded while its window is active; in a window you are not using, it is recovered after you switch back (by @mvanhorn, @zhukunpenglinyutong)
- **Switching Claude providers no longer keeps the old route or model** (#2146). Switching providers or returning to CLI login clears the base URL, token and models that the previous provider wrote to `~/.claude/settings.json`. Manually edited model values stay when the new provider does not specify a replacement. The open chat loads the new model list unless you picked a supplier for that chat yourself, and a model missing from the new list resets to the default. Only the current tab follows the switch. If you are already on CLI login and replies still go to an old relay, switch to another provider and back once (by @Zulfiddinovich, @zhukunpenglinyutong)
- **Claude background follow-ups keep the Stop button** (#2141): when a background task finishes after your turn and the Claude CLI starts a follow-up turn, the Stop button stays and queued messages wait until it ends. The follow-up reply shows below the finished reply instead of in the wrong bubble or not at all (by @saligia3173)
- **Claude `/compact` shows its summary card and statistics right away** (#2145): the card could disappear and the statistics appeared only after a restart. Both now show when compaction finishes and stay after a reload. A streaming reply also keeps growing after the backend revises an earlier part, instead of freezing (by @saligia3173)
- **ZCode CLI 0.18 works** (#2151): every send failed with "zcode app-server exited (code=1)". The app-server now starts, the model picker also lists catalog models such as GLM-5.4 for bigmodel.cn and z.ai endpoints, and a rejected model shows the real error. Setups that sign in to ZCode only with OAuth, with no API key in the ZCode desktop config, still fail on 0.18 (by @dustdragonpzc, @zhukunpenglinyutong)
- **Antigravity subagent cards and questions** (#2157): agy subagent cards show their role, prompt and status and open their transcript, instead of showing "Unknown", running forever or failing with "Invalid agent id". A pending `ask_question` card is no longer marked as interrupted when the turn ends (by @gujuji996)
- **Antigravity usage totals and undo** (#2138): agy token totals now merge the streamed and stored counts of each step instead of taking only one, also after agy switches to a new conversation. Undo and Diff check the file again right before writing and restore exactly the version you reviewed, and files with a BOM no longer get a second one. Undo now refuses an edit whose new text appears more than once in the file, such as a replace-all edit (by @saligia3173, @zhukunpenglinyutong)
- **The Codex context ring uses your custom context window** (#2164): the "Maximum context" set on a Codex custom model was overridden by the window Codex reports. Your setting now wins, and it only changes the display. If you set it below Codex's own window, the ring can reach 100% before Codex compacts (by @GGMGG)
- **Safer file undo** checks the creation receipt against the exact file and tool invocation before removing a file, even when a tool ID repeats (by @zhukunpenglinyutong)
- **Chat tabs recover after a renderer crash**. Hidden tabs wait until you return. You can also choose “Reload Current Chat View” from the tool window’s gear menu if the chat stops responding (by @zhukunpenglinyutong)
- **Antigravity approvals stay within the current session and turn**. If agy rejects a switch to read-only mode, the prompt stops before it can run with the previous edit permissions (by @zhukunpenglinyutong)
- **Messages the bridge refuses stay queued for manual retry**. Refreshing the Codex model list no longer resends them automatically (by @zhukunpenglinyutong)
- **The Codex model picker refreshes when opened**. For custom providers it can fill in missing models and descriptions from a recent official catalog. CLI login uses the live list, and the running CLI determines Ultra support (by @zhukunpenglinyutong)

中文：

✨ 新功能
- **只缩放对话区域**（#1333、#2149）：Ctrl+滚轮和触控板双指缩放只缩放消息列表，范围 50% 到 200%，每档 10%，Ctrl+0 恢复到 100%。输入框和标题栏保持原大小，缩放级别在重启后保留。这些手势不再缩放整个插件界面；设置中的字体大小仍会缩放全部界面（by @VirtualVapor502、@zhukunpenglinyutong）
- **Antigravity 在 IDE 中请求工具授权**（#2148）：agy 的工具需要授权时，现在由 IDE 权限对话框询问你，不再在你看到之前就被 agy 拒绝。点击停止在回合启动过程中也能取消该回合，`/compact` 回合会显示摘要和 token 用量。agy 拒绝的模型或模式会弹出提示。较旧的 agy 版本保持原有行为（by @gujuji996、@zhukunpenglinyutong）
- **Antigravity 支持 Auto 模式，沙箱改为独立开关**（#2152）：模式选择器中新增 agy 的 Auto 模式，会话运行中也可以切换模式。沙箱现在是模型菜单中的独立开关，可以和任意模式搭配；使用旧沙箱模式的标签页会改为默认模式并打开沙箱开关。切换无法作用于正在进行的回合时，会提示从下一回合起生效（by @gujuji996、@zhukunpenglinyutong）
- **标签页显示正在等你操作的对话**（#2156）：对话在等待权限确认、问题回答或计划批准时，标签页会显示琥珀色圆点和提示，回答后恢复原来的状态。仅在 IDE 内显示，暂不发送系统通知（by @probaku1234）
- **通过“提问目录”跳回之前的提问**。鼠标悬停在回合计数上可浏览目录，点击后可搜索提问，按回车跳到第一条匹配结果（by @zhukunpenglinyutong）
- **在回复中分组查看工具执行过程**。命令、搜索、文件操作和截图按组显示，可展开单步查看输出，也可让某组保持展开。设置中可为所有 CLI 开启“默认收起工具摘要”（by @zhukunpenglinyutong）
- **在聊天底部统一处理提问、权限确认和计划审批**。面板会显示还有多少请求在排队，收起后保留已填写的回答或计划修改意见（by @zhukunpenglinyutong）
- **在聊天中预览图片**。点击待发送的图片附件、工具返回的截图或 Markdown 回复中嵌入的本地图片，即可放大查看（by @zhukunpenglinyutong）
- **选择下一条要发送的排队消息**。点击“立即发送”会请求停止当前回复，等本轮结束后再发送选中的消息（by @zhukunpenglinyutong）
- **按日期分组浏览当前 CLI 的历史对话**。可折叠分组、按标题或会话 ID 搜索、只看收藏，也可在组内按更新时间、消息数或文件大小排序。从单条记录的菜单复制会话 ID 后，可在 CLI 中恢复对话（#2161，by @GGMGG、@zhukunpenglinyutong）
- **订阅额度环显示剩余百分比**。点击圆环可固定详情面板，查看消耗速度和重置时间。如果按当前速度会提前用完额度，面板还会显示预计用完时间。点击周期标签可切换统计周期（by @zhukunpenglinyutong）
- **聊天支持从右到左的文字**（#2122、#2139）：回复、列表、引用、表格、已发送消息和输入框中的波斯语、阿拉伯语和希伯来语文字现在从右到左显示，英文块仍从左到右。代码和数学公式始终从左到右。每个块按第一个词决定方向，因此以英文开头的块（例如以文件名开头）仍从左到右显示。没有手动切换选项（by @hebulin、@zhukunpenglinyutong）

🔧 优化
- **长对话在流式回复时保持流畅**：聊天会复用已完成的历史，对每段流式输出做更少的计算，Claude 和 Codex 都适用。清空或切换对话后，旧对话占用的内存会被释放（by @zhukunpenglinyutong）
- **设置页布局调整**：使用统计移到供应商管理旁边，权限配置移入工具分组，官方交流群移入维护分组，宠物设置移到其他设置中。CLI 列表分为已安装和未安装两组，每个工具一行，点击行可查看说明、路径和链接。官方交流群页面中的文档和更新日志链接改为图标按钮（by @zhukunpenglinyutong）
- **回复结束后仍可停止 Claude 后台任务**。输入框为空时会显示运行中的任务数和停止按钮，输入文字或添加附件后恢复发送按钮（by @zhukunpenglinyutong）
- **浏览 Codex 历史记录时自动预加载下一页**，滚动到列表末尾时可继续往下看（by @zhukunpenglinyutong）
- **未设置字号时，聊天文字默认按 90% 显示**（by @zhukunpenglinyutong）
- **中文界面的官方交流群页面**新增课程横幅，链接到作者在 nengyongai.cn 的 AI 编程课程（by @zhukunpenglinyutong）
- **README 新增赞助商板块**（by @zhukunpenglinyutong）

🐛 修复
- **重复的提问保留各自的回复和附件**：两次发送相同的文字（例如 “继续”）会保留为两个独立的回合，附件留在发送时所属的消息上，迟到的历史更新不再丢失或重复较新的消息。切换会话、标签页或窗口后，旧会话的历史和回复不再显示在新会话中，停止也不再截断已显示的回复。同时修复了已发送消息显示为两个相同气泡的一种原因（by @zhukunpenglinyutong）
- **后台项目窗口不再自行空白或重新加载**（#1943、#2134）：同时打开多个项目窗口时，未在使用的窗口中的聊天大约每分钟被重新加载一次，切回时可能是空白的。在后台的时间不再被当作卡死。真正卡死的聊天在其窗口处于活动状态时仍会被重新加载；在未使用的窗口中，切回后才会恢复（by @mvanhorn、@zhukunpenglinyutong）
- **切换 Claude 供应商不再保留旧的路由和模型**（#2146）。切换供应商或切回 CLI 登录时，会删除上一个供应商写入 `~/.claude/settings.json` 的 base URL、token 和模型。新供应商未指定模型时，会保留你手动修改过的模型。当前对话会加载新的模型列表，除非你为该对话单独选择过供应商；新列表中没有的模型会重置为默认模型。只有当前标签页会跟随切换。如果你已经在使用 CLI 登录，回复却仍然发往旧的中转，请切换到其他供应商再切回一次（by @Zulfiddinovich、@zhukunpenglinyutong）
- **Claude 后台任务的后续回合保留停止按钮**（#2141）：后台任务在你的回合结束后完成、Claude CLI 开始后续回合时，停止按钮会保留，排队的消息会等它结束再发送。后续回复显示在已完成的回复下方，不再进入错误的气泡或丢失（by @saligia3173）
- **Claude `/compact` 立即显示摘要卡片和统计**（#2145）：此前卡片可能消失，统计要重启后才出现。现在压缩完成后两者立即显示，重新加载后仍保留。后端修订前面的内容后，流式回复也会继续增长，不再停住（by @saligia3173）
- **支持 ZCode CLI 0.18**（#2151）：此前每次发送都报 “zcode app-server exited (code=1)”。现在 app-server 可以启动，bigmodel.cn 和 z.ai 端点的模型选择器还会列出 GLM-5.4 等目录中的模型，模型被拒绝时显示真实的错误。只用 OAuth 登录 ZCode、ZCode 桌面端配置中没有 API key 的情况在 0.18 上仍会失败（by @dustdragonpzc、@zhukunpenglinyutong）
- **Antigravity 子 agent 卡片和提问**（#2157）：agy 子 agent 卡片会显示角色、提示词和状态，并能打开对话记录，不再显示 “Unknown”、一直运行或报 “Invalid agent id”。等待回答的 `ask_question` 卡片在回合结束时不再被标记为已中断（by @gujuji996）
- **Antigravity 用量统计和撤销**（#2138）：agy 的 token 总量现在合并每一步的流式计数和存储计数，不再只取其中一个，agy 切换到新对话后也是如此。撤销和 Diff 在写入前会再次检查文件，并准确恢复你审阅过的版本；带 BOM 的文件不再被写入第二个 BOM。某次编辑的新文本在文件中出现不止一次时（例如全部替换的编辑），撤销现在会拒绝执行（by @saligia3173、@zhukunpenglinyutong）
- **Codex 上下文环使用你设置的上下文窗口**（#2164）：此前 Codex 自定义模型中设置的 “最大上下文” 会被 Codex 上报的窗口覆盖。现在以你的设置为准，且只影响显示。如果设置得比 Codex 自身的窗口小，上下文环可能在 Codex 压缩前就显示 100%（by @GGMGG）
- **撤销文件创建前核对工具调用和文件路径**，避免工具 ID 重复时把其他文件的创建回执用于当前文件（by @zhukunpenglinyutong）
- **聊天界面在渲染进程崩溃后自动恢复**，隐藏的标签页会等到切回时再恢复。聊天无响应时，也可从工具窗口的齿轮菜单选择“重新加载当前聊天界面”（by @zhukunpenglinyutong）
- **Antigravity 仅在当前会话的本轮对话中处理授权请求**。如果 agy 拒绝切换到只读模式，本次请求会停止，避免沿用之前的编辑权限（by @zhukunpenglinyutong）
- **桥接服务拒收的消息留在队列中，等待手动重试**。刷新 Codex 模型列表不再自动重发这些消息（by @zhukunpenglinyutong）
- **打开 Codex 模型选择器时自动刷新列表**。自定义供应商可从近期的官方目录缓存中补充缺失的模型和说明。使用 CLI 登录时只显示实时返回的列表，Ultra 支持情况由当前 CLI 确认（by @zhukunpenglinyutong）

---

##### **2026年12月1日（v0.6.8）**

English:

✨ Features
- **Codex usage in the context bar** (#2117, #2118, #2129, #2130): the input bar shows how much of your Codex subscription quota is used, each window labeled by its real length, with the plan tier in the tooltip. It appears when the conversation runs on the Codex CLI login. Readings past their reset time are hidden here and in the provider menu (by @toxeh, @saligia3173, @zhukunpenglinyutong)
- **Antigravity quota in the provider menu** (#2117): hover Antigravity in the provider menu to see the account's quota windows, and the context bar shows the usage of the pool the selected model draws from (by @saligia3173, @zhukunpenglinyutong)
- **Antigravity task plans, file edits and compaction** (#2132): agy's plan fills the Tasks tab, its file edits show in edit cards and the changed-files list with undo, and a `/compact` turn shows the summary card instead of an empty reply (by @saligia3173, @zhukunpenglinyutong)
- **Edits to the same file share one row** (#2131): the edit group shows one row per file with the number of edits, and its diff shows them combined (by @Mrlihao, @zhukunpenglinyutong)

🔧 Improvements
- **A follow-up reply that arrives after a turn stays in one bubble** (#2132) instead of splitting into a bubble per piece (by @saligia3173, @zhukunpenglinyutong)
- **A hint under failed browser tool calls** (#2104, #2124): when a browser tool call fails because the browser cannot be reached or the page address cannot be verified, a short note explains that the error comes from that tool and how to report it. Browser control itself is not changed (by @Faq)

🐛 Fixes
- **OMP's ask tool no longer hangs on omp 19** (#2115): from omp 19 the `ask` tool sends a whole HTML form, which the plugin never answered. Each field is now asked in the question dialog, including the yes/no cards of omp 19.4, and an answer that breaks a field's rule is asked once more with the reason (by @Sojiroh)
- **MiniMax history shows again with mcode 0.7.x and newer** (#2116): the history list stayed empty and reopening a session failed with "Session history not found". Compacted sessions no longer show their recent turns twice (by @whyz23901, @zhukunpenglinyutong)
- **DSH history shows the reply text** (#2121, #2125): reopened DSH sessions showed tool cards without the replies, the list showed 0 messages, image-only prompts disappeared and some failed tools showed as successful (by @Faq, @zhukunpenglinyutong)
- **Settings, hooks and session conversion work in WSL projects** (#2060, #2126): on `\\wsl.localhost` paths, saving settings, saving or toggling a hook, and converting a session failed, because the IDE's WSL file system has no file locks. A converted session also keeps its file permissions instead of becoming readable by other users (by @Faq, @zhukunpenglinyutong)
- **Adding a provider works when `config.json` has no provider list** (#2126): a `claude` or `codex` section holding only `current` made adding or saving a provider fail (by @Faq)
- **Closed dialogs no longer stay on screen** (#2126): the chat panel could keep showing a closed confirm, provider or hook dialog until it was resized (by @Faq)

中文：

✨ 新功能
- **上下文栏显示 Codex 用量**（#2117、#2118、#2129、#2130）：输入框上方显示 Codex 订阅额度的已用比例，每个窗口按实际时长标注，悬停提示中显示套餐等级。仅在对话使用 Codex CLI 登录账号时显示。已过重置时间的读数在这里和 Provider 菜单中都会隐藏（by @toxeh、@saligia3173、@zhukunpenglinyutong）
- **Provider 菜单显示 Antigravity 额度**（#2117）：在 Provider 菜单中悬停 Antigravity 即可查看账号的各个额度窗口，上下文栏显示当前模型所用额度池的用量（by @saligia3173、@zhukunpenglinyutong）
- **Antigravity 任务计划、文件编辑和上下文压缩**（#2132）：agy 的计划会显示在 Tasks 标签页，文件编辑会显示在编辑卡片和改动文件列表中并支持撤销，`/compact` 回合显示摘要卡片，不再是空回复（by @saligia3173、@zhukunpenglinyutong）
- **同一文件的多次编辑合并为一行**（#2131）：编辑组中每个文件只占一行并显示编辑次数，diff 中显示合并后的全部改动（by @Mrlihao、@zhukunpenglinyutong）

🔧 优化
- **回合结束后到达的后续回复保持在一个气泡中**（#2132），不再每段拆成一个气泡（by @saligia3173、@zhukunpenglinyutong）
- **浏览器工具调用失败时给出提示**（#2104、#2124）：浏览器工具因无法连接浏览器或无法确认页面地址而失败时，卡片下方会说明该错误来自这个工具，并提示如何反馈。浏览器控制本身没有变化（by @Faq）

🐛 修复
- **omp 19 上 OMP 的 ask 工具不再卡住**（#2115）：从 omp 19 起，`ask` 工具会一次发送整个 HTML 表单，插件此前没有应答。现在会在问题对话框中逐项询问，包括 omp 19.4 的是/否卡片；不符合字段规则的回答会附上原因再询问一次（by @Sojiroh）
- **mcode 0.7.x 及以上版本的 MiniMax 历史恢复显示**（#2116）：此前历史列表为空，重新打开会话会报 “Session history not found”。压缩过的会话不再把最近的回合显示两遍（by @whyz23901、@zhukunpenglinyutong）
- **DSH 历史显示回复内容**（#2121、#2125）：重新打开 DSH 会话时只有工具卡片没有回复，列表显示 0 条消息，只有图片的提示词会消失，部分失败的工具显示为成功（by @Faq、@zhukunpenglinyutong）
- **WSL 项目中可以保存设置、Hooks 并转换会话**（#2060、#2126）：在 `\\wsl.localhost` 路径下，保存设置、保存或开关 hook、转换会话都会失败，因为 IDE 的 WSL 文件系统不支持文件锁。转换后的会话也会保留原有文件权限，不再变成其他用户可读（by @Faq、@zhukunpenglinyutong）
- **`config.json` 中没有供应商列表时也能添加供应商**（#2126）：`claude` 或 `codex` 段只有 `current` 时，添加或保存供应商会失败（by @Faq）
- **关闭的对话框不再残留在界面上**（#2126）：聊天面板此前可能一直显示已关闭的确认、供应商或 hook 对话框，直到调整面板大小（by @Faq）

---

##### **2026年11月25日（v0.6.7）**

English:

✨ Features
- **Antigravity CLI (agy) as a provider** (#1098, #2024): chat with Google's Antigravity terminal agent from the provider menu, with its models, thinking summaries, context usage, plan usage, a sandbox permission mode and restored history including subagent conversations. A turn that produces no output for a set number of minutes is stopped automatically and the likely cause is shown; set it to 0 in Settings to turn this off. Sign in by running `agy` once in a terminal; the plugin does not handle Google login (by @toxeh, @zhukunpenglinyutong)
- **Markdown preview annotations (beta)** (#1935): comment on passages in the IDE's own Markdown preview and send the comments to the chat as a review draft you check before sending. Off by default; turn it on in Settings. Requires IntelliJ IDEA 2024.3 or newer and the bundled Markdown plugin (by @IcarusAegis, @zhukunpenglinyutong)
- **Use a custom Claude config directory** (#2049, #2097, #2103, #2110): set a directory in Settings > Basic Configuration, or keep using `CLAUDE_CONFIG_DIR`. Chat history, session actions, the Claude process, the plugin's `settings.json` and MCP servers then use it instead of `~/.claude`. The Skills and Hooks pages, slash commands and plugins still read `~/.claude` for now, so a hook toggled there does not apply to the custom directory yet (by @Faq, @zhukunpenglinyutong)
- **Regenerate a session title** (#1997, #2111): a refresh button on the history row and in the chat header writes a new title from the conversation, using the supplier the conversation is bound to (by @Mrlihao, @EeeasyCode, @zhukunpenglinyutong)
- **Notifications name their tab** (#1958, #2112): a toast shows which chat tab it came from, and clicking it focuses that tab (by @beluga73)

🔧 Improvements
- **Hidden chat tabs render less**: a chat browser that is not on screen is throttled, so background tabs use less CPU and GPU (#2094) (by @romanbesedinskiy-jpg, @zhukunpenglinyutong)
- **Node.js path messages follow the IDE language** instead of always being Chinese (#2101) (by @Faq)
- **Windows setup guide**: `docs/WINDOWS_GUIDE.md` covers Node.js, Claude, Codex and WSL setup and common errors, linked from the README (#2108) (by @rokkalababu-dotcom, @zhukunpenglinyutong)
- **Smaller README images** (by @zhukunpenglinyutong)

🐛 Fixes
- **Multi-line prompts reach npm-installed CLIs on Windows intact** (#1820, #2093): OpenCode, Grok, Kimi, Pi and other CLIs started through a `.cmd` shim received only the first line, because cmd.exe ends the command at a line break. A standard npm shim is now run with Node directly for such prompts (by @hebulin, @zhukunpenglinyutong)
- **Claude CLI `.cmd` and `.bat` launchers start on Windows** (#2049, #2110): a Claude CLI path pointing at a batch launcher now starts, and its error output reaches the chat (by @Faq)
- **Codex relay suppliers work again** (#2099): since v0.6.6, a globally active relay provider using `experimental_bearer_token`, `http_headers`, no key or a provider table in `~/.codex/config.toml` failed every send, model list and history read with "The conversation supplier is unavailable or invalid". The active provider now falls back to the native launch (by @zhukunpenglinyutong)
- **Answers appear with relays that stream only thinking**: some Claude-compatible relays stream thinking but deliver the answer only at the end, and only the thinking bubble was shown (by @zhukunpenglinyutong)
- **Codex turns survive a session refresh** (#2100): refreshing or reloading the session no longer cuts off a running Codex turn (by @saligia3173, @zhukunpenglinyutong)
- **Chat starts on Linux with in-process JCEF** (#2113): when JCEF runs in the IDE process, the missing `libjawt.so` is loaded first so the chat no longer stays blank, and a notice offers a retry or restart when startup still fails (by @saligia3173, @zhukunpenglinyutong)
- **Changes outside the project open as a read-only diff** (#2105) instead of failing silently (by @R-Tsubasa)
- **The stop button shows right after Enter sends**: it looked unchanged until hovered (by @zhukunpenglinyutong)

中文：

✨ 新功能
- **新增 Antigravity CLI（agy）供应商**（#1098、#2024）：可以在 Provider 菜单中使用 Google 的 Antigravity 终端 agent，支持模型列表、thinking 摘要、上下文用量、套餐用量、沙箱权限模式，恢复历史时包含子 agent 对话。回合在设定的分钟数内没有任何输出时会被自动停止，并提示可能原因；在设置中设为 0 即可关闭。请先在终端运行一次 `agy` 完成登录，插件不处理 Google 登录（by @toxeh、@zhukunpenglinyutong）
- **Markdown 预览批注（Beta）**（#1935）：可以在 IDE 原生 Markdown 预览中对段落添加批注，批注会作为评审草稿加入聊天输入框，发送前可检查。默认关闭，需在设置中开启。要求 IntelliJ IDEA 2024.3 及以上并启用内置 Markdown 插件（by @IcarusAegis、@zhukunpenglinyutong）
- **支持自定义 Claude 配置目录**（#2049、#2097、#2103、#2110）：可以在 设置 > 基础配置 中指定目录，或继续使用 `CLAUDE_CONFIG_DIR`。聊天历史、会话操作、Claude 进程、插件写入的 `settings.json` 和 MCP 服务器都会改用该目录而不是 `~/.claude`。Skills 和 Hooks 页面、斜杠命令和插件目前仍读取 `~/.claude`，因此在 Hooks 页面开关的 hook 暂时不会作用于自定义目录（by @Faq、@zhukunpenglinyutong）
- **重新生成会话标题**（#1997、#2111）：历史记录行和聊天标题栏新增刷新按钮，会根据对话内容重新生成标题，并使用该对话绑定的供应商（by @Mrlihao、@EeeasyCode、@zhukunpenglinyutong）
- **通知显示来源标签页**（#1958、#2112）：通知会显示来自哪个聊天标签页，点击即可切换到该标签页（by @beluga73）

🔧 优化
- **隐藏的聊天标签页减少渲染**：不在屏幕上的聊天浏览器会降低帧率，后台标签页占用更少的 CPU 和 GPU（#2094）（by @romanbesedinskiy-jpg、@zhukunpenglinyutong）
- **Node.js 路径相关提示跟随 IDE 语言**，不再固定显示中文（#2101）（by @Faq）
- **Windows 配置指南**：新增 `docs/WINDOWS_GUIDE.md`，说明 Node.js、Claude、Codex 与 WSL 的配置和常见错误，README 中有入口（#2108）（by @rokkalababu-dotcom、@zhukunpenglinyutong）
- **压缩 README 图片**（by @zhukunpenglinyutong）

🐛 修复
- **Windows 上多行提示词完整传给 npm 安装的 CLI**（#1820、#2093）：通过 `.cmd` 启动器运行的 OpenCode、Grok、Kimi、Pi 等 CLI 此前只收到第一行，因为 cmd.exe 遇到换行就结束命令。现在遇到多行提示词时，标准 npm 启动器会直接用 Node 运行（by @hebulin、@zhukunpenglinyutong）
- **Windows 上可以使用 `.cmd` / `.bat` 形式的 Claude CLI 启动器**（#2049、#2110）：Claude CLI 路径指向批处理启动器时可以正常启动，其错误输出也会显示在聊天中（by @Faq）
- **Codex 中转供应商恢复可用**（#2099）：自 v0.6.6 起，全局启用的中转供应商如果使用 `experimental_bearer_token`、`http_headers`、不配置密钥，或供应商表写在 `~/.codex/config.toml` 中，发送消息、获取模型列表和读取历史都会报 “The conversation supplier is unavailable or invalid”。现在当前启用的供应商会回退到原生方式启动（by @zhukunpenglinyutong）
- **只流式返回 thinking 的中转也能显示回答**：部分 Claude 兼容中转只流式发送 thinking，回答在最后才一次性给出，此前只显示 thinking 气泡（by @zhukunpenglinyutong）
- **刷新会话不再中断进行中的 Codex 回合**（#2100）（by @saligia3173、@zhukunpenglinyutong）
- **Linux 上进程内 JCEF 可以启动聊天**（#2113）：JCEF 运行在 IDE 进程内时，会先加载缺失的 `libjawt.so`，聊天页不再空白；仍启动失败时会提示重试或重启 IDE（by @saligia3173、@zhukunpenglinyutong）
- **项目外文件的改动以只读 diff 打开**（#2105），不再静默失败（by @R-Tsubasa）
- **按 Enter 发送后停止按钮立即显示**：此前要鼠标悬停才能看出变化（by @zhukunpenglinyutong）

---

##### **2026年11月16日（v0.6.6-fix1）**

English:

✨ Features
- **Choose the API supplier per conversation** (#2067): Claude and Codex chats can each be bound to their own supplier from the provider menu in the input box. The menu now changes only the current conversation, not the global active provider in Settings. A change made while a turn is running applies from the next turn, and restored history reopens with its supplier (by @GGMGG, @zhukunpenglinyutong)
- **Native Codex Ultra and Claude Ultracode** (#1268, #1998): Codex models whose catalog lists Ultra can run at the Ultra reasoning level, and Claude Code 2.1.284 or later can turn on Ultracode per conversation. Background workflows appear in the task panel and can be stopped, and Stop and session switches keep each turn with the session that started it (by @patpatpat123, @zhukunpenglinyutong)
- **Run OMP over RPC** (#2072): OMP chats now use omp's RPC mode, with tool approvals, questions, approval modes, plan usage and per-step usage, and history restores with its tool calls (by @Sojiroh)
- **Manage hooks in Settings** (#1878): a Hooks page lists Claude and Codex hooks by scope and event, and lets you enable, disable, view and edit them. Edits keep the native file structure and save a backup you can restore, including when a group was moved or deleted outside the plugin (by @GGMGG, @zhukunpenglinyutong)
- **Show balances for relay vendors** (#1781): the plan-usage indicator shows the balance for DeepSeek, Moonshot and OpenRouter and the usage of the OpenCode Go plan. It follows the supplier the conversation is bound to (by @Mrlihao, @zhukunpenglinyutong)
- **Match session history by Git remote** (#2031): an optional setting lists Codex and Claude Code history from other directories of the same repository, matched by normalized remote host, owner and name. Opening such a session first confirms the directory it will run in (by @kochpy)

🔧 Improvements
- **MiniMax Code for mcode 0.5.5** (#2000): the new stream protocol is parsed, images are attached natively with `--file`, multi-line prompts go through stdin, and `MINIMAX_DATA_DIR` is honored for models and history. On Windows, dead `.cmd` shims are skipped, shims run by their quoted full path and GBK error output is decoded. Commit messages and prompt enhancement with MiniMax also pass the prompt through stdin on Windows (by @whyz23901, @zhukunpenglinyutong)
- **Grok turns time out on inactivity, not on a fixed clock** (#2038): a long Grok turn keeps running while it is still producing output, running a terminal or waiting on a permission, and a hard cap still ends a turn that never finishes. Terminal processes are stopped by process group (by @toxeh, @zhukunpenglinyutong)
- **Honor permission rules from settings.json in default mode** (#566, #2055): allow, ask and deny rules from your own `~/.claude/settings.json` now apply. The plugin still asks when the repository's project settings carry allow rules or define a sandbox, agents, skills or commands, since those files come with the repository (by @Faq)
- **Send each model the thinking setting it accepts** (#1949, #2078): commit messages, titles and other one-shot requests no longer fail on models that reject disabled thinking (by @EeeasyCode)
- **Update tokentracker-cli to 1.5.4** (#2041): older installs and running servers are upgraded automatically (by @Faq, @zhukunpenglinyutong)
- **Smaller plugin**: unused bundled React, Babel and Marked libraries (3.4 MB) are removed (by @zhukunpenglinyutong)
- **Security updates**: DOMPurify 3.4.17 and Mermaid 11.17.2 (by @zhukunpenglinyutong)
- **Releases are tested first**: a tag release now runs the full test suite before it is published. Codex CLI 0.146 and 0.163 are checked on Linux, macOS and Windows, and the Java suite passes on Windows (#2083, #2085, #2087) (by @GGMGG, @Faq, @zhukunpenglinyutong)
- **Dead bridge callbacks are removed and checked**: twelve Java-to-webview calls that no function implements are gone, together with the message types, result pushes and helpers only they used, and `WebviewCallbackContractTest` now fails when Java calls a webview function name that appears nowhere in production code (by @zhukunpenglinyutong)

🐛 Fixes
- **The chat loads on IntelliJ 2024.1**: JBCefClient up to build 241 keeps only the last registered request handler, and the navigation guard's null resource answer replaced the asset handler, so every chat tab failed with `Failed to fetch`. All request callbacks are now one combined handler that applies the 2024.3+ merge rule everywhere. A startup failure page shows the boot stage, error, plugin/IDE/JCEF versions, user agent and browser features, so a screenshot is enough to diagnose the environment (by @zhukunpenglinyutong)
- **Slash commands dispatch natively again** (#2092): per-turn IDE context is prepended before attachments and the user input stays in the final text block, so `/compact` and other forwarded commands are recognized again while the persistent query is still reused. Leading and legacy trailing context are hidden once across history and transport, and native command records are filtered by the actual user input, so selected code no longer hides an ordinary message or removes quoted text. CI now runs the dispatch test against SDK 0.3.182 and 0.3.311 (by @gadfly3173, @zhukunpenglinyutong)
- **Stop cancels the DSH host turn** (#1966, #2091): Stop only killed the local bridge process, so the host kept running the turn, and Windows force-kills the process, so no signal handler could send the cancel. Stop now runs a new `dsh cancel` channel command before killing the send process and awaits the cancel from the SIGTERM handler on Linux and macOS. When the host reports its cancelled turn end first, the turn shows as interrupted instead of a red `cancelled` error, and a second cancel can no longer reach the turn the host starts next (by @Faq, @zhukunpenglinyutong)
- **Codex resumes legacy-provider threads on 0.169**: Codex 0.169 reports the resume provider mismatch only as text, so the structured-data recovery stopped triggering. The thread's recorded model provider is read first and the chat starts under that id, reserved ids (`openai`, `ollama`, `lmstudio`) are never aliased, and chats created under `codemoss_session` resume through the same path (by @zhukunpenglinyutong)
- **A Codex CLI that predates `--listen` is diagnosed**: a CLI such as 0.93 prints its version but exits on the option, which used to show the generic "incomplete install" card. A dedicated card now gives the update and `CODEX_BIN` steps in all 10 locales (by @zhukunpenglinyutong)
- **Codex history no longer offers an empty Load more**: `thread/list` pages are global, so a page can hold only other projects' sessions; paging stopped as soon as the filtered page was empty and left a live cursor. The native cursor now keeps advancing until a page matches this project, and Load more is shown only for Codex native history (by @zhukunpenglinyutong)
- **Restored turns show their duration and token footer again**: the footer disappeared after reloading a session for every provider except Codex, because the converter dropped the timestamp, message id and usage the reconstruction needs, and a merged multi-row turn took the first row's empty values. A restored turn now ends up with the same footer as the live turn (by @zhukunpenglinyutong)
- **Late callbacks from a previous Grok or ZCode turn are dropped**: a late error or completion from the old provider process cleared busy and loading, inserted an ERROR row into the next turn and could overwrite its session id. All four handlers now share `TurnGuard` with the turn owner they were started for, and Stop still settles the stopped turn through its own handler (by @zhukunpenglinyutong)
- **Prompt enhancement works through relays that stream no text**: the non-streaming retry already used for commit messages now also covers the enhancer, so relays such as DeepSeek no longer fail with "Claude enhancement response is empty" (by @zhukunpenglinyutong)
- **Grok fails pending requests when its stdin pipe breaks**: an EPIPE was uncaught and blamed on whichever request was active. Pending requests now reject and the client is marked closed, so the runtime is recycled (by @zhukunpenglinyutong)
- **OpenCode installed as the desktop app is detected** (#2019, #2089): the app ships its CLI as `opencode-cli` (`opencode-cli.exe` on Windows), so Settings reported it as not installed and Commit AI / Prompt Enhancer treated it as unavailable. Both the bridge and the Java status detector now fall back to that name (by @Faq, @zhukunpenglinyutong)
- **WSL npm uses the WSL node and cleans the WSL cache** (#2068): npm's script starts with `#!/usr/bin/env node` and a non-interactive `wsl` command only has the default PATH, so SDK installs and version queries failed with `env: 'node': No such file or directory`. When `wsl which npm` finds nothing, npm now runs through the configured node; Volta, mise and asdf shims keep running directly; results that are not Linux paths, such as a Windows npm under `/mnt/`, are ignored; and `npm cache clean` cleans the WSL cache instead of a Windows one (by @Faq, @zhukunpenglinyutong)
- **Project Claude settings load only in trusted projects** (#2057, #2059): in a project opened in Safe Mode, the repository's hooks, `.mcp.json` servers, CLAUDE.md, skills, agents, commands and permission rules are no longer loaded, so a cloned repository cannot run a hook or start an MCP server without asking. Your own settings still apply, and trusting the project in the IDE brings everything back on the next request. A one-time notice explains this and offers Trust Project. Older IDEs that open a recent project without a trust dialog count it as untrusted (by @Faq)
- **Answers from background-task follow-ups appear in the chat** (#2069, #2070): when a background task finishes after the turn, the reply Claude writes about it is shown right away instead of staying invisible (by @8p98h2fgnd-max, @zhukunpenglinyutong)
- **Keep All remembers edits by content** (#1875): accepted edits are matched by what they changed instead of their position in the transcript, so a repeated edit, an apply_patch rename or a finished subagent no longer comes back after Keep All (by @R-Tsubasa, @zhukunpenglinyutong)
- **Keep your Codex configuration during CLI migration** (#1988): plugin model aliases move from `config.toml` into the `config.toml.ccgui` sidecar so Codex CLI 0.166 no longer warns or refuses `--strict-config`, and the previous file is backed up as `config.toml.pre-cli-migration*.bak`. Comments in `config.toml` are not kept when it is rewritten (by @GGMGG, @zhukunpenglinyutong)
- **The six-hour runtime cap no longer kills active turns** (#1983, #2077): a long turn or a running background task is kept; only a runtime that is busy and silent for two hours is reclaimed, and that turn now ends with an error instead of freezing every chat (by @Faq, @zhukunpenglinyutong)
- **Hidden windows no longer trigger the render watchdog** (#2074, #2076): time spent hidden is not counted as a render stall, so the chat is not reloaded when you come back (by @Faq)
- **Restore Codex history from WSL** (#2075): the history directory is resolved after the WSL node path is applied, so restored WSL sessions no longer lose their history (by @nikitasnv)
- **External links no longer replace the chat** (#2073): web links, including middle-clicked ones, open in the browser (by @romanbesedinskiy-jpg)
- **Allow or deny MCP tools that ask with an empty form** (#2079, #2080) (by @Faq)
- **Fenced code inside list items renders correctly** (#2046, #2066) (by @hebulin, @zhukunpenglinyutong)
- **Codex settings failures are reported** (#2081, #2086): when Codex settings cannot be applied, a translated error appears and you can reopen the chat to retry (by @GGMGG)
- **Supplier bindings follow the conversation** (#2086): a conversation started before any supplier was configured picks up the first one, and deleting a history entry also removes its supplier binding (by @GGMGG)
- **Restore OMP writes from WSL sessions on Windows** (#2084): a restored write to an absolute Linux path shows as a Write card again (by @Faq)
- **New sessions in a ZCode tab stay on ZCode**: after New Session or loading history in a ZCode tab, messages were sent to Claude (by @zhukunpenglinyutong)
- **Supplier-bound chats apply effort and model changes in place**: changing effort or model no longer restarts the Claude CLI, opening `/context` no longer restarts it, and switching the Codex supplier no longer keeps the previous supplier's Ultra level. OMP receives its top level when Ultra was selected for Codex (by @zhukunpenglinyutong)
- **Smaller fixes**: the context ring after a webview reload uses the conversation's supplier and the OMP, OpenCode and Grok context windows; OMP plan usage and models work from a Windows install path with spaces; Windows no longer flashes a console when a CLI is stopped; Grok cannot signal a reused process group; time-ago labels are localized in Russian, Chinese and Japanese; new strings are translated in all locales; Codex API deprecation notices meant for client developers no longer pop up; hovering a file link to a Windows network path no longer contacts the remote host; the token tracker proxy rejects dot segments in paths (by @zhukunpenglinyutong)

中文：

✨ 新功能
- **按对话选择 API 供应商**（#2067）：Claude 与 Codex 对话可以在输入框的 Provider 菜单中各自绑定供应商。该菜单现在只修改当前对话，不再修改设置页中的全局 Provider。回合进行中修改的供应商从下一轮生效，恢复历史时会带回其供应商（by @GGMGG、@zhukunpenglinyutong）
- **原生 Codex Ultra 与 Claude Ultracode**（#1268、#1998）：模型目录中声明支持 Ultra 的 Codex 模型可以使用 Ultra 推理强度；Claude Code 2.1.284 及以上可以按对话开启 Ultracode。后台工作流会显示在任务面板中并可停止；停止和切换会话时，每个回合都归属于发起它的会话（by @patpatpat123、@zhukunpenglinyutong）
- **OMP 改为 RPC 模式运行**（#2072）：OMP 对话支持工具审批、提问、审批模式、套餐用量和逐步用量，恢复历史时保留工具调用（by @Sojiroh）
- **在设置中管理 Hooks**（#1878）：Hooks 页面按作用域和事件列出 Claude 与 Codex 的 hook，支持启用、停用、查看和编辑。编辑会保留原生文件结构并保存可恢复的备份，即使分组在插件外被移动或删除也能恢复（by @GGMGG、@zhukunpenglinyutong）
- **显示中转厂商余额**（#1781）：用量指示器可显示 DeepSeek、Moonshot、OpenRouter 的余额，以及 OpenCode Go 套餐的用量，并跟随当前对话绑定的供应商（by @Mrlihao、@zhukunpenglinyutong）
- **按 Git 远端匹配历史会话**（#2031）：开启该设置后，会列出同一仓库其他目录中的 Codex 与 Claude Code 历史，按规范化后的远端主机、所有者和仓库名匹配。打开这类会话前会先确认它的运行目录（by @kochpy）

🔧 优化
- **MiniMax Code 适配 mcode 0.5.5**（#2000）：支持新的流式协议，图片通过 `--file` 原生附加，多行提示词通过 stdin 传入，模型与历史读取遵循 `MINIMAX_DATA_DIR`。Windows 上会跳过失效的 `.cmd` 启动器，按带引号的完整路径启动，并正确解码 GBK 错误输出。使用 MiniMax 生成提交信息和增强提示词时，Windows 上同样通过 stdin 传入提示词（by @whyz23901、@zhukunpenglinyutong）
- **Grok 回合按无活动时间超时**（#2038）：只要仍在输出、运行终端或等待权限确认，较长的 Grok 回合会继续运行；始终无法结束的回合仍由硬性上限终止。终端进程按进程组停止（by @toxeh、@zhukunpenglinyutong）
- **默认模式下遵循 settings.json 中的权限规则**（#566、#2055）：你自己的 `~/.claude/settings.json` 中的 allow、ask、deny 规则现在生效。项目设置随仓库一起分发，因此项目中含有 allow 规则，或定义了沙箱、agents、skills、commands 时，插件仍会询问（by @Faq）
- **按模型发送其支持的 thinking 设置**（#1949、#2078）：生成提交信息、标题等一次性请求不再因模型拒绝关闭 thinking 而失败（by @EeeasyCode）
- **tokentracker-cli 升级到 1.5.4**（#2041）：旧版本安装和正在运行的服务会自动升级（by @Faq、@zhukunpenglinyutong）
- **插件体积更小**：移除未使用的内置 React、Babel 与 Marked 库（3.4 MB）（by @zhukunpenglinyutong）
- **安全更新**：DOMPurify 升级到 3.4.17，Mermaid 升级到 11.17.2（by @zhukunpenglinyutong）
- **发布前先跑测试**：打 tag 发布时会先运行完整测试套件，通过后才发布。Codex CLI 0.146 与 0.163 在 Linux、macOS、Windows 上做兼容性测试，Java 测试在 Windows 上全部通过（#2083、#2085、#2087）（by @GGMGG、@Faq、@zhukunpenglinyutong）
- **移除无用的桥接回调并加入校验**：十二个在网页端没有对应函数实现的 Java 调用被删除，只服务于它们的消息类型、结果推送与辅助方法一并移除；`WebviewCallbackContractTest` 现在会在 Java 调用生产代码中不存在的网页函数名时失败（by @zhukunpenglinyutong）

🐛 修复
- **IntelliJ 2024.1 上聊天可以正常加载**：build 241 及更早的 JBCefClient 只保留最后注册的请求处理器，导航守卫返回的空资源响应覆盖了资源处理器，导致所有聊天标签页报 `Failed to fetch`。现在所有请求回调合并为一个处理器，统一应用 2024.3+ 的合并规则。启动失败页会显示启动阶段、错误、插件/IDE/JCEF 版本、User-Agent 与浏览器特性，凭一张截图即可判断环境问题（by @zhukunpenglinyutong）
- **斜杠命令恢复原生分发**（#2092）：每轮的 IDE 上下文改为放在附件之前，用户输入保留在最后一个文本块，`/compact` 等转发命令重新被识别，同时仍复用长连接查询。开头上下文与旧版尾部上下文在历史与传输中各隐藏一次，原生命令记录按实际用户输入过滤，选中的代码不再隐藏普通消息或删掉引用的文字。CI 现在用 SDK 0.3.182 与 0.3.311 运行分发测试（by @gadfly3173、@zhukunpenglinyutong）
- **按 Stop 会取消 DSH 宿主的回合**（#1966、#2091）：此前 Stop 只结束本地桥进程，宿主仍在继续执行；Windows 用 taskkill 强杀进程，信号处理器无法发出取消。现在 Stop 会先通过新增的 `dsh cancel` 通道命令发送取消，再结束发送进程；Linux 与 macOS 的 SIGTERM 处理器也会等待取消完成。若宿主先返回已取消的回合结束，聊天显示为“已中断”，不再出现红色 `cancelled` 错误；第二次取消也不会误伤宿主接下来开始的回合（by @Faq、@zhukunpenglinyutong）
- **Codex 0.169 上恢复旧供应商线程**：Codex 0.169 只在文本中报告恢复时的供应商不匹配，结构化数据恢复因此不再触发。现在先用 `thread/read` 读取线程记录的模型供应商并以该 id 启动，保留 id（`openai`、`ollama`、`lmstudio`）不会被别名替换，`codemoss_session` 下创建的对话也走同一条恢复路径（by @zhukunpenglinyutong）
- **Codex CLI 早于 `--listen` 时给出明确提示**：0.93 这类 CLI 会打印版本后因该选项退出，此前只显示笼统的“安装不完整”卡片。现在有专门的卡片，在全部 10 种语言中给出更新与 `CODEX_BIN` 的处理步骤（by @zhukunpenglinyutong）
- **Codex 历史不再出现空的“加载更多”**：`thread/list` 分页是全局的，一页可能只有其他项目的会话，过滤后为空就停止翻页，留下仍可点击的游标。现在会继续推进原生游标直到某页包含本项目；只有 Codex 原生历史才显示“加载更多”（by @zhukunpenglinyutong）
- **恢复的回合重新显示时长与 token 页脚**：除 Codex 外，重新加载会话后每轮页脚消失，原因是转换器丢掉了重建所需的 timestamp、message id 与 usage，合并多行回合时又取了第一行的空值。现在恢复的回合与实时回合得到相同的页脚（by @zhukunpenglinyutong）
- **上一轮 Grok / ZCode 的迟到回调被丢弃**：旧供应商进程的迟到错误或完成会清掉 busy 与 loading，把 ERROR 行插入新一轮，还可能覆盖新会话 id。四个处理器现在共用 `TurnGuard` 并携带启动时的回合所有者；Stop 后该回合仍由自己的处理器正常收尾（by @zhukunpenglinyutong）
- **中转流式返回空文本时提示词增强可用**：生成提交信息时已有的非流式重试现在也覆盖增强器，DeepSeek 等中转不再报 “Claude enhancement response is empty”（by @zhukunpenglinyutong）
- **Grok 的 stdin 断管时正确失败**：EPIPE 此前未被捕获，会被归咎于当时活跃的请求。现在待处理请求会被拒绝并标记客户端关闭，运行时随后回收（by @zhukunpenglinyutong）
- **识别以桌面应用方式安装的 OpenCode**（#2019、#2089）：桌面版 CLI 名为 `opencode-cli`（Windows 为 `opencode-cli.exe`），此前设置页显示未安装，提交信息与提示词增强也认为不可用。桥接与 Java 状态检测现在都会回退到该名称（by @Faq、@zhukunpenglinyutong）
- **WSL 中的 npm 使用 WSL 的 node 并清理 WSL 缓存**（#2068）：npm 脚本以 `#!/usr/bin/env node` 开头，而非交互式 `wsl` 命令只有默认 PATH，SDK 安装与版本查询会报 `env: 'node': No such file or directory`。当 `wsl which npm` 找不到 npm 时，改用配置的 node 运行 npm；Volta、mise、asdf 的 shim 仍直接运行；不是 Linux 路径的结果（如 `/mnt/` 下的 Windows npm）会被忽略；`npm cache clean` 现在清理 WSL 缓存而不是 Windows 缓存（by @Faq、@zhukunpenglinyutong）
- **只在受信任的项目中加载项目级 Claude 设置**（#2057、#2059）：以安全模式（Safe Mode）打开的项目不再加载仓库中的 hooks、`.mcp.json` 服务器、CLAUDE.md、skills、agents、commands 和权限规则，克隆下来的仓库无法在不询问的情况下运行 hook 或启动 MCP 服务器。你自己的设置仍然生效，在 IDE 中信任该项目后，下一次请求即恢复全部加载。插件会提示一次并提供“信任项目”入口。较旧的 IDE 打开最近项目时不弹信任对话框，这类项目会被视为不受信任（by @Faq）
- **后台任务 follow-up 回合的回答会显示在聊天中**（#2069、#2070）：后台任务在回合结束后完成时，Claude 针对结果写的回复会立即显示，不再一直不可见（by @8p98h2fgnd-max、@zhukunpenglinyutong）
- **Keep All 按内容记住已接受的编辑**（#1875）：已接受的编辑按改动内容匹配，不再按在记录中的位置匹配，重复编辑、apply_patch 重命名和已结束的子 agent 不会在 Keep All 后再次出现（by @R-Tsubasa、@zhukunpenglinyutong）
- **CLI 迁移时保留 Codex 配置**（#1988）：插件的模型别名从 `config.toml` 移到 `config.toml.ccgui` 附属文件，Codex CLI 0.166 不再告警，也不会在 `--strict-config` 下拒绝启动；原文件备份为 `config.toml.pre-cli-migration*.bak`。重写 `config.toml` 时不会保留其中的注释（by @GGMGG、@zhukunpenglinyutong）
- **六小时运行时上限不再终止进行中的回合**（#1983、#2077）：较长的回合和正在运行的后台任务会被保留；只有忙碌且两小时没有输出的运行时才会被回收，该回合会以错误结束，不再让所有对话卡住（by @Faq、@zhukunpenglinyutong）
- **窗口隐藏时不再触发渲染看门狗**（#2074、#2076）：隐藏期间的时间不计为渲染卡顿，切回窗口时不会重新加载聊天（by @Faq）
- **恢复 WSL 中的 Codex 历史**（#2075）：历史目录在应用 WSL node 路径后再解析，恢复 WSL 会话时不再丢失历史（by @nikitasnv）
- **外部链接不再替换聊天页面**（#2073）：网页链接（包括中键点击）会在浏览器中打开（by @romanbesedinskiy-jpg）
- **表单为空的 MCP 工具审批可以允许或拒绝**（#2079、#2080）（by @Faq）
- **列表项中的代码块正确渲染**（#2046、#2066）（by @hebulin、@zhukunpenglinyutong）
- **Codex 设置应用失败时给出提示**（#2081、#2086）：Codex 设置无法应用时会显示已翻译的错误提示，可重新打开聊天重试（by @GGMGG）
- **供应商绑定跟随对话**（#2086）：在尚未配置任何供应商时创建的对话会自动使用第一个供应商；删除历史记录时会一并删除其供应商绑定（by @GGMGG）
- **Windows 上恢复 WSL 会话中的 OMP 写入**（#2084）：恢复历史时，写入 Linux 绝对路径的操作重新显示为 Write 卡片（by @Faq）
- **ZCode 标签页中的新会话保持使用 ZCode**：此前在 ZCode 标签页新建会话或加载历史后，消息会被发送给 Claude（by @zhukunpenglinyutong）
- **绑定供应商的对话原地应用推理强度和模型修改**：修改推理强度或模型不再重启 Claude CLI，打开 `/context` 也不再重启；切换 Codex 供应商后不再沿用上一个供应商的 Ultra 档位；为 Codex 选择 Ultra 后切到 OMP 时，OMP 使用其最高档位（by @zhukunpenglinyutong）
- **其他修复**：webview 重新加载后，上下文圆环使用当前对话的供应商以及 OMP、OpenCode、Grok 的上下文窗口；从带空格的 Windows 安装路径启动时，OMP 套餐用量和模型列表可以正常读取；停止 CLI 时 Windows 不再闪出控制台窗口；Grok 不会再向被复用的进程组发送信号；俄语、中文和日语的相对时间标签完成本地化；新增文案已翻译为所有语言；面向客户端开发者的 Codex API 弃用通知不再弹出；在 Windows 上悬停指向网络路径的文件链接时不再访问远程主机；token tracker 代理拒绝路径中的 `.` / `..` 段（by @zhukunpenglinyutong）

---

##### **2026年11月10日（v0.6.5）**

English:

✨ Features
- **Add Fable 5.2 to the Claude model list**: Fable 5.2 is now the top built-in Claude model, with its 200K and `[1m]` context windows, pricing, effort levels up to `max` and model mapping. Fable 5.1 moves to the previous-generation slot. A saved Fable 5 selection is migrated to Fable 5.2 instead of falling back to Sonnet, while a custom model that uses the `claude-fable-5` id keeps working and is not labelled as retired (by @zhukunpenglinyutong)
- **Run Codex in projects opened from WSL** (#2013, #2050): when the project is opened through a `\\wsl.localhost\<distro>\...` path and node runs inside WSL, Codex now receives a Linux working directory for sends and for the plan, review, compact, preconnect and release controls, so it no longer fails with `spawn ... ENOENT`. The CLI settings page also detects a Codex installed inside WSL instead of reporting it as not installed (by @Faq, @zhukunpenglinyutong)
- **Replay more of native Codex exec history** (#2016): replay reads literal arguments, object spreads, string concatenation and const or destructured tool aliases without running the script, and splits `Promise.all`/`allSettled` map callbacks and awaited `for-of` loops into one result per command, matched by their native receipts. Yielded cells stay open until the host reports a final response, recorded dynamic tool calls are shown, and successful automatic approvals no longer add noise. Calls that may never run keep their original wrapper, and const analysis runs once per script, which takes one large record from over 80 seconds to under a second (by @gadfly3173, @saligia3173, @zhukunpenglinyutong)

🔧 Improvements
- **Drop the Beta labels from the CLI providers**: Grok, Kimi, OpenCode, PI, OMP, DeepSeek Harness, MiniMax Code and ZCode no longer carry a Beta badge in the provider switcher or in Settings. Picking one now switches immediately instead of opening a one-time Beta notice (by @zhukunpenglinyutong)
- **Keep Codex turn footers and track MCP file edits**: a turn that used tools shows its time, token and cost footer again. File edits made through MCP tools, including the JetBrains `replace_text_in_file`, `create_new_file` and `apply_patch` tools, now appear in the edit list. Only edits that fully state their effect can be undone: overwrites, case-insensitive replacements, edits from other servers and relative paths are listed with a read-only diff. Undo and diff Reject follow the same rule, which now also applies to MCP edits in Claude sessions (by @zhukunpenglinyutong)
- **Tell users once when their Codex CLI is outdated**: a CLI older than 0.160.0 now gets one notice per chat window instead of failing silently, and the `unknown variant auto_review` rejection from 0.123.x shows a localized diagnostic that explains how to update the CLI or change the permission mode. The fallback model metadata warning, which the CLI repeats on every turn for models outside its catalog, no longer pops up as a toast (by @zhukunpenglinyutong)
- **Explain why Claude Code cannot start on older Windows** (#1928, #2052): exit code 0xC0000139 (also reported as `-1073741511`) now opens a localized diagnostic card. It explains that Claude Code 2.1.118 and later need Windows 10 1809 or Windows Server 2019, and offers two ways out: update Windows, or switch the SDK to v0.2.112 or earlier in Dependency Management (by @Faq, @zhukunpenglinyutong)
- **Make code blocks easier to read** (#1908, #2039, #2047, #2064): Dart and Flutter fences are now syntax-highlighted. The light theme gets its own highlight palette, with keywords, built-ins, comments and tags darkened to reach 4.5:1 contrast on the code background, and the palette follows IDE theme changes at runtime (by @hebulin, @EeeasyCode)
- **Open project files through symlinked paths** (#2030): file links under symlinked project directories now open, navigate and show tooltips correctly. `#L12-L20` line ranges work, including on paths with spaces, non-ASCII names and file URIs. Diff writes and deletes still go through the canonical project boundary check, so a link through a symlink or Windows junction cannot grant write access outside the project (by @kochpy, @zhukunpenglinyutong)
- **Give chat-tab activity its own status colors**: the tab strip marks each turn by color. A running turn shows a blue dot, a finished turn shows a green dot (kept while its reply is unread), and a turn that failed shows a red dot until the tab is opened or a new turn starts. The tab title is no longer rewritten to `AI1...` or suffixed with a localized "Completed", so names stay stable (by @zhukunpenglinyutong)

🐛 Fixes
- **Restore the OMP icon's brand colors**: the OMP CLI π now uses omp.sh's pink → violet → cyan gradient in the provider switcher, Settings and history instead of a flat theme tint, while mono contexts keep the currentColor mark (by @zhukunpenglinyutong)
- **Stop a stalled Claude stream from blocking the window** (#2001, #2051): when the model API or a relay stops sending mid-stream, the turn now fails after 10 minutes without activity with a clear "Claude stopped responding" error, and the next message starts a fresh runtime instead of waiting behind it forever. The timer pauses while a main-conversation tool call is running, so long commands, subagents and approval dialogs are not treated as a stall. `CC_GUI_CLAUDE_STALL_TIMEOUT_MS` changes the limit and `0` disables it (by @Faq)
- **Unstick the message queue when a send never starts streaming**: a send that ended or failed before streaming began, for example with streaming disabled or an error reported only as a status, could leave the chat loading forever, so every later message waited in the queue. The webview now asks the backend for the session's real loading state once the wait window closes (by @zhukunpenglinyutong)
- **Stop denying commands that only mention `bin`, `usr` or `etc` inside a longer path** (#2054): system directories now count only when they start a path, so commands such as `~/.claude/bin/...`, `./bin/rails` and `/opt/homebrew/bin/gh` run again. The check also catches the `/private/etc` and `/proc/<pid>/root/etc` aliases, which previously let a read-only tool read `/private/etc/hosts` on macOS without a dialog, as well as quoted and combined short options, brace lists and parameter expansions, and it stays fast on very long input (by @Faq, @zhukunpenglinyutong)
- **Review edits in attached content roots** (#2048): in PyCharm and other JetBrains IDEs, Edit/Write on a file in a content root outside the project base directory now opens the review diff instead of a plain permission dialog, and diff actions and undo work for these files. The project boundary is the base directory plus every loaded content root, and multi-project routing uses the same boundary (by @yuansezx, @zhukunpenglinyutong)
- **Convert SDK sessions on Windows** (#1745, #2053): conversion read the session file through a second handle while holding an exclusive lock on it, which Windows rejects, so every conversion failed. The backup and rewrite now read through the locked file itself, and a failed conversion only restores a fully written backup, so it can no longer replace the session with an empty file (by @Faq)
- **Clear stale Claude plan usage** (#1737, #2045): for Claude CLI login, the plan-usage bar stops showing a figure once its window has reset and clears when the active Claude provider changes, instead of keeping the old number or the previous account's usage until the CLI sends a new event (by @EeeasyCode)
- **Read version info from npm 12** (#2003, #2037): Dependency Management now understands the array-wrapped output of `npm view` in npm 12, so SDK version information is read correctly again (by @EeeasyCode)
- **Open the tool window on IJent file systems without file locking** (#2060, #2061): when a remote file system cannot lock files, the failed lock is now treated as an ordinary I/O error, so the chat window opens instead of crashing at startup. Settings and MCP changes that need the lock still fail without writing anything (by @nikitasnv)
- **Apply a custom chat background to the whole page** (#1832, #2065): the band around the status panel used to keep the startup theme color after a custom chat background was chosen; the page root now follows the chosen background too (by @hebulin)
- **Keep collapsed Settings sidebar tooltips readable on the light theme**: tooltip text used to fall back to white on a light background and now uses the theme's primary text color (by @zhukunpenglinyutong)

中文：

✨ 新功能
- **Claude 模型列表新增 Fable 5.2**：Fable 5.2 成为内置 Claude 模型中的首选，并配置了 200K 与 `[1m]` 上下文窗口、计费、最高到 `max` 的推理强度以及模型映射；Fable 5.1 移到上一代位置。之前保存的 Fable 5 选择会迁移到 Fable 5.2，不会再回退到 Sonnet；以 `claude-fable-5` 为 ID 的自定义模型仍可正常使用，也不会被标记为已退役（by @zhukunpenglinyutong）
- **支持在 WSL 路径打开的项目中运行 Codex**（#2013、#2050）：项目通过 `\\wsl.localhost\<distro>\...` 路径打开且 node 运行在 WSL 中时，发送消息以及计划、审查、压缩、预连接与释放等控制请求都会向 Codex 传入 Linux 工作目录，不再报 `spawn ... ENOENT`。CLI 设置页也能识别安装在 WSL 内的 Codex，不再显示“未安装”（by @Faq、@zhukunpenglinyutong）
- **回放更多原生 Codex exec 历史**（#2016）：回放在不执行脚本的前提下读取字面量参数、对象展开、字符串拼接以及 const 或解构出的工具别名，并把 `Promise.all`/`allSettled` 的 map 回调和带 await 的 `for-of` 循环拆分为每条命令一个结果，按原生回执逐一对应。yield 出的单元会保持打开，直到宿主报告最终响应；录制的动态工具调用会显示出来；成功的自动审批不再产生多余内容。可能不会执行的调用保留原有包装，const 分析改为每个脚本只做一次，单条大型记录的耗时从 80 多秒降到 1 秒以内（by @gadfly3173、@saligia3173、@zhukunpenglinyutong）

🔧 优化
- **CLI Provider 去掉 Beta 标记**：Grok、Kimi、OpenCode、PI、OMP、DeepSeek Harness、MiniMax Code 与 ZCode 在 Provider 选择器和设置页中不再显示 Beta 标签；选择后立即切换，不再弹出一次性的 Beta 提示（by @zhukunpenglinyutong）
- **Codex 回合底栏恢复显示，并记录 MCP 文件编辑**：用过工具的回合重新显示耗时、Token 与费用底栏。通过 MCP 工具（包括 JetBrains 的 `replace_text_in_file`、`create_new_file` 与 `apply_patch`）做的文件编辑现在会出现在编辑列表中。只有完整描述了改动效果的编辑才能撤销；覆盖写入、忽略大小写的替换、其他服务器的编辑以及相对路径会列出，但 diff 只读。撤销与 diff 拒绝遵循同一规则，Claude 会话中的 MCP 编辑也按此处理（by @zhukunpenglinyutong）
- **Codex CLI 版本过旧时只提示一次**：低于 0.160.0 的 CLI 现在会在每个聊天窗口提示一次，不再默默失败；0.123.x 报出的 `unknown variant auto_review` 错误会显示本地化诊断，说明如何升级 CLI 或切换权限模式。CLI 对目录外模型每个回合都会重复发出的“回退模型元数据”警告，不再弹出提示（by @zhukunpenglinyutong）
- **说明旧版 Windows 上 Claude Code 无法启动的原因**（#1928、#2052）：退出码 0xC0000139（也可能显示为 `-1073741511`）现在会显示本地化诊断卡片，说明 Claude Code 2.1.118 及以后版本需要 Windows 10 1809 或 Windows Server 2019，并给出两种解决办法：升级 Windows，或在依赖管理中把 SDK 切换到 v0.2.112 或更早版本（by @Faq、@zhukunpenglinyutong）
- **代码块更易阅读**（#1908、#2039、#2047、#2064）：Dart 与 Flutter 代码块现在支持语法高亮。浅色主题使用独立的高亮配色，关键字、内置名、注释和标签的颜色加深到在代码背景上达到 4.5:1 对比度，IDE 主题在运行时切换时配色也会跟随变化（by @hebulin、@EeeasyCode）
- **可通过符号链接路径打开项目文件**（#2030）：位于符号链接目录下的文件链接现在可以正常打开、跳转并显示悬浮提示；支持 `#L12-L20` 行号范围，包括含空格、非 ASCII 字符的路径和 file URI。diff 的写入与删除仍经过规范化后的项目边界检查，经由符号链接或 Windows junction 的链接无法获得项目外的写权限（by @kochpy、@zhukunpenglinyutong）
- **聊天标签页按状态区分圆点颜色**：回答中显示蓝色圆点，回复完成显示绿色圆点（回复未读时保持显示），回合失败显示红色圆点，直到打开该标签页或开始新的回合。标签页标题不再被改写成 `AI1...`，也不再追加本地化的“已完成”，名称保持稳定（by @zhukunpenglinyutong）

🐛 修复
- **恢复 OMP 图标的品牌配色**：OMP CLI 的 π 标记在 Provider 选择器、设置页和历史记录中改为 omp.sh 的粉 → 紫 → 青渐变，不再显示为单色主题色；单色场景仍保留 currentColor 版本（by @zhukunpenglinyutong）
- **Claude 流卡住时不再阻塞整个窗口**（#2001、#2051）：模型 API 或中转服务在流式输出中途停止发送时，回合会在 10 分钟无任何数据后失败，并给出明确的“Claude 已停止响应”错误，下一条消息会启动新的运行时，不再一直排在后面等待。主对话的工具调用执行期间计时会暂停，长命令、子代理和审批对话框都不会被误判为卡住。可通过 `CC_GUI_CLAUDE_STALL_TIMEOUT_MS` 调整时限，设为 `0` 则关闭（by @Faq）
- **发送后迟迟未开始流式输出时，消息队列不再卡死**：如果一次发送在开始流式输出前就已结束或失败（例如关闭了流式输出，或错误只以状态提示的形式出现），聊天可能一直处于加载中，之后的所有消息都只能排队。现在等待窗口结束后，webview 会向后端查询会话真实的加载状态（by @zhukunpenglinyutong）
- **命令中只是在较长路径里出现 `bin`、`usr` 或 `etc` 时不再被拒绝**（#2054）：系统目录只有出现在路径开头时才会被识别，`~/.claude/bin/...`、`./bin/rails`、`/opt/homebrew/bin/gh` 等命令可以重新运行。检查同时覆盖 `/private/etc` 与 `/proc/<pid>/root/etc` 别名（此前在 macOS 上只读工具可以不经对话框读取 `/private/etc/hosts`），以及带引号或组合的短选项、花括号列表和参数展开，并且在超长输入下依然很快（by @Faq、@zhukunpenglinyutong）
- **附加内容根中的文件也能进入编辑审查**（#2048）：在 PyCharm 等 JetBrains IDE 中，对项目根目录之外的内容根里的文件执行 Edit/Write 时，现在会打开审查 diff 而不是普通权限对话框，diff 操作与撤销也能正常使用。项目边界改为项目根目录加上所有已加载的内容根，多项目路由也使用同一边界（by @yuansezx、@zhukunpenglinyutong）
- **Windows 上可以正常转换 SDK 会话**（#1745、#2053）：转换时在持有会话文件独占锁的同时又用第二个句柄读取该文件，Windows 会拒绝这种访问，导致每次转换都失败。现在备份与重写都通过已加锁的文件本身读取；转换失败时只会用完整写入的备份恢复，不会再把会话替换成空文件（by @Faq）
- **清除过期的 Claude 套餐用量**（#1737、#2045）：使用 Claude CLI 登录时，套餐用量条会在窗口重置后停止显示旧数值，切换 Claude Provider 时也会清空，不再一直显示旧数字或上一个账号的用量，直到 CLI 发出新事件（by @EeeasyCode）
- **兼容 npm 12 的版本信息**（#2003、#2037）：依赖管理现在能识别 npm 12 中 `npm view` 以数组包裹的输出，SDK 版本信息可以重新正确读取（by @EeeasyCode）
- **在不支持文件锁的 IJent 文件系统上也能打开工具窗口**（#2060、#2061）：远程文件系统无法加锁时，加锁失败会按普通 I/O 错误处理，聊天窗口可以正常打开，不再在启动时崩溃。需要加锁的设置与 MCP 修改仍会失败，但不会写入任何内容（by @nikitasnv）
- **自定义聊天背景覆盖整个页面**（#1832、#2065）：选择自定义聊天背景后，状态面板周围的边带此前仍保留启动时的主题色，现在页面根元素也会跟随所选背景（by @hebulin）
- **浅色主题下折叠的设置侧边栏提示文字清晰可读**：提示文字此前会回退为白色，在浅色背景上几乎看不见，现在使用主题的主文本颜色（by @zhukunpenglinyutong）

---

##### **2026年11月3日（v0.6.4）**

English:

✨ Features
- **Choose how restored history loads when the IDE starts** (#1879): a new application setting can leave restored sessions unloaded until requested, while the chat shows explicit unloaded, loading, loaded, timed-out, cancelled and failed states with Load, Cancel and Retry actions. Automatic loads have a bounded deadline, cancellation reaches Claude, Codex and local CLI readers, and request/session generation guards prevent a slow result from replacing a newer transcript (by @GGMGG, @zhukunpenglinyutong)
- **Edit messages that are waiting in the queue** (#2017): every queued row now has an edit action that restores its text, references and attachments to the input. Existing drafts are merged instead of overwritten, attachments are deduplicated, queue ordering remains stable, and edits are refused without removing the message when an in-flight paste or controlled attachment state cannot be restored safely (by @57ggfk, @zhukunpenglinyutong)
- **Import and export provider backups** (#2002): Settings can now save provider configurations to a backup and restore them through native file dialogs. Imports use the normal validated settings path and keep the standard config backup, exports skip invalid providers while reporting partial success, protected Codex environment variables are rejected, and cancelling or waiting in the file picker no longer produces a false timeout (by @sss-codes, @zhukunpenglinyutong)
- **Let Codex ask questions without blocking the active turn** (#2014): asynchronous questions and their recorded answers now appear as first-class conversation items, with localized labels and delivery recovery. Dismissing a question steers that result into the owning operation instead of interrupting an unrelated turn, and uncertain or late deliveries are retired with a clear status so the same answer cannot be applied twice (by @GGMGG, @zhukunpenglinyutong)
- **Show real usage for Grok and OpenCode** (#1887, #2021, #2035): the context bar can poll Grok plan billing without waking an idle daemon and keeps the last good reading through transient failures. OpenCode usage is accumulated across every step of a turn, uses provider-reported cost when available and restores from history, while both providers resolve the active model's context window from their current configuration instead of relying on a fixed fallback (by @toxeh, @zhukunpenglinyutong)

🔧 Improvements
- **Track execution ownership and interactive waits consistently across providers** (#1946): session state now distinguishes a running operation from one waiting for approval or a question, keeps the owning execution stable across callbacks and settles Claude, Codex, Grok, Zcode and local CLI turns through one lifecycle. Stop and cancellation results are preserved instead of being overwritten by late callbacks, which also makes tab state and history deletion decisions more reliable (by @GGMGG, @zhukunpenglinyutong)
- **Make Settings easier to scan and navigate** (#1917): related connection, prompt, extension and maintenance pages are grouped in the sidebar, Community stays in a fixed footer, Codex Pet sits beside the other extension controls, and the Skills toolbar now follows the MCP layout and adapts cleanly to narrow panels (by @GGMGG)
- **Match Claude's real context window in the input indicator** (#1973): the displayed capacity now follows the CLI's model mapping and settings precedence, understands custom limits and explicit `[1m]`/`[500k]` suffixes, preserves the request's suffix through model remapping, and formats million-token capacities accurately. Project and managed settings are resolved from the session working directory, while built-in Claude models keep their official windows unless compaction is disabled (by @Cyber0xFE, @zhukunpenglinyutong)
- **Make native Codex history and workspace metadata more complete** (#1989, #1990, #1991, #1992): replay preserves MCP outcomes, wrapper failures, questions and tool correlations; edit history is paged without treating tool receipts as edits; custom titles survive native history loads; workspace skills stay within repository boundaries and refresh safely; and scoped configuration warnings now identify the affected source (by @GGMGG, @zhukunpenglinyutong)
- **Load very large Claude transcripts without creating one giant string** (#1986): JSONL history is read in bounded chunks and split on UTF-8-safe line boundaries, so sessions larger than V8's roughly 512 MiB string limit can still be paged and resumed while keeping malformed-tail and line-number behavior unchanged (by @obidnov)
- **Resolve Windows MCP commands reliably** (#1914): bare executables and script shims are resolved in PATH/PATHEXT order without corrupting non-ASCII directories, quoted batch arguments preserve trailing backslashes, lookups have a five-second bound, configured working directories are kept, and expanded Codex server rows refresh their tool catalogs without reviving stale results (by @GGMGG, @zhukunpenglinyutong)

🐛 Fixes
- **Keep the selected Claude model and tier on every provider path** (#1749): the webview-controlled settings layer now receives the request's resolved model directly instead of reading stale process environment values, preserving custom model names and `[1m]` tier choices for CLI-login and cloud-provider sessions without allowing old settings to override the current request (by @hebulin, @Bebop, @zhukunpenglinyutong)
- **Recover Remote Development chats without losing drafts** (#2015, #2020): text is mirrored synchronously for fast reloads, stale per-window drafts are pruned, a stalled persistent store cannot hold the chat blank forever, and replaced remote webviews re-bootstrap provider/model state and interactions. Failed JCEF instances are quarantined so watchdog recovery cannot reuse a browser whose native resources are already being disposed (by @Jefung, @GGMGG, @zhukunpenglinyutong)
- **Keep manual session titles after reloads and history edits** (#1977): persisted titles are replayed when the frontend becomes ready, title edits from the history list immediately update the open chat, and AI-generated titles are kept separate from manual titles so a late generation result cannot overwrite the user's choice (by @R-Tsubasa)
- **Delete Codex history only when its native writer is idle** (#2011, #2029): deletion requests carry their provider and request id, hold writer leases while rollout files are removed, refuse running or foreign-owned sessions, and report partial or failed outcomes instead of optimistically closing the active chat. Stale rollout entries are filtered from native history and malformed rows no longer abort the list (by @GGMGG, @kochpy, @zhukunpenglinyutong)
- **Keep Codex resume, streaming and patch rendering faithful** (#2006, #2010, #2012): resume failures now distinguish writer conflicts, missing history, archived threads and configuration errors with bounded retry guidance; stream end keeps a backend snapshot tail that deltas never painted; and native add/delete patches are treated as complete file contents so previews, line counts and undo match history (by @gadfly3173, @toxeh)
- **Return Codex rule approvals in the shape the CLI expects** (#2028): approval results are wrapped in the required decision envelope, preventing valid rule choices from being rejected or left waiting by native Codex (by @kochpy)
- **Keep Grok messages, tools and questions in the right order** (#2004, #2007, #2008, #2036): image-only turns receive their analysis prompt before global rules and IDE context, injected rules/context are stripped back out of displayed user messages, prose around tool calls is segmented once without duplication, and idle cleanup no longer removes a still-open ask dialog (by @toxeh, @zhukunpenglinyutong)
- **Decode more WebP Codex Pet images** (#1996): Pet previews and installations try IDE-provided WebP readers before the bundled fallback and continue to another reader after a decoder-specific failure, while WebP pets remain listed even when the global ImageIO registry has no reader (by @GGMGG, @zhukunpenglinyutong)
- **Preserve keyboard focus on code-copy buttons during streaming** (#1999): when syntax highlighting replaces a focused button, its position is captured during render and focus moves to the replacement before paint, without stealing focus after an intentional blur or move to another control (by @GGMGG, @zhukunpenglinyutong)
- **Do not start Claude merely because the Commit Message action refreshed** (#1985): presentation updates now read enablement only, so Codex-selected, disabled and unavailable commit generation paths no longer prewarm a Claude runtime before the user asks to generate anything (by @jianhong-li, @zhukunpenglinyutong)

中文：

✨ 新功能
- **可选择 IDE 启动时如何加载恢复会话的历史记录**（#1879）：新增应用级设置，可让恢复的会话先保持未加载，直到用户主动请求；聊天界面会明确展示未加载、加载中、已加载、超时、已取消与失败状态，并提供加载、取消和重试操作。自动加载具有明确截止时间，取消会传递到 Claude、Codex 与本地 CLI 读取器，请求 ID 和会话代次校验可防止迟到结果覆盖较新的对话（by @GGMGG、@zhukunpenglinyutong）
- **可编辑消息队列中等待发送的消息**（#2017）：每条排队消息新增编辑操作，可把文本、引用与附件恢复到输入框；已有草稿会合并而非覆盖，附件按 ID 去重，队列顺序保持稳定；若图片仍在粘贴或受控附件无法安全恢复，编辑会被拒绝且原消息不会从队列中移除（by @57ggfk、@zhukunpenglinyutong）
- **支持导入与导出 Provider 备份**（#2002）：设置页现在可以通过原生文件对话框保存 Provider 配置备份并恢复。导入复用标准的校验与设置写入路径并保留常规配置备份；导出会跳过无效 Provider 并报告部分成功；受保护的 Codex 环境变量会被拒绝；取消文件选择或长时间停留在对话框中也不会再被误报为超时（by @sss-codes、@zhukunpenglinyutong）
- **Codex 可在不中断当前回合的情况下异步提问**（#2014）：异步问题及其回答会作为一等对话项显示，并带有本地化标签与投递恢复。关闭问题时会把“已跳过”结果转向创建它的操作，而不是中断无关回合；投递不确定或回答过晚时会以明确状态结束，避免同一回答被应用两次（by @GGMGG、@zhukunpenglinyutong）
- **显示 Grok 与 OpenCode 的真实用量**（#1887、#2021、#2035）：上下文栏可轮询 Grok 套餐用量且不会唤醒空闲守护进程，短暂失败时会保留最近一次有效数据。OpenCode 会累加同一回合每个 step 的用量，优先使用 Provider 返回的实际费用并支持从历史恢复；两者都会从当前配置解析活动模型的上下文窗口，不再依赖固定兜底值（by @toxeh、@zhukunpenglinyutong）

🔧 优化
- **在所有 Provider 间统一追踪执行归属与交互等待状态**（#1946）：会话状态现在能区分正在运行与等待审批/回答，并在回调期间保持执行归属稳定；Claude、Codex、Grok、Zcode 与本地 CLI 的回合通过统一生命周期结束。停止与取消结果不会再被迟到回调覆盖，标签页状态和历史删除判断也因此更可靠（by @GGMGG、@zhukunpenglinyutong）
- **设置页更易浏览和定位**（#1917）：侧边栏按连接、提示词、扩展与维护对相关页面分组，Community 固定在底部，Codex Pet 与其他扩展控制项相邻；Skills 工具栏统一为 MCP 页面布局，并能在窄面板中自适应排列（by @GGMGG）
- **输入框中的 Claude 上下文窗口与 CLI 实际值保持一致**（#1973）：容量显示现在遵循 CLI 的模型映射与设置优先级，支持自定义上限和显式 `[1m]`/`[500k]` 后缀，并在模型重映射后保留本次请求的后缀，百万级容量也会准确格式化。项目级与托管设置按会话工作目录解析；除非禁用压缩，内置 Claude 模型仍使用官方窗口（by @Cyber0xFE、@zhukunpenglinyutong）
- **原生 Codex 历史与工作区元数据更加完整**（#1989、#1990、#1991、#1992）：回放会保留 MCP 结果、包装器失败、问题与工具关联；编辑历史支持分页且不会把工具回执当成编辑；自定义标题可跨原生历史加载保留；工作区 Skill 被限制在仓库边界内并安全刷新；配置警告会指出具体受影响来源（by @GGMGG、@zhukunpenglinyutong）
- **超大 Claude 会话不再一次性读取成巨型字符串**（#1986）：JSONL 历史改为按有界数据块读取，并在 UTF-8 安全的换行边界切分，因此超过 V8 约 512 MiB 字符串上限的会话仍可分页和继续，同时保持原有的残缺尾行识别与行号语义（by @obidnov）
- **可靠解析 Windows 上的 MCP 命令**（#1914）：裸可执行文件与脚本 shim 按 PATH/PATHEXT 顺序解析，不再损坏含非 ASCII 字符的目录；批处理参数末尾反斜杠可正确保留；查找最多执行五秒；配置的工作目录不会丢失；展开的 Codex 服务器行会刷新工具目录而不会复用过期结果（by @GGMGG、@zhukunpenglinyutong）

🐛 修复
- **所有 Provider 路径都能保留所选 Claude 模型与档位**（#1749）：由 webview 控制的设置层现在直接接收本次请求解析出的模型，不再读取可能过期的进程环境变量；CLI 登录与云 Provider 会话中的自定义模型名和 `[1m]` 档位得以保留，同时旧设置不会覆盖当前请求（by @hebulin、@Bebop、@zhukunpenglinyutong）
- **Remote Development 会话恢复时不再丢失草稿**（#2015、#2020）：文本会同步镜像以覆盖快速重载，过期的窗口草稿会被清理，持久化存储卡住时也不会让聊天界面一直空白；被替换的远程 webview 会重新引导 Provider、模型状态与交互。失败的 JCEF 实例会被隔离，防止看门狗恢复流程复用正在释放原生资源的浏览器（by @Jefung、@GGMGG、@zhukunpenglinyutong）
- **手动会话标题在重载与历史编辑后保持不变**（#1977）：前端就绪后会回放持久化标题，从历史列表修改标题会立即同步到当前打开的会话；AI 生成标题与手动标题分开保存，迟到的生成结果不会覆盖用户选择（by @R-Tsubasa）
- **仅在原生写入器空闲时删除 Codex 历史**（#2011、#2029）：删除请求携带 Provider 与请求 ID，移除 rollout 文件期间持有写入租约，并拒绝仍在运行或由其他窗口持有的会话；部分成功和失败会如实报告，不再乐观关闭活动会话。原生历史会过滤过期 rollout 条目，格式异常的单行也不会导致整个列表加载失败（by @GGMGG、@kochpy、@zhukunpenglinyutong）
- **Codex 恢复、流式内容与补丁渲染保持真实**（#2006、#2010、#2012）：恢复失败会区分写入冲突、历史缺失、线程归档与配置错误，并给出有限重试指引；流结束时会保留增量缓冲区从未绘制的后端快照尾部；原生新增/删除补丁按完整文件内容处理，使预览、行数统计与撤销结果和历史记录一致（by @gadfly3173、@toxeh）
- **以 Codex CLI 期望的结构返回规则审批结果**（#2028）：审批结果现在包裹在必需的 decision envelope 中，避免有效的规则选项被原生 Codex 拒绝或一直停留在等待状态（by @kochpy）
- **Grok 消息、工具与问题保持正确顺序**（#2004、#2007、#2008、#2036）：纯图片消息会在全局规则和 IDE 上下文之前获得图片分析提示；注入的规则/上下文会从用户消息展示中移除；工具调用前后的文本只分段一次且不重复；空闲清理不会再移除仍打开的提问对话框（by @toxeh、@zhukunpenglinyutong）
- **支持解码更多 WebP Codex Pet 图片**（#1996）：Pet 预览和安装会优先尝试 IDE 提供的 WebP reader，再使用内置兜底，并在特定解码器失败后继续尝试其他 reader；即使全局 ImageIO 注册表中没有 WebP reader，相关 Pet 也仍会显示在列表中（by @GGMGG、@zhukunpenglinyutong）
- **流式高亮期间保留代码复制按钮的键盘焦点**（#1999）：语法高亮替换当前聚焦按钮时，会在渲染期间记录其位置并在绘制前把焦点交给替代按钮；用户主动失焦或移到其他控件后不会被强行抢回（by @GGMGG、@zhukunpenglinyutong）
- **提交信息操作刷新时不再无故启动 Claude**（#1985）：界面状态更新现在只读取启用状态，因此选择 Codex、功能已禁用或项目不可用时，不会在用户真正请求生成之前预热 Claude 运行时（by @jianhong-li、@zhukunpenglinyutong）

---

##### **2026年10月27日（v0.6.3）**

English:

✨ Features
- **Update the bundled Claude Code SDK from the chat that needs it** (#1937): the API rejects requests from a Claude Code older than a model's minimum version (`claude_code_version_too_old`), and the hint to update Claude Code does not help because the plugin runs the copy bundled in its own SDK — updating the plugin or the terminal CLI leaves it untouched. The diagnostic card now matches that error and offers an **Update SDK** button that runs the existing dependency update in place and reports the result there. A successful install bumps a shared SDK generation, so every Claude daemon in the IDE reloads before its next request, while a daemon that is mid-reply is left alone (an update no longer ends a reply with “Daemon stopped”); installs of the same SDK run one at a time, a run where every npm attempt timed out reports failure instead of success, the card names the version it replaced and points at a custom Claude CLI override when that is what needs updating, and its state survives a remount (by @EeeasyCode, @zhukunpenglinyutong)
- **Send editor context beside the message instead of inside it**: editor state used to be pasted into the user's message text, spending that message's native context budget and polluting history replay. Each Codex turn now freezes structured `additionalContext` fragments instead (`ide_context`, `open_tabs`, `workspace_context`, `referenced_files_<index>`, `terminal_context_<index>`), so every fragment gets its own budget and the request text stays pristine. The bridge sniffs the selected CLI once per child process (`app-server generate-json-schema --experimental`) to learn whether `turn/start` accepts `additionalContext`, re-sniffs after a runtime replacement, and older CLIs still get the official desktop text envelope with UTF-8 byte ranges shifted to match; history replay strips that envelope so users only ever see their own request (by @gadfly3173)

🔧 Improvements
- **Keep the Node version probe off the JCEF UI thread** (#1776): sending a message resolved the Node version synchronously on the UI thread on a cache miss, so the webview froze before the message was even dispatched — 58 ms for a warm `<node> --version`, 80 ms for a full re-detection, and 5 s when the child wedged. The probe now runs at the top of the existing background task in both send paths, with the same error messages, trigger conditions and `invokeLater` push semantics (by @yibeiqingke)
- **Bound SDK version lookups and show why a lookup failed** (#1972): `npm view` drained both pipes only after the fact, so a stalled registry request kept the 30 s timeout from firing, and a failure was indistinguishable from an empty list. Queries now drain stdout and stderr while enforcing the deadline, kill the process tree when it expires and surface the npm error code; an EPERM/EACCES cache failure is retried once against a plugin-owned cache (converted for WSL) without losing registry, auth or proxy settings; bundled recommendation versions are no longer presented as available remote versions; and Settings > Dependencies shows the failure with a retry button instead of an empty dropdown (by @GGMGG, @zhukunpenglinyutong)
- **Clean up the metadata of deleted sessions in one batch** (#1979): deletion used to start two Node processes per session, one after another, each holding a JVM-wide favorites or titles lock, so deleting 100 sessions meant 200 process starts while history loads in other windows queued on the same locks. `removeFavorites` and `deleteTitles` now take a list and do one read and one write, and cleanup calls each service once per batch; the ids travel as JSON on stdin, which has no size limit (a Windows environment variable is capped at 32 KiB) and also reaches WSL node (by @zhukunpenglinyutong)

🐛 Fixes
- **Stop MCP server configs from silently vanishing** (#1758): `~/.claude.json` is shared with the Claude CLI, and three defects combined to make configured servers disappear “on their own” — a plain `FileWriter` truncated the file before writing, so a crash left a torn config that every later reader treated as empty; read-modify-write cycles were not serialized, so a concurrent writer's snapshot could revert a just-saved list; and `syncMcpToClaudeSettings` copied an empty `mcpServers` over a non-empty one in `settings.json`, spreading the loss to the second store. Plugin writes to `~/.claude.json` and `settings.json` now go through a staged temp file plus `ATOMIC_MOVE`, keep a `.ccgui-backup` that is written atomically and born owner-only on POSIX (these files can hold `ANTHROPIC_AUTH_TOKEN`), and take an advisory `.ccgui-lock`; every mutation fingerprints the file with SHA-256, rejects the replace when it changed underneath and re-plans up to 3 times instead of overwriting the other writer. Reads never heal the live file (a failed read may be a newer CLI write in progress), a missing `mcpServers` key means “no servers” while the loss guard still blocks accidental empties, symlinked configs update their target and keep their POSIX mode, identical content is a no-op with no backup rotation, a corrupt live file is never promoted into the backup, an unreadable file is reported instead of rendered as an empty list, and deleting through the legacy `~/.codemoss/config.json` path clears only that entry from `settings.json` (by @hebulin, @zhukunpenglinyutong)
- **Make the Node service timeout a real deadline** (#1778, #1978): `executeNodeScript` drained stdout to EOF before checking its 30 s timeout, so a child that hung with the pipe open blocked the caller forever and the timeout was dead code for favorites, titles and input history; `InputHistoryHandler` also wrote stdin synchronously before the timer started, which blocked once the payload outgrew the pipe buffer of a child that never read it. The pattern is now `bridge/NodeProcessRunner`: stdout is drained and stdin written on named daemon threads, `waitFor(timeout)` is the only blocking step and also covers stdin, the child is killed and a `TimeoutException` thrown on expiry, and output is only used once the reader reached EOF — a stdout still open 2 s after exit fails the call instead of returning a truncated result. `NodeJsServiceCaller`, `InputHistoryHandler` and `ClaudeSessionQueryService` all use it, and the session query's 30 s now covers the whole run, including streaming the output (by @yibeiqingke, @zhukunpenglinyutong)
- **Put a real deadline on npm install and cache clean**: npm install and `npm cache clean` read stdout to EOF before waiting, so their timeouts never fired while npm hung with the pipe open — and with the per-SDK install lock in place, one stalled install blocked every later install of that SDK until the IDE restarted. `NpmInstallRunner` streams output on a daemon thread, enforces the deadline with `waitFor` and kills the process tree when it passes, and lines never reach the caller's log after it returns; install attempts and cache clean both run through it, waiting for a running install is capped at 20 minutes before reporting that it is still busy, and a WSL install that times out is not retried because killing `wsl.exe` may leave npm running inside Linux (by @zhukunpenglinyutong)
- **Guide users when JCEF is missing instead of failing to open a chat** (#1912, #1953): without the Web Browser (JCEF) module, `JBCefBrowser` and `JBCefOSRHandlerFactory` threw a linkage error while the chat window was being constructed, so the tool window broke with no explanation. The entry point now checks that both classes load through the plugin class loader without running their static initializers and shows a Swing panel with install/enable/update guidance before bridge startup, tab restoration or listener registration; Android Studio 2026.2+ on Windows/macOS keeps the plugin-specific text, while other IDEs get IDE-neutral module text because Boot Runtime advice cannot restore missing platform classes. Quick Fix and New Tab surface the same steps in a sticky balloon (Quick Fix checks before its prompt popup), and every locale now says “install, enable, or update” (by @mvanhorn, @zhukunpenglinyutong)
- **Stop JCEF browsers from being recreated while they are being disposed** (#1971): tab activation, hierarchy events and remote work could each request the first browser, and a watchdog recreation could run while native resources were being torn down, producing duplicate preparation and use-after-dispose failures. Initial startup is now a single coalesced request (activation and hierarchy requests wait for the tab to be active, remote work forces it), browser creation re-checks ownership after native creation and disposes an instance that lost the race, the default-constructor fallback is only allowed after the failed instance released its native resources and is refused outright when an OSR handler factory is required, disposal still tears native resources down when an unrelated listener or service cleanup throws, and a failed cleanup shows the webview recovery panel instead of a blank tab (by @GGMGG)
- **Recover remote chat tabs instead of leaving them on “Checking SDK status…”** (#1967): Remote JCEF can replace a hidden chat page without delivering `onLoadEnd`, while Java still reports `frontendReady` for the old document, so tab activation skipped recovery and the new page waited forever for `sendToJava`. Activation now runs the idempotent bootstrap for the current browser and page generation before scheduling retries (disposed, inactive and mismatched pages are still skipped, and ready pages start none), and a `frontend_ready` that arrives while Java already holds the flag can only come from such a replaced page, so it is treated as runtime recovery and the current provider, model and reasoning state are pushed before the transcript is replayed (by @Jefung)
- **Keep Codex streaming and replaying every item consistently**: streaming could omit commentary, reasoning and edit cards between batches until the conversation was reloaded, and history replay collapsed supported parallel calls into generic exec cards with command labels that differed from live rendering. The transport now compares complete raw message content when choosing the suffix to send (structural signatures only schedule snapshots), and a buffered full snapshot is applied before its dependent tail update advances the sequence barrier. Replay associates `Promise.all` / `allSettled` results with their original array slots, keeps labeled arrays, primitives and plain text, restores mixed command and `write_stdin` batches with polling tied to the original process card, matches identical commands through confirmed process identity or a unique absolute working directory (including file URIs and Windows paths, while preserving literal POSIX backslashes), never assigns unindexed parallel receipts by arrival order, and keeps local Promise computations out of the visible timeline. Recorded summaries, approval reasons and parsed command actions are preserved, `list_files` and `listFiles` are both accepted, and generated English command summaries are gone (by @gadfly3173)
- **Reopen Codex approvals only when they are still pending**: dialogs closed as soon as the page handed an answer to Java; when Java could not deliver it, the failure acknowledgement reached the page but nothing handled it, so Codex kept waiting on a request the user could no longer see and the turn looked stuck. Each answer is now tracked — a failure shows a toast and reopens the dialog once, unless Java marks it not retryable, the deadline passed, it was already retried, or the runtime closed the dialog. A request that was already answered or released reports `INTERACTION_NOT_PENDING`, so a later answer cannot resurrect the dialog and override the first choice, and a `respondInteraction` timeout is marked “delivery unconfirmed” with a warning not to answer again instead of reopening. Control-command timeouts now carry a readable error — a null message became `JsonNull`, which Gson drops, so timeouts read as success — and command approvals no longer show two identical “allow with this rule” buttons, because the advertised `availableDecisions` list is used as-is; rule buttons show the command prefix or host they would allow, with the full text on hover (by @zhukunpenglinyutong)
- **Keep a user's `API_TIMEOUT_MS` and stop leaking provider env values** (#1307, #1729): `API_TIMEOUT_MS` was listed as plugin-managed, so every provider sync deleted a user-configured value, and users running slow local backends (Ollama with 80k+ token contexts) had no way to extend the request timeout. It is no longer managed. The other half of the leak is fixed too: presets that set it themselves, such as MiniMax's 50-minute timeout, carried it over to the next provider, and removing a value while editing a provider left it behind. The sync plan receives the provider recorded in `codemossProviderId` and removes the unmanaged env values that provider wrote — but only while `settings.json` still holds that exact value, so a value changed by hand stays (by @hebulin, @zhukunpenglinyutong)
- **Delete favorites and custom titles together with the session**: `HistoryDeleteService.cleanupSessionMetadata` called `removeFavorite`, which the favorites whitelist did not allow, so the call threw and — because both steps shared one try/catch — the custom-title deletion was skipped as well; deleted sessions kept entries in `favorites.json` and `session-titles.json`. `removeFavorite` is whitelisted, the two steps run independently, and a false result (a failed save still exits 0) counts as a failure, so the log no longer reports a broken cleanup as done. Since every call rewrites the whole file and deletion can now overlap a rename or a favorite toggle from any chat window, `NodeJsServiceCaller` serializes calls per file with a JVM-wide lock (by @zhukunpenglinyutong)
- **Keep a bad turn cursor from reloading or duplicating history** (#1976): `getSessionPage` parsed the optional `beforeTurn` cursor inline and accepted any integer-valued number, so a cursor beyond the history length returned the latest page with `cursorReset=true` and the client discarded its cached transcript for a value that was never usable. Parsing is now a pure `parseOptionalTurnCursor()`: absent, empty or non-numeric cursors fall back to the latest page, an explicit `0` still means “the page before the first turn”, and a numeric cursor beyond the history keeps `cursorReset` — that flag is what tells the orchestrator to replace the transcript instead of prepending a latest page and duplicating every visible message (by @hebulin)
- **Treat an empty provider id as “disabled” instead of a config change** (#1969): `ProviderManager` treated an explicit empty `currentId` as invalid input and rewrote the provider config, so a deliberately disabled provider caused a config write on every load. An empty `currentId` is now a valid disabled state and no longer triggers a rewrite (by @zhouxiangsuper-create)

中文：

✨ 新功能
- **在需要更新的会话里直接更新内置 Claude Code SDK**（#1937）：当模型要求更高版本的 Claude Code 时，API 会拒绝请求并返回 `claude_code_version_too_old`，而错误里“请更新 Claude Code”的提示没有用——插件运行的是自己 SDK 内置的那一份，更新插件或终端 CLI 都不会改动它。现在诊断卡片会识别该错误并提供「更新 SDK」按钮，复用已有的依赖更新流程原地执行并就地展示结果。安装成功后会推进共享的 SDK 版本号，IDE 内每个 Claude 守护进程都会在下次请求前重新加载，而正在回复的守护进程不会被中断（更新不再让回复以「Daemon stopped」结束）；同一 SDK 的安装串行执行，所有 npm 尝试都超时的那次运行会如实报告失败，卡片会说明被替换掉的版本，若真正需要更新的是自定义 Claude CLI 覆盖项也会直接指出，卡片重新挂载后仍保留更新状态（by @EeeasyCode、@zhukunpenglinyutong）
- **把编辑器上下文放在消息旁边而不是塞进消息里**：过去编辑器状态会被直接粘贴进用户消息文本，占用该条消息的原生上下文预算并污染历史回放。现在每轮 Codex 请求改为冻结结构化的 `additionalContext` 片段（`ide_context`、`open_tabs`、`workspace_context`、`referenced_files_<index>`、`terminal_context_<index>`），每个片段各自拥有原生预算，请求文本保持原样。Bridge 会为每个子进程嗅探一次所选 CLI（`app-server generate-json-schema --experimental`）以确认 `turn/start` 是否接受 `additionalContext`，运行时被替换后会重新嗅探；旧版 CLI 仍使用官方桌面端文本信封，并相应平移 UTF-8 文本元素的字节范围，历史回放会剥离该信封，用户只会看到自己写的内容（by @gadfly3173）

🔧 优化
- **把 Node 版本探测移出 JCEF UI 线程**（#1776）：版本缓存未命中时，发送消息会在 UI 线程上同步解析 Node 版本，导致消息还没派发 webview 就已卡住——预热过的 `<node> --version` 阻塞 58 ms，完整重新探测阻塞 80 ms，子进程卡死时阻塞 5 s。现在两条发送路径都会把探测放在已有后台任务的起始位置，错误提示、触发条件和 `invokeLater` 推送语义均未改变（by @yibeiqingke）
- **为 SDK 版本查询设定上限并暴露失败原因**（#1972）：`npm view` 原本读完两个管道后才开始等待，registry 请求卡住时 30 s 超时永远不会生效，而且失败与空列表无法区分。现在查询会在执行截止时间的同时持续排空 stdout 与 stderr，到期后结束整个进程树并回传 npm 错误码；EPERM/EACCES 缓存失败会用插件自有缓存（WSL 路径已转换）重试一次，同时保留 registry、认证与代理设置；内置的推荐版本不再被当作可用的远程版本展示；「设置 > 依赖」会显示失败原因与重试按钮，而不是一个空下拉框（by @GGMGG、@zhukunpenglinyutong）
- **批量清理已删除会话的元数据**（#1979）：过去删除会话会逐个会话启动两个 Node 进程，且各自持有 JVM 级的收藏或标题锁，删除 100 个会话意味着 200 次进程启动，其他窗口加载历史时还要排队等同一把锁。`removeFavorites` 与 `deleteTitles` 现在接受列表，一次读取、一次写入，清理逻辑每批各调用一次；id 通过 stdin 以 JSON 传递，没有大小上限（Windows 环境变量上限为 32 KiB），也能被 WSL 下的 node 接收（by @zhukunpenglinyutong）

🐛 修复
- **修复 MCP 服务器配置静默消失**（#1758）：`~/.claude.json` 与 Claude CLI 共用，三个缺陷叠加导致已配置的服务器“自己消失”——普通 `FileWriter` 会先截断文件，崩溃后留下残缺配置，后续读取一律当作空文件；读-改-写没有串行化，并发写入者的快照可能把刚保存的列表回滚；`syncMcpToClaudeSettings` 会把空的 `mcpServers` 覆盖到 `settings.json` 的非空列表上，把数据丢失扩散到第二份存储。现在插件对 `~/.claude.json` 与 `settings.json` 的写入都走临时文件加 `ATOMIC_MOVE`，同时维护一份原子写入的 `.ccgui-backup`（在 POSIX 上创建即为仅属主可读，因为文件可能含有 `ANTHROPIC_AUTH_TOKEN`），并加 `.ccgui-lock` 建议锁；每次修改都会用 SHA-256 记录文件指纹，读取后被其他写入者改动就拒绝替换并最多重新规划 3 轮，而不是覆盖对方的写入。读取不再“自愈”写回活动文件（一次失败的读取可能只是 CLI 正在写入更新的内容），缺失 `mcpServers` 键即表示“没有服务器”，同时丢失防护仍会阻止意外清空；符号链接配置只更新其目标并保留 POSIX 权限，内容相同视为空操作且不轮转备份，损坏的活动文件永远不会被提升为备份，无法读取的文件会报错而不是渲染成空列表；通过旧版 `~/.codemoss/config.json` 路径删除时只清除 `settings.json` 中对应条目（by @hebulin、@zhukunpenglinyutong）
- **让 Node 服务超时真正生效**（#1778、#1978）：`executeNodeScript` 先读 stdout 到 EOF 再检查 30 s 超时，子进程卡住并保持管道打开时会永久阻塞，收藏、标题与输入历史的超时形同虚设；`InputHistoryHandler` 还会在计时开始前同步写 stdin，载荷超过管道缓冲区且子进程不读取时同样会永久阻塞。现在统一为 `bridge/NodeProcessRunner`：stdout 由具名守护线程排空、stdin 由具名守护线程写入，`waitFor(timeout)` 是唯一阻塞步骤且同时覆盖 stdin，超时后终止子进程并抛出 `TimeoutException`，只有在读取线程到达 EOF 后才使用输出——退出 2 s 后 stdout 仍未关闭则直接失败，而不是返回可能被截断的结果。`NodeJsServiceCaller`、`InputHistoryHandler` 与 `ClaudeSessionQueryService` 都改用它，会话查询的 30 s 现在覆盖整个执行过程（包括流式输出）（by @yibeiqingke、@zhukunpenglinyutong）
- **为 npm 安装与缓存清理设定真实截止时间**：npm install 与 `npm cache clean` 原本先读 stdout 到 EOF 再等待，npm 卡住并保持管道打开时超时永不触发——配合按 SDK 的安装锁，一次卡死的安装会阻塞该 SDK 之后的所有安装，直到 IDE 重启。`NpmInstallRunner` 用守护线程流式读取输出，用 `waitFor` 强制执行截止时间并在超时后结束整个进程树，返回后不会再向调用方日志输出任何行；安装尝试与缓存清理都走这条路径，等待正在进行的安装最多 20 分钟，之后报告仍在忙；WSL 安装超时后不再重试，因为杀掉 `wsl.exe` 可能让 npm 继续在 Linux 内运行（by @zhukunpenglinyutong）
- **JCEF 缺失时给出指引，而不是让会话打不开**（#1912、#1953）：缺少 Web Browser (JCEF) 模块时，`JBCefBrowser` 与 `JBCefOSRHandlerFactory` 会在构造聊天窗口阶段抛出链接错误，工具窗口直接坏掉且没有任何说明。现在入口会在启动 bridge、恢复标签页或注册监听器之前，检查这两个类能否通过插件类加载器加载（不触发静态初始化），失败时显示带安装/启用/更新指引的 Swing 面板；Windows/macOS 上的 Android Studio 2026.2+ 保留插件专用文案，其他 IDE 使用与 IDE 无关的模块文案，因为 Boot Runtime 建议无法恢复缺失的平台类。Quick Fix 与新建标签页会用常驻气泡展示同样的步骤（Quick Fix 在弹出输入框前先检查），所有语言文案统一为“安装、启用或更新”（by @mvanhorn、@zhukunpenglinyutong）
- **避免在销毁 JCEF 浏览器的同时重建它**（#1971）：标签页激活、层级事件与远程任务都可能请求创建首个浏览器，看门狗重建还可能在原生资源正在释放时执行，导致重复准备与释放后使用。现在初次启动合并为一次请求（激活与层级事件会等标签页处于活动状态，远程任务则强制启动），浏览器创建后会在原生创建返回时重新校验归属并释放竞争失败的那个实例；默认构造函数兜底只允许在失败实例释放原生资源之后使用，且必须有 OSR 处理器工厂时直接拒绝；即使无关的监听器或服务清理抛异常，释放流程仍会完成原生资源清理；清理失败时显示 webview 恢复面板，而不是空白标签页（by @GGMGG）
- **远程聊天标签页不再卡在「正在检查 SDK 状态…」**（#1967）：远程 JCEF 可能在不投递 `onLoadEnd` 的情况下替换隐藏的聊天页面，而 Java 仍为旧文档保留 `frontendReady`，于是标签页激活时跳过恢复，新页面永远等不到 `sendToJava`。现在激活会先对当前浏览器与页面代次执行幂等引导，再安排重试（已释放、非活动与代次不匹配的页面仍会跳过，已就绪的页面不会重试）；若 Java 仍持有就绪标记时又收到 `frontend_ready`，那只能来自被替换的页面，会被当作运行时恢复处理，先推送当前的供应商、模型与推理强度状态，再回放会话记录（by @Jefung）
- **Codex 流式输出与历史回放保持一致**：流式过程中可能丢失批次之间的评论、推理与编辑卡片，必须重新加载会话才能看到；历史回放还会把支持的并行调用压缩成通用 exec 卡片，命令标签也与实时渲染不一致。现在传输层选择要发送的增量时会比较完整的原始消息内容（结构签名只用于安排快照），缓冲的完整快照会在其依赖的尾部更新推进序号屏障之前应用。回放会把 `Promise.all` / `allSettled` 的结果对应回原始数组槽位，保留带标签的数组、原始值与纯文本，恢复命令与 `write_stdin` 混合批次并让轮询绑定到原进程卡片；相同命令通过已确认的进程身份或唯一的绝对工作目录匹配（包括 file URI 与 Windows 路径，同时保留 POSIX 字面反斜杠）；无索引的并行回执绝不会按到达顺序分配；本地 Promise 计算不再出现在可见时间线中。记录下来的摘要、审批原因与解析后的命令动作都会保留，`list_files` 与 `listFiles` 两种写法都接受，自动生成的英文命令摘要已移除（by @gadfly3173）
- **只在 Codex 仍在等待时重新打开审批框**：页面把答案交给 Java 后对话框立即关闭；若 Java 无法投递，失败回执会到达页面却没有人处理，Codex 便一直等待用户已经看不到的请求，这一轮看起来就卡住了。现在会跟踪页面发出的每个答案——失败时弹出提示并重新打开一次对话框，除非 Java 标记为不可重试、已过截止时间、已经重试过，或运行时已关闭该对话框。已作答或已释放的请求会返回 `INTERACTION_NOT_PENDING`，之后的答案无法再复活对话框并覆盖第一次选择；`respondInteraction` 超时会被标记为「投递未确认」，提示用户不要再次作答，而不是重开对话框。控制命令超时现在带有可读错误——null 消息会变成 `JsonNull` 并被 Gson 丢弃，导致页面把超时读成成功；命令审批也不再出现两个一模一样的「允许并使用此规则」按钮，因为服务端公布的 `availableDecisions` 列表已包含该修正，现在直接按原样使用；规则按钮会显示它将要允许的命令前缀或主机，悬停可看完整内容（by @zhukunpenglinyutong）
- **保留用户配置的 `API_TIMEOUT_MS`，不再泄漏供应商环境变量**（#1307、#1729）：`API_TIMEOUT_MS` 曾被列为插件托管键，因此每次供应商同步都会删掉用户配置的值，使用较慢本地后端（80k+ token 上下文的 Ollama）的用户无法延长请求超时。现在它不再由插件托管。另一半泄漏也一并修复：自身设置该值的预设（例如 MiniMax 的 50 分钟超时）会把它带到下一个供应商，编辑供应商时删除某个值也会残留。同步计划现在接收 `codemossProviderId` 中记录的供应商，并清除该供应商写入的非托管环境变量——但仅当 `settings.json` 中仍是该确切值时才清除，用户手动改过的值会保留（by @hebulin、@zhukunpenglinyutong）
- **删除会话时一并清理收藏与自定义标题**：`HistoryDeleteService.cleanupSessionMetadata` 调用了 `removeFavorite`，但收藏白名单不允许该函数，调用直接抛异常，而两步共用一个 try/catch，导致自定义标题也一并被跳过；被删除的会话在 `favorites.json` 与 `session-titles.json` 中留下残留。现在 `removeFavorite` 已加入白名单，收藏移除与标题删除作为两个独立步骤执行，服务返回 false（保存失败仍以 0 退出）也会被视为失败，日志不再把失败的清理报告为完成。由于每次调用都会重写整个文件，且删除现在可能与任意聊天窗口的重命名或收藏切换重叠，`NodeJsServiceCaller` 会用 JVM 级锁按文件串行化调用（by @zhukunpenglinyutong）
- **避免错误的翻页游标导致历史重载或重复**（#1976）：`getSessionPage` 曾在原地解析可选的 `beforeTurn` 游标，并接受任意整数值，超出历史长度的游标会返回最新一页且 `cursorReset=true`，客户端于是为一个从未可用的值丢弃缓存的历史。现在解析逻辑抽成纯函数 `parseOptionalTurnCursor()`：缺失、空值或非数字游标回退到最新一页，显式的 `0` 仍表示“第一轮之前的那一页”，超出历史长度的数字游标则保留 `cursorReset`——正是该标记让编排器替换会话记录，而不是把最新一页前置导致每条可见消息重复（by @hebulin）
- **空供应商 id 视为「已禁用」而不是配置变更**（#1969）：`ProviderManager` 曾把显式为空的 `currentId` 当作非法输入并重写供应商配置，于是有意禁用的供应商每次加载都会触发一次写入。现在空 `currentId` 是合法的禁用状态，不再触发重写（by @zhouxiangsuper-create）

---

##### **2026年10月21日（v0.6.2）**

English:

✨ Features
- **Keep your chat font size after restarting the IDE**: JCEF pages loaded through `loadHTML` cannot rely on `localStorage` surviving a restart, so the chosen scale level was lost every time the IDE reopened. The level (1–6) is now stored in `~/.codemoss/config.json` next to the UI font-family preference and restored through the existing startup font payload; explicit picks carry a request ID so a late bootstrap or an older acknowledgement cannot undo a newer choice, one shared store keeps Settings, the global `--font-scale` and the OSR repaint nudge in sync, an unreadable config file is rejected instead of replaced, and only a real legacy browser choice is migrated — the default is never pinned (by @gadfly3173)

🔧 Improvements
- **Restore chat tabs without downloading the same startup files again**: the compressed entry module and stylesheets are now fetched in parallel, with the entry no longer waiting for CSS, and reused through a cache bucket shared by every chat tab and IDE session; every cached byte is checked against a SHA-256 digest baked into the page before it is executed, `navigator.locks` makes tabs restored at the same time share one download, the bucket is trimmed to the newest 8 entries on upgrade, and when the IDE denies storage the network path plus the visible error fallback still work (by @Jefung, @zhukunpenglinyutong)
- **Make Gradle builds resilient in CN**: the Aliyun public mirror is consulted before `mavenCentral` (direct connections to repo.maven.apache.org are frequently TLS-reset), and the foojay toolchain resolver lets Gradle provision the required JDK toolchain instead of failing when the local JDK does not match the target version (by @zhukunpenglinyutong)

🐛 Fixes
- **Fix the Token Tracker dashboard crashing with `removeChild` errors** (#1951): the dashboard is a lazy chunk that imports React from the entry module, but the startup bootstrap evaluated the entry under a blob URL while lazy chunks resolved the canonical asset URL — opening the dashboard therefore loaded a second copy of the app and React, and the diverging trees threw “Failed to execute 'removeChild' on 'Node'”. The bootstrap now installs an import map that remaps the canonical entry URL onto the evaluated blob, so the entry (and its React instance) keeps a single module identity while the compressed bytes stay cached; reopening the dashboard reuses the running app instead of re-evaluating it (by @elexiang, @Jefung, @zhukunpenglinyutong)
- **Keep the line range visible on long file references**: inserting a selection such as `@C:/workspace/src/.../PhysicalTestDataServiceImpl.java#L73-76` ellipsized the whole label, so the `#L73-76` part vanished; the range is now its own non-shrinking segment after the (still truncatable) filename, the tooltip keeps the full path with its range, and the request path comes from a dedicated `data-absolute-path` attribute instead of being derived from the display tooltip (by @elexiang)
- **Show plugin skills that are declared as individual directories**: `plugin.json` may list `"skills": ["./skills/engineering/tdd"]` instead of one parent folder, but the scanner always treated the path it received as a parent directory, so such plugins silently contributed zero slash commands — no log line, no warning. A declared directory that itself contains a `SKILL.md` is now scanned as a skill, and a directory that is both a skill and holds child skills yields all of them (asset folders contain no `SKILL.md` and are skipped) (by @JackLin513, @zhukunpenglinyutong)
- **Stop one broken skill from erasing the `$` Codex skill list**: a partial `skills/list` failure (one unreadable `SKILL.md`, invalid frontmatter, a stale skill under another cwd) reports an error while still returning valid skills, and the completion coordinator treated any error as fatal — publishing an empty list, erasing custom skills and marking the native catalog authoritative so the backend-scanned list was ignored for the rest of the session. Whatever the runtime did return is now published, an outright failed read keeps the backend-scanned fallback until real data arrives, and the warning still reaches Settings > Skills (by @zhukunpenglinyutong)
- **Let subagents keep their own permission mode**: the `PreToolUse` hook read the parent's cached mode for every call, so a worker running under the native auto reviewer was forced back to “ask” as soon as the parent switched modes, and a worker's `EnterPlanMode` / `ExitPlanMode` mutated the parent Query or opened a parent plan-approval dialog. A recognized `permission_mode` from the hook input now wins for worker calls (identified by `agent_id`, not the also-main-thread `agent_type`), worker plan transitions, plan-file ownership and the SDK-only `dontAsk` / `bubble` modes yield to the native permission flow, and missing or unknown modes still fall back to the parent policy (by @gadfly3173)
- **Stop pasted images from leaking between chat tabs**: drafts lived in `localStorage`, which every same-origin chat tab shares, so one webview's screenshots could be restored in another. Drafts now use `sessionStorage` — surviving input remounts and page reloads but never crossing webviews — the legacy shared draft is deliberately left behind because its owner is unknown, a failed or oversized save drops the previous draft so removed images stay removed, and a just-restored draft is not rewritten, so full storage cannot wipe what was restored (by @gadfly3173)
- **Keep dropdown fly-outs attached to their row at any font zoom**: submenu geometry mixed zoomed `getBoundingClientRect` values with layout-pixel scroll sizes, so above 100% font zoom the reasoning fly-out drifted off its row and overflowed small viewports. The whole submenu layout is now computed in layout pixels, the natural content size is measured even when `maxHeight` clips the box, the main dropdown clamps its width to the viewport while matching its CSS floor, and open menus follow window resizes and content changes through a `ResizeObserver` instead of measuring once at open time (by @gadfly3173)

中文：

✨ 新功能
- **重启 IDE 后保留聊天字号档位**：通过 `loadHTML` 加载的 JCEF 页面无法指望 `localStorage` 跨重启存活，因此每次重开 IDE 选好的字号档位都会丢失。档位（1–6）现在与 UI 字体偏好一起保存在 `~/.codemoss/config.json`，并通过已有的启动字体下发通道恢复；显式选择会带上请求 ID，迟到的引导配置或旧的确认回执都无法覆盖更新的选择，共享状态保证设置面板、全局 `--font-scale` 与 OSR 重绘补偿始终一致，配置无法读取时会被拒绝而不是被覆盖写入，且只会迁移真实存在的旧版浏览器选择——不会把默认值写死（by @gadfly3173）

🔧 优化
- **恢复聊天标签页时不再重复下载同一批启动资源**：压缩的入口模块与样式表改为并行加载（入口不再等 CSS），并通过跨聊天标签页共享的缓存复用；每个被复用的字节在执行前都会与页面内置的 SHA-256 摘要比对，`navigator.locks` 让同时恢复的标签页共享一次下载，升级时缓存只保留最新的 8 项，若 IDE 禁止存储则自动走网络路径并保留可见的错误提示（by @Jefung、@zhukunpenglinyutong）
- **改善国内的 Gradle 构建可靠性**：优先使用阿里云公共镜像再访问 `mavenCentral`（直连 repo.maven.apache.org 经常被 TLS 重置），并引入 foojay 工具链解析器，让 Gradle 自动获取所需 JDK 工具链，而不是因本地 JDK 版本不匹配直接失败（by @zhukunpenglinyutong）

🐛 修复
- **修复 Token Tracker 面板报 `removeChild` 错误的问题**（#1951）：该面板是懒加载 chunk，会从入口模块导入 React，而启动引导用 blob URL 求值入口、懒加载 chunk 却解析规范的资源地址——于是打开面板会再加载一份应用与 React，两份实例的 DOM 树互相冲突，抛出 “Failed to execute 'removeChild' on 'Node'”。现在引导阶段注入 import map，把规范入口地址映射到已求值的 blob，入口（及其 React 实例）保持单一模块身份，压缩字节依旧走缓存；重复打开面板会复用正在运行的应用，不再重复求值（by @elexiang、@Jefung、@zhukunpenglinyutong）
- **长文件引用不再丢掉行号范围**：插入 `@C:/workspace/src/.../PhysicalTestDataServiceImpl.java#L73-76` 这类选区引用时，整段标签会被省略号截断，`#L73-76` 直接看不见；现在行号范围是独立且不会被压缩的片段，文件名仍可截断，浮层保留带行号的完整路径，请求实际使用的路径改由独立的 `data-absolute-path` 属性提供，不再从展示用浮层反推（by @elexiang）
- **修复按单个目录声明技能的插件不显示技能**：`plugin.json` 可能写成 `"skills": ["./skills/engineering/tdd"]` 而不是一个父目录，但扫描逻辑始终把收到的路径当父目录处理，导致这类插件的斜杠命令静默消失——既没有日志也没有警告。现在若声明目录自身包含 `SKILL.md` 就按其本身作为技能扫描；同时该目录还包含子技能时也会全部扫描出来（资源目录没有 `SKILL.md`，会被自动跳过）（by @JackLin513、@zhukunpenglinyutong）
- **单个损坏技能不再清空 `$` Codex 技能列表**：`skills/list` 部分失败（某一个 `SKILL.md` 无法读取、frontmatter 非法、另一个 cwd 下的过期技能）会在报错的同时返回有效技能，而补全协调逻辑把任何错误都当成致命错误——发布空列表，清掉用户的自定义技能，并把原生目录标记为权威来源，导致后端扫描的列表在本次会话剩余时间内被忽略。现在会发布运行时实际返回的结果，真正读取失败时保留后端扫描的兜底列表直到拿到真实数据，警告仍会在「设置 > 技能」中显示（by @zhukunpenglinyutong）
- **子智能体保留自己的权限模式**：`PreToolUse` 钩子对每次调用都读取父级缓存的模式，因此父级一切换模式，运行在原生自动审批下的子智能体就会被强制退回「询问」；子智能体调用 `EnterPlanMode` / `ExitPlanMode` 还会改动父级 Query 或弹出父级的计划审批框。现在子智能体调用（按 `agent_id` 识别，而不是同样会描述主线程的 `agent_type`）会优先采用钩子输入中合法的 `permission_mode`，子智能体的计划切换、计划文件归属以及 SDK 专属的 `dontAsk` / `bubble` 模式都交由原生权限流程处理，缺失或未知模式仍回退到父级策略（by @gadfly3173）
- **粘贴的图片不再串到其他聊天标签页**：草稿原先存在 `localStorage`，同源的所有聊天标签页共用一份，导致某个 webview 的截图会被另一个恢复出来。现在草稿改用 `sessionStorage`——仍能跨输入框重建与页面重载存活，但绝不会跨 webview——旧的共享草稿会被有意留在原处（无法判断其归属），保存失败或超出大小上限时会清除旧草稿，使已删除的图片在重载后不会回来，刚恢复的草稿也不会被重写，避免存储写满时把恢复内容清掉（by @gadfly3173）
- **任意字号缩放下下拉浮层都贴合所属行**：子菜单定位混用了被缩放过的 `getBoundingClientRect` 与布局像素的滚动尺寸，导致字号缩放超过 100% 时推理强度浮层偏离所在行并溢出小窗口。现在子菜单布局整体按布局像素计算，即使 `maxHeight` 裁剪了盒模型也能测量到内容的自然尺寸，主下拉宽度会被限制在视口内并与 CSS 最小宽度保持一致，已展开的菜单通过 `ResizeObserver` 跟随窗口尺寸和内容变化，而不是只在打开时测量一次（by @gadfly3173）

---

##### **2026年10月19日（v0.6.1）**

English:

🔧 Improvements
- **Load chat tabs faster on Remote JCEF**: the webview no longer ships as a ~10 MB single-file HTML sent to every tab; hashed, gzipped assets are served from a stable origin and cached across chat tabs, and a visible fallback message replaces the blank page if the compressed bootstrap ever fails to load (by @Jefung)

🐛 Fixes
- **Stop subagents from silently falling back to built-in model names**: every model tier configured in settings.json (opus / sonnet / haiku / small-fast / subagent) now reaches the CLI environment, so a subagent declaring e.g. `model: opus` resolves to the configured third-party model instead of an unrecognized built-in name that endpoints silently reroute; tiers no longer present in the settings are cleared, so switching providers cannot leave stale model names behind (by @8p98h2fgnd-max)
- **Keep Codex Full Auto and the effective sandbox in sync**: Full Auto now maps to danger-full-access on every platform; a wiped or pre-scope snapshot re-derives its access scope from the permission mode without ever overriding an explicit user choice; Settings > Permissions shows only the runtime-confirmed sandbox ("not confirmed yet" until the app-server echoes it) instead of presenting the requested value as effective (by @zhukunpenglinyutong)
- **Refine the Claude plan usage indicator**: the compact summary no longer crams reset dates into one line; full per-window reset times (local time), the plan level and a stale-data warning move into a keyboard-accessible tooltip (Arrow/PageUp/PageDown/Home/End scroll, Escape closes) that follows the input box while it is dragged and always stays inside the viewport (by @GGMGG)

中文：

🔧 优化
- **远程 JCEF 下聊天标签页加载更快**：webview 不再以约 10 MB 的单文件 HTML 逐标签页传输；带内容哈希的 gzip 资源通过固定域名供给并跨标签页缓存，压缩引导加载失败时显示明确的错误提示，不再白屏（by @Jefung）

🐛 修复
- **堵住子智能体静默回退到内置模型名**：settings.json 中配置的所有模型档位（opus / sonnet / haiku / small-fast / subagent）现在都会同步到 CLI 环境变量，子智能体声明 `model: opus` 等档位时可正确解析到配置的第三方模型，不再回退为端点无法识别而被静默改路由的内置模型名；设置中已删除的档位会被同步清除，避免切换供应商后残留旧模型名（by @8p98h2fgnd-max）
- **Codex Full Auto 与实际生效沙箱保持同步**：Full Auto 在所有平台都映射为 danger-full-access；本地快照被清空或不含沙箱字段时，访问范围会跟随权限模式重新推导，且绝不覆盖用户显式做出的选择；「设置 > 权限」仅显示运行时确认的沙箱（确认前显示「尚未确认」），不再把请求值当作已生效值展示（by @zhukunpenglinyutong）
- **优化 Claude 额度指示器**：紧凑摘要不再把重置日期挤在一行内；各窗口的完整重置时间（本地时间）、套餐等级与数据过期警示移至支持键盘操作的浮窗（方向键 / PageUp / PageDown / Home / End 滚动，Escape 关闭），浮窗跟随输入框拖拽移动并始终保持在可视区域内（by @GGMGG）

---

##### **2026年10月18日（v0.6.0）**

English:

✨ Features
- **Upgrade Codex to a persistent native runtime**: conversations now use the Codex CLI's app-server, keeping the connection alive across turns and handling approvals and questions through native interactions. Codex installation and detection are now managed under Settings > Provider Management > CLI (by @gadfly3173, @GGMGG, @zhukunpenglinyutong)
- **Plan and review with Codex inside the IDE**: native plans offer **Execute plan** and **Continue adjusting** actions; use `/compact` to compress context, `/review` to start a review, and `/approvals` to open permission settings (by @gadfly3173)
- **Inspect Codex changes before approving them**: file approvals display the proposed diff; file-change cards support previews and undo, while `/diff` opens the current workspace's staged, unstaged and untracked changes without starting a model turn (by @gadfly3173, @jianhong-li)
- **Answer Grok questions directly in the IDE**: `ask_user_question` requests now open an interactive question dialog, allowing the conversation to continue after you answer (by @toxeh)
- **See OpenCode tool calls and thinking**: tool results and reasoning now appear in the conversation, the thinking toggle is passed to the CLI, and repeated event snapshots no longer duplicate text (by @57ggfk)
- **Choose whether tool groups start collapsed**: separate settings control the default collapsed state of batch command and file-edit groups, with preferences retained across views (by @GGMGG)

🔧 Improvements
- **Bring Codex's native data into the plugin**: model and reasoning-effort choices, skills, MCP status and subagent activity now use native runtime data; tool output, images and context-compaction markers have more complete live and history displays (by @gadfly3173)
- **Improve Claude compatibility with cc-switch**: aggregated and direct model routes resolve correctly, available reasoning-effort levels are preserved, and model capabilities stay isolated between providers (by @IcarusAegis)
- **Detect more CLI installations reliably**: recognize standalone Codex installs and ZCode's bundled app-server, verify CLI versions, and try another detected Codex installation if the selected one fails to start (by @gadfly3173, @zhukunpenglinyutong)
- **Keep history accurate after external changes**: Codex history caches detect rewritten files even when size and timestamps are unchanged; native message counts distinguish unknown counts from empty sessions, and unavailable native history can fall back to local records (by @gadfly3173, @GGMGG, @zhukunpenglinyutong)

🐛 Fixes
- **Prevent Codex sessions from getting stuck**: late callbacks from previous turns no longer clear a new turn's state; interrupted turns and failed send setup release their pending operations, and context compaction no longer hides an active reply's loading state (by @gadfly3173, @GGMGG, @jianhong-li, @zhukunpenglinyutong)
- **Keep pasted images with the correct draft**: fix lost, duplicated or out-of-order attachments during asynchronous clipboard processing, prevent delayed paste results from entering another session, and retain early IDE pastes until the input is ready (by @gadfly3173, @zhukunpenglinyutong)
- **Restore conversations and scroll position more reliably**: retire Claude and Codex session IDs whose source records were removed, preserve complete streamed replies during history reloads, and prevent layout changes or paginated reloads from jumping the message list (by @gadfly3173, @zhukunpenglinyutong)
- **Accept the highlighted slash command with Enter**: pressing Enter while the completion menu is open selects its highlighted command instead of sending the unfinished text (by @toxeh)
- **Fix Windows CLI startup failures**: Grok JavaScript entry points and `.cmd`/`.bat` launchers use the appropriate runtime, and service scripts installed through directory junctions no longer exit silently (by @toxeh, @zxc1213, @zhukunpenglinyutong)
- **Handle permission and edit states correctly**: failed timeout responses no longer leave permission dialogs stuck, changing approval modes preserves the user's native Codex sandbox choice, and streaming updates keep edit previews open while denied edits count toward completed group progress (by @GGMGG, @zhukunpenglinyutong)
- **Protect Codex CLI selection from request-level environment changes**: CLI discovery and startup use the daemon's original environment, preventing session-injected variables from redirecting execution to another binary (by @zhukunpenglinyutong)

中文：

✨ 新功能
- **Codex 升级为常驻原生运行时**：通过 Codex CLI 的 app-server 持续连接会话，跨回合复用连接，并通过原生交互处理审批与提问。Codex 的安装与识别入口统一调整至「设置 > 提供商管理 > CLI」（by @gadfly3173、@GGMGG、@zhukunpenglinyutong）
- **在 IDE 内使用 Codex 计划与审查能力**：原生计划支持「执行计划」与「继续调整」；可通过 `/compact` 压缩上下文、`/review` 发起审查、`/approvals` 打开权限设置（by @gadfly3173）
- **审批前查看 Codex 文件改动**：文件审批弹窗展示待批准的差异，文件变更卡片支持预览与撤销；`/diff` 可直接查看当前工作区已暂存、未暂存及未跟踪文件的变更，无需发起模型回合（by @gadfly3173、@jianhong-li）
- **直接在 IDE 内回答 Grok 的问题**：`ask_user_question` 请求现在会打开可交互的问答弹窗，回答后即可继续对话（by @toxeh）
- **OpenCode 展示工具调用与思考过程**：对话中可查看工具结果与思考内容，思考开关会传递给 CLI，重复事件快照不再造成正文重复（by @57ggfk）
- **支持设置工具组默认折叠**：可分别设置批量命令组和文件编辑组是否默认折叠，切换视图后仍保留偏好（by @GGMGG）

🔧 优化
- **接入 Codex 原生数据**：模型与推理强度选项、技能、MCP 状态及子代理活动改用原生运行时数据；工具输出、图片和上下文压缩标记在实时对话与历史记录中的展示更加完整（by @gadfly3173）
- **改善 Claude 与 cc-switch 的兼容性**：正确识别聚合与直连模型路由，保留可用的推理强度选项，并避免不同提供商之间的模型能力互相影响（by @IcarusAegis）
- **提高 CLI 安装识别与启动可靠性**：支持识别独立安装的 Codex 和 ZCode 内置 app-server，校验 CLI 版本；选中的 Codex 无法启动时，自动尝试其他已检测到的安装（by @gadfly3173、@zhukunpenglinyutong）
- **历史记录更准确地跟随外部变化**：即使文件大小与时间戳未变，Codex 历史缓存也能识别内容重写；原生消息统计区分「尚未统计」和空会话，原生历史不可用时可回退读取本地记录（by @gadfly3173、@GGMGG、@zhukunpenglinyutong）

🐛 修复
- **修复 Codex 会话卡住或状态错乱**：上一回合迟到的回调不再清除新回合状态；回合中断或发送准备失败时会释放待处理操作，上下文压缩结束也不会提前关闭正在回复的加载状态（by @gadfly3173、@GGMGG、@jianhong-li、@zhukunpenglinyutong）
- **粘贴图片始终跟随正确的草稿**：修复异步剪贴板处理造成的附件丢失、重复与顺序错乱，避免迟到的图片进入其他会话；输入框尚未准备好时，保留提前触发的 IDE 图片粘贴（by @gadfly3173、@zhukunpenglinyutong）
- **改善会话恢复与滚动位置保持**：清除源记录已被删除的 Claude、Codex 会话 ID；重载历史时保留完整的流式回复，避免布局变化或分页重载造成消息列表跳动（by @gadfly3173、@zhukunpenglinyutong）
- **回车正确选中高亮的斜杠命令**：补全菜单打开时，按 Enter 会选中高亮命令，不再直接发送尚未输入完整的文本（by @toxeh）
- **修复 Windows 下的 CLI 启动失败**：Grok 的 JavaScript 入口与 `.cmd`/`.bat` 启动脚本改用对应运行方式；通过目录联接安装的服务脚本不再静默退出（by @toxeh、@zxc1213、@zhukunpenglinyutong）
- **修复权限弹窗与编辑组状态异常**：超时决定发送失败不再卡住权限弹窗，切换审批模式时保留用户原生 Codex 沙箱配置；流式更新不再关闭已展开的编辑预览，被拒绝的编辑也会计入工具组完成进度（by @GGMGG、@zhukunpenglinyutong）
- **防止请求级环境变量干扰 Codex CLI 选择**：CLI 查找与启动统一使用守护进程的原始环境，避免会话注入的变量将执行路径指向其他程序（by @zhukunpenglinyutong）

---

##### **2026年9月30日（v0.5.9）**

English:

✨ Features
- **Search the model dropdown with multiple terms, navigate it from the keyboard and clear the query**: whitespace-separated tokens are AND-matched against the model id, label and description, so `son 4` finds Sonnet 4.6; `ArrowUp`/`ArrowDown` walk the rendered rows with wrap-around, `Enter` picks the highlighted row and `Esc` clears the query first and only closes the menu on a second press, while IME composition keys are never hijacked; searching pre-highlights the first hit, scrolls rows into view, a clear (`x`) button in the search row keeps the dropdown open, and the empty state echoes the query (by @57ggfk)
- **Copy a link's address from the message list and see where a link actually points**: right-clicking a link opens the context menu with "Copy Link Address" even when no text is selected — Quote/Copy appear only for a real selection, and the link action comes first, matching browser convention — while Markdown URL links whose visible text hides their target (`data-linkify="url"`) now reveal the raw `href` in the hover tooltip, resolved synchronously without a backend round-trip; file links keep their async resolution path, and a single link-type predicate is shared by mouseover/mousemove/mouseout so they always agree on which anchors own the tooltip (by @gadfly3173)
- **Add Claude Sonnet 5.5 and GPT-6.1 Sol**: both models are selectable in the dropdown with localized labels and descriptions in all 10 locales, and are wired into the effort and max-effort sets; their context limits (200k / 1M for Sonnet 5.5, 1.05M for GPT-6.1 Sol) and pricing entries are registered ahead of the shorter `claude-sonnet-5` / `gpt-6` prefixes, so dated snapshots such as `claude-sonnet-5-5-2026-04-01` and `gpt-6.1-sol-2026-04-01` resolve to the intended rates instead of a stale alias (by @zhukunpenglinyutong)

🐛 Fixes
- **Stop Codex turns from overlapping and queued messages from resending after an interrupt**: Codex holds a persistent per-thread writer lock for the whole turn, so a second `codex exec resume` started while the previous process was still alive failed with "thread-store conflict: already has an active writer", which the UI misdiagnosed as an expired session thread and answered with "create a new session"; sends are now serialized per channel and a still-alive previous turn is stopped before the next one spawns, the message queue dispatches at most one item per idle period, and a freshly dispatched turn's loading state survives the just-interrupted turn's late `showLoading(false)` / `onStreamEnd` echoes (an 8-second immunity window, released by the turn's real stream start or by an error snapshot) so the drain cannot re-fire mid-boot; "already has an active writer" also gets its own diagnostic with retry guidance in 10 locales instead of the wrong advice (by @57ggfk)
- **Translate the input box's right-click menu in every locale**: `contextMenu.cut` / `paste` / `newline` existed in no locale including `en`, so Cut / Paste / Insert Newline always fell back to hardcoded English and produced a mixed-language menu in non-English UIs; the three keys are now present in all 10 webview locales, ordered cut → copy → paste → newline → quote (by @57ggfk)

中文：

✨ 新功能
- **模型下拉支持多词搜索、键盘操作与一键清空**：以空格分隔的多个关键词按「且」的关系同时匹配模型 ID、名称与描述，因此输入 `son 4` 能找到 Sonnet 4.6；`ArrowUp`/`ArrowDown` 在可见行之间循环移动高亮，`Enter` 选中高亮行，`Esc` 先清空搜索词、再按一次才关闭菜单，且不会劫持输入法候选键；搜索时会预高亮首个命中项并把行滚动到可视区，搜索行新增清除（`x`）按钮（保持菜单展开），空结果状态会回显用户输入的搜索词（by @57ggfk）
- **消息列表里可右键复制链接地址，并能看到链接的真实指向**：即使没有选中任何文本，右键点击链接也会弹出包含「复制链接地址」的菜单——引用/复制仅在确有选中文本时出现，且链接操作排在前面（符合浏览器习惯）；Markdown 中「显示文字掩盖了真实地址」的链接（`data-linkify="url"`）现在会在悬停浮层里显示原始 `href`（同步解析，无需请求后端），文件链接仍走异步解析路径；链接类型判断被抽成单一判定函数，保证 mouseover/mousemove/mouseout 对「哪个链接该显示浮层」的认知一致（by @gadfly3173）
- **新增 Claude Sonnet 5.5 与 GPT-6.1 Sol**：两款模型可在下拉中选择，10 个语言包都补上了本地化的名称与描述，并接入了推理强度与最高强度集合；上下文上限（Sonnet 5.5 为 200k / 1M，GPT-6.1 Sol 为 1.05M）与价格表也在更短的 `claude-sonnet-5` / `gpt-6` 前缀之前注册，使 `claude-sonnet-5-5-2026-04-01`、`gpt-6.1-sol-2026-04-01` 这类带日期的快照按预期计费，而不会命中旧的别名（by @zhukunpenglinyutong）

🐛 修复
- **Codex 不再出现回合重叠、中断后排队消息被重复发送**：Codex 在整个回合期间持有「按线程持久化的写锁」，因此在上一个进程仍存活时再启动一次 `codex exec resume`，会以 "thread-store conflict: already has an active writer" 失败，而界面把它误判为「会话线程已过期」并建议「新建会话」；现在按 channel 串行化发送、在下一回合启动前先停掉仍存活的上一回合进程，消息队列每个空闲期最多派发一条，并且新派发回合的 loading 状态不会再被上一回合迟到的 `showLoading(false)` / `onStreamEnd` 回声重置（8 秒免疫窗口，回合真正开始流式输出或收到错误快照时解除），从而不会在启动过程中再次触发排队派发；"already has an active writer" 也拥有了独立诊断（含重试指引，覆盖 10 个语言包），不再给出错误建议（by @57ggfk）
- **输入框右键菜单在所有语言下完成翻译**：`contextMenu.cut` / `paste` / `newline` 在所有语言包（包括 `en`）中都不存在，导致剪切/粘贴/插入换行始终回落到硬编码英文，非英文界面出现中英混排菜单；现已在 10 个 webview 语言包中全部补齐（顺序为 cut → copy → paste → newline → quote）（by @57ggfk）

---

##### **2026年9月28日（v0.5.8）**

English:

✨ Features
- **Add `xhigh` reasoning effort to the Grok CLI**: the reasoning selector offers low/medium/high/xhigh for Grok, and the level is now applied to the live ACP session through the typed `session/set_config_option` option before every prompt — the persisted value is read back and verified — instead of setting the `GROK_REASONING_EFFORT` process variable, which the CLI's session leader ignores for resumed and warm sessions (by @D-Jancy, @zhukunpenglinyutong)

🔧 Improvements
- **Stop text streaming from redoing the whole transcript's work**, the largest part of this release: tool results are now looked up in one session-scoped map backed by a weak-reference cache over raw messages, so a delta appended to the last message no longer invalidates historical tool consumers or re-renders history (`MessageList` caches each message's tool-result signature, taking history signature extraction from 31 per burst to 1); a text-only burst no longer rebuilds the file-changes ledger or touches storage (30 text updates: ledger rebuilds 30→0, storage reads 90→0, writes 30→0); the Java side coalesces full-message materialization on a ~33 ms window without delaying delta notifications; and the transport snapshot is captured once inside the message lock and reused, copying only messages whose content actually changed (200 messages plus 30 results: captured copies 6,665→230) (by @zhukunpenglinyutong)
- **Ship only the divergent tail of the transcript**: incremental delivery is no longer gated on conversation length (the old 300-message threshold and 64-message tail are gone) — the coalescer finds the first index where the new snapshot diverges from the delivered one and pushes the suffix from that point, so a 50-message session with a 300k-character transcript pushes a few KB per update instead of the full transcript; payloads over 200k characters coalesce harder, and each snapshot is built once inside the lock (by @zhukunpenglinyutong)
- **Cache Codex history pages in a bounded, file-backed turn index**: a 1,000-turn session parses its source records once instead of per page (three pages: parsed source records 6,000→2,000, bytes fed to the parser 623,340→207,780), tool calls and results stay linked across pages and appends, and the existing `totalTurns`/`fromTurn`/`toTurn`/cursor semantics are unchanged; over budget (200,000 offsets / 64 MiB per session, two sessions per injector) it falls back to the previous streaming full scan, and stale or superseded loads never publish (by @zhukunpenglinyutong)
- **Read Codex transcripts incrementally during tool replay**: byte offsets, UTF-8 decoder carry-over and half-line handling stop an unchanged transcript from being re-read in full (30 non-growing updates: body bytes read 2,107,650→0), while same-inode rewrites and truncated tails are still detected and rebuilt (by @zhukunpenglinyutong)
- **Coalesce streaming code highlighting**: an unclosed fence highlights at most every 150 ms and refreshes immediately when the fence closes or the stream ends, so a growing long block no longer highlights on every token (300-line code plus 30 increments: highlight calls 31→2); the final content and clipboard copies always read the latest code and never wait for that window (by @zhukunpenglinyutong)
- **Stop serializing long drafts just to validate the input cache**: a `MutationObserver` version replaces the `innerHTML` snapshot, so reading a ~100k-character draft performs no HTML serialization at all (120→0) and each content version is extracted once — equal-length replacements, file tags, newlines and selection are all preserved (by @zhukunpenglinyutong)
- **Virtualize the Read tool group**: only the visible rows plus overscan exist in the DOM (a 1,000-row group mounts ~9 rows), with fixed 28px rows, keyboard focus that can move beyond the window, bottom-follow that does not jump on middle appends, and scroll position restored on collapse/expand (by @zhukunpenglinyutong)
- **Replace the settings' native `<select>` with a shared in-page listbox** (`ListboxSelect`): the native popup is a separate CEF window that JCEF fails to create on the first browser instance after a fresh install (the first click is swallowed until an IDE restart) and any CSS zoom on an ancestor dismisses it; the DOM listbox keeps options inside the page, measures before paint so the menu never flashes on the wrong side, and keeps its `aria` roles, `Escape`-to-close-and-refocus behavior and external `<label htmlFor>` wiring — adopted by the language, font size, UI font, code font and diff theme controls (by @zhukunpenglinyutong)
- **Skip the MCP bootstrap when generating a commit message**: the Agent SDK fallback now uses `strictMcpConfig` and passes no MCP servers, so booting the user's configured MCP servers no longer precedes the first streamed token (measured ~12s → ~0.5s on a typical config) (by @zhukunpenglinyutong)
- **Quiet the logs on hot paths**: config reads that ran many times per second are now `debug`; the invalid-skill-name warning is emitted once per file instead of on every scan (44 lines in a single second were observed); and the commit-message child process' stdout is logged at `debug` and truncated to 200 characters, so streamed chunks and the generated message no longer flood and duplicate into `idea.log` (by @zhukunpenglinyutong)

🐛 Fixes
- **Restore image paste on macOS 27**, where Cmd+V is swallowed before reaching CEF while the JCEF webview (OSR) has focus: a CEF keyboard hook detects the orphaned Cmd+V `KEYUP` and forwards the clipboard image, an AWT-level fallback covers IDE-level paths, non-`BufferedImage` clipboard payloads (`MultiResolutionCachedImage`) are converted instead of throwing `ClassCastException`, and the same image delivered by both the DOM paste and a Java producer is attached only once (1-second replay window plus byte comparison) (by @gumupaier, @zhukunpenglinyutong)
- **Send user-defined Claude model ids verbatim**: `claude-opus-4-6` is still served by the API but sat in the retired-model migration table, so a custom model with that id was silently rewritten to `claude-opus-5` and the dropdown checked both rows at once; the id is out of the table, custom models are tagged `isCustom` and are never alias-migrated on selection, restore or backend callbacks (`normalizeClaudeModelId` now takes the custom id set, Java gained `setModelVerbatim`), and a custom entry whose id really is retired is labelled with a "Retired" badge explaining that it is still forwarded as-is (by @changshunxu520, @zhukunpenglinyutong)
- **Pass the exact model id to the Claude SDK instead of the family alias**: `mapModelIdToSdkName` returned aliases like `opus`, which can only resolve through `ANTHROPIC_DEFAULT_OPUS_MODEL` — a variable the webview-controlled settings override deliberately blanks — so requests silently fell back to the CLI's default Opus; the new `resolveSdkModelName` prefers the resolved exact id (including provider mappings such as `MiniMax-M2.5`) and is used by messages, attachments, persistent queries, commit messages and the prompt enhancer (by @changshunxu520, @zhukunpenglinyutong)
- **Resume the exact pi session**: multi-turn pi conversations now pass `--session <id>` — newer builds reject `--session-id` with "Unknown option", while `--continue` binds to the cwd's most recent session, i.e. the wrong conversation whenever several share a project (by @Cyber0xFE, @zhukunpenglinyutong)
- **Let CLI providers send while the Claude/Codex SDK check is still running**: the input box and the sender only wait on that query when the provider is not installed, the "Checking SDK status…" bar hides for an installed CLI, and Enter now calls the latest submit handler (the committed `useEffectEvent` kept the first one, which still saw a loading status and toasted instead of sending) (by @toxeh)
- **Keep `@`-addresses intact when linkifying file references**: an `@` glued to a word character belongs to `git@host:repo.git` or `user@example.com` and is no longer collapsed into its last path segment (by @Cyber0xFE)
- **Do not cap a Codex request at 2 hours**: only ten minutes without any output counts as a hang, so long refactors, full test suites and long agent chains are no longer killed mid-work (by @zhukunpenglinyutong)
- **Keep the centered provider menu centered while it enters**: the shared dropdown keyframes drop the trigger's inline `translateX(-50%)`, so the centered menu jumped half a width sideways when the animation ended; a dedicated centered keyframe (disabled under reduced motion) fixes it (by @zhukunpenglinyutong)

中文：

✨ 新功能
- **Grok CLI 新增 `xhigh` 推理强度**：Grok 的推理强度选择器现在提供 low/medium/high/xhigh，并且强度改为在每次提问前通过 ACP 的 `session/set_config_option` 应用到活动会话（写入后回读并校验实际值），不再设置 `GROK_REASONING_EFFORT` 进程变量——该变量对续接和复用中的会话不起作用（by @D-Jancy、@zhukunpenglinyutong）

🔧 优化
- **文字流式输出不再触发整段对话的重复计算**（本次发布最主要的改动）：工具结果改由「会话级映射 + raw 消息弱引用缓存」统一查找，追加到末条消息的增量不再让历史工具消费方失效、也不再重渲染历史（`MessageList` 为每条消息缓存工具结果签名，历史签名提取由 31 次/批降为 1 次）；纯文字更新不再重建文件变更账本、也不再读写存储（30 次文字更新：账本重建 30→0，存储读 90→0、写 30→0）；Java 侧把「全文物化」按约 33ms 合并但不推迟增量通知；传输快照在消息锁内捕获一次并复用，只复制内容确实变化的消息（200 条消息 + 30 个结果：复制捕获 6,665→230）（by @zhukunpenglinyutong）
- **只下发「发生分歧的尾部」**：增量下发不再由对话长度决定（旧的 300 条消息阈值与 64 条尾部传输已移除）——合并器找到新快照与已投递快照的第一个分歧下标，并从该处开始下发后缀，因此 50 条消息、30 万字符的会话每次只推送几 KB 而不是整段对话；超过 20 万字符的负载进一步加大合并间隔，每个快照在锁内只构建一次（by @zhukunpenglinyutong）
- **Codex 历史分页改用有界、临时文件支撑的轮次索引并缓存**：1,000 个回合的会话只需解析一次源记录，而不是每页重扫（取三页：源记录解析 6,000→2,000，送入解析器的字节 623,340→207,780）；工具调用与结果能跨页、跨追加保持关联，`totalTurns`/`fromTurn`/`toTurn`/游标语义保持不变；超出预算（每会话 200,000 条偏移 / 64 MiB，每个 injector 两个会话）时回退到原有流式全扫描；过期或已被取代的加载不会发布结果（by @zhukunpenglinyutong）
- **工具回放时增量读取 Codex 会话记录**：通过字节偏移、UTF-8 解码残留与半行处理，未增长的会话不再被反复全文读取（30 次未增长更新：正文读取 2,107,650→0 字节），同时仍能识别同 inode 重写与截断尾部并重建（by @zhukunpenglinyutong）
- **合并流式代码高亮**：未闭合的代码围栏最多每 150ms 高亮一次，围栏闭合或流结束时立即刷新，长代码块不再每来一个 token 就高亮一次（300 行初始代码 + 30 次增量：高亮调用 31→2）；最终内容与复制始终读取最新代码，不受该窗口影响（by @zhukunpenglinyutong）
- **不再为了校验输入缓存而序列化长草稿**：用 `MutationObserver` 版本号替代 `innerHTML` 快照，读取约 10 万字符草稿不再产生任何 HTML 序列化（120→0），每个内容版本只提取一次，并保留等长替换、文件标签、换行与选区行为（by @zhukunpenglinyutong）
- **Read 工具组改为虚拟滚动**：只有可视行与 overscan 会挂载到 DOM（1,000 条只挂载约 9 条），行高固定 28px，键盘焦点可跨窗口移动，中部追加不会跳动，折叠/展开后恢复滚动位置（by @zhukunpenglinyutong）
- **设置页的原生 `<select>` 换成共享的页内列表（`ListboxSelect`）**：原生下拉弹层是独立的 CEF 窗口，全新安装后第一个浏览器实例上 JCEF 无法创建（首次点击被吞掉，必须重启 IDE 才能恢复），且祖先节点上的 CSS zoom 会把它关掉；DOM 列表把选项留在页面内，绘制前先测量以避免菜单闪在错误的一侧，并保留 `aria` 角色、`Escape` 关闭并回焦、外部 `<label htmlFor>` 关联等行为——语言、字号、界面字体、代码字体、Diff 主题控件均已切换（by @zhukunpenglinyutong）
- **生成提交信息时跳过 MCP 启动**：Agent SDK 兜底路径改为 `strictMcpConfig` 且不传入任何 MCP server，用户配置的 MCP server 不再抢在第一个流式 token 之前启动（典型配置实测约 12s → 约 0.5s）（by @zhukunpenglinyutong）
- **降低热点路径的日志噪音**：每秒被读取多次的配置读取降为 `debug`；技能名校验失败的告警改为「每个文件只报一次」（实测曾在一秒内刷出 44 行）；提交信息子进程的 stdout 改为 `debug` 并截断到 200 字符，流式分片与生成结果不再刷屏、也不再重复写进 `idea.log`（by @zhukunpenglinyutong）

🐛 修复
- **修复 macOS 27 上图片粘贴失效**：当 JCEF webview（OSR）获得焦点时，Cmd+V 会在到达 CEF 之前被系统吞掉，只留下一个孤立的 `KEYUP`；新增的 CEF 键盘钩子据此识别并转发剪贴板图片，AWT 层兜底覆盖 IDE 级路径，非 `BufferedImage` 的剪贴板数据（`MultiResolutionCachedImage`）会被转换而不是抛 `ClassCastException`，同一张图片同时被 DOM 粘贴与 Java 生产者投递时只作为附件加入一次（1 秒重放窗口 + 字节比较）（by @gumupaier、@zhukunpenglinyutong）
- **用户自定义的 Claude 模型 ID 一律原样发送**：`claude-opus-4-6` 官方 API 仍在提供服务，却被放进了「已下线模型迁移表」，导致使用该 ID 的自定义模型被静默改写成 `claude-opus-5`、下拉列表里同时勾选两行；现在该 ID 已从迁移表移除，自定义模型会带上 `isCustom` 标记，在选择、恢复与后端回调路径上都不再被别名迁移（`normalizeClaudeModelId` 接收自定义 ID 集合，Java 侧新增 `setModelVerbatim`）；若自定义 ID 确实已下线，会在下拉项上显示「已下线」标签并说明仍会原样发送（by @changshunxu520、@zhukunpenglinyutong）
- **向 Claude SDK 传递精确模型 ID 而不是族别名**：`mapModelIdToSdkName` 会返回如 `opus` 的别名，而该别名只能通过 `ANTHROPIC_DEFAULT_OPUS_MODEL` 解析——而 webview 托管的设置覆盖会刻意清空这个变量——于是请求会静默回落到 CLI 的默认 Opus；新增的 `resolveSdkModelName` 优先使用解析后的精确 ID（包括 `MiniMax-M2.5` 这类 Provider 映射），消息、附件、常驻查询、提交信息与提示词增强均已接入（by @changshunxu520、@zhukunpenglinyutong）
- **恢复精确的 pi 会话**：多轮 pi 对话改为传 `--session <id>`——较新的构建会以 "Unknown option" 拒绝 `--session-id`，而 `--continue` 只会绑定到当前目录下最近的会话，同一项目里有多个对话时会接错（by @Cyber0xFE、@zhukunpenglinyutong）
- **CLI Provider 不再等待 Claude/Codex SDK 检查**：输入框与发送流程只在 Provider 未安装时才等待 SDK 查询，「正在检查 SDK 状态…」状态条对已安装的 CLI 不再显示，Enter 也改为调用最新的提交处理器（此前提交过的 `useEffectEvent` 会保留首个处理器，它看到的仍是加载中状态，于是只弹 toast 不发送）（by @toxeh）
- **链接化文件引用时不再破坏 `@` 地址**：紧跟在单词字符后的 `@` 属于 `git@host:repo.git` 或 `user@example.com` 的一部分，不再被折叠成最后一段路径（by @Cyber0xFE）
- **Codex 请求不再有 2 小时总时长上限**：只有连续 10 分钟无任何输出才算卡死，长时间重构、完整测试套件与长代理链不会在中途被中断（by @zhukunpenglinyutong）
- **居中显示的 Provider 菜单在入场动画期间不再偏移**：共享的下拉动画关键帧会丢掉触发器上的内联 `translateX(-50%)`，导致居中的菜单在动画结束时横向跳半个宽度；新增专用居中关键帧（并在「减少动态效果」下禁用动画）修复（by @zhukunpenglinyutong）

---

##### **2026年9月23日（v0.5.7）**

English:

✨ Features
- Add **turn-based pagination for Claude session history**: restoring a session loads the latest 30 turns and "show earlier messages" pulls older pages on scroll-to-top, just like Codex — the bridge groups the transcript into turns with `fromTurn`/`toTurn`/`hasMore`/`cursorReset` metadata, Java pages it under the session lock, and a failed page falls back to the legacy full load so a broken cursor never leaves an empty chat (by @hebulin, @zhukunpenglinyutong)
- **Reorder queued messages by dragging**: every queue row gets a gripper handle (pointer drag, plus a focusable `role=button` with ArrowUp/ArrowDown for keyboard users), an insert line shows where a message will land between rows, and the list auto-scrolls when the pointer nears its top or bottom edge (by @57ggfk, @zhukunpenglinyutong)
- Update the model lineup: add **Claude Opus 5.5** (200K / 1M context, $4/$20, reasoning-effort support), add **GPT-6 Sol** ($2/$10) and **GPT-6 Luna** ($0.1/$0.5) with 1.05M context, and drop the retired **GPT-5.4** (by @zhukunpenglinyutong)

🔧 Improvements
- Make **Git4Idea an optional dependency**: the Commit AI action now lives in a `git-features.xml` loaded only when the bundled Git plugin is present, so CC GUI installs cleanly in Git-less IDE configurations (the Commit AI button simply does not appear) (by @zhukunpenglinyutong, @gadfly3173)
- **Align chat font sizes with the IDE and default to 100%**: IDE-reported sizes are converted to logical points via `UISettings.getDefFontScale()` so HiDPI displays no longer render chat text larger than the editor, and the level table, valid range and default are consolidated into `utils/fontScale.ts` (the level is now persisted only on an explicit pick) (by @gadfly3173)
- **Serialize streaming and history loads on the shared transcript**: every message-list reader and writer takes a `SessionState.messageStateLock`, history loads carry an ownership token so a superseded load can neither apply a stale result nor strand the loading flag, transport snapshots are captured under the lock, and the webview event queue is gated on frontend readiness with bounded retries (by @gadfly3173, @zhukunpenglinyutong)
- Continue the **webview React-health cleanup**: extract `nodeProcessDropdownLayout`, `providerNotConfigured`, `convertAtFileRefsToLinks` and `sampleAnchorItems` into dedicated modules, split the token-tracker dashboard contexts/utilities into their own files so Fast Refresh keeps state, and replace render-time ref mutations with render-scoped values or effect events (by @zhukunpenglinyutong)

🐛 Fixes
- Make **DSH questions answerable end to end**: answers echo the caller-declared question `id` with free text in `custom` (instead of forwarding question text as ids or folding the note into the option labels), a question/approval waterfall raised by another session on the host-wide `$events` stream no longer pops this window's dialog or steals the reply, a plan-review question renders its markdown plan under a "计划内容" label, the dialog title follows the asking provider, and an answer is posted with the live event client id after waiting for it (by @hesixian, @zhukunpenglinyutong)
- Fix **DSH sessions landing outside every Project Workspace**: sessions are now created with an explicit `workspaceId` on both wire dialects and resumed threads are re-bound to their workspace, with `realpath`-canonicalized path matching so symlinked project directories stay visible in history (by @hesixian, @zhukunpenglinyutong)
- Support **MiniMax Code (mcode) ≥ 0.4 stream-json**: parse the `schemaVersion 1` envelope (`item.started/updated/completed`, `turn.completed` usage, `turn.failed`, `exec.completed` errors) alongside the 0.2.x flat events, so a 0.4.x run streams content, thinking, tools and usage instead of ending with no response at all (by @whyz23901, @zhukunpenglinyutong)
- Clear **stale Claude session IDs** whose transcript was pruned or is missing: the bridge reports a missing session file separately from an empty history, Java throws `SessionHistoryNotFoundException` and drops the saved id so the next send starts fresh, and persisted tab state records its owning project so a restore can no longer revive another project's session (by @gadfly3173, @zhukunpenglinyutong)
- Follow **symlinked project paths** through Claude and Codex history storage while keeping legacy history locations readable, and preserve **empty Claude page cursors** as the latest-page sentinel so reloading a session no longer returns an empty first page (by @gadfly3173)
- Show the **CLI's own session title** on paginated Claude history loads (`customTitle > aiTitle > summary > lastPrompt > firstPrompt`) instead of falling back to a mid-conversation prompt (by @gadfly3173)
- Keep the **chat input state while a past session loads**: pending drafts and in-flight IME commits survive chat view transitions, while Enter, completion, provider menu and dialog interactions stay stable (by @gadfly3173)
- Render **streaming deltas on a 16 ms timer instead of `requestAnimationFrame`**: deprioritized JCEF paint states defer rAF callbacks indefinitely, so deltas piled up unrendered until a structural snapshot forced a paint (by @gadfly3173)
- Unify **Codex command and skill completions** in the chat input, and make the **dollar-command channel fail fast** once its loading timeout fires instead of re-waiting 30 seconds on every keystroke (by @gadfly3173, @zhukunpenglinyutong)
- Harden the **commit-message generator**: retry once through a non-streaming `messages.create()` when a stream returns empty text (DeepSeek's Anthropic-compatible endpoint), reusing the shared ask-request shape with thinking disabled so a reasoning model cannot spend the whole budget on thinking, and Git-less IDEs now stay on the content-diff fallback instead of failing (by @hyczq, @gadfly3173, @zhukunpenglinyutong)
- Fix the **pi provider on Windows and with version managers**: fall back to stderr when the `pi.cmd` shim writes its whole model table there (the model list no longer shows only "PI Auto"), and lead `PATH` with the resolved binary's own directory without reversing the newest-first version-manager order, so a stale node can no longer shadow a newer one (by @Cyber0xFE, @zhukunpenglinyutong)
- Coordinate the **ai-bridge daemon's idle exit with Java**, so a normal idle shutdown is no longer misreported as a crash and concurrent requests during shutdown are handled (by @zty-f)
- Treat a **torn JSONL transcript tail as an incomplete history** instead of a silently empty one (with a 10s grace before serving the parseable prefix), count only history-reproducible rows in the staleness guard, log stale `AskUserQuestion` responses instead of dropping them silently, and stop the boot model-sync retry from outliving the webview page (by @zhukunpenglinyutong, @hesixian)

中文：

✨ 新功能
- 新增 **Claude 会话历史按回合分页**：恢复会话时先加载最近 30 个回合，向上滚动时通过「显示更早消息」按需加载更早的分页——与 Codex 一致；Node 桥接把消息按回合分组并返回 `fromTurn`/`toTurn`/`hasMore`/`cursorReset` 元数据，Java 在会话锁保护下分页，分页失败时回退到旧的整段加载，游标损坏也不会让用户看到空白对话（by @hebulin、@zhukunpenglinyutong）
- **排队消息支持拖拽排序**：每条队列消息新增抓手手柄（支持指针拖拽，也可聚焦为 `role=button` 用上下方向键重排），列表之间会显示插入指示线，指针靠近列表上/下边缘时队列自动滚动（by @57ggfk、@zhukunpenglinyutong）
- 更新模型清单：新增 **Claude Opus 5.5**（200K / 1M 上下文，$4/$20，支持推理强度），新增 **GPT-6 Sol**（$2/$10）与 **GPT-6 Luna**（$0.1/$0.5，1.05M 上下文），并移除已下线的 **GPT-5.4**（by @zhukunpenglinyutong）

🔧 优化
- **Git4Idea 改为可选依赖**：Commit AI 动作移入仅在存在内置 Git 插件时才加载的 `git-features.xml`，因此在没有 Git 插件的 IDE 中也能正常安装（只是不再显示 Commit AI 按钮）（by @zhukunpenglinyutong、@gadfly3173）
- **聊天字号与 IDE 对齐并默认 100%**：通过 `UISettings.getDefFontScale()` 把 IDE 上报的字号统一换算为逻辑点，HiDPI 屏幕下聊天字体不再比编辑器偏大；字号档位表、有效范围与默认值统一收敛到 `utils/fontScale.ts`（且仅在用户显式选择时才持久化档位）（by @gadfly3173）
- **流式输出与历史加载共享同一份对话记录时改为串行**：所有消息列表读写方都持有 `SessionState.messageStateLock`，历史加载携带归属令牌，被取代的加载既不会写入过期结果也不会让 loading 状态卡住；传输快照在锁内捕获；webview 事件队列以前端就绪为门槛并带有限次重试（by @gadfly3173、@zhukunpenglinyutong）
- 继续 **webview React 健康度清理**：抽出 `nodeProcessDropdownLayout`、`providerNotConfigured`、`convertAtFileRefsToLinks`、`sampleAnchorItems` 等独立模块，把 token-tracker 仪表盘的 context 与工具函数拆分到独立文件以让 Fast Refresh 正确保留状态，并把渲染期修改 ref 的行为改为渲染作用域取值或 effect 事件（by @zhukunpenglinyutong）

🐛 修复
- **DSH 提问现在可以端到端作答**：回答按调用方声明的 `question.id` 回填、自由文本放入 `custom`（不再把问题文本当作 id，也不再把手填内容折进选项标签）；主机级 `$events` 流上属于其他会话的提问/批准瀑布不再弹出本窗口对话框、也不会抢走回复；计划审查类提问会以「计划内容」标签渲染 markdown 计划；对话框标题跟随提问方 Provider；作答会先等待并携带实时的事件 clientId（by @hesixian、@zhukunpenglinyutong）
- 修复 **DSH 会话落在所有 Project Workspace 之外** 的问题：两种线协议下都显式携带 `workspaceId` 创建会话，续接的线程会重新绑定到所属 Workspace，并用 `realpath` 归一化路径比较，符号链接项目目录下的会话不再从历史列表消失（by @hesixian、@zhukunpenglinyutong）
- 支持 **MiniMax Code（mcode）≥ 0.4 的 stream-json 协议**：在解析 0.2.x 扁平事件的同时解析 `schemaVersion 1` 信封（`item.started/updated/completed`、`turn.completed` 用量、`turn.failed`、`exec.completed` 错误），0.4.x 运行不再出现「提交后毫无响应」，而是正常流式输出正文、思考、工具与用量（by @whyz23901、@zhukunpenglinyutong）
- 修复 **Claude 会话记录被清理或丢失后仍沿用过期 session ID**：桥接会把「会话文件缺失」与「空历史」区分上报，Java 抛出 `SessionHistoryNotFoundException` 并清除已保存的 id，让下一次发送重新开会话；持久化的标签页状态会记录所属项目，避免恢复时唤起别的项目的会话（by @gadfly3173、@zhukunpenglinyutong）
- Claude 与 Codex 历史存储统一**跟随符号链接项目路径**，同时保留旧位置历史可读；并保留**空的 Claude 分页游标**作为「最新一页」哨兵值，重新加载会话不再返回空的第一页（by @gadfly3173）
- 分页加载 Claude 历史时展示 **CLI 自己的会话标题**（`customTitle > aiTitle > summary > lastPrompt > firstPrompt`），不再退化为对话中段的提示词（by @gadfly3173）
- 修复 **加载历史会话时聊天输入状态丢失**：草稿与正在输入的输入法组合内容可跨视图切换保留，同时 Enter、补全、Provider 菜单与对话框交互保持稳定（by @gadfly3173）
- **流式增量改用 16ms 定时器渲染，不再依赖 `requestAnimationFrame`**：JCEF 降优先级绘制状态下 rAF 回调会被无限推迟，导致增量一直堆积，直到结构化快照强制重绘才显示（by @gadfly3173）
- 统一聊天输入框的 **Codex 命令与技能补全**；**美元命令通道**在加载超时后立即失败，不再每次按键都重新等待 30 秒（by @gadfly3173、@zhukunpenglinyutong）
- 加固 **提交信息生成**：流式返回空文本时（DeepSeek 的 Anthropic 兼容端点）改用非流式 `messages.create()` 重试一次，并复用共享的 ask 请求形态、关闭 thinking，避免推理模型把预算全部花在思考上；没有 Git 插件的 IDE 继续走内容兜底而非直接失败（by @hyczq、@gadfly3173、@zhukunpenglinyutong）
- 修复 **pi Provider 在 Windows 与版本管理器下的问题**：`pi.cmd` 把模型表全写到 stderr 时回退读取 stderr（模型列表不再只剩「PI Auto」）；PATH 前置时以「已解析二进制自身目录」打头且不颠倒版本管理器的最新优先顺序，旧版 node 不再遮蔽新版本（by @Cyber0xFE、@zhukunpenglinyutong）
- **ai-bridge daemon 的空闲退出与 Java 侧协同**：正常空闲退出不再被误判为崩溃，退出过程中的并发请求也能正确处理（by @zty-f）
- 把 **JSONL 尾部截断视为历史不完整**而非静默的空历史（撕裂尾部超过 10 秒宽限期后先返回可解析前缀）；过期守卫只统计可被历史复现的行；过期的 `AskUserQuestion` 响应改为记录日志而非静默丢弃；启动时的模型同步重试不再在 webview 页面销毁后继续执行（by @zhukunpenglinyutong、@hesixian）

---

##### **2026年9月15日（v0.5.6）**

English:

✨ Features
- Add **ZCode CLI as a new AI provider**: a persistent `zcode app-server` JSON-RPC runtime with streaming thinking deltas, merged tool-call cards, mid-turn permission-mode switching, reasoning-effort mapping, session history readback/deletion, and automatic credential resolution from the ZCode desktop client — no API key entry needed in the plugin (by @zhukunpenglinyutong)
- Add **MiniMax Code (mcode) as a new AI provider**: streaming chat via headless `minimax exec`, session resume, image attachments, full session-history readback and safe deletion, a model picker fed from `~/.minimax/config.yaml`, and MiniMax Coding Plan quota in Usage Statistics (by @whyz23901, @zhukunpenglinyutong)
- Add a native **"Auto" permission mode for Claude and Codex**: the provider-side reviewer decides first and only escalations reach the approval dialog; Codex maps it to the guarded workspace-write sandbox with on-request approval (codex-sdk ≥ 0.146.0), while headless CLI providers safely downgrade it to Default (by @gadfly3173, @zhukunpenglinyutong)
- Give **code-review results a dedicated findings card**: verdict, category, clickable file:line links that jump into the IDE, and collapsible details, localized across all 10 languages (by @gadfly3173)
- Add **pluggable relay usage vendors** for the plan-usage indicator: Kimi For Coding, MiniMax Coding Plan, and z.ai / bigmodel.cn hosts are matched from `ANTHROPIC_BASE_URL`, with TLS-only credential transport and a bounded hashed cache (by @Mrlihao)
- Enable the **Codex pet settings tab**, with Petdex sort-label translations (by @GGMGG)

🔧 Improvements
- **Decompose the webview's largest components** (App.tsx, ChatInputBox, MessageItem, ProviderDialog, settings sections, dashboard widgets) into focused modules and hooks with no intended behavior change; the full 1562-test suite stays green (by @zhukunpenglinyutong)
- Support **dsh ≥ 0.1.5 hosts**: an observed modern wire dialect with browser-session cookie authentication, bidirectional mux streaming, fail-closed negotiation (never silently downgrades to unauthenticated legacy), and DoS-bounded frames (by @WongSilver, @zhukunpenglinyutong)
- Keep **webview startup work off the EDT**: Node detection, the environment probe, and the HTML load/transform now run on a pooled thread guarded by an initialization generation, so opening the tool window no longer stutters the IDE (by @gadfly3173)
- **Permission, AskUserQuestion, and plan-approval dialogs survive webview reloads**: per-request dialog tokens, persisted drafts, absolute deadlines, and an ordered replay with acknowledgements — stale decisions can no longer resolve superseded requests or write permission memory (by @gadfly3173)
- **Provider runtime lifecycle cleanup**: leaving a session shuts down Claude / Grok / ZCode daemons, idle runtimes are reaped after 60s, and the ai-bridge daemon self-exits after 3 minutes fully idle (by @zty-f, @zhukunpenglinyutong)
- Unify **permission-mode normalization** (legacy `autoEdit` → `acceptEdits`) and serialize per-runtime mode transitions (by @zhukunpenglinyutong)
- Add Codex bridge watchdogs (10-minute no-output, 2-hour total) and a scheme-allowlisted **open-in-system-browser** bridge (by @gadfly3173)

🐛 Fixes
- Stop **queued chat messages from being silently dropped between turns**: dequeue+execute is now atomic, the queue is cleared on session transitions, and a plain interrupt keeps it (by @gadfly3173)
- Preserve **streaming thinking/text block boundaries** across lagging backend snapshots (by @gadfly3173)
- Make **session titles work behind relays that route by session**, and keep background task-notification results out of foreground turns (by @R-Tsubasa)
- Detect **session-file changes without relying on directory mtime**, rebuild the history index to strip `<recommended_plugins>` injection from Codex session titles (by @gadfly3173, @hebulin)
- Render **unlabeled code blocks as plain text** instead of highlight.js auto-detection guesses, and render edit-card code in the code font (by @gadfly3173)
- Treat the **read-tool offset as a 1-based starting line**, and preserve large images for provider aliases (by @gadfly3173)
- Fix **consecutive image-only sends** and quote/copy buttons overlapping message text (by @achieved1027)
- Disable thinking on the Claude ask paths (commit message, prompt enhancer) for reasoning models, with 2048-token headroom (by @kangtsang, @zeng.gang)
- Keep a saved **Codex auto mode across provider switches** — a normalization-order bug silently demoted it to Default (found and fixed during release review)

中文：

✨ 新功能
- 新增 **ZCode CLI 作为 AI Provider**：持久化 `zcode app-server` JSON-RPC 运行时，支持流式 thinking 增量、合并的工具调用卡片、回合中途切换权限模式、推理强度映射、会话历史读取/删除，并自动复用 ZCode 桌面客户端的凭证——插件内无需填写 API Key（by @zhukunpenglinyutong）
- 新增 **MiniMax Code（mcode）作为 AI Provider**：通过无头 `minimax exec` 流式对话，支持会话续接、图片附件、完整会话历史读取与安全删除、从 `~/.minimax/config.yaml` 读取的模型选择器，以及用量统计中的 MiniMax Coding Plan 额度查询（by @whyz23901、@zhukunpenglinyutong）
- 新增 Claude 与 Codex 的原生 **「Auto」权限模式**：由 Provider 侧审查器先行裁决，只有升级请求才会弹出批准对话框；Codex 将其映射为受护栏约束的 workspace-write 沙箱 + 按需批准（要求 codex-sdk ≥ 0.146.0），无头 CLI Provider 会安全降级为 Default（by @gadfly3173、@zhukunpenglinyutong）
- 代码审查结果新增 **专用 Findings 卡片**：结论、分类、可点击跳转到 IDE 的文件:行号链接、可折叠详情，全部 10 种语言本地化（by @gadfly3173）
- 新增 **可插拔的中继用量查询 vendor**：根据 `ANTHROPIC_BASE_URL` 匹配 Kimi For Coding、MiniMax Coding Plan 与 z.ai / bigmodel.cn，凭证仅走 TLS 传输，缓存带哈希且有界（by @Mrlihao）
- 启用 **Codex 宠物设置页**，并补齐 Petdex 排序标签翻译（by @GGMGG）

🔧 优化
- **拆分 webview 最大的一批组件**（App.tsx、ChatInputBox、MessageItem、ProviderDialog、各设置板块、仪表盘组件）为聚焦的模块与 Hook，行为保持不变；1562 个测试全绿（by @zhukunpenglinyutong）
- 支持 **dsh ≥ 0.1.5 主机**：可观测的现代线协议方言、浏览器会话 Cookie 认证、双向 mux 流、失败即报错绝不降级为无认证旧协议的协商策略，以及防 DoS 的有界帧（by @WongSilver、@zhukunpenglinyutong）
- **webview 启动工作移出 EDT**：Node 探测、环境检查与 HTML 加载/转换改在受初始化代际守卫的线程池执行，打开工具窗口不再卡 IDE（by @gadfly3173）
- **权限、提问与计划批准弹窗在 webview 刷新后可恢复**：每个请求独立 dialogToken、草稿持久化、绝对截止时间、带确认的有序重放——过期的旧决策无法再解决已被取代的请求或写入权限记忆（by @gadfly3173）
- **Provider 运行时生命周期清理**：离开会话即关闭 Claude / Grok / ZCode 守护进程，空闲 60 秒的运行时被回收，ai-bridge 守护进程完全空闲 3 分钟后自行退出（by @zty-f、@zhukunpenglinyutong）
- 统一 **权限模式归一化**（旧值 `autoEdit` → `acceptEdits`），并按运行时串行化模式切换（by @zhukunpenglinyutong）
- 新增 Codex 桥接看门狗（10 分钟无输出、2 小时上限）与带协议白名单的 **系统浏览器打开** 桥接（by @gadfly3173）

🐛 修复
- 修复 **回合之间排队的聊天消息被静默丢弃**：出队与执行改为原子操作，会话切换时清空队列，普通打断保留队列（by @gadfly3173）
- 修复后端快照滞后时 **流式 thinking/文本块边界被吞** 的问题（by @gadfly3173）
- 修复 **按会话路由的中继下会话标题不生效**，后台任务通知结果不再混入前台回合（by @R-Tsubasa）
- **会话文件变更检测不再依赖目录 mtime**；重建历史索引以清除 Codex 会话标题中的 `<recommended_plugins>` 注入（by @gadfly3173、@hebulin）
- **未标注语言的代码块按纯文本渲染**，不再交给 highlight.js 自动猜测；编辑卡片中的代码改用代码字体（by @gadfly3173）
- **read 工具的 offset 按 1 起始行号处理**；Provider 别名下的大图不再被压缩（by @gadfly3173）
- 修复 **纯图片连续发送报错** 与引用复制按钮遮挡消息文字（by @achieved1027）
- 推理模型下 Claude 询问路径（提交信息、提示词增强）**关闭 thinking**，预留 2048 token 余量（by @kangtsang、@zeng.gang）
- 修复已保存的 **Codex auto 模式在切换 Provider 后被静默降级** 的问题（归一化顺序错误，发布审查中发现并修复）

---

##### **2026年9月6日（v0.5.5-fix1）**

English:

🔧 Improvements
- Update the **Claude model lineup**: add `claude-fable-5-1` (Fable 5.1, Mythos-class) as the new top entry with 200K / 1M context handling, xhigh / max reasoning-effort support, fable-family model mapping, localized labels across all 10 languages, and $10/$50 usage pricing; Fable 5 stays available as the previous Fable generation (by @zkpaiminmin)
- Add **GPT-6 Astra** (`gpt-6-astra`) to the Codex model list above GPT-5.6 Sol, with 1.05M context, max reasoning-effort support, and $10/$50 usage pricing (by @zkpaiminmin)
- Remove the retired **Opus 4.8** entry; saved `claude-opus-4-8` / `claude-opus-4-6` sessions now migrate to `claude-opus-5` (by @zkpaiminmin)

中文：

🔧 优化
- 更新 **Claude 模型清单**：新增 `claude-fable-5-1`（Fable 5.1，Mythos 级）为新的首位模型，支持 200K / 1M 上下文、xhigh / max 推理强度、fable 家族模型映射与全部 10 种语言本地化标签，并添加 $10/$50 用量计价；Fable 5 保留为前代 Fable 模型入口（by @zkpaiminmin）
- Codex 模型列表在 GPT-5.6 Sol 之上新增 **GPT-6 Astra**（`gpt-6-astra`），支持 1.05M 上下文、max 推理强度与 $10/$50 用量计价（by @zkpaiminmin）
- 移除已下线的 **Opus 4.8** 入口；已保存的 `claude-opus-4-8` / `claude-opus-4-6` 会话现在迁移到 `claude-opus-5`（by @zkpaiminmin）

---

##### **2026年9月1日（v0.5.5）**

English:

✨ Features
- Add an **open-source banner with a Star button** to the changelog dialog — clicking Star opens the GitHub repository directly in the system browser (by @zhukunpenglinyutong)
- Allow **hiding CLI providers from the provider switcher**: an eye toggle on each card in Settings → Providers → CLI removes the provider from the switcher dropdown (a hidden active provider keeps working), and the provider dropdown gains a **CLI Settings** footer entry that deep-links into that page (by @zhukunpenglinyutong)
- Rework the **settings community section** into a social-links row (GitHub / X / Zhihu / Xiaohongshu / Douyin with QR popover / YouTube) plus docs and version-history entries; every external link goes through the system browser instead of dead `target=_blank` anchors in JCEF (by @zhukunpenglinyutong)
- Rebrand the Marketplace listing and READMEs to **"CC GUI (Claude, Codex and More)"** with the full multi-CLI list (Grok / Kimi / OpenCode / PI / OMP / DeepSeek Harness) and expanded keywords (by @zhukunpenglinyutong)

🔧 Improvements
- Flatten the **model list directly into the model-config popover**: effort / 1M-context rows sit above an inline model list, so picking a model no longer requires crossing a nested fly-out (by @zhukunpenglinyutong)
- The chat header **Star button now opens the GitHub repo in the browser** directly instead of copying the link to the clipboard (by @zhukunpenglinyutong)
- Polish the **provider switcher**: hairline separators between rows and a compact active-dot indicator replacing the check icon (by @zhukunpenglinyutong)

🐛 Fixes
- **Serialize every webview event through an ordered queue** (`WebviewEventQueue`): streaming snapshots, callbacks, and ad-hoc JS now share one ordered channel, the coalescer builds deep transport snapshots off the EDT, and stream-end delivery is generation-guarded with a 5s fallback — out-of-order events, stale snapshots freezing `tool_use` blocks, and lost stream-end signals are fixed (by @gadfly3173, @zhukunpenglinyutong)
- Fix **`@file#L1` line references sent to pi/omp**: references are rewritten to `@file (lines N[-M])` so the mention still resolves and line info survives as prose, and a prompt starting with `@` is no longer misparsed as a CLI file argument (by @Sojiroh, @zhukunpenglinyutong)
- Resolve CLIs installed under **Node version managers** (nvm / fnm / mise / asdf / volta / nvmd / hermes), **bun / yarn / pnpm global bins**, and the **OMP Windows native installer** (`%LOCALAPPDATA%\omp`), with an allowlisted login-shell fallback as the last resort — GUI-launched IDEs with a sparse PATH now find these CLIs (by @zhukunpenglinyutong)
- Keep **OMP model roles (smol / slow / plan …) out of the model dropdown** — they live in the mode selector, and an active role is no longer clobbered back to the default when the model catalog arrives (by @zhukunpenglinyutong)
- Hide the **runtime-provider menu entry for beta CLI providers** (grok / kimi / opencode / pi / omp / dsh); only Claude and Codex support runtime provider switching (by @zhukunpenglinyutong)
- Truncate **long file paths in tool blocks from the start** with an ellipsis prefix, keeping whole trailing segments readable (by @zhukunpenglinyutong)
- Show the **inline copy button on user messages only on hover** (still always visible on touch devices), and emit each `[SESSION_ID]` exactly once across stream retries (by @zhukunpenglinyutong)

中文：

✨ 新功能
- 版本记录弹窗新增 **开源横幅与 Star 按钮**：点击 Star 直接在系统浏览器中打开 GitHub 仓库（by @zhukunpenglinyutong）
- 支持 **在 Provider 切换器中隐藏 CLI Provider**：设置 → 供应商 → CLI 管理页中每张卡片新增眼睛开关，可将对应 Provider 从切换器下拉中移除（已激活的隐藏 Provider 仍可正常使用）；Provider 下拉底部新增 **CLI 设置** 入口，一键跳转到该页面（by @zhukunpenglinyutong）
- 重做 **设置页社区板块**：改为社交链接行（GitHub / X / 知乎 / 小红书 / 抖音（含二维码浮层）/ YouTube）+ 文档与版本记录入口；所有外部链接统一走系统浏览器打开，避免 JCEF 中 `target=_blank` 点击无响应（by @zhukunpenglinyutong）
- Marketplace 列表与 README 品牌升级为 **「CC GUI（Claude, Codex and More）」**，列出全部多 CLI 支持（Grok / Kimi / OpenCode / PI / OMP / DeepSeek Harness）并扩充搜索关键词（by @zhukunpenglinyutong）

🔧 优化
- **模型列表平铺进模型配置弹层**：推理强度 / 1M 上下文行位于内联模型列表上方，选模型不再需要穿越嵌套飞出菜单（by @zhukunpenglinyutong）
- 聊天头部 **Star 按钮改为直接在浏览器打开 GitHub 仓库**，不再只是复制链接到剪贴板（by @zhukunpenglinyutong）
- 打磨 **Provider 切换器**：行间细分隔线，激活态改用紧凑圆点替代对勾图标（by @zhukunpenglinyutong）

🐛 修复
- **所有 webview 事件统一经由有序队列（`WebviewEventQueue`）下发**：流式快照、回调与临时 JS 共用同一条有序通道；合并器在 EDT 之外构建深拷贝传输快照；流结束信号改用代际（generation）守卫并带 5 秒兜底——修复事件乱序、旧快照冻结 `tool_use` 块、流结束信号丢失等问题（by @gadfly3173、@zhukunpenglinyutong）
- 修复发送给 pi/omp 的 **`@文件#L行号` 引用**：重写为 `@文件 (lines N[-M])` 使 mention 仍可解析、行号信息以文本保留；以 `@` 开头的 prompt 不再被 CLI 误当作文件参数（by @Sojiroh、@zhukunpenglinyutong）
- 支持解析安装在 **Node 版本管理器**（nvm / fnm / mise / asdf / volta / nvmd / hermes）、**bun / yarn / pnpm 全局 bin 目录** 以及 **OMP Windows 原生安装器**（`%LOCALAPPDATA%\omp`）下的 CLI，并以白名单登录 shell 兜底——从图形界面启动、PATH 稀疏的 IDE 现在也能找到这些 CLI（by @zhukunpenglinyutong）
- **OMP 模型角色（smol / slow / plan …）不再出现在模型下拉中**——它们归属模式选择器；模型目录到达时，已选中的角色不再被错误重置为默认模型（by @zhukunpenglinyutong）
- 对 Beta CLI Provider（grok / kimi / opencode / pi / omp / dsh）**隐藏「切换运行时供应商」菜单项**——仅 Claude 与 Codex 支持运行时供应商切换（by @zhukunpenglinyutong）
- 工具块中的 **超长文件路径改为从开头截断** 并加省略号前缀，保留完整尾部路径段可读（by @zhukunpenglinyutong）
- 用户消息的 **内联复制按钮改为仅悬停时显示**（触屏设备保持常显）；流重试时每个 `[SESSION_ID]` 只发一次（by @zhukunpenglinyutong）

---

##### **2026年8月26日（v0.5.4）**

English:

✨ Features
- Add the **OMP (Oh My Pi) CLI Provider**: a Pi-compatible headless agent (`omp` / `@oh-my-pi/pi-coding-agent`) with `--resume` multi-turn sessions, `omp models --json` catalogs, title-first history under `~/.omp/agent/sessions`, and a mode dropdown driven by the user's `modelRoles` (by @Sojiroh)
- Add a **Claude plan-usage bar** in the input tool cluster, colored by spend pace vs. the 5h / 7d window budget, with a worst-window warning dot; **z.ai / GLM** backends fill the same bar from the monitor quota endpoint (plan tier, stale-cache hint) instead of SDK `rate_limit_event` (by @toxeh, @zhukunpenglinyutong)
- Add **DSH agent preset switching** in the chat toolbar: built-in and user-installed presets persist per tab, apply to spawned DSH hosts, and reload owned hosts when the preset changes (by @yibeiqingke, @zhukunpenglinyutong)
- Nest **model / effort / speed / 1M context** into a compact model-config dropdown with in-viewport fly-outs, so the input toolbar stays readable in narrow plugin widths (by @zhukunpenglinyutong)
- Expand **Codex Pet**: configurable random action mappings, safe local pet deletion, and a redesigned settings workspace with responsive preview / operations panels (by @GGMGG)

🔧 Improvements
- Finish the **Grok persistent ACP runtime**: route Grok through `GrokSDKBridge` instead of a per-request CLI process, keep one ACP daemon across turns, convert snapshot chunks into true deltas (no duplicated / resurrected text), and persist `grok.env` into the daemon (by @toxeh)
- Switch Claude settings startup sync to **repair-only fill-in-the-blanks**: missing provider-managed fields are added, existing user values (including per-env keys) are never overwritten, and incomplete / exempt providers are skipped (by @HardBrick21, @zhukunpenglinyutong)
- Polish the **DSH settings card** (CLI install + local host as one product) and open docs / MCP help links through the system browser instead of dead `target=_blank` anchors in JCEF (by @zhukunpenglinyutong)
- Restore **Codex 0.148+ rollout history** by indexing sessions whose user prompt is a `response_item`, and keep provider `auth.json` inline (with a backup of unmanaged auth before the first post-upgrade overwrite) (by @zhukunpenglinyutong, @GGMGG)

🐛 Fixes
- Offload **Node.js auto-detection / verification off the EDT** so hung `which` probes in VMs no longer freeze the IDE on chat-window open (by @mbehensky, @zhukunpenglinyutong)
- Make **Codex provider activation atomic** and keep MCP / Skills authorization in sync with the enabled managed provider, so upgrades no longer drop credentials or reject `~/.codex` access (by @GGMGG)
- Restore **Codex subagent lifecycle and plan rendering**: keep spawn identity / sidechain status across reloads, isolate `update_plan` to the current turn, hide opaque spawn prompts, and ignore late status responses from other sessions (by @GGMGG)
- Isolate **model labels and icons by provider** so third-party catalogs whose ids collide with `claude-*` slots no longer inherit Claude mappings (by @toxeh)
- Keep the **DSH configured model** in the picker when the runtime catalog omits that route, and spawn `--dump-config` through the Windows-safe CLI shim (by @yibeiqingke, @zhukunpenglinyutong)
- Clear **model-routing env vars** (`ANTHROPIC_MODEL` / `ANTHROPIC_DEFAULT_*`) in the settings override so `~/.claude/settings.json` can no longer pin every family to one model (by @hebulin, closes #1509)
- Fix **`@file` references with spaces in the filename** on both the input and the rendered message, and preserve ordinary text between consecutive project-tree file chips (by @Cyber0xFE, @elexiang, @zhukunpenglinyutong, closes #1726)
- Preserve **existing input content** when inserting an IDE selection / snippet while a stale webview selection is still non-collapsed (by @hebulin, closes #1700)
- Stop **MCP stdio container leaks** by closing stdin (EOF) before signalling, and expand `${VAR}` placeholders in `.mcp.json` env from Claude settings files (by @hebulin, closes #1721, #1722)
- Preserve **Claude thinking-block boundaries** during streaming so independent thoughts are no longer concatenated (or duplicated) across assistant messages (by @gadfly3173)
- Signal daemon **ready before SDK preload** so Java startup / heartbeats are no longer blocked on the Claude Agent SDK import (by @hebulin)
- Migrate the retired **Commit AI / Prompt Enhancer** default `claude-sonnet-4-6` to `claude-sonnet-5` on read (by @hebulin, closes #1693)
- Delay **model-config submenu hover** so fly-outs stay reachable when the pointer crosses rows above them (by @zhukunpenglinyutong)

中文：

✨ 新功能
- 新增 **OMP（Oh My Pi）CLI Provider**：兼容 Pi 的无头 Agent（`omp` / `@oh-my-pi/pi-coding-agent`），支持 `--resume` 多轮会话、`omp models --json` 模型目录、`~/.omp/agent/sessions` 下 title-first 历史，以及由用户 `modelRoles` 驱动的模式选择器（by @Sojiroh）
- 输入栏工具区新增 **Claude 套餐用量条**：按 5h / 7d 窗口的消耗节奏着色，并用最差窗口圆点提示风险；**z.ai / GLM** 后端改为从 monitor 配额接口填充同一条用量条（展示套餐档位、过期缓存提示），而不再依赖 SDK `rate_limit_event`（by @toxeh、@zhukunpenglinyutong）
- 聊天工具栏新增 **DSH Agent Preset 切换**：内置与用户安装的 preset 按 Tab 持久化，会应用到新拉起的 DSH host，并在 preset 变更时重载由插件托管的 host（by @yibeiqingke、@zhukunpenglinyutong）
- 将 **模型 / 推理强度 / 速度 / 1M 上下文** 收进紧凑的模型配置下拉，子菜单限制在插件视口内弹出，窄宽度下输入工具栏仍可读（by @zhukunpenglinyutong）
- 扩展 **Codex Pet**：可配置随机动作映射、安全删除本地宠物，并重做设置页的预览 / 操作面板（by @GGMGG）

🔧 优化
- 完成 **Grok 持久化 ACP runtime**：Grok 改为走 `GrokSDKBridge` 而非每次请求拉起 CLI，跨轮次复用同一个 ACP daemon，把快照式 chunk 转成真 delta（避免重复 / 复活文本），并把 `grok.env` 注入 daemon（by @toxeh）
- Claude 设置启动同步改为 **只补缺失字段**：仅填充缺失的供应商管理字段，永不覆盖用户已有值（含 env 里的单个键）；不完整或豁免的供应商会跳过（by @HardBrick21、@zhukunpenglinyutong）
- 打磨 **DSH 设置卡片**（CLI 安装与本地 host 合并为一张产品卡），文档 / MCP 帮助链接改为通过系统浏览器打开，避免 JCEF 中 `target=_blank` 点击无响应（by @zhukunpenglinyutong）
- 恢复 **Codex 0.148+ rollout 历史**：索引 user prompt 为 `response_item` 的会话；provider `auth.json` 继续内联保存，并在升级后首次覆盖非托管 auth 前先备份（by @zhukunpenglinyutong、@GGMGG）

🐛 修复
- 将 **Node.js 自动检测 / 校验移出 EDT**，虚拟机里卡住的 `which` 探测不再在打开聊天窗口时冻住整个 IDE（by @mbehensky、@zhukunpenglinyutong）
- **Codex 供应商激活改为原子操作**，MCP / Skills 授权与已启用的托管供应商保持同步，升级不再丢失凭证或拒绝访问 `~/.codex`（by @GGMGG）
- 修复 **Codex 子代理生命周期与计划渲染**：重载后保留 spawn 身份与侧链状态，将 `update_plan` 隔离到当前轮，隐藏不透明的 spawn prompt，并忽略来自其他会话的迟到状态响应（by @GGMGG）
- **按 provider 隔离模型标签与图标**，第三方目录里与 `claude-*` 槽位撞 id 的条目不再套用 Claude 映射（by @toxeh）
- 运行时目录未包含该路由时，**DSH 模型选择器仍保留已配置模型**；Windows 上通过安全 CLI shim 拉起 `--dump-config`（by @yibeiqingke、@zhukunpenglinyutong）
- 在 settings override 中清空 **模型路由环境变量**（`ANTHROPIC_MODEL` / `ANTHROPIC_DEFAULT_*`），避免 `~/.claude/settings.json` 把所有模型族钉到同一个模型（by @hebulin，关闭 #1509）
- 修复 **文件名含空格的 `@file` 引用** 在输入框与消息展示两侧被截断的问题，并保留连续项目树文件 chip 之间的普通文本（by @Cyber0xFE、@elexiang、@zhukunpenglinyutong，关闭 #1726）
- 在 webview 仍残留未折叠选区时插入 IDE 选区 / 片段，**不再删掉输入框已有内容**（by @hebulin，关闭 #1700）
- 先关闭 stdin（EOF）再发信号，避免 **MCP stdio 容器泄漏**；并从 Claude settings 文件展开 `.mcp.json` env 中的 `${VAR}` 占位符（by @hebulin，关闭 #1721、#1722）
- 流式输出中保留 **Claude thinking 块边界**，独立思考内容不再被拼在一起或重复追加（by @gadfly3173）
- Daemon 在 SDK 预加载前先发 **ready**，Java 启动 / 心跳不再被 Claude Agent SDK 导入阻塞（by @hebulin）
- 读取时把已退役的 **Commit AI / Prompt Enhancer** 默认模型 `claude-sonnet-4-6` 迁移为 `claude-sonnet-5`（by @hebulin，关闭 #1693）
- 延迟 **模型配置子菜单的 hover 切换**，指针划过上方行时飞出菜单仍可到达（by @zhukunpenglinyutong）

---

##### **2026年8月21日（v0.5.3）**

English:

✨ Features
- Add **DeepSeek Harness (DSH) CLI Provider**: connect the DSH daemon through a WebSocket bridge with streaming text / thinking, tool calls and results, approval and question handling, model discovery, persistent multi-turn sessions, history list / load / delete, and provider-aware session routing (by @zhukunpenglinyutong)
- Add **DSH settings and provider UI**: configure the DSH host and binary, start / stop the daemon, inspect status, select DSH models, and use DSH from the chat and history views with localized UI (by @zhukunpenglinyutong)

🔧 Improvements
- Improve **DSH bridge reliability and lifecycle management**: drain subprocess stderr, validate and atomically persist host settings, guard lifecycle re-entry, release finished-turn resources promptly, and return best-effort responses when approval or question forwarding fails (by @zhukunpenglinyutong)
- Add **compact transcript restoration**: reopening a compacted conversation restores the full pre-compaction history instead of only the compact summary (by @Gadfly)
- Improve **OpenCode model loading on Windows**: recover from empty model lists, use a private temporary directory for redirects, and avoid inlining file contents into model requests (by @zhukunpenglinyutong)
- Restore the **Star History chart** and add the official documentation entry, with dashboard popovers rendered correctly in IDE themes (by @FaintFlower, @zhukunpenglinyutong)

🐛 Fixes
- Fix **multi-tab webview rendering** so open tabs keep their content and render updates independently (by @Gadfly)
- Fix **Codex approval policy compatibility**: stop passing the retired `approval_policy=untrusted` value to the Codex CLI (by @hebulin)
- Fix **DSH protocol and process edge cases**: reject malformed fragmented WebSocket messages, cap aggregate frame sizes, guard against PID reuse, clear stale timers, handle foreign-turn idle backstops, and include useful stderr tails in failures (by @zhukunpenglinyutong)
- Fix **conversation event attribution and history backfilling**: keep sidechain rows out of parent links, preserve parent conversation chains, and ensure turn results are not stranded when an event is skipped (by @zhukunpenglinyutong)
- Harden **Grok permission and edit reporting** on error paths by requiring exact permission methods, sequence-safe ledger keys, and evidence-backed edit results (by @zhukunpenglinyutong)

中文：

✨ 新功能
- 新增 **DeepSeek Harness（DSH）CLI Provider**：通过 WebSocket bridge 连接 DSH daemon，支持流式文本 / 思考、工具调用与结果、权限与提问处理、模型发现、持久化多轮会话，以及按 provider 路由的会话历史（列表 / 加载 / 删除）（by @zhukunpenglinyutong）
- 新增 **DSH 设置与 Provider 界面**：可配置 DSH host 与 binary、启动 / 停止 daemon、查看状态、选择 DSH 模型，并在聊天与历史视图中使用 DSH；界面文案支持多语言（by @zhukunpenglinyutong）

🔧 优化
- 加固 **DSH bridge 可靠性与生命周期管理**：排空子进程 stderr、校验并原子化保存 host 设置、防止生命周期重复进入、及时释放已完成轮次资源；权限或提问转发失败时也会尽力返回响应，避免 host 长时间等待（by @zhukunpenglinyutong）
- 新增 **紧凑会话记录恢复**：重新打开被压缩的对话时恢复压缩前的完整历史，而不再只显示压缩摘要（by @Gadfly）
- 改进 **Windows 上的 OpenCode 模型加载**：修复模型列表为空时的恢复逻辑，重定向使用私有临时目录，并避免将文件内容直接内联到模型请求中（by @zhukunpenglinyutong）
- 恢复 **Star History 图表**并新增官方文档入口，同时修复 dashboard 弹出层在 IDE 主题下的显示（by @FaintFlower、@zhukunpenglinyutong）

🐛 修复
- 修复 **多 Tab webview 渲染**：打开的 Tab 能保留各自内容，并彼此独立接收渲染更新（by @Gadfly）
- 修复 **Codex 权限策略兼容性**：不再向 Codex CLI 传递已废弃的 `approval_policy=untrusted` 值（by @hebulin）
- 修复 **DSH 协议与进程边界问题**：拒绝格式错误的分片 WebSocket 消息、限制聚合帧大小、防止 PID 复用误判、清理过期定时器、为外部轮次增加空闲兜底，并在失败信息中携带有用的 stderr 尾部内容（by @zhukunpenglinyutong）
- 修复 **会话事件归属与历史回填**：侧链记录不再错误建立父消息关联，父会话链保持完整；事件被跳过时，轮次结果也不会遗失（by @zhukunpenglinyutong）
- 加固 **Grok 权限与编辑结果上报**：错误路径仅接受精确的权限方法，权限 ledger 使用序列安全的 key，编辑成功状态必须有实际证据支持（by @zhukunpenglinyutong）

---

##### **2026年8月12日（v0.5.2）**

English:

✨ Features
- Show the **subagent's original prompt** in its process details: the Agent group / task execution blocks pass the tool_use input prompt into the details view, rendered as a dedicated section above the thought section, with translations for all 10 UI languages (by @gadfly3173)

🔧 Improvements
- Update the **contribution branch model**: community PRs now target the current `feature/vX.Y.Z` version branch instead of `main` / `develop`, and README contributor credits switch to the auto-updating contrib.rocks wall (by @zhukunpenglinyutong)

🐛 Fixes
- Fix **streaming frame starvation in dense turns**: StreamMessageCoalescer no longer drops an in-flight frame just because newer data is queued — ordering is enforced against the last pushed sequence (and reset together with the stream state), so tool_use / tool_result blocks reach the webview during the stream instead of only at the stream-end flush; message content / raw snapshots are now volatile to close the cross-thread reassignment race (by @gadfly3173)
- Fix **Claude async subagent report delivery (dual carrier)**: `<task-notification>` XML is now recognized both as a plain user message and as a queued_command attachment, live and on history reload — history reshapes attachment rows into user messages so the subagent card receives the final report instead of staying stuck on the launch ack text (by @gadfly3173)
- Fix **subagent thought section content**: the process model collects assistant thinking blocks (the agent's actual reasoning) instead of text blocks, so the terminal report no longer duplicates between the thought and result sections (by @gadfly3173)
- Fix **JCEF OSR IME composition for CJK input methods**: a repaired input-method listener forwards the real caret position to Blink (Bopomofo / Pinyin candidate picking), terminates the composition when the IME aborts mid-composition, and falls back to the platform adapter when the browser is unavailable; can be disabled with `-Dccg.disable.osr.ime.fix=true` (by @OmarHung)
- Fix **chat input stuck in composing state**: a non-composition input event while the composing flag is still set proves JCEF dropped compositionEnd (e.g. input source switched mid-composition) and resets the state; tag rendering is now composition-safe (never scheduled during composition, re-checked when the debounced callback runs), and zero-width IME residue no longer blocks the `/` and `#` trigger menus (by @OmarHung, @jianhong-li, refs #1650)
- Fix **`@` file tag rebuilds erasing existing chips**: only an actually renderable reference in raw text authorizes a DOM rebuild — existing file / quote chips and unrelated raw `@` text (e.g. `@GetMapping`) no longer trigger one (by @jianhong-li, closes #1650)
- Fix **AskUserQuestion / permission dialogs lost on watcher restart**: the Java permission watcher now only purges session IPC files older than 2 hours on start so fresh in-flight requests survive, ask / plan response files are included in cleanup, and the daemon's stable session routing key is pinned by a regression test (by @zhukunpenglinyutong)
- Fix **Codex skill toggle stuck spinning**: the toggle result echoes the requested skill name so the frontend can clear its in-progress flag (by @hebulin, closes #1438)

中文：

✨ 新功能
- 子代理进程详情新增 **原始 prompt 展示**：Agent 分组 / 任务执行块把 tool_use 输入中的 prompt 传入详情视图，在「思考」区块上方以独立区块展示，并补齐全部 10 种界面语言的翻译（by @gadfly3173）

🔧 优化
- 更新 **贡献分支模型**：社区 PR 改为合入当前 `feature/vX.Y.Z` 版本分支（而非 `main` / `develop`）；README 贡献者名单切换为自动更新的 contrib.rocks 墙（by @zhukunpenglinyutong）

🐛 修复
- 修复 **密集流式输出时的帧饥饿**：StreamMessageCoalescer 不再仅因已有更新数据排队就丢弃在途帧——顺序改为以「最后已推送序号」为准（并随流状态一起重置），tool_use / tool_result 块在流式过程中即可到达 webview，不再只等流末冲刷；消息 content / raw 快照改为 volatile，消除跨线程重赋值竞态（by @gadfly3173）
- 修复 **Claude 异步子代理报告投递（双载体）**：`<task-notification>` XML 现在同时识别普通 user 消息与 queued_command attachment 两种载体（实时 + 历史加载），历史加载会把 attachment 行改写为 user 消息，子代理卡片可收到最终报告，不再停在启动确认文本（by @gadfly3173）
- 修复 **子代理「思考」区块内容**：进程模型改为收集 assistant thinking 块（真实推理过程）而非 text 块，最终报告不再在「思考」与「结果」两个区块重复出现（by @gadfly3173）
- 修复 **JCEF OSR 中文输入法组合态**：修复后的输入法监听器会把真实光标位置转发给 Blink（注音 / 拼音选字）、在 IME 中途取消时正确结束组合态，并在无法解析 browser 时回退平台适配器；可用 `-Dccg.disable.osr.ime.fix=true` 关闭（by @OmarHung）
- 修复 **输入框卡在组合态**：组合标记仍存在时收到非组合类输入事件，即证明 JCEF 丢失了 compositionEnd（如输入法中途切换），此时自动重置状态；标签渲染改为组合态安全（组合中不调度、防抖回调执行前二次检查）；零宽 IME 残留字符不再阻挡 `/` 与 `#` 触发菜单（by @OmarHung、@jianhong-li，关联 #1650）
- 修复 **`@` 文件标签重建误删已有 chip**：只有原始文本中确实存在可渲染引用时才允许 DOM 重建——已渲染的 file / quote chip 和无关的 `@` 文本（如 `@GetMapping`）不再触发重建（by @jianhong-li，关闭 #1650）
- 修复 **watcher 重启丢失 AskUserQuestion / 权限弹窗**：Java 权限 watcher 启动时只清理 2 小时前的会话 IPC 文件，刚写入的在途请求得以保留；清理范围补全 ask / plan 响应文件；守护进程的稳定会话路由键由回归测试锁定（by @zhukunpenglinyutong）
- 修复 **Codex skill 开关一直转圈**：开关结果回显请求的 skill 名称，前端可据此清除进行中状态（by @hebulin，关闭 #1438）

---

##### **2026年8月11日（v0.5.1）**

English:

✨ Features
- Add **session history for PI / OpenCode / Kimi**: list, open, and delete on-disk CLI sessions the same way Claude / Codex / Grok already do, with provider-specific readers (PI JSONL, OpenCode storage, Kimi `state.json` + `wire.jsonl`, including legacy Kimi paths) and reconstructed chat (text, thinking, tool calls / results) (by @zhukunpenglinyutong)
- Add **OpenCode 1.x SQLite history**: prefer `opencode.db` for list / load / delete while still merging the legacy JSON storage tree so unmigrated installs stay visible (by @zhukunpenglinyutong)
- Add **history model / agent restore and multi-provider export**: reopening a history row restores the session model (and agent when known); export routes through Claude / Codex / Grok / OpenCode / Kimi / Pi readers and records the row provider (by @zhukunpenglinyutong)
- Add **Grok dynamic model discovery via `listModels`**: the Grok model picker loads the live CLI catalog instead of a static built-in list (by @toxeh)
- Add **conversation quote-into-input**: quote selected assistant / user text into the chat bar as removable inline chips via a message button, context menu, or `Ctrl/Cmd+Shift+Q`, then expand chips back to Markdown blockquotes on send (by @Merzley)
- Expand **Prompt Enhancer and Commit AI to Grok / Kimi / OpenCode / Pi**: session-less one-shot `cli-ask` runs the same CLI set as chat; Auto mode prefers the current chat provider, and settings / model panels cover all six engines (by @zhukunpenglinyutong)
- Add **CLI image attachments** for Grok / Kimi / OpenCode / Pi chat sends (materialized files, ACP image blocks, path injection / `-f` flags as needed), including a Grok image-only fallback text block (by @zhukunpenglinyutong)
- Add the **`/mcp` built-in slash command** to Claude suggestion list so MCP server status and remote OAuth entry work from the plugin (by @hebulin, closes #1521)
- Surface **prompt-enhancer usage meta** (mode · CLI · model) while enhancement runs, with a shortcut into Prompt Enhancer settings (by @zhukunpenglinyutong)
- Add **model pin / provider grouping** in the model selector: pin favorites per provider, group large vendor-prefixed catalogs, lower the search threshold, and keep the search row sticky (by @zhukunpenglinyutong)

🔧 Improvements
- Stabilize **CLI model UI across navigation**: cache CLI model catalogs when leaving chat for history / settings, keep showing the selected model id while catalogs load, and use proximity-based toolbar compact mode for all CLI providers (by @zhukunpenglinyutong)
- Soften the **toolbar selector compact threshold** from 20px to 10px so model / mode / provider labels stay expanded longer before collapsing to icon-only (by @zhukunpenglinyutong)
- Prefer the **chat-selected model in prompt-enhancer Auto mode** when the provider matches, and extract nested OpenCode 1.x CLI error payloads so failures show the real message (by @zhukunpenglinyutong)
- Offload **Commit AI generation off the EDT**: snapshot selected Changes on the UI thread, then run git4idea diff / repo lookup / AI setup on a pooled thread (by @zhukunpenglinyutong)
- Harden **session-less CLI asks and model parsing**: Grok one-shot asks use deny-all permissions (no tools from third-party prompt text), drop model ids that look like CLI flags, expand Grok sentinel normalization (`default` / `auto` / … → `grok-4.5`), scope TOML default model lookup to `[models]`, clean up temp image paths after Kimi / OpenCode sends, and place OpenCode prompts before `-f` (by @zhukunpenglinyutong, @toxeh)
- Share a **HistoryPathMatcher** across CLI history readers (`/tmp` vs `/private/tmp`, parent / child cwd, case-insensitive Windows paths) so sessions under subfolders are listed reliably (by @zhukunpenglinyutong)

🐛 Fixes
- Fix **daemon idle probes after system resume**: generation-scoped lifecycle, wall-time suspend detection, and heartbeat-version-bound probes prevent coordinated restart storms and late death decisions against replacement processes (by @jianhong-li, refs #1601)
- Fix **IDE theme repaint for every open session**: ThemeConfigService keeps a set of registered callbacks so all open chat windows repaint instead of only the last one (by @hebulin, closes #1586)
- Fix **completion sound / success toast on manual Stop** for Claude and Codex — interrupted turns no longer play the finished-task cue (by @hebulin, closes #1597)
- Fix **Claude async subagent report delivery**: recover `<task-notification>` user messages as task events (live + history), keep launch-ack agents running until a terminal event, and keep StatusPanel scoped to the full conversation while any async agent is alive (by @gadfly3173)
- Fix **`@` file search ranking and dropdown flicker**: IDE-style fuzzy scoring (name / relative path only), requestId correlation, optimistic local re-filter, and a dropdown that keeps prior items while loading (by @zhukunpenglinyutong)
- Fix **Codex model picker dropping built-ins**: always merge plugin custom models + dynamic catalog + built-in `CODEX_MODELS` so Sol / Terra / Luna / 5.x stay selectable when a custom provider returns only a single default (by @zhukunpenglinyutong)
- Fix **Grok default / sentinel model ids** normalizing to `grok-4.5` (not remapping to a bare `grok`), including saved-state migration for `default` / `(default)` / case variants (by @toxeh, @zhukunpenglinyutong)
- Fix **Windows CLI binary resolution** for extensionless npm shims: prefer `.exe` / `.cmd` / `.bat` so PI / OpenCode / Kimi no longer fail with false CLI-not-found / `ENOENT` (by @zhukunpenglinyutong)
- Fix **assistant markdown horizontal overflow** in JCEF: add `word-break: break-word` so long URLs / identifiers wrap inside the message container (by @hebulin, closes #1508)
- Fix **streaming connection status** to use the provider dynamic display name (by @toxeh)
- Fix **changelog dialog inline emphasis**: render bold, italic, bold-italic, and inline code instead of showing raw `**` markers (by @gadfly3173)

中文：

✨ 新功能
- 新增 **PI / OpenCode / Kimi 会话历史**：与 Claude / Codex / Grok 一样可列表、打开、删除本地 CLI 会话；按 provider 读取磁盘格式（PI JSONL、OpenCode storage、Kimi `state.json` + `wire.jsonl`，含旧版 Kimi 路径），并重建文本 / 思考 / 工具调用与结果（by @zhukunpenglinyutong）
- 新增 **OpenCode 1.x SQLite 历史**：优先读取 `opencode.db` 做列表 / 加载 / 删除，同时合并旧版 JSON storage，未迁移安装仍可见（by @zhukunpenglinyutong）
- 新增 **历史恢复模型 / Agent 与多 provider 导出**：重新打开历史行会恢复该会话使用的模型（以及已知的 agent）；导出走 Claude / Codex / Grok / OpenCode / Kimi / Pi 各自 reader，并写入该行的 provider（by @zhukunpenglinyutong）
- 新增 **Grok 动态模型发现（`listModels`）**：Grok 模型选择器加载 CLI 实时目录，而不再只依赖静态内置列表（by @toxeh）
- 新增 **对话引用到输入框**：可通过消息按钮、右键菜单或 `Ctrl/Cmd+Shift+Q` 将选中文本以可移除的引用 chip 插入聊天栏，发送时再展开为 Markdown 引用块（by @Merzley）
- 扩展 **Prompt Enhancer 与 Commit AI 至 Grok / Kimi / OpenCode / Pi**：通过无会话的 `cli-ask` 使用与聊天相同的 CLI 集合；Auto 模式优先当前聊天 provider，设置与模型面板覆盖全部六个引擎（by @zhukunpenglinyutong）
- 新增 **CLI 图片附件** 支持 Grok / Kimi / OpenCode / Pi 发送（落盘文件、ACP 图片块、路径注入 / `-f` 等），Grok 纯图片消息会补兜底文本块（by @zhukunpenglinyutong）
- 新增 Claude 内置斜线命令 **`/mcp`**，可在插件中查看 MCP 服务器状态并进入远程 OAuth 入口（by @hebulin，关闭 #1521）
- 展示 **Prompt 增强运行元信息**（模式 · CLI · 模型），增强过程中可见，并提供跳转 Prompt Enhancer 设置的快捷入口（by @zhukunpenglinyutong）
- 模型选择器支持 **置顶收藏与按 provider 分组**：按 provider 固定收藏、对大体量 vendor 前缀目录分组、降低搜索触发阈值，并保持搜索行 sticky（by @zhukunpenglinyutong）

🔧 优化
- 稳定 **跨页面 CLI 模型 UI**：从聊天切到历史 / 设置再返回时缓存模型目录；目录加载中仍显示当前选中模型 id；所有 CLI provider 统一为基于间距的工具栏紧凑模式（by @zhukunpenglinyutong）
- 将 **工具栏选择器紧凑阈值** 从 20px 放宽到 10px，模型 / 模式 / provider 标签在更窄宽度下仍尽量显示文字（by @zhukunpenglinyutong）
- Prompt Enhancer Auto 模式在 provider 匹配时 **优先聊天所选模型**，并解析 OpenCode 1.x 嵌套错误字段，失败时展示真实错误信息（by @zhukunpenglinyutong）
- **Commit AI 生成移出 EDT**：在 UI 线程快照选中 Changes，再在后台线程执行 git4idea diff / 仓库查找 / AI 调用（by @zhukunpenglinyutong）
- 加固 **无会话 CLI 请求与模型解析**：Grok 一次性请求使用 deny-all（第三方 prompt 文本不可驱动工具）、丢弃形如 CLI flag 的 model id、扩展 Grok sentinel 归一化（`default` / `auto` / … → `grok-4.5`）、TOML 默认模型仅在 `[models]` 范围查找、Kimi / OpenCode 发送后清理临时图片路径，并将 OpenCode prompt 放在 `-f` 之前（by @zhukunpenglinyutong、@toxeh）
- CLI 历史 reader 共用 **HistoryPathMatcher**（`/tmp` vs `/private/tmp`、父子 cwd、Windows 大小写路径），子目录下的会话也能稳定列出（by @zhukunpenglinyutong）

🐛 修复
- 修复 **系统休眠唤醒后的 daemon 空闲探测**：按 generation 隔离生命周期，用墙钟检测 suspend，并用 heartbeat 版本绑定探测结果，避免协同重启风暴与误杀替代进程（by @jianhong-li，关联 #1601）
- 修复 **IDE 主题切换只刷新最后一个会话**：ThemeConfigService 改为维护回调集合，所有打开的聊天窗同步重绘（by @hebulin，关闭 #1586）
- 修复 Claude / Codex **手动 Stop 仍播放完成音 / 成功 toast**，中断轮次不再当作任务完成（by @hebulin，关闭 #1597）
- 修复 **Claude 异步子代理报告投递**：从 `<task-notification>` 用户消息恢复 task 事件（实时 + 历史），启动 ack 的 agent 保持运行直到终态事件，且存在异步 agent 时 StatusPanel 始终覆盖整段会话（by @gadfly3173）
- 修复 **`@` 文件搜索排序与下拉闪烁**：IDE 风格模糊打分（仅文件名 / 相对路径）、requestId 关联、按键乐观本地过滤，以及加载时保留旧结果避免闪空（by @zhukunpenglinyutong）
- 修复 **Codex 模型选择器丢掉内置模型**：始终合并插件自定义模型 + 动态 catalog + 内置 `CODEX_MODELS`，自定义 provider 只返回单一默认时仍可选 Sol / Terra / Luna / 5.x（by @zhukunpenglinyutong）
- 修复 **Grok 默认 / sentinel 模型 id** 归一化为 `grok-4.5`（不再映射成裸 `grok`），并迁移 `default` / `(default)` / 大小写变体的已存状态（by @toxeh、@zhukunpenglinyutong）
- 修复 **Windows 上无扩展名 npm shim 的 CLI 解析**：优先 `.exe` / `.cmd` / `.bat`，避免 PI / OpenCode / Kimi 误报 CLI not found / `ENOENT`（by @zhukunpenglinyutong）
- 修复 JCEF 中 **助手 Markdown 横向溢出**：补充 `word-break: break-word`，长 URL / 标识符可在消息容器内换行（by @hebulin，关闭 #1508）
- 修复 **流式连接状态** 使用 provider 的动态 displayName（by @toxeh）
- 修复 **更新日志对话框行内强调**：正确渲染粗体 / 斜体 / 粗斜体与行内代码，不再原样显示 `**`（by @gadfly3173）

---

##### **2026年8月9日（v0.5）**

English:

✨ Features
- Add **Grok / Kimi / OpenCode / Pi CLI providers**: local CLI-based providers sit alongside Claude and Codex, with bridge channels, Java session routing, CLI status detection, webview provider selection, a beta notice, and a dedicated CLI section in settings (by @zhukunpenglinyutong)
- Add a **Persistent Multi-Turn ACP Daemon for Grok**: Grok no longer spawns a fresh CLI process per turn. A warm multi-turn JSON-RPC daemon streams text / thinking deltas, tool_use and tool_result natively, with prewarm / lifecycle coordination and history tools instead of polling `chat_history.jsonl` (by @toxeh)
- Add a **500k Grok Context Ring**: Grok models resolve native 500k context capacity (legacy grok-2 stays 128k). Usage is synthesized into the IDE ring / grid dialog (Conversation vs Free space) from ACP totals and persistent usage, so the context UI matches Claude / Codex (by @toxeh)
- Add **Codex custom model context windows**: users can set per-model context limits (k-unit input) for Codex custom models; the input bar shows live current-context usage, and recovery prefers the real current-turn snapshot over session-cumulative totals (by @EzioX1459)
- Add **Codex models from `config.toml` / model catalog**: the Codex model picker uses the same dynamic `listModels` path as other CLI providers — top-level `model` / `model_provider` / `model_catalog_json` plus defensive catalog JSON shapes — so catalog-only ids (e.g. kimi-k3) can be selected and restored after restart (by @zhukunpenglinyutong)
- Add **compact clickable `@file` references** in user messages: `@path` tokens render as compact links that open the file in the IDE, with path spaces, Windows / POSIX paths, line numbers, `@@` escapes, and hover titles for the full path (by @Cyber0xFE, @zhukunpenglinyutong)
- Add **AskUserQuestion sound alerts** and a **"system notifications only when IDE is unfocused"** toggle: permission / question prompts can play a sound; system notifications can be limited to unfocused / minimized IDE windows, with focused-window detection and multi-language settings copy (by @adminkk)
- Add **streaming AI commit-message generation**: Commit AI streams partial results into the VCS commit panel (Git4Idea-backed real diffs), cancels in-flight runs on re-trigger, and restores the user's draft if generation fails (by @azurewy)
- Add **chat bar theme color customization**: the chat input bar accent color is user-configurable from the webview theme settings (by @elexiang)
- Improve **streaming markdown fidelity**: replace the lightweight streaming renderer with per-block memoization of the full marked pipeline so mid-stream tables / lists match the final render (by @zhukunpenglinyutong)

🔧 Improvements
- Enlarge **CLI section controls** in settings for better touch / click targets (by @zhukunpenglinyutong)
- Resolve **Grok effective auth** across the Java / Node bridge: empty `~/.grok/auth.json` no longer forces OAuth or ambient host keys; falls back to plugin key then `~/.grok/config.toml` api_key / base_url, while real OAuth tokens stay key-free (by @zhukunpenglinyutong)
- Surface **CLI model-load failures** in the model dropdown with a clickable retry row and i18n strings (by @zhukunpenglinyutong)

🐛 Fixes
- Fix **Webview watchdog recovery memory leak**: soft recovery uses `CefBrowser.reload()` instead of re-`loadHTML()` on every cycle (which retained generated file-URL payloads in JCEF and drove memory / CPU up after multi-project startup or sleep/wake storms) (by @jianhong-li)
- Fix **hidden-tab recovery storms**: only active unready tabs run bridge fallback timers / startup watchdog work; inactive tabs pause recovery so multi-project multi-tab startup no longer burns config reads and reload loops in the background (by @jianhong-li)
- Fix **first-tab OSR blank history**: restored history is published through OSR frame fences (`history_dom_committed` + content revision) so the Remote JCEF surface gets a full frame after multi-project startup instead of a blank / partial backing image until hover or resize (by @jianhong-li)
- Fix **daemon heartbeat restart storms** after sleep/wake: reset the heartbeat baseline when restarting so a stale `lastHeartbeatResponse` from the dead process cannot immediately kill the freshly spawned daemon (by @hebulin, closes #1512)
- Fix **Webview startup bridge recovery** staying alive through readiness and settling **SDK status query failures** without leaving the UI stuck (by @GGMGG)
- Fix **Codex context usage accuracy**: treat `last_token_usage` + `model_context_window` as the authoritative current-context snapshot (not session-cumulative `total_token_usage`); recover from JSONL when the SDK omits `token_count`, and keep turn usage as a delta from the current-turn baseline (by @EzioX1459, @jianhong-li)
- Fix **Codex subagent history and stable anchors**: restore Codex history correctly and keep message anchors stable across subagent turns (by @GGMGG)
- Fix **Claude large session-query JSON truncation**: flush session-query stdout before process exit so payloads above the pipe high-water mark are not cut mid-JSON (`MalformedJsonException` on `$.messages[N].cwd`) (by @gadfly3173)
- Fix **npm ≥9 nested `versions --json` arrays**: unwrap array-of-array layers so the SDK version dropdown receives remote versions instead of falling back to built-ins with a false "remote versions unavailable" banner (by @PctAIGM)
- Fix **anchor-dot scroll under CSS zoom**: convert zoom-scaled `getBoundingClientRect` deltas into layout space so one click lands on the target instead of converging after 3–4 tries (by @gadfly3173)
- Fix **StatusPanel Edits file count / diff stats**: large equal-line replacements no longer collapse to net-line estimates; MultiEdit / `edits[]` and subagent sidechain edits are included; cache keys use full-content hashes (by @hpstream)
- Fix **per-turn cost billed on Claude slot id**: resolve the provider-mapped model (same path as context limits) before pricing so custom DeepSeek / relay rates are used instead of built-in Claude tables (by @EzioX1459)
- Fix **Windows `.cmd` / `.bat` CLI shims**: resolve PATHEXT-aware shims and shell-spawn them (CVE-2024-27980-safe) so npm-global CLI tools start correctly on Windows (by @zhukunpenglinyutong)

中文：

✨ 新功能
- 新增 **Grok / Kimi / OpenCode / Pi CLI Provider**：在 Claude / Codex 之外接入本地 CLI 类 provider，涵盖 bridge 通道、Java 会话路由、CLI 状态检测、webview provider 选择、beta 提示，以及设置页独立的 CLI 分区（by @zhukunpenglinyutong）
- 新增 **Grok 持久化多轮 ACP Daemon**：Grok 不再每轮冷启动 CLI，改为常驻多轮 JSON-RPC daemon，原生流式推送 text / thinking delta、tool_use 与 tool_result，并配合 prewarm / 生命周期协调与历史工具，替代对 `chat_history.jsonl` 的轮询（by @toxeh）
- 新增 **Grok 50 万 Context Ring**：Grok 模型按原生 500k 上下文容量解析（旧版 grok-2 仍为 128k）；用量由 ACP 总量与持久化 usage 合成为 IDE 圆环 / 网格对话框（对话 vs 空闲），与 Claude / Codex 上下文 UI 对齐（by @toxeh）
- 新增 **Codex 自定义模型上下文窗口**：可为 Codex 自定义模型设置上下文上限（k 单位输入）；输入栏展示当前上下文用量，恢复时优先使用真实当前轮快照而非会话累计 token（by @EzioX1459）
- 新增 **从 `config.toml` / model catalog 发现 Codex 模型**：Codex 模型选择器走与其他 CLI provider 相同的动态 `listModels` 路径——解析顶层 `model` / `model_provider` / `model_catalog_json` 及多种 catalog JSON 形态，catalog 专有 id（如 kimi-k3）可被选择并在重启后恢复（by @zhukunpenglinyutong）
- 新增用户消息中的 **紧凑可点击 `@file` 引用**：`@path` 渲染为可在 IDE 打开的紧凑链接，支持路径空格、Windows / POSIX 路径、行号、`@@` 转义，以及 hover 显示完整路径（by @Cyber0xFE、@zhukunpenglinyutong）
- 新增 **AskUserQuestion 声音提醒** 与 **「仅在 IDE 未聚焦时显示系统通知」开关**：权限 / 提问提示可播放声音；系统通知可限制为 IDE 未聚焦 / 最小化时弹出，并完善焦点检测与多语言设置文案（by @adminkk）
- 新增 **流式 AI Commit Message 生成**：Commit AI 将部分结果流式写入 VCS 提交面板（基于 Git4Idea 的真实 diff），再次触发时取消进行中的生成，失败时恢复用户草稿（by @azurewy）
- 新增 **聊天栏主题色自定义**：可在 webview 主题设置中配置聊天输入栏强调色（by @elexiang）
- 改进 **流式 Markdown 保真度**：用完整 marked 管线的按块 memo 替换轻量流式渲染器，使流式过程中的表格 / 列表与最终渲染一致（by @zhukunpenglinyutong）

🔧 优化
- 放大设置页 **CLI 分区控件**，提升点击 / 触控命中区域（by @zhukunpenglinyutong）
- 贯通 Java / Node 的 **Grok 有效鉴权解析**：空的 `~/.grok/auth.json` 不再强行走 OAuth 或继承宿主环境密钥；依次回退到插件配置密钥与 `~/.grok/config.toml` 的 api_key / base_url，真实 OAuth token 仍保持无 key 路径（by @zhukunpenglinyutong）
- 在模型下拉中 **展示 CLI 模型加载失败**，提供可点击重试行与 i18n 文案（by @zhukunpenglinyutong）

🐛 修复
- 修复 **Webview 看门狗恢复内存泄漏**：软恢复改为 `CefBrowser.reload()`，避免每次 `loadHTML()` 在 JCEF 中堆积 file-URL payload，导致多项目启动或休眠唤醒后内存 / CPU 飙升（by @jianhong-li）
- 修复 **隐藏 Tab 恢复风暴**：仅对当前激活且未就绪的 Tab 跑 bridge 回退定时器 / 启动看门狗；非激活 Tab 暂停恢复，避免多项目多 Tab 启动时后台狂刷配置读取与 reload（by @jianhong-li）
- 修复 **首个 Tab OSR 历史空白**：经 OSR 帧栅栏（`history_dom_committed` + 内容 revision）发布恢复后的历史，使 Remote JCEF 在多项目启动后拿到完整帧，而不再直到 hover / 缩放才出现内容（by @jianhong-li）
- 修复休眠唤醒后 **daemon 心跳重启风暴**：重启时重置心跳基线，避免已死进程的陈旧 `lastHeartbeatResponse` 立刻杀死刚拉起的 daemon（by @hebulin，关闭 #1512）
- 修复 **Webview 启动 bridge 恢复** 能持续到就绪，并妥善处理 **SDK 状态查询失败**，避免 UI 卡住（by @GGMGG）
- 修复 **Codex 上下文用量准确性**：以 `last_token_usage` + `model_context_window` 为当前上下文权威快照（而非会话累计 `total_token_usage`）；SDK 省略 `token_count` 时从 JSONL 恢复，单轮用量按当前轮基线差分（by @EzioX1459、@jianhong-li）
- 修复 **Codex 子代理历史与锚点稳定性**：正确恢复 Codex 历史，并在 subagent 轮次间保持消息锚点稳定（by @GGMGG）
- 修复 **Claude 大会话 session-query JSON 截断**：进程退出前 flush session-query stdout，避免超过管道高水位的 payload 被截断成半截 JSON（`$.messages[N].cwd` 的 `MalformedJsonException`）（by @gadfly3173）
- 修复 **npm ≥9 嵌套的 `versions --json` 数组**：展开 array-of-array 层，使 SDK 版本下拉能拿到远端版本，而不再误报「remote versions unavailable」并回退到内置列表（by @PctAIGM）
- 修复 **CSS zoom 下锚点滚动偏差**：将 zoom 缩放后的 `getBoundingClientRect` 差值换算回 layout 空间，一次点击即可落到目标，无需 3–4 次收敛（by @gadfly3173）
- 修复 **StatusPanel 编辑文件数 / diff 统计**：大段等行替换不再塌缩为净行估算；纳入 MultiEdit / `edits[]` 与 subagent 侧链编辑；缓存键使用全文 hash（by @hpstream）
- 修复 **按 Claude 槽位 id 计费**：计费前解析 provider 映射后的真实模型（与上下文上限同一路径），自定义 DeepSeek / 中转价格生效，不再误用内置 Claude 价表（by @EzioX1459）
- 修复 **Windows `.cmd` / `.bat` CLI 垫片启动**：按 PATHEXT 解析垫片并以 shell 方式 spawn（兼容 CVE-2024-27980），确保 npm 全局 CLI 在 Windows 上可正常启动（by @zhukunpenglinyutong）

---

##### **2026年7月29日（v0.4.9）**

English:

✨ Features
- Add a **built-in TokenTracker usage dashboard**, replacing the in-house usage statistics: the usage panel now embeds a vendored `tokentracker-dashboard` (usage overview, cost trends, an activity heatmap with a 3D view, per-model and per-project / date-range breakdowns), backed by a local server gateway that auto-detects / installs `tokentracker-cli`, runs a serialized server on `127.0.0.1`, and whitelist-proxies requests. The old overview / models / sessions / timeline tabs and the `ClaudeUsageAggregator` / `CodexUsageAggregator` backends are removed (by @GGMGG)
- Add **isolated MCP provider tabs**: the MCP settings panel now has separate Claude and Codex tabs, each mounting its own provider panel with its own server list, tool set, cache keys and a dedicated `updateCodexMcpServerTools` callback channel, so the two providers no longer clobber each other's MCP tool state. The selected tab is persisted and is independent of the active chat provider (by @GGMGG)
- Add **importing Codex providers from cc-switch and provider help dialogs**: the Codex provider panel gains its own cc-switch import menu and an isolated preview / save channel (so the Claude and Codex panels mounted at the same time don't cross-talk), and the Claude / Codex provider lists add "What's this?" help dialogs for the "Use local settings.json" and "Use CLI login" options (by @zhukunpenglinyutong)
- Add **OpenAI official direct connection and expanded provider presets**: the Codex provider dialog now opens with the OpenAI official direct config by default, and the preset list expands to Zhipu GLM, Kimi, Kimi Coding, DeepSeek, MiniMax, Xiaomi MiMo / MiMo Plan, Bailian / Bailian Coding, LongCat, OpenCode Go and OpenRouter, with corrected Kimi naming and new vendor icons (by @zhukunpenglinyutong)
- Add **in-message math rendering**: math output from the model is now rendered with KaTeX. Bracket-style delimiters (`\[...\]`, `\(...\)`) and indented display math are normalized to the `$$...$$` / `$...$` the renderer expects, while fenced and inline code keep their literals untouched and LaTeX code blocks get a dedicated preview style (by @zhukunpenglinyutong)
- Add the **`/goal` built-in slash command**: Claude's built-in command list now includes `/goal`, which keeps the assistant working across turns until the stated goal condition is met (by @zhukunpenglinyutong)
- Add **nested Codex skill discovery**: the Codex skill scanner now recursively discovers skills nested inside subdirectories / collections (previously only top-level children were read), with safety bounds — caps on depth / visited nodes / discovered count, skipping generated dirs (`node_modules`, `build`, `target`, `dist`, `out`, `coverage`), treating a detected skill package as a traversal boundary, and not following symlinked `SKILL.md` files (by @GGMGG)
- Add a **Claude SDK 0.3.182+ requirement for the Fable tier**: the SDK floor moves from 0.2.58 to 0.3.182 so the `fable` model alias is recognized (older 0.2.x CLIs passed it through literally and 401'd on third-party relays with "model fable" / "No available channel"). SDK status now reports whether it meets the minimum, and selecting a Fable model on an older SDK shows a one-time warning toast with an "Update SDK" shortcut to the dependencies settings (by @zhukunpenglinyutong)

🔧 Improvements
- Improve **provider brand icons by base URL**: provider / model icons now resolve the brand from the `ANTHROPIC_BASE_URL` host first (priority: baseUrl > modelId > providerId), so an endpoint proxying another vendor's models shows that vendor's logo — e.g. an OpenRouter endpoint serving `anthropic/claude-*` or an OpenCode-Go endpoint serving `deepseek-*`. Covers zhipu, kimi, deepseek, minimax, xiaomi, bailian, longcat, opencode, openrouter, claude, gemini and openai (by @zhukunpenglinyutong)
- Make the **pricing section in the custom-model dialog collapsible**: optional pricing fields are collapsed by default and expand only on a validation error or when editing a model that already has rates, keeping the "Add model" form tidy (by @zhukunpenglinyutong)

🐛 Fixes
- Fix **streaming UI stability**: completed content blocks (tables, lists, text) now render as soon as each block finishes instead of being held back until the whole assistant turn ends, and the message list no longer twitches, collapses or loses expand state when tool calls ripple through mid-stream. Root causes addressed — the streaming thinking block swapping renderers on a non-rendered `TodoWrite` / `TaskCreate`, React-key churn on backend UUID arrival, single→multiple edit transitions unmounting `EditToolBlock`, and innerHTML rebuilds dropping the selection — via stable render keys, a memoized `EditToolBlock`, `memo()`-wrapped tool blocks, a breaks-aligned streaming prose renderer and a selection re-anchor (by @gadfly3173)
- Fix **context-usage display overflow**: the token ring, percentage label and `ContextUsageDialog` geometry broke when usage exceeded 100% or went negative; values are now clamped to 0–100% for rendering (raw token counts stay intact), and malformed / incomplete SDK usage payloads can no longer push negative token counts across the JS bridge (normalized to non-negative in the session callback) (by @GGMGG)
- Fix **Webview watchdog startup recovery**: startup recovery could retry forever when the frontend never signalled readiness; retries are now capped (max 2) and gated on frontend readiness / tab activation, the watchdog resets on the `frontend_ready` signal and on tab activation, the recovery reload runs before readiness while preserving the tab's provider / model state, and a failed reload escalates to a full recreate (by @GGMGG)
- Fix **ConfigSelect closing under a confirm dialog**: clicking Confirm / Cancel inside a `ConfirmDialog` (e.g. restarting a Node process) fired `mousedown` before `click`, so the outside-click handler unmounted the dialog before `onConfirm` ran and the action always behaved as Cancel. The outside-click handler is now skipped while a `.confirm-dialog-overlay` is present (by @hebulin, closes #1522)
- Fix **new tabs always reusing the "AI1" name**: `getNextTabName` required the whole suffix after "AI" to be numeric, so tabs in the answering (`AI1 ...`) or completed (`AI1 (...)`) state failed to parse and were skipped, leaving every new tab as `AI1`; leading digits are now extracted via regex so the counter increments correctly (by @zhukunpenglinyutong)
- Fix **stale proxy env leaking into the Codex CLI**: IDE-configured HTTP/SOCKS proxy variables (`HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, `NPM_CONFIG_PROXY`, `NPM_CONFIG_HTTPS_PROXY`) were inherited by the Codex CLI subprocess, which connects directly (including via OS-level TUN routing) and broke. They are now stripped by default and re-enabled only via the `CC_GUI_CODEX_INHERIT_PROXY` opt-in (by @InferKing, closes #1454)
- Fix **Codex weekly-only subscription quota mapping**: the window→slot mapping was positional (`primary_window`→5h, `secondary_window`→weekly), so an account whose only window was a 7-day weekly window in the `primary_window` slot was misclassified into the 5-hour slot. Windows are now matched by their duration metadata (5h vs 7d), with positional mapping retained as a fallback for older payloads (by @elexiang, closes #1470)
- Fix **the last background-turn answer staying invisible**: the deferred background-turn reload (from v0.4.7) drained only on the `onStreamEnded` edge and could race across the daemon-event and stream-reader threads, so the last fan-out answer had no later event to rescue its orphaned reload and never rendered until the session was reopened. A pooled safety alarm now re-checks and drains the parked reload the moment the stream is idle (by @toxeh, closes #1435)
- Fix **"Environment Check Failed" after an in-place plugin update**: `rm -rf` + `unzip` removed the extracted `ai-bridge/` directory but left `extractionState=COMPLETED` in memory; the CAS chain only allowed `NOT_STARTED` / `FAILED → IN_PROGRESS`, so re-extraction was blocked and `findSdkDir` kept returning null. `COMPLETED → IN_PROGRESS` is now an allowed transition (by @toxeh, closes #1415)
- Fix **npm resolution for mise / Volta Node.js on Windows**: `getNpmPath` hard-coded `npm.cmd` as the only candidate, so installs that only shim `npm.exe` (mise, Volta) failed with `CreateProcess error=2` during SDK installation. It now looks up `npm.cmd` first and falls back to `npm.exe` (by @hebulin, closes #1503)
- Fix **retired saved models resetting to the list head**: v0.4.8 removed `claude-sonnet-4-6`, so a saved `sonnet-4-6` failed validation and silently fell back to `CLAUDE_MODELS[0]` (`fable-5`), which API relays without a fable-5 channel reject. Retired models now migrate through legacy aliases (`sonnet-4-6 → sonnet-4-7`, `opus-4-6 → opus-4-8`) and fall back to `DEFAULT_CLAUDE_MODEL_ID` (`sonnet-4-7`); Java-side defaults are synced to `sonnet-4-7` (by @zhukunpenglinyutong)
- Fix **MCP tool panel accuracy**: when a server enters a terminal state (`failed` / `needs-auth` / `disabled`) its tools are now removed from the panel, runtime state and persistent cache — including the startup cache-restore path; toggling a server also invalidates its prior tool results so a reconnect re-issues `tools/list`. Separately, a server that connected and loaded but exposed no tools now shows a warning icon, color and explicit "no tools" note instead of a green success state (the warning is suppressed during loading, after a load failure, and for disconnected / disabled servers) (by @GGMGG)
- Fix **Codex history loading correctness**: a new `CodexExecHistoryReplay` statically parses the client `exec` JS wrappers persisted in Codex JSONL (without evaluating JS) and recreates the nested shell commands as the same grouped Bash tool-use / tool-result cards the live bridge renders, while hiding client-only orchestration calls (`exec`, `wait`, `write_stdin`); opening a history session that records no provider now falls back to the currently active provider instead of forcing `claude`; `<image path="...">` placeholders are converted back to local image blocks (instead of being stripped with system tags); and filesystem-root project paths (`/`, `C:\`, UNC share roots) fall back to "Root" instead of crashing with an NPE (by @MrHuapen, @zhukunpenglinyutong, @GGMGG)
- Fix **Codex subagent sessions polluting the history list**: Codex subagent rollouts (sessions whose `session_meta` carries `source.subagent`) are now skipped by both the lite reader and the full `CodexHistoryParser`; the session index version is bumped to 6 to flush subagent entries persisted before the fix (by @GGMGG)
- Fix **agent config migration failures**: `agent.json` carries migration metadata during the move to Skills (`_deprecated` markers, an `agents: true` node, non-object entries like `"migration-marker": true`, and string / object-typed `createdAt`). `AgentManager` now tolerates all of these — skipping non-object entries, recovering an invalid `agents` node instead of crashing, and parsing `createdAt` defensively — so loading, querying and adding agents no longer breaks mid-migration (by @GGMGG)

中文：

✨ 新功能
- 新增**内置 TokenTracker 用量仪表盘**，替换自建用量统计：用量统计区现已内嵌开源的 `tokentracker-dashboard`（用量概览、成本趋势、活跃度热力图含 3D 视图、按模型拆分、按项目 / 日期范围明细），底层由本地 server gate 托管——插件会自动检测 / 安装 `tokentracker-cli`、在 `127.0.0.1` 串行启动本地服务并对请求做白名单代理（原有的概览 / 模型 / 会话 / 时间线四个 Tab，以及 `ClaudeUsageAggregator` / `CodexUsageAggregator` 后端已移除）（by @GGMGG）
- 新增**隔离的 MCP provider 标签页**：MCP 设置面板新增 Claude / Codex 独立标签页，每个标签挂载各自的 provider 面板，拥有独立的服务器列表、工具集、缓存键，以及专用的 `updateCodexMcpServerTools` 回调通道——两个 provider 不再互相覆盖 MCP 工具状态（此前 Claude 与 Codex 的 `tools/list` 更新都走同一个回调，后挂载的 provider 会顶掉另一个）。所选标签会持久化，且与当前聊天 provider 的选择解耦（by @GGMGG）
- 新增**从 cc-switch 导入 Codex provider 及 provider 帮助说明**：Codex provider 面板新增独立的 cc-switch 导入菜单与隔离的预览 / 保存通道（避免 Claude 与 Codex 两个面板同时挂载时回调互相串扰），Claude / Codex provider 列表为「使用本地 settings.json」和「使用 CLI 登录信息」选项新增「这是什么？」帮助说明（by @zhukunpenglinyutong）
- 新增 **OpenAI 官方直连并扩展 provider 预设**：Codex provider 对话框新增模式下默认填入 OpenAI 官方直连配置，预设列表扩展至智谱 GLM、Kimi、Kimi Coding、DeepSeek、MiniMax、小米 MiMo / MiMo Plan、百炼 / 百炼 Coding、LongCat、OpenCode Go、OpenRouter，并修正了 Kimi 命名、补齐新厂商图标（by @zhukunpenglinyutong）
- 新增**消息内数学公式渲染**：模型输出的数学公式现在用 KaTeX 渲染；`\[...\]`、`\(...\)` 等括号式分隔符和缩进式展示公式会被归一化为渲染器所需的 `$$...$$` / `$...$`，同时围栏代码块和行内代码保留字面分隔符不被转换，LaTeX 代码块还配有专属预览样式（by @zhukunpenglinyutong）
- 新增 **`/goal` 内置斜线命令**：Claude 内置斜线命令列表新增 `/goal`，让助手跨轮持续工作，直到达成设定的目标条件（by @zhukunpenglinyutong）
- 新增 **Codex 嵌套 skill 发现**：Codex skill 扫描器现在会递归发现嵌套在子目录 / collection 中的 skill（之前只读取一级直接子目录），并加入安全边界——限制扫描深度 / 访问节点数 / 发现数量，跳过 `node_modules`、`build`、`target`、`dist`、`out`、`coverage` 等生成目录，识别到 skill 包后不再下钻其内部，且不跟随 symlink 指向的 `SKILL.md`（by @GGMGG）
- 新增 **Fable 层级要求 Claude SDK 0.3.182+**：Claude SDK 最低版本从 0.2.58 提升到 0.3.182，确保 `fable` 模型别名能被识别（旧的 0.2.x CLI 会把别名原样透传，导致第三方中转返回 401「model fable」/「No available channel」）；SDK 状态现在会上报是否达到最低版本要求，当 SDK 版本不足却选了 Fable 模型时，会弹出一次性警告 toast，并提供「Update SDK」按钮直达依赖设置页（by @zhukunpenglinyutong）

🔧 优化
- 改进 **按 base URL 显示 provider 品牌图标**：provider / 模型图标现在优先根据 `ANTHROPIC_BASE_URL` 的域名解析品牌（优先级：baseUrl > modelId > providerId），这样即使是代理别家模型的端点也能显示正确品牌——例如 OpenRouter 代理 `anthropic/claude-*`、OpenCode-Go 代理 `deepseek-*` 时都会显示各自的 Logo（覆盖 zhipu、kimi、deepseek、minimax、xiaomi、bailian、longcat、opencode、openrouter、claude、gemini、openai）（by @zhukunpenglinyutong）
- 改进 **自定义模型对话框定价区可折叠**：可选的定价字段默认折叠，只有在校验报错或编辑已有价格模型时才展开，让「添加模型」表单更清爽（by @zhukunpenglinyutong）

🐛 修复
- 修复**流式 UI 稳定性**：每个内容块（表格、列表、文本）完成时立即渲染，不再等到整轮助手回复结束才一并显示；工具调用穿插进来时消息列表也不再抖动、塌缩或丢失展开状态。根因：流式 thinking 块的渲染器在收到不渲染的 `TodoWrite` / `TaskCreate` 时来回切换、后端 UUID 到达导致 React key 抖动、单次 / 多次 edit 切换让 `EditToolBlock` 卸载、innerHTML 重建丢选区——本次带来稳定 render key、memo 化的 `EditToolBlock` 与工具块、对齐 marked breaks 的流式 prose 渲染器，以及选区重锚定（by @gadfly3173）
- 修复**上下文用量显示越界**：当用量百分比超过 100% 或为负时，token 环、百分比标签与 `ContextUsageDialog` 的几何会错乱——现在渲染前夹紧到 0–100%（原始 token 数仍保留）；并阻止畸形 / 不完整的 SDK 用量 payload 把负数 token 越过 JS 桥塞进上下文浮窗（会话回调层归一化为非负）（by @GGMGG）
- 修复 **Webview 看门狗启动恢复**：前端迟迟未上报 ready 时启动恢复会无限重试——现在重试次数封顶（最多 2 次），在前端就绪或 tab 激活前不再重试；看门狗在 `frontend_ready` 信号和 tab 激活时都会重置；恢复 reload 本身提前到前端就绪之前执行，会保留该 tab 的 provider / model 状态（此前 reload 时丢失），并在 reload 失败时升级为整体重建（by @GGMGG）
- 修复**确认对话框下方 ConfigSelect 被关闭**：在 `ConfirmDialog` 里点击「确认 / 取消」（例如重启 Node 进程）时，`mousedown` 先于 `click` 触发，由于点击目标在 ConfigSelect 下拉外部，outside-click 处理器会关闭 ConfigSelect，导致对话框在 `onConfirm` 执行前就卸载——结果动作永远表现为「取消」。现在检测到 `.confirm-dialog-overlay` 存在时跳过 outside-click 处理（by @hebulin，关闭 #1522）
- 修复**新 tab 始终复用「AI1」名称**：`getNextTabName` 要求「AI」前缀后的整段显示名都是数字，于是处于 answering（`AI1 ...`）或 completed（`AI1 (...)`）状态的 tab 解析失败被忽略，导致每个新 tab 都叫 `AI1`。现在改用正则提取前导数字，计数器能正确递增（by @zhukunpenglinyutong）
- 修复**陈旧代理环境变量泄漏进 Codex CLI**：IDE 配置的 HTTP/SOCKS 代理变量（`HTTP_PROXY`、`HTTPS_PROXY`、`ALL_PROXY`、`NPM_CONFIG_PROXY`、`NPM_CONFIG_HTTPS_PROXY`）被 Codex CLI 子进程继承，而 Codex 本应直连（含系统级 TUN 路由），导致连接异常。现在默认剥离这些变量，仅当显式设置 `CC_GUI_CODEX_INHERIT_PROXY` 时才透传（by @InferKing，关闭 #1454）
- 修复**Codex 仅按周计费的订阅配额映射**：配额窗口→槽位的映射原先按位置写死（`primary_window`→5h，`secondary_window`→weekly），当账户只有一个 7 天的 weekly 窗口且落在 `primary_window` 时，它会被误分到 5 小时槽位。现在改为按窗口时长元数据（5h vs 7d）匹配，对缺失时长字段的旧 payload 仍保留位置映射作为兜底（by @elexiang，关闭 #1470）
- 修复**后台轮次最后一条回答不显示**：v0.4.7 引入的「后台轮次 reload 延迟到 stream end 排空」只在 `onStreamEnded` 边沿触发，会在 daemon 事件线程与流读取线程之间发生竞争，fan-out 的最后一个后台轮次没有后续事件来挽救那条被挂起的 reload，于是它永不执行，最终回答要重开会话才出现。现在新增一个池化安全定时器，在流一旦空闲时就重新检查并排空挂起的 reload（by @toxeh，关闭 #1435）
- 修复**插件原地升级后报「Environment Check Failed」**：升级时 `rm -rf` + `unzip` 删除了旧的 `ai-bridge/` 目录，但内存里 `extractionState` 仍是 `COMPLETED`；CAS 状态机只允许 `NOT_STARTED` / `FAILED → IN_PROGRESS`，于是重新解压被挡住，`findSdkDir` 持续返回 null。现在新增 `COMPLETED → IN_PROGRESS` 这一合法迁移，目录失效时可重新解压 `ai-bridge.zip`（by @toxeh，关闭 #1415）
- 修复 **mise / Volta 管理的 Node.js 在 Windows 上找不到 npm**：`getNpmPath` 硬编码只找 `npm.cmd`，而 mise / Volta 这类安装只提供 `npm.exe` 垫片，SDK 安装时报 `CreateProcess error=2`。现在优先找 `npm.cmd`，找不到再回退到 `npm.exe`（by @hebulin，关闭 #1503）
- 修复**已下线的已保存模型被重置到列表首位**：v0.4.8 移除了 `claude-sonnet-4-6`，已保存的 `sonnet-4-6` 校验失败后静默回退到 `CLAUDE_MODELS[0]`（`fable-5`），而没有 fable-5 通道的 API 中转会直接拒绝。现在已下线模型会经遗留别名迁移（`sonnet-4-6 → sonnet-4-7`、`opus-4-6 → opus-4-8`），并回退到 `DEFAULT_CLAUDE_MODEL_ID`（`sonnet-4-7`）而非列表首位；Java 侧默认值也同步到 `sonnet-4-7`（by @zhukunpenglinyutong）
- 修复 **MCP 工具面板准确性**：当服务器进入终态（`failed` / `needs-auth` / `disabled`）时，其工具会从面板移除，并从运行时状态和持久化缓存中一并清除——包括启动时从缓存恢复这条路径；切换服务器开关也会作废旧的工具结果，确保重连后重新发起 `tools/list`。同时，已连接且加载完成但工具数为零的服务器，现在会显示警告图标、警告色和明确的「无工具」提示，而不再显示为绿色成功状态（加载中、加载失败以及断连 / 禁用的服务器不会触发该警告）（by @GGMGG）
- 修复 **Codex 历史加载正确性**：新增 `CodexExecHistoryReplay`，静态解析 Codex JSONL 中持久化的客户端 `exec` JavaScript 外壳（不执行 JS），把其中嵌套的 shell 命令重建为与实时桥接一致的分组 Bash tool-use / tool-result 卡片，并隐藏 `exec`、`wait`、`write_stdin` 等仅客户端使用的编排调用；打开没有记录 provider 的历史会话时，现在回退到当前激活的 provider 而非固定回退到 `claude`；`<image path="...">` 占位符会还原为本地图片块（不再随系统标签被一并移除）；文件系统根目录（`/`、`C:\`、UNC 共享根）回退为「Root」而不再 NPE 崩溃（by @MrHuapen、@zhukunpenglinyutong、@GGMGG）
- 修复**Codex 子代理会话污染历史列表**：Codex 子代理 rollout（`session_meta` 中带 `source.subagent` 的会话）现在会被 lite reader 和完整 `CodexHistoryParser` 同时跳过；会话索引版本升至 6，触发一次性重建，清掉在解析器修复之前已经落盘的子代理条目（by @GGMGG）
- 修复**agent 配置迁移失败**：向 Skills 迁移期间 `agent.json` 会留下迁移元数据（如 `_deprecated` 标记、`agents: true` 节点、`"migration-marker": true` 之类的非对象条目，以及字符串 / 对象型的 `createdAt`）；`AgentManager` 现在能容忍这些情况——跳过非对象条目、遇到无效的 `agents` 节点时自动恢复而不是崩溃、容错解析 `createdAt`——迁移期间加载、查询、新增 agent 不再报错（by @GGMGG）

---

##### **2026年7月27日（v0.4.8）**

English:

✨ Features
- Add **async subagent lifecycle tracking** in the frontend: background Agent / Task runs now receive both in-turn and inter-turn task events, keep subagent internals out of the main chat stream, and show completion metadata such as duration, tokens and usage instead of staying stuck on "running" until reload (by @gadfly3173)
- Add **Fable model tier support** across Claude provider configuration: `ANTHROPIC_DEFAULT_FABLE_MODEL` now flows through backend model mapping, provider presets, frontend model / reasoning selectors and localized labels (by @zhukunpenglinyutong)
- Add **Codex GPT-5.6 max reasoning** and **Codex model alias** support, preserving native `max` reasoning effort for GPT-5.6 models and letting Codex configs resolve model aliases without losing user settings (by @EzioX1459, @GGMGG)

🐛 Fixes
- Fix **Codex custom exec patch file changes** not being restored correctly, so generated file diffs and Apply Patch results are preserved for review / accept flows (by @elexiang)
- Fix **Codex history and long-stream stability**: complete user turns stay intact during pagination, prepended pages remain aligned, large webview transports and long conversation updates are bounded, and dense message anchors are capped (by @GGMGG)
- Fix **Codex session and config safety**: session trees are deleted safely, interrupt-state races are guarded, provider updates preserve Codex config, prompt handlers remain backward-compatible, and Codex MCP stdio servers now run from the project working directory (by @GGMGG)
- Fix **provider bridge output pollution** by moving diagnostics to stderr and keeping stdout reserved for JSON protocol responses, with safer Node service path loading and clearer Windows npm permission guidance (by @GGMGG)
- Fix **JCEF / WebView lifecycle failures**: prevent false JCEF startup failures, support Android Studio remote browser, stop leaking JCEF JS bridges, serialize webview dispatch against disposal, free the JCEF UI thread from dispose deadlocks, and stop the watchdog from spinning on a dead CefServer (by @gadfly3173, @anjiemo, @zhukunpenglinyutong)
- Fix **Claude same-session resume and replay edge cases**: same-session resume now soft-reloads, replay status panels cover the right scope, Claude session file paths are unified, and family-specific model mappings are preferred (by @gadfly3173, @GGMGG)
- Fix **tab and session lifecycle races**: new tabs preserve provider preferences without copying old conversation state, history restore waits until the webview is ready, empty tabs repaint on activation, and cleared sessions no longer resurrect stale lists (by @GGMGG, @gadfly3173)
- Fix **message rendering and action polish**: empty Bash tool placeholders are hidden, terminal selection actions update on a background thread, commit diffs normalize line endings, and Codex AskUserQuestion prompts are labeled correctly (by @GGMGG)

中文：

✨ 新功能
- 新增**异步 subagent 生命周期跟踪**：后台 Agent / Task 现在可同时接收当前轮次与轮次外的 task 事件，subagent 内部消息不会污染主聊天流，并能显示耗时、token、用量等完成元数据，不再需要手动 reload 才从「running」恢复（by @gadfly3173）
- 新增 **Fable 模型层级支持**：`ANTHROPIC_DEFAULT_FABLE_MODEL` 贯通 Claude provider 的后端模型映射、provider 预设、前端模型 / reasoning 选择器与本地化标签（by @zhukunpenglinyutong）
- 新增 **Codex GPT-5.6 max reasoning** 与 **Codex 模型别名**支持：GPT-5.6 模型会原生保留 `max` 推理力度，Codex 配置也能解析模型别名且不丢失用户设置（by @EzioX1459、@GGMGG）

🐛 修复
- 修复 **Codex custom exec patch 的文件变更**未正确恢复，确保生成的文件 diff 与 Apply Patch 结果能进入 review / accept 流程（by @elexiang）
- 修复 **Codex 历史与长流稳定性**：分页时保留完整用户轮次，前置分页保持对齐，大型 webview 传输与长对话更新被限制在安全范围内，并限制高密度消息锚点数量（by @GGMGG）
- 修复 **Codex 会话与配置安全性**：安全删除 session tree，保护 interrupt 状态竞争，provider 更新时保留 Codex 配置，恢复 prompt handler 兼容性，并让 Codex MCP stdio server 在项目工作目录中运行（by @GGMGG）
- 修复 **provider bridge 输出污染**：诊断日志改走 stderr，stdout 只保留 JSON 协议响应，同时更安全地加载 Node service 路径，并提供更清晰的 Windows npm 权限指引（by @GGMGG）
- 修复 **JCEF / WebView 生命周期问题**：避免误报 JCEF 启动失败，支持 Android Studio remote browser，停止泄漏 JCEF JS bridge，串行化 webview dispatch 与 dispose，解除 JCEF UI 线程 dispose 死锁，并阻止 watchdog 在已死亡的 CefServer 上空转（by @gadfly3173、@anjiemo、@zhukunpenglinyutong）
- 修复 **Claude 同会话 resume 与 replay 边界问题**：同会话 resume 改为 soft reload，replay 状态面板覆盖正确范围，统一 Claude session 文件路径，并优先使用 family-specific 模型映射（by @gadfly3173、@GGMGG）
- 修复 **tab 与 session 生命周期竞争**：新 tab 只继承 provider 偏好而不复制旧会话状态，历史恢复会等待 webview ready，空 tab 激活时会重绘，已清空的 session 不再复活陈旧列表（by @GGMGG、@gadfly3173）
- 修复**消息渲染与 action 细节**：隐藏空 Bash tool 占位块，终端选择 action 改到后台线程更新，commit diff 统一换行符，并为 Codex AskUserQuestion 提示补上正确标签（by @GGMGG）

---

##### **2026年7月19日（v0.4.7-fix2）**

English:

✨ Features
- Add a **Detailed output in message footer** setting: users can choose whether per-message footers show expanded metadata such as model, duration and working directory, while token/cost essentials stay easy to scan (by @EzioX1459)

🐛 Fixes
- Restore **IntelliJ 2026.2 plugin loading** by registering tool-window/editor actions with the platform-compatible extension points (by @zkpaiminmin)
- Fix **Codex resumed-session replay leaking historical tool calls**: JSONL replay now captures a pre-turn baseline and waits for the current turn's `turn_context`, so old commands/results are not re-emitted as if they belonged to the new turn (by @MrHuapen)
- Fix **multi-tab and streaming transcript merge edge cases**: empty assistant placeholders are filled in place, final snapshots are pushed to the right tab/session, and current-turn metadata is reconstructed more reliably after reloads (by @gadfly3173, @vitas13)
- Fix **message rendering regressions** across collapsed text, normalized content blocks, Read/Bash/generic tool output, ANSI stripping, copied text, and image-bearing tool results (by @vitas13)
- Fix **usage and cost display drift**: Claude/Codex costs now come from shared pricing tables, Codex cached-token aliases are accepted, cache hits and per-turn USD cost are preserved in frontend transport, and custom/unpriced models avoid bogus costs (by @EzioX1459, @zkpaiminmin)
- Fix the **Codex quota popup being clipped** by the provider dropdown container (by @elexiang)
- Fix **Keep All** using stale file-change state and resurrecting old changes after the user accepted the current set (by @hebulin)

中文：

✨ 新功能
- 新增**消息底部详细输出**设置：用户可选择是否在每条消息底部显示模型、耗时、工作目录等扩展元数据，同时保留 token / 费用等核心信息的可读性（by @EzioX1459）

🐛 修复
- 恢复 **IntelliJ 2026.2 插件加载**：将工具窗口 / 编辑器 action 注册到兼容新版平台的扩展点（by @zkpaiminmin）
- 修复 **Codex 恢复会话时历史工具调用被重新回放**：JSONL replay 现在会记录当前轮次开始前的基线，并等待本轮 `turn_context` 后才回放，避免旧命令 / 旧结果被当成本轮内容再次下发（by @MrHuapen）
- 修复**多标签页与流式转录合并边界问题**：空的助手占位块会原地填充，最终快照会推送到正确 tab / session，reload 后也能更可靠地重建当前轮次元数据（by @gadfly3173、@vitas13）
- 修复**消息渲染回归**，覆盖折叠文本、标准化 content block、Read / Bash / 通用工具输出、ANSI 清理、复制文本以及带图片的工具结果（by @vitas13）
- 修复**用量与费用显示不一致**：Claude / Codex 费用统一走共享定价表，Codex 兼容 cached-token 别名，cache hit 与单轮美元费用会保留到前端传输，自定义 / 未定价模型不会显示虚假费用（by @EzioX1459、@zkpaiminmin）
- 修复 **Codex 配额弹窗被 provider 下拉容器裁剪**（by @elexiang）
- 修复 **Keep All** 使用过期文件变更状态，导致接受当前变更后旧变更又被带回来的问题（by @hebulin）

---

##### **2026年7月9日（v0.4.7-fix1）**

English:

✨ Features
- Add the **GPT-5.6 model family** (Sol / Terra / Luna) as built-in Codex models: 1.05M context windows, usage pricing for cost estimation, `gpt-5.6` prefix/alias matching resolving to Sol, and localized labels and descriptions across all 10 languages (by @zkpaiminmin)

🔧 Improvements
- Trim the built-in Codex model dropdown to the current lineup — GPT-5.6 Sol / Terra / Luna, GPT-5.5 and GPT-5.4 — removing the retired `gpt-5.2-codex`, `gpt-5.1-codex-max`, `gpt-5.4-mini`, `gpt-5.3-codex`, `gpt-5.3-codex-spark`, `gpt-5.2` and `gpt-5.1-codex-mini` entries (by @zkpaiminmin)

中文：

✨ 新功能
- 新增 **GPT-5.6 系列模型**（Sol / Terra / Luna）为 Codex 内置模型：1.05M 上下文窗口、用于费用估算的用量计价、`gpt-5.6` 前缀/别名匹配解析到 Sol，以及覆盖全部 10 种语言的本地化标签与描述（by @zkpaiminmin）

🔧 优化
- Codex 内置模型下拉列表精简为当前阵容——GPT-5.6 Sol / Terra / Luna、GPT-5.5 与 GPT-5.4，移除已下线的 `gpt-5.2-codex`、`gpt-5.1-codex-max`、`gpt-5.4-mini`、`gpt-5.3-codex`、`gpt-5.3-codex-spark`、`gpt-5.2` 和 `gpt-5.1-codex-mini`（by @zkpaiminmin）

---

##### **2026年7月9日（v0.4.7）**

English:

✨ Features
- Add an **MCP Marketplace**: a new "Add from MCP market" entry in the MCP add menu, with switchable sources (built-in presets, the official MCP Registry, the GitHub MCP Registry, the official GitHub org). The selected source is persisted and restored on reopen, responses are disk-cached with stale fallback, and registry entries now render their real package / runtime arguments, environment variables and transport type instead of a bare `uvx <package>` — previously every registry entry mapped to a null name and was silently dropped (by @Miguel0888)
- Add **Import from GitHub Copilot** for MCP servers: paste a Copilot MCP config, preview it, and save through the same path as a manual add — `requestInit.headers` merged with `headers`, transport type inferred (command → stdio, `/sse` URL → sse, else http), conflicting ids renamed instead of overwritten (by @Miguel0888)
- Add **custom pricing for custom models**: configure input / output / cache rates for Claude and Codex custom models, persisted to the plugin config and used by usage aggregation. Routed Claude model ids such as `ppio/pa/gpt-5.5` now match history usage recorded under the routed id (`pa/gpt-5.5`), preserving exact-match precedence rather than guessing between candidates (by @EzioX1459)
- Add an **"Ask User Question notification" toggle** to Basic Settings → Behavior: when enabled, an opt-in system toast (same slide-in style as the task-completion notification) fires whenever Claude triggers an AskUserQuestion, so you won't miss a pending question. Defaults to off; localized for all 10 languages (by @adminkk)

🔒 Security Hardening
- Default permission mode no longer yields every tool to the SDK. Read-only tools (now including `NotebookRead` and `BashOutput`) still yield, so `settings.json` deny-rules such as `Read(./.env)` keep applying, while side-effect tools (`Bash` / `Write` / `Agent`) return `ask`, which takes precedence over allow-rules. Since `settingSources` includes the project and local scopes, a malicious repository's `.claude/settings.json` could otherwise silently auto-approve `Bash` (by @zkpaiminmin)

🐛 Fixes
- Fix **Auto (`bypassPermissions`) having no effect when switched mid-session**: `allowDangerouslySkipPermissions` is an argv flag frozen at process launch, so a live `set_permission_mode` control request could never add it to an already-running subprocess. Switching into or out of Auto now forces a runtime rebuild instead of endlessly re-prompting (by @toxeh)
- Fix the **permission mode resetting to Default after a plugin reinstall**: boot no longer pushes the wiped webview `localStorage` snapshot over Java's app-level `PropertiesComponent`, which survives reinstall and is the real source of truth (by @toxeh)
- Fix **background-turn answers never rendering live**: when the agent delegates a sub-agent to the background, its prompts and replies were persisted to the session JSONL but held back until the long foreground stream ended. The reload is now deferred to stream end and routed as a live update (by @toxeh)
- Fix the **1M-context toggle silently doing nothing on a live runtime**: the `[1m]` state is now part of the runtime signature, so toggling it rebuilds the runtime with a fresh env snapshot, and `setModel` receives the resolved model id rather than the SDK short name — so settings-side model remaps (`sonnet` → `"MiniMax-M2.5"`) also reach subprocesses whose env was frozen at spawn (by @toxeh)
- Fix three chat-transcript rendering glitches, each with a distinct root cause in the optimistic-add / streaming / snapshot-reconcile interaction: a user message not shown though the agent answered it, a duplicated assistant answer, and a hidden "API request failed" bubble (by @toxeh)
- Fix the same swallowed error bubble on Codex: `CodexMessageHandler.onError` pushed the error snapshot before signalling stream-end, so the webview's `onStreamEnd` rAF-cancel could drop it. Stream-end is now emitted first on streaming turns (by @zkpaiminmin)
- Fix an **empty History panel whenever the custom working directory is a relative path** such as `..`: the GUI keyed history on the IDE project base path while Claude/Codex key sessions on the normalized working directory they actually run in, and `..` was never collapsed. History now resolves against the canonical normalized directory (by @tc-imba)
- Fix **plugin skills and slash commands missing when the project, Node.js and `~/.claude` live in WSL** but the IDE runs on Windows: the Java-side `~/.claude` scan resolved the wrong paths across the `\\wsl.localhost\<distro>\...` UNC share and silently returned nothing, leaving only the built-in commands in the `/` menu (by @tikitaka721, closes #1400)
- Fix a **WSL-style `HOME` (`/mnt/c/Users/<user>`) leaking into the daemon on native Windows**, where it is inherited by every subprocess. The Bash tool there is Git Bash (MSYS), whose mount prefix is `/c/...` — most visibly `git` could not lock `<HOME>/.gitconfig` and kept reporting "credentials incorrect or have expired" on push (by @Mickyzh)
- Fix `HOME` / `CODEX_HOME` not being normalized against the selected Node runtime before bridge child processes launch: polluted `/mnt/<drive>/...` values are converted back to native Windows paths for native Windows Node/Codex processes, and WSL path conversion stays scoped to WSL runtimes (by @selfdcl)
- Fix **Codex custom models showing no reasoning**: the Codex SDK only enables reasoning for models on its hardcoded allowlist, so custom models sent a null thinking parameter. `model_supports_reasoning_summaries` is now forced on for all models (by @codexvn, closes #1375)
- Fix a **partial custom price wildly over-estimating cost**: dimensions the user left unset now fall back to that model's own built-in rate instead of 0, so custom pricing overrides only what was explicitly configured. Also fix an Escape-key listener leak in the MCP import dialog (by @zkpaiminmin, closes #1450)
- Fix **"Always allow" re-prompting every turn for Bash/Agent**: restore tool-level approval memory and honor user-configured `settings.json` allow-rules, reverting the parts of the v0.4.6 hardening that broke permissions for normal users. `acceptEdits` command confirmation is unchanged (by @zkpaiminmin)

🔧 Improvements
- `ServerToolsPanel` now shows the concrete `toolsInfo.error` text under "Load failed" instead of a generic message (by @Miguel0888)
- Complete the custom-model pricing translations for es / fr / hi / ja / ko / pt-BR / ru, and drop the dead `getCustomModelPricing` chain in `CodemossSettingsService` (by @zkpaiminmin)

中文：

✨ 新功能
- 新增 **MCP 应用市场**：MCP 添加菜单新增「Add from MCP market」入口，可在内置预设、官方 MCP Registry、GitHub MCP Registry 和官方 GitHub 组织之间切换数据源。选中的数据源会持久化并在重新打开时恢复，请求结果落盘缓存并支持过期回退；注册表条目现在会渲染真实的 package / runtime 参数、环境变量和传输类型，而不是一条干瘪的 `uvx <package>`——此前每个注册表条目都会映射出空名称并被静默丢弃（by @Miguel0888）
- MCP 新增**从 GitHub Copilot 导入**：粘贴 Copilot 的 MCP 配置，预览确认后走与手动添加相同的保存路径——合并 `requestInit.headers` 与 `headers`、推断传输类型（command → stdio、`/sse` URL → sse、其余 http）、id 冲突时重命名而非覆盖（by @Miguel0888）
- 新增**自定义模型的自定义计价**：可为 Claude 和 Codex 自定义模型配置输入 / 输出 / 缓存单价，持久化到插件配置并用于用量统计。形如 `ppio/pa/gpt-5.5` 的路由模型 id 现在能匹配到历史中按路由 id（`pa/gpt-5.5`）记录的用量，且保留精确匹配优先，不在多个候选间瞎猜（by @EzioX1459）
- 基础设置 → 行为设置新增 **「AskUserQuestion 提醒通知」开关**：开启后，Claude 每次触发 AskUserQuestion 都会弹出系统通知（与任务完成通知同样的滑入样式），不再错过待回答的问题。默认关闭，已覆盖全部 10 种语言（by @adminkk）

🔒 安全加固
- 默认权限模式不再把所有工具一律交给 SDK 评估。只读工具（新增 `NotebookRead` 和 `BashOutput`）仍然交由 SDK，以便 `settings.json` 中 `Read(./.env)` 这类 deny 规则继续生效；而有副作用的工具（`Bash` / `Write` / `Agent`）返回 `ask`，优先级高于 allow 规则。由于 `settingSources` 包含 project 与 local 作用域，否则一个恶意仓库的 `.claude/settings.json` 就能静默自动放行 `Bash`（by @zkpaiminmin）

🐛 修复
- 修复**会话中途切到 Auto（`bypassPermissions`）不生效**：`allowDangerouslySkipPermissions` 是进程启动时冻结的 argv 参数，运行时的 `set_permission_mode` 控制请求无法给已启动的子进程补上它。现在切入 / 切出 Auto 会强制重建 runtime，不再每一步都继续弹确认（by @toxeh）
- 修复**重装插件后权限模式被重置为 Default**：启动时不再用被清空的 webview `localStorage` 快照去覆盖 Java 应用级 `PropertiesComponent`——后者能在重装后存活，才是真正的事实来源（by @toxeh）
- 修复**后台轮次的回答不实时渲染**：agent 把子任务派发到后台运行时，其提问与回复虽已写入会话 JSONL，却要等前台长流结束才一次性刷出。现在把 reload 推迟到 stream end 并作为实时更新下发（by @toxeh）
- 修复 **1M 上下文开关在运行中的 runtime 上静默失效**：`[1m]` 状态现已纳入 runtime 签名，切换后会以新的环境快照重建 runtime；同时 `setModel` 接收解析后的完整模型 id 而非 SDK 短名，使设置侧的模型重映射（`sonnet` → `"MiniMax-M2.5"`）也能送达那些环境已在 spawn 时冻结的子进程（by @toxeh）
- 修复三个聊天记录渲染异常（根因各自独立，位于乐观插入 / 流式 / 快照对账的交互处）：用户消息未显示但 agent 已作答、助手回答重复、「API request failed」气泡被吞（by @toxeh）
- 修复 Codex 侧同样的错误气泡被吞：`CodexMessageHandler.onError` 先推错误快照再发 stream-end，导致 webview 的 `onStreamEnd` rAF 取消把它丢掉。流式轮次现在先发 stream-end（by @zkpaiminmin）
- 修复**自定义工作目录为 `..` 这类相对路径时历史面板恒为空**：GUI 按 IDE 项目根路径读取历史，而 Claude/Codex 按其实际运行的规范化工作目录存储会话，且 `..` 从未被折叠。历史现在按规范化后的目录解析（by @tc-imba）
- 修复 **IDE 跑在 Windows、而项目 / Node.js / `~/.claude` 都在 WSL 时插件技能与斜杠命令全部消失**：Java 侧扫描 `~/.claude` 时无法正确解析 `\\wsl.localhost\<distro>\...` UNC 路径，静默返回空，`/` 菜单里只剩内置命令（by @tikitaka721，关闭 #1400）
- 修复 **WSL 风格的 `HOME`（`/mnt/c/Users/<user>`）泄漏进原生 Windows 的 daemon**，并被所有子进程继承。这里的 Bash 工具是 Git Bash（MSYS），挂载前缀是 `/c/...`——最直观的表现是 `git` 无法锁定 `<HOME>/.gitconfig`，push 时反复报「credentials incorrect or have expired」（by @Mickyzh）
- 修复启动 bridge 子进程前未按所选 Node runtime 规范化 `HOME` / `CODEX_HOME`：被污染的 `/mnt/<drive>/...` 会为原生 Windows 的 Node/Codex 进程转回原生 Windows 路径，WSL 路径转换则限定在 WSL runtime 内（by @selfdcl）
- 修复 **Codex 自定义模型不显示思考过程**：Codex SDK 只对硬编码白名单中的模型启用 reasoning，自定义模型的 thinking 参数因此为 null。现在对所有模型强制开启 `model_supports_reasoning_summaries`（by @codexvn，关闭 #1375）
- 修复**只填了部分维度的自定义单价会把费用估算撑爆**：未填写的维度现在回退到该模型自身的内置单价而非 0，自定义计价只覆盖用户显式设置的部分。同时修复 MCP 导入对话框 Escape 监听器泄漏（by @zkpaiminmin，关闭 #1450）
- 修复 **Bash/Agent 的「始终允许」每轮都重新弹窗**：恢复工具级授权记忆，并重新尊重用户在 `settings.json` 中配置的 allow 规则，回退 v0.4.6 中影响正常用户的过度加固。`acceptEdits` 的命令确认保持不变（by @zkpaiminmin）

🔧 优化
- `ServerToolsPanel` 的「Load failed」下方改为展示具体的 `toolsInfo.error` 文案，不再只给一句通用提示（by @Miguel0888）
- 补齐 es / fr / hi / ja / ko / pt-BR / ru 七种语言的自定义模型定价文案，并删除 `CodemossSettingsService` 中无人调用的 `getCustomModelPricing` 死代码链（by @zkpaiminmin）

---

##### **2026年7月6日（v0.4.6-fix1）**

English:

🐛 Fixes
- Fix Claude CLI login being treated as a host-managed provider: when `access` is `cli_login`, the bridge now leaves `CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST` unset, avoiding the host-managed credential path for users already authenticated through the Claude CLI (by @zkpaiminmin)
- Fix Claude model metadata after the lineup update: replace the retired `claude-opus-4-7` built-in option with `claude-opus-4-8`, and add `claude-sonnet-5` with 200K / 1M context handling, max reasoning support, usage pricing, model mapping, and localized labels across all supported languages (by @zkpaiminmin)

中文：

🐛 修复
- 修复 Claude CLI 登录被误判为 host-managed provider：当认证状态为 `cli_login` 时，bridge 不再设置 `CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST`，避免已通过 Claude CLI 登录的用户走错 host-managed 凭证路径（by @zkpaiminmin）
- 修复 Claude 模型清单与元数据滞后：内置模型移除已下线的 `claude-opus-4-7`，切换到 `claude-opus-4-8`，并新增 `claude-sonnet-5` 的 200K / 1M 上下文、max reasoning、用量计价、模型映射和全语言本地化标签（by @zkpaiminmin）

---

##### **2026年6月28日（v0.4.6）**

English:

✨ Features
- Add live permission-mode hot-swap: switching the permission mode mid-turn now takes effect immediately for the current turn's subsequent tool calls — no runtime restart, no waiting for the next message. Claude pushes the new mode straight to the live runtime; Codex rebuilds thread options per turn (by @gadfly3173, closes #1380)
- Add a GitHub Star button to the open-source promo banner: click to copy the repository URL for pasting into a browser; the main copy now reads "100% open-source and free", with full localization across 10 languages (by @zkpaiminmin)

🔒 Security Hardening
- Change the default permission mode from `bypassPermissions` to `default`, so tool calls are confirmed by default instead of auto-approved
- PreToolUse hook now returns `ask` for Bash/Agent, overriding permissive `settings.json` allow-rules
- Block `NODE_OPTIONS` / `LD_PRELOAD` / `DYLD_*` and similar environment variables from request-side injection
- Scope "Always allow" for Bash/Agent to the command level instead of the whole tool
- `acceptEdits` mode still requires explicit confirmation for command execution
- Refuse MCP stdio shell launches whose command/args contain shell metacharacters
- Add `--ignore-scripts` to `npm install` to prevent supply-chain RCE via install hooks
- Harden `settings.json` / `config.json` file permissions to `0600`
- Extend the dangerous-path check to Bash command strings and `~` expansion
- Change the Codex default sandbox from `danger-full-access` to `workspace-write`
- Restrict the prompt enhancer to the user settings source with a deny-all `canUseTool`
- (all by @zkpaiminmin)

🐛 Fixes
- Fix Bedrock/Vertex/Foundry returning 403 since v0.4.5: gate `CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST=1` on `shouldHostManageProvider()` so it is set only when no cloud-provider switch is active in `settings.json`, and drop any copy inherited from the daemon's own env (by @gadfly3173, closes #1328)
- Fix cloud-provider credentials (`AWS_PROFILE`, `AWS_REGION`, …) being absent when the IDE is launched from the macOS Dock / Windows Start Menu / Linux launcher: inject them at daemon startup so all child processes inherit the correct environment (by @sandeepyadav1478, closes #1310)
- Fix blank tool window on Android Studio 2026.x whose bundled JBR predates b1373 and lacks `JCefAppConfig.isRemoteEnabled()`: detect the platform/JBR mismatch via reflection, widen `create()` to catch `LinkageError`, and show a targeted "upgrade your Boot JBR to b1373+" panel (all 9 locales); fall back to a native confirm dialog when the JCEF permission dialog cannot be created (by @zkpaiminmin)
- Fix background rendering of CLI-initiated session updates: add a TurnSink channel and a perpetual reader so inter-turn results route as `session_updated` events and render without a manual reload (by @gadfly3173, closes #1305)
- Fix whole-turn assistant message / `tool_result` loss caused by React 18 automatic batching: merge the two `onStreamEnd` `setMessages` updaters into one, and add a `__turnId` fallback to the snapshot index guard (by @gadfly3173, closes #1315)
- Fix stale `updateMessages` writing into a freshly cleared session: advance an update-sequence barrier on `clearMessages`, cancel deferred rAF callbacks, and re-check the transition guard in the deferred path (by @gadfly3173, closes #1339)
- Fix new sessions reusing the previous session ID in `TabStateService` / `getSessionId()`: reset `sessionId` in `setupSessionCallbacks()` and split the PermissionService routing key from the exposed session ID (by @commingling, hardened by @zkpaiminmin, closes #1192)
- Fix cross-turn thinking deltas no longer streaming (and a new turn briefly overwriting the previous turn's thinking block): stop clearing the content/thinking buffers on `onBlockReset` and add a trailing-block guard to both the thinking and content sync paths (by @gadfly3173, closes #1369)
- Fix characters vanishing after a duplicated leading delta (e.g. "刚刚", "咕咕嘎嘎"): thread a `stream` / `snapshot` origin through `normalizeStreamDelta` so a zero-novel match no longer locks snapshot mode on the live streaming path (by @gadfly3173, closes #1371)
- Fix dialogs not reappearing after a safety-net timeout, the tab provider type swapping after an IDE restart, and a stale rAF snapshot on new-session clear; force-close now drains the entire pending dialog queue (by @gadfly3173, closes #1360 #1353)
- Fix background reload binding to the wrong session by binding it to the target session ID (by @gadfly3173)
- Fix N parallel `tool_use` (whose results arrive as N separate user messages) being falsely flagged interrupted with a red badge: sweep every consecutive trailing user message until a non-user message is reached (by @gadfly3173)
- Fix the AI working directory resolving to the bridge install dir when the daemon starts without a project, which hid all real project history under a sanitized bridge path (by @gadfly3173, closes #1343)
- Fix `.replace is not a function` crashes when non-string content (arrays, content blocks, numbers) reaches `MarkdownBlock` / `PermissionDialog`: normalize to readable text before rendering (by @gadfly3173)
- Fix tab actions forcing lazy tool-window content creation while the window is closed: use `getContentManagerIfCreated()` with null guards (by @gadfly3173)
- Fix action UI state updates not running on the EDT (by @gadfly3173)
- Fix inline code font-size not matching the surrounding text: use `inherit` instead of a hardcoded 12.5px and keep monospace on syntax-highlighted spans (by @gadfly3173, closes #1304)
- Fix selector dropdowns overflowing the viewport, the large model list growing unbounded, and the node-process submenu flip loop (by @moritzfl)

🔧 Improvements
- Rename the "Agent" terminology to "Prompt" across all locales (by @zkpaiminmin)
- Add a `SECURITY.md` security policy (by @zkpaiminmin)

中文：

✨ 新功能
- 新增权限模式实时热切换：对话进行中切换权限模式即时对当前轮次后续工具调用生效，无需重启 runtime、无需等待下一条消息。Claude 将新模式直接推送到运行中的 runtime；Codex 每轮重建 thread 选项（by @gadfly3173，关闭 #1380）
- 开源推广 banner 新增 GitHub Star 按钮：点击复制仓库地址，粘贴到浏览器即可访问；主文案更新为「本项目保证 100% 开源和免费」，补全全部 10 种语言（by @zkpaiminmin）

🔒 安全加固
- 默认权限模式从 `bypassPermissions` 改为 `default`，工具调用默认需确认而非自动放行
- PreToolUse hook 对 Bash/Agent 返回 `ask`，覆盖 `settings.json` 中过于宽松的 allow 规则
- 阻止 `NODE_OPTIONS` / `LD_PRELOAD` / `DYLD_*` 等环境变量经请求侧注入
- 「始终允许」对 Bash/Agent 限定到命令级，而非整个工具
- `acceptEdits` 模式下命令执行仍要求显式确认
- 拒绝 command/args 含 shell 元字符的 MCP stdio shell 启动
- `npm install` 增加 `--ignore-scripts`，防止经安装钩子的供应链 RCE
- 收紧 `settings.json` / `config.json` 文件权限到 `0600`
- 危险路径检查扩展到 Bash 命令字符串与 `~` 展开
- Codex 默认 sandbox 从 `danger-full-access` 改为 `workspace-write`
- prompt enhancer 限制到 user settings 源，并使用 deny-all `canUseTool`
- （以上均 by @zkpaiminmin）

🐛 修复
- 修复自 v0.4.5 起 Bedrock/Vertex/Foundry 返回 403：将 `CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST=1` 收敛到 `shouldHostManageProvider()`，仅在 `settings.json` 未启用云 provider 开关时设置，并清除从 daemon 自身环境继承的副本（by @gadfly3173，关闭 #1328）
- 修复从 macOS Dock / Windows 开始菜单 / Linux 启动器打开 IDE 时云 provider 凭证（`AWS_PROFILE`、`AWS_REGION` 等）缺失：在 daemon 启动时注入，使所有子进程继承正确环境（by @sandeepyadav1478，关闭 #1310）
- 修复 Android Studio 2026.x 工具窗空白：其内置 JBR 早于 b1373、缺失 `JCefAppConfig.isRemoteEnabled()`，通过反射检测平台/JBR 不匹配，`create()` 捕获范围放宽到 `LinkageError`，并显示「请升级 Boot JBR 到 b1373+」专属面板（全部 9 种语言）；JCEF 权限弹窗无法创建时回退到原生确认对话框（by @zkpaiminmin）
- 修复 CLI 发起的会话更新不在后台渲染：新增 TurnSink 通道与持续 reader，将轮次间结果作为 `session_updated` 事件路由，无需手动重载即可渲染（by @gadfly3173，关闭 #1305）
- 修复 React 18 自动批处理导致整轮助手消息 / `tool_result` 丢失：将 `onStreamEnd` 的两次 `setMessages` 合并为单个 updater，并为快照索引守卫增加 `__turnId` 回退（by @gadfly3173，关闭 #1315）
- 修复新会话清空后陈旧 `updateMessages` 写入：在 `clearMessages` 时推进更新序列屏障、取消延迟的 rAF 回调，并在延迟路径重新校验切换守卫（by @gadfly3173，关闭 #1339）
- 修复新会话在 `TabStateService` / `getSessionId()` 中复用上一个 session ID：在 `setupSessionCallbacks()` 重置 `sessionId`，并将 PermissionService 路由 key 与对外暴露的 session ID 拆分（by @commingling，@zkpaiminmin 加固，关闭 #1192）
- 修复跨轮 thinking delta 不再流式（以及新一轮 thinking 短暂覆盖上一轮的 thinking 块）：`onBlockReset` 不再清空内容/thinking 缓冲，并为 thinking 与 content 同步路径都加上 trailing-block 守卫（by @gadfly3173，关闭 #1369）
- 修复重复的首个 delta 导致后续字符消失（如「刚刚」「咕咕嘎嘎」）：为 `normalizeStreamDelta` 串入 `stream` / `snapshot` 来源，使零新增匹配在实时流路径上不再锁定 snapshot 模式（by @gadfly3173，关闭 #1371）
- 修复安全网超时后对话框不再弹出、IDE 重启后 tab provider 类型互换、以及新会话清空时陈旧 rAF 快照；force-close 现会排空整个待处理对话框队列（by @gadfly3173，关闭 #1360 #1353）
- 修复后台 reload 绑定到错误会话，改为绑定到目标 session ID（by @gadfly3173）
- 修复 N 个并行 `tool_use`（其结果作为 N 条独立 user 消息到达）被误判为中断而显示红色 badge：扫描所有连续的 trailing user 消息直到遇到非 user 消息（by @gadfly3173）
- 修复 daemon 无项目上下文启动时 AI 工作目录被解析为 bridge 安装目录，导致所有真实项目历史被隐藏在 sanitized bridge 路径下（by @gadfly3173，关闭 #1343）
- 修复非字符串内容（数组、content block、数字）到达 `MarkdownBlock` / `PermissionDialog` 时触发 `.replace is not a function` 崩溃：渲染前归一化为可读文本（by @gadfly3173）
- 修复 tab action 在工具窗关闭时强制懒创建工具窗内容：改用带 null 守卫的 `getContentManagerIfCreated()`（by @gadfly3173）
- 修复 action UI 状态更新未在 EDT 线程执行（by @gadfly3173）
- 修复行内代码字号与周围文本不一致：用 `inherit` 替代硬编码 12.5px，并保持高亮 span 的等宽字体（by @gadfly3173，关闭 #1304）
- 修复选择器下拉菜单超出视口、大模型列表无限撑高、以及 node 进程子菜单翻转循环（by @moritzfl）

🔧 改进
- 将全部语言中的「Agent」术语改名为「Prompt」（by @zkpaiminmin）
- 新增 `SECURITY.md` 安全策略文档（by @zkpaiminmin）

---

##### **2026年6月11日（v0.4.5）**

English:

✨ Features
- Add Codex fast mode: new "Fast" speed mode in the model selector that maps to `service_tier=fast` for supported Codex models; normal mode preserves Codex defaults (by @llanc)
- Add Claude Code CLI path override: new "Claude CLI Path (override)" setting in Settings → Environment lets you point the plugin at a specific `claude` binary; daemon restarts automatically on save (by @senfix, co-authored with Claude)
- Add separate Code Font setting (Settings → Basic → Appearance), independent from the UI font: Markdown code and Bash command/output use the code font; chat text follows the IDEA UI font; both accept a custom `.ttf` / `.otf` file (by @Luna5ama, closes #1240)
- Add Codex subscription quota panel in the model selector: shows ChatGPT Plus/Pro quota status with dual-source fetching (session message + ChatGPT API), snapshot caching, and a dedicated message for API-key mode (by @Luna5ama)
- Add Shift+Esc shortcut to hide the CCG tool window panel (intercepted at JS level via JBCefJSQuery since JCEF consumes the key natively) (by @Cyber0xFE)
- Add Ctrl+Alt+K to always open the CCG panel regardless of editor selection; auto-focus the input field on activation (by @Cyber0xFE)
- Add per-message token consumption indicator at the bottom of each turn showing whole-turn aggregated input/output token count (by @suzhelan, refined by @zkpaiminmin)
- Add SDK session to CLI session conversion: sessions created via SDK (sdk-cli / claude-vscode entrypoint) can be converted to CLI sessions, making them visible in the `/resume` list; shown as entrypoint badges in history with a "Convert to CLI" action (by @gadfly3173)
- Add Claude Fable 5 model support with Mythos-class capabilities; add Fable 5 pricing ($10/$50 per 1M tokens) (by @zkpaiminmin)
- Integrate Claude Code Task tracking API (TaskCreate / TaskUpdate / TaskGet / TaskList): task management tools render as collapsible agent groups with absorbed nested tool calls and persisted expand/collapse state; task list in StatusPanel supports both legacy `todowrite` and new Task API tasks (by @gadfly3173, co-authored with @zhuzhihang)

🐛 Fixes
- Fix full WSL2 compatibility suite: install Claude SDK into WSL filesystem; handle raw/forward-slash UNC WSL paths; propagate permission env vars across Windows→WSL boundary via WSLENV; merge (not replace) probed login-shell PATH to preserve Homebrew/pyenv/sdkman; migrate path handling to `WslPathUtil`; resolve Claude home at call time in session conversion (by @Gazoon007)
- Fix tool spinner stuck permanently after stream end: preserve `tool_result` messages from the pending snapshot when the rAF-batched update is cancelled; decouple recovery from the assistant-patch branch so it fires even with no streaming assistant message (by @Cyber0xFE, hardened by @zkpaiminmin)
- Fix code snippet sent before frontend is ready: replace retry-based approach with `PendingCodeSnippetBuffer` (AtomicReference) that flushes on the frontend-ready signal, eliminating check-then-act race (by @Cyber0xFE, refactored by @zkpaiminmin)
- Fix usage cost overstatement: deduplicate JSONL records by `message.id` (Claude Code writes each content block as its own line, inflating counts ~2×); correct Opus 4.5/4.6/4.7/4.8 pricing from legacy $15/$75 to $5/$25 per 1M tokens (by @t7r5fz7848-lab, re-applied by @zkpaiminmin)
- Fix Bash output code font not applying: `.bash-output-text` leaf node was overridden by the global `*` selector; declare `font-family` directly on the leaf (by @zkpaiminmin)
- Fix settings.json env vars silently overriding webview-selected reasoning effort, `MAX_THINKING_TOKENS`, and 1M context toggle: strip controlled vars from daemon and CLI child-process env; inject inline `--settings` override so the SDK respects per-turn UI selections (by @gadfly3173)
- Fix selected reasoning effort not passed to SDK: include `reasoningEffort` in Claude send payloads; thread it through `SessionHandler` → `ClaudeSession` → `SessionSendService`; prefer requested value over session state (by @gadfly3173)
- Fix Codex history tool UI disappearing after restart: unwrap normalized history raw payloads during session restore so tool_use, tool_result, command details, and image-only messages survive frontend transport (by @Luna5ama)
- Fix node process submenu causing layout loop in the webview (by @gadfly3173)
- Fix Codex fast mode overriding service tier in standard (non-fast) mode (by @llanc)
- Fix Markdown links with spaces/special characters: decode percent-encoded and `file://` hrefs before opening in the IDE (by @moritzfl)
- Fix per-message token display inconsistency: stamp `turnUsage` whole-turn aggregate at turn completion; frontend reads only `turnUsage` with a breakdown tooltip (by @zkpaiminmin)
- Fix Codex quota cache not invalidating on account switch: call `invalidateCache()` on every `switchCodexProvider` path (by @zkpaiminmin)
- Fix Codex quota showing wrong account data in API-key mode: skip OAuth quota lookup and show a dedicated API-key-mode message (by @zkpaiminmin)
- Fix duplicate `tool_result` in stream-end snapshot recovery; align `[tool_result]` marker trimming (by @zkpaiminmin)
- Fix command messages leaking into display on normalized history envelopes: pass `rawMessage` to `shouldFilterCommandMessage` (by @zkpaiminmin)
- Fix Claude CLI path input blanked on validation failure: echo back the user's input instead of an empty string (by @zkpaiminmin)
- Fix agent group absorbing wrong children after history reload: replace streaming-count-based grouping with a purely structural rule; fix `extractAccumulatedTasks` single-pass with per-message ID trust guard for parallel TaskCreate (by @zkpaiminmin)
- Fix symlink escape in project-boundary check on native POSIX: restrict lexical WSL fallback to WSL paths only; native POSIX goes through `getCanonicalPath` (security) (by @zkpaiminmin)
- Fix XSS via control-character-obfuscated `href` schemes (e.g. `java&#9;script:`): reject hrefs containing C0 control characters before scheme checks in the DOMPurify hook (security) (by @zkpaiminmin)

🔧 Improvements
- Enhance Bash output rendering with dedicated CSS classes for improved syntax distinction (by @Luna5ama)
- Improve Codex quota fetching: dual-source (session message + ChatGPT API), snapshot caching with timeout, single shared `HttpClient`, unwrapped `CompletionException` for readable errors (by @Luna5ama, @zkpaiminmin)
- Split env var groups into `MODEL_ROUTING_ENV_VARS` and `REASONING_CONTROL_ENV_VARS` for explicit treatment, preventing the two sets from drifting independently (by @gadfly3173)
- Add Docker build support (`Dockerfile` + `.dockerignore`) for reproducible plugin distribution without a local Java/Node toolchain (by @senfix)
- Replace emoji blocked marker in StatusPanel TodoList with `codicon-circle-slash` for consistency with the codicon icon system (by @zkpaiminmin)

中文：

✨ 新功能
- 新增 Codex 快速模式：模型选择器新增「快速」速度模式，映射到 `service_tier=fast`；普通模式保持 Codex 默认行为（by @llanc）
- 新增 Claude Code CLI 路径覆盖：设置 → 环境新增「Claude CLI Path (override)」，允许指定自定义 `claude` 可执行文件；保存后自动重启 daemon（by @senfix，与 Claude 共同开发）
- 设置 → 基础 → 外观新增独立「代码字体」配置，与 UI 字体分离：Markdown 代码与 Bash 命令/输出使用代码字体，聊天文本跟随 IDEA UI 字体；两者均支持自定义 `.ttf` / `.otf` 文件（by @Luna5ama，关闭 #1240）
- 新增 Codex 订阅配额面板：在模型选择器中显示 ChatGPT Plus/Pro 配额，双来源拉取（会话消息 + ChatGPT API），快照缓存，API 密钥模式专属提示（by @Luna5ama）
- 新增 Shift+Esc 快捷键隐藏 CCG 工具窗口面板（通过 JBCefJSQuery 在 JS 层拦截，绕过 JCEF 原生键盘消费）（by @Cyber0xFE）
- Ctrl+Alt+K 无论是否有代码选择均可打开 CCG 面板，激活时自动聚焦输入框（by @Cyber0xFE）
- 每条消息底部新增 Token 消耗指示器，显示整轮聚合输入/输出 Token 数（by @suzhelan，@zkpaiminmin 优化）
- 新增 SDK 会话转换为 CLI 会话：通过 SDK 创建的会话（sdk-cli / claude-vscode 入口）可转换为 CLI 会话，出现在 `/resume` 列表；历史列表显示入口徽章和「转换为 CLI」操作（by @gadfly3173）
- 新增 Claude Fable 5 模型支持（Mythos 级），添加 Fable 5 定价（输入 $10/1M，输出 $50/1M）（by @zkpaiminmin）
- 集成 Claude Code Task tracking API（TaskCreate / TaskUpdate / TaskGet / TaskList）：任务管理工具渲染为可折叠 Agent 分组，内含嵌套工具调用，展开/折叠状态持久化；StatusPanel 任务列表同时支持旧版 `todowrite` 和新 Task API（by @gadfly3173，@zhuzhihang 共同开发）

🐛 修复
- 修复 WSL2 全套兼容性问题：Claude SDK 安装到 WSL 文件系统；处理原始路径和正斜杠 UNC WSL 路径；通过 WSLENV 跨 Windows→WSL 边界传播权限环境变量；合并（而非替换）登录 Shell PATH，保留 Homebrew/pyenv/sdkman；路径处理迁移到 `WslPathUtil`；会话转换时按需解析 Claude home（by @Gazoon007）
- 修复工具 spinner 在流结束后永久卡住：rAF 批量更新取消时保存待处理快照中的 `tool_result`；将恢复逻辑从 assistant-patch 分支解耦（by @Cyber0xFE，@zkpaiminmin 加固）
- 修复代码片段在前端未就绪时被发送：用 `PendingCodeSnippetBuffer`（AtomicReference）替代重试机制，消除竞态（by @Cyber0xFE，@zkpaiminmin 重构）
- 修复使用量统计高估：按 `message.id` 去重 JSONL 记录（每个内容块独立写行导致约 2× 膨胀）；将 Opus 4.5/4.6/4.7/4.8 定价从 $15/$75 修正为 $5/$25 /1M（by @t7r5fz7848-lab，@zkpaiminmin 重新适配）
- 修复 Bash 输出代码字体未生效：`.bash-output-text` 叶子节点被全局 `*` 选择器覆盖，直接在叶子声明 `font-family`（by @zkpaiminmin）
- 修复 settings.json 环境变量静默覆盖推理力度、`MAX_THINKING_TOKENS` 和 1M 上下文切换：从 daemon 和 CLI 子进程环境剥离相关变量；注入行内 `--settings` 覆盖（by @gadfly3173）
- 修复选择的推理力度未传递给 SDK：在 Claude 发送 payload 中携带 `reasoningEffort`；通过 `SessionHandler` → `ClaudeSession` → `SessionSendService` 串联（by @gadfly3173）
- 修复 Codex 历史工具 UI 重启后消失：恢复会话时解包归一化历史 raw payload（by @Luna5ama）
- 修复 Node 进程子菜单导致 webview 布局死循环（by @gadfly3173）
- 修复 Codex 快速模式在普通模式下错误覆盖 service_tier（by @llanc）
- 修复含空格/特殊字符的 Markdown 路径链接无法打开：打开前解码 percent-encoded 和 `file://` href（by @moritzfl）
- 修复每条消息 Token 显示语义不一致：对话轮次完成时填入 `turnUsage` 整轮聚合值，tooltip 分解全部四个值（by @zkpaiminmin）
- 修复切换 Codex 账户时订阅配额缓存未失效（by @zkpaiminmin）
- 修复 API 密钥模式下 Codex 配额显示错误账户数据，跳过 OAuth 配额查询（by @zkpaiminmin）
- 修复流结束快照恢复中 `tool_result` 重复；对齐 `[tool_result]` 标记 trim 处理（by @zkpaiminmin）
- 修复历史消息归一化封装时命令消息泄漏到显示（by @zkpaiminmin）
- 修复 Claude CLI 路径验证失败时输入框被清空（by @zkpaiminmin）
- 修复历史回放后 Agent 分组吸收错误子节点：改为纯结构化规则；`extractAccumulatedTasks` 单遍处理加并行 TaskCreate ID 冲突守卫（by @zkpaiminmin）
- 修复原生 POSIX 上项目边界检查未解析软链接的逃逸问题，限制词法回退仅用于 WSL（安全）（by @zkpaiminmin）
- 修复控制字符混淆 `href` XSS（如 `java&#9;script:`），在 DOMPurify hook 的 scheme 检查前拒绝含 C0 控制字符的 href（安全）（by @zkpaiminmin）

🔧 改进
- 为 Bash 输出渲染引入专用 CSS 类，改善语法区分度（by @Luna5ama）
- 改进 Codex 配额拉取：双来源、带超时快照缓存、复用单个 `HttpClient`、unwrap `CompletionException`（by @Luna5ama，@zkpaiminmin）
- 将环境变量拆分为 `MODEL_ROUTING_ENV_VARS` 和 `REASONING_CONTROL_ENV_VARS`，防止独立漂移（by @gadfly3173）
- 新增 Docker 构建支持（`Dockerfile` + `.dockerignore`），无需本地工具链可复现发布包（by @senfix）
- StatusPanel TodoList 中将 emoji 阻断标记替换为 `codicon-circle-slash`（by @zkpaiminmin）

---

##### **2026年5月29日（v0.4.4）**

English:

✨ Features
- Add Node Process Manager panel in the chat settings menu (under "Switch Current Provider"). Shows all Node.js child processes for the current project grouped into Daemon, Active Channels and Orphan, with PID, uptime, memory, and per-process Kill / Restart / Interrupt actions. Includes a one-click "Clean up all orphans" button to recover from process leak accumulation
- Add orphan process scanner that detects Node processes matching `daemon.js` / `channel-manager.js` in the OS process list but not in any of our registries. Orphans are surfaced in the panel with a red warning highlight so users can manually terminate processes the plugin failed to clean up
- Add live process count badge to the settings menu: shows the total active Node process count, switches to red with a ⚠ when orphan processes are detected
- Add in-conversation search panel (Cmd+F on macOS, Ctrl+F elsewhere): navigate matches with Prev/Next, Esc to close, hit count display; auto-expands collapsed folds when a hit lands inside; closes automatically when switching views to avoid clashing with HistoryFilters
- Add Match Case / Whole Word / Regex toggles to the conversation search panel with Alt+C / Alt+W / Alt+R shortcuts; toggle state persisted via localStorage; regex mode surfaces an "Invalid regex" hint on compile failure
- Add a "Don't ask again" checkbox to the new-session confirm dialog (preference persisted to localStorage); the matching switch is added to Settings → Basic → Behavior with two-way sync via CustomEvent. Interrupting a running AI still always confirms regardless of this preference
- Add Claude Opus 4.8 model support: register `claude-opus-4-8` and `claude-opus-4-8[1m]` context limits (200K / 1M tokens), reasoning-effort mapping, and mark it as the latest flagship (Opus 4.7 demoted to previous flagship)
- Add `spawn EBUSY` error pattern with two recommended fixes (check the Node.js version, reinstall the SDK from the official registry) across 11 locales
- Add 10-language localization (zh, zh-TW, en, ja, ko, es, fr, pt-BR, ru, hi) for Node Process Manager, conversation search, and the new-session preference switch

🐛 Fixes
- Fix Codex history sessions failing to load due to two coupled bugs: (1) `HistoryMessageInjector.handleLoadSession` used variable shadows so the Codex branch read the unresolved `currentProvider` / `sessionId` instead of the parsed payload values, causing wrong provider routing; (2) `CodexMessageConverter.convertFunctionCallToToolUse` did not map the Codex `cmd` field to the frontend `command` field, breaking timeline rendering when replaying `exec_command` history. Regression tests pinned for both paths
- Fix Claude daemon process leak on tab provider switch: previously the daemon stayed alive for the rest of the tab's lifetime even after switching to Codex. `ModelProviderHandler` now shuts down the lingering daemon on Claude → non-Claude transitions; the daemon is lazily restarted on the next Claude message if the user switches back
- Fix orphan process scanner falsely identifying daemons belonging to OTHER IDE instances as orphans. When running CC GUI in both IDEA and PyCharm side-by-side, each instance previously listed the other's daemons — "Kill all orphans" would have terminated live work in the foreign IDE. The scanner now checks `ProcessHandle.parent()` and only attributes a process to this JVM when its parent PID matches `ProcessHandle.current().pid()`
- Fix Node.js child process leaks across 11 short-lived subprocess paths (L1-L11): `PromptEnhancerHandler`, `ClaudeQueryExecutor.executeQueryStream` / `executeQuerySync`, `ClaudeSessionQueryService`, `ClaudeRewindService`, `InputHistoryHandler`, `NodeJsServiceCaller`, `BaseSDKBridge.executeStreamingCommand`, `CodexSDKBridge.getMcpServerTools`. None of these registered the child with `ProcessManager`, so a stalled SDK call would leak the Node process for the lifetime of the IDE instance and bypass shutdown cleanup. Each is now registered immediately after `pb.start()`, force-killed via `PlatformUtils.terminateProcess()` in `finally`, and symmetrically unregistered
- Fix `PromptEnhancerHandler` blocking on stalled SDK calls forever: `process.waitFor()` had no timeout and a synchronous `readLine()` on a stuck stream defeated cancellation. Output is now drained asynchronously and a 60s timeout is enforced
- Fix `CodexSDKBridge.getMcpServerTools` race where concurrent calls overwrote each other's process reference in `ProcessManager`'s registry under the shared constant key `__codex_mcp_tools__`; each call now generates a unique UUID-suffixed channelId
- Fix `daemon.js` parent-PID polling interval from 10s to 3s, tightening the worst-case orphan-daemon lifetime after a hard IDE crash
- Fix character loss and duplication in streaming deltas: the incremental `computeNovelDelta` stale-replay `endsWith` check caused false positives (e.g. "1500" rendered as "150"), and an interim assistant snapshot arriving before stream events populated a block emitted the block text twice. The stale-replay check is now restricted to cumulative-snapshot mode and the premature snapshot delta is suppressed (by @Cyber0xFE)
- Fix snapshot-path delta mis-slicing: snapshots were derived with a naive `substring(previousBlock.length)`, so a Claude-compatible provider emitting a mid-stream corrective rewrite (shared prefix, divergent middle) was mis-sliced or silently dropped. Snapshots now route through `resolveSnapshotDelta`, reusing the live `normalizeStreamDelta` novelty/correction engine so both paths share one source of truth
- Fix new assistant turns being overwritten when the frontend reloads mid-stream: Java now sends `onStreamStart("replay")` to reuse the existing assistant message, while genuine new turns append a fresh message instead of clobbering the previous completed response (by @gadfly3173)
- Fix cross-turn streaming state leak: per-block content/mode maps persisted across assistant turns within one request, so a normal turn-end locked the index-0 block into snapshot mode and leaked a stale accumulator into the next turn — fragmenting or vanishing thinking text and re-emitting whole blocks. Per-block state is now reset at each `message_start` (token usage still accumulates across turns)
- Fix `PreToolUseHook` returning the invalid `permissionDecision: 'continue'` (not in the `HookPermissionDecision` enum `allow | deny | ask | defer`), which tripped the SDK Zod validator and surfaced as intermittent `ZodError: invalid_value` on every tool call. Replaced with the top-level `continue: true` yield signal across all four non-deny call sites (by @devlimits)
- Fix JCEF render ghosting on macOS leaving stale pixels after session changes, and draft attachments drifting into a newly opened conversation. Added `forceWebviewRepaint` and a `useResetAttachmentsOnSessionChange` hook wired into clearMessages, session transitions, and changelog/banner dismissals
- Fix `killByPid` being able to terminate arbitrary process trees: a malformed or hostile frontend payload could request killing any PID on the host. An ownership check now restricts termination to PIDs present in this JVM's process snapshot (security)

🔧 Improvements
- Add project-scoped `NodeProcessRegistry` service that aggregates Node process state across all chat windows (including detached windows) for a unified inspection view
- Expose `ProcessManager.getActiveChannelSnapshot()`, `BaseSDKBridge.getProcessManager()`, `ClaudeSDKBridge.getCurrentDaemonBridgeForInspection()`, `DaemonBridge.getDaemonProcessForInspection()` for read-only process inspection from the UI layer
- Replace the daemon process label hard-coded as "claude" with the tab's current provider (claude/codex), so the panel matches what users see in the chat tab
- Add `ProcessManager.newChannelId(prefix)` helper and route 7 call sites through it (consolidated channel-id generation)
- Add an SDK hook output validator (`permission-mode-schema.js`) that runs on every hook return to guarantee the shape passes the SDK's Zod schema, guarding against the `permissionDecision` regression class; extract a frozen `YIELD_TO_SDK` constant to prevent the four yield branches from drifting apart
- Categorise reader-thread failures in `ClaudeRewindService` and `PromptEnhancerProcessRunner` (IOException = expected on kill, RuntimeException = real bug logged with stack); replace magic 60s/5s timeouts with named constants
- Replace the `boolean[1]` lambda-capture trick in `NodeProcessRegistry` with `AtomicBoolean` to satisfy Checkstyle (semantically equivalent, no behaviour change)

中文：

✨ 新功能
- 在聊天设置菜单中（"切换当前供应商"下方）新增「Node 进程管理」面板，集中展示本项目所有 Node.js 子进程。按守护进程 / 进行中对话 / 孤立进程三类分组，每个进程显示 PID、运行时长、内存占用，并提供终止 / 重启 / 中断按钮。底部一键"清理所有孤立进程"按钮，专治长时间使用后的 Node 进程堆积
- 新增孤立进程扫描器：扫描系统级 Node 进程，找出含 `daemon.js` / `channel-manager.js` 但不在我们注册表中的进程，在面板中以红色警告高亮显示，让用户能手动终止插件未能正确清理的失控进程
- 设置菜单实时显示进程总数徽章：正常时灰色显示总数，检测到孤立进程时变为红色 ⚠ 警告
- 新增会话内搜索面板：macOS 下 Cmd+F、其他平台 Ctrl+F 唤起；支持上一个/下一个匹配、Esc 关闭、命中计数显示；命中折叠区域时自动展开早期消息并提示展开数量；切换视图时自动关闭，避免与 HistoryFilters 冲突
- 会话内搜索新增 Match Case / Whole Word / Regex 三个模式开关，对应 Alt+C / Alt+W / Alt+R 快捷键；开关状态通过 localStorage 持久化；正则模式下编译失败时显示 Invalid regex 错误提示
- 新建会话确认弹窗新增"不再提示"复选框，偏好持久化到 localStorage；设置 → 基础 → 行为页同步增加对应开关，与对话框通过 CustomEvent 双向联动。中断运行中 AI 的危险操作始终强制确认，不受此偏好影响
- 新增 Claude Opus 4.8 模型支持：注册 `claude-opus-4-8` 与 `claude-opus-4-8[1m]` 上下文限制（200K / 1M tokens）、reasoning-effort 映射，并标记为最新旗舰（Opus 4.7 降为前代旗舰）
- 新增 `spawn EBUSY` 错误模式，提供两个推荐解决方案（检查 Node.js 版本、从官方源重装 SDK），覆盖 11 种语言
- Node 进程管理、会话内搜索、新建会话偏好开关支持 10 种语言（中简、中繁、英、日、韩、西、法、葡、俄、印地）

🐛 修复
- 修复 Codex 历史会话点不开的问题：根因是两个耦合 bug——(1) `HistoryMessageInjector.handleLoadSession` 内变量影子写错，Codex 分支读到了未解析的 `currentProvider` / `sessionId` 而不是 payload 解析后的值，导致 provider 路由错乱；(2) `CodexMessageConverter.convertFunctionCallToToolUse` 未把 Codex 协议的 `cmd` 字段映射为前端期望的 `command` 字段，导致 `exec_command` 历史回放时间线全空白。两条路径都补上了防回归测试
- 修复 Tab 从 Claude 切换到 Codex 后 Claude daemon 不关闭导致进程泄漏的问题：之前用户在 Tab 切换 provider 类型到 Codex 后，原 Claude daemon 会一直存活到 Tab 关闭。现在 `ModelProviderHandler` 会在 Claude → 非 Claude 切换时主动关闭 daemon；用户切回 Claude 时下条消息会自动重新启动新 daemon
- 修复多 IDE 实例下孤立进程误判的问题：之前同时打开 IDEA + PyCharm 跑 CC GUI 时，两个实例会把对方的 daemon 当成自己的孤立进程显示，「清理所有孤立进程」会误杀另一个 IDE 正在运行的对话。现在通过 `ProcessHandle.parent()` 比对当前 JVM PID，每个实例只认领自己 fork 出来的真正孤立进程
- 修复 11 处 Node.js 短生命周期子进程泄漏（L1-L11）：`PromptEnhancerHandler`、`ClaudeQueryExecutor.executeQueryStream` / `executeQuerySync`、`ClaudeSessionQueryService`、`ClaudeRewindService`、`InputHistoryHandler`、`NodeJsServiceCaller`、`BaseSDKBridge.executeStreamingCommand`、`CodexSDKBridge.getMcpServerTools`。这些路径以前都没有把 fork 出来的子进程注册到 `ProcessManager`，导致 SDK 卡死时子进程能存活到 IDE 退出，绕过关机清理。现在每处都在 `pb.start()` 后立即注册，`finally` 块中通过 `PlatformUtils.terminateProcess()` 强制终止，并对称取消注册
- 修复 `PromptEnhancerHandler` 在 SDK 卡死时永久阻塞调用线程的问题：`process.waitFor()` 没有超时，且同步 `readLine()` 读卡住的流根本无法被超时打断。改为异步消耗 stdout + 60 秒硬性超时
- 修复 `CodexSDKBridge.getMcpServerTools` 并发竞争：之前用常量 key `__codex_mcp_tools__` 注册到 `ProcessManager`，并发调用会互相覆盖 Process 引用，被覆盖的子进程无法再被取消注册。现在每次调用生成 UUID 后缀的唯一 channelId
- 修复 `daemon.js` 父进程心跳从 10s 缩短到 3s，IDE 硬崩溃后 daemon 最长存活时间从 10 秒收紧到 3 秒
- 修复流式增量中字符丢失和重复的问题：增量模式下 `computeNovelDelta` 的 `endsWith` 陈旧重放检测误判（例如 "1500" 被渲染成 "150"），且流事件尚未填充内容块时提前到达的助手快照会把整块文本重复输出一次。现在陈旧重放检测仅在累积快照模式下生效，并抑制过早的快照 delta（by @Cyber0xFE）
- 修复快照路径 delta 错误切片的问题：快照之前用朴素的 `substring(previousBlock.length)` 计算，导致 Claude 兼容 provider 发出的中途修正重写（共享前缀、中段分叉）被错误切片或静默丢弃。现在快照统一走 `resolveSnapshotDelta`，复用实时路径的 `normalizeStreamDelta` 新增/修正引擎，两条路径共享同一处真相来源
- 修复前端在流式过程中重载时新一轮回复被覆盖的问题：Java 现在发送 `onStreamStart("replay")` 复用现有助手消息，而真正的新一轮回复会追加一条全新消息，不再覆盖上一条已完成的回复（by @gadfly3173）
- 修复跨 turn 的流式状态泄漏：一次请求内的 per-block 内容/模式 map 会在多轮助手回复间残留，正常的一轮结束会把 index-0 块锁定为快照模式，并把陈旧累积器泄漏到下一轮——导致思考文本碎裂或消失、整块内容被重复输出。现在每次 `message_start` 都重置 per-block 状态（token 用量仍跨轮累积）
- 修复 `PreToolUseHook` 返回非法的 `permissionDecision: 'continue'`（不在 `HookPermissionDecision` 枚举 `allow | deny | ask | defer` 中）导致触发 SDK Zod 校验、每次工具调用都间歇性抛出 `ZodError: invalid_value` 的问题。改用 `SyncHookJSONOutput` 顶层的 `continue: true` 让行字段，覆盖全部四个非 deny 调用点（by @devlimits）
- 修复 macOS 上 JCEF 渲染残影（会话切换后残留旧像素）以及草稿附件漂移到新会话的问题。新增 `forceWebviewRepaint` 与 `useResetAttachmentsOnSessionChange` Hook，接入 clearMessages、会话切换、更新日志弹窗与横幅关闭等时机
- 修复 `killByPid` 可终止任意进程树的问题：格式错误或恶意的前端 payload 可请求杀死宿主机上任意 PID。现在加入所有权校验，仅终止当前 JVM 进程快照中存在的 PID（安全）

🔧 改进
- 新增项目级 `NodeProcessRegistry` 服务，跨所有聊天窗口（含游离窗口）聚合 Node 进程数据，实现统一管理视图
- 暴露 `ProcessManager.getActiveChannelSnapshot()`、`BaseSDKBridge.getProcessManager()`、`ClaudeSDKBridge.getCurrentDaemonBridgeForInspection()`、`DaemonBridge.getDaemonProcessForInspection()` 用于只读进程检视
- 进程面板的 daemon 标签从硬编码 "claude" 改为读取 Tab 当前 provider（claude/codex），与用户在聊天 Tab 看到的供应商完全一致
- 新增 `ProcessManager.newChannelId(prefix)` 统一生成 channelId，收编 7 个调用点
- 新增 SDK hook 返回值校验器（`permission-mode-schema.js`），在每次 hook 返回时运行，确保返回结构能通过 SDK 的 Zod 校验，防范 `permissionDecision` 类回归；并提取冻结常量 `YIELD_TO_SDK`，防止四个让行分支各自漂移
- `ClaudeRewindService` / `PromptEnhancerProcessRunner` 中区分 reader 线程异常分类（IOException = 终止时预期，RuntimeException = 真 bug，带堆栈记录）；用具名常量替换魔法数 60s / 5s
- `NodeProcessRegistry` 中用 `AtomicBoolean` 替换 `boolean[1]` 的 lambda 闭包绕过技巧，满足 Checkstyle 要求（行为等价无差异）

---

##### **2026年5月22日（v0.4.3）**

English:

✨ Features
- Add `/context` slash command for context usage visualization: shows a colored token-grid dialog with per-category breakdown and expandable detail tables for MCP tools, agents, memory files, and skills (by @gadfly3173)
- Add Codex custom environment variable configuration in Settings → Codex Provider, with protected key enforcement and 16 KB value cap (by @orwenxiang)
- Add project-level commit AI prompt configuration in Settings → Commit, independent of the global commit prompt (priority: built-in > global > project > diff)
- Restore locally attached images in history replay for both Claude and Codex sessions (by @GlMelon)
- Render `/compact` summary as a collapsible notification block matching CLI style, with expandable content and i18n support across 10 locales (by @gadfly3173)
- Add file path tooltip on hover for file links in tool blocks and markdown content, with project-relative display and fallback to absolute path (by @ywz626)
- Add configurable auto-cancel timeout for permission, plan-approval, and ask-user-question dialogs; default 30s, range 5–300s, configurable in Settings → Basic → Behavior (by @ywz626)
- Add WSL Node.js path support for Windows hosts: verify and invoke WSL-installed Node binaries without requiring a Windows-native install (by @Gazoon007)
- Add persistent user language preference with a "Follow IDE" option in Settings → Appearance; language selection now survives IDE restarts (by @gadfly3173)
- Add gpt-5.4-mini context limit (400K tokens) and model-specific pricing ($0.75/$4.50/$0.075 per 1M tokens) to avoid cost overestimation
- Add Codex expired-session-thread error pattern with bilingual i18n across 11 locales

🐛 Fixes
- Fix settings.json permission rules being bypassed by the PreToolUseHook: collapse all non-plan paths to return `continue` so the SDK evaluates Deny/Allow/Ask rules natively (by @devlimits)
- Fix settings.json permission rules not applying in plan mode; plan-mode-specific branches (ExitPlanMode, PLAN.md edit, Bash discourage) are preserved unchanged (by @devlimits)
- Fix AI-generated session titles exceeding the 50-char user-rename limit causing silent failures; AI titles now update the history list locally without going through the rename endpoint (by @devlimits)
- Fix streaming updates not rendering in deprioritized JCEF paint states (e.g. scheduled-wakeup workflows); replace `requestAnimationFrame` with `setTimeout(fn, 16)` for the streaming batching path (by @devlimits)
- Fix provider not being preserved when loading history sessions across different providers (by @GlMelon)
- Fix user-initiated request aborts being treated as errors and showing error toasts; aborts are now handled as graceful completion across the bridge, daemon, and stream adapter layers (by @GlMelon)
- Fix streaming content being overwritten by an earlier backend coalescer snapshot after stream-end; streaming content is now always preferred over the backend snapshot (by @GlMelon)
- Fix assistant messages containing command-name XML tags in code examples being incorrectly filtered or rendered as slash commands (by @gadfly3173)
- Fix Haiku model env variable mapping from incorrect `SMALL_FAST_MODEL` to `ANTHROPIC_DEFAULT_HAIKU_MODEL` (by @gadfly3173)
- Fix ContextUsageDialog autoCompactThreshold percentage calculation (by @gadfly3173)
- Fix SlashCommandJsonReader path normalization for IntelliJ VFS (by @gadfly3173)
- Fix Claude and Codex usage aggregation alignment: fix cache token double-counting and add model alias resolution (by @yadue)
- Fix UTF-8 BOM in config files causing parse failures; preserve ai-bridge cache directory during multi-instance startup (by @CoderDream)
- Fix plan-mode UI controls: `/plan` command sends as normal text in Codex mode instead of showing a warning toast; "(1M context)" suffix only shown for Claude provider (by @gadfly3173)
- Fix italic font-style causing poor readability on small screens by removing it from model/mode selectors, Mermaid placeholders, and tooltip text
- Fix Claude history fallback scan path assigning last-message timestamp to both firstTimestamp and lastTimestamp; now tracks them separately
- Fix Windows Codex taskkill parse noise after process completion (by @lrk1314)
- Fix webview package-lock.json containing a private npm mirror URL; pin registry to registry.npmjs.org
- Fix XSS bypass in MarkdownBlock catch fallback: escape raw content instead of passing to dangerouslySetInnerHTML (security)
- Fix API key and token leakage in error messages: redact Anthropic/OpenAI keys, Bearer tokens, Authorization headers, and GitHub PATs before surfacing in the UI and Java logs (security)
- Fix EnvironmentConfigurator shell invocation restricted to an allowlist of known shells to prevent tampered `$SHELL` from pointing at an arbitrary binary (security)

🔧 Improvements
- Extract `UserMessageSanitizer` utility for stripping system context tags and appended IDE context from user-facing history transcript during replay (by @GlMelon)
- Remove dead permission helpers (`shouldAutoApproveTool`, `shouldAcceptEditsTool`, `ACCEPT_EDITS_AUTO_APPROVE_TOOLS`) orphaned by the settings.json permission fix (by @devlimits)
- Improve file link tooltip implementation: extract logic into `useMarkdownFileLinkTooltip` hook, move styles to CSS, use DOM `getBoundingClientRect()` for precise positioning, and add an LRU cache (max 200 entries) to prevent memory growth in long sessions (by @ywz626)
- Add GitHub issue templates with structured required fields, bilingual (zh/en) labels, and auto-applied label rules to reduce duplicate issues
- Refactor `ContextUsageDialog`: extract a generic `DetailsTable` sub-component to consolidate four near-identical MCP/agents/memory/skills tables
- Consolidate WSL-aware node command construction across all bridge components using `NodeDetector.buildNodeScriptCommand()` helper
- Add `-PskipWebview=true` Gradle property to skip the webview build during backend-only development iterations

中文：

✨ Features
- 新增 `/context` 斜线命令，可视化上下文用量：弹出彩色 Token 网格对话框，按类别分类展示，并支持展开 MCP 工具、子代理、记忆文件和技能的详细表格（by @gadfly3173）
- 新增 Codex 自定义环境变量配置，在「设置 → Codex Provider」中管理，支持受保护 Key 校验和 16 KB 值长度上限（by @orwenxiang）
- 新增项目级提交 AI 提示词配置，可在「设置 → 提交」中独立于全局提示词进行配置（优先级：内置 > 全局 > 项目 > diff）
- 历史回放时恢复本地附件图片，Claude 和 Codex 会话均支持（by @GlMelon）
- 将 `/compact` 摘要渲染为可折叠通知块，风格与 CLI 保持一致，支持展开详细内容，并覆盖 10 种语言（by @gadfly3173）
- 在工具调用块和 Markdown 内容的文件链接上添加悬浮路径提示，显示项目相对路径，超出项目根目录时回退为绝对路径（by @ywz626）
- 新增权限对话框、计划审批对话框和「询问用户」对话框的可配置自动取消超时，默认 30 秒，范围 5–300 秒，可在「设置 → 基础 → 行为」中调整（by @ywz626）
- 新增 Windows 主机 WSL Node.js 路径支持：可使用 WSL 安装的 Node.js 二进制文件，无需安装 Windows 原生版本（by @Gazoon007）
- 新增持久化用户语言偏好设置，在「设置 → 外观」中提供「跟随 IDE」选项，语言选择在重启 IDE 后仍然生效（by @gadfly3173）
- 新增 gpt-5.4-mini 上下文限制（400K tokens）和模型专属定价（$0.75/$4.50/$0.075 per 1M tokens），避免成本高估
- 新增 Codex 会话线程过期错误模式，支持 11 种语言的双语提示

🐛 Fixes
- 修复 PreToolUseHook 绕过 settings.json 权限规则的问题：将所有非 Plan 模式路径统一返回 `continue`，由 SDK 原生评估 Deny/Allow/Ask 规则（by @devlimits）
- 修复 Plan 模式下 settings.json 权限规则不生效的问题；Plan 模式专属分支（ExitPlanMode、PLAN.md 编辑、Bash 限制）保持不变（by @devlimits）
- 修复 AI 自动生成的会话标题超过 50 字符导致重命名接口静默失败的问题；AI 标题现在直接更新本地历史列表，不再走重命名接口（by @devlimits）
- 修复 JCEF 降低优先级的绘制状态下（如定时唤醒工作流）流式更新无法渲染的问题；将流式批处理路径从 `requestAnimationFrame` 改为 `setTimeout(fn, 16)`（by @devlimits）
- 修复跨 Provider 加载历史会话时 Provider 信息丢失的问题（by @GlMelon）
- 修复用户主动中断请求被误判为错误并弹出错误 Toast 的问题；中断现在在 Bridge、Daemon 和流式适配器各层均作为正常完成处理（by @GlMelon）
- 修复流式传输结束后后端快照覆盖流式内容的问题；现在始终优先使用包含最新 delta 的流式内容（by @GlMelon）
- 修复助手消息中代码示例包含命令名 XML 标签时被错误过滤或渲染为斜线命令的问题（by @gadfly3173）
- 修复 Haiku 模型环境变量映射错误，从 `SMALL_FAST_MODEL` 改为正确的 `ANTHROPIC_DEFAULT_HAIKU_MODEL`（by @gadfly3173）
- 修复 ContextUsageDialog 中 autoCompactThreshold 百分比计算错误（by @gadfly3173）
- 修复 SlashCommandJsonReader 在 IntelliJ VFS 下路径规范化问题（by @gadfly3173）
- 修复 Claude 和 Codex 用量聚合不一致问题：修复缓存 Token 重复计算，并新增模型别名解析（by @yadue）
- 修复配置文件中 UTF-8 BOM 导致解析失败的问题；多实例启动时保留 ai-bridge 缓存目录（by @CoderDream）
- 修复 Plan 模式 UI 控件问题：Codex 模式下 `/plan` 命令改为以普通文本发送而非弹出警告 Toast；「(1M context)」后缀仅在 Claude Provider 下显示（by @gadfly3173）
- 修复在小屏幕上斜体字体影响可读性的问题，移除模型/模式选择器、Mermaid 占位符及提示文字的 italic 样式
- 修复 Claude 历史回退扫描路径将最后一条消息时间戳同时赋给 firstTimestamp 和 lastTimestamp 的问题，现在分别独立追踪
- 修复 Windows 上 Codex 完成后 taskkill 解析噪声输出问题（by @lrk1314）
- 修复 webview package-lock.json 包含私有 npm 镜像地址的问题，固定使用 registry.npmjs.org 官方源
- 修复 MarkdownBlock catch 回退路径中的 XSS 漏洞：对原始内容进行转义，而非直接传入 dangerouslySetInnerHTML（安全）
- 修复 API Key 和 Token 在错误消息中泄漏的问题：在显示到 UI 和 Java 日志前，脱敏 Anthropic/OpenAI 密钥、Bearer Token、Authorization 头及 GitHub PAT（安全）
- 修复 EnvironmentConfigurator 启动 shell 时未限制可执行文件范围的问题，现在通过白名单限制，防止被篡改的 `$SHELL` 指向任意二进制（安全）

🔧 Improvements
- 提取 `UserMessageSanitizer` 工具类，用于在历史回放时从用户消息中剥离系统上下文标签和追加的 IDE 上下文（by @GlMelon）
- 移除 settings.json 权限修复后遗留的废弃 helper（`shouldAutoApproveTool`、`shouldAcceptEditsTool`、`ACCEPT_EDITS_AUTO_APPROVE_TOOLS`）（by @devlimits）
- 改进文件链接提示实现：将逻辑提取到 `useMarkdownFileLinkTooltip` Hook，样式移至 CSS，使用 DOM `getBoundingClientRect()` 精确定位，并新增 LRU 缓存（最多 200 条），防止长会话内存增长（by @ywz626）
- 新增 GitHub Issue 模板，包含结构化必填字段、中英双语标签和自动标签规则，减少重复 Issue
- 重构 `ContextUsageDialog`：提取通用 `DetailsTable` 子组件，整合 MCP/子代理/记忆/技能四张近乎相同的表格
- 统一各 Bridge 组件中 WSL 感知的 Node 命令构建逻辑，统一使用 `NodeDetector.buildNodeScriptCommand()` helper
- 新增 `-PskipWebview=true` Gradle 属性，在纯后端迭代时跳过 Webview 构建

---

##### **2026年5月8日（v0.4.2）**

English:

✨ Features
- Add task completion toast notification, disabled by default and opt-in via Settings → Basic → Behavior; the toast shows the session title with the latest assistant answer preview (by @adminkk)
- Add "Copy AI Reference" action to the editor right-click menu for sending selected code with file path and line range context (by @JackCmd233)
- Add multi-project workspace context collection for IntelliJ workspace mode, giving AI providers awareness of subproject structure (by @gadfly3173)
- Add AI-powered session title generation using Claude Haiku after the first query completes, with a Settings → Basic → Behavior toggle (by @gadfly3173)
- Insert code snippet at the current caret position instead of always appending to the end when using "Copy AI Reference" or editor send actions
- Show execution results and permission-denial state in tool blocks for better observability
- Show the active provider name dynamically in the "AI provider connected" banner (e.g. "Codex connected" instead of always "Claude connected")

🐛 Fixes
- Fix Codex message handler causing duplicate assistant messages in new sessions and during history recovery (by @GlMelon)
- Fix batch deletion of session history causing SessionIndexManager index corruption (by @GlMelon)
- Fix Codex thinking process not being restored after provider switch (by @GlMelon)
- Fix historical record duplication and internal command message leakage (by @GlMelon)
- Fix deprecated API calls in OpenFileHandler (by @GlMelon)
- Fix editor popup action icons missing after icon refactoring (by @JackCmd233)
- Fix selection reference range formatting in the Copy AI Reference action (by @JackCmd233)
- Fix multi-instance startup causing two IDE processes to delete each other's ai-bridge extraction files (by @zxc1213)
- Fix MCP server config from ~/.claude.json not being passed to the Claude Agent SDK (by @RunfengLin815)
- Fix task completion toast showing pre-tool-call prose; now displays the final answer text from the last text block (by @gadfly3173)
- Fix drag-sort in JCEF: ensure drop event fires reliably and set correct dropEffect for move
- Fix session title listener to support multiple ChatWindow subscribers via CopyOnWriteArrayList, preventing silent event drops
- Fix sessionId input validation against path-traversal payloads in history deletion endpoints
- Fix event listener memory leaks in webview: properly clean up visibilitychange, focus, and pageshow listeners on unload
- Fix content-visibility placeholder size mismatch that caused tool-call cards to appear "stuck" mid-screen during streaming until manual scroll
- Fix streamed text being incorrectly repositioned when tool_use/tool_result blocks appeared mid-stream by switching from turn-based to boundary-based message patching
- Fix CLI Login mode mutating ~/.claude/settings.json by removing user API keys; CLI Login state is now read from plugin-owned config and the daemon is restarted on provider switch to apply the new auth mode reliably

🔧 Improvements
- Replace single-element array concurrency workaround with AtomicBoolean/AtomicReference throughout the SDK bridge layer
- Unify all editor action icons to use cc-gui-icon for a consistent visual identity
- Improve attachment handling and model resolution in ai-bridge with vision model detection
- Extract loadMcpServersConfigAsRecord helper to prevent empty MCP config from leaking into SDK options
- Remove brand icon from task completion toast for a simpler, lighter notification layout
- Improve drag-sort external drop detection to distinguish file drops from UI reorder drags; add pointer handling and touch-action CSS
- Memoize SubagentList, FileChangesList, and HistoryView list items to reduce re-renders by ~50%
- Optimize long-session rendering: switch to auto-sizing content-visibility with per-type size hints and 30-message pagination
- Eliminate 110+ unsafe `(window as any)` casts with proper TypeScript Window interface extensions and JSDoc annotations
- Extract repeated inline style objects to named module-level constants across multiple components
- Split the oversized App component into focused modules with dedicated context providers (DialogContext, SessionContext, UIStateContext, MessagesContext) and a new ChatScreen container
- Split the 400+ line useModelProviderState hook into four single-responsibility hooks (useClaudeProvider, useCodexProvider, useModelStatePersistence, useProviderSettings) for clearer state ownership
- Refactor Java bridge, webview, and ai-bridge: split oversized classes into focused single-responsibility components
- Enable Checkstyle NeedBraces rule and wrap 197 pre-existing single-line if/else bodies across 44 Java files in braces to guard against goto-fail-style edits
- Tighten Checkstyle configuration: enforce newline at end of file, line length limits, reorganize rule sections, and remove unused imports

中文：

✨ Features
- 新增任务完成 Toast 通知，默认关闭，可在「设置 → 基础 → 行为」中开启；Toast 展示会话标题与最新助手回答预览（by @adminkk）
- 在编辑器右键菜单新增「Copy AI Reference」操作，可将选中代码连同文件路径和行号范围一并发送给 AI（by @JackCmd233）
- 新增 IntelliJ 工作区（Workspace）模式下的多项目上下文收集，让 AI 感知子项目结构（by @gadfly3173）
- 新增 AI 会话标题自动生成功能，首次对话结束后使用 Claude Haiku 生成语义化标题，并在「设置 → 基础 → 行为」中提供开关（by @gadfly3173）
- 使用「Copy AI Reference」或编辑器发送操作时，代码片段插入到当前光标位置，不再始终追加到末尾
- 工具调用块新增执行结果展示，并跟踪权限拒绝状态，便于调试和观察
- AI 连接提示横幅改为动态显示当前 Provider 名称（例如切换至 Codex 时显示「Codex connected」）

🐛 Fixes
- 修复 Codex 消息处理器导致新建会话和历史恢复时出现重复助手消息的问题（by @GlMelon）
- 修复批量删除会话历史记录导致 SessionIndexManager 索引损坏的问题（by @GlMelon）
- 修复切换 Provider 后 Codex 思考过程无法恢复的问题（by @GlMelon）
- 修复历史记录重复和内部命令消息泄漏问题（by @GlMelon）
- 修复 OpenFileHandler 中废弃 API 的调用（by @GlMelon）
- 修复图标重构后编辑器弹出菜单操作图标丢失的问题（by @JackCmd233）
- 修复「Copy AI Reference」中选区引用的行号范围格式错误（by @JackCmd233）
- 修复两个 IDE 实例同时启动时互相删除对方 ai-bridge 解压文件的问题（by @zxc1213）
- 修复 ~/.claude.json 中的 MCP Server 配置未传递给 Claude Agent SDK 的问题（by @RunfengLin815）
- 修复任务完成 Toast 显示工具调用前的中间文案问题，改为显示最后一个文本块中的最终回答（by @gadfly3173）
- 修复 JCEF 中拖拽排序问题：确保 drop 事件可靠触发并为移动操作设置正确的 dropEffect
- 修复会话标题监听器，改用 CopyOnWriteArrayList 支持多个 ChatWindow 订阅，防止事件静默丢失
- 修复历史删除接口中 sessionId 输入未校验、存在路径穿越风险的安全问题
- 修复 Webview 中事件监听器内存泄漏：visibilitychange、focus、pageshow 监听器现在在页面卸载时正确清理
- 修复流式输出时 content-visibility 占位高度估算偏差导致工具调用卡片"卡"在屏幕中部、需手动滚动才能恢复的问题
- 将消息打补丁逻辑从基于 turn 改为基于边界（boundary），修复工具卡片中途出现时流式文本错位的问题
- 修复 CLI Login 模式会修改 ~/.claude/settings.json 删除用户 API Key 的问题；CLI Login 状态改由插件自有配置维护，并在切换 Provider 时重启守护进程以可靠应用新认证模式

🔧 Improvements
- 将 SDK Bridge 层中的单元素数组并发变通方案替换为 AtomicBoolean/AtomicReference
- 统一所有编辑器操作图标为 cc-gui-icon，提供一致的视觉标识
- 改进 ai-bridge 中的附件处理和模型解析逻辑，新增视觉模型检测
- 提取 loadMcpServersConfigAsRecord 工具函数，避免空 MCP 配置被错误传入 SDK 选项
- 移除任务完成 Toast 中的品牌图标，布局更简洁轻量
- 改进拖拽排序的外部文件检测逻辑，区分文件拖入与 UI 排序操作，并补充 pointer 事件处理和 touch-action CSS
- 对 SubagentList、FileChangesList、HistoryView 列表项进行记忆化优化，减少约 50% 的不必要重渲染
- 优化长会话渲染：content-visibility 改为自动尺寸估算，并按消息类型提供尺寸提示，配合 30 条消息分页
- 消除 110+ 处不安全的 `(window as any)` 类型断言，改用正确的 TypeScript Window 接口扩展和 JSDoc 注解
- 将多个组件中的重复内联样式对象提取为模块级命名常量
- 拆分过大的 App 组件为多个聚焦模块，新增 DialogContext / SessionContext / UIStateContext / MessagesContext 上下文以及 ChatScreen 容器组件
- 将 400+ 行的 useModelProviderState Hook 拆分为四个单一职责 Hook（useClaudeProvider、useCodexProvider、useModelStatePersistence、useProviderSettings），状态归属更清晰
- 重构 Java Bridge、Webview 及 ai-bridge：拆分过大的类为单一职责的聚焦组件
- 启用 Checkstyle NeedBraces 规则，并在 44 个 Java 文件中为 197 处单行 if/else 补全花括号，防止未来编辑出现 goto-fail 式漏洞
- 收紧 Checkstyle 配置：强制文件末尾换行、行长度限制，重新组织规则分组，移除无用 import

---

##### **2026年5月6日（v0.4.1）**

English:

✨ Features
- Add runtime provider switcher: switch between providers without restarting the session
- Add multi-provider support for prompt enhancer with dedicated settings UI
- Add commit AI provider configuration in settings
- Add clickable file path and class name links in markdown content for quick navigation
- Add Xiaomi MiMo model icon support and update provider presets
- Show Agent (subagent) process details in task blocks
- Restore persisted Codex session history on startup
- Surface sponsor support and community recommendations in the community settings page
- Keep SDK version updates reachable from JCEF-based settings UI
- Add lightweight reusable session templates for creating pre-configured sessions

🐛 Fixes
- Fix startup crash on IDEs that lack the reworked terminal menu
- Fix scroll position jump caused by context propagation in the message list
- Fix scroll jump triggered by subagent status updates via context re-rendering
- Prevent replayed stream chunks from duplicating synced assistant output
- Suppress redundant [MESSAGE] events for streaming text-only assistant messages in ai-bridge
- Serve custom UI fonts via JCEF resource handler instead of base64 embedding, fixing font rendering on certain platforms

⚡ Performance
- Reduce chat rendering bundle overhead for faster initial load
- Make history cleanup safer and faster with improved session lifecycle handling

🔧 Improvements
- Unify Codex history normalization via HistoryMessage utility, removing duplicated conversion logic
- Preserve in-flight chat state across delayed sync to prevent message loss during rapid interactions
- Keep history usable when stored sessions disappear from disk instead of showing empty state
- Keep tool headers collapsed by default while preserving individual expansion state

中文：

✨ Features
- 新增运行时 Provider 切换器：无需重启会话即可在不同 Provider 间切换
- 新增增强提示词的多 Provider 支持，附带专属设置界面
- 新增设置中的提交 AI Provider 配置
- 新增 Markdown 内容中的可点击文件路径和类名链接，支持快速导航
- 新增小米 MiMo 模型图标支持并更新 Provider 预设
- 展示 Agent（子代理）进程详情信息
- 启动时恢复 Codex 持久化会话历史
- 在社区设置页面展示赞助商支持和社区推荐
- JCEF 设置界面中保持 SDK 版本更新入口可达
- 新增轻量级可重用会话模板，用于创建预配置会话

🐛 Fixes
- 修复缺少重构终端菜单的 IDE 上启动崩溃问题
- 修复消息列表中上下文传播导致的滚动位置跳动
- 修复子代理状态更新通过上下文重渲染触发的滚动跳动
- 防止重放的流式 chunk 导致已同步的助手消息重复
- 抑制 ai-bridge 中流式纯文本助手消息的冗余 [MESSAGE] 事件
- 通过 JCEF 资源处理器提供自定义 UI 字体（替代 base64 嵌入），修复特定平台字体渲染问题

⚡ Performance
- 减少聊天渲染 bundle 体积，加快初始加载速度
- 改进会话生命周期处理，使历史清理更安全、更快速

🔧 Improvements
- 通过 HistoryMessage 工具统一 Codex 历史规范化，消除重复的转换逻辑
- 在延迟同步期间保留进行中的聊天状态，防止快速交互时消息丢失
- 当磁盘上的存储会话消失时保持历史可用，避免显示空白状态
- 工具头部默认折叠，同时保留各条目独立的展开状态

---

##### **2026年4月24日（v0.4）**

English:

✨ Features
- Add console and Terminal selection sending: send selected Run/Debug console text or Terminal text directly into the chat input, with IntelliJ 2024.3+ terminal compatibility and localized action labels
- Add editor tab file-path sending: quickly send the current editor tab path to CC GUI from tab actions
- Add UI font configuration: configure chat/webview font family and size from settings, with IDE font fallback and persisted appearance preferences
- Improve history browsing: add session ID copy controls, file size display, and lite-read / mtime-driven incremental scanning for faster Claude and Codex session loading
- Update model options: add GPT-5.5 support, restore GPT-5.2 as a selectable option, and refine search-style tool expansion affordances

🐛 Fixes
- Fix streaming message duplication, content loss, and stream-end race conditions by hardening raw-block consistency, always forwarding assistant deltas, and coordinating `onStreamEnd` with message updates
- Fix XML tag rendering to match CLI behavior and handle structured MCP output correctly in Codex tool results
- Fix custom Node.js executable validation so invalid saved paths are rejected before bridge startup
- Fix history lite-read edge cases including batch indexing, thread safety, UUID normalization, and session index schema handling
- Fix build cache invalidation by declaring ai-bridge files as Gradle task inputs
- Fix provider model mapping persistence by constraining saved mapping fields to supported values

⚡ Performance
- Speed up session list loading with shared lite readers, indexed metadata, file mtime checks, and incremental refresh paths for Claude and Codex histories

🔧 Improvements
- Add regression coverage for console/terminal selection sending, streaming callbacks, raw block consistency, lite readers, font settings, provider mapping, and Node path validation
- Extract shared helpers for Codex JSON string handling, selection text normalization, JCEF browser font injection, and UI font resolution
- Refresh related i18n strings across supported locales for new actions, settings, history labels, and model/provider UI copy

中文：

✨ Features
- 新增控制台与 Terminal 选中文本发送能力：可将 Run/Debug 控制台或 Terminal 中的选中文本直接发送到聊天输入框，并兼容 IntelliJ 2024.3+ 新版 Terminal，同时补齐本地化动作文案
- 新增编辑器标签页发送文件路径动作：可从标签页操作中快速把当前文件路径发送到 CC GUI
- 新增 UI 字体配置：支持在设置中配置聊天/webview 字体族与字号，自动回退 IDE 字体并持久化外观偏好
- 优化历史记录浏览：新增会话 ID 复制、文件大小展示，以及基于 lite-read 和 mtime 的增量扫描，加快 Claude 与 Codex 会话加载
- 更新模型选项：新增 GPT-5.5 支持，恢复 GPT-5.2 可选项，并优化搜索类工具的展开视觉表现

🐛 Fixes
- 修复流式消息重复、内容丢失和流结束竞态：强化 raw block 一致性，始终转发 assistant 增量，并协调 `onStreamEnd` 与消息更新时序
- 修复 XML 标签渲染与 CLI 行为不一致的问题，并正确处理 Codex 工具结果中的结构化 MCP 输出
- 修复自定义 Node.js 可执行文件校验，避免无效的已保存路径进入 bridge 启动流程
- 修复历史 lite-read 的批量索引、线程安全、UUID 规范化和会话索引 schema 边界问题
- 修复构建缓存失效问题，将 ai-bridge 文件声明为 Gradle 任务输入
- 修复 Provider 模型映射持久化，只保存受支持的映射字段值

⚡ Performance
- 通过共享 lite reader、索引元数据、文件 mtime 检查和增量刷新路径，加快 Claude 与 Codex 历史会话列表加载

🔧 Improvements
- 补充控制台/Terminal 选中文本发送、流式回调、raw block 一致性、lite reader、字体设置、Provider 映射和 Node 路径校验等回归测试
- 抽取 Codex JSON 字符串处理、选中文本规范化、JCEF 浏览器字体注入和 UI 字体解析等共享工具
- 更新新动作、设置项、历史标签以及模型/Provider UI 文案在多语言中的翻译

---

##### **2026年4月17日（v0.3.5）**

English:

✨ Features
- Simulate Claude CLI client identity in API requests: send CLI-style headers and environment to Claude SDK child processes, improve compatibility for local, managed, and direct Anthropic/Bedrock flows
- Upgrade Claude model catalog: add Claude Opus 4.7 and move Claude Sonnet 4.6 / Opus 4.6 / Opus 4.7 entries to 1M context windows, with backward-compatible legacy model ID normalization

🐛 Fixes
- Fix duplicated text and thinking blocks during streaming: stop forwarding deduplicated backend deltas, improve backend/frontend block merge logic, and add regression coverage for repeated-content cases
- Fix assistant messages from recently ended streams or restored history being merged into the wrong turn
- Fix model selection and provider state synchronization for legacy Claude model IDs, with updated tests around provider/model handling

🔧 Improvements
- Update build workflow and artifact handling for release packaging
- Refresh model labels, icons, and localized provider/model copy across all supported locales

中文：

✨ Features
- 新增 Claude CLI 客户端身份模拟：向 Claude SDK 子进程传递 CLI 风格的请求头和环境变量，提升本地配置、托管配置以及直连 Anthropic/Bedrock 场景下的兼容性
- 升级 Claude 模型目录：新增 Claude Opus 4.7，并将 Claude Sonnet 4.6 / Opus 4.6 / Opus 4.7 全部升级为 1M 上下文窗口，同时兼容旧版模型 ID

🐛 Fixes
- 修复流式输出时文本块和 thinking 块重复的问题：后端去重分支不再继续向前端转发重复增量，前后端同时加强 block 合并逻辑，并补充重复内容回归测试
- 修复刚结束的流式消息或恢复历史后的助手消息被错误合并到其他轮次的问题
- 修复旧版 Claude 模型 ID 下的模型选择与 Provider 状态同步问题，并补充相关测试

🔧 Improvements
- 升级构建工作流与产物处理流程，改进发布打包稳定性
- 更新所有支持语言中的模型名称、图标和 Provider/Model 相关文案

---

##### **2026年4月9日（v0.3.4）**

English:

✨ Features
- Add bundled Claude CLI slash commands to the registry (`/batch`, `/claude-api`, `/debug`, `/loop`, `/simplify`, `/update-config`) and unify local command handling across new-session, resume, and plan flows
- Add Brazilian Portuguese (`pt-BR`) locale and update related translations
- Show response duration beneath completed assistant messages, with updated localized labels across all supported locales

🐛 Fixes
- Fix WebView freezing on `Ctrl+C` by moving clipboard read/write off the CEF browser thread
- Align permission mode hooks and tool approval behavior with Claude CLI: enforce plan-mode approvals correctly, auto-approve Agent/Task in plan mode, allow `PLAN.md` edits, and tighten MultiEdit/path validation
- Fix duplicate text and thinking blocks during streaming merge by deduplicating cumulative snapshots on both backend and frontend, with added unit tests
- Fix chat text size inconsistency by reusing the editor font size variable
- Fix copy button visibility for tool-only assistant messages and merge assistant messages correctly across `tool_result`-only boundaries

🔧 Improvements
- Make the response duration label more conversational across all locales

中文：

✨ Features
- 新增 Claude CLI 内置斜杠命令注册：支持 `/batch`、`/claude-api`、`/debug`、`/loop`、`/simplify`、`/update-config`，并统一新会话、恢复会话与计划模式下的本地命令处理逻辑
- 新增巴西葡萄牙语（`pt-BR`）界面语言，并补充相关翻译
- 在已完成的助手消息下方显示响应耗时，并同步更新所有支持语言中的本地化文案

🐛 Fixes
- 修复 `Ctrl+C` 复制时 WebView 卡顿的问题：将剪贴板读写移出 CEF 浏览器线程
- 修复权限模式和工具审批行为与 Claude CLI 不一致的问题：正确执行计划模式审批、在计划模式下自动批准 Agent/Task、允许编辑 `PLAN.md`，并加强 MultiEdit 与路径校验
- 修复流式合并过程中重复出现文本块和 thinking 块的问题：在前后端同时对累积快照做去重，并补充单元测试
- 修复聊天文本字号与编辑器不一致的问题，改为复用编辑器字体大小变量
- 修复仅包含工具调用的助手消息仍显示复制按钮的问题，并正确跨 `tool_result` 边界合并连续的助手消息

🔧 Improvements
- 优化所有语言中的响应耗时文案，使表达更自然、更口语化

---

##### **2026年4月1日（v0.3.3）**

English:

✨ Features
- Add SDK version selector with remote/fallback version lists, version comparison, and rollback warnings; add unit tests for versioning and provider management
- Add Codex CLI Login virtual provider: reads ~/.codex/config.toml and auth.json with explicit user authorization; gate Codex MCP server access behind local config authorization; add i18n translations for all 9 locales
- Add EditToolBlock with LCS-based diff display, line number navigation, and click-to-jump; add EditToolGroupBlock for batch edit display with scrollable list; integrate IDEA file open/refresh/diff actions
- Add diff theme system with 4 modes (follow IDE / editor / light / soft-dark) and compact dropdown selector
- Add MCP tool name and input normalization for edit_file/write_file tools
- Add streaming heartbeat (10s) to prevent false stall detection during tool execution; add sequence numbers to discard stale updateMessages snapshots
- Add settings toggles for AI commit message generation and status bar widget visibility, persisted with restart-required toast
- Enhance Codex mode task plan and sub-agent display; fix duplicate tool call rendering
- Add pre-React callback buffering for early window bridge messages; persist tab session state across IDE restarts
- Add preserveLatestMessagesOnShrink for Codex conversation compaction

🐛 Fixes
- Fix stream reliability for long sessions: adaptive JCEF throttling (500ms–5s interval based on payload size), 45s stream stall watchdog that auto-fires onStreamEnd when JCEF silently drops the signal, debounce scroll-to-bottom with rAF
- Fix watchdog incorrectly reloading webview during active streaming: extend heartbeat timeout to 3 minutes during streaming; replay onStreamStart to frontend after reload; add 15s safety timeout for session transition guard
- Fix stale rAF updateMessages overwriting final state after stream ends: add cancellation mechanism and strip __turnId from streaming messages
- Fix assistant messages from different streaming turns being incorrectly merged: reorder merge/filter pipeline to keep turns separated by hidden boundary messages
- Fix Codex session ID mismatch: use UUID from session_meta.id as canonical ID; fix filename matching from startsWith to contains for UUID-embedded filenames; strip system XML tags from user messages before title extraction
- Fix Codex history file too large causing messages not to display in real time after restoring history #kyon777
- Fix ChatInputBox dropdown crashing when icon values are not strings; safely handle inline SVG icons for @ file/folder completions #gadfly3173 (#820)
- Fix tool window and detached session cleanup: ensure tabs own ClaudeChatWindow disposal; route tool-window UI through ToolWindowManager; add project-scoped cleanup for detached sessions #gadfly3173 (#795)
- Fix hardcoded diff colors in EditToolGroupBlock to use CSS variables
- Hide transient internal tool names after streaming completes

⚡ Performance
- Coalesce updateMessages via rAF in frontend to avoid parsing large JSON payloads on every 50ms push, eliminating the "fake freeze" symptom for long sessions
- Adaptive JCEF throttling in StreamMessageCoalescer: scale update interval based on payload size to prevent IPC saturation

🔧 Improvements
- Extract tool name/input normalization and invocation tracking from codex-event-handler into dedicated codex-tool-normalization.js module
- Refactor diff theme selector from card-style buttons to compact dropdown; move section after editor font for better layout flow; fix diff row background not filling full width
- Replace Swing JFileChooser with IntelliJ FileChooser API for skill file selection, with project base path as initial directory
- Extract shared normalizeTodoStatus/RawTodoItem into todoShared.ts; tighten codex-event-handler isError detection to avoid false positives
- Security: add semver pattern validation in DependencyManager to prevent npm install argument injection; strip exception details from user-facing error messages; use injected settingsService in ProjectConfigHandler to avoid resource leaks; add Javadoc security note to CodexSettingsManager clarifying JWT payload is decoded without signature verification

中文：

✨ Features
- 新增 SDK 版本选择器：支持远程/本地回退版本列表、版本对比和回滚警告，新增版本管理和 Provider 单元测试
- 新增 Codex CLI Login 虚拟 Provider：读取 ~/.codex/config.toml 和 auth.json，需用户明确授权；Codex MCP 服务器访问受本地配置授权限制；更新 9 种语言国际化翻译
- 新增 EditToolBlock：基于 LCS 算法展示差异、支持行号显示和点击跳转；新增 EditToolGroupBlock 批量编辑展示（可滚动列表）；集成 IDEA 文件打开/刷新/差异对比功能
- 新增 Diff 主题系统：4 种模式（跟随 IDE / 编辑器 / 浅色 / 柔和深色），选择器改为紧凑下拉框
- 新增 MCP 工具名称和输入规范化（支持 edit_file/write_file）
- 新增流式心跳（10s）防止工具执行期间误判流卡死；新增序列号机制丢弃过期的 updateMessages 快照
- 新增 AI 提交消息生成和状态栏 Widget 显示的设置开关，重启后生效
- 增强 Codex 模式任务计划与子代理展示，修复工具调用重复渲染
- 新增 React 初始化前的回调缓冲机制，防止早期窗口桥接消息丢失；跨 IDE 重启持久化 Tab 会话状态
- 新增 Codex 对话压缩时保留最新消息（preserveLatestMessagesOnShrink）

🐛 Fixes
- 修复长会话流式可靠性及 UI 卡顿：StreamMessageCoalescer 自适应 JCEF 节流（500ms–5s 动态调整），新增 45s Stream Watchdog（JCEF 静默丢失信号时自动触发 onStreamEnd），使用 rAF 防抖 scroll-to-bottom
- 修复流式传输期间看门狗误判并重载 WebView：流式过程中心跳超时延长至 3 分钟；WebView 重载后重放 onStreamStart 恢复状态；会话切换守卫添加 15s 安全超时防止永久阻塞
- 修复流结束后 rAF updateMessages 过期快照覆盖最终状态：新增取消机制，从流式消息中去除 __turnId
- 修复不同流式轮次的助手消息被错误合并：重排合并/过滤管道，以隐藏边界消息正确隔离轮次
- 修复 Codex 会话 ID 不匹配：使用 session_meta.id 的 UUID 作为标准会话 ID；文件名匹配从 startsWith 改为 contains 以支持 UUID 内嵌文件名；标题提取前去除系统 XML 标签
- 修复 Codex 历史文件过大导致恢复历史后继续对话时消息不实时显示 #kyon777
- 修复 ChatInputBox 下拉列表在图标值非字符串时崩溃，安全处理 @ 文件/文件夹补全的 SVG 图标 #gadfly3173 (#820)
- 修复工具窗口和分离会话资源泄漏：确保 Tab 持有 ClaudeChatWindow 销毁权，通过 ToolWindowManager 路由 UI 操作，项目关闭时清理分离会话 #gadfly3173 (#795)
- 修复 EditToolGroupBlock 中硬编码差异颜色，改为 CSS 变量
- 流式传输结束后隐藏内部工具名称

⚡ Performance
- 前端通过 rAF 合并 updateMessages 调用，避免每 50ms 解析大型 JSON 负载，消除长会话"假卡死"现象
- StreamMessageCoalescer 自适应 JCEF 节流：根据负载大小动态调整更新间隔，防止 IPC 饱和

🔧 Improvements
- 从 codex-event-handler 提取工具名称/输入规范化及调用跟踪到独立的 codex-tool-normalization.js 模块
- 重构 Diff 主题选择器：卡片式按钮改为紧凑下拉框；调整布局位置至编辑器字体选项之后；修复差异行背景不充满全宽的问题
- 技能文件选择改用 IntelliJ FileChooser API，以项目根目录为初始路径，替换 Swing JFileChooser
- 提取共享的 normalizeTodoStatus/RawTodoItem 到 todoShared.ts；收紧 codex-event-handler isError 检测，避免误报
- 安全加固：DependencyManager 新增 semver 格式校验防止 npm install 参数注入；用户侧错误消息去除异常堆栈详情；ProjectConfigHandler 改用注入的 settingsService 避免资源泄漏；为 CodexSettingsManager 添加 Javadoc 安全说明（JWT payload 仅解码不验签，不可用于授权决策）

---

##### **2026年3月25日（v0.3.2）**

English:

✨ Features
- Add provider runtime state detection: introduce getClaudeRuntimeState() to determine access mode (managed/local/cli_login/inactive); limit proxy/TLS env injection to local and cli_login modes only; track and clear injected env vars on each setupApiKey() call to prevent stale value leaks
- Rename ANTHROPIC_DEFAULT_HAIKU_MODEL → ANTHROPIC_SMALL_FAST_MODEL across provider presets, ProviderDialog, types and model state hooks; keep legacy key in CLAUDE_MODEL_MAPPING_ENV_KEYS for backward compatibility

🐛 Fixes
- Fix provider model mapping section always hidden: set showModelMappingSection to always true; return CUSTOM_PROXY_PRESET_ID for unrecognized proxy endpoints to keep model mapping enabled for third-party configurations
- Fix terminal monitor EDT threading and lifecycle leaks: avoid blocking widget discovery on EDT, bind monitor listeners to project and widget lifecycles to prevent leaks across disposal and multi-project usage #gadfly3173 (#774)
- Fix scrollbar cursor showing I-beam instead of arrow: move cursor:text from .messages-container to .markdown-content; retain I-beam on code content via targeted rules on pre/code #jhaan83 (#767)
- Fix session index corruption from invalid Unicode titles: prevent malformed session index writes when title contains invalid Unicode characters #gadfly3173 (#769)
- Fix permission watcher thread not stopping promptly on disposal: interrupt watcher thread on stop and handle InterruptedException for clean shutdown (#781)

⚡ Performance
- Optimize streaming and UUID sync: add StreamDeltaThrottler to batch rapid stream deltas before forwarding to webview; replace full session history load with getLatestUserMessage for UUID sync; add patchMessageUuid webview callback for targeted UUID patching; add active request tracking in DaemonBridge with extended heartbeat timeout

🔧 Improvements
- Add unit tests for StreamDeltaThrottler, DaemonBridge, and MessageJsonConverter
- Remove unused CursorHandler
- Update action icons with unified cc-gui-icon.svg for SendSelection, QuickFix, and SendFilePath actions; redesign cc-gui-icon.svg with new visual style
- Rename "Send to CCG" to "Send File Path to CC GUI" across all 9 languages; rename CCG → CC GUI in all i18n message strings

中文：

✨ Features
- 新增 Provider 运行时状态检测：引入 getClaudeRuntimeState() 判断访问模式（managed/local/cli_login/inactive），仅在 local 和 cli_login 模式下注入代理/TLS 环境变量，每次 setupApiKey() 调用时清除已注入变量防止旧值泄漏
- 重命名 ANTHROPIC_DEFAULT_HAIKU_MODEL → ANTHROPIC_SMALL_FAST_MODEL，覆盖 Provider 预设、ProviderDialog、类型和模型状态 hooks；在 CLAUDE_MODEL_MAPPING_ENV_KEYS 中保留旧 key 以兼容旧版

🐛 Fixes
- 修复 Provider 模型映射区域始终隐藏：强制 showModelMappingSection 为 true；对无法识别的代理端点返回 CUSTOM_PROXY_PRESET_ID，确保第三方代理配置下模型映射保持启用
- 修复终端监控器 EDT 线程问题及生命周期泄漏：避免在 EDT 上阻塞 Widget 发现，将监控器监听器绑定至项目和 Widget 生命周期，防止多项目场景下的内存泄漏 #gadfly3173 (#774)
- 修复滚动条光标显示为输入光标而非箭头：将 cursor:text 从 .messages-container 移至 .markdown-content，仅通过 pre/code 选择器在代码内容上保留输入光标 #jhaan83 (#767)
- 修复会话索引因无效 Unicode 标题导致写入损坏：防止标题含无效 Unicode 字符时产生格式错误的会话索引写入 #gadfly3173 (#769)
- 修复权限监视器线程在销毁时无法及时停止：停止时中断监视器线程并处理 InterruptedException，确保干净关闭 (#781)

⚡ Performance
- 优化流式传输和 UUID 同步：新增 StreamDeltaThrottler 批处理快速流增量后再转发至 webview；使用 getLatestUserMessage 替代全量历史加载进行 UUID 同步；新增 patchMessageUuid webview 回调实现精确 UUID 修补；DaemonBridge 新增活跃请求跟踪并延长心跳超时

🔧 Improvements
- 新增 StreamDeltaThrottler、DaemonBridge、MessageJsonConverter 单元测试
- 移除未使用的 CursorHandler
- 统一使用新版 cc-gui-icon.svg 更新 SendSelection、QuickFix、SendFilePath 操作图标；重新设计 cc-gui-icon.svg 视觉风格
- 将"Send to CCG"重命名为"Send File Path to CC GUI"，9 种语言全部更新；将 i18n 消息字符串中 CCG 统一重命名为 CC GUI

---

##### **2026年3月23日（v0.3.1）**

English:

✨ Features
- Add CLI Login provider: delegate authentication to Claude SDK's native OAuth flow, with account info display and authorize/revoke dialogs in ProviderList; update i18n across 9 languages
- Add provider deactivation support: deactivateClaudeProvider() sets current provider to empty string, add confirmation dialogs for switching to/from local provider, simplify settings UI by integrating provider info into ProviderList
- Add Korean language support #KimTibber

🐛 Fixes
- Fix UI stuck in responding/thinking state: resolve multiple race conditions in DaemonBridge, ClaudeMessageHandler, StreamMessageCoalescer, and streamingCallbacks.ts that left the frontend permanently stuck after stream completion or error
- Fix race condition where last streaming assistant message is lost: move ref cleanup into setMessages updater body in onStreamEnd, add fallback recovery path via message-level markers #gadfly3173
- Fix JCEF WebView showing incorrect cursor types on macOS: add CefDisplayHandler to map Chromium cursor changes to Swing cursors (#753) #yogendrasinghx
- Fix Codex history initial load returning fewer sessions than refresh: replace unreliable root-dir timestamp check with file-count comparison #gadfly3173
- Fix MSYS2/Git Bash path conversion: handle ~, /home/\<user\>, /tmp, /dev/null mappings; consolidate temp directory resolution into PlatformUtils.getTempDirectory() #gadfly3173
- Fix node path validation regression: reject invalid saved node paths and keep bridge state in sync #gadfly3173
- Fix plugin installation and UI interaction reliability: support versioned plugin directories, prevent thinking block expansion state being overridden, enqueue dialog requests to avoid losing follow-ups #hpstream
- Rename "Auto Open File" label to "Send Opened File Path" across all 8 locales to accurately describe behavior (#693) #gadfly3173

🔧 Improvements
- Large-scale backend refactoring: split ClaudeSDKBridge (1600+ lines) into 12 focused classes, DiffHandler into 7 modules, ClaudeSession into SessionContextService/SessionProviderRouter/SessionSendService/SessionCallbackFacade/SessionMessageOrchestrator, PermissionService into dedicated modules, SlashCommandRegistry into 6 focused classes with unit tests, PersistentQueryService and ChatInputBox hooks into focused modules, CodexHistoryReader into 4 focused modules
- Reorganize Java package structure by domain: action/dev, action/editor, action/tab, action/vcs, ui/detached, ui/toolwindow, i18n, permission, session, settings, skill
- Reorganize handler classes into domain subpackages: handler/core, handler/file, handler/history, handler/provider
- Normalize model resolution and env config handling: keep canonical model ID in Java session state, add normalizeProviderEnvForSave/sanitizeProviderJsonConfig helpers, add unit tests
- Extract CursorHandler and throttle mousemove listener with requestAnimationFrame
- Translate Chinese comments and JSDoc to English across 14 files for international collaboration
- Rename plugin ID and project name to idea-claude-code-gui; update build.gradle, plugin.xml, and settings.gradle

中文：

✨ Features
- 新增 CLI Login Provider：通过 Claude SDK 原生 OAuth 流程完成认证，ProviderList 显示账户信息及授权/撤销对话框，更新 9 种语言 i18n
- 新增 Provider 停用支持：deactivateClaudeProvider() 将当前 Provider 置为空字符串，切换本地 Provider 时显示确认对话框，将 Provider 信息集成至 ProviderList 简化设置界面
- 新增韩语支持 #KimTibber

🐛 Fixes
- 修复 UI 卡在"响应中/思考中"状态：修复 DaemonBridge、ClaudeMessageHandler、StreamMessageCoalescer 及 streamingCallbacks.ts 中多处竞态条件，防止流结束或报错后前端永久卡死
- 修复流结束时最后一条助手消息丢失的竞态问题：将 ref 清理移至 setMessages updater 内，添加基于消息级别标记的兜底恢复路径 #gadfly3173
- 修复 JCEF WebView 在 macOS 上光标类型不正确：新增 CefDisplayHandler 将 Chromium 光标变化映射为 Swing 光标 (#753) #yogendrasinghx
- 修复 Codex 历史记录首次加载比刷新少会话：将不可靠的根目录时间戳检查改为文件数量比较 #gadfly3173
- 修复 MSYS2/Git Bash 路径转换：处理 ~、/home/\<user\>、/tmp、/dev/null 映射；将临时目录解析统一至 PlatformUtils.getTempDirectory() #gadfly3173
- 修复 Node 路径验证回归：拒绝保存无效路径并同步 Bridge 状态 #gadfly3173
- 修复插件安装和 UI 交互可靠性：支持带版本号的插件目录、防止 thinking block 展开状态被覆盖、将对话框请求入队避免丢失 #hpstream
- 将"Auto Open File"标签重命名为"Send Opened File Path"，8 种语言全部更新，准确描述功能行为 (#693) #gadfly3173

🔧 Improvements
- 大规模后端重构：ClaudeSDKBridge（1600+ 行）拆分为 12 个聚焦类、DiffHandler 拆分为 7 个模块、ClaudeSession 拆分为 SessionContextService/SessionProviderRouter/SessionSendService/SessionCallbackFacade/SessionMessageOrchestrator、PermissionService 拆分为独立模块、SlashCommandRegistry 拆分为 6 个聚焦类并附单元测试、PersistentQueryService 和 ChatInputBox 拆分为聚焦 hooks、CodexHistoryReader 拆分为 4 个聚焦模块
- 按领域重组 Java 包结构：action/dev、action/editor、action/tab、action/vcs、ui/detached、ui/toolwindow、i18n、permission、session、settings、skill
- 将 handler 类重组为领域子包：handler/core、handler/file、handler/history、handler/provider
- 规范化模型解析和环境变量配置：Java 侧保留规范 model ID，新增 normalizeProviderEnvForSave/sanitizeProviderJsonConfig 辅助函数，补充单元测试
- 提取 CursorHandler，并使用 requestAnimationFrame 节流 mousemove 监听
- 将 14 个文件中的中文注释和 JSDoc 统一翻译为英文，提升国际协作体验
- 重命名插件 ID 和项目名称为 idea-claude-code-gui，同步更新 build.gradle、plugin.xml 和 settings.gradle

---

##### **2026年3月16日（v0.3）**

English:

✨ Features
- Add file context placeholder with enable confirmation popover in ContextBar: when autoOpenFile is disabled, show a dashed placeholder button; clicking it displays a confirmation popover to re-enable file context tracking, with i18n support for 8 locales
- Replace raw error with friendly provider-not-configured card: show an amber-toned warning card with settings icon and "Go to Provider Settings" button when no API key is set, improving first-run experience

🐛 Fixes
- Fix active sessions being interrupted when a single request exceeds 30 minutes: add activeTurnCount tracking, runtime absolute lifetime cap (6 hours), and improved turn lifecycle safety (#672) #JackCmd233
- Fix token usage tracking in streaming multi-turn conversations: properly accumulate usage across turns instead of resetting, remove conflicting emission logic (#686)
- Fix CRLF/LF line ending mismatch in diff review on Windows: try LF↔CRLF conversion when exact match fails, extend dialogShower registration wait timeout (#687) #gadfly3173
- Fix session title data loss from race conditions: use atomic write (tmp + rename) for session titles, add ReentrantLock to serialize concurrent operations, preserve existing titles during full scan
- Fix Codex session transition guard on history restore: clear transition state when restoring session to unblock subsequent history message calls

🔧 Improvements
- Extract shared ProviderModelIcon component and modelIconMapping utility: support 19 model vendors (Qwen, DeepSeek, Kimi, Mistral, Meta, etc.) with pattern-based model ID to vendor icon resolution, replace duplicated ProviderIcon switch statements across 5 files
- Extract line-ending normalization helper findLineEndingVariant() to eliminate duplicated CRLF/LF conversion logic, add no-op fast path, extract magic numbers to named constants

中文：

✨ Features
- 上下文栏新增文件上下文占位符及启用确认弹窗：autoOpenFile 关闭时显示虚线占位按钮，点击后弹出确认窗口重新启用文件上下文跟踪，支持 8 种语言国际化
- 未配置 Provider 时显示友好提示卡片：用琥珀色警告卡片替代默认红色错误信息，包含设置图标和「前往 Provider 设置」按钮，优化首次使用体验

🐛 Fixes
- 修复单次请求超过 30 分钟时程序打断正在运行的会话：添加 activeTurnCount 跟踪、运行时绝对生命周期上限（6 小时）及改进的 turn 生命周期安全管理 (#672) #JackCmd233
- 修复流式多轮对话中 Token 用量统计错误：正确累积各 turn 用量而非重置，移除冲突的发射逻辑 (#686)
- 修复 Windows 上 Diff Review 因 CRLF/LF 换行符不匹配无法打开：精确匹配失败时尝试 LF↔CRLF 转换，延长 dialogShower 注册等待超时 (#687) #gadfly3173
- 修复会话标题因竞态条件丢失：使用原子写入（tmp + rename）保存会话标题，添加 ReentrantLock 序列化并发操作，全量扫描时保留已有标题
- 修复 Codex 会话恢复时 transition guard 阻塞：恢复会话状态时清除 transition 状态以解除后续 history message 调用阻塞

🔧 Improvements
- 提取共享 ProviderModelIcon 组件及 modelIconMapping 工具：支持 19 家模型厂商（Qwen、DeepSeek、Kimi、Mistral、Meta 等）基于 pattern 的模型 ID 到厂商图标解析，替换 5 个文件中重复的 ProviderIcon switch 语句
- 提取换行符规范化辅助函数 findLineEndingVariant()，消除重复的 CRLF/LF 转换逻辑，添加无操作快速路径，将魔数提取为命名常量

---

##### **2026年3月15日（v0.2.9）**

English:

✨ Features
- Rename project to CC GUI (originally Claude Code GUI) to mitigate trademark risks, update plugin ID and icons
- Change default Codex sandbox mode to danger-full-access to reduce friction for commands requiring broader permissions (e.g. adb, docker)
- Add GitHub repository section to community settings page with copy-to-clipboard URL support
- Default autoOpenFile to disabled (previously enabled by default)

🐛 Fixes
- Fix daemon zombie node processes consuming 100% CPU: add force-exit timeout, parent-process monitoring, and session idle cleanup (#634) #3499623985
- Fix streaming assistant placeholder being lost during updateMessages: add turn ID tracking to isolate streaming messages across Java snapshot races (#650)
- Fix Codex stdio MCP server status that stays on pending (#653) #pwang1984
- Fix default provider for first-time users: normalize provider ID with robust fallback (#639) #JackCmd233
- Fix model switch not taking effect: include model in runtime signature to invalidate cache (#638) #hpstream
- Fix cwd fallback when active file is outside project root: use projectPath as cwd (#636) #jhaan83
- Fix READ_ONLY tools permission: require confirmation in default mode, auto-approve in acceptEdits mode

🔧 Improvements
- Refactor ProviderHandler into ClaudeProviderOperations, CodexProviderOperations, ModelProviderHandler, NodePathHandler, PermissionModeHandler, ProviderImportExportSupport, and ProviderOrderingService
- Refactor SettingsHandler into InputHistoryHandler, ProjectConfigHandler, SoundSettingsHandler, and UsagePushService
- Refactor useWindowCallbacks into registerCallbacks sub-modules; extract settings hooks into useSettingsBasicActions, useSettingsPageState, useSettingsThemeSync
- Refactor FileHandler (849→304 lines), HistoryHandler (810→120 lines), ClaudeHistoryReader (1200→350 lines), App.tsx (1951→640 lines) into focused modules
- Extract Claude model mapping logic to claudeModelMapping utility module with tests (#639) #JackCmd233

中文：

✨ Features
- 项目重命名为 CC GUI（原 Claude Code GUI），规避商标风险，更新插件 ID 和图标
- 将 Codex 默认沙箱模式改为 danger-full-access，减少需要广泛权限的命令（如 adb、docker）的使用阻力
- 社区设置页新增 GitHub 开源地址区域，支持一键复制仓库 URL
- autoOpenFile 默认值改为关闭（之前默认开启）

🐛 Fixes
- 修复 daemon 僵尸进程导致 100% CPU 占用：添加强制退出超时、父进程监控和会话空闲清理 (#634) #3499623985
- 修复流式助手消息占位符在 updateMessages 时丢失：添加 turn ID 跟踪以隔离 Java 快照竞态中的流式消息 (#650)
- 修复 Codex stdio MCP 服务器状态持续 pending 问题 (#653) #pwang1984
- 修复首次用户默认 Provider：使用健壮的回退机制规范化 Provider ID (#639) #JackCmd233
- 修复切换模型不生效：将 model 纳入运行时签名以使缓存失效 (#638) #hpstream
- 修复活动文件位于项目根目录外时 cwd 回退错误：使用 projectPath 作为 cwd (#636) #jhaan83
- 修复 READ_ONLY 工具权限：默认模式下需确认，acceptEdits 模式下自动批准

🔧 Improvements
- 重构 ProviderHandler 为 ClaudeProviderOperations、CodexProviderOperations、ModelProviderHandler、NodePathHandler、PermissionModeHandler、ProviderImportExportSupport 和 ProviderOrderingService
- 重构 SettingsHandler 为 InputHistoryHandler、ProjectConfigHandler、SoundSettingsHandler 和 UsagePushService
- 重构 useWindowCallbacks 为 registerCallbacks 子模块；提取设置 hooks 为 useSettingsBasicActions、useSettingsPageState、useSettingsThemeSync
- 重构 FileHandler（849→304 行）、HistoryHandler（810→120 行）、ClaudeHistoryReader（1200→350 行）、App.tsx（1951→640 行）为聚焦模块
- 提取 Claude 模型映射逻辑到 claudeModelMapping 工具模块并添加测试 (#639) #JackCmd233

---

##### **2026年3月12日（v0.2.8）**

English:

🐛 Fixes
- Change registrant. npmmirror. com to registry. npmjs. org
- Change the remote images used to join WeChat groups on the settings page to local images
- Fix network env vars injection timing: inject proxy and TLS settings (HTTP_PROXY, HTTPS_PROXY, NODE_EXTRA_CA_CERTS, NODE_TLS_REJECT_UNAUTHORIZED) before any HTTPS connection to fix corporate SSL-inspection proxy issues, add URL validation for proxy settings and security warning for disabled TLS verification

🔧 Improvements
- Refactor Claude message-service into focused submodules: split 2000+ line monolith into message-utils, message-permission, message-session-registry, message-sender, message-sender-anthropic, and message-rewind
- Refactor Codex message-service into focused submodules: split 1800+ line monolith into codex-agents-loader, codex-command-utils, codex-event-handler, codex-patch-parser, and codex-utils
- Refactor permission-handler into focused modules: extract permission-ipc (IPC message handling) and permission-safety (safety checks)
- Refactor UsageStatisticsSection into tab components: extract UsageOverviewTab, UsageModelsTab, UsageSessionsTab, UsageTimelineTab, and useUsageStatistics hook
- Refactor useInputHistory: extract pure storage functions to inputHistoryStorage.ts (no React dependency)
- Refactor fileIcons: extract icon maps to dedicated fileIconMaps.ts module

中文：

🐛 Fixes
- 将registry.npmmirror.com 修改为 registry.npmjs.org
- 将设置页面用于加入微信群的远程图片，改为本地图片
- 修复网络环境变量注入时机：在任何 HTTPS 连接之前注入代理和 TLS 设置（HTTP_PROXY、HTTPS_PROXY、NODE_EXTRA_CA_CERTS、NODE_TLS_REJECT_UNAUTHORIZED），修复企业 SSL 检查代理问题，新增代理 URL 验证和 TLS 验证禁用安全警告

🔧 Improvements
- 重构 Claude message-service 为聚焦子模块：将 2000+ 行单体文件拆分为 message-utils、message-permission、message-session-registry、message-sender、message-sender-anthropic 和 message-rewind
- 重构 Codex message-service 为聚焦子模块：将 1800+ 行单体文件拆分为 codex-agents-loader、codex-command-utils、codex-event-handler、codex-patch-parser 和 codex-utils
- 重构 permission-handler 为聚焦模块：提取 permission-ipc（IPC 消息处理）和 permission-safety（安全检查）
- 重构 UsageStatisticsSection 为 Tab 组件：提取 UsageOverviewTab、UsageModelsTab、UsageSessionsTab、UsageTimelineTab 和 useUsageStatistics hook
- 重构 useInputHistory：将纯存储函数提取到 inputHistoryStorage.ts（无 React 依赖）
- 重构 fileIcons：将图标映射提取到独立的 fileIconMaps.ts 模块

---

##### **2026年3月10日（v0.2.7）**

English:

✨ Features
- Project-level prompt storage: dual-scope prompt management (global + project), store project prompts in within project root for team sharing via Git, separate UI sections for global and project prompts with complete CRUD operations, import/export support for both scopes, chat autocomplete displays both scopes with labels ([Global]/[Project]) (#598) #hpstream
- Codex mode enhancements: support suggest (approval) mode, isolate permission approval for each conversation, separate Codex and Claude Code configuration UI, open agent configuration in Codex mode, adapt diff editor panel for Codex mode, fix MCP configuration page state (#571) #tonyshengbo
- Improve Codex tool rendering with smart classification and file navigation (#607) #gadfly3173
- Add AUTO_ALLOW_TOOLS category and improve plan mode permissions: auto-allow safe tools without user prompt (#609) #gadfly3173
- Add Agent tool alias for Task in plan mode (#615) #gadfly3173
- Add provider sorting functionality: drag-and-drop reorder for providers (#617) #fanchenggang
- Add apiKeyHelper support for enterprise authentication: detect managed-settings.json for enterprise API key configuration (#623) #bdelamarre
- Update Codex model list: add gpt-5.4 and remove gpt-5.2/gpt-5.3

🐛 Fixes
- Fix Codex stdio MCP server status that stays on pending: add handshake request for stdio MCP server (#499) #pwang1984
- Fix Windows sound path issue for completion notification (#553) #z231485
- Prepend configured Node.js path to ensure version priority over system default (#587) #gadfly3173
- Resolve session transition races, streaming stability, and error deduplication (#600) #gadfly3173
- Enhance SDK update and version handling: add --include=optional flag to npm install (#602) #gadfly3173
- Add runtime session epoch isolation to prevent ghost messages (#611) #gadfly3173
- Fix context menu cut function and enhance file tag handling (#625) #JackCmd233
- Enforce UTF-8 charset for all file I/O operations
- Replace experimental IntelliJ APIs with stable alternatives
- Harden Codex path resolution and improve sandbox defaults: add path traversal guard

🔧 Improvements
- Refactor PromptManager to AbstractPromptManager base class with template methods, GlobalPromptManager, ProjectPromptManager, and PromptManagerFactory (#598) #hpstream
- Extract shared provider sorting logic to reduce duplication
- Extract shared command tool names and improve parsing robustness
- Extract apiKeyHelper detection and add missing i18n keys
- Replace hardcoded VSCode variables with design tokens in dialogs
- Improve code quality with thread safety, defensive copying, and log cleanup

中文：

✨ Features
- 项目级别提示词存储：双作用域提示词管理（全局 + 项目），项目提示词存储在项目根目录的 文件中可通过 Git 团队共享，全局和项目提示词分区展示并支持完整的增删改查操作，两个作用域均支持导入/导出功能，聊天自动补全同时显示两种作用域并带标签区分（[全局]/[项目]）(#598) #hpstream
- Codex 模式增强：支持 suggest（审批）模式、会话级独立权限审批、拆分 Codex 和 Claude Code 配置界面、开放 Codex 模式下的智能体配置、适配 Codex 模式 diff 编辑面板、修复 MCP 配置页面状态 (#571) #tonyshengbo
- 改进 Codex 工具渲染：智能分类和文件导航 (#607) #gadfly3173
- 新增 AUTO_ALLOW_TOOLS 类别并改进 Plan 模式权限：安全工具免确认自动允许 (#609) #gadfly3173
- Plan 模式支持 Agent 工具作为 Task 的别名 (#615) #gadfly3173
- 新增 Provider 排序功能：支持拖拽排序 (#617) #fanchenggang
- 新增 apiKeyHelper 企业认证支持：检测 managed-settings.json 中的企业 API Key 配置 (#623) #bdelamarre
- 更新 Codex 模型列表：新增 gpt-5.4，移除 gpt-5.2/gpt-5.3

🐛 Fixes
- 修复 Codex stdio MCP 服务器状态持续 pending 问题：为 stdio MCP 服务器添加握手请求 (#499) #pwang1984
- 修复 Windows 平台设置完成语音路径问题 (#553) #z231485
- 修复配置的 Node.js 路径优先级：将用户配置路径前置以覆盖系统默认版本 (#587) #gadfly3173
- 修复会话切换竞态、流式稳定性和错误去重 (#600) #gadfly3173
- 增强 SDK 更新和版本处理：npm install 添加 --include=optional 参数 (#602) #gadfly3173
- 新增运行时会话 epoch 隔离以防止幽灵消息 (#611) #gadfly3173
- 修复上下文菜单剪切功能并增强文件标签处理 (#625) #JackCmd233
- 强制所有文件 I/O 操作使用 UTF-8 编码
- 替换实验性 IntelliJ API 为稳定替代方案
- 加固 Codex 路径解析并改进沙箱默认值：添加路径遍历防护

🔧 Improvements
- 重构 PromptManager 为 AbstractPromptManager 抽象基类，提供模板方法、GlobalPromptManager、ProjectPromptManager 和 PromptManagerFactory (#598) #hpstream
- 提取共享的 Provider 排序逻辑以减少重复代码
- 提取共享命令工具名称并改进解析健壮性
- 提取 apiKeyHelper 检测逻辑并补充缺失的 i18n 键
- 将对话框中硬编码的 VSCode 变量替换为设计令牌
- 改进代码质量：线程安全、防御性拷贝和日志清理

---

##### **2026年3月5日（v0.2.6）**

English:

✨ Features
- Support pasting clipboard images in chat input: convert clipboard image data to base64 PNG on Java side, dispatch to webview via CustomEvent and add as attachment
- Add subscription tutorial dialog for Claude and Codex providers: tabbed step-by-step instructions with code block copy functionality, i18n translations for 8 languages
- Align slash command scanning with CLI behavior: rename PluginSkillPath to PluginPath with type field, add plugin namespace prefixing for commands, recursive directory scanning with SKILL.md leaf node detection, marketplace manifest fallback (#579) #gadfly3173
- Add configurable "play sound only when IDE unfocused" setting: toggle under sound notification settings, defaults to disabled (#583) #PaulGiletich

🐛 Fixes
- Gate Write tool with permission check in plan mode: add Write to Edit/Bash permission check branch, remove Write/Edit/Bash from PLAN_MODE_ALLOWED_TOOLS, add findProjectByPath fallback and retry logic in tryDiffReview (#580) #gadfly3173
- Align token usage display with CLI behavior: reset per-turn token accumulator on message_start, emit final accumulated usage before STREAM_END marker, add onUsageUpdate callback chain, show token info in IDEA status bar widget (#578) #gadfly3173
- Fix token usage display in streaming and non-streaming modes: fix EDT thread violation in status bar widget, avoid duplicate updates, add monotonic increase check, unify JS bridge methods
- Offload MCP server I/O to background threads: run MCP handler via CompletableFuture.runAsync, add 5-second timeout to command availability check
- Harden plugin command scanning with depth limit and path safety: MAX_COMMAND_SCAN_DEPTH to prevent stack overflow, strengthen path traversal defense, deduplicate extracted paths
- Address code review issues for security, quality and consistency: GSON encoding for base64 in JS injection prevention, fix i18n condition checks, replace hardcoded color with theme variable
- Normalize sound config response format: include full config fields in all sound setting handler responses, replace inline style with CSS Module class

🔧 Improvements
- Refactor tool block collapse UI: all tools with params are now collapsible with chevron icon and CSS accordion animation (grid-template-rows transition)
- Improve theme and responsive support: add CSS variables for notice-box colors with dark/light theme support, responsive layout for usage tabs on narrow viewports
- Fix CSS class naming collision in usage stats (detail-item -> model-detail-item), change default date range from 30d to 7d

中文：

✨ Features
- 支持在聊天输入框粘贴剪贴板图片：Java 端将剪贴板图片数据转换为 base64 PNG，通过 CustomEvent 分发到 webview 并作为附件添加
- 新增 Claude 和 Codex 订阅教程对话框：分标签页的逐步操作说明，支持代码块复制功能，8 种语言国际化
- 对齐斜杠命令扫描与 CLI 行为：PluginSkillPath 重命名为 PluginPath 并增加类型字段，添加插件命名空间前缀，递归目录扫描支持 SKILL.md 叶节点检测，市场清单回退 (#579) #gadfly3173
- 新增 "仅在 IDE 失焦时播放提示音" 配置项：声音通知设置下的开关选项，默认关闭 (#583) #PaulGiletich

🐛 Fixes
- 修复 Plan 模式下 Write 工具权限检查：将 Write 加入 Edit/Bash 权限检查分支，从 PLAN_MODE_ALLOWED_TOOLS 中移除 Write/Edit/Bash，添加 findProjectByPath 回退和 tryDiffReview 重试逻辑 (#580) #gadfly3173
- 修复 Token 用量显示对齐 CLI 行为：message_start 时重置每轮累计器，STREAM_END 前发送最终累计用量，添加 onUsageUpdate 回调链，IDEA 状态栏显示 Token 信息 (#578) #gadfly3173
- 修复流式和非流式模式下 Token 用量显示：修复状态栏 Widget EDT 线程违规，避免重复更新，添加单调递增检查，统一 JS 桥接方法
- 将 MCP 服务器 I/O 操作移至后台线程：通过 CompletableFuture.runAsync 运行 MCP 处理器，命令可用性检查添加 5 秒超时
- 加固插件命令扫描安全：添加 MAX_COMMAND_SCAN_DEPTH 防止栈溢出，增强路径遍历防护，提取路径去重
- 修复代码审查中的安全、质量和一致性问题：GSON 编码 base64 防止 JS 注入，修复 i18n 条件检查，硬编码颜色替换为主题变量
- 规范化声音配置响应格式：所有声音设置处理器响应包含完整配置字段，内联样式替换为 CSS Module 类

🔧 Improvements
- 重构工具块折叠 UI：所有含参数的工具现在均可折叠，带有箭头图标和 CSS 手风琴动画（grid-template-rows 过渡）
- 改进主题和响应式支持：为 notice-box 颜色添加 CSS 变量并支持深色/浅色主题，窄视口下 usage tabs 响应式布局
- 修复使用统计中 CSS 类名冲突（detail-item -> model-detail-item），默认日期范围从 30 天改为 7 天

---

##### **2026年3月4日（v0.2.5）**

English:

✨ Features
- Tab detach to floating window: detach chat tabs into independent floating JFrame windows for multi-window parallel conversations across screens, with theme sync, close/reattach dialog, and project dispose guards (#564) #hpstream
- Register IDEA keyboard shortcuts for chat tool window: Ctrl+C/X/V/Enter actions scoped to CCG window, right-click context menu with copy/cut/paste/newline, clipboard read/write handler via JS bridge (#541) #gadfly3173
- Persist chat input attachments across view switches: save/restore images via localStorage when switching to history or settings views, 2MB size limit with quota error handling (#542) #hpstream
- Support agent tool type and improve task block UI: recognize agent tool calls alongside task, display actual tool name in header, add chevron expand/collapse icon
- Add SDK update functionality with uninstall-reinstall strategy: update_dependency handler, dedicated UI state and progress feedback, i18n translations for 8 locales
- Increase Codex maxTurns from 20 to 200 for long-running tasks

🐛 Fixes
- Accumulate streaming token usage from message_start and message_delta events: follow CLI's mergeUsage logic, emit real-time token counts during streaming, extract shared usage utilities (#559) #gadfly3173
- Preserve Node.js version cache when new IDEA window opens: prevent DependencyHandler from clearing cachedDetectionResult on path re-verification, add resolveNodeVersion fallback in SessionHandler (#562) #gadfly3173
- Support Ctrl+C/X/V in native input and textarea elements: add setRangeText branch for INPUT/TEXTAREA in ChatPasteAction, use selectionStart/selectionEnd for copy/cut in form fields (#560) #gadfly3173
- Defer JCEF browser creation to avoid service initialization conflict: delay createUIComponents via invokeLater to prevent ProxyMigrationService clash during class init (#569) #gadfly3173
- Replace type assertions with runtime type checks to prevent crashes: use typeof checks across tool block components and utility functions to handle MCP tools passing objects instead of strings (#567) #gadfly3173
- Prevent UI freeze when opening settings on macOS in Codex mode: convert NodeDetector to singleton with shared cache, offload handleGetNodePath/handleSetNodePath to background threads, add in-flight dedup for concurrent detection (#543) #gadfly3173
- Restore Claude slash-command skill discovery for plugin skills: multi-directory upward traversal, read installed_plugins.json for manifest resolution, context-aware ConditionalSkillFilter, source metadata in command descriptions (#551) #gadfly3173
- Harden skill discovery against path traversal and resource exhaustion: plugin ID validation, traversal depth limits, toRealPath() over normalize(), disable YAML alias expansion, JSON file size and glob complexity limits
- Resolve race condition in Node.js path caching during manual configuration
- Improve async robustness and fix stale closure in DependencySection: 30s detection timeout, Node.js binary name validation, CompletableFuture lazy-init tracking, .exceptionally() handlers on all async chains
- Harden WebView bridge security and improve context menu accessibility: JS function name regex validation, extended string escaping (tab/backspace/form-feed/NEL/script breakout), clipboard read rate limiting (200ms) and write size cap (10MB), ARIA roles and keyboard navigation
- Fix detached window feature issues: use project basePath as map key to prevent memory leak, pass chatWindow from actionPerformed to fix race condition, add disposed flag guard to prevent double dispose (#564)

🔧 Improvements
- Optimize SVG icon with CSS classes and simplified paths
- Stabilize attachment persistence callbacks with useCallback to prevent unnecessary re-renders
- Replace remote banner image with local asset

中文：

✨ Features
- Tab 分离到浮动窗口：将聊天标签页分离为独立浮动 JFrame 窗口，支持多窗口跨屏幕并行对话，包含主题同步、关闭/重新附加对话框和项目销毁守卫 (#564) #hpstream
- 注册 IDEA 键盘快捷键到聊天工具窗口：Ctrl+C/X/V/Enter 限定在 CCG 窗口范围，右键上下文菜单支持复制/剪切/粘贴/换行，通过 JS 桥接实现剪贴板读写 (#541) #gadfly3173
- 切换页面后保留输入框图片附件：通过 localStorage 保存/恢复附件数据，支持 2MB 大小限制和配额超限处理 (#542) #hpstream
- 支持 agent 工具类型并改进任务块 UI：识别 agent 工具调用，在标题中显示实际工具名，添加展开/折叠箭头图标
- 新增 SDK 更新功能（卸载后重装策略）：update_dependency 处理器，独立的 UI 状态和进度反馈，支持 8 种语言国际化
- 将 Codex maxTurns 从 20 提升到 200，支持长时间运行的任务

🐛 Fixes
- 修复流式 Token 用量累计：从 message_start 和 message_delta 事件中正确累计 Token，遵循 CLI 的 mergeUsage 逻辑，提取共享用量工具 (#559) #gadfly3173
- 修复新 IDEA 窗口打开时 Node.js 版本缓存丢失：防止 DependencyHandler 在路径重新验证时清除 cachedDetectionResult，SessionHandler 添加 resolveNodeVersion 回退 (#562) #gadfly3173
- 修复原生 input 和 textarea 元素中 Ctrl+C/X/V 不工作：ChatPasteAction 添加 setRangeText 分支，复制/剪切使用 selectionStart/selectionEnd (#560) #gadfly3173
- 修复 JCEF 浏览器创建时服务初始化冲突：通过 invokeLater 延迟 createUIComponents，避免类初始化期间 ProxyMigrationService 冲突 (#569) #gadfly3173
- 修复类型断言导致的崩溃：在工具块组件和工具函数中使用 typeof 运行时检查替代类型断言，处理 MCP 工具传递对象而非字符串的情况 (#567) #gadfly3173
- 修复 macOS 下 Codex 模式打开设置时 UI 冻结：NodeDetector 改为单例共享缓存，handleGetNodePath/handleSetNodePath 异步化到后台线程，并发检测去重 (#543) #gadfly3173
- 恢复 Claude 斜杠命令对插件 Skills 的发现：多目录向上遍历，读取 installed_plugins.json 解析清单，上下文感知 ConditionalSkillFilter，命令描述中显示来源 (#551) #gadfly3173
- 加固 Skill 发现的路径遍历和资源耗尽防护：插件 ID 验证、遍历深度限制、使用 toRealPath() 替代 normalize()、禁用 YAML 别名展开、JSON 文件大小和 glob 复杂度限制
- 修复手动配置时 Node.js 路径缓存的竞态条件
- 改进异步健壮性并修复 DependencySection 闭包过期：30 秒检测超时、Node.js 二进制名验证、CompletableFuture 懒初始化追踪、所有异步链添加 .exceptionally() 处理
- 加固 WebView 桥接安全和上下文菜单无障碍：JS 函数名正则验证、扩展字符串转义（tab/backspace/form-feed/NEL/script 突破）、剪贴板读取限流(200ms)和写入大小上限(10MB)、ARIA 角色和键盘导航
- 修复浮动窗口功能问题：使用 project basePath 作为 map key 防止内存泄漏、修复 chatWindow 传递的竞态条件、添加 disposed 标志防止双重销毁 (#564)

🔧 Improvements
- 优化 SVG 图标：使用 CSS 类和简化路径
- 使用 useCallback 稳定附件持久化回调，避免不必要的重新渲染
- 用本地资源替换远程 Banner 图片

---

##### **2026年3月2日（v0.2.4）**

English:

✨ Features
- Replace remote SDK slash command fetching with fully local registry: parse SKILL.md frontmatter via SnakeYAML, scan personal and project skill directories, push commands on session creation and provider switch #gadfly3173
- Add Codex skills support with multi-level directory scanning, $ prefix invocation, config.toml enable/disable integration, and dual-mode SkillsSettingsSection UI #gadfly3173
- Improve process lifecycle and resource cleanup: tab disposal handler for daemon shutdown, forceful kill of unresponsive daemons, proper bridge cleanup in all callback and exception paths
- Add Qwen and OpenRouter as new provider presets with i18n translations for 8 languages
- Highlight auto mode selector in orange as visual permission warning cue
- Add security notice to provider dialog and estimate disclaimer to usage statistics section

🐛 Fixes
- Resolve real OS home directory to bypass IDEA's user.home override: read USERPROFILE/HOME env vars, replace all 35 direct System.getProperty calls across 22 files, add checkstyle enforcement #gadfly3173
- Prevent stale loading panel blocking error UI on Node.js detection failure: route all panel transitions through replaceMainContent() helper #gadfly3173
- Resolve permission mode state desync between frontend and backend: unified push/pull flow with priority rule (payload > session > default), volatile fields for cross-thread visibility #gadfly3173
- Apply date range filter on server side for usage statistics: filter sessions before aggregation for accurate Overview totals and Models tab (#534) #gadfly3173
- Fix tab title management: prevent manual rename from being overwritten by AI status indicators, fix double ellipsis on truncated titles #Olexandr1904
- Sync permission mode state in reused daemon runtime hooks via shared mutable state object
- Decouple status panel expanded state from content presence: expand/collapse now driven solely by user preference
- Remove model ID format regex restriction to support third-party provider formats
- Allow symbolic links in Codex skill directory scanning
- Remove changelog.ts auto-generation from build pipeline
- Harden input validation: skill name validation for path traversal prevention, directory whitelist checks, permission mode whitelist, thread interrupt handling, config dropdown scroll overflow

🔧 Improvements
- Extract token usage utilities from ClaudeMessageHandler into dedicated TokenUsageUtils class for provider-agnostic reuse #gadfly3173
- Unify permission mode validation across frontend and backend with shared constants and type guards
- Replace alert dialogs with toast notifications and inline feedback for better UX
- Remove useUsageStats hook (no-op after background polling removal) #gadfly3173
- Harden Codex skills security: YAML parser limits against billion laughs DoS, path traversal checks, LoadingState tracking for dollarCommandProvider
- Redesign app icon to simplified stroke-based SVG
- Move payment QR codes from README to SPONSORS.md
- Add shared notice-box styles (info/warning variants) with i18n translations

中文：

✨ Features
- 用本地注册表替代远程 SDK 斜杠命令获取：通过 SnakeYAML 解析 SKILL.md frontmatter，扫描个人和项目 skill 目录，在会话创建和供应商切换时主动推送命令 #gadfly3173
- 新增 Codex Skills 支持：多层级目录扫描、$ 前缀调用、config.toml 启用/禁用集成、SkillsSettingsSection 双模式 UI #gadfly3173
- 改进进程生命周期和资源清理：标签页关闭时销毁 daemon、强制终止无响应的 daemon 进程、所有回调和异常路径中正确清理 bridge 资源
- 新增通义千问（Qwen）和 OpenRouter 供应商预设，支持 8 种语言国际化翻译
- Auto 模式选择器以橙色高亮显示，作为权限放开的视觉警示
- 在供应商对话框中添加安全提示，在使用统计中添加估算免责声明

🐛 Fixes
- 修复 IDEA 覆盖 user.home 导致的主目录解析错误：读取 USERPROFILE/HOME 环境变量，替换全部 35 处直接调用（涉及 22 个 Java 文件），新增 checkstyle 规则强制约束 #gadfly3173
- 修复 Node.js 检测失败时加载面板阻塞错误 UI 的问题：所有面板切换统一通过 replaceMainContent() 辅助方法 #gadfly3173
- 修复前后端权限模式状态不同步：统一推/拉流程，明确优先级规则（payload > session > default），volatile 字段保证跨线程可见性 #gadfly3173
- 修复使用统计的日期范围过滤：在服务端聚合前过滤会话，确保概览总计和模型标签页数据准确 (#534) #gadfly3173
- 修复标签页标题管理：手动重命名不再被 AI 状态指示器覆盖，修复截断标题的双省略号问题 #Olexandr1904
- 修复复用的 daemon 运行时 hooks 中权限模式状态过期问题，使用共享可变状态对象
- 解耦状态面板展开状态与内容存在性：展开/折叠完全由用户偏好控制
- 移除模型 ID 格式正则限制，支持第三方供应商的模型 ID 格式
- 允许 Codex skill 目录扫描识别符号链接
- 移除构建流水线中 changelog.ts 的自动生成
- 加固输入验证：skill 名称校验防止路径遍历、目录白名单检查、权限模式白名单、线程中断处理、配置下拉框滚动溢出

🔧 Improvements
- 从 ClaudeMessageHandler 提取 Token 使用工具到独立的 TokenUsageUtils 类，支持多供应商复用 #gadfly3173
- 统一前后端权限模式验证，提取共享常量和类型守卫
- 用 toast 通知和内联反馈替代 alert 弹窗，改善用户体验
- 移除 useUsageStats hook（后台轮询移除后已成空操作） #gadfly3173
- 加固 Codex Skills 安全性：YAML 解析器限制防止十亿笑声 DoS 攻击、路径遍历检查、dollarCommandProvider 加载状态追踪
- 重新设计应用图标为简化的描边风格 SVG
- 将支付二维码从 README 移至 SPONSORS.md
- 新增共享 notice-box 样式（信息/警告变体），支持 8 种语言国际化翻译

##### **2026年2月27日（v0.2.3）**

English:

✨ Features
- Add daemon mode to eliminate per-request Node.js process spawning: persistent daemon with NDJSON protocol, heartbeat monitoring (15s interval, 45s timeout), auto-restart (max 3), and three-phase prewarm strategy for low-latency first messages
- Add abort/cancel support for daemon mode: interrupt active SDK query immediately instead of waiting for completion
- Split BasicConfigSection into tabbed layout (Appearance/Behavior/Environment) for improved settings navigation

🐛 Fixes
- Fix Windows sound notification not playing after AI task completion, switch to native Java audio playback for cross-platform stability #z231485
- Fix sound notification delay, trigger immediately after stream ends instead of waiting #z231485
- Fix sound notification reliability: add 30s MP3 playback timeout, prevent duplicate success+error notifications on stream end
- Fix: only show Windows path constraints on Windows platform #hpstream
- Fix: support filenames with spaces in file tag matching with smart longest-match path resolution #hpstream
- Fix: resolve model name from settings.json for third-party API proxy compatibility (prevents 400 errors on proxies that don't recognize internal model IDs)
- Fix: inject proxy env vars (HTTP_PROXY/HTTPS_PROXY/NO_PROXY) from settings.json for IDE desktop launcher (#429)
- Fix model mapping fallback: only apply sonnet mapping when model ID contains 'sonnet', preventing non-Anthropic models from being incorrectly remapped
- Restrict isPathSafe to user home directory only, removing overly permissive path check
- Strengthen sound path URI parsing: require file:// prefix, use new URI() constructor
- Complete autoOpenFile i18n translations for es/fr/hi/ja/zh-TW

🔧 Improvements
- Optimize file tag matching performance: replace inner-loop substring() with startsWith(), extend boundary check to include tab and carriage return
- Add unit tests for file tag matching (filenames with spaces, longest-match selection, multiple mixed tags)
- Extract shared Windows path constraint into prompt-utils utility to eliminate duplication
- Deduplicate loadClaudeSettings() calls in sendMessage and sendMessageWithAttachments
- Simplify streamEndCallback from Consumer<Boolean> to Runnable
- Update autoOpenFile hint text to clarify that only file paths are sent to AI
- Extract BASIC_TABS to module-level constant
- Add process.env mutation note to setModelEnvironmentVariables

中文：

✨ Features
- 新增 Daemon 常驻进程模式：消除每次请求时 Node.js 进程启动开销（5-10 秒 SDK 加载），使用 NDJSON 协议通信，支持心跳监控（15 秒间隔/45 秒超时）、自动重启（最多 3 次）、三阶段预热策略
- 新增 Daemon 模式请求中断支持：中断通道时立即停止活跃的 SDK 查询，而非等待完成
- 重构基础设置页面为选项卡布局（外观/行为/环境），改善设置导航体验

🐛 Fixes
- 修复 Windows 下 AI 任务完成后提示音不播放的问题，改用原生 Java 音频库播放，保证跨平台稳定性 #z231485
- 修复提示音延迟问题，改为流结束后立即触发 #z231485
- 提升提示音可靠性：MP3 播放添加 30 秒超时防止线程阻塞，修复流结束时成功+错误通知冲突
- 修复 Windows 路径约束提示仅在 Windows 平台显示 #hpstream
- 修复文件标签匹配支持带空格的文件名，使用智能最长路径匹配算法 #hpstream
- 修复第三方 API 代理兼容性：从 settings.json 读取用户配置的模型映射名称发送给 API，防止代理不识别内部模型 ID 导致 400 错误
- 修复 IDE 桌面启动器不继承 Shell 代理配置的问题：从 settings.json 注入 HTTP_PROXY/HTTPS_PROXY/NO_PROXY 环境变量 (#429)
- 修复模型映射回退逻辑：仅当模型 ID 包含 'sonnet' 时才应用映射，防止非 Anthropic 模型被错误重映射
- 收紧 isPathSafe 安全检查：限制为仅用户主目录
- 加固提示音路径 URI 解析：要求 file:// 前缀，使用 new URI() 构造器
- 补充 autoOpenFile 功能的 es/fr/hi/ja/zh-TW 国际化翻译

🔧 Improvements
- 优化文件标签匹配性能：用 startsWith() 替代内层循环 substring()，边界检查扩展到 tab 和回车符
- 新增文件标签匹配单元测试（带空格文件名、最长匹配选择、多种混合标签）
- 提取 Windows 路径约束提示到共享工具函数 prompt-utils，消除重复代码
- 合并 sendMessage 和 sendMessageWithAttachments 中的重复 loadClaudeSettings() 调用
- 简化 streamEndCallback 类型：从 Consumer<Boolean> 改为 Runnable
- 更新 autoOpenFile 提示文案，明确仅发送文件路径给 AI
- 提取 BASIC_TABS 为模块级常量
- 为 setModelEnvironmentVariables 添加 process.env 修改说明注释

##### **2026年2月25日（v0.2.2）**

English:

✨ Features
- Add task completion sound notification with 5 built-in sounds (default, chime, bell, ding, success) and custom sound file support #hpstream
- Add review-before-write diff preview with "Apply Always" button for file-modifying tools #gadfly3173
- Add editable session titles in chat header with inline edit mode and history sync #jhaan83
- Add auto-scroll pause when user scrolls up during streaming, resumes on scroll-to-bottom or new message #jhaan83
- Add import/export for agents and prompts with conflict resolution strategies (skip, overwrite, duplicate) #hpstream
- Add markdown rendering in permission and plan approval dialogs #dsudomoin
- Add collapsible earlier messages with show/hide toggle in MessageList #dsudomoin
- Add user message bubble color customization in settings (8 languages) #dsudomoin

🐛 Fixes
- Eliminate React re-renders during IME composition for JCEF CJK input using ref-only approach #Stackerr
- Fix contenteditable input: disable spellcheck, prevent character loss during fast typing, fix ArrowUp navigation with pasted text #jhaan83 #dsudomoin
- Fix enhance prompt output language to match source prompt language #Olexandr1904
- Fix session title persistence: migrate title on SDK session ID change, clear ID on new session, prevent focus stealing during title edit #jhaan83
- Fix custom model restoration in session state validation
- Cancel pending reject task and close diff view on Apply Always action
- Replace native select with upward-opening dropdown for sound selector (JCEF clipping fix)
- Harden security: command injection prevention in NodeJsServiceCaller (function name whitelist + env vars), path traversal protection in SoundNotificationService, permission mode whitelist, DOMPurify XSS sanitization for streaming markdown
- Fix stale closures in useSettingsWindowCallbacks via ref pattern
- Improve anchor rail sync with collapsed message count and skip hidden anchors

🔧 Improvements
- Scroll performance: IntersectionObserver in MessageAnchorRail, rAF throttle + passive listeners in ScrollControl #dsudomoin
- CSS performance: contain:layout on messages, border instead of box-shadow, remove will-change per char #dsudomoin
- Split large files into smaller focused modules: CSS (12 files), SettingsDialogs, icons (3 modules), CodexMessageConverter, NodeJsServiceCaller
- Extract shared useDialogResize hook from PermissionDialog and PlanApprovalDialog
- Use deepCopy for duplicate operations in AgentManager/PromptManager to prevent object mutation
- Translate PromptEnhancerHandler Chinese content to English
- Console forwarding only in devMode, remove excessive console.log statements

中文：

✨ Features
- 新增任务完成提示音功能：5 种内置提示音（默认、风铃、铃声、叮咚、成功）及自定义音频文件支持 #hpstream
- 新增写入前 Diff 预览功能，支持"始终应用"按钮，用于文件修改类工具 #gadfly3173
- 新增聊天标题栏内联编辑模式，支持自定义会话标题并同步到历史记录 #jhaan83
- 新增流式输出时鼠标滚轮上滑自动暂停滚动，滑到底部或发送新消息时恢复 #jhaan83
- 新增 Agent 和 Prompt 导入/导出功能，支持冲突解决策略（跳过、覆盖、复制） #hpstream
- 新增权限对话框和计划审批对话框的 Markdown 渲染 #dsudomoin
- 新增消息列表中历史消息的折叠/展开功能 #dsudomoin
- 新增用户消息气泡颜色自定义（支持 8 种语言） #dsudomoin

🐛 Fixes
- 修复 JCEF 环境下CJK输入法组合输入导致的 React 重渲染问题，改用 ref-only 方案 #Stackerr
- 修复 contenteditable 输入框：禁用拼写检查、防止快速打字丢字、修复粘贴文本后方向键导航 #jhaan83 #dsudomoin
- 修复增强提示词输出语言始终为中文的问题，现在匹配源语言 #Olexandr1904
- 修复会话标题持久化：SDK 会话 ID 变更时迁移标题、新建会话时清除 ID、防止编辑标题时焦点被抢 #jhaan83
- 修复自定义模型在会话状态恢复时的验证逻辑
- 修复"始终应用"操作后取消挂起的拒绝任务并关闭 Diff 视图
- 修复 JCEF 环境下原生 select 被裁剪问题，替换为向上展开的自定义下拉框
- 安全加固：NodeJsServiceCaller 命令注入防护（函数名白名单 + 环境变量传参）、SoundNotificationService 路径遍历防护、权限模式白名单验证、流式 Markdown DOMPurify XSS 防护
- 修复 useSettingsWindowCallbacks 中的闭包过期问题，改用 ref 模式
- 改进消息锚点导航栏与折叠消息的同步，跳过隐藏的锚点

🔧 Improvements
- 滚动性能优化：MessageAnchorRail 使用 IntersectionObserver、ScrollControl 使用 rAF 节流 + passive 监听器 #dsudomoin
- CSS 性能优化：消息元素使用 contain:layout、border 替代 box-shadow、移除逐字符 will-change #dsudomoin
- 拆分大文件为小型聚焦模块：CSS（12 个文件）、SettingsDialogs、icons（3 个模块）、CodexMessageConverter、NodeJsServiceCaller
- 提取 useDialogResize 共享 hook，消除 PermissionDialog 和 PlanApprovalDialog 的重复代码
- AgentManager/PromptManager 复制操作使用 deepCopy 防止对象变异
- 将 PromptEnhancerHandler 中的中文内容翻译为英文
- 控制台转发仅在开发模式启用，移除多余的 console.log 语句

##### **2026年2月21日（v0.2.1）**

English:

✨ Features
- Filter .gitignore'd files from editor context to prevent sensitive file leakage with cached IgnoreRuleMatcher (30s TTL)
- Add "Diff expanded by default" toggle in Settings → Basic with localStorage persistence #dsudomoin

🐛 Fixes
- Stabilize streaming and prevent content loss: atomic IPC output, consistent JSON encoding for deltas, flush final content before stream end #gadfly3173
- Harden security: path traversal protection in permission-handler, stop logging API key prefix, add Content-Security-Policy meta tag to webview
- Replace hardcoded Chinese/text with i18n translation functions and add missing translations across all locales #serega0005

🔧 Improvements
- Optimize React rendering with React.memo, useCallback, useMemo and lazy-load mermaid (~500KB deferred) #gadfly3173
- Decompose ClaudeSDKToolWindow (~2700 lines) into 11 single-responsibility classes (SessionLifecycleManager, StreamMessageCoalescer, WebviewInitializer, etc.)
- Improve Russian localization: natural first-person verb forms, session→chat terminology, translate settings.prompt section #dsudomoin
- Replace Chinese log/UI messages with English and normalize Unicode emoji escape sequences

中文：

✨ Features
- 过滤 .gitignore 规则匹配的文件，防止敏感文件泄漏到编辑器上下文，使用带 30 秒 TTL 缓存的 IgnoreRuleMatcher
- 新增"Diff 默认展开"开关（设置 → 基础），支持 localStorage 持久化 #dsudomoin

🐛 Fixes
- 稳定流式传输并防止内容丢失：原子化 IPC 输出、统一 delta JSON 编码、流结束前刷新最终内容 #gadfly3173
- 加固安全性：权限处理器路径遍历防护、停止记录 API Key 前缀、为 webview 添加 CSP meta 标签
- 将硬编码中文/文本替换为 i18n 翻译函数，补充所有语言环境的缺失翻译 #serega0005

🔧 Improvements
- 优化 React 渲染：使用 React.memo、useCallback、useMemo，懒加载 mermaid（延迟 ~500KB 解析） #gadfly3173
- 拆解 ClaudeSDKToolWindow（约 2700 行）为 11 个单一职责类（SessionLifecycleManager、StreamMessageCoalescer、WebviewInitializer 等）
- 改进俄语本地化：使用自然第一人称动词形式、session→chat 术语替换、翻译 settings.prompt 部分 #dsudomoin
- 将中文日志/UI 消息替换为英文，规范化 Unicode emoji 转义序列

##### **2026年2月20日（v0.2）**

English:

✨ Features
- Add message anchor navigation rail with quick-scroll dots for jumping between user messages
- Refactor custom model management to plugin-level with standalone CRUD dialog and cross-provider localStorage sync
- Add version history entry in community settings with link to changelog dialog
- Update open-source banner text with piracy warning across all 8 locales

🐛 Fixes
- Fix context window token calculation formula: include cache_read_input_tokens instead of output_tokens in all 5 code paths #gadfly3173
- Fix reserved padding-left layout shift when message anchor rail is hidden

🔧 Improvements
- Simplify token usage display by reusing extractUsedTokens with dynamic provider detection
- Add [USAGE] tag pipeline for accurate token data flow from ai-bridge to Java backend #gadfly3173
- Continue translating remaining Chinese comments to English across Java backend and React frontend
- Remove sponsor QR codes section from community settings

中文：

✨ Features
- 新增消息锚点导航栏，支持快速滚动定位到各条用户消息
- 重构自定义模型管理为插件级别，新增独立 CRUD 对话框，支持跨供应商 localStorage 同步
- 在社区设置中新增版本历史入口，链接到更新日志弹窗
- 更新开源横幅文案，增加盗版警告提示（覆盖全部 8 种语言）

🐛 Fixes
- 修复上下文窗口 Token 计算公式：在全部 5 个代码路径中使用 cache_read_input_tokens 替代 output_tokens #gadfly3173
- 修复消息锚点导航栏隐藏时多余的左侧内边距导致的布局偏移

🔧 Improvements
- 简化 Token 使用量显示，复用 extractUsedTokens 并支持动态供应商检测
- 新增 [USAGE] 标签管道，实现 ai-bridge 到 Java 后端的精确 Token 数据流 #gadfly3173
- 继续将 Java 后端和 React 前端中的剩余中文注释翻译为英文
- 移除社区设置中的赞助二维码部分

##### **2026年2月19日（v0.1.9-fix）**

English:

✨ Features
- New version record pop-up window
- Add custom model support for Claude providers with per-provider model editor and model selector integration

中文：

✨ Features
- 新增版本记录弹窗
- 新增 Claude 供应商自定义模型支持，支持按供应商编辑模型并集成到模型选择器

##### **2026年2月19日（v0.1.9）**

English:

✨ Features
- Add prompt template management system with backend CRUD, PromptDialog UI, and ">>" trigger detection in chat input #hpstream
- Add chat background color customization with theme-aware presets and color picker
- Add batch search grouping for consecutive grep/glob/find tool calls (SearchToolGroupBlock)
- Add collapsible accordion to TaskOutput tool block
- Add dismissible open-source banner above chat input
- Add Russian language support #dsudomoin
- Add timestamp display for history completion items with relative time formatting #hpstream
- Upgrade default models to Sonnet 4.6 and Opus 4.6, remove Opus 4.5
- Support multi-file drag and drop into chat input
- Extract hardcoded strings to resource bundles for full internationalization

🐛 Fixes
- Resolve paste-then-send race condition in chat input with debounce flush mechanism #gadfly3173
- Send full tool_result block and remove cwd file cleanup to prevent cross-session race condition #gadfly3173
- Fix markdown rendering error handling and dialog overlay click blocking
- Fix i18n pluralization for relative time display (e.g. "1 year ago" vs "1 years ago")
- Add input validation and harden prompt operations (null checks, ID format validation, hex color validation)
- Replace debounce non-null assertion with guard check to prevent runtime errors
- Batch timestamp writes to reduce N localStorage read/write cycles to 1

🔧 Improvements
- Translate all Chinese comments to English across codebase for improved accessibility
- Add truncateToolResultBlock() to limit IPC payload size (20k chars) matching Java-side threshold
- Replace per-session temp file cleanup with age-based stale cleanup (>24h) during IDE shutdown for safe concurrent sessions
- Refactor prompt template: use shared service instance, require whitespace before trigger, switch to debug log levels, remove dead code
- Simplify markdown rendering by removing redundant mountRetry and over-wrapped error fallback
- Add Russian plural forms (_one/_few/_many) for i18n

中文：

✨ Features
- 新增提示词模板管理系统：后端 CRUD、PromptDialog 界面、输入框 ">>" 触发检测 #hpstream
- 新增聊天背景颜色自定义，支持主题感知预设和颜色选择器
- 新增连续搜索工具调用（grep/glob/find）的批量分组显示（SearchToolGroupBlock）
- 新增 TaskOutput 工具块的可折叠手风琴组件
- 新增聊天输入框上方的可关闭开源横幅
- 新增俄语语言支持 #dsudomoin
- 新增历史补全项的时间戳显示，支持相对时间格式化 #hpstream
- 升级默认模型到 Sonnet 4.6 和 Opus 4.6，移除 Opus 4.5
- 支持多文件拖拽到聊天输入框
- 提取硬编码字符串到资源包，实现完整国际化

🐛 Fixes
- 修复粘贴后立即发送的竞态条件，添加防抖 flush 机制 #gadfly3173
- 发送完整 tool_result 块并移除 cwd 文件清理，防止跨会话竞态条件 #gadfly3173
- 修复 Markdown 渲染错误处理和对话框遮罩层点击阻塞问题
- 修复相对时间显示的国际化复数形式（如 "1 year ago" 而非 "1 years ago"）
- 添加输入验证并加固提示词操作（空值检查、ID 格式验证、十六进制颜色验证）
- 将防抖非空断言替换为守卫检查，防止运行时错误
- 批量写入时间戳，将 N 次 localStorage 读写减少为 1 次

🔧 Improvements
- 将代码库中所有中文注释翻译为英文，提升可访问性
- 添加 truncateToolResultBlock() 限制 IPC 负载大小（20k 字符），匹配 Java 端阈值
- 将每会话临时文件清理替换为基于时间的过期清理（>24h），在 IDE 关闭时执行，支持并发会话安全
- 重构提示词模板：使用共享服务实例、触发符前需空白字符、切换为 debug 日志级别、移除死代码
- 简化 Markdown 渲染，移除冗余的 mountRetry 和过度包装的错误回退
- 添加俄语复数形式（_one/_few/_many）国际化支持

##### **2026年2月12日（v0.1.8）**

English:

✨ Features
- Add Claude Opus 4.6 model support with 1M context window
- Add preset buttons for quick provider configuration with one-click setup
- Integrate Claude and Codex provider management with unified tab interface
- Enhance DevTools action with Chrome remote debugging support
- Change file click behavior in status panel and restore diff icon
- Update Codex SDK to latest version
- Add exception error notification for better user feedback

🐛 Fixes
- Fix MCP SSE transport verification and tools retrieval
- Fix MCP STDIO server verification and improve protocol compliance
- Fix SSE endpoint and error handling issues
- Truncate long error messages to prevent webview freezing
- Preserve cursor position after dropdown selection and file-tag rendering
- Exclude cache read tokens from context window usage calculation
- Disable immediate tab creation to fix tab loading stuck issue
- Improve mermaid rendering on history load
- Use #app rect as reference for fixed positioning in zoom container
- Retrieve user-selected changes via reflection for diff operations
- Fix compile encoding on Windows

🔧 Improvements
- Change license from AGPL-3.0 to MIT for broader compatibility
- Add i18n support for provider presets and optimize rendering
- Filter environment keys in local provider and optimize model mapping
- Refactor reflection to safely handle collections
- Fix ErrorBoundary timer cleanup to prevent memory leaks
- Extract sponsors list to SPONSORS.md and simplify README
- Add Trendshift badge to README files

中文：

✨ Features
- 新增 Claude Opus 4.6 模型支持，提供 1M 上下文窗口
- 新增供应商预设按钮，支持一键快速配置
- 整合 Claude 和 Codex 供应商管理，统一标签页界面
- 增强 DevTools 操作，支持 Chrome 远程调试
- 修改状态面板文件点击行为，恢复 Diff 图标
- 更新 Codex SDK 到最新版本
- 新增异常错误通知，提供更好的用户反馈

🐛 Fixes
- 修复 MCP SSE 传输验证和工具获取问题
- 修复 MCP STDIO 服务器验证，改进协议兼容性
- 修复 SSE 端点和错误处理问题
- 截断长错误消息，防止 webview 冻结
- 修复下拉选择和文件标签渲染后的光标位置保持
- 从上下文窗口使用量计算中排除缓存读取的 token
- 禁用立即创建标签页，修复标签页加载卡住问题
- 改进历史记录加载时的 mermaid 渲染
- 使用 #app rect 作为缩放容器中固定定位的参考
- 通过反射获取用户选择的更改用于 Diff 操作
- 修复 Windows 下的编译编码问题

🔧 Improvements
- 许可证从 AGPL-3.0 更改为 MIT，提升兼容性
- 为供应商预设添加国际化支持，优化渲染性能
- 过滤本地供应商中的环境变量键，优化模型映射
- 重构反射以安全处理集合类型
- 修复 ErrorBoundary 定时器清理，防止内存泄漏
- 提取赞助商列表到 SPONSORS.md，简化 README
- 在 README 中添加 Trendshift 徽章

##### **2026年2月5日（v0.1.7-beta5）**

English:

✨ Features
- Add message queue functionality: auto-queue messages when AI is processing, with queue UI above input box
- Add 5-minute timeout countdown to AskUserQuestionDialog and PlanApprovalDialog with 30-second warning banner
- Add collapse/expand functionality for permission dialogs
- Add history item editor with importance settings in OtherSettingsSection
- Add attachment block support for file chips display
- Add "Auto Open File" toggle to control ContextBar display and AI context collection
- Add history deep search feature: clears cache and reloads all session data from filesystem

🐛 Fixes
- Fix tool icon width and alignment in MCP settings
- Fix line separator handling in diff view to prevent "Wrong line separators" errors
- Fix token usage calculation for different providers (Codex/OpenAI vs Claude cache handling)
- Fix useEffect dependency issues in dialog components
- Fix potential timer memory leaks with improved cleanup logic
- Fix autoOpenFile setting to properly control AI editor context collection

🔧 Improvements
- Refactor: use centralized path utilities for homedir resolution (fix Windows symlink issues)
- Refactor: extract line separator handling to LineSeparatorUtil
- Refactor: replace CSS gap property with margin-right pattern for better browser compatibility
- Refactor: extract common LESS mixins to reduce code duplication (~254 lines reduced)
- Refactor: remove SlashCommandCache class, fetch slash commands directly from SDK
- Add Map cache size limit (100 entries) to prevent memory growth
- Add OpenAI/Codex model context limits (GPT-5.x, o3, o1 series)
- Add webfetch to collapsible tools list in GenericToolBlock
- Add frontend data validation for usage percentage
- Extract formatCountdown as shared utility function
- Add comprehensive i18n support for new dialog features

中文：

✨ Features
- 新增消息队列功能：AI 处理时自动排队新消息，队列 UI 显示在输入框上方
- 新增 AskUserQuestionDialog 和 PlanApprovalDialog 的 5 分钟超时倒计时，剩余 30 秒时显示警告横幅
- 新增权限对话框折叠/展开功能
- 新增历史项编辑器，支持重要性设置（在其他设置中）
- 新增附件块支持，用于文件标签显示
- 新增"自动打开文件"开关，控制 ContextBar 显示和 AI 上下文收集
- 新增历史深度搜索功能：清除缓存并从文件系统重新加载所有会话数据

🐛 Fixes
- 修复 MCP 设置中工具图标宽度和对齐问题
- 修复 Diff 视图中行分隔符处理问题，防止"Wrong line separators"错误
- 修复不同供应商的 token 使用量计算（Codex/OpenAI vs Claude 缓存处理）
- 修复对话框组件中的 useEffect 依赖问题
- 修复定时器内存泄漏问题，改进清理逻辑
- 修复 autoOpenFile 设置对 AI 编辑器上下文收集的控制

🔧 Improvements
- 重构：使用集中式路径工具函数解析 homedir（修复 Windows 符号链接问题）
- 重构：提取行分隔符处理到 LineSeparatorUtil
- 重构：用 margin-right 模式替换 CSS gap 属性，提升浏览器兼容性
- 重构：提取公共 LESS mixins 减少代码重复（约减少 254 行）
- 重构：移除 SlashCommandCache 类，直接从 SDK 获取斜杠命令
- 添加 Map 缓存大小限制（100 条）防止内存增长
- 添加 OpenAI/Codex 模型上下文限制（GPT-5.x、o3、o1 系列）
- 在 GenericToolBlock 添加 webfetch 到可折叠工具列表
- 添加前端使用百分比数据验证
- 提取 formatCountdown 为共享工具函数
- 为新对话框功能添加完整的国际化支持

##### **2026年1月31日（v0.1.7-beta4）**

English:

✨ Features
- Add input history recording with Tab key completion and configurable settings toggle
- Add persistent storage for input history in ~/.codemoss/inputHistory.json with management UI in settings
- Add interactive Diff view with Apply/Reject buttons and state persistence across sessions
- Add local handling for new session commands (/clear, /new, /reset) to bypass confirmation dialog
- Add disk cache for slash commands with 7-day TTL and preload on component mount

🐛 Fixes
- Fix placeholder text filtering when uploading images (avoid "已上传附件:" in content)
- Fix user message copy button position overlap issue
- Fix stale input values during submission by adding cancelPendingInput
- Fix stdin handling for parameter passing in node scripts
- Fix attachment placeholder i18n (replace hardcoded Chinese with standardized English format)
- Fix new file rejection in diff view: delete file instead of restoring empty content

🔧 Improvements
- Extract completion trigger detection to dedicated useCompletionTriggerDetection hook
- Improve history completion code quality: add MAX_COUNT_RECORDS limit, custom event sync, boundary checks
- Improve chat input hover and resize handle interactions with border glow effect
- Extract reusable CopyButton component from duplicate implementations
- Refactor diff utilities: extract DiffBrowserBridge and ContentRebuildUtil classes
- Add path security validation with isPathWithinProject method and improved traversal detection
- Increase input box min-height from 3 lines to 4 lines
- Add comprehensive i18n support for history management and diff operations

中文：

✨ Features
- 新增输入历史记录功能，支持 Tab 键补全，可在设置中自由开关
- 新增输入历史持久化存储（~/.codemoss/inputHistory.json），设置页面支持历史管理 UI
- 新增交互式 Diff 视图，支持 Apply/Reject 按钮和跨会话状态持久化
- 新增本地会话命令处理（/clear、/new、/reset），跳过确认对话框直接创建新会话
- 新增斜杠命令磁盘缓存（7天 TTL），组件挂载时预加载

🐛 Fixes
- 修复上传图片时占位符文本过滤问题（避免内容中出现"已上传附件:"）
- 修复用户消息复制按钮位置遮挡问题
- 修复输入提交时的过期值问题，添加 cancelPendingInput 机制
- 修复 node 脚本中 stdin 参数传递处理
- 修复附件占位符国际化问题（将硬编码中文替换为标准化英文格式）
- 修复 Diff 视图中新文件拒绝操作：删除文件而非恢复空内容

🔧 Improvements
- 重构补全触发检测到独立 hook（useCompletionTriggerDetection）
- 改进历史补全代码质量：添加 MAX_COUNT_RECORDS 限制、自定义事件同步、边界检查
- 改进输入框悬停和调整大小手柄交互，添加边框发光效果
- 提取可复用的 CopyButton 组件，消除重复实现
- 重构 Diff 工具类：提取 DiffBrowserBridge 和 ContentRebuildUtil 类
- 添加路径安全验证（isPathWithinProject 方法）和改进的路径遍历检测
- 输入框最小高度从 3 行增加到 4 行
- 为历史管理和 Diff 操作添加完整的国际化支持

##### **2026年1月30日（v0.1.7-beta3）**

English:

✨ Features
- Add tab answering status indicator with multi-state support (ANSWERING, COMPLETED, IDLE) and auto-reset
- Add copy server config button for MCP servers with clipboard integration and env/headers sanitization
- Improve MCP server discovery: expose disabled and invalid servers alongside enabled ones
- Merge global and project MCP server configurations for complete status display
- Enhance PATH with ~/.local/bin and ~/.cargo/bin for uvx/cargo tool resolution

🐛 Fixes
- Fix EDT thread safety in tab status auto-reset callback
- Fix loading state sync during streaming (check before sending event)
- Fix chat input box border-radius selector for resize handles
- Sanitize environment variables and headers when copying MCP server config
- Remove unused cacheKeys prop from ServerCard

🔧 Improvements
- Replace boolean loading state with TabAnswerStatus enum for richer status display
- Replace inline MCP log panel with dialog for cleaner UI
- Relax command whitelist to warn instead of block user-configured servers
- Add marker-based output parsing for Java-side process communication with early termination
- Replace refresh icon with sync icon and unify icon button styling across MCP components
- Reduce log verbosity (info → debug) for tab status events
- Use language-neutral "..." suffix for answering state
- Add mobile responsive styles for MCP header buttons
- Remove per-server refresh button for cleaner UI
- Add internationalization support for tab status messages

中文：

✨ Features
- 新增标签页回答状态指示器，支持多状态显示（回答中、已完成、空闲）并自动重置
- 新增 MCP 服务器配置复制按钮，支持剪贴板集成并自动清理敏感的环境变量和请求头
- 改进 MCP 服务器发现：展示已禁用和无效的服务器完整状态
- 合并全局和项目级 MCP 服务器配置，提供完整状态展示
- 增强 PATH 环境变量，添加 ~/.local/bin 和 ~/.cargo/bin 以支持 uvx/cargo 工具解析

🐛 Fixes
- 修复标签页状态自动重置回调中的 EDT 线程安全问题
- 修复流式传输期间加载状态同步问题（发送事件前先检查状态）
- 修复聊天输入框 border-radius 选择器对调整手柄的影响
- 复制 MCP 服务器配置时自动清理环境变量和请求头中的敏感信息
- 移除 ServerCard 中未使用的 cacheKeys 属性

🔧 Improvements
- 用 TabAnswerStatus 枚举替换布尔加载状态，支持更丰富的状态展示
- 用对话框替换内联 MCP 日志面板，界面更简洁
- 放宽命令白名单限制，对用户配置的服务器改为警告而非阻止
- Java 端进程通信添加基于标记的输出解析，支持提前终止
- 统一 MCP 组件图标按钮样式，用同步图标替换刷新图标
- 降低标签页状态事件日志级别（info → debug）
- 回答状态使用语言无关的 "..." 后缀
- 新增 MCP 头部按钮的移动端响应式样式
- 移除每个服务器的独立刷新按钮，简化界面
- 添加标签页状态消息的国际化支持

##### **2026年1月28日（v0.1.7-beta2）**

English:

✨ Features
- Add MCP server tools fetching and caching system with STDIO and HTTP/SSE support
- Add resizable chat input box with vertical resize handles and localStorage persistence
- Add copy button for user messages with performance optimization
- Add project-specific MCP configuration support

🐛 Fixes
- Fix chat input box horizontal resize bug that caused width collapse
- Fix loading panel removal causing close confirmation dialog race condition
- Fix XSS vulnerability in file tag rendering with proper text escaping
- Fix memory leak in copy button timeout cleanup
- Fix FileReader error handling for file operations

🔧 Improvements
- Refactor ChatInputBox into modular components (header, footer, resize handles)
- Optimize large text handling with array+join (6+ seconds → <100ms for 50KB text)
- Add performance instrumentation with configurable thresholds and timing marks
- Improve security with delegated event handlers to prevent listener leaks
- Add text length thresholds to skip expensive operations (10K/50K/5K chars)
- Limit max file tags per render to 50 to prevent UI freeze
- Create centralized performance constants module (constants/performance.ts)
- Improve accessibility for resize handles with ARIA roles and keyboard support
- Add tools cache manager with expiry configuration for MCP servers
- Create React hooks for MCP tools update and management (useToolsUpdate, useServerData, useServerManagement)
- Refactor MCP status service into modular architecture (13+ new modules)
- Add comprehensive TypeScript type definitions for MCP components
- Reduce native listener re-subscriptions in ChatInputBox hooks
- Replace string concatenation with array+join in file tags and text content extraction
- Use fast Range API for text insertion >5K chars instead of slow execCommand

中文：

✨ Features
- 新增 MCP 服务器工具获取和缓存系统，支持 STDIO 和 HTTP/SSE 协议
- 新增聊天输入框垂直调整大小功能，支持 localStorage 持久化
- 新增用户消息复制按钮，带性能优化
- 新增项目特定 MCP 配置支持

🐛 Fixes
- 修复聊天输入框水平调整导致宽度崩溃的问题
- 修复加载面板移除导致关闭确认对话框竞态条件的问题
- 修复文件标签渲染中的 XSS 漏洞，正确转义文本
- 修复复制按钮超时清理的内存泄漏问题
- 修复 FileReader 文件操作错误处理

🔧 Improvements
- 重构 ChatInputBox 为模块化组件（header、footer、resize handles）
- 优化大文本处理，使用数组+join（50KB 文本粘贴从 6+ 秒优化至 <100ms）
- 添加性能监控工具，支持可配置阈值和计时标记
- 改进安全性，使用委托事件处理器防止监听器泄漏
- 添加文本长度阈值跳过昂贵操作（10K/50K/5K 字符）
- 限制每次渲染最多 50 个文件标签，防止 UI 冻结
- 创建集中式性能常量模块（constants/performance.ts）
- 改进调整大小手柄的可访问性，支持 ARIA 角色和键盘操作
- 添加 MCP 服务器工具缓存管理器，支持过期配置
- 创建 MCP 工具更新和管理的 React hooks（useToolsUpdate、useServerData、useServerManagement）
- 重构 MCP 状态服务为模块化架构（新增 13+ 个模块）
- 添加 MCP 组件的完整 TypeScript 类型定义
- 减少 ChatInputBox hooks 中的原生监听器重新订阅
- 在文件标签和文本内容提取中用数组+join 替换字符串拼接
- 对超过 5K 字符的文本插入使用快速 Range API 替代缓慢的 execCommand

##### **2026年1月28日（v0.1.7-beta1）**

English:

✨ Features
- Add chat input history navigation with ArrowUp/ArrowDown keys
- Add tab rename and close confirmation features
- Add AI-powered commit message generation
- Add Codex SDK image attachment support

🐛 Fixes
- Fix MCP connection failure issue
- Fix MCP invocation issue on Windows

🔧 Improvements
- Refactor ChatInputBox into modular hooks
- Improve custom model input validation and security
- Improve Action classes thread safety

中文：

✨ Features
- 聊天输入框支持上下箭头键历史记录导航
- 支持标签页重命名和关闭确认
- AI 智能生成 Git 提交消息
- Codex SDK 支持图片附件

🐛 Fixes
- 修复 MCP 连接失败问题
- 修复 Windows 系统 MCP 无法调用的问题

🔧 Improvements
- 重构 ChatInputBox 组件，拆分为独立 hooks
- 改进自定义模型输入验证和安全性
- Action 类线程安全性优化

##### **2026年1月25日（v0.1.6）**

English:
- [x] Add custom "Other" option to AskUserQuestion dialog with textarea for custom input
- [x] Auto-detect fnm (Fast Node Manager) nodejs path (#265)
- [x] Fix npm package specs quoting to preserve semver operators (^~><) on Windows (#258)
- [x] Fix macOS JCEF zoom/layout recovery after resume (#248)
- [x] Fix MCP plugin connection and invocation issues (#266)
- [x] Extract shell execution logic to ShellExecutor utility class for better reusability
- [x] Use toast notifications for error messages with type-based duration (error: 5s, warning: 3s, default: 2s)
- [x] Improve MCP status service security: command whitelist validation, unified logging, reusable functions
- [x] Add ReDoS protection with line length limits in mcp-status-service
- [x] Replace regex-based JSON parsing with bracket matching algorithm for better security
- [x] Add input length limits in AskUserQuestionDialog
- [x] Improve NpmPermissionHelper with precompiled regex and quote escaping
- [x] Extract Toast duration constants for better maintainability
- [x] Add i18n translations for "Other" option (en, es, fr, hi, ja, zh, zh-TW)
- [x] Change cancel button text to "Auto" across all languages

中文:
- [x] 在 AskUserQuestion 对话框中添加自定义 "Other" 选项，支持文本输入
- [x] 自动检测 fnm（快速 Node 管理器）的 nodejs 路径 (#265)
- [x] 修复 Windows 上 npm 包规格引用问题，保留 semver 操作符（^~><）(#258)
- [x] 修复 macOS JCEF 休眠恢复后的缩放/布局问题 (#248)
- [x] 修复 MCP 插件无法正常连接调用的问题 (#266)
- [x] 提取 shell 执行逻辑到 ShellExecutor 工具类，提升代码复用性
- [x] 使用 toast 通知替代错误消息，根据类型设置显示时长（错误: 5秒，警告: 3秒，默认: 2秒）
- [x] 改进 MCP 状态服务安全性：命令白名单验证、统一日志系统、提取可复用函数
- [x] 在 mcp-status-service 中添加 ReDoS 防护，限制行长度
- [x] 用括号匹配算法替换基于正则的 JSON 解析，提升安全性
- [x] 在 AskUserQuestionDialog 中添加输入长度限制
- [x] 改进 NpmPermissionHelper，添加预编译正则和引号转义
- [x] 提取 Toast 显示时长常量，提升可维护性
- [x] 为 "Other" 选项添加多语言翻译（en、es、fr、hi、ja、zh、zh-TW）
- [x] 将取消按钮文本统一更改为 "Auto"

##### **2026年1月24日（v0.1.6-beta3）**

English:
- [x] Add StatusPanel with task tracking, subagent status, and file changes undo
- [x] Add session index cache system with in-memory caching (5min TTL) and disk persistence
- [x] Add BashToolGroupBlock for batch command display with timeline view
- [x] Extract and display command-message tag content from user input
- [x] Extract settings state management into custom hooks (useProviderManagement, useCodexProviderManagement, useAgentManagement)
- [x] Add useIsToolDenied shared hook to reduce code duplication
- [x] Add useFileChanges hook with single/batch undo support
- [x] Add useSubagents hook for background task status tracking
- [x] Fix cursor position preservation during input value sync and file tag rendering
- [x] Fix permission handling issues (JSON parse error handling, stale state cleanup, React safety)
- [x] Fix BashToolGroupBlock expanded item scrolling by increasing max-height
- [x] Fix BridgeDirectoryResolver filesystem sync race condition
- [x] Refactor: remove duplicate LOG.info/debugLog calls in permission services
- [x] Refactor: extract permission timeout as named constants with cross-reference comments
- [x] Clean up frontend console logs

中文:
- [x] 新增状态面板（StatusPanel）：支持任务跟踪、子代理状态显示和文件变更撤销
- [x] 新增会话索引缓存系统：内存缓存（5分钟 TTL）+ 磁盘持久化
- [x] 新增批量命令显示组件（BashToolGroupBlock）：支持时间线视图
- [x] 提取并显示用户输入中的 command-message 标签内容
- [x] 提取设置状态管理到自定义 hooks（useProviderManagement、useCodexProviderManagement、useAgentManagement）
- [x] 新增 useIsToolDenied 共享 hook，减少代码重复
- [x] 新增 useFileChanges hook，支持单个/批量撤销功能
- [x] 新增 useSubagents hook，用于后台任务状态跟踪
- [x] 修复输入框光标位置：输入值同步和文件标签渲染时保持光标位置
- [x] 修复权限处理问题（JSON 解析错误处理、过期状态清理、React 安全性）
- [x] 修复 BashToolGroupBlock 展开项滚动问题
- [x] 修复 BridgeDirectoryResolver 文件系统同步竞态条件
- [x] 重构：移除权限服务中的重复 LOG.info/debugLog 调用
- [x] 重构：提取权限超时为命名常量并添加交叉引用注释
- [x] 清理前端 console.log 语句

##### **2026年1月22日（v0.1.6-beta2）**

English:
- [x] Add terminal support and enhance terminal monitoring features
- [x] Add keyboard shortcuts for Quick Fix action
- [x] Add RunConfigMonitorService to monitor Run/Debug service output
- [x] Add dev mode detection and DevTools support
- [x] Add Follow IDE theme option with reliable theme detection
- [x] Add permission isolation per IDE session
- [x] Filter @ file search results with .gitignore rules
- [x] Add mermaid diagram rendering support
- [x] Add send file path to CCG from project tree context menu
- [x] Add sponsor section to settings with i18n support
- [x] Fix Codex usage updates from result messages
- [x] Fix: remove redundance in terminal output
- [x] Fix: inject IDE theme at HTML load time to prevent flash
- [x] Fix: downgrade Claude SDK to v0.2.3
- [x] Fix: defer run-config monitoring to EDT
- [x] Refactor: improve code quality, memory management, and security
- [x] Refactor: improve PermissionService code quality

中文:
- [x] 添加终端支持并增强终端监控功能
- [x] 添加 Quick Fix 操作的键盘快捷键
- [x] 添加 RunConfigMonitorService 监控 Run/Debug 服务输出
- [x] 添加开发模式检测和 DevTools 支持
- [x] 添加跟随 IDE 主题选项，支持可靠的主题检测
- [x] 实现每个 IDE 会话的权限隔离
- [x] 根据 .gitignore 规则过滤 @ 文件搜索结果
- [x] 添加 mermaid 图表渲染支持
- [x] 添加从项目树右键菜单发送文件路径到 CCG 功能
- [x] 在设置中添加赞助商部分（支持国际化）
- [x] 修复 Codex 使用量统计更新问题
- [x] 修复终端输出中的冗余内容
- [x] 修复 HTML 加载时注入 IDE 主题以防止闪烁
- [x] 修复：降级 Claude SDK 到 v0.2.3
- [x] 修复：将 run-config 监控推迟到 EDT
- [x] 重构：改进代码质量、内存管理和安全性
- [x] 重构：改进 PermissionService 代码质量

##### **2026年1月19日（v0.1.6-beta1）**

English:
- [x] Fix dialog appearing in wrong IDEA window when multiple instances are open
- [x] Enable streaming responses by default for smoother experience
- [x] Fix session state occasionally becoming abnormal
- [x] Use system native save dialog when exporting sessions
- [x] Fix settings tab losing input when switching tabs
- [x] Fix usage statistics accuracy
- [x] Fix custom Node.js path compatibility issue

中文:
- [x] 修复多开IDEA时，弹窗可能跑到其他IDEA窗口的问题
- [x] 默认开启流式回复，响应更流畅
- [x] 修复会话状态偶尔异常的问题
- [x] 导出会话时使用系统原生保存对话框
- [x] 修复切换设置页签时丢失已填写内容的问题
- [x] 修复使用统计不准确的问题
- [x] 修复自定义Node.js路径的兼容性问题

##### **2026年1月17日（v0.1.5）**

English:
- [x] Add batch grouping for consecutive Read and Edit tool blocks
- [x] Add status message notifications for reconnection and other status info
- [x] Add automatic retries mechanism
- [x] Add Codex MCP server management (CRUD operations)
- [x] Enhance Codex integration with file context injection (@ references)
- [x] Support active file content auto-injection for Codex
- [x] Add AGENTS.md instruction collection support for Codex
- [x] Filter Codex session history by current project path
- [x] Add acceptEdits permission mode for Codex auto-edit approval
- [x] Auto-expand latest thinking block during streaming
- [x] Enhance TodoPanel with current task title and stopped state display
- [x] Add WebSearch to collapsible tool blocks
- [x] Fix MCP popups display issue
- [x] Fix AskUserQuestion tool result handling
- [x] Fix UUID sync for user messages and filesystem I/O timing issue
- [x] Resolve race condition in bridge extraction and improve path handling
- [x] Improve Windows sandbox compatibility (use danger-full-access on Windows)
- [x] Handle JCEF remote mode NPE with dedicated error panel
- [x] Unify tool status indicator styles and layout adjustments
- [x] Support local.properties to specify JDK and Node paths
- [x] Decompose App.tsx into modular components and hooks (2652 → 306 lines)
- [x] Decompose ChatInputBox into modular hooks architecture (8 custom hooks)
- [x] Replace deprecated execCommand with modern Selection API
- [x] Optimize chat interface performance with smart object reuse
- [x] Add multi-level caching and content-visibility optimization
- [x] Add OpenCode provider option
- [x] Improve UI/UX and enhance i18n support

中文:
- [x] 新增连续Read和Edit工具块的批量分组显示
- [x] 新增状态消息通知（重连等状态信息）
- [x] 新增自动重试机制
- [x] 新增Codex MCP服务器管理（增删改查）
- [x] 增强Codex文件上下文注入（支持@引用）
- [x] 支持Codex自动注入当前活动文件内容
- [x] 支持Codex的AGENTS.md指令集合
- [x] 按当前项目路径过滤Codex会话历史
- [x] 新增Codex自动编辑审批的acceptEdits权限模式
- [x] 流式输出时自动展开最新的思考块
- [x] 增强TodoPanel显示当前任务标题和停止状态
- [x] WebSearch加入可折叠工具块
- [x] 修复MCP弹窗显示问题
- [x] 修复AskUserQuestion工具结果处理
- [x] 修复用户消息UUID同步和文件系统I/O时序问题
- [x] 解决bridge解压竞态条件并改进路径处理
- [x] 改进Windows沙箱兼容性（Windows使用danger-full-access模式）
- [x] 处理JCEF远程模式空指针，提供专用错误面板和引导
- [x] 统一工具状态指示器样式和布局调整
- [x] 支持local.properties指定JDK和Node路径
- [x] 重构App.tsx为模块化组件和hooks（2652行→306行）
- [x] 重构ChatInputBox为模块化hooks架构（8个自定义hooks）
- [x] 用现代Selection API替换已废弃的execCommand
- [x] 优化聊天界面性能（智能对象复用）
- [x] 添加多级缓存和content-visibility优化
- [x] 新增OpenCode供应商选项
- [x] 改进UI/UX并增强国际化支持

##### **2026年1月13日（v0.1.5-beta4）**

English:
- [x] Add experimental PyCharm support with Python semantic context collection #pycharm
- [x] Add Codex reasoning effort selector with responsive UI improvements #codex
- [x] Add configurable send shortcut for chat input (Ctrl+Enter / Cmd+Enter)
- [x] Add copy message button for assistant responses
- [x] Fix ai-bridge extraction waiting mechanism improvement
- [x] Fix ai-bridge localization issues
- [x] Adjust Codex button container query breakpoint for better responsiveness
- [x] Update Codex reasoning effort levels

中文:
- [x] 添加实验性 PyCharm 支持，支持 Python 语义上下文收集
- [x] 添加 Codex 推理努力程度选择器，优化响应式 UI
- [x] 添加可配置的发送快捷键（Ctrl+Enter / Cmd+Enter）
- [x] 添加助手回复的复制消息按钮
- [x] 修复 ai-bridge 解压等待机制
- [x] 修复 ai-bridge 国际化问题
- [x] 调整 Codex 按钮容器查询断点，提升响应式体验
- [x] 更新 Codex 推理努力程度级别

##### **2026年1月11日（v0.1.5-beta3）**
English:
- [x] Implement Quick Fix feature with Claude integration (right-click context menu)
- [x] Add npm permission issue detection and auto-fix mechanism with retry support
- [x] Add nvmd (Node Version Manager Desktop) support and custom Node.js path configuration
- [x] Improve tab management: rename tabs to sequential format (AI1, AI2, etc.), add "New Tab" button
- [x] Prevent closing the last tab in tool window
- [x] Pass agent prompt per-tab instead of using global setting
- [x] Add response size guard (1MB limit) to prevent regex issues
- [x] Fix Windows package aiBridge issue
- [x] Fix SDK process error display
- [x] Fix Quick Fix timing and Settings streaming state synchronization issues
- [x] Rename "Quick Fix with Claude" to "Ask Claude Code GUI" with i18n support (8 languages)

中文:
- [x] 实现标签页管理（多开AI功能），添加"新建标签页"按钮
- [x] 实现Quick Fix功能与Claude集成（右键上下文菜单）
- [x] 添加npm权限问题检测和自动修复机制，支持重试
- [x] 添加nvmd（Node版本管理器桌面版）支持和自定义Node.js路径配置
- [x] 防止关闭工具窗口中的最后一个标签页
- [x] 每个标签页独立使用各自选择的智能体，而非全局设置
- [x] 添加响应大小限制（1MB）以防止正则表达式问题
- [x] 修复Windows打包aiBridge问题
- [x] 修复SDK进程错误显示问题
- [x] 修复Quick Fix时序和Settings流式状态同步问题
- [x] 将"Quick Fix with Claude"重命名为"Ask Claude Code GUI"，支持8种语言国际化

##### **2026年1月10日（v0.1.5-beta2）**

English:
- [x] Add streaming transmission toggle switch (Claude Code)
- [x] Add local settings.json provider option with i18n support
- [x] Implement SDK lazy loading architecture with concurrency control
- [x] Add Claude getMcpServerStatus API
- [x] Add JCEF support check and improve input handling
- [x] Improve ai-bridge caching and cleanup mechanism
- [x] Improve IME input handling and UI feedback
- [x] Fix Unix permissions preservation during extraction
- [x] Replace native title tooltips with custom CSS tooltips
- [x] Move vConsole button to top-left corner
- [x] Add contributing guidelines (CONTRIBUTING.md)
- [x] Refactor README with dual AI engine features description
- [x] Improve security and performance optimizations

中文:
- [x] 增加流式传输开关（Claude Code）
- [x] 增加本地 settings.json Provider 选项及国际化支持
- [x] 实现 SDK 懒加载架构，增加并发控制和安全增强
- [x] 增加 Claude getMcpServerStatus API
- [x] 增加 JCEF 支持检测，改进输入处理
- [x] 优化 ai-bridge 缓存和清理机制
- [x] 改进中文输入法处理和 UI 反馈
- [x] 修复解压时 Unix 权限丢失问题
- [x] 工具按钮使用自定义 CSS 提示框替代原生 title
- [x] 将 vConsole 按钮移至左上角
- [x] 添加贡献指南（CONTRIBUTING.md）
- [x] 重构 README，突出双 AI 引擎特性描述
- [x] 提升安全性和性能优化

##### **2026年1月8日（v0.1.5-beta1）**

English:
- [x] Implement conversation rewind feature with message selection dialog and ESC shortcut support
- [x] Add JCEF availability check with user-friendly error panel
- [x] Optimize IME composition detection for better input accuracy
- [x] Add draft input state to preserve content during page navigation
- [x] Add getMcpServerStatus API for MCP server status query
- [x] Improve security: refactor PowerShell command construction to prevent injection
- [x] Improve performance: add caching and timeout safeguards for archive extraction
- [x] Preserve Unix file permissions during extraction
- [x] Add automatic cleanup of outdated ai-bridge cache on plugin version change
- [x] Fix bridge directory null check during extraction

中文:
- [x] 实现对话回退功能，支持消息选择对话框和 ESC 快捷键
- [x] 添加 JCEF 可用性检查，提供友好的错误提示面板
- [x] 优化输入法组合检测，提升输入准确性
- [x] 添加草稿输入状态，页面导航时保留内容
- [x] 添加 getMcpServerStatus API，支持查询 MCP 服务器状态
- [x] 安全改进：重构 PowerShell 命令构建以防止注入攻击
- [x] 性能改进：为压缩包解压添加缓存和超时保护
- [x] 解压时保留 Unix 文件权限
- [x] 插件版本更新时自动清理过期的 ai-bridge 缓存
- [x] 修复解压过程中桥接目录空指针检查

##### **2026年1月7日（v0.1.4）**

English:
- [x] Integrate Codex conversation functionality #codex
- [x] Implement Codex environment variable key reading
- [x] Implement Codex provider editing
- [x] Implement Codex agent support
- [x] Implement Codex usage statistics
- [x] Implement Codex enhanced prompts (actually powered by Claude)
- [x] Implement asynchronous extraction on first launch to prevent IDEA blocking
- [x] Disable slash command periodic update to resolve abnormal API request issues

中文:
- [x] 适配Codex对话功能
- [x] 实现Codex读取环境变量Key的功能
- [x] 实现Codex供应商编辑
- [x] 实现Codex智能体
- [x] 实现Codex使用统计
- [x] 实现Codex增强提示词（其实走的是Claude）
- [x] 实现首次异步解压，防止阻塞IDEA
- [x] 禁用斜杠指令定时更新功能，解决异常定时请求接口的问题

##### **2026年1月5日（v0.1.4-beta7）**

English:
- [x] P1 (fix) Fix permission dialog rejection issue in proxy mode
- [x] P1 (feat) Support official subscription-based login on macOS
- [x] P2 (fix) Resolve some error messages

中文:
- [x] P1 (fix) 修复代理模式下权限弹窗被拒绝的问题
- [x] P1 (feat) 适配Mac下官方订阅制登录的功能
- [x] P2 (fix) 解决某些报错提示

##### **2026年1月5日（v0.1.4-beta6）**

English:
- [x] P0 (bug) Fix permission dialog exception causing plugin black screen issue on Windows

中文:
- [x] P0（BUG）修复权限弹窗异常导致 Windows 下插件黑屏的问题

##### **2026年1月4日（v0.1.4-beta5）**

English:
- [x] P0 (feat) Support asking questions from CLI login state (initial) #LaCreArthur
- [x] P1 (feat) Auto-localization based on IDEA language settings
- [x] P1 (improve) Refine localization text details
- [x] P1 (feat) Add enable/disable toggle for MCP servers
- [x] P1 (feat) Add /init and /review built-in slash commands
- [x] P1 (perf) Optimize initial slash command loading logic
- [x] P1 (style) Polish UI details
- [x] P2 (feat) Support Ask User Question feature
- [x] P3 (improve) Fallback UI font to editor font #gadfly3173

中文:
- [x] P0（feat）支持从 CLI 登录状态下进行提问的功能（初版） #LaCreArthur
- [x] P1（feat）读取 IDEA 语言信息，自动本地化
- [x] P1（improve）完善本地化文案细节
- [x] P1（feat）MCP 服务器支持开启/关闭功能
- [x] P1（feat）新增 /init 和 /review 斜杠内置命令
- [x] P1（perf）优化首次加载斜杠指令逻辑
- [x] P1（style）优化部分 UI 细节
- [x] P2（feat）适配 Ask User Question 功能
- [x] P3（improve）UI 字体回落至编辑器字体 #gadfly3173

##### **2026年1月2日（v0.1.4-beta3）**

- [x] P0（feat）实现初版Agent智能体功能（提示词注入）
- [x] P1（fix）修复进入到历史记录再回来页面对话异常问题 #ｓｕ＇ｑｉａｎｇ
- [x] P2（fix）修复文件引用标签显示不存在文件夹的问题 #ｓｕ＇ｑｉａｎｇ
- [x] P2（feat）完善node版本检查 #gadfly3173

##### **2026年1月1日（v0.1.4-beta2）**

- [x] P0（feat）添加强化提示功能 #xiexiaofei
- [x] P1（feat）支持艾特多个文件的
- [x] P1（feat）优化选中文案提示词，解决AI识别不稳定的问题
- [x] P2（fix）修复删除会话后仍显示已删除会话的问题 #ｓｕ＇ｑｉａｎｇ
- [x] P2（feat）取消用户发送信息MD渲染，取消默认删除换行空格
- [x] P2（feat）增加当前字体信息展示功能
- [x] P2（feat）增加供应商设置JSON-格式化按钮
- [x] P3（fix）解决下拉列表点击不了的问题（PR#110产生的小问题）

##### **12月31日（v0.1.4-beta1）**

- [x] P1（feat）增加读取IDE字体设置
- [x] P2（feat）显示mcp服务连接状态 #gadfly3173e
- [x] P3（fix）增加用户提问问题上下折叠功能（在长度超过7行触发）
- [x] P3（UI）优化部分UI展示效果

##### **12月30日（v0.1.3）**

- [x] P1（fix）完善异常情况下的错误提醒

##### **12月26日（v0.1.2-beta7）**

- [x] P0（feat）默认增加CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC为"1"，降低遥测等问题
- [x] P1（fix）减少无法操作思考模式的问题
- [x] P1（fix）减少某些情况下一直重复编辑的问题
- [x] P3（UI）优化输入框更多功能弹窗UI触发区域

##### **12月25日（v0.1.2-beta6）**

- [x] P1（ui）将模式切换入口放到最外层
- [x] P1（feat）修复输入法组合输入渲染残留问题 #gadfly3173e
- [x] P2（BUG）修复主动思考按钮无法点击问题
- [x] P3（UX）优化三级菜单弹窗交互效果

##### **12月25日（v0.1.2-beta5）**

- [x] P0（fix）优化性能，解决输入框输入卡顿的问题（6000+对话也不卡）
- [x] P1（feat）增加主动思考配置入口
- [x] P1（fix）解决某些情况下cc-switch.db文件解析有问题
- [x] P2（fix）再次优化代码，降低window下出现无法编辑写入的BUG
- [x] P2（fix）再次优化代码，降低权限弹窗弹到其他窗口的概率
- [x] P2（fix）完善工具过程展示（之前默认全展示为成功，现在会有过程）#gadfly3173e

##### **12月25日（v0.1.2-beta4）**

- [x] P0（BUG）修复某些情况下，AI无法写入编辑的问题
- [x] P2（fix）优化提示词，解决#Lxxx-xxx 类型引入无法被AI准确理解的问题
- [x] P2（feat）实现模式切换持久化存储（不会随编辑器关闭而重置）
- [x] P3（feat）实现代码块区域复制功能

##### **12月24日（v0.1.2-beta3）**

- [x] P0（feat）实现Claude Code 模式切换功能（包括全自动权限模式）
- [x] P1（UI）优化了输入框底部按钮区域交互样式
- [x] P3（UI）优化了代码块展示样式

##### **12月23日（v0.1.2-beta2）**

- [x] P0（BUG）解决斜杠指令无法弹出的问题
- [x] P3（UI）增加90%字体的设置样式
- [x] P3（UI）优化历史对话记录样式间距过大问题（统一为对话过程中那种紧凑样式）
- [x] P3（UI）修复亮色模式下某些样式问题

##### **12月21日（v0.1.2）**

- [x] 增加字体缩放功能
- [x] 增加DIFF对比功能
- [x] 增加收藏功能
- [x] 增加修改标题功能
- [x] 增加根据标题搜索历史记录功能
- [x] 修复 alwaysThinkingEnabled 失效问题

##### **12月18日（v0.1.1-beta4）**

- [x] 解决 开启多个IDEA终端，权限弹窗 异常问题
- [x] 支持消息导出功能 #hpstream
- [x] 修复删除历史记录的某个小bug
- [x] 整体优化部分逻辑代码 #gadfly3173e

##### **12月11日（v0.1.1）**

- [x] P0（feat）实现当前打开的文件路径（将当前打开的文件信息默认发送给AI）
- [x] P0（feat）实现国际化功能
- [x] P0（feat）重构供应商管理列表，支持导入cc-switch配置
- [x] Pfeat）实现文件支持拖拽入输入框的功能（#gadfly3173 PR）
- [x] P1（feat）增加删除历史会话功能（由群友 PR）
- [x] P1（feat）增加Skills功能（由群友 PR）
- [x] P1（feat）增加右键选中代码，发送到插件的功能（#lxm1007 PR）
- [x] P1（fix）完善和重构 @文件功能，使@文件功能变得好用
- [x] P2（fix）解决输入框部分快捷操作失效的问题

##### **12月5日（v0.0.9）**

- [x] P0（feat）支持基础版本的MCP
- [x] P0（fix）解决window下，输入某些字符导致错误的问题
- [x] P0（fix）解决window下，使用node安装claude路径无法识别的问题
- [x] P0（fix）解决输入框光标无法快捷移动的问题
- [x] P0（fix）修改配置页面，之前只能展示两个字段，现在可以配置和展示多个字段
- [x] P1（feat）增加回到顶部，或者回到底部 按钮功能
- [x] P2（feat）支持文件信息点击跳转功能
- [x] P2（UI）优化权限弹窗样式
- [x] P2（fix）解决DIFF组件统计不精准的问题
- [x] P3（fix）打开历史会话自动定位到最底部
- [x] P3（fix）优化文件夹可点击效果
- [x] P3（fix）优化输入框工具切换icon
- [x] P3（fix）取消MD区域文件可点击功能
- [x] P3（UI）解决渠道删除按钮背景颜色问题
- [x] P3（fix）将点击供应商链接调跳转改为复制链接，以防止出现问题




##### **12月2日（v0.0.8）**

- [x] P0（feat）增加主动调整Node路径的功能，用以适配五花八门的Node路径
- [x] P1（feat）增加白色主题
- [x] P1（feat）将渠道配置功能与cc-switch解耦，防止规则改变导致渠道丢失
- [x] P1（feat）增加各种错误情况下的提示功能，减少空白展示情况
- [x] P1（feat）优化@文件功能（回车发送问题还未解决）
- [x] P2（fix）解决 运行命令 右侧小圆点总是展示置灰的问题
- [x] P2（fix）解决对话超时后，新建对话，原来的对话还在执行，点停止按钮也没反应
- [x] P2（UX）优化多处其他UI以及交互细节
- [x] P3（chore）插件兼容23.2版本IDEA版本




---

##### **12月1日（v0.0.7-beta2）**

- [x] P0: 重构代码 channel-manager.js 和 ClaudeSDKBridge.java 主代码
- [x] P1: 解决某些三方API兼容性问题

##### **11月30日（v0.0.7）**

- [x] P0: 支持选择 Opus4.5 进行提问
- [x] P0: 将权限弹窗由系统弹窗改为页面内弹窗，并且增加了允许且不再询问的功能
- [x] P1: 重构展示区域UI效果
- [x] P3: 优化顶部按钮展示问题
- [x] P3: 优化Loding样式
- [x] P5: 优化样式细节




##### **11月27日（v0.0.6）**

- [x] 重构 输入框UI交互
- [x] 输入框 支持发送图片
- [x] 输入框 支持模型容量统计
- [x] 优化 数据统计页面 UI样式
- [x] 优化 设置页面侧边栏展示样式
- [x] 重构 多平台兼容性问题
- [x] 解决某些特殊情况下响应无法中断的BUG




##### **11月26日（v0.0.5）**

- [x] 增加使用统计
- [x] 解决Window下新建问题按钮失效问题
- [x] 优化一些细节样式



##### **11月24日（v0.0.4）**

- [x] 实现简易版本cc-switch功能
- [x] 解决一些小的交互问题




##### **11月23日（v0.0.3）**

- [x] 解决一些核心交互阻塞流程
- [x] 重构交互页面UI展示



##### **11月22日**

- [x] 改进临时目录与权限逻辑
- [x] 拆分纯html，采用 Vite + React + TS 开发
- [x] 将前端资源CDN下载本地打包，加快首屏速度


##### **11月21日（v0.0.2）**

完成简易的，GUI对话 权限控制功能


文件写入功能展示



##### 11月20日

完成简易的，GUI对话基础页面


完成简易的，GUI对话页面，历史消息渲染功能


完成简易的，GUI页面，对话 + 回复 功能（**完成 claude-bridge 核心**）


##### 11月19日（v0.0.1） - 实现历史记录读取功能
