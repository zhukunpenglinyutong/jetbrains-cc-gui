# CC GUI 代码质量优化计划：一次对话只做一项

**第一轮已收尾，验收仍有两项缺口。** Q01–Q20 已全部实施，18 项已验证。Q10 缺 Windows 最终插件校验，Q19 分离窗口偶发空白，Q21 因此保留待验证。原先的四个重载回归失败已由 `fb2be1b2a` 修复，补验结果见 Q21。各任务保留当时的测试记录。

基线：2026-12-13，`feature/v0.7`，`d162db833`。这是执行计划，不是完成报告。后续以当前工作树为准，不需要切回基线。目标是消除错读和重复工作，再把高频改动隔离到可单测的模块；不以拆了多少文件、删了多少行为目标。

## 新对话怎么开始

在这个仓库新开对话，复制下面这段，每次只替换编号。建议从 **Q01** 开始。

```text
请读取 AGENTS.md 和 docs/plans/2026-12-13-code-quality.md 的通用规则、验证命令及 Q01 任务卡。只执行 Q01，先核对当前代码和前置条件，再实现并验证，不要只给方案。只更新总表中本项的状态与证据，列出改动、测试结果、未验证项和剩余风险，然后停止。不要执行下一项，不要创建分支、提交或推送。
```

如果只需复核某项，把“实现并验证”改为“只读复核，不改代码和总表”。使用同一工作树，或确保新工作树能看到本文件和所需的前置改动。不要让两个对话同时改同一份工作树。

## 任务总表

默认按编号顺序。**只想先解决用户可见问题，做 Q01–Q06，再用 Q21 验收已完成项即可。** 想先做低风险清理，可在 Q01 后跳到 Q07。没有硬前置的任务可按需挑选；“建议”只为减少重复改动。Q11–Q19 是可选的局部重构，按后续实际修改频率决定是否做。

工作量指评审范围，不代表工时：小 = 单一局部改动；中 = 一个模块及其调用方；大 = 跨端或并发边界。状态使用 `待做 / 已验证 / 待验证 / 受阻 / 无需改动`。最后一列填写实际测试数、关键指标或阻塞原因，不要填预计结果。

| 编号 | 单次交付 | 优先级 · 工作量 | 前置 | 状态 | 证据或阻塞原因 |
| --- | --- | --- | --- | --- | --- |
| Q01 | 修复 DSH 导出错读 Claude | P0 · 中 | 无 | 已验证 | 修前同 ID 返回 Claude 正文，修后仅 DSH，合法空数组与失败分开，未知来源拒绝。定向 6/6，JVM 3582 通过、35 跳过（Gradle JDK 24，测试 JBR 21）。 |
| Q02 | 历史列表与导出的 Provider 一致性 | P1 · 中 | Q01 | 已验证 | 两处分支改为共用解析和穷尽分派，11 个来源的读取器替身均匹配。定向 440 通过、1 跳过，JVM 3593 通过、35 跳过。 |
| Q03 | IDE 直接保存会话，取消全文往返 | P1 · 大 | Q01，建议 Q02 后 | 已验证 | 10 MiB 工具内容，Base64 下行 + save_json 请求体 24467413→0 字节，文件 10486049 字节逐字一致。定向 10，JVM 3600 通过/35 跳过，CHAT 562，WEB 4132+6 和类型通过。假选择器保存/取消/失败通过。Q21 补验中，IDEA 原生取消未写文件，保存一次，回读会话 ID、中文和 emoji 正确。 |
| Q04 | 重复工具 ID 下的流式历史扫描 | P1 · 大 | 无 | 已验证 | 100/1000 轮 30 次尾部更新，重复 ID 的 Hook 历史读取 6200/62000→0/0，唯一 ID 均 0。跳过两函数重建（强制重建仍为 6000/60000）。定向 82、CHAT 562、WEB 4141+6 和类型通过，BENCH 4 组顺序通过。 |
| Q05 | Codex 子代理离线状态批量读取 | P1 · 大 | 无 | 已验证 | 1/8/64 全离线冷缓存批次及父扫描各 1/8/64→1/1/1，目录遍历 2/16/72→2/2/2；64 半命中 32/32/40→1/1/2。热缓存零扫描，全原生零离线。定向 56、轮询 9、JVM 3604 通过/35 跳过。Q10 构建发现 9 处漏大括号，独立修正后 Checkstyle 及定向 56 通过。 |
| Q06 | 声音配置每次只读取一次 | P2 · 小 | 无 | 已验证 | 首次加载、变更通知的 readConfig 实测各 4→1（不计保存），两次请求间文件变更可见，默认值及更新失败回退通过。定向 72，JVM 3606 通过/35 跳过。 |
| Q07 | 清理前端旧导出转换器 | P2 · 小 | 无，建议 Q03 后 | 已验证 | 全仓无转换器消费者，生产删 374 行，含下载测试净删 337 行。下载实现逐字相同，有桥/无桥各一次。定向 168，WEB 4143+6 和类型通过。 |
| Q08 | 核实并清理两个 Codex 旧模块 | P2 · 小 | 无 | 已验证 | command-utils 10 个导出及 agents-loader 1 个均无消费者或公共入口，文件名只见历史记录和计划。同名 Java/TS 实现独立。净删 186+56 行。CODEX 197，隔离 HOME 修正后 NODE 2384 通过/29 跳过，入口校验及打包无残留。 |
| Q09 | 清理三个 Java 私有方法候选 | P2 · 小 | 无 | 已验证 | textContentBlocks、extractEnvConfig、resolveAuthMethod 各只见私有声明，无反射或注解，删 9+16+4 行，公开 API 不变。定向 82，JVM 3606 通过/35 跳过。 |
| Q10 | 正式桥接包排除项目测试文件 | P2 · 中 | 无 | 待验证 | macOS 重打包 123 JS + 41 MJS 测试→0，原始减少 2197141 字节，ZIP 6036918→5484775，其他 558 条内容和权限相同。解压启动、buildPlugin 内嵌包与哈希、NODE 2384 通过/29 跳过。Q21 补验确认 Windows CI 已跑桥接打包和内容断言，仍缺 Windows 最终插件内嵌包校验及解压入口冒烟。 |
| Q11 | 分离 Gemini 数据库快照的资源管理 | P2 · 中 | 无 | 已验证 | SQLite 资源管理单模块，旧重置/复制导出保留，无调用的 readTurnStoredAgentUsages 已移除。普通/WAL 均 1→1 次，原文件不变且失败清理。前后快照 5、GEMINI 236，NODE 2389 通过/29 跳过。 |
| Q12 | 分离 Gemini 单步事件的用量处理 | P2 · 中 | 无，建议 Q11 后 | 已验证 | 每轮独立用量状态，先记流再按原条件读库。前后 12 项事件序列一致，重复序号只结算一次，无序号 ERROR 合并 22/3/4，取消无标记。GEMINI 238，NODE 2391 通过/29 跳过。 |
| Q13 | 分离前端历史分页回调 | P2 · 中 | 无 | 已验证 | 分页缓冲/超时/游标统一清理，消息回调 1571→1331 行。CHAT 563、WEB 4144+6 和类型通过，Java 79 通过/1 跳过。E2E 776 通过/44 跳过/4 失败，分页重点 12/12。起点 12b9a686a 同样在 chat-input:545 四尺寸收到单个 Hello。 |
| Q14 | 分离 Claude 后台跟进消息 | P2 · 中 | 无，建议 Q13 后 | 已验证 | 消息回调 1331→1055 行，跟进去重及延后提交按窗口持有。跨会话同 UUID、回执、重放、旧快照与流结束前后 CHAT 均 564，WEB 4145+6 和类型通过，Java 23。 |
| Q15 | 分离 Codex 线程设置转换与比较 | P2 · 中 | 无 | 已验证 | 新旧 672 组请求及 4704 次生效判断相同。假客户端启动/恢复/更新及已生效零追加更新通过，CODEX 前后各 199，NODE 2393 通过/29 跳过。 |
| Q16 | 分离两类 AI 功能配置的解析规则 | P2 · 中 | 无，建议 Q06 后 | 已验证 | 共用解析和回退规则，读取仍先解析再探测，保存仍在同一事务内读写各一次。旧模型、非法值、缺省、部分更新及并发前后均 19，JVM 3607 通过/35 跳过，Checkstyle 通过。 |
| Q17 | 分离 Java 历史分批和分片算法 | P2 · 中 | 无 | 已验证 | 两处发送方复用同一分片实现，算法逐字一致。50 条/180000 转义字符限制、空输入、混合超长、转义和 emoji 边界前后各 124 通过/1 跳过，CHAT 564，JVM 3610 通过/35 跳过，Checkstyle 通过。 |
| Q18 | 分离 Webview 启动脚本构造 | P3 · 中 | 无 | 已验证 | 仅提取配置脚本。定向前后各 54，Node 实跑旧代次拒收、空对象和特殊字符，CHAT 564。AppKit 阻塞后加临时 UIElement 重跑 JVM 3611 通过/35 跳过，Checkstyle 通过。独立 JCEF 122 合成页首次/重载各四项顺序正确，Q21 补验在 IDEA 2024.3.1 中确认两个标签首次打开和重载成功，代次递增，编辑框已渲染。 |
| Q19 | 分离聊天窗口的渲染协调状态 | P3 · 中 | 无 | 待验证 | 仅移出窗口刷新，OSR 呈现与超时仍在窗口。定向前后各 64，JVM 3613 通过/35 跳过，Checkstyle 通过。独立 JCEF 合成双标签切换 20 次、分离和重载均有帧回调，关闭待刷新 0，Q21 补验在 IDEA 中观察到分离窗口偶发空白，重新停靠恢复。原因及前台键盘焦点待核实。 |
| Q20 | 新增改动的代码规模提醒，不拦截存量 | P3 · 中 | 无，可选 | 已验证 | 零依赖测试 4/4。首超 500/800 或超长文件净增至少 50 行。node scripts/changed-source-size.mjs 12b9a686a HEAD 仅提醒 SubagentHistoryService.java 915→976 (+61)。本地模拟基准脚本、缺失跳过和 YAML 原任务一致，远程 CI 未跑。 |
| Q21 | 对已完成项做独立回归验收 | 验收 · 大 | 至少一项已实施 | 待验证 | 12b9a686a→677762a4c 复验 Q01–Q20。16 项通过，Q03/10/18/19 缺原生保存、Windows 或完整 IDE 验证。JVM 3613/跳 35，NODE 2393/跳 29，WEB 4145+6 和类型、CHAT 564、Checkstyle、buildPlugin 通过。桥包 5486903 字节，165 项测试均排除，内嵌哈希及解压入口正常。BENCH 4 组更新中位数前后相同。E2E 776 通过/44 跳过/4 失败，历史重点 12/12；起点相同四尺寸重现单个 Hello，复跑 npm --prefix webview run test:e2e -- e2e/chat-input.spec.ts:545。远程 CI 未跑。<br>**补验 fb2be1b2a**（仅补验缺口，前次结果保留）。重载回放四尺寸均通过，E2E 780 通过/44 跳过/0 失败。WEB 4148+6 和类型、CHAT 567、JVM 3613/跳 35、NODE 2393/跳 29、Checkstyle、buildPlugin 及内嵌桥包哈希通过。macOS IDEA 2024.3.1 安全模式、JCEF 122、临时项目和合成会话。Q03 原生取消无文件，保存一次，JSON 会话 ID、中文及 emoji 正确。Q18 两页首次打开及重载均从第 1 代进入第 2 代，编辑框可见。Q19 快切 20 次后重载、分离，曾出现 Swing 可见但页面 hidden、窗口空白，重新停靠恢复。确认关闭后待刷新 0，另一次未确认关闭的等待超时。替换为 Q19 前窗口实现与当前版各复测 5 次，页面均报告 visible，未定位偶发空白原因，前台键盘焦点待验。Q10 [570a16cbe 的 Windows CI](https://github.com/zhukunpenglinyutong/jetbrains-cc-gui/actions/runs/49105251012/job/151052269219) 桥包构建及断言通过，Windows 最终插件内嵌包未验。BENCH 四组顺序通过，另跑 --stress，Claude / Codex 千轮→万轮恢复中位数分别为 15.8→97.7 / 16.0→84.8 ms。 |

## 通用规则

1. 开始先看 `git status -sb`、当前 HEAD、对应目录的 `AGENTS.md`、`CONTRIBUTING.md` 和已有差异。按类名或函数名定位，行号只对应基线。不要覆盖、暂存或还原他人改动，不要沿用旧计划中的授权。除本卡、直接关联测试和本项状态行外，不改其他内容。
2. **核对前置的实际行为，不只看勾选状态。** 硬前置未满足则说明缺口并停止，不代做前置。若问题已解决，运行相关验证并记为“无需改动”；若文件变动使范围明显扩大，说明新情况，停止而不是顺带重写。
3. Bug 先写能失败的回归测试，性能先记可重复基线，重构先用测试固定现有输入输出。仅用临时目录、假桥接、模拟 CLI 和合成数据，不访问个人会话、凭据或真实付费模型。不要把测试改成只检查源码字符串。
4. 涉及聊天、历史、流式或窗口，先读 `docs/testing/chat-message-invariants.md` 和 `docs/testing/session-isolation.md`。保留消息顺序、身份、重复 ID 的消歧、会话切换屏障、旧事件拒收、取消及超时。更改消息链路同时核对发送端和接收端，包括旧调用方。
5. 不新增依赖、端点或预设，不升级版本，不混入全仓格式化。用户可见文字走现有国际化机制。只改源码，不手改生成文件、打包资源或 `node_modules`。纯重构不夹带行为修复；额外发现放在回复里，不扩展当前卡。
6. 跑本卡的定向测试和新增测试，再跑所涉及模块的完整检查。运行 `git diff --check`、`git status --short`，核对未跟踪文件及本次改动边界。测试不全、失败未定性或缺少必要实机验证就标“待验证”，不要报全绿。其他任务有未提交改动时，用开工前后的差异区分归属，不执行全局回滚。
7. 结束只更新本项状态及证据，并回复：编号与结论、改动文件、验证命令和结果、前后指标或等价性证据、未覆盖风险、如何单独撤回本项。**停止，等用户开下一次对话。** 不自动提交、推送、建分支或启动下一项。

## 验证命令

从仓库根目录执行。沿用 CI 的 Node.js 22、JDK 21，Java 目标 17。仅依赖缺失的首次检出按需运行 `npm --prefix webview ci`、`npm --prefix ai-bridge ci`。下文 `J/` = `src/main/java/com/github/claudecodegui/`，`W/` = `webview/src/`，`B/` = `ai-bridge/services/`。命令中的路径无需替换缩写。

| 代号 | 用途 | 根目录命令 |
| --- | --- | --- |
| JVM | Java 完整检查 | `./gradlew test` |
| NODE | 桥接层完整检查 | `node --experimental-sqlite --test "ai-bridge/**/*.test.js" "ai-bridge/**/*.test.mjs"` |
| WEB | Webview 单测和类型检查 | `npm --prefix webview run prebuild && npm --prefix webview test` |
| CHAT | 聊天回调、顺序及隔离定向验证 | `npm --prefix webview run prebuild && (cd webview && ./node_modules/.bin/vitest run src/hooks/useWindowCallbacks.test.ts src/hooks/windowCallbacks/ src/useAppChatController.test.tsx)` |
| E2E | 浏览器交互，需 Playwright Chromium | `npm --prefix webview run test:e2e` |
| BENCH | 同环境下比较长会话，见 `docs/testing/chat-performance.md` | `npm --prefix webview run bench:chat` |
| GEMINI | Gemini 单次与常驻路径 | `node --experimental-sqlite --test ai-bridge/services/gemini/message-service.test.js ai-bridge/services/gemini/persistent-agy-service.test.js` |
| CODEX | Codex 核心服务 | `node --experimental-sqlite --test ai-bridge/services/codex/codex-appserver-service.test.js ai-bridge/services/codex/persistent-codex-service.test.js` |

定向 Java 命令中的 `-PskipWebview=true` 只用于快速反馈，不能代替完整检查。**基线尚无三个测试类**：Q01 建议新增 `HistoryExportServiceTest`，Q03 新增 `FileExportHandlerTest`，Q06 新增 `SoundSettingsHandlerTest`。本卡命令已预留这些筛选器，先写测试再运行；若复用其他类，按实际类名调整 `--tests`，确认新用例确实执行。前端定向 Vitest 命令前先运行 `npm --prefix webview run prebuild`。已有基线失败须单列，不能以本次无关修复掩盖。打包和浏览器命令可能生成资源，执行前后检查工作树。

## 第一轮：先修正确性和重复工作

### Q01 · DSH 导出不再读取 Claude 历史

**入口**：`J/handler/history/HistoryExportService.java` 的 `loadMessagesForExport`、`J/provider/dsh/DshHistoryReader.java`；对照 `W/hooks/useSessionManagement.ts` 的 `exportHistorySession` 和 `HistoryHandler` 的 `export_session`。基线已在隔离目录复现：请求 `dsh`，没有 Claude 同 ID 时返回空数组；构造同 ID 的 Claude 文件后返回 Claude 文本。

1. 参考 `CrossDirectoryClaudeActionsTest` 和 `DshHistoryReaderRestoreTest`，用临时 Claude 目录和假 DSH 读取器模拟同一 ID、不同正文。先证明现有导出会选错；测试要走实际导出分发，不只测读取器。
2. 使用 DSH 已有的、能区分读取失败与合法空数组的读取路径。当前带取消参数的重载会传播失败，两参数重载可能吞掉失败。不要启动真实 DSH Host、读取 Claude 文件来替代失败或放宽读取限制。
3. 明确区分 `claude`、缺失 Provider 的旧请求和显式未知值。已有请求中历史行 Provider 优先于当前窗口；未知值明确失败，不默认读取 Claude。沿用原有导出协议，本项不做 Q02 或 Q03。

**验收**：DSH 非空仅含 DSH 消息；合法空会话可导出；超时、畸形响应、未知 Provider 不进入成功保存；同 ID 不串读；原 Claude 跨目录授权测试仍过。记录修前失败与修后结果。

**验证**：`./gradlew -PskipWebview=true test --tests '*HistoryExport*Test' --tests '*DshHistoryReaderRestoreTest' --tests '*CrossDirectoryClaudeActionsTest'`，再跑 JVM。前端若需改动，加 `useSessionManagement.test.ts` 和 WEB。

### Q02 · 让历史列表与导出共用 Provider 判定

**入口**：`J/handler/history/HistoryLoadService.java`、`HistoryExportService.java`、`J/cli/CliToolId.java`。先验证 Q01。问题是两个功能各写一套分支，新增 CLI 容易漏一处，不是所有读取器都应有相同签名。

1. 列出实际支持的历史来源。基线为 `claude` 加 `codex / grok / opencode / kimi / minimax / gemini / zcode / pi / omp / dsh`。`CliToolId` 本身不含 Claude，不可把解析失败当成 Claude。
2. 只统一历史域的来源解析和能力声明，尽量复用已有标识与穷尽分支。列表、导出的业务参数仍分别处理，尤其是 Claude/Codex 仓库匹配、WSL 路径、DSH 失败传播。不要为每家再加一套空壳类。
3. 加参数化契约测试：每个可列出的来源必须有明确导出路径或明确拒绝；新枚举值漏配时测试应失败。用替身检查实际选中的读取器，不用复制两份预期列表互相比对。

**验收**：所有现有来源行为有对应测试；未知来源不跨读；旧请求兼容；标题、收藏、活跃状态不变。本项不统一删除、搜索、会话恢复等其他功能。

**验证**：`./gradlew -PskipWebview=true test --tests '*handler.history.*' --tests '*DshHistoryReaderRestoreTest'`，再跑 JVM。

### Q03 · 会话导出不再跨 Java 与 Webview 传两次正文

**入口**：`J/handler/history/HistoryExportService.java`、`J/handler/file/FileExportHandler.java`、`W/hooks/windowCallbacks/registerCallbacks/sessionCallbacks.ts`、`W/utils/exportMarkdown.ts`。前置 Q01。基线合成样本中 10.33 MiB JSON 对应约 24.48 MiB 双向负载；这是编码字节估算，不是内存峰值或实机速度。

1. 用假保存器固定 `sessionId / title / provider / messages`、文件名清洗、ID 前缀、扩展名、UTF-8 和缩进约定。对比含中文、emoji、引号、换行、嵌套工具结果的文件；测试取消、失败与超大样本。大样本在测试中生成，不提交大文件。
2. 从已有保存逻辑提取可复用的 Java 保存入口；`export_session` 保留，读取和写文件不占用 IDE 事件线程，文件选择器仍在事件线程。避免同一会话同时走旧回调与新保存路径。不要信任前端提供的任意写入路径。
3. 核对 `onExportSessionData`、`save_json`、`downloadJSON` 的其他调用者和浏览器行为。只移除 IDE 导出主路径对全文回传的依赖，保留仍需的旧接口与浏览器下载。不要为省开销截断历史。

**验收**：对同一合成会话，正常 IDE 导出跨端正文 **0 字节**，只发请求、状态或错误；只弹一次保存框，取消不写文件，失败不报成功。导出 JSON 内容及顺序等价，Q01 全部通过。列出前后字节数与计数口径。

**验证**：`./gradlew -PskipWebview=true test --tests '*HistoryExport*Test' --tests '*FileExport*Test' --tests '*CrossDirectoryClaudeActionsTest'`，再跑 JVM、CHAT、WEB。实机用临时会话验证保存与取消；没有 IDE 时注明未测，浏览器不能替代原生对话框。

### Q04 · 重复工具 ID 时，纯文字更新不重扫历史

**入口**：`W/hooks/useChatComputations.ts` 的 `findDisplayedResult`、`W/utils/displayToolResults.ts` 的 `displayToolResults` 和 `keepDisplayedLookup`、`W/hooks/useMessageProcessing.ts`。唯一 ID 已有快速路径，不要重写普通场景。

1. 在 `useChatComputations.test.ts` 和 `displayToolResults.test.ts` 增加计数用例。合成 100 与 1,000 轮，每轮一组调用及回执，仅前两轮复用 ID；预热后让最后一条纯文本增长 30 次。唯一 ID 作对照。基线单独调用两个工具函数时，1,000 轮有 60,000 次历史 `getBlocks` 访问；实际 Hook 的统计口径要另记。
2. 优先复用现有工具结构索引和稳定前缀。只有明确证明历史及显示映射未变时才跳过重建；不能只看数组长度、最后一条 ID 或文本长度。不要把扫描转移成每次全量哈希、深比较或序列化。
3. 验证重复 ID 跨轮、同一合并行多次调用、隐藏消息、迟到回执、中间修正、前插历史、清空与换会话。歧义时宁可没有回执，也不能挂错；不可无限持有旧会话对象。

**验收**：预热后纯文字尾部变化不再遍历未变历史来构建或比较重复 ID 索引；两种长度下，相关历史访问次数不随历史长度增长。回执不变时查询引用稳定，改变时立刻可见。报告计数，不把它说成渲染次数或耗时。

**验证**：`(cd webview && ./node_modules/.bin/vitest run src/utils/displayToolResults.test.ts src/hooks/useChatComputations.test.ts src/hooks/useMessageProcessing.test.ts)`，再跑 CHAT、WEB、BENCH。普通浏览器基准未必触发 ID 碰撞，不能代替新增用例。

### Q05 · 保留原生查询，只合并离线子代理状态读取

**入口**：`J/handler/history/SubagentHistoryService.java` 的 `loadStatusBatch` 与 `loadStatuses(..., List.of(agent))`、`CodexSubagentHistoryLoader.java` 的 `loadStatuses`、`W/hooks/useCodexSubagentStatusPolling.ts`。只处理 Codex，不改 Gemini 或前端轮询频率。

1. 用假原生读取器和临时 JSONL，分别测 1、8、64 个子代理的全原生、全离线、混合命中。记录离线批次数、父文件扫描及目录遍历次数，分开冷缓存和热缓存。先核实哪些失败允许回退。
2. 同一次请求内，合并同一父会话中允许回退的项，利用现有批量接口。保留并发上限、轮转公平性和总超时，不为离线阶段重新计时。慢原生请求不能拖丢已返回的正常项；禁止跨会话共享可变批次。
3. 按请求身份还原结果，保留 `toolUseId`、`nativeTaskId`、先前终态和原顺序；覆盖缺文件、坏记录、超时、会话切换、单项异常及重复请求。

**验收**：全原生时离线调用为 0；同父会话、全部立即可离线的标准样本只调用一次批量接口，不能每个子代理重新扫描父历史。混合慢请求按原截止时间返回，失败项不污染正常项。附前后计数。

**验证**：`./gradlew -PskipWebview=true test --tests '*SubagentHistoryService*Test' --tests '*CodexSubagentHistoryLoaderTest'`、`(cd webview && ./node_modules/.bin/vitest run src/hooks/useCodexSubagentStatusPolling.test.ts)`，再跑 JVM。

### Q06 · 声音配置用一次读取生成快照

**入口**：`J/handler/SoundSettingsHandler.java` 的 `handleGetSoundNotificationConfig`、`dispatchSoundConfigUpdate`，以及 `J/settings/CodemossSettingsService.java` 的四个声音 Getter。

1. 固定首次加载与设置变更通知的默认值、空路径、非法配置和异常行为。分别统计读取响应所需的 `readConfig()` 次数，不把保存自身的读改写算进去。
2. 一次读取后解析四个字段，两个入口复用同一份请求级快照。保留已有单字段 API、锁和写入语义。不要加跨请求缓存，也不要改播放、文件选择或其他通知。

**验收**：正常每次构造响应由 4 次读配置降为 1 次；连续两次请求之间修改文件，第二次可见；配置失败时维持原各入口的错误处理。

**验证**：`./gradlew -PskipWebview=true test --tests '*Sound*Test' --tests '*CodemossSettingsService*Test'`，再跑 JVM。

## 第二轮：删除前先证明不再使用

### Q07 · 清理旧 JSON 转换器，不误删下载能力

**入口**：`W/utils/exportMarkdown.ts` 的 `convertMessagesToJSON`。基线约 373 行相关代码是候选，不是删除配额。

1. 全仓核对符号、重导出、动态加载、测试、脚本及旧桥接；从 `sessionCallbacks.ts` 反向确认真正的下载链路。仅删除无调用的转换器及其私有辅助函数、独占导入。
2. 保留 `downloadJSON` 与仍使用的浏览器兜底；测试有 Java 桥和无 Java 桥时分别只触发一次下载。本项不改导出格式、文件名或协议，不顺手重命名文件。

**验收**：给出引用核查和实际净删行数；存在无法解释的消费者就保留并报告。**验证**：`(cd webview && ./node_modules/.bin/vitest run src/hooks/useSessionManagement.test.ts src/hooks/useWindowCallbacks.test.ts)`、新增下载测试、WEB。

### Q08 · 核实两个 Codex 旧模块是否可删

**入口**：`B/codex/codex-command-utils.js`、`B/codex/codex-agents-loader.js`。基线合计约 242 行。不要删除名称相近的工具或补丁解析器。

1. 核对每个导出符号、文件名、动态路径、包入口、Java 字符串、测试、打包脚本和 CLI 入口。区分历史变更记录、同名不同实现和真实引用。明确是否存在对仓库外承诺的公共导出。
2. 按文件独立决定，只有确认无消费者才删除；存在不确定引用的模块保留。不要删除测试或为清理改动其他业务逻辑。

**验收**：逐个列出保留或删除的证据、净删行数，桥接层启动依赖解析正常。**验证**：CODEX、NODE；如删文件，运行 `./gradlew packageAiBridge` 检查包内无残留引用。

### Q09 · 只清理三个 Java 私有方法候选

**入口**：`J/handler/CodexMessageConverter.java` 的 `textContentBlocks`、`J/settings/ProviderManager.java` 的 `extractEnvConfig`、`J/provider/grok/GrokSDKBridge.java` 的 `resolveAuthMethod`。

1. 搜索直接调用、方法引用、反射字符串、框架注解、测试和序列化约定。仅删除确认未用的方法和因此无用的导入；有疑点就保留。不要顺手调整认证、环境变量或消息转换逻辑。
2. 逐项列出证据；不为删私有方法添加断言“该方法不存在”的脆弱测试。

**验收**：编译和行为测试通过，公开 API 无变化。**验证**：`./gradlew -PskipWebview=true test --tests '*CodexMessageConverterTest' --tests '*ProviderManager*Test' --tests '*GrokSDKBridgeTest'`，再跑 JVM。

### Q10 · 发布包排除自有测试，保留运行时依赖

**入口**：`build.gradle` 的 `packageAiBridge`，同时核对 PowerShell 和 Unix `zip`。之前检查的 **0.6.9 旧产物**含 162 个自有测试文件，不代表当前版本。先重打包、保存临时基线并统计。

1. 按归档内相对路径排除项目自有 `*.test.js`、`*.test.mjs`；仅在确认无运行时引用后排除相关测试夹具。不要笼统删除名称含 `test` 的文件，不改第三方依赖内容、现有 SDK 排除、权限和符号链接策略。
2. 增加跨平台的归档内容断言：入口、运行时目录、必要文件存在，自有测试为 0。对比新旧清单，说明每一类被移除的文件，确认哈希基于最终归档。只从包中排除，不删除仓库中的测试。

**验收**：报告自有测试数、原始及压缩字节差；在临时目录解压做无凭据入口冒烟。未跑 Windows 时单列待验，不把检查脚本当作实跑。

**验证**：`./gradlew packageAiBridge`，检查 `build/ai-bridge-pack/ai-bridge.zip`；`./gradlew buildPlugin` 后核对最终插件内嵌包，跑 NODE。Windows 与 Unix 各验证一次。

## 第三轮：一次只移动一种职责

这些卡先跑原测试，再补缺失的行为用例，最后移动实现并用同一批输入核对结果。不通过增加转发层、巨型参数对象、全局单例或重复实现来缩短文件。若现有边界已清晰且无法减少耦合，给出依据后跳过。

### Q11 · Gemini：隔离数据库快照的创建、读取和释放

**入口**：`B/gemini/message-service.js` 的 `resolveDatabaseSync`、`withConversationSnapshot`、`copyBoundedFileSync`、`copyConversationDbToTemp`；核对 `persistent-agy-service.js` 的导入。此卡只分离文件和 SQLite 资源生命周期，不改轮询频率、SQL 语义或发送流程。

1. 用临时数据库固定正常读取、无 SQLite、文件消失、WAL/SHM 存在或缺失、超过大小限制、读取回调抛错的行为。检查原文件字节不变、连接关闭、临时目录清理。
2. 将快照基础设施移入同 Provider 的独立模块，查询结果解析仍归消费者。保持原模块必要导出和测试重置入口，避免两份 SQLite 缓存及循环导入。禁止直接写入活动数据库。
3. 顺便核实与快照相关的私有函数 `readTurnStoredAgentUsages` 是否还有调用；无使用证据才删除，不扩大清理范围。记录同一输入的快照次数，不宣称拆分本身提速。

**验收**：两条运行路径输出等价；失败后无临时残留；原库不变；没有新增快照读取。**验证**：GEMINI、NODE。

### Q12 · Gemini：从 `sendMessage` 分离单步用量处理

**入口**：`B/gemini/message-service.js` 的 `sendMessage`、`onLine` 中 `step_update` 分支、`streamStepUsages` 及用量结算逻辑。上次测得 `sendMessage` 含嵌套回调跨 1,219 行，本次不拆完整函数。

1. 用模拟事件序列固定有序号和无序号的 `ACTIVE → DONE/ERROR`、部分计数、重复终态、恢复时重放旧步骤、数据库补全及取消。记录事件顺序、次数和各字段，而非仅比总数。
2. 提取“当前步骤归属、用量字段合并、是否已结算”的最小状态；每轮独立创建。保留原会话过滤、轮次边界、先记录流更新再查询快照的顺序。进程启动、看门狗、工具、思考内容和最终事件发送先留在原处。

**验收**：步骤不重复计数，不借用旧轮用量，无序号终态不丢前值；输出顺序与重构前相同，无额外数据库轮询。**验证**：GEMINI、NODE。

### Q13 · Webview：将历史分页从消息回调中独立出来

**入口**：`W/hooks/windowCallbacks/registerCallbacks/messageCallbacks.ts` 的 `beginCodexHistoryPage`、`appendCodexHistoryPageBatch/Chunk`、`completeCodexHistoryPage`、分页错误及 `claudeHistoryPageInfo`；与 `J/handler/history/HistoryMessageInjector.java` 对照。

1. 先画出 `begin → batch/chunk → complete/error` 的状态归属。固定替换、前插、缺片、过期 pageId、重复完成、清空、切换会话和重试。记录消息身份、顺序与游标。
2. 提取分页回调注册及其私有状态，仅注入必要的读取和提交接口。保留与 `clearMessages`、会话切换、待处理刷新共享的重置逻辑，避免两套游标。全量同步、尾部更新、流式结束不动。

**验收**：回调名与负载不变；完整页只提交一次；不完整页保持已显示内容并可重试；旧页不能写入新会话。不要同时改 Java 分片算法。

**验证**：CHAT、WEB、E2E（重点 `webview/e2e/chat-input.spec.ts` 的历史重排和不完整页重试），另跑 `./gradlew -PskipWebview=true test --tests '*HistoryMessageInjectorTest'`。

### Q14 · Webview：隔离 Claude 后台跟进消息

**入口**：`W/hooks/windowCallbacks/registerCallbacks/messageCallbacks.ts` 的 `applyInterTurnMessage`、`onInterTurnMessage`、`onClaudeFollowUpActivity`；核对 `J/ui/toolwindow/ClaudeChatWindow.java` 的 `buildInterTurnMessagePayload`。若已执行 Q13，以最新位置为准。

1. 通过模拟回调锁定后台助手文本、仅含 `tool_result` 的用户行、重复 UUID、前台流未结束、切换后迟到事件及旧快照回放。
2. 把后台消息的识别、去重和合并规则提取为可单测的逻辑。前台流结束后的调度与会话身份复核仍在正确时点执行。保留 `__turnId` 及关联回执，不能把工具回执显示成用户气泡。

**验收**：重复投递不重复显示；过期事件拒收；合法回执能结束对应卡片；旧快照不吞掉跟进内容。不得改普通用户发送、队列或 Java 事件协议。

**验证**：CHAT、WEB、`./gradlew -PskipWebview=true test --tests '*ClaudeTaskEventTest' --tests '*ChatWindowDelegateUnreadTest'`。

### Q15 · Codex：独立线程设置映射和比较规则

**入口**：`B/codex/codex-appserver-service.js` 的 `toNativeThreadSettings`、`nativeSandboxPolicy`、`matchesManagedValues`、`normalizedServiceTier` 及实际调用者。只提取纯映射和比较，不移动运行时状态机。

1. 先用假客户端比较线程启动、恢复和更新时的请求参数，覆盖空值、默认值、嵌套数组与对象、服务等级、不同沙箱设置及原生端返回额外字段。
2. 在 Codex 目录复用或建立一个聚焦线程设置的模块，让发送与生效判断使用相同的转换规则。不要改变 RPC 顺序、权限策略、审批、重试、队列或线程切换。

**验收**：相同输入生成相同请求；已生效配置不产生额外更新；未生效配置不会被误判；无新增对外 API。**验证**：CODEX、NODE。

### Q16 · 设置服务：分离提示词增强与提交信息的配置解析

**入口**：`J/settings/CodemossSettingsService.java` 中 `getAiFeatureConfig`、`getNormalizedAiFeatureModels`、`resolveAiFeatureProvider` 及相关规则。两个功能已有公共实现，不要再按业务复制成两套。

1. 固定旧配置格式、首选 Provider 缺失、模型缺省、可用来源变化、非法字段，以及两种配置并存时互不覆盖的行为。
2. 将只依赖输入数据的归一化、选择和回退规则提取为设置域内部实现。文件读写、锁、可用性探测和原有公开方法保留在原职责方。不要修改用户配置格式、供应商预设、登录或密钥处理。

**验收**：相同配置和可用性输入产生相同输出；读写次数不增加，旧配置可读，写入不丢其他字段；新模块不依赖整个设置服务实例。

**验证**：`./gradlew -PskipWebview=true test --tests '*CodemossSettingsServicePromptEnhancerConfigTest' --tests '*CodemossSettingsServiceCommitAiConfigTest' --tests '*CodemossSettingsServiceConcurrencyTest'`，再跑 JVM。

### Q17 · Java：独立历史传输的分批与分片算法

**入口**：`J/handler/history/HistoryMessageInjector.java` 的 `partitionHistoryMessages`、`splitHistoryPayload`、`escapedCharCount`；核对 Webview 的 `appendCodexHistoryPageChunk`。不用先做 Q13。

1. 补齐空输入、刚好达到阈值、超大单条、多条混合、引号和反斜线、换行、emoji 恰在边界的用例。比较分片边界和拼接还原后的 JSON 内容。
2. 仅移动无状态的批次划分、转义长度计算和切片逻辑。页生命周期、会话归属、游标、重试、回调发送留在原处。按可见性更新直接引用这些方法的测试，不要仅为旧测试留下无意义的转发层。

**验收**：同一输入的消息顺序、批次和转义后限制不变，不截断 Unicode 代理对，不产生多余空片，浏览器仍能组合完整消息。**验证**：`./gradlew -PskipWebview=true test --tests '*HistoryMessageInjectorTest' --tests '*CodexHistoryPageIndexTest'`、JVM、CHAT。

### Q18 · Java：分离 Webview 启动脚本生成

**入口**：`J/ui/WebviewInitializer.java` 的 `buildBridgeInjection`、`buildPageContextInjection`、`guardPageScript`、`buildConfigurationInjections` 等静态构造函数。只选一组相互关联的脚本构造逻辑，不动浏览器创建或恢复流程。

1. 固定首次加载与恢复、页面代次、旧消息拒收、空配置、配置顺序及特殊字符的脚本和执行结果。查找使用这些包内方法的测试。
2. 将纯文本构造移到独立包内模块；查询对象、定时器、页面代次递增、配置缓存和浏览器释放仍由初始化流程持有。不能更改公开的桥接函数名、调用次数或注入顺序。

**验收**：脚本行为等价；过期页面不能回写；不产生新定时器或长生命周期对象。**验证**：`./gradlew -PskipWebview=true test --tests '*WebviewInitializerTest' --tests '*WebviewTabActivationTest'`、JVM、CHAT；实机核对首次打开和重载。

### Q19 · Java：分离窗口内的渲染协调状态

**入口**：`J/ui/toolwindow/ClaudeChatWindow.java` 已有 `SurfaceRefreshCoordinator`、`SurfacePresentationCoordinator`、`SurfaceAttemptTimeoutOwner` 和对应 pending 状态。优先复用这些边界，不额外设计一套窗口框架。

1. 先确认哪些状态只属于某个窗口、哪些回调捕获了外部窗口对象。固定快速切换标签、失效浏览器的迟到帧、刷新合并、超时重试和关闭后的回调行为。
2. 将可独立测试的协调状态移到同包的非公开实现；如两组相互独立且改动过大，先只做刷新协调，注明剩余边界。IDE 线程调度、JCEF 对象、销毁顺序与会话恢复仍由原窗口掌握，不改会话重载或持久化。

**验收**：各窗口独立，旧帧不使新页面就绪，关闭后不再刷新；测试直接覆盖移出的逻辑。实机快速切换两个标签、分离窗口、重载后关闭，记录白屏、焦点及残留任务情况。

**验证**：`./gradlew -PskipWebview=true test --tests '*WebviewTabActivationTest' --tests '*SurfaceFrameFenceTest' --tests '*ClaudeChatWindow*Test' --tests '*DetachedWindowManagerTest'`、JVM。无 JCEF 时写明实机缺口。

## 第四轮：避免问题再次积累

### Q20 · 可选：给新增的大文件做非阻塞提醒

**入口**：`.github/workflows/tests.yml`、`checkstyle.xml`、现有 Node 脚本。先核实现有规则；只补没有覆盖的部分。不引入新的分析平台或外部服务。

1. 对比基准与本次修改的生产源码，排除测试、生成文件、第三方代码、版本记录。仅提示新文件超过 500 行、首次跨过 500/800 行或已有超长文件继续明显增长的情况。阈值用于评审提醒，不是强制拆分标准。
2. 先做可本地运行的零依赖报告，输出路径、原行数、新行数和增量。验证新增、删除、重命名、纯移动、缩短旧文件、路径含空格及基准缺失。不要用正则推断跨语言函数长度或把静态“无引用”当作自动删除依据。
3. 若现有 CI 能取得可信基准，再接入只读、非阻塞摘要；无法取得则提示跳过。不得增加写权限、执行来自 PR 的任意命令、修改分支保护或让已有测试失败被忽略。

**验收**：未改的历史长文件不报警；测试样例可重复；不阻塞现有构建。**验证**：运行新增脚本测试和当前分支对比，提供准确复跑命令及一段样例；未实际运行远程 CI 时明确说明。

### Q21 · 独立验收，不顺手修复

**入口**：总表中已实施的卡、对应代码与测试。可多次执行，每次写明验收范围；未实施项不计入通过率。只更新本行和回复，不修改生产代码或测试。若工作树混有其他任务，仅对能归属的改动下结论。

1. 确认当前 HEAD、实际改动及可比较的前置版本。没有可复现的前测，就标明“只有后测”，不要重置工作区去制造对照。按本次范围跑 JVM、NODE、WEB；涉及 UI 交互跑 E2E，涉及 Q04 跑 BENCH，涉及 Q10 重建并检查归档。
2. 复查下面对应的验收场景。没有环境就标“未验证”，不把模拟桥接或普通 Chromium 当成 JetBrains/JCEF。不得读取真正的个人历史或连接真实模型。
3. 输出逐项结论 `通过 / 失败 / 未验证 / 未纳入`，证据、遗漏及下一次对话应单独处理的问题。失败按影响排序，给最小复现，不在验收对话中扩展修复。

| 范围 | 最低复查场景 | 应保留的证据 |
| --- | --- | --- |
| Q01–Q03、Q07 | 同 ID 不同来源、空会话、失败、取消、大会话保存 | 输出归属、正文传输字节数、保存次数、文件内容对比 |
| Q04、Q13、Q14、Q17 | 重复工具 ID、前插旧页、缺片重试、后台跟进、流中切换 | 30 次增量访问计数、顺序和身份断言、真实环境或模拟环境标识 |
| Q05、Q06 | 混合子代理、单项超时、同一次声音配置响应 | 离线批次、目录扫描、配置读取次数 |
| Q08–Q10 | 删除依据、包内运行时入口及平台差异 | 实际净删行数、归档清单和大小，不以删行数判成败 |
| Q11、Q12、Q15、Q16 | SQLite 失败清理、重复用量、线程设置、旧版配置 | 相同输入的行为对照及失败用例 |
| Q18、Q19 | 打开、重载、快速切标签、关闭窗口、过期回调 | JVM 结果与 IDE 实机结果分开列出 |
| Q20 | 新增大文件、未变存量、缩短旧文件 | 报告样例及 CI 是否实际执行 |
