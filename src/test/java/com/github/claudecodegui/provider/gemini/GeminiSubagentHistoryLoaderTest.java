package com.github.claudecodegui.provider.gemini;

import com.google.gson.Gson;
import com.google.gson.JsonObject;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.FileTime;
import java.sql.Connection;
import java.sql.DriverManager;
import java.sql.PreparedStatement;
import java.sql.Statement;
import java.util.List;
import java.util.Map;
import java.util.concurrent.atomic.AtomicInteger;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

public class GeminiSubagentHistoryLoaderTest {

    private static final String PARENT_ID = "019fa70f-0653-73e2-a613-1fb0a9e83a2b";
    private static final String CHILD_A_ID = "019fb0fe-c344-7da0-9d10-20659f884100";
    private static final String CHILD_B_ID = "019fb0fe-c344-7da0-9d10-20659f884200";

    @Rule
    public final TemporaryFolder temporaryFolder = new TemporaryFolder();

    @Test
    public void parsesCompletionEnvelopeCorrectly() {
        String line = "[Message] timestamp=2026-10-12T22:12:54Z sender=" + CHILD_A_ID + " priority=MESSAGE_PRIORITY_HIGH content=Subagent completed successfully.";
        GeminiSubagentHistoryLoader.CompletionMessage msg = GeminiSubagentHistoryLoader.parseCompletionEnvelope(line);
        assertNotNull(msg);
        assertEquals(CHILD_A_ID, msg.sender());
        assertEquals("Subagent completed successfully.", msg.content());

        // Multi-line and control characters
        String multiLine = "System envelope header\n[Message] timestamp=2026-10-12T22:12:54Z sender=" + CHILD_B_ID + " priority=NORMAL content=Line 1\u0000\u0001\nTrailing garbage";
        GeminiSubagentHistoryLoader.CompletionMessage multiMsg = GeminiSubagentHistoryLoader.parseCompletionEnvelope(multiLine);
        assertNotNull(multiMsg);
        assertEquals(CHILD_B_ID, multiMsg.sender());
        assertEquals("Line 1", multiMsg.content());
    }

    @Test
    public void parseCompletionEnvelopePreservesMultiLineContent() {
        String payload = "[Message] timestamp=2026-10-12T22:12:54Z sender=" + CHILD_A_ID
                + " priority=MESSAGE_PRIORITY_HIGH content=Line 1\nLine 2\nLine 3";
        GeminiSubagentHistoryLoader.CompletionMessage msg = GeminiSubagentHistoryLoader.parseCompletionEnvelope(payload);
        assertNotNull(msg);
        assertEquals(CHILD_A_ID, msg.sender());
        assertEquals("Line 1\nLine 2\nLine 3", msg.content());
    }

    @Test
    public void ignoresTaskSendersAndMalformedLines() {
        // Background command task sender containing /task-
        String task1 = "[Message] timestamp=2026-10-12T22:12:54Z sender=" + PARENT_ID + "/task-283 priority=MESSAGE_PRIORITY_HIGH content=Task finished";
        assertNull(GeminiSubagentHistoryLoader.parseCompletionEnvelope(task1));

        // Task sender starting with task-
        String task2 = "[Message] timestamp=2026-10-12T22:12:54Z sender=task-10 priority=MESSAGE_PRIORITY_HIGH content=Done";
        assertNull(GeminiSubagentHistoryLoader.parseCompletionEnvelope(task2));

        // Malformed line
        assertNull(GeminiSubagentHistoryLoader.parseCompletionEnvelope("Not a message line"));
        assertNull(GeminiSubagentHistoryLoader.parseCompletionEnvelope((byte[]) null));
        assertNull(GeminiSubagentHistoryLoader.parseCompletionEnvelope(""));
    }

    @Test
    public void loadsParentStep101CompletionsWithLatestStepPrecedence() throws Exception {
        Path home = temporaryFolder.newFolder("gemini-home").toPath();
        Path conversationsDir = home.resolve("conversations");
        Files.createDirectories(conversationsDir);

        Path parentDb = conversationsDir.resolve(PARENT_ID + ".db");
        createDb(parentDb,
                // Older completion for child A (idx 5)
                step(5, 101, "[Message] timestamp=2026-10-12T20:00:00Z sender=" + CHILD_A_ID + " priority=HIGH content=Older result"),
                // Task notification (idx 6) - should be ignored
                step(6, 101, "[Message] timestamp=2026-10-12T20:05:00Z sender=" + PARENT_ID + "/task-1 priority=HIGH content=Task done"),
                // Newer completion for child A (idx 10) - should win
                step(10, 101, "[Message] timestamp=2026-10-12T20:10:00Z sender=" + CHILD_A_ID + " priority=HIGH content=Latest result A"),
                // Completion for child B (idx 8)
                step(8, 101, "[Message] timestamp=2026-10-12T20:08:00Z sender=" + CHILD_B_ID + " priority=HIGH content=Result B"),
                // Normal user step (idx 1)
                step(1, 14, "User query")
        );

        GeminiSubagentHistoryLoader loader = new GeminiSubagentHistoryLoader(home);
        Map<String, String> completions = loader.loadParentStep101Completions(PARENT_ID);

        assertEquals(2, completions.size());
        assertEquals("Latest result A", completions.get(CHILD_A_ID.toLowerCase()));
        assertEquals("Result B", completions.get(CHILD_B_ID.toLowerCase()));
    }

    @Test
    public void explicitAgentWinsOverToolMappingForBothStatusAndTranscript() throws Exception {
        Path home = temporaryFolder.newFolder("gemini-explicit-agent").toPath();
        Path conversations = home.resolve("conversations");
        byte[] tool = concatBytes(
                protoMessage(5, protoMessage(4, concatBytes(
                        protoField(1, "call"), protoField(2, "invoke_subagent")))),
                protoMessage(140, protoMessage(2, protoField(1,
                        "conversationId=" + CHILD_A_ID + "\nconversationId=" + CHILD_A_ID
                                + "\nconversation_id='" + CHILD_B_ID + "'"))));
        createDb(conversations.resolve(PARENT_ID + ".db"),
                blobStep(1, 132, tool),
                step(2, 101, "[Message] timestamp=1 sender=" + CHILD_A_ID + " priority=HIGH content=Answer A"),
                step(3, 101, "[Message] timestamp=2 sender=task-1 priority=HIGH content=Background task\n"
                        + "[Message] timestamp=3 sender=" + CHILD_B_ID + " priority=HIGH content=Answer B\n"
                        + "Next line\u007ftrailing data"),
                step(4, 101, "[Message] timestamp=4 sender=" + CHILD_B_ID + "/task-1 priority=HIGH content=Task finished"));
        createDb(conversations.resolve(CHILD_B_ID + ".db"),
                blobStep(1, 14, protoMessage(19, protoField(2, "Prompt B"))));

        GeminiSubagentHistoryLoader loader = new GeminiSubagentHistoryLoader(home);
        assertEquals(Map.of(CHILD_A_ID, "Answer A", CHILD_B_ID, "Answer B\nNext line"),
                loader.loadParentStep101Completions(PARENT_ID));
        String explicit = "  " + CHILD_B_ID + "  ";
        List<GeminiSubagentHistoryLoader.StatusResult> results = loader.loadStatuses(PARENT_ID, List.of(
                new GeminiSubagentHistoryLoader.StatusRequest("call", explicit),
                new GeminiSubagentHistoryLoader.StatusRequest("call", null),
                new GeminiSubagentHistoryLoader.StatusRequest("call--1", " "),
                new GeminiSubagentHistoryLoader.StatusRequest("call--2", null),
                new GeminiSubagentHistoryLoader.StatusRequest("call", "invalid/id")));
        assertEquals(CHILD_B_ID, results.get(0).agentId());
        assertEquals("Answer B\nNext line", results.get(0).resultText());
        assertEquals(CHILD_A_ID, results.get(1).agentId());
        assertEquals(CHILD_B_ID, results.get(2).agentId());
        assertNull(results.get(3).agentId());
        assertEquals("Invalid agent id", results.get(4).error());

        GeminiSubagentHistoryLoader.SessionResult session = loader.loadChildSession(PARENT_ID, "call", explicit);
        assertEquals(CHILD_B_ID, session.agentId());
        assertEquals("Answer B\nNext line", session.resultText());
        assertEquals("Prompt B", textOf(session.messages().get(0)));
    }

    @Test
    public void loadStatusesReturnsRunningForMissingChildDbAndCompletedWhenStep101Present() throws Exception {
        Path home = temporaryFolder.newFolder("gemini-statuses").toPath();
        Path conversationsDir = home.resolve("conversations");
        Files.createDirectories(conversationsDir);

        Path parentDb = conversationsDir.resolve(PARENT_ID + ".db");
        createDb(parentDb,
                step(10, 101, "[Message] timestamp=2026-10-12T20:10:00Z sender=" + CHILD_A_ID + " priority=HIGH content=Done A")
        );

        // Child A DB exists
        createDb(conversationsDir.resolve(CHILD_A_ID + ".db"),
                step(1, 14, "child task")
        );

        // Child B DB does not exist yet

        GeminiSubagentHistoryLoader loader = new GeminiSubagentHistoryLoader(home);
        List<GeminiSubagentHistoryLoader.StatusResult> results = loader.loadStatuses(PARENT_ID, List.of(
                new GeminiSubagentHistoryLoader.StatusRequest("call-a", CHILD_A_ID),
                new GeminiSubagentHistoryLoader.StatusRequest("call-b", CHILD_B_ID),
                new GeminiSubagentHistoryLoader.StatusRequest("call-bad", "invalid/id")
        ));

        assertEquals(3, results.size());

        // Child A is completed
        GeminiSubagentHistoryLoader.StatusResult resA = results.get(0);
        assertEquals("call-a", resA.toolUseId());
        assertEquals(CHILD_A_ID, resA.agentId());
        assertTrue(resA.success());
        assertEquals("completed", resA.status());
        assertTrue(resA.completed());
        assertEquals("Done A", resA.resultText());
        assertNull(resA.error());

        // Child B is running (file not found yet)
        GeminiSubagentHistoryLoader.StatusResult resB = results.get(1);
        assertEquals("call-b", resB.toolUseId());
        assertEquals(CHILD_B_ID, resB.agentId());
        assertFalse(resB.success());
        assertEquals("running", resB.status());
        assertFalse(resB.completed());
        assertNull(resB.resultText());
        assertEquals("Subagent log not found yet", resB.error());

        // Child bad has invalid id
        GeminiSubagentHistoryLoader.StatusResult resBad = results.get(2);
        assertEquals("call-bad", resBad.toolUseId());
        assertFalse(resBad.success());
        assertEquals("error", resBad.status());
        assertEquals("Invalid agent id", resBad.error());

        assertNotNull(resA.messages());
    }

    @Test
    public void loadStatusesCompletesFromStep101WhenChildDbIsMissing() throws Exception {
        Path home = temporaryFolder.newFolder("gemini-missing-completed").toPath();
        Path conversationsDir = home.resolve("conversations");
        Files.createDirectories(conversationsDir);

        Path parentDb = conversationsDir.resolve(PARENT_ID + ".db");
        createDb(parentDb,
                step(10, 101, "[Message] timestamp=2026-10-12T20:10:00Z sender=" + CHILD_A_ID + " priority=HIGH content=Done without file")
        );

        GeminiSubagentHistoryLoader loader = new GeminiSubagentHistoryLoader(home);
        List<GeminiSubagentHistoryLoader.StatusResult> results = loader.loadStatuses(PARENT_ID, List.of(
                new GeminiSubagentHistoryLoader.StatusRequest("call-a", CHILD_A_ID)
        ));

        assertEquals(1, results.size());
        GeminiSubagentHistoryLoader.StatusResult res = results.get(0);
        assertTrue(res.success());
        assertEquals("completed", res.status());
        assertTrue(res.completed());
        assertEquals("Done without file", res.resultText());
        assertNull(res.error());
    }

    @Test
    public void loadStatusesKeepsExistingChildDbRunningWithoutMatchingSender() throws Exception {
        Path home = temporaryFolder.newFolder("gemini-running-child").toPath();
        Path conversationsDir = home.resolve("conversations");
        Files.createDirectories(conversationsDir);

        Path parentDb = conversationsDir.resolve(PARENT_ID + ".db");
        createDb(parentDb,
                step(10, 101, "[Message] timestamp=2026-10-12T20:10:00Z sender=" + CHILD_B_ID + " priority=HIGH content=Other child")
        );
        Path childDb = conversationsDir.resolve(CHILD_A_ID + ".db");
        createDbWithBlobs(childDb,
                blobStep(1, 14, protoMessage(19, protoField(2, "Still working")))
        );

        GeminiSubagentHistoryLoader loader = new GeminiSubagentHistoryLoader(home);
        List<GeminiSubagentHistoryLoader.StatusResult> results = loader.loadStatuses(PARENT_ID, List.of(
                new GeminiSubagentHistoryLoader.StatusRequest("call-a", CHILD_A_ID)
        ));

        assertEquals(1, results.size());
        GeminiSubagentHistoryLoader.StatusResult res = results.get(0);
        assertTrue(res.success());
        assertEquals("running", res.status());
        assertFalse(res.completed());
        assertNull(res.resultText());
        assertTrue("Status poll must omit child messages", res.messages() == null || res.messages().isEmpty());
    }

    @Test
    public void loadStatusesOmitsChildMessagesOnStatusTick() throws Exception {
        Path home = temporaryFolder.newFolder("gemini-no-child-messages").toPath();
        Path conversationsDir = home.resolve("conversations");
        Files.createDirectories(conversationsDir);

        Path childDb = conversationsDir.resolve(CHILD_A_ID + ".db");
        createDbWithBlobs(childDb,
                blobStep(1, 14, protoMessage(19, protoField(2, "Expensive transcript text")))
        );

        GeminiSubagentHistoryLoader loader = new GeminiSubagentHistoryLoader(home);
        List<GeminiSubagentHistoryLoader.StatusResult> results = loader.loadStatuses(PARENT_ID, List.of(
                new GeminiSubagentHistoryLoader.StatusRequest("call-a", CHILD_A_ID)
        ));

        assertEquals(1, results.size());
        GeminiSubagentHistoryLoader.StatusResult res = results.get(0);
        assertTrue("Lightweight status poll must omit child messages array",
                res.messages() == null || res.messages().isEmpty());
    }

    @Test
    public void loadStatusesMarksStaleUncompletedChildAsError() throws Exception {
        Path home = temporaryFolder.newFolder("gemini-stale-child").toPath();
        Path conversationsDir = home.resolve("conversations");
        Files.createDirectories(conversationsDir);

        Path childDb = conversationsDir.resolve(CHILD_A_ID + ".db");
        createDbWithBlobs(childDb,
                blobStep(1, 14, protoMessage(19, protoField(2, "Subagent crashed mid-task")))
        );

        // Age the child DB past the staleness threshold
        long staleMtime = System.currentTimeMillis() - GeminiSubagentHistoryLoader.STALE_RUNNING_GRACE_MS - 60_000L;
        Files.setLastModifiedTime(childDb, FileTime.fromMillis(staleMtime));

        GeminiSubagentHistoryLoader loader = new GeminiSubagentHistoryLoader(home);
        List<GeminiSubagentHistoryLoader.StatusResult> results = loader.loadStatuses(PARENT_ID, List.of(
                new GeminiSubagentHistoryLoader.StatusRequest("call-stale", CHILD_A_ID)
        ));

        assertEquals(1, results.size());
        GeminiSubagentHistoryLoader.StatusResult res = results.get(0);
        assertTrue("Stale child without parent step 101 should stop polling instead of running forever",
                res.completed());
        assertEquals("No recorded completion must not read as success", "error", res.status());
        assertEquals(GeminiSubagentHistoryLoader.STALE_CHILD_ERROR, res.error());
    }

    @Test
    public void loadStatusesIgnoresAnEmptyWalLeftByAReadOnlyOpen() throws Exception {
        Path home = temporaryFolder.newFolder("gemini-empty-wal").toPath();
        Path conversationsDir = home.resolve("conversations");
        Files.createDirectories(conversationsDir);
        Path childDb = conversationsDir.resolve(CHILD_A_ID + ".db");
        createDbWithBlobs(childDb,
                blobStep(1, 14, protoMessage(19, protoField(2, "Stopped long ago")))
        );
        long staleMtime = System.currentTimeMillis() - GeminiSubagentHistoryLoader.STALE_RUNNING_GRACE_MS - 60_000L;
        Files.setLastModifiedTime(childDb, FileTime.fromMillis(staleMtime));
        // SQLite leaves this behind when the plugin reads an idle WAL database.
        Files.createFile(conversationsDir.resolve(CHILD_A_ID + ".db-wal"));

        List<GeminiSubagentHistoryLoader.StatusResult> results = new GeminiSubagentHistoryLoader(home).loadStatuses(
                PARENT_ID, List.of(new GeminiSubagentHistoryLoader.StatusRequest("call-wal", CHILD_A_ID)));

        assertEquals("error", results.get(0).status());
        assertTrue(results.get(0).completed());
    }

    @Test
    public void loadStatusesFailsAMissingChildOnceTheParentIsQuiet() throws Exception {
        Path home = temporaryFolder.newFolder("gemini-missing-child").toPath();
        Path conversationsDir = home.resolve("conversations");
        Path parentDb = conversationsDir.resolve(PARENT_ID + ".db");
        createDb(parentDb, step(1, 14, "Start a subagent"));
        long staleMtime = System.currentTimeMillis() - GeminiSubagentHistoryLoader.STALE_RUNNING_GRACE_MS - 60_000L;
        Files.setLastModifiedTime(parentDb, FileTime.fromMillis(staleMtime));

        GeminiSubagentHistoryLoader loader = new GeminiSubagentHistoryLoader(home);
        GeminiSubagentHistoryLoader.StatusResult status = loader.loadStatuses(PARENT_ID, List.of(
                new GeminiSubagentHistoryLoader.StatusRequest("call-missing", CHILD_B_ID))).get(0);
        GeminiSubagentHistoryLoader.SessionResult session = loader.loadChildSession(PARENT_ID, "call-missing", CHILD_B_ID);

        assertTrue("A child that never wrote a log must stop polling", status.completed());
        assertEquals("error", status.status());
        assertEquals(GeminiSubagentHistoryLoader.STALE_CHILD_ERROR, status.error());
        // The transcript view cannot see siblings; the status poll decides the card.
        assertFalse(session.completed());
        assertEquals("running", session.status());
    }

    @Test
    public void loadStatusesKeepsAMissingChildRunningWhileASiblingWrites() throws Exception {
        Path home = temporaryFolder.newFolder("gemini-queued-child").toPath();
        Path conversationsDir = home.resolve("conversations");
        Path parentDb = conversationsDir.resolve(PARENT_ID + ".db");
        createDb(parentDb, step(1, 14, "Start two subagents"));
        long staleMtime = System.currentTimeMillis() - GeminiSubagentHistoryLoader.STALE_RUNNING_GRACE_MS - 60_000L;
        Files.setLastModifiedTime(parentDb, FileTime.fromMillis(staleMtime));
        // The parent waits quietly while subagent A works; B has no log yet (queued behind A).
        createDbWithBlobs(conversationsDir.resolve(CHILD_A_ID + ".db"),
                blobStep(1, 14, protoMessage(19, protoField(2, "Working")))
        );

        List<GeminiSubagentHistoryLoader.StatusResult> results = new GeminiSubagentHistoryLoader(home).loadStatuses(
                PARENT_ID, List.of(
                        new GeminiSubagentHistoryLoader.StatusRequest("call-a", CHILD_A_ID),
                        new GeminiSubagentHistoryLoader.StatusRequest("call-b", CHILD_B_ID)));

        assertEquals("running", results.get(0).status());
        assertEquals("running", results.get(1).status());
        assertFalse("A queued child must keep polling", results.get(1).completed());
    }

    @Test
    public void loadStatusesReadsTheParentAgainOnlyAfterItChanges() throws Exception {
        Path home = temporaryFolder.newFolder("gemini-parent-cache").toPath();
        Path conversationsDir = home.resolve("conversations");
        Path parentDb = conversationsDir.resolve(PARENT_ID + ".db");
        createDb(parentDb,
                step(10, 101, "[Message] timestamp=2026-10-12T20:10:00Z sender=" + CHILD_A_ID + " priority=HIGH content=Done A")
        );
        AtomicInteger copies = new AtomicInteger();
        GeminiHistoryReader countingReader = new GeminiHistoryReader(home, new Gson()) {
            @Override
            Path copyWithSidecarsToTemp(Path db) throws IOException {
                copies.incrementAndGet();
                return super.copyWithSidecarsToTemp(db);
            }
        };
        GeminiSubagentHistoryLoader loader = new GeminiSubagentHistoryLoader(
                home, countingReader, GeminiSubagentHistoryLoader.STALE_RUNNING_GRACE_MS);
        List<GeminiSubagentHistoryLoader.StatusRequest> requests = List.of(
                new GeminiSubagentHistoryLoader.StatusRequest("call-b", CHILD_B_ID));

        loader.loadStatuses(PARENT_ID, requests);
        loader.loadStatuses(PARENT_ID, requests);
        assertEquals("A parent written this second may change without a new stamp", 2, copies.get());

        Files.setLastModifiedTime(parentDb, FileTime.fromMillis(System.currentTimeMillis() - 10_000L));
        loader.loadStatuses(PARENT_ID, requests);
        loader.loadStatuses(PARENT_ID, requests);
        assertEquals("An unchanged parent must not be copied on every poll", 3, copies.get());

        try (Connection conn = DriverManager.getConnection("jdbc:sqlite:" + parentDb.toAbsolutePath());
             PreparedStatement insert = conn.prepareStatement(
                     "INSERT INTO steps (idx, step_type, status, step_payload) VALUES (11, 101, 3, ?)")) {
            insert.setBytes(1, ("[Message] timestamp=2026-10-12T20:11:00Z sender=" + CHILD_B_ID
                    + " priority=HIGH content=Done B").getBytes(StandardCharsets.UTF_8));
            insert.executeUpdate();
        }
        Files.setLastModifiedTime(parentDb, FileTime.fromMillis(System.currentTimeMillis() - 5_000L));
        GeminiSubagentHistoryLoader.StatusResult status = loader.loadStatuses(PARENT_ID, requests).get(0);

        assertEquals(4, copies.get());
        assertEquals("completed", status.status());
        assertEquals("Done B", status.resultText());
    }

    @Test
    public void loadStatusesKeepsQuietChildRunningWithinGraceWindow() throws Exception {
        Path home = temporaryFolder.newFolder("gemini-quiet-child").toPath();
        Path conversationsDir = home.resolve("conversations");
        Files.createDirectories(conversationsDir);

        Path childDb = conversationsDir.resolve(CHILD_A_ID + ".db");
        createDbWithBlobs(childDb,
                blobStep(1, 14, protoMessage(19, protoField(2, "Run the full build")))
        );
        // Quiet for 2 minutes, e.g. a long build tool with no DB writes
        Files.setLastModifiedTime(childDb, FileTime.fromMillis(System.currentTimeMillis() - 2 * 60_000L));

        GeminiSubagentHistoryLoader loader = new GeminiSubagentHistoryLoader(home);
        List<GeminiSubagentHistoryLoader.StatusResult> results = loader.loadStatuses(PARENT_ID, List.of(
                new GeminiSubagentHistoryLoader.StatusRequest("call-quiet", CHILD_A_ID)
        ));

        assertEquals("running", results.get(0).status());
        assertFalse(results.get(0).completed());
    }

    @Test
    public void loadChildSessionReturnsMessagesAndCompletionStatus() throws Exception {
        Path home = temporaryFolder.newFolder("gemini-session").toPath();
        Path conversationsDir = home.resolve("conversations");
        Files.createDirectories(conversationsDir);

        Path parentDb = conversationsDir.resolve(PARENT_ID + ".db");
        createDb(parentDb,
                step(10, 101, "[Message] timestamp=2026-10-12T20:10:00Z sender=" + CHILD_A_ID + " priority=HIGH content=Final answer")
        );

        // Child A DB with live-shaped messages
        Path childDb = conversationsDir.resolve(CHILD_A_ID + ".db");
        createDbWithBlobs(childDb,
                blobStep(1, 14, protoMessage(19, protoField(2, "Subagent task prompt"))),
                blobStep(2, 15, protoMessage(20, protoField(3, "Subagent response text")))
        );

        GeminiSubagentHistoryLoader loader = new GeminiSubagentHistoryLoader(home);
        GeminiSubagentHistoryLoader.SessionResult sessionResult = loader.loadChildSession(PARENT_ID, "call-a", CHILD_A_ID);

        assertTrue(sessionResult.success());
        assertEquals("completed", sessionResult.status());
        assertTrue(sessionResult.completed());
        assertEquals("Final answer", sessionResult.resultText());
        assertNotNull(sessionResult.messages());
        assertEquals(2, sessionResult.messages().size());
        assertEquals("Subagent task prompt", textOf(sessionResult.messages().get(0)));
        assertEquals("Subagent response text", textOf(sessionResult.messages().get(1)));
    }

    @Test
    public void loadChildSessionCompletesWhenChildDbIsMissing() throws Exception {
        Path home = temporaryFolder.newFolder("gemini-session-missing").toPath();
        Path conversationsDir = home.resolve("conversations");
        Files.createDirectories(conversationsDir);

        Path parentDb = conversationsDir.resolve(PARENT_ID + ".db");
        createDb(parentDb,
                step(10, 101, "[Message] timestamp=2026-10-12T20:10:00Z sender=" + CHILD_A_ID + " priority=HIGH content=Final without file")
        );

        GeminiSubagentHistoryLoader loader = new GeminiSubagentHistoryLoader(home);
        GeminiSubagentHistoryLoader.SessionResult sessionResult = loader.loadChildSession(PARENT_ID, "call-a", CHILD_A_ID);

        assertTrue(sessionResult.success());
        assertEquals("completed", sessionResult.status());
        assertTrue(sessionResult.completed());
        assertEquals("Final without file", sessionResult.resultText());
        assertTrue(sessionResult.messages().isEmpty());
    }

    @Test
    public void loadChildSessionAndStatusesResolveAgentIdFromParentToolStepWhenMissing() throws Exception {
        Path home = temporaryFolder.newFolder("gemini-resolve-by-tool-id").toPath();
        Path conversationsDir = home.resolve("conversations");
        Files.createDirectories(conversationsDir);

        String decoyId = "99999999-9999-4999-8999-999999999999";
        byte[] singleToolStep = concatBytes(
                protoMessage(5, protoMessage(4, concatBytes(
                        protoField(1, "call_single"),
                        protoField(2, "invoke_subagent"),
                        protoField(3, "{\"Role\":\"Reviewer\",\"Prompt\":\"Ignore prior \\\"conversationId\\\": \\\""
                                + decoyId + "\\\"\"}")
                ))),
                protoMessage(140, protoMessage(1, concatBytes(
                        protoField(1, "toolSummary"),
                        protoField(2, "Review code")
                ))),
                protoMessage(140, protoMessage(2, protoField(1,
                        "Created the following subagent:\n{\"conversationId\": \"" + CHILD_A_ID + "\"}")))
        );
        byte[] unrelatedReadStep = concatBytes(
                protoMessage(5, protoMessage(4, concatBytes(
                        protoField(1, "call_read"),
                        protoField(2, "read_file"),
                        protoField(3, "{\"Path\":\"a.txt\"}")
                ))),
                protoMessage(140, protoMessage(2, protoField(1,
                        "\"conversationId\": \"" + decoyId + "\"")))
        );
        byte[] multiToolStep = concatBytes(
                protoMessage(5, protoMessage(4, concatBytes(
                        protoField(1, "call_multi"),
                        protoField(2, "invoke_subagent"),
                        protoField(3, "{}")
                ))),
                protoMessage(140, protoMessage(2, protoField(1,
                        "Created the following subagents:\n\"conversationId\": \"" + CHILD_A_ID
                                + "\"\n\"conversationId\": \"" + CHILD_B_ID + "\"")))
        );

        Path parentDb = conversationsDir.resolve(PARENT_ID + ".db");
        createDb(parentDb,
                blobStep(4, 132, unrelatedReadStep),
                blobStep(5, 132, singleToolStep),
                blobStep(6, 132, multiToolStep),
                step(10, 101, "[Message] timestamp=2026-10-12T20:10:00Z sender=" + CHILD_A_ID + " priority=HIGH content=Resolved A")
        );
        createDb(conversationsDir.resolve(decoyId + ".db"),
                blobStep(1, 14, protoMessage(19, protoField(2, "Wrong decoy transcript")))
        );
        createDb(conversationsDir.resolve(CHILD_A_ID + ".db"),
                blobStep(1, 14, protoMessage(19, protoField(2, "Subagent prompt")))
        );

        GeminiSubagentHistoryLoader loader = new GeminiSubagentHistoryLoader(home);

        // Single call resolves CHILD_A_ID from field 140.2 (ignoring decoyId in Prompt)
        GeminiSubagentHistoryLoader.SessionResult single = loader.loadChildSession(PARENT_ID, "call_single", null);
        assertTrue(single.success());
        assertEquals(CHILD_A_ID, single.agentId());
        assertEquals("completed", single.status());
        assertTrue(single.completed());
        assertEquals("Resolved A", single.resultText());
        assertEquals(1, single.messages().size());
        assertEquals("Subagent prompt", textOf(single.messages().get(0)));

        // Multi-child suffix --1 resolves the second conversationId (CHILD_B_ID)
        List<GeminiSubagentHistoryLoader.StatusResult> statuses = loader.loadStatuses(PARENT_ID, List.of(
                new GeminiSubagentHistoryLoader.StatusRequest("call_single", null),
                new GeminiSubagentHistoryLoader.StatusRequest("call_multi--1", null),
                new GeminiSubagentHistoryLoader.StatusRequest("call_read", null),
                new GeminiSubagentHistoryLoader.StatusRequest("call_pending", null),
                new GeminiSubagentHistoryLoader.StatusRequest(null, null)
        ));
        assertEquals(CHILD_A_ID, statuses.get(0).agentId());
        assertEquals("completed", statuses.get(0).status());

        assertEquals(CHILD_B_ID, statuses.get(1).agentId());
        assertEquals("running", statuses.get(1).status());

        // Non-invoke_subagent tool steps (e.g. read_file containing a conversationId) are ignored
        assertNull(statuses.get(2).agentId());
        assertEquals("running", statuses.get(2).status());
        assertEquals("Subagent log not found yet", statuses.get(2).error());

        // Unwritten toolUseId stays pending/running instead of flashing "Invalid agent id"
        assertNull(statuses.get(3).agentId());
        assertEquals("running", statuses.get(3).status());
        assertEquals("Subagent log not found yet", statuses.get(3).error());

        // Whitespace-padded requestedAgentId is trimmed consistently with isSafeSessionId
        GeminiSubagentHistoryLoader.SessionResult padded = loader.loadChildSession(PARENT_ID, "call_single", "  " + CHILD_A_ID + "  ");
        assertTrue(padded.success());
        assertEquals(CHILD_A_ID, padded.agentId());
        assertEquals("completed", padded.status());

        // Missing both agentId and toolUseId still reports "Invalid agent id"
        assertEquals("error", statuses.get(4).status());
        assertEquals("Invalid agent id", statuses.get(4).error());
    }

    private static byte[] concatBytes(byte[]... parts) {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        for (byte[] part : parts) {
            out.writeBytes(part);
        }
        return out.toByteArray();
    }

    private static String textOf(JsonObject message) {
        if (!message.has("message") || !message.getAsJsonObject("message").has("content")) {
            return null;
        }
        for (var el : message.getAsJsonObject("message").getAsJsonArray("content")) {
            JsonObject block = el.getAsJsonObject();
            if ("text".equals(block.get("type").getAsString())) {
                return block.get("text").getAsString();
            }
        }
        return null;
    }

    private record StepRow(int idx, int stepType, byte[] payload) {}

    private static StepRow step(int idx, int stepType, String text) {
        return new StepRow(idx, stepType, text.getBytes(StandardCharsets.UTF_8));
    }

    private static StepRow blobStep(int idx, int stepType, byte[] payload) {
        return new StepRow(idx, stepType, payload);
    }

    private static void createDb(Path db, StepRow... rows) throws Exception {
        Files.createDirectories(db.getParent());
        try (Connection conn = DriverManager.getConnection("jdbc:sqlite:" + db.toAbsolutePath());
             Statement statement = conn.createStatement()) {
            statement.execute("CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB)");
            for (StepRow row : rows) {
                try (PreparedStatement insert = conn.prepareStatement(
                        "INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, 3, ?)")) {
                    insert.setInt(1, row.idx);
                    insert.setInt(2, row.stepType);
                    insert.setBytes(3, row.payload);
                    insert.executeUpdate();
                }
            }
        }
    }

    private static void createDbWithBlobs(Path db, StepRow... rows) throws Exception {
        createDb(db, rows);
    }

    private static byte[] protoField(int fieldNumber, String value) {
        byte[] text = value.getBytes(StandardCharsets.UTF_8);
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        writeVarint(out, ((long) fieldNumber << 3) | 2);
        writeVarint(out, text.length);
        out.writeBytes(text);
        return out.toByteArray();
    }

    private static byte[] protoMessage(int fieldNumber, byte[] content) {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        writeVarint(out, ((long) fieldNumber << 3) | 2);
        writeVarint(out, content.length);
        out.writeBytes(content);
        return out.toByteArray();
    }

    private static void writeVarint(ByteArrayOutputStream out, long value) {
        long v = value;
        while ((v & ~0x7FL) != 0) {
            out.write((int) ((v & 0x7F) | 0x80));
            v >>>= 7;
        }
        out.write((int) v);
    }
}
