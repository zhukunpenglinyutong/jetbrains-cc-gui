# CC GUI 第二轮代码质量执行计划

编制日期 2026-12-13 · 参考分支 `feature/v0.7` · 计划编制时 HEAD `9d86d7734`

[第一轮验收](2026-12-13-code-quality.md) · [第二轮审计](2026-12-13-code-quality-review.md) · [仓库约定](../../AGENTS.md) · [贡献指南](../../CONTRIBUTING.md)

**目标是让三类高频业务判断可以单独理解、独立测试和安全修改。** 先做 Gemini 工具事件配对，再做聊天流结束时的消息归属，最后做 Markdown 批注筛选。三组互相独立。第一轮 Q10 的 Windows 成品验证和 Q19 的分离窗口空白继续由原计划跟踪。本轮不改窗口生命周期、打包策略、性能节流或其他 Provider。

## 1. 新对话启动方式

使用能看到本文件的同一工作树。先确认实际 HEAD、工作区和任务表，不要切回参考提交。以下两种方式任选一种。第一段适用于整轮连续执行，第二段适用于只做一项。任务编号均以 R 开头，避免误执行第一轮 Q 任务。

### 连续执行，复制整段到新对话

```text
/goal 请执行 CC GUI 第二轮代码质量计划。先读根目录 AGENTS.md、CONTRIBUTING.md 和 docs/plans/2026-12-13-code-quality-round-2.md 全文。只做这份计划的 R01–R10。从任务表第一个未完成且具备前置条件的任务开始。每次只处理一张卡，先核实最新代码和基线，再做必要的测试、修改、构建、回归和自查。保护现有业务、消息身份与顺序、会话隔离、取消和超时。不要做无关重构，不增加依赖，不改变协议。完成一项就更新该行状态与验证证据，连同该项实际改动创建一个英文 commit，再继续下一项。不要推送、开 PR 或改动他人工作。已覆盖的测试不要重复写，已解决的任务要给出证据。环境缺失或前置不满足时按计划处理，继续可独立完成的工作。遇到需要我决定的业务语义或扩大范围的问题再问我。中断恢复时核对 Git 和表格后续做。结束给出逐项结论、提交、前后对比、测试、未验证项和风险。
```

### 只做一项，替换编号

```text
请读根目录 AGENTS.md、CONTRIBUTING.md 及 docs/plans/2026-12-13-code-quality-round-2.md 的通用规则、前置条件与任务卡。只执行 R01。核对最新代码，完成该卡的修改、验证和自查，更新本行证据。通过后单独创建一个英文 commit，不推送，汇报后停止。
```

## 2. 进度与依赖

“前置”必须核对实际代码和行为测试。前置已验证，或已有等价实现且已验证为无需改动，才可继续。组内测试卡是后续实现的依据。两张实现卡按表顺序串行做，有同一前置时可独立验收。不要同时修改同一工作树。

| 编号 | 任务 | 前置 | 范围 | 状态 | 起始提交、证据与遗留 |
| --- | --- | --- | --- | --- | --- |
| R01 | 固定 Gemini 工具事件顺序和身份 | 无 | 测试 | 已验证 | `197ae172a` GEM 首跑 235/0/3（通过/跳过/失败，以下同），临时 HOME 移出 TMPDIR 后基线 238/0/0，补测后 241/0/0，NODE 2396/29/0，node --check 通过。indexed steps、string step、conversation rotation、cancelling 覆盖混排、DB 类型、去重、换代与取消顺序。复用 Live streaming 参数回填及 soft-deny 迟到用例。仅假 CLI，生产不变。 |
| R02 | 分离有序号和无序号工具的 ID 配对 | R01 | 桥接 | 已验证 | `47dcb1a42` GEM 241/0/0，NODE 2396/29/0，node --check 通过。旧/新 ID 与队列 504 组一致（含未知状态）。onLine 判断点 132→122，pairToolId 6。仅本次发送持有 FIFO，复用 terminal、numericIdx，先收尾再清空。无序号仍按到达次序推断。 |
| R03 | 分离工具终态结果与拒绝提示的选择 | R01 | 桥接 | 已验证 | `5a561f411` 定向前测 7/0/0，GEM 243/0/0，NODE 2398/29/0，node --check 通过。576 组正文、错误位与提示读取一致。onLine 122→115，resolveTerminalToolResult 7。先去重再按需取提示，记录拒绝后发送。未完成工具保留独立兜底，stderr 时序仅模拟。 |
| R04 | 固定聊天结束、回放和会话切换行为 | 无 | 测试 | 已验证 | `86d1e9caa` CHAT 567→576/0/0；WEB 6+4157/0/0；REPLAY 前后 8/0/0（2×4，含 BUILD）；JAVA-CHAT 无头 18/0/0，前两次中断见下。补历史移位、同文异轮、未知身份、切换准备与迟到结束通知、minimal/skip 等待和 60 秒超时。复用批处理、raw 尾部、工具恢复、Codex 缩短、跟进、full 及 steer probe 前缀测试。未改生产。 |
| R05 | 分离流结束时的助手消息定位 | R04 | Webview | 已验证 | `f2ee22e46` CHAT 576/0/0，WEB 6+4157/0/0，REPLAY 8/0/0，JAVA-CHAT 18/0/0，BUILD 通过。E2E 首次 779/44/1（chromium-short menu-viewports:644 字号 6，缩放后重叠 10.84375，要求 >12），前后单例各 9/0/0，全量复跑 780/44/0，偶发原因未定。双行组合 65712 组写入/追加/原生选择一致。更新器 49→36，定位 12，归属 4→3。仍在 prev 上先选原生/原索引，再按轮次、UUID、流式占位找回，追加与写入校验留在原位。 |
| R06 | 分离待处理快照的数据读取 | R04 | Webview | 已验证 | `1d6821d35` CHAT 前后 588/0/0（新增 12，修正测试 spy 可选类型后 tsc 通过），WEB 6+4169/0/0，REPLAY 8/0/0，E2E 780/44/0，BUILD 通过。13122 组快照一致。onStreamEnd 51→33，readPendingSnapshot 17；一次正向读取，无额外解析，刷新/取消顺序未动。BENCH Chromium 148，5×24 更新，Claude 100/1000 轮中位 ms 33.8→33.9、33.8→33.8，Codex 1.2→1.0、1.3→1.3，未单测结束耗时。 |
| R07 | 固定 Markdown 批注显示与发送规则 | 无 | 测试 | 已验证 | `d733e2c14` MD 19→27/0/0，WEB 6+4177/0/0，MD-UI 前后 72/0/0（含 BUILD），JAVA-MD 25/0/0。mockPipe 核对四状态、完成与来源、空列表、顺序、单条和批量、8 秒超时后 sync 同意图重试和版本/ID 变化。四视口覆盖选区刷新、草稿、IME、移除、标记重排与载荷。Java 规则一致，未连接真实 IDE。 |
| R08 | 统一批注筛选、计数和批量发送集合 | R07 | Webview | 已验证 | `b4a98a12d` MD 27/0/0，WEB 6+4177/0/0，MD-UI 72/0/0（含 BUILD），JAVA-MD 25/0/0。16000 组可见/定位/提醒/发送结果一致。render 判断点仍 75，selectAnnotations 7。四次筛选合并为一次遍历，按钮与批量请求共享当次 ID、版本；单条、签名字段顺序和 Java 校验不变。dirty 帧仍沿用上一完整列表。 |
| R09 | 对照三组修改前后的判断点和维护边界 | 至少一组已复核 | 只读审计 | 已验证 | `400347ea9` 对照 197ae172a..400347ea9。三文件 AST 解析 6/0/0，判断点合计 1268→1266，四入口 307→259，Markdown 文件 +5。git diff --stat、范围 diff --check、changed-source-size 通过，无大小提醒。仅文档审计，无新增运行时测试。详见本卡实测。 |
| R10 | 独立回归、构建和最终验收 | R09，已实施项均有记录 | 验收 | 已验证 | `68dc82985` NODE 2398/29/0，WEB 6+4177/0/0，JVM 3613/35/0，E2E 780/44/0，PLUGIN 1/0/0，BENCH 4/0/0。Checkstyle、内嵌桥包与解包冷启动通过。范围与工作树空白检查通过。跳过项、风险及回退顺序见本卡记录。 |

状态用 `待做 / 进行中 / 已验证 / 无需改动 / 待验证 / 受阻`。只有已验证和有验证依据的无需改动算完成。首项开工时将实际起始短哈希写入本行，作为 R09、R10 的比较起点。每项记录本卡修改前 HEAD、验证命令代号、通过/跳过/失败数、关键行为和未覆盖风险。提交标题前缀用编号，如 `R02 refactor(gemini): isolate tool step pairing`。提交后在回复列出哈希，后续用 `git log --oneline --grep='^R02 '` 查询，无须为写入自身哈希再做提交。

### 本轮复测环境

在 macOS arm64 使用 Node 22.24.0、JBR 21.0.5、Chromium 和独立端口 43179。GEM、NODE 通过 `env -i` 仅传 PATH、独立临时 HOME 和 TMPDIR，两目录互不嵌套。WEB 分列 Node 脚本与 Vitest，另含测试类型检查。各套件有交叠，不累计。浏览器连接模拟桥接。

R04 首跑 JAVA-CHAT 和通过 JAVA_TOOL_OPTIONS 的重试均卡在 Swing 初始化（线程栈 `LWCToolkit.initAppkit`，测试进程终止，未取得有效计数）。`gradlew` 第 5 行覆盖该变量。后续 Gradle 命令使用 `-I` 指向临时脚本 `allprojects { tasks.withType(Test).configureEach { systemProperty 'java.awt.headless', 'true' } }`，不改仓库配置。JVM 计数取本次生成的测试 XML。

## 3. 每张卡的共同规则

1. **查现场。** 在仓库根执行 `git status -sb`、`git rev-parse --short HEAD`、`git diff --stat`、`git diff --cached --stat`，检查涉及目录的 AGENTS.md。按符号定位，行号仅作参考。续做时先核对上次提交、进度行和未提交差异。不要覆盖、暂存或还原他人工作。
2. **定边界。** 阅读[消息顺序与身份](../testing/chat-message-invariants.md)和[会话隔离](../testing/session-isolation.md)。同时查调用方、接收端、旧接口和现有测试。若确有缺陷，列出最小复现和影响，单列决策，不把行为修复混入等价重构。只有影响当前卡正确性的决策才阻塞该卡。
3. **先有对照。** 同一环境、相同输入、同一断言在生产改动前后各跑一次。测试卡只补缺失的业务断言。现有用例充分时，记录具体用例和运行结果即可。不要为追求提交数量新增空测试、同义测试或仅匹配源码的断言。遇到既有失败保留失败用例与复现命令，不放宽断言或掩盖失败。
4. **保持局部。** 优先复用已有规则或同文件小函数。仅当独立输入输出清楚、调用依赖减少或测试更容易时才拆模块。不要传整个窗口、会话、全部 refs 或成组的读写回调来换取函数变短。禁止新依赖、全局单例、通用事件框架、端点和预设变更。保留现有异步边界、发送顺序、清理顺序与错误语义。
5. **隔离验证。** 仅使用临时目录、合成数据、脱敏夹具、模拟桥接与假 CLI。桥接测试使用隔离的临时 HOME，避免继承真实 Provider 凭据或配置。不要读取个人聊天历史或调用真实模型。仅改源码，不手改生成资源、版本文件或 node_modules。新代码注释和提交信息用英文。
6. **自查再提交。** 对照基线检查所有差异、未跟踪文件、测试是否实际命中、是否引入循环依赖、额外遍历、跨轮共享状态、重复发送或吞错。执行 `git diff --check`。按新对话授权，仅暂存本卡文件和进度行，核对 `git diff --cached --check` 及提交范围，提交后检查 `git show --stat -1`、`git status -sb`。有他人的暂存内容时禁止无路径提交。纯测试、纯证据也只需一次提交。
7. **故障和恢复。** 先尝试修复环境、确认过滤器和复现基线。缺必需检查标待验证，缺必要前置标受阻，保留证据，不能记成功。未通过的生产改动不提交为完成项。若会污染后续验证，先隔离本卡差异，无法安全隔离就暂停相关工作。无冲突时继续独立组。每个已提交任务可按逆依赖顺序单独撤回，不执行全局重置。

## 4. 验证命令

从仓库根执行。Node.js 22、JDK 21，Java 目标 17。仅在依赖缺失时按仓库说明执行 `npm --prefix webview ci`、`npm --prefix ai-bridge ci`。浏览器套件需 Playwright Chromium。检查端口未被其他项目占用，必要时设置独立的 `PLAYWRIGHT_PORT`。使用项目已有工具，不新增依赖。

| 代号 | 命令 |
| --- | --- |
| GEM | `node --experimental-sqlite --test ai-bridge/services/gemini/message-service.test.js ai-bridge/services/gemini/persistent-agy-service.test.js` |
| NODE | `node --experimental-sqlite --test "ai-bridge/**/*.test.js" "ai-bridge/**/*.test.mjs"` |
| CHAT | `npm --prefix webview run prebuild && (cd webview && ./node_modules/.bin/vitest run src/hooks/useWindowCallbacks.test.ts src/hooks/windowCallbacks/ src/useAppChatController.test.tsx)` |
| REPLAY | `npm --prefix webview run test:e2e -- e2e/chat-input.spec.ts -g "reloaded stream"` |
| JAVA-CHAT | `./gradlew -PskipWebview=true test --tests '*ChatWindowDelegateTest'` |
| MD | `npm --prefix webview run prebuild && (cd webview && ./node_modules/.bin/vitest run src/nativeMarkdownAnnotations/)` |
| MD-UI | `npm --prefix webview run test:e2e -- e2e/native-markdown.spec.ts` |
| JAVA-MD | `./gradlew -PskipWebview=true test --tests '*NativeMarkdownBridgeProtocolTest' --tests '*MarkdownReviewServiceTest' --tests '*MarkdownReviewLifecycleTest'` |
| WEB | `npm --prefix webview run prebuild && npm --prefix webview test` |
| BUILD | `npm --prefix webview run build` |
| E2E | `npm --prefix webview run test:e2e` |
| JVM | `./gradlew checkstyleMain test` |
| PLUGIN | `./gradlew buildPlugin` |
| BENCH | `npm --prefix webview run bench:chat`，参见[基准说明](../testing/chat-performance.md) |

GEM、CHAT、MD 等定向命令若未包含新增文件，补跑实际文件。验证命令代号用作记录简写。E2E 的 pretest 会调用 BUILD，同一代码状态下可复用成功的构建结果。Java 定向命令只做快速检查。构建、E2E 和基准会写入共享产物，按顺序运行。不同层级的重复用例不要累计为新增测试数。

## 5. Gemini 工具事件

**入口**　[message-service.js](../../ai-bridge/services/gemini/message-service.js#L2651) 中 `sendMessage` 的 `onLine`，对照同目录 [message-service.test.js](../../ai-bridge/services/gemini/message-service.test.js) 和 [常驻路径测试](../../ai-bridge/services/gemini/persistent-agy-service.test.js)。本组不统一单次和常驻协议，不改数据库轮询、用量结算、子代理存活判定、看门狗及进程关闭。

### R01 · 记录工具事件的有序输出

**范围**　只改必要的 Gemini 测试。现有假 CLI 支持回放脱敏 JSONL，已覆盖无序号交错、会话轮换、迟到参数和拒绝提示。先按用例名称找到断言，看它们是否比较了顺序与身份，避免重造测试框架。

1. 跑 GEM。使用现有夹具或补最小合成输入，按事件到达顺序记录工具调用、工具结果、轮次结束及相关会话切换。对照 ID、名称、参数、正文、错误标志、次数。仅忽略真正随机且与身份无关的值，不排序输出。
2. 覆盖下表。对不明确的输入先记录基线，遇到语义矛盾单列，不能把错误固化成新规范。

| 输入 | 核对内容 |
| --- | --- |
| 数字 0、字符串序号、缺失和 null | 0 有效。区分 ID 使用的序号与数据库匹配所需的数字类型 |
| 两个无序号 ACTIVE，穿插有序号调用，再来 DONE 和 ERROR | 无序号按开始顺序配对，有序号事件不抢队列，返回顺序保持 |
| 无 ACTIVE 的终态、带序号的重复终态、终态后迟到 ACTIVE | 新建 ID 与重复结果抑制按基线。不要把两个无法区分的无序号终态强行合并 |
| 轮换会话后复用序号、迟到旧事件、取消时仍有未完成工具 | 区分旧代次与新代次，核对关闭未完成工具与结束标记的先后 |
| ACTIVE 有完整参数、DONE 只带路径、数据库稍后补参数 | 允许同 ID 补充输入，不能据此再发一次结果 |
| 输出为纯空白、正常非空、带错误信息、stderr 提示迟到 | 只将可用提示归属到对应工具，不能污染下一次调用 |

**验收**　测试确实经过真实事件处理函数。用例矩阵每行都能对应到测试或明确缺口。修改测试后跑 GEM 和 NODE。已有充分覆盖可记无需改动，保留具体用例名称作为 R02、R03 的前测。

### R02 · 隔离工具 ID 配对规则

**前置**　R01 通过。定位 `hasIndex`、`conversationGeneration`、`pendingUnnamedToolIds`、`emittedToolUseIds`，查找轮换时的清空逻辑。

1. 对照有序号路径的 `String(step.step_index)` 与非首代的前缀规则。无序号路径保持先进先出和原有备用编号来源。不要用真假值判定 0，也不要按名称合并工具。
2. 仅抽离“本事件对应哪个 ID”这一判断。优先使用当前发送作用域内的小函数，队列仍由该次发送持有。不能提前分配 ID、改变未知状态的处理、移走轮换清理或把去重集合变成跨请求状态。
3. 保留配对之后的迟到 ACTIVE 拒收、参数回填、事件发送和终态去重。重新检查会话切换时先收尾旧工具、再清理队列的顺序。

**验收**　R01 序列前后一致，无跨次发送共享对象。对比 `onLine` 和新函数的判断点。若只是转发调用且无法缩小理解范围，保留原实现并说明。跑 GEM、NODE。

### R03 · 隔离工具终态内容与错误标志

**前置**　R01 通过。只处理 `onLine` 工具分支中 DONE / ERROR 构造结果的逻辑，查阅 `extractToolResultText`、`takeDenyNotice`、`noteToolDenial` 和 `flushUnresolvedTools`。

1. 固定显式错误消息和类型、只有输出、DONE 同时带错误字段、空白输出有或没有提示的正文与错误标志。用同轮的下一个工具证明提示不会串用。
2. 将可独立计算的结果文本和错误标志从发送副作用中分开。优先复用已有提取函数。读取拒绝提示可能消耗状态，保持原先仅在结果为空且尚未发出时读取，不能作为提前求值的参数。
3. 保持标记结果已发出、记录拒绝、实际发出结果的顺序。未完成工具的兜底路径有独立语义，不合并它与正常终态路径。

**验收**　每个可识别终态只发一次相应结果，回填不会重发，错误和取消路径不变。若需要把 stderr 缓冲区、用量结算等整组状态带入新函数，缩小范围。跑 GEM、NODE。

## 6. 聊天流结束与消息身份

**入口**　[streamingCallbacks.ts](../../webview/src/hooks/windowCallbacks/registerCallbacks/streamingCallbacks.ts#L545) 中的 `window.onStreamEnd`，对照 [messageSync.ts](../../webview/src/hooks/windowCallbacks/messageSync.ts)、[注册包装层](../../webview/src/hooks/windowCallbacks/registerCallbacks.ts)、[消息回调](../../webview/src/hooks/windowCallbacks/registerCallbacks/messageCallbacks.ts) 和 [Java 回放发送端](../../src/main/java/com/github/claudecodegui/ui/ChatWindowDelegate.java#L1223)。不修改回调签名、流式节流、超时、协议或会话切换策略。

### R04 · 记录结束时的消息列表和副作用

**范围**　只补[流式单测](../../webview/src/hooks/windowCallbacks/registerCallbacks/streamingCallbacks.test.ts)、[窗口集成测试](../../webview/src/hooks/useWindowCallbacks.test.ts) 或必要的[浏览器用例](../../webview/e2e/chat-input.spec.ts#L545)。先跑 CHAT、REPLAY、JAVA-CHAT。

| 场景 | 必须观察的结果 |
| --- | --- |
| 开始、增量和结束在同一次 React 批处理内，消息索引因历史插入或缩短失效 | 更新当前轮助手，历史内容不被覆盖，保留原有顺序 |
| 同轮工具循环令 UUID 改变、旧轮带相同文本、缺失 UUID、已落定的助手再次出现 | 区分轮次、身份相同、冲突和未知。比较完整列表，不能只查最后一条 |
| 有排队快照、纯工具助手、缺尾部文本、重复结果、未完成工具 | 正文和实际渲染的 raw 块一致，结果顺序及拒绝标志正确 |
| 回放前缀为字符串、数字、旧调用未给长度，重载后立即停止 | 已知长度 5 时 Hello 加 Hello 得到 HelloHello，缺长度沿用旧版重叠处理。真实包装层也要经过 |
| 原生 Codex 修正缩短、旧序号结束、重复结束、A 切 B 后 A 迟到 | 保留原生修正，不覆盖 B。核对加载状态、跟进消息以及结束通知次数 |
| 新问题已发送但尚未收到开始信号、会话切换准备期、取消或超时 | 覆盖 full、minimal、skip 适用路径。旧结束不能清掉下一轮的等待状态 |

**验收**　记录缺口和补测位置。REPLAY 在基线为两个场景乘四种视口，检查实际命中数。测试变更后跑 CHAT、WEB、REPLAY。改了浏览器场景再跑 E2E。后续 R05、R06 均使用这组基线。

### R05 · 分离最终助手消息的定位判断

**前置**　R04 通过。定位 `setMessages(prev => ...)` 中的 `nativeTarget`、`belongsToEndedTurn`、`compareMessageIdentity` 和回退扫描。

1. 先列出“原索引有效、同轮重定位、按 UUID 找回、身份未知但仍在流式输出、确实需要追加、无需更新”的输入与结果。保留 `__turnId`、UUID 和原生快照各自的优先级，复用现有身份比较。
2. 优先把目标定位变成依赖显式输入的判断。仍须在 React 更新函数内部使用最新的 `prev`。不在外部读取旧列表，不改原消息对象，不新增每次都运行的全历史扫描。
3. 保留目标查找之后的最终可写性检查、追加、结构块合并、未完成工具收尾和延后跟进消息的执行位置。若返回一个索引会混淆“跳过”和“追加”，先只提取归属判断，不引入通用状态机。

**验收**　比较消息顺序、数量、UUID、轮次、正文、raw 块、加载状态和结束通知。无重复气泡、不丢最后一段、不错误覆盖历史。跑 CHAT、WEB、REPLAY、JAVA-CHAT 和 E2E。

### R06 · 分离待处理快照中的数据读取

**前置**　R04 通过。定位 `__pendingUpdateJson`、`acceptFinalSequence`、`pendingToolResultMsgs` 和 `pendingClaudeCompaction`。

1. 固定空值、无效 JSON、非数组、末条助手不在数组末尾、raw 为字符串或对象、只有工具结果、压缩标记后出现普通用户消息等边界。区分 Claude 与其他来源。
2. 只分离从已解析列表读取末条助手、工具结果或压缩状态的纯计算。按现有匹配规则和顺序，避免重复解析、复制整段历史或额外扫描。普通用户消息与 `[tool_result]` 占位消息在压缩判断上不能混同。
3. 解析异常路径、序号接收、回放及原生快照提前刷新、压缩触发刷新、取消排队消息、定时器重置与 React 更新仍由原回调控制。不要在辅助函数里调用 window 或读写跨会话状态。

**验收**　复查最终快照与更晚增量冲突、提前停止及重复工具结果。对比处理顺序与 R04 基线。跑 CHAT、WEB、REPLAY、E2E。若改变遍历方式，改动前后分别跑 BENCH，报告同环境的样本和限制。

## 7. Markdown 批注显示与传输

**入口**　[原生 Markdown 前端](../../webview/src/nativeMarkdownAnnotations/index.ts#L259) 中 `render`、`send`、`isLocatable`、`isTransferable`、`statusText`。对照 [Java 传输分支](../../src/main/java/com/github/claudecodegui/markdown/NativeMarkdownAnnotations.java#L478) 和 [Java 过滤规则](../../src/main/java/com/github/claudecodegui/markdown/MarkdownReviewService.java#L287)。不变更协议、样式、快捷键、锚点算法和后端选择策略。

### R07 · 固定界面筛选与实际提交的 ID

**范围**　优先复用 [mockPipe 交互测试](../../webview/src/nativeMarkdownAnnotations/nativeMarkdownInteraction.test.ts) 和 [浏览器交互测试](../../webview/e2e/native-markdown.spec.ts)。先跑 MD、MD-UI、JAVA-MD。核对前后端各自使用的状态值，发现矛盾先单列。

以下为基线规则，假定未完成、来源存在且文档可用。可定位表示通过数据筛选，最终是否出现标记还取决于 DOM 和视口。

| 状态 | 显示在列表 | 可定位 | 可发送 | 有状态提醒 |
| --- | --- | --- | --- | --- |
| attached | 是 | 是 | 是 | 否 |
| changed | 是 | 是 | 是 | 是 |
| ambiguous | 是 | 否 | 是 | 是 |
| orphaned | 是 | 否 | 否 | 是 |

1. 叠加 `completed`、`showCompleted`、`sourceMissing` 和空列表。已完成的项目即使显示也不发送，来源缺失的项目不可定位或发送。核对总数、待处理数、按钮启用条件、列表顺序和实际发出的 ID。
2. 分别覆盖单条和批量发送。检查 `documentVersion`、`annotationIds` 与请求次数。超时后相同意图重试保持请求 ID，定期 sync 不吞掉重试。不同意图不能复用旧请求。
3. 用浏览器覆盖编辑中刷新、输入法组合、草稿保留、选区改变、当前批注被移除和标记重排。保留既有交互断言，不靠截图代替消息载荷检查。

**验收**　至少有通过真实按钮和模拟管道到达请求的行为证据。新增测试后跑 MD、WEB、MD-UI，若修改 Java 测试则跑 JAVA-MD 和 JVM。记录浏览器模拟与完整 IDE 的覆盖边界。

### R08 · 统一批注计数与发送集合

**前置**　R07 通过。当前 `render` 分别计算 all、locatable、pendingItems、sendCount，批量发送时再次过滤。先核对点击闭包和重新渲染时的数据是否一致。

1. 复用当前筛选谓词，明确列表、可定位、待处理、可发送四类集合间的关系。优先在一次渲染内复用可发送集合，让按钮启用条件与批量 ID 来源一致，不引入长期缓存。
2. 保持顺序和原请求序列化字段顺序。当前重试签名依赖 `JSON.stringify(payload)`。不要把旧 ID 和新版文档版本拼在一起。若存在原地更新，先用交互测试确认何时取值，再决定能否复用。
3. 保留活动批注和重新定位对象的失效处理、单条发送、输入框节点复用、焦点、IME、重试及清理。Java 仍独立校验提交范围，不能删掉接收端检查。

**验收**　R07 所有组合行为相同。核对全选与单条的请求内容、禁用状态、超时重试和快速刷新。跑 MD、WEB、MD-UI、JAVA-MD、BUILD。若触碰其他聊天交互，补跑 E2E。

## 8. 对照与收尾

### R09 · 检查重构是否减少理解成本

**范围**　不改生产代码或测试。比较本轮实际起点和最后一张实现卡的提交。对每个改动的函数记录判断点、跨度、所读写的外部状态、可独立测试的规则以及新引入的依赖。新函数一起列出，保留未改善或增长的结果。

| 参考函数 | 编制时跨度（行） | 判断点 | 应能单独回答的问题 |
| --- | ---: | ---: | --- |
| Gemini `onLine` | 386 | 132 | 一条工具事件配到哪个 ID，何时使用拒绝提示 |
| `window.onStreamEnd` | 468 | 51 | 哪些信息从待处理快照取得，哪些属于执行时序 |
| 上述函数的 `setMessages` 回调 | 188 | 49 | 该更新哪一条消息，何时允许追加 |
| Markdown `render` | 293 | 75 | 所见、可定位、可发送三者如何区分 |

**复测方法**　从仓库根运行下方一次性命令。依赖项目现有 TypeScript。默认从 Git 读取编制时参考点和当前提交。正式复测将第一行的参考点替换为进度表中的本轮实际起点。测未提交改动时把 `HEAD` 换为 `WORKTREE`。可把新文件路径加到 files 中，按函数名、上下文和起始行找匿名回调。

```sh
node - 9d86d7734 HEAD <<'JS'
const ts = require('./webview/node_modules/typescript');
const { execFileSync } = require('node:child_process');
const { readFileSync } = require('node:fs');
const files = [
  'ai-bridge/services/gemini/message-service.js',
  'webview/src/hooks/windowCallbacks/registerCallbacks/streamingCallbacks.ts',
  'webview/src/nativeMarkdownAnnotations/index.ts',
];
const k = ts.SyntaxKind;
const branches = new Set([k.IfStatement, k.ForStatement, k.ForOfStatement,
  k.ForInStatement, k.WhileStatement, k.DoStatement, k.ConditionalExpression,
  k.CaseClause, k.CatchClause]);
for (const ref of process.argv.slice(2)) {
  for (const path of files) {
    const text = ref === 'WORKTREE' ? readFileSync(path, 'utf8') :
      execFileSync('git', ['show', ref + ':' + path], { encoding: 'utf8' });
    const src = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
    if (src.parseDiagnostics.length) throw new Error('Parse failure: ' + path);
    let count = 0;
    function walk(node) {
      const fn = ts.isFunctionLike(node) && node.body;
      const outer = count;
      if (fn) count = 0;
      if (branches.has(node.kind) || (ts.isBinaryExpression(node) &&
          [k.AmpersandAmpersandToken, k.BarBarToken].includes(node.operatorToken.kind))) count++;
      ts.forEachChild(node, walk);
      if (!fn) return;
      const line = pos => src.getLineAndCharacterOfPosition(pos).line;
      const start = line(node.getStart());
      const name = node.name ?? node.parent?.name ?? node.parent?.left;
      console.log([ref, path, start + 1, line(node.end - 1) - start + 1,
        count, name?.getText()?.split('\n')[0] ?? 'callback'].join('\t'));
      count = outer;
    }
    walk(src);
  }
}
JS
```

输出依次为版本、路径、起始行、跨度、判断点、函数名。新增或删除的文件只对存在的版本运行，可分别传入单个版本。跨度包含嵌套函数，判断点按各函数独立统计。此处只复测相关 JS / TS 文件，不代表全仓复杂度或测试覆盖率。

**验收**　对照 `git diff --stat <本轮起点> HEAD`、`node scripts/changed-source-size.mjs <本轮起点> HEAD` 和代码差异。说明是否缩小了需要同时理解的状态范围，有无重复规则、额外扫描、只转发参数的新函数。没有行数硬指标。发现疑似回归，记录影响与最小复现，交由独立修复处理。

### R09 实测与维护边界

比较 `197ae172a..400347ea9`，使用上方脚本替换两个提交参数。函数列后为**跨度 / 判断点**，按各函数自身计判断点。父函数的跨度已含嵌套函数，不能相加。代码差异限 3 个生产文件（+156/−179）、5 个测试文件和本计划。`changed-source-size.mjs` 无提醒，范围空白检查通过。三个文件共 264→267 个函数，判断点 **1268→1266**。四个入口合计 307→259，减少的 48 个判断点中多数移入了有明确输入的局部规则。

| 函数（末版起始行） | 起点 | 末版 | 职责、外部状态和验证路径 |
| --- | ---: | ---: | --- |
| Gemini `sendMessage` 1930 | 1144 / 30 | 1125 / 30 | 仍拥有请求生命周期、进程、计时器、会话代次及工具集合。无跨请求缓存。 |
| `onLine` 2676 | 386 / 132 | 355 / 115 | 保留会话过滤、参数补全、子代理和用量处理。终态仍先标记结果，再取提示、记录拒绝、发消息。R01、R03 观察完整标记。 |
| `pairToolId` 2159 | — | 11 / 6 | 输入原序号与终态位，读本轮代次、已发调用数，只写无序号队列。空队列终态直接返回备用 ID，轮换仍由 bindConversation 收尾后清队列。 |
| `resolveTerminalToolResult` 411 | — | 12 / 7 | 状态与工具字段决定正文、错误位，复用 extractToolResultText。仅空白时调用取提示闭包（2867，1 / 0），该读取会消费 stderr，非纯函数。未合并取消路径。 |
| 聊天 `registerStreamingCallbacks` 263 | 869 / 1 | 763 / 1 | 持有回调注册、回放及序号上下文，依赖未扩展。 |
| `window.onStreamEnd` 621 | 468 / 51 | 362 / 33 | 保留 full/minimal/skip、解析与警告、序号、原生和回放先刷、压缩刷新、取消、计时器与 refs 清理、加载状态和跟进顺序。 |
| `readPendingSnapshot` 229 | — | 33 / 17 | 只读列表和 Claude 标志，复用 isCompactBoundaryMessage。一次正向遍历记录最后助手、按序工具结果和压缩位，省掉倒序找助手。工具占位行不清压缩位。R06 校验 raw、序号与副作用。 |
| `setMessages` 更新器 816 | 188 / 49 | 125 / 36 | 仍以 React 最新 prev 为准，保留原生优先、追加与写入门槛、结构合并、工具去重和 denied 集合写入。 |
| `belongsToEndedTurn` 187 | 18 / 4 | 11 / 3 | 从更新器闭包改为显式消息、轮次和快照，轮次优先于 UUID。无外部读写。 |
| `findEndedAssistantIndex` 200 | — | 28 / 12 | 传入列表、首选索引、轮次、快照和已有末助手查询函数，复用身份比较。首选命中直接返回；失配才按轮次、UUID、无身份的流式末行回退。UUID 相同但轮次冲突时找回候选，最终写入门槛阻止覆盖，也不追加。R04 校验整列。 |
| Markdown `start` 33 | 659 / 0 | 672 / 0 | 仍拥有面板、标签、管道和超时重试状态。 |
| `render` 275 | 293 / 75 | 290 / 75 | 未减少自身判断点。保留活动项、重定位、输入节点、标记绘制和单条发送。批量点击闭包（322，9 / 0→8 / 0）保留先重绘再发送，按原顺序提交当次版本和 ID。 |
| `selectAnnotations` 237 | — | 14 / 7 | 只读批注和显示开关，调用已有定位、发送和状态文案谓词（后者读取当前语言标签）。一次遍历替代四次筛选，计数不再分配待处理数组。点击不再 filter/map。R07 核对真实请求及重试。 |
| 删除的 Markdown 内联回调 | 3 个各 1 行，共 2 点 | — | 可见筛选、提醒筛选和 ID 映射由上行接管。活动项和重定位的查找回调仅更换集合名，仍各 1 / 0。 |

**收益与代价。** Gemini 文件 851→847，聊天 219→216，Markdown 198→203。Markdown 新增的显式循环与条件计入判断点，旧的 filter 内部迭代不计。保留这一增长可让按钮和发送只依赖一份有序 ID，避免二次求值。没有新增导入、协议、公共 API 或第三方依赖。局部函数通过实际回调或按钮验证，未为测试暴露接口。R02/03/05/06/08 的组合数来自临时同输入对照，分别比较 ID 与队列、结果与提示读取、写入与追加、快照字段、批注集合，不计入仓库套件。R05 菜单偶发失败未稳定复现，保留为独立观察项。

### R10 · 独立验收

1. **核对提交。** 记录当前 HEAD、起始版本、各卡提交和未提交差异。逐项给出通过、无需改动、失败或未验证。未执行项不计入通过率。只更新本卡证据，不顺手再改生产逻辑。
2. **重新验证。** 若三组都实施，依次跑 NODE、WEB、JVM、E2E、PLUGIN。只做部分组时按涉及范围选择，并说明未纳入的检查。对照 R01、R04、R07 回放关键场景。性能相关差异再跑 BENCH。重点检查新模块进入产物、首次加载无导入错误，不能用测试通过代替构建成功。
3. **核对证据。** 检查被跳过、过滤后未命中和偶发失败。浏览器模拟不等于真实 IDE，多次重试通过不抹掉原始失败。无需重做第一轮所有任务，保留第一轮遗留项的真实状态。
4. **交付。** `git diff --check`、检查已提交范围的空白错误及工作树状态。报告三组改动前后、改动文件、独立提交、验证结果、剩余风险和回退顺序。若未完成，明确下一张可执行卡及阻塞原因。

### R10 独立验收记录

验收时工作树干净，起点 `197ae172a`，最后实现 `400347ea9`，受测 HEAD `68dc82985`。按顺序完成下列检查。R10 仅更新本计划，提交可用 `git log -1 --oneline --grep='^R10 '` 查询。

| 检查 | 通过 | 跳过 | 失败 | 核验内容 |
| --- | ---: | ---: | ---: | --- |
| NODE | 2398 | 29 | 0 | R01、R03 新用例均命中。17 项 Windows，11 项未配置 SDK/CLI，1 项录制中没有推理条目。 |
| WEB | 6 + 4177 | 0 | 0 | 316 个 Vitest 文件及测试类型检查通过。窗口集成 145、流式 50、批注交互 14 已含在内。 |
| JVM | 3613 | 35 | 0 | Checkstyle 通过，405 份 XML。跳过分布在 17 个测试类，包括 WSL、平台属性、原生集成和环境限制。 |
| E2E | 780 | 44 | 0 | 含重载回放 8、批注 72、成品启动相关 5。跳过含桌面限定场景的其他视口与未提供的私有夹具。R05 菜单本次四视口均过。 |
| PLUGIN | 1 | 0 | 0 | buildPlugin 成功，ZIP 28,787,623 字节。外包、JAR、桥包 CRC 正常。 |
| BENCH | 4 | 0 | 0 | Chromium 148.0.7778.96，100/1000 轮各 5×24 次更新。Claude 中位 33.7/33.8 ms，P95 35.0/35.2 ms。Codex 中位 1.3/1.4 ms，P95 1.9/2.2 ms。每轮按序显示全部片段。 |

**成品核验。** 本次 `build/distributions/idea-claude-code-gui-0.6.9.zip` 的 SHA-256 为 `405209c2aa44af1ada306ce0b62697a3346306174116aab89a08fa1a2e5b5099`。内嵌桥包 5,486,887 字节，与包内 SHA-256 一致，无 .test.js 或 .test.mjs。Gemini 服务与 R08 提交逐字节相符，在独立 HOME 下导入 sendMessage 成功。JAR 中 129 个前端资源与构建输出一致。临时检查首次误按明文读取 CSS，按 WebviewAssetRequestHandler 的 .gz 解压规则重验，入口与样式摘要均匹配。直接加载解包资源，Chromium 冷启动两页，模拟桥接下聊天仅一个完整尾部气泡，批注仅一次发送有序可用 ID，页面异常均为 0。

**提交与回退。** 逐项提交为 R01 `47dcb1a42`、R02 `5a561f411`、R03 `86d1e9caa`、R04 `f2ee22e46`、R05 `1d6821d35`、R06 `d733e2c14`、R07 `b4a98a12d`、R08 `400347ea9`、R09 `68dc82985`，R10 即本记录。全轮回退按 R10→R01 逆序逐个 revert。单组回退先撤实现，再撤对应测试，保留其他组并按需更新证据。

**边界与建议。** 本次未运行真实模型、原生 IDE、Windows 或远程 CI。第一轮 Windows 成品和分离窗口空白仍由原计划跟踪。建议独立观察 R05 字号 6 菜单缩放的时序，保留原断言。后续如调整批注 dirty 帧策略，先约定预览落后期间的传输行为，当前 Java 会重新校验可用 ID。长函数仍包含生命周期协调，后续按高频变更的规则选择优化点。

## 9. 每项回复模板

```text
Rxx · 状态 · 起始 HEAD → 本项提交
核实结果与行为对照
修改文件、保留的调用顺序和状态边界
实际运行命令、通过 / 跳过 / 失败、未覆盖项
自查结论与风险
下一项及其前置，或停止原因
```

恢复工作时以进度表、Git 提交、实际代码、测试结果和用户指令为准。
