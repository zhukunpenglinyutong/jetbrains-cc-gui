package com.github.claudecodegui.handler.history;

import com.github.claudecodegui.bridge.NodeDetector;
import com.github.claudecodegui.handler.core.HandlerContext;
import com.github.claudecodegui.provider.codex.CodexHistoryReader;
import com.github.claudecodegui.provider.codex.CodexNativeHistoryReader;
import com.github.claudecodegui.provider.codex.CodexSDKBridge;
import com.github.claudecodegui.session.ClaudeSession;
import com.github.claudecodegui.session.MessageParser;
import com.github.claudecodegui.session.SessionCallbackFacade;
import com.github.claudecodegui.session.SessionExecutionState;
import com.github.claudecodegui.session.SessionMessageOrchestrator;
import com.github.claudecodegui.session.SessionState;
import com.github.claudecodegui.util.PlatformUtils;
import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import com.google.gson.JsonPrimitive;
import com.intellij.openapi.project.Project;
import org.junit.Test;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.lang.reflect.Proxy;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.fail;
import static org.junit.Assume.assumeTrue;

/**
 * Unit tests for provider-aware history loading, pagination, and frontend conversion.
 */
public class HistoryMessageInjectorTest {
    @Test
    public void restoresAsyncQuestionOnceAndPreservesAnswerCorrelationAcrossDifferentModelTurnIds() {
        JsonArray records = com.google.gson.JsonParser.parseString("""
                [
                {"type":"session_meta","payload":{"id":"root"}},
                {"type":"turn_context","payload":{"turn_id":"native-turn"}},
                {"type":"response_item","payload":{"type":"function_call","name":"request_user_input_async",
                "call_id":"question-call","arguments":"{\\"questions\\":[{\\"title\\":\\"Pick one.\\",\\"options\\":[\\"A\\",\\"B\\"]}]}",
                "internal_chat_message_metadata_passthrough":{"turn_id":"model-turn"}}},
                {"type":"event_msg","payload":{"type":"item_completed","thread_id":"root","turn_id":"native-turn",
                "item":{"type":"AgentMessage","id":"question-call","delivery":"async",
                "questions":[{"title":"Pick one.","options":["A","B"]}]}}},
                {"type":"response_item","payload":{"type":"function_call_output","call_id":"question-call","output":"{\\"accepted\\":true}"}},
                {"type":"event_msg","payload":{"type":"user_message","message":"Answers to your questions (request: question-call):\\n\\nPick one.\\nB"}}
                ]
                """).getAsJsonArray();
        List<JsonObject> messages = HistoryMessageInjector.convertCodexMessagesToFrontendBatch(records);
        assertEquals(2, messages.size());
        JsonObject raw = messages.get(0).getAsJsonObject().getAsJsonObject("raw");
        JsonObject question = raw.getAsJsonArray("content").get(0).getAsJsonObject();
        assertEquals("codex_user_input", question.get("name").getAsString());
        assertEquals("question-call", question.get("id").getAsString());
        assertEquals("native-turn", raw.get("codexTurnId").getAsString());
        assertEquals(2, question.getAsJsonObject("input").getAsJsonArray("questions").get(0)
                .getAsJsonObject().getAsJsonArray("options").size());
        assertEquals("userMessage", messages.get(1).getAsJsonObject().getAsJsonObject("raw").get("codexItemType").getAsString());
        assertFalse(messages.toString().contains("Request User Input Async"));
    }
    /**
     * A steered row replayed from a legacy rollout keeps its provenance after a restart.
     *
     * Codex persists a steered row twice, and the visible row comes FIRST: the
     * response_item user message, then the event_msg item_completed UserMessage whose
     * client id is the attempt id the plugin sent. The visible row must carry the steer flag
     * that belongs to it, and only to it.
     */
    @Test
    public void badgesTheSteeredRowWithItsOwnAttemptId() throws Exception {
        Path ledgerRoot = steerLedgerRoot("steer-attempt-1", "steer-attempt-2");
        JsonArray records = legacyRecords(List.of(
                new SteeredRow("队列一号 AAA", "steer-attempt-1"),
                new SteeredRow("队列二号 BBB", "steer-attempt-2")));
        List<JsonObject> messages = HistoryMessageInjector.convertCodexMessagesToFrontendBatch(records, ledgerRoot);
        assertEquals(2, messages.size());
        JsonObject first = messages.get(0).getAsJsonObject().getAsJsonObject("raw");
        assertTrue(first.get("steered").getAsBoolean());
        assertEquals("steer-attempt-1", first.get("steerId").getAsString());
        JsonObject second = messages.get(1).getAsJsonObject().getAsJsonObject("raw");
        assertTrue(second.get("steered").getAsBoolean());
        assertEquals("steer-attempt-2", second.get("steerId").getAsString());
    }

    /**
     * The most common case: one steered row among ordinary prompts. The row must get the
     * badge of its own attempt, not the previous row's.
     */
    @Test
    public void badgesTheSingleSteeredRowAndLeavesTheOrdinaryRowsAlone() throws Exception {
        Path ledgerRoot = steerLedgerRoot("steer-attempt-only");
        JsonArray records = legacyRecords(List.of(
                new SteeredRow("普通提示词", null),
                new SteeredRow("被插队的消息", "steer-attempt-only"),
                new SteeredRow("另一条普通提示词", null)));
        List<JsonObject> messages = HistoryMessageInjector.convertCodexMessagesToFrontendBatch(records, ledgerRoot);
        assertEquals(3, messages.size());
        assertFalse(messages.get(0).getAsJsonObject().getAsJsonObject("raw").has("steered"));
        JsonObject steered = messages.get(1).getAsJsonObject().getAsJsonObject("raw");
        assertTrue(steered.get("steered").getAsBoolean());
        assertEquals("steer-attempt-only", steered.get("steerId").getAsString());
        assertFalse(messages.get(2).getAsJsonObject().getAsJsonObject("raw").has("steered"));
    }

    /** An ordinary prompt whose client id was never recorded stays unbadged. */
    @Test
    public void leavesALegacyRowUnbadgedWhenItsClientIdIsNotARecordedSteerAttempt() throws Exception {
        Path ledgerRoot = steerLedgerRoot("steer-attempt-recorded");
        JsonArray records = legacyRecords(List.of(
                new SteeredRow("队列一号 AAA", "87009e25-292a-409b-b82f-2196a7f1c505")));
        List<JsonObject> messages = HistoryMessageInjector.convertCodexMessagesToFrontendBatch(records, ledgerRoot);
        assertEquals(1, messages.size());
        JsonObject raw = messages.get(0).getAsJsonObject().getAsJsonObject("raw");
        assertFalse(raw.has("steered"));
        assertFalse(raw.has("steerId"));
    }

    /** An empty ledger leaves every persisted row unbadged, and never reads the real home. */
    @Test
    public void leavesEveryLegacyRowUnbadgedWhenTheLedgerRecordsNoAttempts() throws Exception {
        Path ledgerRoot = steerLedgerRoot();
        JsonArray records = legacyRecords(List.of(
                new SteeredRow("队列一号 AAA", "steer-attempt-recorded")));
        List<JsonObject> messages = HistoryMessageInjector.convertCodexMessagesToFrontendBatch(records, ledgerRoot);
        assertEquals(1, messages.size());
        assertFalse(messages.get(0).getAsJsonObject().getAsJsonObject("raw").has("steered"));
    }

    /**
     * Two visible rows with the same text cannot be told apart by their text, so neither may
     * claim the single persisted item that carries that text.
     */
    @Test
    public void doesNotCreditASteeredRowWhenItsTextIsAmbiguous() throws Exception {
        Path ledgerRoot = steerLedgerRoot("steer-attempt-1");
        JsonArray records = new JsonArray();
        records.add(sessionMetaRecord());
        records.add(responseItemUserRecord("同样的内容"));
        records.add(responseItemUserRecord("同样的内容"));
        records.add(userItemRecord("同样的内容", "steer-attempt-1"));
        List<JsonObject> messages = HistoryMessageInjector.convertCodexMessagesToFrontendBatch(records, ledgerRoot);
        assertEquals(2, messages.size());
        for (JsonObject message : messages) {
            assertFalse(message.getAsJsonObject().getAsJsonObject("raw").has("steered"));
        }
    }

    /**
     * A reasoning row must never claim the steer badge, even when its text matches
     * the steered row's text.
     */
    @Test
    public void neverBadgesAReasoningRowWithTheSteeredText() throws Exception {
        Path ledgerRoot = steerLedgerRoot("steer-attempt-1");
        JsonArray records = new JsonArray();
        records.add(sessionMetaRecord());
        records.add(responseItemUserRecord("队列一号 AAA"));
        records.add(userItemRecord("队列一号 AAA", "steer-attempt-1"));
        records.add(responseItemReasoningRecord("队列一号 AAA"));
        List<JsonObject> messages = HistoryMessageInjector.convertCodexMessagesToFrontendBatch(records, ledgerRoot);
        assertEquals(2, messages.size());
        for (JsonObject message : messages) {
            JsonObject raw = message.getAsJsonObject().getAsJsonObject("raw");
            if ("assistant".equals(message.getAsJsonObject().get("type").getAsString())) {
                assertFalse(raw.has("steered"));
                assertFalse(raw.has("steerId"));
            }
        }
    }

    /** Only a user row may be badged; an assistant row must never claim a steer. */
    @Test
    public void neverBadgesANonUserRow() throws Exception {
        Path ledgerRoot = steerLedgerRoot("steer-attempt-1");
        JsonArray records = new JsonArray();
        records.add(sessionMetaRecord());
        records.add(responseItemUserRecord("队列一号 AAA"));
        records.add(userItemRecord("队列一号 AAA", "steer-attempt-1"));
        records.add(responseItemAssistantRecord("助手回复"));
        List<JsonObject> messages = HistoryMessageInjector.convertCodexMessagesToFrontendBatch(records, ledgerRoot);
        JsonObject assistant = messages.stream()
                .map(message -> message.getAsJsonObject())
                .filter(message -> "assistant".equals(message.get("type").getAsString()))
                .findFirst()
                .orElseThrow();
        assertFalse(assistant.getAsJsonObject("raw").has("steered"));
        assertFalse(assistant.getAsJsonObject("raw").has("steerId"));
    }

    /** One visible user prompt plus its persisted UserMessage item with a client id. */
    private record SteeredRow(String text, String clientId) {
    }

    /**
     * Builds rollout records in the order a real rollout writes them: the visible user row
     * first, then its persisted UserMessage item.
     */
    private static JsonObject responseItemReasoningRecord(String text) {
        JsonObject record = new JsonObject();
        record.addProperty("type", "response_item");
        JsonObject payload = new JsonObject();
        payload.addProperty("type", "reasoning");
        JsonArray summary = new JsonArray();
        JsonObject entry = new JsonObject();
        entry.addProperty("type", "summary_text");
        entry.addProperty("text", text);
        summary.add(entry);
        payload.add("summary", summary);
        record.add("payload", payload);
        return record;
    }

    private static JsonArray legacyRecords(List<SteeredRow> rows) {
        JsonArray records = new JsonArray();
        records.add(sessionMetaRecord());
        for (SteeredRow row : rows) {
            records.add(responseItemUserRecord(row.text()));
            records.add(userItemRecord(row.text(), row.clientId()));
        }
        return records;
    }

    private static JsonObject sessionMetaRecord() {
        JsonObject record = new JsonObject();
        record.addProperty("type", "session_meta");
        JsonObject payload = new JsonObject();
        payload.addProperty("id", "root-thread");
        record.add("payload", payload);
        return record;
    }

    private static JsonObject responseItemUserRecord(String text) {
        JsonObject record = new JsonObject();
        record.addProperty("type", "response_item");
        JsonObject payload = new JsonObject();
        payload.addProperty("type", "message");
        payload.addProperty("role", "user");
        JsonArray content = new JsonArray();
        JsonObject inputText = new JsonObject();
        inputText.addProperty("type", "input_text");
        inputText.addProperty("text", text);
        content.add(inputText);
        payload.add("content", content);
        record.add("payload", payload);
        return record;
    }

    private static JsonObject responseItemAssistantRecord(String text) {
        JsonObject record = new JsonObject();
        record.addProperty("type", "response_item");
        JsonObject payload = new JsonObject();
        payload.addProperty("type", "message");
        payload.addProperty("role", "assistant");
        JsonArray content = new JsonArray();
        JsonObject outputText = new JsonObject();
        outputText.addProperty("type", "output_text");
        outputText.addProperty("text", text);
        content.add(outputText);
        payload.add("content", content);
        record.add("payload", payload);
        return record;
    }

    private static JsonObject userItemRecord(String text, String clientId) {
        JsonObject record = new JsonObject();
        record.addProperty("type", "event_msg");
        JsonObject payload = new JsonObject();
        payload.addProperty("type", "item_completed");
        payload.addProperty("thread_id", "root-thread");
        JsonObject item = new JsonObject();
        item.addProperty("type", "UserMessage");
        item.addProperty("id", "item-" + text);
        if (clientId != null) {
            item.addProperty("client_id", clientId);
        }
        JsonArray content = new JsonArray();
        JsonObject block = new JsonObject();
        block.addProperty("type", "text");
        block.addProperty("text", text);
        content.add(block);
        item.add("content", content);
        payload.add("item", item);
        record.add("payload", payload);
        return record;
    }

    /** A ledger root that records the given attempt ids for the test thread. */
    private static Path steerLedgerRoot(String... attemptIds) throws Exception {
        Path root = Files.createTempDirectory("ccgui-steer-ledger-test");
        Path ledgerDir = root.resolve("steer-ledger");
        Files.createDirectories(ledgerDir);
        StringBuilder content = new StringBuilder();
        for (String attemptId : attemptIds) {
            content.append("{\"steerUuid\":\"").append(attemptId)
                    .append("\",\"steerId\":\"").append(attemptId)
                    .append("\",\"timestamp\":1,\"sessionId\":\"codex-root-thread\"}\n");
        }
        Files.writeString(ledgerDir.resolve("codex-root-thread.jsonl"), content.toString(),
                StandardCharsets.UTF_8);
        return root;
    }

    /** Earlier pages must follow the selected session's directory rather than the IDE project root. */
    @Test
    public void delegatesEarlierClaudePagesWithTheSessionsCustomDirectory() throws Exception {
        HandlerContext context = createContext("D:/project/demo");
        AtomicReference<String> forwarded = new AtomicReference<>();
        CountDownLatch requestForwarded = new CountDownLatch(1);
        SessionMessageOrchestrator orchestrator = new SessionMessageOrchestrator(
                null, new SessionState(), new MessageParser(), new SessionCallbackFacade(null), null) {
            /** Record only delegation so the fixture never launches a provider process. */
            @Override
            public CompletableFuture<Void> loadEarlierClaudeHistoryPage(String sessionId, String cwd, int beforeTurn) {
                forwarded.set(sessionId + "|" + cwd + "|" + beforeTurn);
                requestForwarded.countDown();
                return CompletableFuture.completedFuture(null);
            }
        };
        ClaudeSession session = new ClaudeSession(null, null, null, null) {
            /** Keep the handler on the recording history reader. */
            @Override
            public SessionMessageOrchestrator getOrchestrator() {
                return orchestrator;
            }
        };
        session.setSessionInfo("custom-session", "D:/custom/workspace");
        context.setSession(session);
        HistoryMessageInjector injector = new HistoryMessageInjector(context);

        injector.loadEarlierClaudeHistoryPage("{\"sessionId\":\"custom-session\",\"beforeTurn\":30}");

        assertTrue(requestForwarded.await(5, TimeUnit.SECONDS));
        assertEquals("custom-session|D:/custom/workspace|30", forwarded.get());
    }

    /** The browser fixture must match the actual full and paged legacy projection. */
    @Test
    public void keepsReloadedBatchFixtureAlignedWithTheHistoryReader() throws Exception {
        for (String name : List.of("codex-reloaded-tool-batch", "codex-interrupted-command-history")) {
            JsonObject fixture = com.google.gson.JsonParser.parseString(Files.readString(
                    findFixture(name))).getAsJsonObject();
            JsonArray records = fixture.getAsJsonArray("records");
            List<JsonObject> complete = HistoryMessageInjector.convertCodexMessagesToFrontendBatch(records);
            assertEquals(name, fixture.get("messages"), new com.google.gson.Gson().toJsonTree(complete));
            var page = HistoryMessageInjector.paginateCodexMessages(records, null, 30);
            assertEquals(1, page.totalTurns);
            assertEquals(complete, page.messages);
        }
    }

    /** Legacy fallback commands use their arguments unless an explicit summary was recorded. */
    @Test
    public void legacyFallbackKeepsCommandLabelsWithTheirActualArguments() {
        JsonObject message = CodexExecHistoryReplay.createToolUseMessage("command-labels", List.of(
                new CodexExecHistoryReplay.Command("git diff -- src", null, null, null, null),
                new CodexExecHistoryReplay.Command("node scripts/verify.mjs", "Verify output", null, null, null)), null);
        JsonArray blocks = message.getAsJsonObject("raw").getAsJsonArray("content");
        JsonObject bareInput = blocks.get(0).getAsJsonObject().getAsJsonObject("input");
        assertEquals("git diff -- src", bareInput.get("command").getAsString());
        assertFalse(bareInput.has("description"));
        assertEquals("Verify output", blocks.get(1).getAsJsonObject().getAsJsonObject("input").get("description").getAsString());
    }

    /** Mapped literal commands use the same command cards as native execution, including file reads and searches. */
    @Test
    public void legacyMappedCommandsKeepTheirCommandToolIdentity() {
        JsonArray records = new JsonArray();
        records.add(customToolCall("2026-10-23T00:00:00Z", "mapped-commands", "exec", """
                const commands = [
                  {command:'cat CLAUDE.md'},
                  {command:'rg --files src'},
                  {command:'tail -n 20 /tmp/build.log'}
                ];
                const results=await Promise.all(commands.map(command=>tools.shell_command(command)));
                results.forEach(text);
                """));
        records.add(customToolCallOutput("2026-10-23T00:00:01Z", "mapped-commands", "done"));

        List<JsonObject> messages = HistoryMessageInjector.convertCodexMessagesToFrontendBatch(records);
        JsonArray tools = messages.get(0).getAsJsonObject("raw").getAsJsonArray("content");
        assertEquals(3, tools.size());
        for (JsonElement tool : tools) {
            assertEquals("bash", tool.getAsJsonObject().get("name").getAsString());
            assertFalse(tool.getAsJsonObject().getAsJsonObject("input").has("description"));
        }
    }

    /**
     * The shared browser fixtures live under webview/e2e, outside the JVM test roots;
     * locate them upward so the check does not depend on the working directory.
     */
    private static Path findFixture(String name) throws java.io.IOException {
        Path dir = Path.of(System.getProperty("user.dir")).toAbsolutePath();
        for (int depth = 0; depth < 4 && dir != null; depth++, dir = dir.getParent()) {
            Path candidate = dir.resolve("webview").resolve("e2e").resolve("fixtures").resolve(name + ".json");
            if (Files.exists(candidate)) {
                return candidate;
            }
        }
        throw new java.io.IOException("Browser fixture not found: " + name);
    }

    /** Reloaded commentary and hidden reasoning share the tools' recorded turn identity. */
    @Test
    public void preservesRecordedScopeAroundNativeToolBatches() {
        JsonArray records = new JsonArray();
        records.add(com.google.gson.JsonParser.parseString("{\"type\":\"session_meta\",\"payload\":{\"id\":\"root\"}}"));
        JsonObject commentary = responseItemAssistantMessage("2026-10-09T03:31:00Z", "Checking the local changes");
        commentary.getAsJsonObject("payload").add("internal_chat_message_metadata_passthrough",
                com.google.gson.JsonParser.parseString("{\"turn_id\":\"own\"}"));
        records.add(commentary);
        records.add(com.google.gson.JsonParser.parseString("""
                {"type":"event_msg","payload":{"type":"item_completed","thread_id":"root","turn_id":"own",
                "item":{"type":"CommandExecution","id":"first","status":"completed","command":"git diff","exit_code":0}}}
                """));
        records.add(com.google.gson.JsonParser.parseString("""
                {"type":"response_item","payload":{"type":"reasoning","id":"hidden-reasoning","summary":[],
                "internal_chat_message_metadata_passthrough":{"turn_id":"own"}}}
                """));
        records.add(com.google.gson.JsonParser.parseString("""
                {"type":"event_msg","payload":{"type":"item_completed","thread_id":"root","turn_id":"own",
                "item":{"type":"CommandExecution","id":"second","status":"completed","command":"git status","exit_code":0}}}
                """));
        List<JsonObject> messages = HistoryMessageInjector.convertCodexMessagesToFrontendBatch(records);
        assertEquals(6, messages.size());
        for (JsonObject message : messages) {
            JsonObject raw = message.getAsJsonObject("raw");
            assertEquals("root", HistoryMessageInjector.getStringProperty(raw, "codexThreadId"));
            assertEquals("own", HistoryMessageInjector.getStringProperty(raw, "codexTurnId"));
        }
        assertEquals("hidden-reasoning", messages.get(3).getAsJsonObject("raw").get("uuid").getAsString().substring("codex-legacy:".length()));
        assertEquals("", getOnlyRawContentBlock(messages.get(3)).get("thinking").getAsString());
    }

    /** Native activity keeps path-only launch receipts tied to the real child thread. */
    @Test
    public void restoresNativeSubagentActivityWithoutOverwritingTheLaunch() {
        JsonArray records = new JsonArray();
        records.add(functionCall("2026-10-04T00:00:00Z", "spawn-one", "spawn_agent", "{\"task_name\":\"review_ui\"}"));
        records.add(com.google.gson.JsonParser.parseString("""
                {"type":"event_msg","payload":{"type":"item_completed","thread_id":"root","turn_id":"turn",
                "item":{"type":"SubAgentActivity","id":"spawn-one","kind":"started",
                "agent_thread_id":"child-thread","agent_path":"/root/review_ui"}}}
                """));
        List<JsonObject> messages = HistoryMessageInjector.convertCodexMessagesToFrontendBatch(records);
        assertEquals(2, messages.size());
        assertEquals("spawn_agent", getOnlyRawContentBlock(messages.get(0)).get("name").getAsString());
        JsonObject activity = messages.get(1).getAsJsonObject("raw");
        assertEquals("subAgentActivity", activity.get("codexItemType").getAsString());
        assertEquals("child-thread", getOnlyRawContentBlock(messages.get(1)).getAsJsonObject("input").get("agentThreadId").getAsString());
        assertEquals("/root/review_ui", getOnlyRawContentBlock(messages.get(1)).getAsJsonObject("input").get("agentPath").getAsString());
        assertFalse(messages.get(0).getAsJsonObject("raw").get("uuid").equals(activity.get("uuid")));
    }

    /** A completed image view has a paired result even when its item omits status. */
    @Test
    public void restoresCompletedImageViews() {
        JsonArray records = new JsonArray();
        JsonObject event = com.google.gson.JsonParser.parseString("""
                {"type":"event_msg","payload":{"type":"item_completed","thread_id":"thread","turn_id":"turn",
                "completed_at_ms":1000,"item":{"type":"ImageView","id":"image","path":"file:///preview.png"}}}
                """).getAsJsonObject();
        records.add(event);
        List<JsonObject> messages = HistoryMessageInjector.convertCodexMessagesToFrontendBatch(records);
        assertEquals(2, messages.size());
        assertEquals("imageView", getOnlyRawContentBlock(messages.get(0)).get("name").getAsString());
        assertEquals("file:///preview.png", getOnlyRawContentBlock(messages.get(0)).getAsJsonObject("input").get("path").getAsString());
        assertEquals("image", getOnlyRawContentBlock(messages.get(1)).get("tool_use_id").getAsString());
        assertFalse(getOnlyRawContentBlock(messages.get(1)).get("is_error").getAsBoolean());
    }
    /** Uses recorded file changes when a wrapper computes its patch at runtime. */
    @Test
    public void restoresRecordedFileChangeForDynamicPatch() {
        JsonArray records = new JsonArray();
        records.add(customToolCall("2026-10-02T00:00:00Z", "dynamic-patch", "exec",
                "const patch = buildPatch(); text(await tools.apply_patch(patch));"));
        JsonObject event = com.google.gson.JsonParser.parseString("""
                {"type":"event_msg","payload":{"type":"item_completed","thread_id":"thread","turn_id":"turn",
                "completed_at_ms":1000,"item":{"type":"FileChange","id":"native-patch","status":"completed",
                "changes":{"a.ts":{"type":"update","unified_diff":"@@ -1 +1 @@\\n-old\\n+new\\n","move_path":"b.ts"},
                "added.ts":{"type":"add","content":"created\\n"},"gone.ts":{"type":"delete","content":"removed\\n"}},
                "stdout":"Patch applied","stderr":""}}}
                """).getAsJsonObject();
        String original = event.toString();
        records.add(event);
        records.add(event.deepCopy());
        records.add(customToolCallOutput("2026-10-02T00:00:01Z", "dynamic-patch", "Script completed"));
        List<JsonObject> messages = HistoryMessageInjector.convertCodexMessagesToFrontendBatch(records);
        assertEquals(2, messages.size());
        JsonObject nativeRaw = messages.get(0).getAsJsonObject("raw");
        JsonObject tool = getOnlyRawContentBlock(messages.get(0));
        assertEquals("file_change", tool.get("name").getAsString());
        assertEquals("thread", nativeRaw.get("codexThreadId").getAsString());
        assertEquals("turn", nativeRaw.get("codexTurnId").getAsString());
        JsonArray changes = tool.getAsJsonObject("input").getAsJsonArray("changes");
        assertEquals(3, changes.size());
        assertEquals("b.ts", changes.get(0).getAsJsonObject().getAsJsonObject("kind").get("movePath").getAsString());
        assertEquals("+created", changes.get(1).getAsJsonObject().get("diff").getAsString());
        assertEquals("-removed", changes.get(2).getAsJsonObject().get("diff").getAsString());
        assertEquals("completed", tool.getAsJsonObject("input").get("status").getAsString());
        assertEquals("Patch applied", getOnlyRawContentBlock(messages.get(1)).get("content").getAsString());
        assertEquals(original, event.toString());
    }

    /** Preserves native failure output without borrowing the outer script's outcome. */
    @Test
    public void restoresRecordedDynamicPatchFailure() {
        JsonArray records = new JsonArray();
        records.add(customToolCall("2026-10-02T00:00:00Z", "dynamic-failed", "exec", "await tools.apply_patch(result.output);"));
        records.add(com.google.gson.JsonParser.parseString("""
                {"type":"event_msg","payload":{"type":"item_completed","thread_id":"thread","turn_id":"turn",
                "item":{"type":"FileChange","id":"native-failed","status":"failed",
                "changes":{"a.ts":{"type":"update","unified_diff":"-old\\n+new","move_path":null}},
                "stdout":"","stderr":"apply_patch verification failed"}}}
                """));
        records.add(customToolCallOutput("2026-10-02T00:00:01Z", "dynamic-failed", "Script completed"));
        List<JsonObject> messages = HistoryMessageInjector.convertCodexMessagesToFrontendBatch(records);
        assertEquals(2, messages.size());
        JsonObject output = getOnlyRawContentBlock(messages.get(1));
        assertTrue(output.get("is_error").getAsBoolean());
        assertEquals("apply_patch verification failed", output.get("content").getAsString());
    }

    /** Restores the literal patch-array loop used by the referenced session without guessing per-file outcomes. */
    @Test
    public void previewsPatchesFromImmutableArrayLoop() {
        String first = "*** Begin Patch\n*** Add File: a.ts\n+first\n*** End Patch";
        String second = "*** Begin Patch\n*** Add File: b.ts\n+second\n*** End Patch";
        var gson = new com.google.gson.Gson();
        JsonArray records = new JsonArray();
        records.add(customToolCall("2026-10-02T00:00:00Z", "patch-array", "exec",
                "const patches = [" + gson.toJson(first) + "," + gson.toJson(second)
                        + "]; for (const p of patches) text(await tools.apply_patch(p));"));
        records.add(customToolCallOutput("2026-10-02T00:00:01Z", "patch-array", "Script completed"));
        List<JsonObject> messages = HistoryMessageInjector.convertCodexMessagesToFrontendBatch(records);
        assertEquals(4, messages.size());
        for (int index = 0; index < 2; index++) {
            JsonObject tool = getOnlyRawContentBlock(messages.get(index));
            assertEquals("apply_patch", tool.get("name").getAsString());
            assertEquals(index == 0 ? first : second, tool.getAsJsonObject("input").get("patch").getAsString());
            assertEquals("unknown", tool.getAsJsonObject("input").get("status").getAsString());
        }
        assertEquals("exec", getOnlyRawContentBlock(messages.get(2)).get("name").getAsString());
        assertEquals("patch-array", getOnlyRawContentBlock(messages.get(3)).get("tool_use_id").getAsString());
    }

    /** Restores immutable literal patch bindings used by the referenced Codex session. */
    @Test
    public void restoresPatchPassedThroughConstBinding() {
        String patch = "*** Begin Patch\n*** Update File: a.ts\n@@\n-old\n+new\n*** End Patch";
        String literal = new com.google.gson.Gson().toJson(patch);
        for (String script : List.of("const patch = " + literal + "; text(await tools.apply_patch(patch));",
                "const patch = " + literal + "; text(await tools.apply_patch(patch)); text(await tools.exec_command({cmd:'pwd'}));")) {
            JsonArray records = new JsonArray();
            records.add(customToolCall("2026-10-02T00:00:00Z", "bound-patch", "exec", script));
            records.add(customToolCallOutput("2026-10-02T00:00:01Z", "bound-patch", "Script completed"));
            List<JsonObject> messages = HistoryMessageInjector.convertCodexMessagesToFrontendBatch(records);
            JsonObject tool = getOnlyRawContentBlock(messages.get(0));
            assertEquals("apply_patch", tool.get("name").getAsString());
            assertEquals(patch, tool.getAsJsonObject("input").get("patch").getAsString());
            if (script.contains("exec_command")) {
                assertEquals("unknown", tool.getAsJsonObject("input").get("status").getAsString());
                assertEquals("exec", getOnlyRawContentBlock(messages.get(1)).get("name").getAsString());
            } else {
                assertEquals(tool.get("id"), getOnlyRawContentBlock(messages.get(1)).get("tool_use_id"));
            }
        }
    }

    /** Treats escaped template interpolation as literal source inside a patch. */
    @Test
    public void restoresPatchContainingEscapedTemplateExpression() {
        JsonArray records = new JsonArray();
        records.add(customToolCall("2026-10-02T00:00:00Z", "escaped-template", "exec",
                "text(await tools.apply_patch(`*** Begin Patch\n*** Add File: a.ts\n+const value = \\${name};\n*** End Patch`));"));
        JsonObject tool = getOnlyRawContentBlock(HistoryMessageInjector.convertCodexMessagesToFrontendBatch(records).get(0));
        assertEquals("apply_patch", tool.get("name").getAsString());
        assertTrue(tool.getAsJsonObject("input").get("patch").getAsString().contains("${name}"));
    }

    @Test
    public void boundsVisibleTextByBytesAndRowCountWithoutRetainingCompletedItems() {
        var accumulator = new HistoryMessageInjector.CodexFrontendMessageAccumulator(message -> { }, message -> { });
        for (int i = 0; i < 80; i++) accumulator.accept(responseItemUserRecord("中".repeat(1000)));
        long retained = accumulator.retainedBytes();
        assertTrue(retained > 60L * 3000 && retained < 70L * 3000);
        accumulator.accept(userItemRecord("unrelated".repeat(20_000), "ignored"));
        assertEquals(retained, accumulator.retainedBytes());
        long budget = 8L * 1024 * 1024;
        for (int i = 0; i < 65; i++) {
            accumulator.accept(responseItemUserRecord("x".repeat(200_000)));
            assertTrue(accumulator.retainedBytes() <= budget);
        }
        assertTrue(accumulator.retainedBytes() > budget - 500_000);
        accumulator.accept(responseItemUserRecord("中".repeat(1_500_000)));
        assertTrue(accumulator.retainedBytes() <= budget);
        try (accumulator) {
            assertEquals(1_500_000, accumulator.pendingMessage().get("content").getAsString().length());
            assertTrue(accumulator.retainedBytes() <= budget);
        }
    }

    @Test
    public void repeatedSteersWithDistinctCompletionsStaySeparateAndBadged() throws Exception {
        Path root = steerLedgerRoot("first", "second");
        JsonArray records = legacyRecords(List.of(new SteeredRow("same", "first"), new SteeredRow("same", "second")));
        var rows = HistoryMessageInjector.convertCodexMessagesToFrontendBatch(records, root);
        assertEquals(2, rows.size());
        assertEquals("first", rows.get(0).getAsJsonObject("raw").get("steerId").getAsString());
        assertEquals("second", rows.get(1).getAsJsonObject("raw").get("steerId").getAsString());
    }

    @Test
    public void imageOnlySteerPairsWithEitherNativeRecordFormat() throws Exception {
        Path root = steerLedgerRoot("image");
        Path image = Files.write(root.resolve("sample.png"), new byte[]{1, 2, 3});
        for (boolean legacy : List.of(false, true)) {
            JsonArray records = new JsonArray();
            records.add(sessionMetaRecord());
            records.add(JsonParser.parseString("""
                    {"type":"response_item","payload":{"type":"message","role":"user","content":[
                      {"type":"input_image","image_url":"data:image/png;base64,AQID"}]}}
                    """));
            JsonObject event = JsonParser.parseString(legacy ? """
                    {"type":"event_msg","payload":{"type":"user_message","client_id":"image","message":"","local_images":[]}}
                    """ : """
                    {"type":"event_msg","payload":{"type":"item_completed","thread_id":"root-thread",
                      "item":{"type":"UserMessage","client_id":"image","content":[{"type":"local_image","path":"sample.png"}]}}}
                    """).getAsJsonObject();
            if (legacy) event.getAsJsonObject("payload").getAsJsonArray("local_images").add(image.toString());
            records.add(event);
            var rows = HistoryMessageInjector.convertCodexMessagesToFrontendBatch(records, root);
            assertEquals(1, rows.size());
            assertEquals("image", rows.get(0).getAsJsonObject("raw").get("steerId").getAsString());
        }
    }

    @Test
    public void legacyUserEventsRespectClientIdentityAndTurnScope() throws Exception {
        Path root = steerLedgerRoot("steer-1", "steer-2");
        JsonArray records = new JsonArray();
        records.add(sessionMetaRecord());
        records.add(JsonParser.parseString("""
                {"type":"event_msg","payload":{"type":"user_message","message":"continue","client_id":"ordinary","turn_id":"a"}}
                """));
        records.add(userItemRecord("continue", "steer-1"));
        JsonObject response = responseItemUserRecord("continue");
        response.getAsJsonObject("payload").addProperty("turn_id", "b");
        records.add(response);
        JsonObject event = userItemRecord("continue", "steer-1");
        event.getAsJsonObject("payload").addProperty("turn_id", "b");
        records.add(event);
        records.add(JsonParser.parseString("""
                {"type":"event_msg","payload":{"type":"user_message","message":"","local_images":["/tmp/pic.png"],"client_id":"steer-2"}}
                """));
        List<JsonObject> rows = HistoryMessageInjector.convertCodexMessagesToFrontendBatch(records, root);
        assertEquals(3, rows.size());
        assertFalse(rows.get(0).getAsJsonObject("raw").has("steered"));
        assertEquals("steer-1", rows.get(1).getAsJsonObject("raw").get("steerId").getAsString());
        assertEquals("steer-2", rows.get(2).getAsJsonObject("raw").get("steerId").getAsString());
    }

    /** Running and completed process owners must charge their command text to the replay budget. */
    @Test
    public void accountsForCommandOwnersUntilTheirNativeCompletionArrives() {
        var accumulator = new HistoryMessageInjector.CodexFrontendMessageAccumulator(message -> { }, message -> { });
        String command = "printf " + "x".repeat(20_000);
        accumulator.accept(customToolCall("2026-10-02T00:00:00Z", "started", "exec",
                "text(await tools.exec_command({cmd:" + new com.google.gson.Gson().toJson(command) + "}));"));
        accumulator.accept(customToolCallOutput("2026-10-02T00:00:01Z", "started", "{\"session_id\":11,\"output\":\"running\"}"));
        accumulator.accept(responseItemAssistantMessage("2026-10-02T00:00:02Z", "flushed card"));
        assertTrue(accumulator.retainedBytes() >= 3L * command.length());
        accumulator.accept(customToolCall("2026-10-02T00:00:03Z", "poll", "exec",
                "text(await tools.write_stdin({session_id:11,chars:''}));"));
        accumulator.accept(customToolCallOutput("2026-10-02T00:00:04Z", "poll", "{\"exit_code\":0,\"output\":\"stopped\"}"));
        accumulator.accept(responseItemAssistantMessage("2026-10-02T00:00:05Z", "flushed outcome"));
        assertTrue(accumulator.retainedBytes() >= 3L * command.length());
        JsonObject completion = com.google.gson.JsonParser.parseString("""
                {"type":"event_msg","payload":{"type":"item_completed",
                "item":{"type":"CommandExecution","id":"native-started","status":"completed","exit_code":0,"process_id":"11"}}}
                """).getAsJsonObject();
        completion.getAsJsonObject("payload").getAsJsonObject("item").addProperty("command", command);
        accumulator.accept(completion);
        accumulator.accept(responseItemAssistantMessage("2026-10-02T00:00:06Z", "flushed native receipt"));
        assertTrue(accumulator.retainedBytes() < command.length());
    }

    /** Includes unmatched replay inputs in retained state after visible messages have been flushed. */
    @Test
    public void accountsForUnmatchedReplayInputsAfterFlushingCards() {
        var accumulator = new HistoryMessageInjector.CodexFrontendMessageAccumulator(message -> { }, message -> { });
        String patch = "*** Begin Patch\n*** Add File: large.txt\n+" + "x".repeat(20_000) + "\n*** End Patch";
        accumulator.accept(customToolCall("2026-10-02T00:00:00Z", "held", "exec",
                "text(await tools.apply_patch(" + new com.google.gson.Gson().toJson(patch) + "));"));
        accumulator.accept(responseItemAssistantMessage("2026-10-02T00:00:01Z", "flushed previous card"));
        assertTrue(accumulator.retainedBytes() >= patch.length());
        accumulator.accept(customToolCallOutput("2026-10-02T00:00:02Z", "held", "success"));
        accumulator.accept(responseItemAssistantMessage("2026-10-02T00:00:03Z", "flushed result"));
        assertTrue(accumulator.retainedBytes() < patch.length());
    }
    /** Keeps dynamic scripts intact instead of losing calls or attributing a wrapper result to each tool. */
    @Test
    public void refusesPartialAndMixedExecReplay() {
        for (String script : List.of(
                "await tools.exec_command({cmd:'pwd'}); await tools.exec_command({cmd:dynamic});",
                "await tools.exec_command({cmd:'pwd', ...overrides});",
                "await tools.exec_command({cmd:'pwd', cmd:dynamic});",
                "const unrelated = {cmd:'pwd'}; await tools.shell_command(dynamic);",
                "const note = \"const cmds = [{command:'pwd'}]\"; const cmds = dynamic; await Promise.all(cmds.map(c => tools.shell_command(c)));",
                "await tools.update_plan({plan:[]}); await tools.exec_command({cmd:'pwd'});",
                "const patches = ['*** Begin Patch\\n*** Add File: a\\n+x\\n*** End Patch',,]; for (const p of patches) text(await tools.apply_patch(p));",
                "const patches = ['*** Begin Patch\\n*** Add File: a\\n+x\\n*** End Patch']; patches.push(dynamic); for (const p of patches) text(await tools.apply_patch(p));")) {
            JsonArray records = new JsonArray();
            records.add(customToolCall("2026-10-02T00:00:00Z", "opaque", "exec", script));
            records.add(customToolCallOutput("2026-10-02T00:00:01Z", "opaque", "combined output"));
            List<JsonObject> messages = HistoryMessageInjector.convertCodexMessagesToFrontendBatch(records);
            assertEquals(script, 2, messages.size());
            assertEquals(script, "exec", getOnlyRawContentBlock(messages.get(0)).get("name").getAsString());
            assertTrue(messages.get(0).toString().contains("pwd") || messages.get(0).toString().contains("apply_patch"));
            assertEquals("opaque", getOnlyRawContentBlock(messages.get(1)).get("tool_use_id").getAsString());
        }
    }

    /** Previews every literal patch without assigning a shared wrapper outcome to any individual edit. */
    @Test
    public void previewsLiteralPatchesInsideMixedAndPartiallyDynamicWrappers() {
        String patch = "*** Begin Patch\n*** Update File: a.txt\n@@\n-old\n+new\n*** End Patch";
        String literal = new com.google.gson.Gson().toJson(patch);
        for (String remainder : List.of("text(await tools.exec_command({cmd:'pwd'}));",
                "text(await tools.apply_patch(" + literal + "));", "await tools.apply_patch(dynamic);",
                "await tools.custom_lookup({value:1});")) {
            String script = "text(await tools.apply_patch(" + literal + ")); " + remainder;
            JsonArray records = new JsonArray();
            records.add(customToolCall("2026-10-02T00:00:00Z", "mixed-patch", "exec", script));
            records.add(customToolCallOutput("2026-10-02T00:00:01Z", "mixed-patch",
                    "Script failed\nScript error: apply_patch verification failed: Failed to find expected lines"));
            List<JsonObject> messages = HistoryMessageInjector.convertCodexMessagesToFrontendBatch(records);
            int previewCount = remainder.contains(literal) ? 2 : 1;
            assertEquals(previewCount + 2, messages.size());
            for (int index = 0; index < previewCount; index++) {
                JsonObject preview = getOnlyRawContentBlock(messages.get(index));
                assertEquals("apply_patch", preview.get("name").getAsString());
                assertEquals(patch, preview.getAsJsonObject("input").get("patch").getAsString());
                assertEquals("unknown", preview.getAsJsonObject("input").get("status").getAsString());
            }
            JsonObject wrapper = getOnlyRawContentBlock(messages.get(previewCount));
            assertEquals("exec", wrapper.get("name").getAsString());
            assertEquals(script, wrapper.getAsJsonObject("input").get("patch").getAsString());
            JsonObject output = getOnlyRawContentBlock(messages.get(previewCount + 1));
            assertEquals("mixed-patch", output.get("tool_use_id").getAsString());
            assertTrue(output.get("is_error").getAsBoolean());
        }
    }

    /** Accepts literal Windows line endings without evaluating a historical script. */
    @Test
    public void restoresCrLfPatchAndStructuredFailure() {
        String patch = "*** Begin Patch\r\n*** Add File: a.txt\r\n+x\r\n*** End Patch";
        JsonArray records = new JsonArray();
        records.add(customToolCall("2026-10-02T00:00:00Z", "crlf", "exec",
                "text(await tools.apply_patch(" + new com.google.gson.Gson().toJson(patch) + "));"));
        records.add(customToolCallOutput("2026-10-02T00:00:01Z", "crlf",
                outputTextBlocks("Script completed", "{\"isError\":true,\"content\":[{\"type\":\"text\",\"text\":\"patch rejected\"}]}")));
        List<JsonObject> messages = HistoryMessageInjector.convertCodexMessagesToFrontendBatch(records);
        assertEquals("apply_patch", getOnlyRawContentBlock(messages.get(0)).get("name").getAsString());
        assertEquals(patch, getOnlyRawContentBlock(messages.get(0)).getAsJsonObject("input").get("patch").getAsString());
        assertTrue(getOnlyRawContentBlock(messages.get(1)).get("is_error").getAsBoolean());
    }

    /** Ignores tool-looking source code inside a literal patch rather than treating it as an executed call. */
    @Test
    public void ignoresToolNamesInsidePatchText() {
        String patch = "*** Begin Patch\n*** Add File: example.js\n+tools.future_tool();\n*** End Patch";
        JsonArray records = new JsonArray();
        records.add(customToolCall("2026-10-02T00:00:00Z", "quoted-tool", "exec",
                "text(await tools.apply_patch(" + new com.google.gson.Gson().toJson(patch) + "));"));
        JsonObject block = getOnlyRawContentBlock(HistoryMessageInjector.convertCodexMessagesToFrontendBatch(records).get(0));
        assertEquals("apply_patch", block.get("name").getAsString());
        assertEquals(patch, block.getAsJsonObject("input").get("patch").getAsString());
    }

    /** Preserves distinct timed compactions even when legacy sources alternate without an intervening message. */
    @Test
    public void keepsDifferentTimedCompactions() {
        JsonArray records = new JsonArray();
        records.add(com.google.gson.JsonParser.parseString("{\"type\":\"event_msg\",\"timestamp\":\"2026-10-02T01:00:00Z\",\"payload\":{\"type\":\"context_compacted\"}}"));
        records.add(com.google.gson.JsonParser.parseString("{\"type\":\"compacted\",\"timestamp\":\"2026-10-02T02:00:00Z\",\"payload\":{\"message\":\"later summary\"}}"));
        List<JsonObject> messages = HistoryMessageInjector.convertCodexMessagesToFrontendBatch(records);
        assertEquals(2, messages.size());
        assertEquals("2026-10-02T01:00:00Z", messages.get(0).get("timestamp").getAsString());
        assertEquals("2026-10-02T02:00:00Z", messages.get(1).get("timestamp").getAsString());
    }

    /** Keeps literal command explanations while refusing to treat JavaScript expressions as text. */
    @Test
    public void restoresCommandSummaryAndApprovalJustification() {
        JsonArray records = new JsonArray();
        records.add(customToolCall("2026-10-02T00:00:00Z", "command-meta", "exec",
                "text(await tools.exec_command({cmd:'git status',summary:'Inspect current changes',justification:'Access the workspace'}));"));
        JsonObject input = getOnlyRawContentBlock(HistoryMessageInjector.convertCodexMessagesToFrontendBatch(records).get(0)).getAsJsonObject("input");
        assertEquals("Inspect current changes", input.get("description").getAsString());
        assertEquals("Access the workspace", input.get("justification").getAsString());
        records = new JsonArray();
        records.add(customToolCall("2026-10-02T00:00:00Z", "dynamic-cmd", "exec",
                "text(await tools.exec_command({cmd:commandVariable}));"));
        assertEquals("exec", getOnlyRawContentBlock(HistoryMessageInjector.convertCodexMessagesToFrontendBatch(records).get(0)).get("name").getAsString());
    }
    /** Restores literal patches while preserving dynamic wrappers and failure outputs. */
    @Test
    public void restoresPatchFilesAndLeavesDynamicJavaScriptOpaque() {
        String patch = "*** Begin Patch\n*** Update File: E:/project/a.txt\n@@\n-old\n+new\n"
                + "*** Delete File: E:/project/old.txt\n*** End Patch";
        JsonArray records = new JsonArray();
        records.add(customToolCall("2026-10-02T00:00:00Z", "patch", "functions.exec",
                "text(await tools.apply_patch(" + new com.google.gson.Gson().toJson(patch) + "));"));
        records.add(customToolCallOutput("2026-10-02T00:00:01Z", "patch", "Error: fixture failed"));
        List<JsonObject> messages = HistoryMessageInjector.convertCodexMessagesToFrontendBatch(records);
        assertEquals(2, messages.size());
        JsonObject tool = getOnlyRawContentBlock(messages.get(0));
        assertEquals("apply_patch", tool.get("name").getAsString());
        assertEquals(patch, tool.getAsJsonObject("input").get("patch").getAsString());
        assertEquals(tool.get("id"), getOnlyRawContentBlock(messages.get(1)).get("tool_use_id"));
        assertTrue(getOnlyRawContentBlock(messages.get(1)).get("is_error").getAsBoolean());
        for (String script : List.of("await tools.apply_patch(patch);",
                "const patch = buildPatch(); await tools.apply_patch(patch);",
                "const patch = '*** Begin Patch\\n*** Add File: a\\n+x\\n*** End Patch' + suffix; await tools.apply_patch(patch);",
                "const patch = '*** Begin Patch\\n*** Add File: a\\n+x\\n*** End Patch'; function run(patch) { tools.apply_patch(patch); }",
                "await tools.apply_patch(`*** Begin Patch\n*** Add File: ${path}\n+x\n*** End Patch`);",
                "await tools.apply_patch('*** Begin Patch\\n*** Add File: a\\n+x\\n*** End Patch' + suffix);")) {
            JsonArray dynamic = new JsonArray();
            dynamic.add(customToolCall("2026-10-02T00:00:02Z", "dynamic", "exec", script));
            assertEquals("exec", getOnlyRawContentBlock(HistoryMessageInjector.convertCodexMessagesToFrontendBatch(dynamic).get(0)).get("name").getAsString());
        }
    }

    /** Keeps each compact boundary once without replaying replacement model context. */
    @Test
    public void preservesCompactionTimesAndDeduplicatesOnlyLegacyCompanionEvents() {
        JsonArray records = new JsonArray();
        records.add(com.google.gson.JsonParser.parseString("""
                {"type":"compacted","timestamp":"2026-10-02T01:00:00Z","payload":{"message":"saved summary","replacement_history":[{"text":"MODEL-ONLY"}]}}
                """));
        records.add(com.google.gson.JsonParser.parseString("{\"type\":\"event_msg\",\"payload\":{\"type\":\"context_compacted\"}}"));
        records.add(com.google.gson.JsonParser.parseString("""
                {"type":"compacted","timestamp":"2026-10-02T02:00:00Z","payload":{"message":""}}
                """));
        List<JsonObject> messages = HistoryMessageInjector.convertCodexMessagesToFrontendBatch(records);
        assertEquals(2, messages.size());
        assertEquals("2026-10-02T01:00:00Z", messages.get(0).get("timestamp").getAsString());
        assertEquals("2026-10-02T02:00:00Z", messages.get(1).get("timestamp").getAsString());
        assertTrue(messages.get(1).getAsJsonObject("raw").get("isCompactSummary").getAsBoolean());
        assertFalse(messages.toString().contains("MODEL-ONLY"));
        assertFalse(messages.toString().contains("\"trigger\""));
        var nativePage = new HistoryMessageInjector.CodexHistoryPage();
        var legacyPage = new HistoryMessageInjector.CodexHistoryPage();
        legacyPage.messages = messages;
        assertTrue(HistoryMessageInjector.requiresLegacyProjection(nativePage, legacyPage));
        nativePage.messages = messages.stream().map(message -> {
            JsonObject approximate = message.deepCopy();
            approximate.getAsJsonObject("raw").getAsJsonObject("summarizeMetadata").addProperty("timestampSource", "turn");
            return approximate;
        }).toList();
        assertTrue(HistoryMessageInjector.requiresLegacyProjection(nativePage, legacyPage));
    }
    @Test
    public void nativeProjectionWithSomeToolsStillFallsBackWhenOtherStoredToolsAreMissing() {
        var nativePage = new HistoryMessageInjector.CodexHistoryPage();
        var legacyPage = new HistoryMessageInjector.CodexHistoryPage();
        JsonObject one = com.google.gson.JsonParser.parseString("""
                {"type":"assistant","raw":{"content":[{"type":"tool_use","id":"one"}]}}
                """).getAsJsonObject();
        JsonObject two = one.deepCopy();
        two.getAsJsonObject("raw").getAsJsonArray("content").add(
                com.google.gson.JsonParser.parseString("{\"type\":\"tool_use\",\"id\":\"two\"}"));
        nativePage.messages.add(one);
        legacyPage.messages.add(two);
        assertTrue(HistoryMessageInjector.requiresLegacyProjection(nativePage, legacyPage));
        legacyPage.messages = List.of(one);
        assertFalse(HistoryMessageInjector.requiresLegacyProjection(nativePage, legacyPage));
        nativePage.messages = List.of(one.deepCopy());
        one.getAsJsonObject("raw").add("usage", new JsonObject());
        assertTrue(HistoryMessageInjector.requiresLegacyProjection(nativePage, legacyPage));
    }
    /** Extra native exec cards must not beat an independently restored projection merely by increasing the count. */
    @Test
    public void prefersTheProjectionThatAlreadyRestoredThisExactWrapper() {
        var nativePage = new HistoryMessageInjector.CodexHistoryPage();
        var legacyPage = new HistoryMessageInjector.CodexHistoryPage();
        JsonArray records = new JsonArray();
        records.add(customToolCall("2026-10-03T00:00:00Z", "known", "exec",
                "text(await tools.exec_command({cmd:'npm test'}));"));
        records.add(customToolCallOutput("2026-10-03T00:00:01Z", "known", "{\"exit_code\":0,\"output\":\"passed\"}"));
        legacyPage.messages = HistoryMessageInjector.convertCodexMessagesToFrontendBatch(records);
        JsonObject extra = com.google.gson.JsonParser.parseString("""
                {"type":"assistant","raw":{"message":{"content":[{"type":"tool_use","id":"known","name":"exec"}]}}}
                """).getAsJsonObject();
        nativePage.messages.addAll(legacyPage.messages);
        nativePage.messages.add(extra);
        assertTrue(HistoryMessageInjector.requiresLegacyProjection(nativePage, legacyPage));
        extra.getAsJsonObject("raw").getAsJsonObject("message").getAsJsonArray("content")
                .get(0).getAsJsonObject().addProperty("id", "unrelated");
        assertFalse(HistoryMessageInjector.requiresLegacyProjection(nativePage, legacyPage));
        records.remove(records.size() - 1);
        legacyPage.messages = HistoryMessageInjector.convertCodexMessagesToFrontendBatch(records);
        extra.getAsJsonObject("raw").getAsJsonObject("message").getAsJsonArray("content")
                .get(0).getAsJsonObject().addProperty("id", "known");
        assertFalse(HistoryMessageInjector.requiresLegacyProjection(nativePage, legacyPage));
    }

    @Test
    public void mixedExecWrapperRetainsUnsupportedWorkAndItsOutput() {
        JsonArray records = new JsonArray();
        records.add(customToolCall("2026-10-02T00:00:00Z", "mixed", "functions.exec",
                "await tools.exec_command({cmd:'pwd'}); await tools.custom_lookup({value:1});"));
        List<JsonObject> result = HistoryMessageInjector.convertCodexMessagesToFrontendBatch(records);
        assertEquals(1, result.size());
        assertTrue(result.toString().contains("custom_lookup"));
        assertTrue(result.toString().contains("functions.exec"));
    }

    @Test
    public void staleGenerationCannotPublishMessagesOrCompletion() {
        HistoryMessageInjector injector = new HistoryMessageInjector(null);
        long previous = injector.invalidateCodexHistory();
        long current = injector.invalidateCodexHistory();
        java.util.concurrent.atomic.AtomicInteger publications = new java.util.concurrent.atomic.AtomicInteger();
        injector.publishIfCurrent(previous, publications::incrementAndGet);
        assertEquals(0, publications.get());
        injector.publishIfCurrent(current, publications::incrementAndGet);
        assertEquals(1, publications.get());
    }

    @Test
    public void fencingPendingLoadsKeepsTheCurrentCodexPageCursorUntilReplacementCommits() throws Exception {
        HistoryMessageInjector injector = new HistoryMessageInjector(null);
        java.lang.reflect.Field cursor = HistoryMessageInjector.class.getDeclaredField("nativeHistoryCursor");
        cursor.setAccessible(true);
        cursor.set(injector, new com.google.gson.JsonPrimitive("page-2"));
        long beforeTransition = injector.invalidateCodexHistory();
        cursor.set(injector, new com.google.gson.JsonPrimitive("page-2"));

        // A transition starts: in-flight loads are fenced, but a refused switch must still page.
        injector.fencePendingCodexLoads();
        java.util.concurrent.atomic.AtomicInteger publications = new java.util.concurrent.atomic.AtomicInteger();
        injector.publishIfCurrent(beforeTransition, publications::incrementAndGet);
        assertEquals(0, publications.get());
        assertEquals(new com.google.gson.JsonPrimitive("page-2"), cursor.get(injector));

        // The replacement commits: the old session's cursor goes away.
        injector.invalidateCodexHistory();
        assertNull(cursor.get(injector));
    }

    @Test
    public void failedCodexSelectionAnnouncementReleasesRecovery() {
        HandlerContext context = new HandlerContext(null, null, null, null, new HandlerContext.JsCallback() {
            @Override public String escapeJs(String text) { return text; }
            @Override public void callJavaScript(String name, String... args) {
                throw new IllegalStateException("Page unavailable");
            }
        });
        HistoryMessageInjector injector = new HistoryMessageInjector(context);
        assertThrows(IllegalStateException.class, () -> injector.loadCodexSession("target"));
        assertFalse(context.isSessionTransitionPending());
    }

    @Test
    public void queuedCodexSelectionCannotInterruptANewerGenerationOrBinding() {
        HandlerContext context = new HandlerContext(null, null, null, null, null);
        java.util.concurrent.atomic.AtomicInteger stops = new java.util.concurrent.atomic.AtomicInteger();
        ClaudeSession oldSession = new ClaudeSession(null, null, null, null) {
            @Override public CompletableFuture<Void> interrupt() {
                stops.incrementAndGet();
                return CompletableFuture.completedFuture(null);
            }
        };
        context.setSession(oldSession);
        HistoryMessageInjector injector = new HistoryMessageInjector(context);
        long stale = injector.invalidateCodexHistory();
        long current = injector.invalidateCodexHistory();
        assertFalse(injector.quiesceForCodexHistory(stale, oldSession, "target").join());
        context.setSession(new ClaudeSession(null, null, null, null));
        assertFalse(injector.quiesceForCodexHistory(current, oldSession, "target").join());
        assertEquals(0, stops.get());
    }

    @Test
    public void codexSelectionWaitsForOldClaudeQuiescenceAndPreservesFailures() {
        for (boolean failed : List.of(false, true)) {
            HandlerContext context = new HandlerContext(null, null, null, null, null);
            CompletableFuture<Void> stopped = new CompletableFuture<>();
            ClaudeSession session = new ClaudeSession(null, null, null, null) {
                @Override public CompletableFuture<Void> interrupt() { return stopped; }
            };
            session.setProvider("claude");
            context.setSession(session);
            HistoryMessageInjector injector = new HistoryMessageInjector(context);
            CompletableFuture<Boolean> quiesced = injector.quiesceForCodexHistory(
                    injector.invalidateCodexHistory(), session, "target");
            assertFalse(quiesced.isDone());
            if (failed) {
                stopped.completeExceptionally(new IllegalStateException("Writer still active"));
                assertTrue(quiesced.isCompletedExceptionally());
            } else {
                stopped.complete(null);
                assertTrue(quiesced.join());
            }
            assertEquals(session, context.getSession());
        }
    }

    /** A tokened same-session replacement waits for native work even after the UI busy flag clears. */
    @Test
    public void fullCodexReloadWaitsForTheCurrentTurnToStopAndPreservesFailures() {
        for (boolean busy : List.of(false, true)) {
            HandlerContext context = new HandlerContext(null, null, null, null, null);
            CompletableFuture<Void> stopped = new CompletableFuture<>();
            ClaudeSession session = new ClaudeSession(null, null, null, null) {
                /** Keep replacement pending until the native stop has settled. */
                @Override
                public CompletableFuture<Void> interrupt() {
                    return stopped;
                }
            };
            session.setProvider("codex");
            session.setSessionInfo("thread-current", "/project");
            session.getState().beginTurn();
            session.getState().setBusy(busy);
            context.setSession(session);
            HistoryMessageInjector injector = new HistoryMessageInjector(context);

            CompletableFuture<Boolean> quiesced = injector.quiesceForCodexHistory(
                    injector.invalidateCodexHistory(), session, "thread-current");
            assertFalse(quiesced.isDone());
            if (busy) {
                stopped.completeExceptionally(new IllegalStateException("Writer still active"));
                assertTrue(quiesced.isCompletedExceptionally());
            } else {
                stopped.complete(null);
                assertTrue(quiesced.join());
            }
        }
    }

    @Test
    public void historyRequestsRetainTheirTokensAcrossProviderDispatch() {
        RecordingHistoryMessageInjector injector = new RecordingHistoryMessageInjector(createContext("D:/project/demo"));
        injector.handleLoadSession("{\"sessionId\":\"hist-codex\",\"provider\":\"codex\",\"transitionToken\":\"request-C\"}",
                "claude", null);
        assertEquals("hist-codex", injector.loadedCodexSessionId);
        assertEquals("request-C", injector.loadedTransitionToken);
        String[] received = new String[1];
        injector.handleLoadSession("{\"sessionId\":\"hist-claude\",\"provider\":\"claude\",\"transitionToken\":\"request-D\"}",
                "codex", new HistoryHandler.SessionLoadCallback() {
                    @Override public void onLoadSession(String id, String path, String provider, String model) {
                        fail("The correlated callback must retain its token");
                    }
                    @Override public void onLoadSession(String id, String path, String provider, String model, String token) {
                        received[0] = token;
                    }
                });
        assertEquals("request-D", received[0]);
    }

    @Test
    public void filenameAliasRestoresCanonicalIdentityAndMatchingHistoryPageMetadata() throws Exception {
        Path directory = Files.createTempDirectory("codex-canonical-history");
        String canonicalId = "97fdcbf7-b811-409b-9435-a83b50b9f7d3";
        String filenameAlias = "rollout-2026-10-31T10-00-00-" + canonicalId;
        Path transcript = directory.resolve(filenameAlias + ".jsonl");
        var previousApplication = com.intellij.openapi.application.ApplicationManager.getApplication();
        com.intellij.openapi.application.ApplicationManager.setApplication(
                (com.intellij.openapi.application.Application) Proxy.newProxyInstance(
                        com.intellij.openapi.application.Application.class.getClassLoader(),
                        new Class<?>[]{com.intellij.openapi.application.Application.class}, (proxy, method, arguments) -> {
                            if (method.getName().equals("invokeLater") && arguments[0] instanceof Runnable task) task.run();
                            return method.getReturnType() == boolean.class ? false : null;
                        }));
        try (CodexHistoryPageIndex index = new CodexHistoryPageIndex()) {
            Files.writeString(transcript, "{\"type\":\"session_meta\",\"payload\":{\"id\":\"" + canonicalId
                    + "\",\"cwd\":\"/fixture\"}}\n"
                    + eventUserMessage("2026-10-31T10:00:00Z", "Keep this history") + "\n");
            var constructor = CodexHistoryReader.class.getDeclaredConstructor(Path.class, com.google.gson.Gson.class);
            constructor.setAccessible(true);
            CodexHistoryReader reader = constructor.newInstance(directory, new com.google.gson.Gson());
            List<String> events = new java.util.concurrent.CopyOnWriteArrayList<>();
            List<JsonObject> pageMetadata = new java.util.concurrent.CopyOnWriteArrayList<>();
            AtomicReference<List<String>> identity = new AtomicReference<>();
            CountDownLatch finished = new CountDownLatch(1);
            CountDownLatch reading = new CountDownLatch(1);
            CountDownLatch allowRead = new CountDownLatch(1);
            HandlerContext context = new HandlerContext(null, null, null, null, new HandlerContext.JsCallback() {
                @Override public void callJavaScript(String name, String... args) {
                    events.add(name);
                    if (name.equals("beginCodexHistoryPage") || name.equals("completeCodexHistoryPage")) {
                        pageMetadata.add(com.google.gson.JsonParser.parseString(args[0]).getAsJsonObject());
                    }
                    if (name.equals("historyLoadComplete") || name.equals("sessionTransitionFailed")) finished.countDown();
                }
                @Override public String escapeJs(String value) { return value; }
                @Override public void executeJavaScript(String script) {
                    if (script.contains("window.clearMessages")) events.add("clearMessages");
                }
            });
            ClaudeSession session = new ClaudeSession(null, null, null, null);
            context.setSession(session);
            session.setCallback((ClaudeSession.SessionCallback) Proxy.newProxyInstance(
                    ClaudeSession.SessionCallback.class.getClassLoader(), new Class<?>[]{ClaudeSession.SessionCallback.class},
                    (proxy, method, args) -> {
                        if (method.getName().equals("onSessionIdReceived")) {
                            events.add("setSessionId");
                            identity.set(List.of((String) args[0], (String) args[1]));
                        }
                        return null;
                    }));
            HistoryMessageInjector injector = new HistoryMessageInjector(context) {
                @Override CodexHistoryPage readInitialCodexHistory(CodexHistoryReader ignored, String id, long generation) throws Exception {
                    reading.countDown();
                    if (!allowRead.await(5, TimeUnit.SECONDS)) throw new IllegalStateException("Read timed out");
                    return index.read(reader, id, null, HISTORY_USER_TURN_LIMIT, () -> true);
                }
            };
            long before = context.getSessionTransitionGeneration();
            injector.loadCodexSession(filenameAlias, null, "alias-request");
            try {
                assertTrue(reading.await(5, TimeUnit.SECONDS));
                assertTrue(context.isSessionTransitionPending());
                assertTrue(context.getSessionTransitionGeneration() > before);
                assertNull(session.getSessionId());
            } finally {
                allowRead.countDown();
            }
            assertTrue("History load must settle", finished.await(10, TimeUnit.SECONDS));
            assertFalse(context.isSessionTransitionPending());
            assertFalse(events.toString(), events.contains("sessionTransitionFailed"));
            assertEquals(List.of(canonicalId, "alias-request"), identity.get());
            assertEquals(canonicalId, session.getSessionId());
            assertTrue(events.indexOf("clearMessages") < events.indexOf("setSessionId"));
            assertEquals(2, pageMetadata.size());
            for (JsonObject metadata : pageMetadata) {
                assertEquals(canonicalId, metadata.get("sessionId").getAsString());
                assertEquals("alias-request", metadata.get("transitionToken").getAsString());
            }
            assertTrue(session.getMessages().stream().anyMatch(message -> message.content.contains("Keep this history")));
        } finally {
            com.intellij.openapi.application.ApplicationManager.setApplication(previousApplication);
            Files.deleteIfExists(transcript);
            Files.deleteIfExists(directory);
        }
    }

    @Test
    public void handleLoadSessionUsesPayloadProviderAndResolvedCodexSessionId() {
        RecordingHistoryMessageInjector injector = new RecordingHistoryMessageInjector(createContext("D:/project/demo"));
        boolean[] callbackInvoked = {false};

        injector.handleLoadSession(
                "{\"sessionId\":\"hist-codex\",\"provider\":\"codex\"}",
                "claude",
                (sessionId, projectPath, provider, model) -> callbackInvoked[0] = true
        );

        assertEquals("hist-codex", injector.loadedCodexSessionId);
        assertFalse(callbackInvoked[0]);
    }

    /** Re-opening the active Codex thread refreshes in place; the destructive reload must not run. */
    @Test
    public void codexSameSessionSelectionRoutesToTheInPlaceSoftReload() {
        HandlerContext context = createContext("D:/project/demo");
        ClaudeSession current = new ClaudeSession(null, null, null, null);
        current.setProvider("codex");
        current.setSessionInfo("thread-current", "D:/project/demo");
        context.setSession(current);
        RecordingHistoryMessageInjector injector = new RecordingHistoryMessageInjector(context);
        String[] forwarded = new String[2];

        injector.handleLoadSession(
                "{\"sessionId\":\"thread-current\",\"provider\":\"codex\"}",
                "codex",
                (sessionId, projectPath, provider, model) -> {
                    forwarded[0] = sessionId;
                    forwarded[1] = provider;
                }
        );

        assertEquals("thread-current", forwarded[0]);
        assertEquals("codex", forwarded[1]);
        assertNull("The clear-and-restore load must stay untouched for the live session",
                injector.loadedCodexSessionId);
    }

    /** A soft reload keeps the page's native cursor, and an earlier page already loading still lands. */
    @Test
    public void codexSoftReloadKeepsTheNativePageReaderAndInFlightPageLoads() throws Exception {
        HandlerContext context = createContext("D:/project/demo");
        ClaudeSession current = new ClaudeSession(null, null, null, null);
        current.setProvider("codex");
        current.setSessionInfo("thread-current", "D:/project/demo");
        context.setSession(current);
        RecordingHistoryMessageInjector injector = new RecordingHistoryMessageInjector(context);
        long pendingGeneration = injector.invalidateCodexHistory();
        var readerField = HistoryMessageInjector.class.getDeclaredField("nativeHistoryReader");
        readerField.setAccessible(true);
        var reader = new com.github.claudecodegui.provider.codex.CodexNativeHistoryReader(
                null, current.getChannelId(), current.getCwd(), current.getSessionId());
        readerField.set(injector, reader);
        var cursorField = HistoryMessageInjector.class.getDeclaredField("nativeHistoryCursor");
        cursorField.setAccessible(true);
        JsonPrimitive cursor = new JsonPrimitive("opaque:older");
        cursorField.set(injector, cursor);
        java.util.concurrent.atomic.AtomicInteger retiredSelections = new java.util.concurrent.atomic.AtomicInteger();
        injector.setCodexSessionSelectionListener(retiredSelections::incrementAndGet);

        injector.handleLoadSession("{\"sessionId\":\"thread-current\",\"provider\":\"codex\"}", "codex", (id, cwd, provider, model) -> { });

        assertEquals(reader, readerField.get(injector));
        assertEquals(cursor, cursorField.get(injector));
        assertEquals(0, retiredSelections.get());
        boolean[] published = {false};
        injector.publishIfCurrent(pendingGeneration, () -> published[0] = true);
        assertTrue("A dropped earlier-page result would leave its spinner running", published[0]);
    }

    /** A full-thread reload spends the page cursor without orphaning a pending session switch. */
    @Test
    public void retiringTheCodexPageCursorKeepsPendingSelectionsPublishable() throws Exception {
        List<String> jsCalls = new java.util.ArrayList<>();
        HandlerContext context = new HandlerContext(null, null, null, null, new HandlerContext.JsCallback() {
            @Override public void callJavaScript(String name, String... args) {
                jsCalls.add(name + ":" + String.join(",", args));
            }
            @Override public String escapeJs(String value) {
                return value;
            }
        });
        HistoryMessageInjector injector = new HistoryMessageInjector(context);
        long pendingGeneration = injector.invalidateCodexHistory();
        var readerField = HistoryMessageInjector.class.getDeclaredField("nativeHistoryReader");
        readerField.setAccessible(true);
        readerField.set(injector, new com.github.claudecodegui.provider.codex.CodexNativeHistoryReader(
                null, "channel", "/project", "thread-current"));
        var cursorField = HistoryMessageInjector.class.getDeclaredField("nativeHistoryCursor");
        cursorField.setAccessible(true);
        cursorField.set(injector, new JsonPrimitive("opaque:older"));

        injector.retireCodexPageCursor("thread-current");

        assertNull(readerField.get(injector));
        assertNull(cursorField.get(injector));
        assertEquals(List.of("codexHistoryFullyLoaded:thread-current"), jsCalls);
        boolean[] published = {false};
        injector.publishIfCurrent(pendingGeneration, () -> published[0] = true);
        assertTrue("A pending switch must still commit after the cursor is retired", published[0]);
    }

    /** An earlier page landing after a full-thread reload would sit above older turns, so it is refused. */
    @Test
    public void earlierCodexPageIsRefusedOnceAFullReloadHoldsTheWholeThread() throws Exception {
        var fixture = new EarlierPageFixture();
        ClaudeSession session = fixture.session;
        session.getState().replaceMessages(turns("t4", "t5"));

        fixture.load(page("t2", "t3"), () -> { });
        assertEquals(List.of("t2", "t3", "t4", "t5"), contents(session));

        // A soft reload commits every page of the thread.
        session.getState().replaceMessages(turns("t0", "t1", "t2", "t3", "t4", "t5"));
        var orchestratorField = ClaudeSession.class.getDeclaredField("messageOrchestrator");
        orchestratorField.setAccessible(true);
        Object orchestrator = orchestratorField.get(session);
        var commits = orchestrator.getClass().getDeclaredField("committedHistoryLoads");
        commits.setAccessible(true);
        ((java.util.concurrent.atomic.AtomicLong) commits.get(orchestrator)).incrementAndGet();

        fixture.events.clear();
        fixture.load(page("t0", "t1"), () -> { });
        assertEquals(List.of("codexHistoryFullyLoaded"), fixture.events);
        assertEquals(List.of("t0", "t1", "t2", "t3", "t4", "t5"), contents(session));
    }

    @Test
    public void sameThreadCursorResetReplacesOnceWithoutClearingTheWebviewBeforeDelivery() throws Exception {
        var fixture = new EarlierPageFixture();
        fixture.load(true, () -> { });
        assertEquals(List.of("from-file"), contents(fixture.session));
        assertFalse(fixture.events.contains("clearMessages"));
        assertTrue(fixture.events.contains("completeCodexHistoryPage"));
        assertEquals(17, fixture.started.get("sequenceAtRequest").getAsLong());
        assertEquals("replace", fixture.completed.get("mode").getAsString());
        assertTrue(fixture.completed.get("cursorReset").getAsBoolean());
    }

    @Test
    public void cursorResetCannotReplaceATurnThatFinishedWhilePreparingThePage() throws Exception {
        var fixture = new EarlierPageFixture();
        SessionState state = fixture.session.getState();
        var reset = page("from-file");
        reset.cursorReset = true;
        // Preparing the wire batches and converting the session rows both traverse the page.
        // Finish a send on the second pass, before both representations are ready.
        reset.messages = new java.util.ArrayList<>(reset.messages) {
            private int passes;

            @Override
            public java.util.Iterator<JsonObject> iterator() {
                if (++passes == 2) {
                    assertFalse(Thread.holdsLock(state.getMessageStateLock()));
                    state.beginTurn();
                    state.replaceMessages(turns("current", "sent"));
                    var execution = state.getExecutionState();
                    execution.finish(execution.currentTurn(), SessionExecutionState.Outcome.SUCCEEDED);
                    state.setBusy(false);
                    state.setLoading(false);
                }
                return super.iterator();
            }
        };

        fixture.load(reset, () -> { });

        assertEquals(List.of("current", "sent"), contents(fixture.session));
        assertEquals(List.of("codexHistoryPageError"), fixture.events);
    }

    @Test
    public void announcedHistoryLengthMatchesUnescapedBatchesIncludingDelimiters() throws Exception {
        var fixture = new EarlierPageFixture();
        var reset = page("one", "two & <three>", "x".repeat(HistoryPayloadSplitter.HISTORY_BATCH_TARGET_CHAR_LIMIT), "\uD83E\uDDE9");
        reset.cursorReset = true;
        fixture.load(reset, () -> { });

        var gson = new com.google.gson.Gson();
        long length = gson.toJson(reset.messages.subList(0, 2)).length()
                + gson.toJson(reset.messages.subList(2, 3)).length()
                + gson.toJson(reset.messages.subList(3, 4)).length();
        assertEquals(length, fixture.started.get("serializedChars").getAsLong());
        assertEquals(3, fixture.completed.get("batchCount").getAsInt());
        assertEquals(4, fixture.completed.get("loadedMessageCount").getAsInt());
    }

    @Test
    public void cursorResetCannotReplaceATurnThatWasLiveOrFinishedDuringTheRead() throws Exception {
        for (boolean startedBeforeRead : List.of(false, true)) {
            for (boolean completed : List.of(false, true)) {
                var fixture = new EarlierPageFixture();
                SessionState state = fixture.session.getState();
                if (startedBeforeRead) state.beginTurn();
                fixture.load(true, () -> {
                    if (!startedBeforeRead) state.beginTurn();
                    state.replaceMessages(turns("current", "sent"));
                    if (completed) {
                        SessionExecutionState execution = state.getExecutionState();
                        execution.finish(execution.currentTurn(), SessionExecutionState.Outcome.SUCCEEDED);
                        state.setBusy(false);
                        state.setLoading(false);
                    }
                });
                assertEquals(List.of("current", "sent"), contents(fixture.session));
                assertEquals(List.of("codexHistoryPageError"), fixture.events);
            }
        }
    }

    @Test
    public void ordinaryEarlierPageCanMergeWithANewTurn() throws Exception {
        var fixture = new EarlierPageFixture();
        fixture.load(false, () -> {
            fixture.session.getState().beginTurn();
            fixture.session.getState().replaceMessages(turns("current", "sent"));
        });
        assertEquals(List.of("from-file", "current", "sent"), contents(fixture.session));
        assertEquals("prepend", fixture.completed.get("mode").getAsString());
    }

    @Test
    public void neitherPageModeCanFollowAReboundThreadWithTheSameId() throws Exception {
        for (boolean reset : List.of(false, true)) {
            var fixture = new EarlierPageFixture();
            fixture.load(reset, () -> {
                fixture.session.setProvider("claude");
                fixture.session.setProvider("codex");
                fixture.session.getState().replaceMessages(turns("reopened"));
            });
            assertEquals(List.of("reopened"), contents(fixture.session));
            // The webview still shows this thread and waits on the page, so it is told to retry.
            assertEquals(List.of("codexHistoryPageError"), fixture.events);
        }
    }

    @Test
    public void aTurnThatRebindsTheShownThreadSettlesThePendingPage() throws Exception {
        for (boolean reset : List.of(false, true)) {
            var fixture = new EarlierPageFixture();
            fixture.load(reset, () -> fixture.session.getState().rotateRuntimeSessionEpoch());
            assertEquals(List.of("current"), contents(fixture.session));
            assertEquals(List.of("codexHistoryPageError"), fixture.events);
        }
    }

    @Test
    public void aPageForAThreadNoLongerShownStaysSilent() throws Exception {
        var fixture = new EarlierPageFixture();
        fixture.load(false, () -> {
            fixture.session.getState().rotateRuntimeSessionEpoch();
            fixture.session.getState().setSessionId("other");
        });
        assertTrue(fixture.events.isEmpty());
    }

    @Test
    public void retriesOnlyTheLastNativePageWithoutReadingOrMergingItTwice() throws Exception {
        var fixture = new EarlierPageFixture();
        var bridge = new NativePages();
        try {
            HistoryMessageInjector injector = fixture.nativeInjector(bridge);
            fixture.request(injector, "first");
            assertEquals(List.of("first", "current"), contents(fixture.session));
            JsonObject first = fixture.completed;
            injector.fencePendingCodexLoads();
            fixture.request(injector, "first");
            assertNotNull(fixture.completed);
            assertFalse(first.get("pageId").equals(fixture.completed.get("pageId")));
            assertEquals(first.get("cursor"), fixture.completed.get("cursor"));
            assertEquals(1, bridge.reads);
            assertEquals(List.of("first", "current"), contents(fixture.session));

            fixture.request(injector, "second");
            fixture.request(injector, "first");
            assertNull(fixture.completed);
            fixture.request(injector, "second");
            assertNotNull(fixture.completed);
            assertEquals(2, bridge.reads);
            assertEquals(List.of("second", "first", "current"), contents(fixture.session));
        } finally {
            bridge.cleanupAllProcesses();
        }
    }

    @Test
    public void nativePageRetryExpiresWithTheCursorOrItsOwner() throws Exception {
        var bridge = new NativePages();
        try {
            for (String action : List.of("rebind", "retire", "close")) {
                var fixture = new EarlierPageFixture();
                HistoryMessageInjector injector = fixture.nativeInjector(bridge);
                fixture.request(injector, "first");
                assertNotNull(fixture.completed);
                switch (action) {
                    case "rebind" -> fixture.session.getState().rotateRuntimeSessionEpoch();
                    case "retire" -> injector.retireCodexPageCursor("thread");
                    case "close" -> injector.invalidateCodexHistory();
                }
                fixture.request(injector, "first");
                assertNull(action, fixture.completed);
            }
        } finally {
            bridge.cleanupAllProcesses();
        }
    }

    private static final class NativePages extends CodexSDKBridge {
        private int reads;

        @Override public CompletableFuture<JsonObject> readCodexNative(
                String method, String channelId, String cwd, String threadId, JsonObject params) {
            reads++;
            String cursor = params.get("cursor").getAsString();
            // No UUID: a second merge would duplicate this message.
            JsonObject response = com.google.gson.JsonParser.parseString("""
                    {"thread":{"id":"thread"},"messages":[
                      {"type":"user","raw":{"message":{"content":[{"type":"text","text":"%s"}]}}}
                    ],"cursor":%s}
                    """.formatted(cursor, cursor.equals("first") ? "\"second\"" : "null")).getAsJsonObject();
            return CompletableFuture.completedFuture(response);
        }
    }

    private static final class EarlierPageFixture implements HandlerContext.JsCallback {
        private final ClaudeSession session = new ClaudeSession(null, null, null, null);
        private final List<String> events = new java.util.ArrayList<>();
        private JsonObject started;
        private JsonObject completed;

        private EarlierPageFixture() {
            session.setProvider("codex");
            session.getState().setSessionId("thread");
            session.getState().replaceMessages(turns("current"));
        }

        private HistoryMessageInjector nativeInjector(CodexSDKBridge bridge) throws Exception {
            HandlerContext context = new HandlerContext(null, null, bridge, null, this);
            context.setSession(session);
            HistoryMessageInjector injector = new HistoryMessageInjector(context);
            var reader = HistoryMessageInjector.class.getDeclaredField("nativeHistoryReader");
            reader.setAccessible(true);
            reader.set(injector, new CodexNativeHistoryReader(bridge, "channel", "/project", "thread"));
            var cursor = HistoryMessageInjector.class.getDeclaredField("nativeHistoryCursor");
            cursor.setAccessible(true);
            cursor.set(injector, new JsonPrimitive("first"));
            return injector;
        }

        private void request(HistoryMessageInjector injector, String cursor) throws Exception {
            completed = null;
            injector.loadEarlierCodexHistoryPage("{\"sessionId\":\"thread\",\"cursor\":\"" + cursor + "\"}")
                    .get(5, TimeUnit.SECONDS);
        }

        private void load(boolean reset, Runnable duringRead) throws Exception {
            HistoryMessageInjector.CodexHistoryPage result = page("from-file");
            result.cursorReset = reset;
            load(result, duringRead);
        }

        private void load(HistoryMessageInjector.CodexHistoryPage page, Runnable duringRead) throws Exception {
            HandlerContext context = new HandlerContext(null, null, null, null, this);
            context.setSession(session);
            HistoryMessageInjector injector = new HistoryMessageInjector(context) {
                @Override CodexHistoryPage readEarlierLegacyCodexPage(String id, int beforeTurn, long generation) {
                    duringRead.run();
                    return page;
                }
            };
            injector.loadEarlierCodexHistoryPage("{\"sessionId\":\"thread\",\"beforeTurn\":30,\"sequenceAtRequest\":17}")
                    .get(5, TimeUnit.SECONDS);
        }

        @Override public void callJavaScript(String name, String... args) {
            events.add(name);
            if ("beginCodexHistoryPage".equals(name)) {
                started = com.google.gson.JsonParser.parseString(args[0]).getAsJsonObject();
            }
            if ("completeCodexHistoryPage".equals(name)) {
                completed = com.google.gson.JsonParser.parseString(args[0]).getAsJsonObject();
            }
        }
        @Override public String escapeJs(String value) { return value; }
        @Override public void executeJavaScript(String script) {
            if (script.contains("window.clearMessages")) events.add("clearMessages");
        }
    }

    private static JsonObject turnRow(String id) {
        JsonObject row = new JsonObject();
        row.addProperty("type", "user");
        row.addProperty("content", id);
        JsonObject raw = new JsonObject();
        raw.addProperty("uuid", id);
        row.add("raw", raw);
        return row;
    }

    private static List<ClaudeSession.Message> turns(String... ids) {
        List<ClaudeSession.Message> messages = new java.util.ArrayList<>();
        for (String id : ids) {
            messages.add(HistoryMessageInjector.toSessionMessage(turnRow(id)));
        }
        return messages;
    }

    private static HistoryMessageInjector.CodexHistoryPage page(String... ids) {
        HistoryMessageInjector.CodexHistoryPage page = new HistoryMessageInjector.CodexHistoryPage();
        for (String id : ids) {
            page.messages.add(turnRow(id));
        }
        return page;
    }

    private static List<String> contents(ClaudeSession session) {
        return session.getMessages().stream().map(message -> message.content).toList();
    }

    /** Same-session selection still performs the full swap while a transition token is present. */
    @Test
    public void codexSameSessionSelectionWithTransitionTokenKeepsTheFullLoad() {
        HandlerContext context = createContext("D:/project/demo");
        ClaudeSession current = new ClaudeSession(null, null, null, null);
        current.setProvider("codex");
        current.setSessionInfo("thread-current", "D:/project/demo");
        context.setSession(current);
        RecordingHistoryMessageInjector injector = new RecordingHistoryMessageInjector(context);
        boolean[] callbackInvoked = {false};

        injector.handleLoadSession(
                "{\"sessionId\":\"thread-current\",\"provider\":\"codex\",\"transitionToken\":\"request-R\"}",
                "codex",
                (sessionId, projectPath, provider, model) -> callbackInvoked[0] = true
        );

        assertEquals("thread-current", injector.loadedCodexSessionId);
        assertEquals("request-R", injector.loadedTransitionToken);
        assertFalse(callbackInvoked[0]);
    }

    @Test
    public void handleLoadSessionUsesPayloadProviderForClaudeEvenWhenCurrentProviderIsCodex() {
        RecordingHistoryMessageInjector injector = new RecordingHistoryMessageInjector(createContext("D:/project/demo"));
        String[] callbackArgs = new String[4];

        injector.handleLoadSession(
                "{\"sessionId\":\"hist-claude\",\"provider\":\"claude\",\"model\":\"claude-sonnet-4-6\"}",
                "codex",
                (sessionId, projectPath, provider, model) -> {
                    callbackArgs[0] = sessionId;
                    callbackArgs[1] = projectPath;
                    callbackArgs[2] = provider;
                    callbackArgs[3] = model;
                }
        );

        assertNull(injector.loadedCodexSessionId);
        assertEquals("hist-claude", callbackArgs[0]);
        assertEquals("D:/project/demo", callbackArgs[1]);
        assertEquals("claude", callbackArgs[2]);
        assertEquals("claude-sonnet-4-6", callbackArgs[3]);
    }

    @Test
    public void handleLoadSessionCompletesHistoryLoadWhenProjectPathMissing() {
        RecordingHistoryMessageInjector injector = new RecordingHistoryMessageInjector(createContext(null));
        boolean[] callbackInvoked = {false};

        injector.handleLoadSession(
                "{\"sessionId\":\"hist-codex\",\"provider\":\"codex\"}",
                "claude",
                (sessionId, projectPath, provider, model) -> callbackInvoked[0] = true
        );

        assertNull(injector.loadedCodexSessionId);
        assertFalse(callbackInvoked[0]);
        assertEquals(1, injector.historyLoadCompleteCount);
    }

    @Test
    public void handleLoadSessionCompletesHistoryLoadWhenClaudeCallbackMissing() {
        RecordingHistoryMessageInjector injector = new RecordingHistoryMessageInjector(createContext("D:/project/demo"));

        injector.handleLoadSession(
                "{\"sessionId\":\"hist-claude\",\"provider\":\"claude\"}",
                "codex",
                null
        );

        assertNull(injector.loadedCodexSessionId);
        assertEquals(1, injector.historyLoadCompleteCount);
    }

    @Test
    public void convertCodexMessagesDeduplicatesDualRecordedUserMessage() {
        JsonArray messages = new JsonArray();
        messages.add(responseItemUserMessage("2026-04-30T09:40:26.701Z", "hello"));
        messages.add(eventUserMessage("2026-04-30T09:40:26.701Z", "hello"));

        List<JsonObject> result = HistoryMessageInjector.convertCodexMessagesToFrontendBatch(messages);

        assertEquals(1, result.size());
        assertEquals("user", result.get(0).get("type").getAsString());
        assertEquals("hello", result.get(0).get("content").getAsString());
    }

    @Test
    public void restoresIsoTimestampWhenHydratingCodexMessagesIntoSessionState() {
        JsonObject frontendMessage = frontendMessage("assistant", "done", "text");
        frontendMessage.addProperty("timestamp", "2026-07-28T12:50:07.123Z");

        ClaudeSession.Message restored = HistoryMessageInjector.toSessionMessage(frontendMessage);

        assertEquals(1785243007123L, restored.timestamp);
    }

    @Test
    public void restoresNumericStringTimestampWhenHydratingSessionState() {
        JsonObject frontendMessage = frontendMessage("user", "hello", "text");
        frontendMessage.addProperty("timestamp", "1785243007123");

        ClaudeSession.Message restored = HistoryMessageInjector.toSessionMessage(frontendMessage);

        assertEquals(1785243007123L, restored.timestamp);
    }

    @Test
    public void convertCodexMessagesDeduplicatesDualRecordedUserMessageWithDifferentTimestamps() {
        JsonArray messages = new JsonArray();
        messages.add(responseItemUserMessage("2026-04-30T09:40:26.701Z", "hello"));
        messages.add(eventUserMessage("2026-04-30T09:40:27.701Z", "hello"));

        List<JsonObject> result = HistoryMessageInjector.convertCodexMessagesToFrontendBatch(messages);

        assertEquals(1, result.size());
    }

    @Test
    public void convertCodexMessagesKeepsTwoIdenticalUserTurnsWithoutAssistantBetweenThem() {
        JsonArray messages = new JsonArray();
        messages.add(responseItemUserMessage("2026-04-30T09:40:26.701Z", "hello"));
        messages.add(eventUserMessage("2026-04-30T09:40:27.701Z", "hello"));
        messages.add(responseItemUserMessage("2026-04-30T09:40:28.701Z", "hello"));
        messages.add(eventUserMessage("2026-04-30T09:40:29.701Z", "hello"));

        List<JsonObject> result = HistoryMessageInjector.convertCodexMessagesToFrontendBatch(messages);

        assertEquals(2, result.size());
    }

    @Test
    public void convertCodexMessagesDeduplicatesImageWrappedDualRecordedUserMessage() {
        JsonArray messages = new JsonArray();
        messages.add(responseItemUserMessage("2026-04-30T09:40:26.701Z", "<image name=[Image #1]>\n</image>\nhello"));
        messages.add(eventUserMessage("2026-04-30T09:40:26.701Z", "hello"));

        List<JsonObject> result = HistoryMessageInjector.convertCodexMessagesToFrontendBatch(messages);

        assertEquals(1, result.size());
        assertEquals("hello", result.get(0).get("content").getAsString());
    }

    @Test
    public void convertCodexMessagesStripsAgentsInstructionsFromDuplicatedUserMessage() {
        String text = "<agents-instructions>\n"
                + "# Global Instructions\n\n"
                + "请默认使用中文（简体）回复。\n"
                + "</agents-instructions>\n\n"
                + "hello";
        JsonArray messages = new JsonArray();
        messages.add(responseItemUserMessage("2026-04-30T09:40:26.701Z", text));
        messages.add(eventUserMessage("2026-04-30T09:40:26.701Z", text));

        List<JsonObject> result = HistoryMessageInjector.convertCodexMessagesToFrontendBatch(messages);

        assertEquals(1, result.size());
        assertEquals("hello", result.get(0).get("content").getAsString());
        assertEquals("hello", result.get(0)
                .getAsJsonObject("raw")
                .getAsJsonArray("content")
                .get(0)
                .getAsJsonObject()
                .get("text")
                .getAsString());
    }

    @Test
    public void convertCodexMessagesRestoresLocalImagesFromEventMessage() throws Exception {
        Path imagePath = Files.createTempFile("codex-history-image", ".png");
        try {
            Files.write(imagePath, "png-bytes".getBytes(StandardCharsets.UTF_8));

            JsonArray messages = new JsonArray();
            messages.add(eventUserMessage("2026-05-11T09:02:20.861Z", "hello", imagePath.toString()));

            List<JsonObject> result = HistoryMessageInjector.convertCodexMessagesToFrontendBatch(messages);

            assertEquals(1, result.size());
            JsonArray contentBlocks = result.get(0).getAsJsonObject("raw").getAsJsonArray("content");
            assertEquals(2, contentBlocks.size());
            assertEquals("image", contentBlocks.get(0).getAsJsonObject().get("type").getAsString());
            assertEquals("image/png", contentBlocks.get(0).getAsJsonObject().get("mediaType").getAsString());
            assertTrue(contentBlocks.get(0).getAsJsonObject().get("src").getAsString().startsWith("data:image/png;base64,"));
            assertEquals("text", contentBlocks.get(1).getAsJsonObject().get("type").getAsString());
            assertEquals("hello", contentBlocks.get(1).getAsJsonObject().get("text").getAsString());
        } finally {
            Files.deleteIfExists(imagePath);
        }
    }

    @Test
    public void convertCodexMessagesFiltersDeveloperRoleMessages() {
        JsonArray messages = new JsonArray();
        messages.add(responseItemDeveloperMessage("2026-05-14T10:00:00.000Z", "internal developer instructions"));
        messages.add(responseItemAssistantMessage("2026-05-14T10:00:01.000Z", "visible assistant reply"));

        List<JsonObject> result = HistoryMessageInjector.convertCodexMessagesToFrontendBatch(messages);

        assertEquals(1, result.size());
        assertEquals("assistant", result.get(0).get("type").getAsString());
        assertEquals("visible assistant reply", result.get(0).get("content").getAsString());
    }

    /**
     * Verifies that batch history conversion attaches the latest Codex context snapshot
     * and provider-reported window to the preceding assistant message.
     */
    @Test
    public void convertCodexMessagesPreservesTokenCountContextWindow() {
        JsonArray messages = new JsonArray();
        messages.add(responseItemAssistantMessage("2026-05-14T10:00:01.000Z", "visible assistant reply"));
        messages.add(tokenCountEvent(
                "2026-05-14T10:00:02.000Z", 500000, 9000, 12000, 345, 258400));

        List<JsonObject> result = HistoryMessageInjector.convertCodexMessagesToFrontendBatch(messages);

        assertEquals(1, result.size());
        JsonObject usage = result.get(0).getAsJsonObject("raw").getAsJsonObject("usage");
        assertEquals(12000, usage.get("input_tokens").getAsInt());
        assertEquals(345, usage.get("output_tokens").getAsInt());
        assertEquals(258400, usage.get("model_context_window").getAsInt());
    }

    /**
     * Verifies history containing only session-cumulative usage leaves the current
     * context unknown instead of attaching a value that can exceed the model window.
     */
    @Test
    public void convertCodexMessagesIgnoresTotalUsageWithoutLastUsage() {
        JsonArray messages = new JsonArray();
        messages.add(responseItemAssistantMessage("2026-05-14T10:00:01.000Z", "visible assistant reply"));
        messages.add(tokenCountEvent("2026-05-14T10:00:02.000Z", 12000, 345, 258400));

        List<JsonObject> result = HistoryMessageInjector.convertCodexMessagesToFrontendBatch(messages);

        assertFalse(result.get(0).getAsJsonObject("raw").has("usage"));
    }

    /**
     * Verifies the production streaming history scanner, rather than only batch
     * conversion, preserves token_count metadata during real pagination.
     */
    @Test
    public void scanCodexHistoryPagePreservesTokenCountContextWindow() throws Exception {
        JsonArray messages = new JsonArray();
        messages.add(eventUserMessage("2026-05-14T10:00:00.000Z", "question"));
        messages.add(responseItemAssistantMessage("2026-05-14T10:00:01.000Z", "answer"));
        messages.add(tokenCountEvent(
                "2026-05-14T10:00:02.000Z", 500000, 9000, 12000, 345, 258400));
        CodexHistoryReader reader = new CodexHistoryReader() {
            @Override
            public int forEachSessionMessage(
                    String sessionId,
                    java.util.function.Consumer<JsonObject> consumer
            ) {
                for (JsonElement message : messages) {
                    consumer.accept(message.getAsJsonObject());
                }
                return messages.size();
            }
        };

        HistoryMessageInjector.CodexHistoryPage page =
                HistoryMessageInjector.scanCodexHistoryPage(reader, "fixture-session", null, 30);

        assertEquals(2, page.messages.size());
        JsonObject usage = page.messages.get(1)
                .getAsJsonObject("raw").getAsJsonObject("usage");
        assertEquals(12000, usage.get("input_tokens").getAsInt());
        assertEquals(345, usage.get("output_tokens").getAsInt());
        assertEquals(258400, usage.get("model_context_window").getAsInt());
    }

    /** Batch replay preserves executable arguments and results without replacing commands with generic labels. */
    @Test
    public void convertCodexMessagesReplaysBatchExecAsOriginalCommandGroup() {
        JsonArray messages = new JsonArray();
        messages.add(customToolCall(
                "2026-07-23T02:00:00.000Z",
                "exec-call",
                "exec",
                "const cmds = [\n"
                    + "  {command:\"\\\"C:\\\\Windows\\\\System32\\\\WindowsPowerShell"
                    + "\\\\v1.0\\\\powershell.exe\\\" -Command \\\"Write-Output one\\\"\","
                    + "workdir:\"\\\\\\\\wsl.localhost\\\\Ubuntu\\\\home\\\\demo\",timeout_ms:10000},\n"
                    + "  {command:'echo second',workdir:'D:/demo',timeout_ms:10000},\n"
                    + "  {command:\"npm test\",workdir:\"D:/demo\",timeout_ms:10000}\n"
                    + "];\n"
                    + "const results = await Promise.all(cmds.map(c => tools.shell_command(c)));\n"
                    + "results.forEach((r,i)=>{ text(`---${i+1}---`); text(r); });"
        ));
        messages.add(customToolCallOutput(
                "2026-07-23T02:00:01.000Z",
                "exec-call",
                outputTextBlocks(
                        "Script completed\nWall time 1.2 seconds\nOutput:\n",
                        "---1---",
                        "Exit code: 0\nWall time: 0.2 seconds\nOutput:\none",
                        "---2---",
                        "Exit code: 0\nWall time: 0.2 seconds\nOutput:\nsecond",
                        "---3---",
                        "Script error:\nExit code: 1\nWall time: 0.2 seconds\nOutput:\ntests failed"
                )
        ));
        messages.add(functionCall("2026-07-23T02:00:02.000Z", "wait-call", "wait",
                "{\"cell_id\":5,\"terminate\":true,\"max_tokens\":10000}"));
        messages.add(functionCallOutput("2026-07-23T02:00:03.000Z", "wait-call", "completed"));
        messages.add(responseItemAssistantMessage("2026-07-23T02:00:04.000Z", "visible assistant reply"));

        List<JsonObject> result = HistoryMessageInjector.convertCodexMessagesToFrontendBatch(messages);

        assertEquals(5, result.size());
        JsonArray toolUses = result.get(0).getAsJsonObject("raw").getAsJsonArray("content");
        assertEquals(3, toolUses.size());
        assertEquals("tool_use", toolUses.get(0).getAsJsonObject().get("type").getAsString());
        assertEquals("bash", toolUses.get(0).getAsJsonObject().get("name").getAsString());
        assertEquals("bash", toolUses.get(1).getAsJsonObject().get("name").getAsString());
        assertEquals("bash", toolUses.get(2).getAsJsonObject().get("name").getAsString());
        JsonObject firstInput = toolUses.get(0).getAsJsonObject().getAsJsonObject("input");
        assertTrue(firstInput.get("command").getAsString().startsWith("\"C:\\Windows\\System32"));
        assertFalse(firstInput.has("description"));
        assertEquals("\\\\wsl.localhost\\Ubuntu\\home\\demo", firstInput.get("workdir").getAsString());
        assertEquals(10000, firstInput.get("timeout_ms").getAsInt());

        JsonArray toolResults = result.get(1).getAsJsonObject("raw").getAsJsonArray("content");
        assertEquals(3, toolResults.size());
        assertFalse(toolResults.get(0).getAsJsonObject().get("is_error").getAsBoolean());
        assertFalse(toolResults.get(1).getAsJsonObject().get("is_error").getAsBoolean());
        assertTrue(toolResults.get(2).getAsJsonObject().get("is_error").getAsBoolean());
        assertTrue(toolResults.get(0).getAsJsonObject().get("content").getAsString().contains("one"));
        assertEquals(
                toolUses.get(2).getAsJsonObject().get("id").getAsString(),
                toolResults.get(2).getAsJsonObject().get("tool_use_id").getAsString()
        );
        assertEquals("visible assistant reply", result.get(4).get("content").getAsString());
        assertFalse(result.toString().contains("const cmds"));
        assertEquals("wait", getOnlyRawContentBlock(result.get(2)).get("name").getAsString());
    }

    /** A replayed command keeps its arguments so the frontend can apply the live display rules. */
    @Test
    public void convertCodexMessagesReplaysSingleExecWithLiveCommandLabelAndResult() {
        JsonArray messages = new JsonArray();
        messages.add(customToolCall(
                "2026-07-23T02:00:00.000Z",
                "exec-1",
                "exec",
                "const r = await tools.shell_command({"
                    + "command:'git status',workdir:'D:/demo',timeout_ms:5000"
                    + "}); text(r);"
        ));
        messages.add(customToolCallOutput(
                "2026-07-23T02:00:01.000Z",
                "exec-1",
                outputTextBlocks(
                        "Script completed\nWall time 0.2 seconds\nOutput:\n",
                        "Exit code: 0\nWall time: 0.1 seconds\nOutput:\nOn branch main"
                )
        ));

        List<JsonObject> result = HistoryMessageInjector.convertCodexMessagesToFrontendBatch(messages);

        assertEquals(2, result.size());
        JsonObject toolUse = getOnlyRawContentBlock(result.get(0));
        assertEquals("tool_use", toolUse.get("type").getAsString());
        assertEquals("bash", toolUse.get("name").getAsString());
        assertEquals("git status", toolUse.getAsJsonObject("input").get("command").getAsString());
        assertFalse(toolUse.getAsJsonObject("input").has("description"));
        JsonObject toolResult = getOnlyRawContentBlock(result.get(1));
        assertFalse(toolResult.get("is_error").getAsBoolean());
        assertTrue(toolResult.get("content").getAsString().contains("On branch main"));
    }

    @Test
    public void convertCodexMessagesReplaysNestedUpdatePlan() {
        JsonArray messages = new JsonArray();
        messages.add(customToolCall(
                "2026-07-23T02:00:00.000Z",
                "plan-1",
                "exec",
                "const r = await tools.update_plan({"
                    + "explanation:\"Implement and verify\","
                    + "plan:["
                    + "{step:\"Inspect current behavior\",status:\"completed\"},"
                    + "{step:'Implement parser',status:'in_progress'},"
                    + "{step:`Run tests`,status:\"pending\"}"
                    + "]}); text(r);"
        ));
        messages.add(customToolCallOutput("2026-07-23T02:00:01.000Z", "plan-1", "{}"));

        List<JsonObject> result = HistoryMessageInjector.convertCodexMessagesToFrontendBatch(messages);

        assertEquals(2, result.size());
        JsonObject toolUse = getOnlyRawContentBlock(result.get(0));
        assertEquals("tool_use", toolUse.get("type").getAsString());
        assertEquals("todowrite", toolUse.get("name").getAsString());
        assertEquals("codex_plan_plan-1", toolUse.get("id").getAsString());
        JsonArray todos = toolUse.getAsJsonObject("input").getAsJsonArray("todos");
        assertEquals(3, todos.size());
        assertEquals("Inspect current behavior", todos.get(0).getAsJsonObject().get("content").getAsString());
        assertEquals("completed", todos.get(0).getAsJsonObject().get("status").getAsString());
        assertEquals("Implement parser", todos.get(1).getAsJsonObject().get("content").getAsString());
        assertEquals("in_progress", todos.get(1).getAsJsonObject().get("status").getAsString());
        JsonObject toolResult = getOnlyRawContentBlock(result.get(1));
        assertEquals("codex_plan_plan-1", toolResult.get("tool_use_id").getAsString());
        assertFalse(toolResult.get("is_error").getAsBoolean());
    }

    @Test
    public void convertCodexMessagesReplaysOnlyTopLevelPlanItems() {
        JsonArray messages = new JsonArray();
        messages.add(customToolCall(
                "2026-07-23T02:00:00.000Z",
                "plan-literal",
                "exec",
                "await tools.update_plan({plan:["
                    + "{step:'Keep this item',status:'pending',metadata:{content:'Not a task'}}"
                    + "]});"
        ));

        List<JsonObject> result = HistoryMessageInjector.convertCodexMessagesToFrontendBatch(messages);

        assertEquals(1, result.size());
        JsonArray todos = getOnlyRawContentBlock(result.get(0))
                .getAsJsonObject("input").getAsJsonArray("todos");
        assertEquals(1, todos.size());
        assertEquals("Keep this item", todos.get(0).getAsJsonObject().get("content").getAsString());
    }

    @Test
    public void convertCodexMessagesRejectsDynamicUpdatePlanExpressions() {
        JsonArray messages = new JsonArray();
        messages.add(customToolCall(
                "2026-07-23T02:00:00.000Z",
                "plan-dynamic",
                "exec",
                "await tools.update_plan({plan:[{step:buildStep(),status:'pending'}]});"
        ));

        List<JsonObject> result = HistoryMessageInjector.convertCodexMessagesToFrontendBatch(messages);

        assertEquals("exec", getOnlyRawContentBlock(result.get(0)).get("name").getAsString());
    }

    @Test
    public void convertCodexMessagesDoesNotFallBackFromDynamicLatestPlan() {
        JsonArray messages = new JsonArray();
        messages.add(customToolCall(
                "2026-07-23T02:00:00.000Z",
                "plan-latest-dynamic",
                "exec",
                "await tools.update_plan({plan:[{step:'Old',status:'pending'}]});"
                    + "await tools.update_plan({plan:[{step:buildStep(),status:'pending'}]});"
        ));
        messages.add(customToolCall(
                "2026-07-23T02:00:01.000Z",
                "plan-other-object",
                "exec",
                "await other.tools.update_plan({plan:[{step:'Injected',status:'pending'}]});"
        ));

        List<JsonObject> result = HistoryMessageInjector.convertCodexMessagesToFrontendBatch(messages);

        assertEquals(2, result.size());
        assertFalse(result.toString().contains("\"name\":\"todowrite\""));
    }

    @Test
    public void convertCodexMessagesIgnoresUpdatePlanTextInStringsAndComments() {
        JsonArray messages = new JsonArray();
        messages.add(customToolCall(
                "2026-07-23T02:00:00.000Z",
                "plan-docs",
                "exec",
                "const example = \"tools.update_plan({plan:[{step:'Fake'}]})\";"
                    + "// tools.update_plan({plan:[{step:'Fake'}]})\n"
                    + "/* tools.update_plan({plan:[{step:'Fake'}]}) */"
        ));

        List<JsonObject> result = HistoryMessageInjector.convertCodexMessagesToFrontendBatch(messages);

        assertEquals("exec", getOnlyRawContentBlock(result.get(0)).get("name").getAsString());
    }

    @Test
    public void convertCodexMessagesPreservesEmptyUpdatePlanSnapshot() {
        JsonArray messages = new JsonArray();
        messages.add(customToolCall(
                "2026-07-23T02:00:00.000Z",
                "plan-empty",
                "exec",
                "await tools.update_plan({ /* clear */ plan: [], });"
        ));

        List<JsonObject> result = HistoryMessageInjector.convertCodexMessagesToFrontendBatch(messages);

        assertEquals(1, result.size());
        JsonObject toolUse = getOnlyRawContentBlock(result.get(0));
        assertEquals("todowrite", toolUse.get("name").getAsString());
        assertTrue(toolUse.getAsJsonObject("input").getAsJsonArray("todos").isEmpty());
    }

    @Test
    public void convertCodexMessagesKeepsUnprojectedExecAndWaitCards() {
        JsonArray messages = new JsonArray();
        messages.add(customToolCall(
                "2026-07-23T02:00:00.000Z",
                "patch-wrapper",
                "exec",
                "await tools.apply_patch('*** Begin Patch\\n*** End Patch');"
        ));
        messages.add(customToolCallOutput("2026-07-23T02:00:01.000Z", "patch-wrapper", "completed"));
        messages.add(functionCall("2026-07-23T02:00:02.000Z", "wait-running", "wait",
                "{\"cell_id\":9,\"terminate\":false,\"max_tokens\":10000}"));
        messages.add(responseItemAssistantMessage("2026-07-23T02:00:03.000Z", "done"));

        List<JsonObject> result = HistoryMessageInjector.convertCodexMessagesToFrontendBatch(messages);

        assertEquals(4, result.size());
        assertEquals("done", result.get(3).get("content").getAsString());
        assertEquals("exec", getOnlyRawContentBlock(result.get(0)).get("name").getAsString());
        assertEquals("wait", getOnlyRawContentBlock(result.get(2)).get("name").getAsString());
    }

    @Test
    public void convertCodexMessagesKeepsImageOnlyEventMessage() throws Exception {
        Path imagePath = Files.createTempFile("codex-history-image-only", ".png");
        try {
            Files.write(imagePath, "png-bytes".getBytes(StandardCharsets.UTF_8));

            JsonArray messages = new JsonArray();
            messages.add(eventUserMessage("2026-05-11T09:03:20.861Z", "", imagePath.toString()));

            List<JsonObject> result = HistoryMessageInjector.convertCodexMessagesToFrontendBatch(messages);

            assertEquals(1, result.size());
            assertEquals("", result.get(0).get("content").getAsString());
            JsonArray contentBlocks = result.get(0).getAsJsonObject("raw").getAsJsonArray("content");
            assertEquals(1, contentBlocks.size());
            assertEquals("image", contentBlocks.get(0).getAsJsonObject().get("type").getAsString());
            assertTrue(contentBlocks.get(0).getAsJsonObject().get("src").getAsString().startsWith("data:image/png;base64,"));
        } finally {
            Files.deleteIfExists(imagePath);
        }
    }

    @Test
    public void convertCodexMessagesStripsAppendedProjectModulesContext() {
        JsonArray messages = new JsonArray();
        messages.add(eventUserMessage(
                "2026-05-11T09:03:20.861Z",
                "只保留用户输入\n\n## Project Modules\n\nThis project contains multiple modules:\n- `idea-claude-code-gui`\n"
        ));

        List<JsonObject> result = HistoryMessageInjector.convertCodexMessagesToFrontendBatch(messages);

        assertEquals(1, result.size());
        assertEquals("只保留用户输入", result.get(0).get("content").getAsString());
        JsonArray contentBlocks = result.get(0).getAsJsonObject("raw").getAsJsonArray("content");
        assertEquals(1, contentBlocks.size());
        assertEquals("只保留用户输入", contentBlocks.get(0).getAsJsonObject().get("text").getAsString());
    }

    @Test
    public void paginatesCompleteCodexTurnsWithoutPermanentlyDroppingEarlierHistory() {
        JsonArray history = createTurnHistory(65);

        HistoryMessageInjector.CodexHistoryPage latest =
                HistoryMessageInjector.paginateCodexMessages(history, null, 30);
        HistoryMessageInjector.CodexHistoryPage previous =
                HistoryMessageInjector.paginateCodexMessages(history, latest.fromTurn, 30);
        HistoryMessageInjector.CodexHistoryPage first =
                HistoryMessageInjector.paginateCodexMessages(history, previous.fromTurn, 30);

        assertEquals(65, latest.totalTurns);
        assertEquals(35, latest.fromTurn);
        assertEquals(65, latest.toTurn);
        assertEquals("user-35", latest.messages.get(0).get("content").getAsString());
        assertEquals("assistant-64", latest.messages.get(latest.messages.size() - 1).get("content").getAsString());

        assertEquals(5, previous.fromTurn);
        assertEquals(35, previous.toTurn);
        assertEquals("user-5", previous.messages.get(0).get("content").getAsString());

        assertEquals(0, first.fromTurn);
        assertEquals(5, first.toTurn);
        assertEquals("user-0", first.messages.get(0).get("content").getAsString());
        assertEquals("assistant-4", first.messages.get(first.messages.size() - 1).get("content").getAsString());
    }

    @Test
    public void resetsToLatestPageWhenCodexHistoryCursorExceedsCurrentFile() {
        HistoryMessageInjector.CodexHistoryPage page =
                HistoryMessageInjector.paginateCodexMessages(createTurnHistory(40), 60, 30);

        assertTrue(page.cursorReset);
        assertEquals(10, page.fromTurn);
        assertEquals(40, page.toTurn);
        assertEquals("user-10", page.messages.get(0).get("content").getAsString());
    }

    @Test
    public void convertsCustomToolCallOutputToToolResult() {
        JsonArray history = new JsonArray();
        history.add(responseItemCustomToolOutput("2026-04-30T09:40:26.701Z", "call-1", "tool output"));

        List<JsonObject> result = HistoryMessageInjector.convertCodexMessagesToFrontendBatch(history);

        assertEquals(1, result.size());
        JsonObject block = result.get(0).getAsJsonObject("raw")
                .getAsJsonArray("content").get(0).getAsJsonObject();
        assertEquals("tool_result", block.get("type").getAsString());
        assertEquals("call-1", block.get("tool_use_id").getAsString());
        assertEquals("tool output", block.get("content").getAsString());
    }

    @Test
    public void emptyHistoryProducesNoBatchesOrChunks() {
        assertTrue(HistoryPayloadSplitter.partitionHistoryMessages(null).rows().isEmpty());
        assertTrue(HistoryPayloadSplitter.partitionHistoryMessages(List.of()).rows().isEmpty());
        assertTrue(HistoryPayloadSplitter.splitHistoryPayload(null).isEmpty());
        assertTrue(HistoryPayloadSplitter.splitHistoryPayload("").isEmpty());
    }

    @Test
    public void exactEscapedBoundaryKeepsWholeCodePointsAndNoEmptyFinalChunk() {
        int limit = HistoryPayloadSplitter.HISTORY_BATCH_TARGET_CHAR_LIMIT;
        String prefix = "x".repeat(limit - 2);
        for (String suffix : List.of("😃", "\"", "\\", "\n", "'")) {
            String exact = prefix + suffix;
            assertEquals(limit, com.github.claudecodegui.util.JsUtils.escapeJs(exact).length());
            assertEquals(List.of(exact), HistoryPayloadSplitter.splitHistoryPayload(exact));
            assertEquals(List.of(prefix + "x", suffix + "z"),
                    HistoryPayloadSplitter.splitHistoryPayload(prefix + "x" + suffix + "z"));
        }
    }

    @Test
    public void exactBatchEstimateAndOversizedMiddleMessageKeepOriginalOrder() {
        JsonObject small = new JsonObject();
        JsonObject exact = new JsonObject();
        exact.addProperty("text", "");
        int limit = HistoryPayloadSplitter.HISTORY_BATCH_TARGET_CHAR_LIMIT;
        int overhead = com.github.claudecodegui.util.JsUtils.escapeJs(exact.toString()).length();
        // Array brackets, an empty object, and one delimiter allowance per message.
        exact.addProperty("text", "x".repeat(limit - 6 - overhead));
        JsonObject large = new JsonObject();
        large.addProperty("text", "a".repeat(limit) + "\"\\\n😃");
        List<JsonObject> input = List.of(small, exact, large, small);
        assertEquals(List.of(List.of(small, exact), List.of(large), List.of(small)),
                HistoryPayloadSplitter.partitionHistoryMessages(input).rows());
        String json = new com.google.gson.Gson().toJson(input);
        String joined = String.join("", HistoryPayloadSplitter.splitHistoryPayload(json));
        assertEquals(json, joined);
        assertEquals(com.google.gson.JsonParser.parseString(json), com.google.gson.JsonParser.parseString(joined));
    }

    @Test
    public void partitionsHistoryByMessageCountAndTargetPayloadSize() {
        List<JsonObject> messages = new java.util.ArrayList<>();
        for (int i = 0; i < 120; i++) {
            messages.add(frontendMessage(
                    i % 2 == 0 ? "user" : "assistant",
                    "message-" + i + "-" + "x".repeat(4000),
                    "text"));
        }

        List<List<JsonObject>> batches = HistoryPayloadSplitter.partitionHistoryMessages(messages).rows();

        assertTrue(batches.size() > 2);
        assertEquals(120, batches.stream().mapToInt(List::size).sum());
        for (List<JsonObject> batch : batches) {
            assertTrue(batch.size() <= HistoryPayloadSplitter.HISTORY_BATCH_MESSAGE_LIMIT);
            assertTrue(com.github.claudecodegui.util.JsUtils.escapeJs(
                    new com.google.gson.Gson().toJson(batch)).length()
                    <= HistoryPayloadSplitter.HISTORY_BATCH_TARGET_CHAR_LIMIT);
        }
    }

    @Test
    public void oversizedSingleMessageIsNotDroppedByPartitioning() {
        JsonObject oversized = frontendMessage(
                "user",
                "x".repeat(HistoryPayloadSplitter.HISTORY_BATCH_TARGET_CHAR_LIMIT + 1),
                "text");

        List<List<JsonObject>> batches = HistoryPayloadSplitter.partitionHistoryMessages(List.of(oversized)).rows();

        assertEquals(1, batches.size());
        assertEquals(1, batches.get(0).size());
        assertEquals(oversized, batches.get(0).get(0));

        String payload = new com.google.gson.Gson().toJson(batches.get(0));
        List<String> chunks = HistoryPayloadSplitter.splitHistoryPayload(payload);
        assertTrue(chunks.size() > 1);
        assertEquals(payload, String.join("", chunks));
        for (String chunk : chunks) {
            assertTrue(com.github.claudecodegui.util.JsUtils.escapeJs(chunk).length()
                    <= HistoryPayloadSplitter.HISTORY_BATCH_TARGET_CHAR_LIMIT);
        }
    }

    @Test
    public void payloadChunksPreserveUnicodeAndStayWithinEscapedLimit() {
        String payload = ("\u2028😃</script>'\"\\").repeat(20_000);

        List<String> chunks = HistoryPayloadSplitter.splitHistoryPayload(payload);

        assertTrue(chunks.size() > 1);
        assertEquals(payload, String.join("", chunks));
        for (String chunk : chunks) {
            assertTrue(com.github.claudecodegui.util.JsUtils.escapeJs(chunk).length()
                    <= HistoryPayloadSplitter.HISTORY_BATCH_TARGET_CHAR_LIMIT);
            if (!chunk.isEmpty()) {
                assertFalse(Character.isHighSurrogate(chunk.charAt(chunk.length() - 1)));
                assertFalse(Character.isLowSurrogate(chunk.charAt(0)));
            }
        }
    }

    private static JsonObject frontendMessage(String type, String content, String blockType) {
        JsonObject message = new JsonObject();
        message.addProperty("type", type);
        message.addProperty("content", content);
        JsonObject raw = new JsonObject();
        JsonArray blocks = new JsonArray();
        JsonObject block = new JsonObject();
        block.addProperty("type", blockType);
        blocks.add(block);
        raw.add("content", blocks);
        message.add("raw", raw);
        return message;
    }

    private static JsonObject responseItemUserMessage(String timestamp, String text) {
        return responseItemMessage(timestamp, "user", "input_text", text);
    }

    private static JsonObject responseItemDeveloperMessage(String timestamp, String text) {
        return responseItemMessage(timestamp, "developer", "text", text);
    }

    private static JsonObject responseItemAssistantMessage(String timestamp, String text) {
        return responseItemMessage(timestamp, "assistant", "output_text", text);
    }

    private static JsonObject responseItemCustomToolOutput(String timestamp, String callId, String text) {
        JsonObject line = new JsonObject();
        line.addProperty("timestamp", timestamp);
        line.addProperty("type", "response_item");

        JsonObject payload = new JsonObject();
        payload.addProperty("type", "custom_tool_call_output");
        payload.addProperty("call_id", callId);
        JsonArray output = new JsonArray();
        JsonObject block = new JsonObject();
        block.addProperty("type", "input_text");
        block.addProperty("text", text);
        output.add(block);
        payload.add("output", output);
        line.add("payload", payload);
        return line;
    }

    private static JsonArray createTurnHistory(int turnCount) {
        JsonArray history = new JsonArray();
        for (int i = 0; i < turnCount; i++) {
            String timestamp = "2026-04-30T09:40:" + i + ".001Z";
            history.add(responseItemUserMessage(timestamp, "user-" + i));
            history.add(eventUserMessage(timestamp, "user-" + i));
            history.add(responseItemAssistantMessage(timestamp, "assistant-" + i));
        }
        return history;
    }

    private static JsonObject responseItemMessage(String timestamp, String role, String blockType, String text) {
        JsonObject line = new JsonObject();
        line.addProperty("timestamp", timestamp);
        line.addProperty("type", "response_item");

        JsonObject payload = new JsonObject();
        payload.addProperty("type", "message");
        payload.addProperty("role", role);

        JsonArray content = new JsonArray();
        JsonObject block = new JsonObject();
        block.addProperty("type", blockType);
        block.addProperty("text", text);
        content.add(block);

        payload.add("content", content);
        line.add("payload", payload);
        return line;
    }

    /** A Codex running in WSL records Linux image paths; only the Windows CI job gets past the assumptions. */
    @Test
    public void restoresLocalImageRecordedByCodexInWsl() throws Exception {
        assumeTrue("Skipped: not running on Windows", PlatformUtils.isWindows());
        assumeTrue("Skipped: WSL not available", NodeDetector.resolveWslHomeUncPath() != null);
        String imagePath = "/tmp/ccgui-history-image-test.png";
        Process write = new ProcessBuilder("wsl", "-e", "sh", "-c", "echo image > " + imagePath).start();
        assertTrue(write.waitFor(60, TimeUnit.SECONDS));
        try {
            JsonObject block = HistoryMessageInjector.createLocalImageBlock(imagePath);

            assertNotNull("the image recorded in WSL must be restored", block);
            assertEquals("image", block.get("type").getAsString());
        } finally {
            new ProcessBuilder("wsl", "-e", "rm", "-f", imagePath).start().waitFor(60, TimeUnit.SECONDS);
        }
    }

    private static JsonObject eventUserMessage(String timestamp, String text) {
        JsonObject line = new JsonObject();
        line.addProperty("timestamp", timestamp);
        line.addProperty("type", "event_msg");

        JsonObject payload = new JsonObject();
        payload.addProperty("type", "user_message");
        payload.addProperty("message", text);
        line.add("payload", payload);
        return line;
    }

    private static JsonObject eventUserMessage(String timestamp, String text, String localImagePath) {
        JsonObject line = eventUserMessage(timestamp, text);
        JsonArray localImages = new JsonArray();
        localImages.add(localImagePath);
        line.getAsJsonObject("payload").add("local_images", localImages);
        return line;
    }

    private static JsonObject tokenCountEvent(
            String timestamp,
            int inputTokens,
            int outputTokens,
            int contextWindow
    ) {
        JsonObject line = new JsonObject();
        line.addProperty("timestamp", timestamp);
        line.addProperty("type", "event_msg");

        JsonObject totalUsage = new JsonObject();
        totalUsage.addProperty("input_tokens", inputTokens);
        totalUsage.addProperty("output_tokens", outputTokens);
        totalUsage.addProperty("cached_input_tokens", 0);

        JsonObject info = new JsonObject();
        info.add("total_token_usage", totalUsage);
        info.addProperty("model_context_window", contextWindow);

        JsonObject payload = new JsonObject();
        payload.addProperty("type", "token_count");
        payload.add("info", info);
        line.add("payload", payload);
        return line;
    }

    private static JsonObject tokenCountEvent(
            String timestamp,
            int totalInputTokens,
            int totalOutputTokens,
            int lastInputTokens,
            int lastOutputTokens,
            int contextWindow
    ) {
        JsonObject line = tokenCountEvent(timestamp, totalInputTokens, totalOutputTokens, contextWindow);
        JsonObject lastUsage = new JsonObject();
        lastUsage.addProperty("input_tokens", lastInputTokens);
        lastUsage.addProperty("output_tokens", lastOutputTokens);
        lastUsage.addProperty("cached_input_tokens", 0);
        line.getAsJsonObject("payload").getAsJsonObject("info").add("last_token_usage", lastUsage);
        return line;
    }

    private static JsonObject functionCall(
            String timestamp,
            String callId,
            String name,
            String arguments
    ) {
        JsonObject payload = new JsonObject();
        payload.addProperty("type", "function_call");
        payload.addProperty("call_id", callId);
        payload.addProperty("name", name);
        payload.addProperty("arguments", arguments);
        return responseItem(timestamp, payload);
    }

    private static JsonObject functionCallOutput(String timestamp, String callId, String output) {
        JsonObject payload = new JsonObject();
        payload.addProperty("type", "function_call_output");
        payload.addProperty("call_id", callId);
        payload.addProperty("output", output);
        return responseItem(timestamp, payload);
    }

    private static JsonObject customToolCall(
            String timestamp,
            String callId,
            String name,
            String input
    ) {
        JsonObject payload = new JsonObject();
        payload.addProperty("type", "custom_tool_call");
        payload.addProperty("call_id", callId);
        payload.addProperty("name", name);
        payload.addProperty("input", input);
        return responseItem(timestamp, payload);
    }

    private static JsonObject customToolCallOutput(String timestamp, String callId, String output) {
        return customToolCallOutput(timestamp, callId, new JsonPrimitive(output));
    }

    private static JsonObject customToolCallOutput(
            String timestamp,
            String callId,
            JsonElement output
    ) {
        JsonObject payload = new JsonObject();
        payload.addProperty("type", "custom_tool_call_output");
        payload.addProperty("call_id", callId);
        payload.add("output", output);
        return responseItem(timestamp, payload);
    }

    private static JsonArray outputTextBlocks(String... texts) {
        JsonArray blocks = new JsonArray();
        for (String text : texts) {
            JsonObject block = new JsonObject();
            block.addProperty("type", "input_text");
            block.addProperty("text", text);
            blocks.add(block);
        }
        return blocks;
    }

    private static JsonObject responseItem(String timestamp, JsonObject payload) {
        JsonObject line = new JsonObject();
        line.addProperty("timestamp", timestamp);
        line.addProperty("type", "response_item");
        line.add("payload", payload);
        return line;
    }

    private static JsonObject getOnlyRawContentBlock(JsonObject frontendMessage) {
        JsonArray blocks = frontendMessage.getAsJsonObject("raw").getAsJsonArray("content");
        assertEquals(1, blocks.size());
        return blocks.get(0).getAsJsonObject();
    }

    private static HandlerContext createContext(String basePath) {
        Project project = (Project) Proxy.newProxyInstance(
                HistoryMessageInjectorTest.class.getClassLoader(),
                new Class[]{Project.class},
                (proxy, method, args) -> {
                    if ("getBasePath".equals(method.getName())) {
                        return basePath;
                    }
                    if ("isDisposed".equals(method.getName())) {
                        return false;
                    }
                    Class<?> returnType = method.getReturnType();
                    if (returnType.equals(boolean.class)) {
                        return false;
                    }
                    if (returnType.equals(int.class)) {
                        return 0;
                    }
                    if (returnType.equals(long.class)) {
                        return 0L;
                    }
                    return null;
                }
        );

        return new HandlerContext(project, null, null, null, new HandlerContext.JsCallback() {
            @Override
            public void callJavaScript(String functionName, String... args) {
            }

            @Override
            public String escapeJs(String str) {
                return str;
            }
        });
    }

    private static final class RecordingHistoryMessageInjector extends HistoryMessageInjector {
        private String loadedCodexSessionId;
        private String loadedTransitionToken;
        private int historyLoadCompleteCount;

        private RecordingHistoryMessageInjector(HandlerContext context) {
            super(context);
        }

        @Override
        void loadCodexSession(String sessionId) {
            loadCodexSession(sessionId, null);
        }

        @Override
        void loadCodexSession(String sessionId, String model) {
            this.loadedCodexSessionId = sessionId;
        }

        @Override
        void loadCodexSession(String sessionId, String model, String transitionToken) {
            this.loadedCodexSessionId = sessionId;
            this.loadedTransitionToken = transitionToken;
        }

        @Override
        void notifyHistoryLoadComplete() {
            historyLoadCompleteCount++;
        }
    }
}
