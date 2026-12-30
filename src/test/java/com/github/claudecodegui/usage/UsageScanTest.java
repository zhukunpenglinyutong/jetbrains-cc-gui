package com.github.claudecodegui.usage;

import com.github.claudecodegui.provider.CustomPricingProvider;
import com.github.claudecodegui.util.UsageCostCalculator;
import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import org.junit.After;
import org.junit.Before;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

import java.nio.file.*;
import java.sql.DriverManager;
import java.util.*;
import java.util.concurrent.CancellationException;

import static com.github.claudecodegui.usage.UsageParser.*;
import static org.junit.Assert.*;

public class UsageScanTest {
    @Rule public TemporaryFolder temp = new TemporaryFolder();
    private static final String DATE = "2026-01-01T01:00:00Z";

    @Before public void isolatePricing() {
        CustomPricingProvider.setInstanceForTests(CustomPricingProvider.createForTests(temp.getRoot().toPath().resolve("config.json")));
    }

    @After public void resetPricing() {
        CustomPricingProvider.setInstanceForTests(null);
    }

    private UsageScan.Roots roots() {
        Path dir = temp.getRoot().toPath();
        return new UsageScan.Roots(dir.resolve("cache"),dir.resolve("cx"),dir.resolve("profile"),
                dir.resolve("gm"),dir.resolve("ds"),dir.resolve("oc"));
    }
    private Path file(String relative, String data) throws Exception {
        Path path = temp.getRoot().toPath().resolve(relative);
        Files.createDirectories(path.getParent());
        return Files.writeString(path,data);
    }

    private static String claude(String id) {
        return """
            {"type":"assistant","timestamp":"%s","cwd":"/private/secret/name","message":{"content":"sk-SECRET_PROMPT","id":"%s","model":"claude-sonnet-4-6","usage":{"input_tokens":10,"output_tokens":8,"output_tokens_details":{"thinking_tokens":3},"cache_creation_input_tokens":4,"cache_read_input_tokens":2}}}
            """.formatted(DATE,id);
    }
    private static String codex(int input) {
        return """
            {"type":"event_msg","timestamp":"%s","payload":{"type":"token_count","info":{"total_token_usage":{"input_tokens":%d,"output_tokens":9,"cached_input_tokens":5,"reasoning_output_tokens":4}}}}
            """.formatted(DATE,input);
    }
    private final List<String> phases = new ArrayList<>();
    private JsonArray data;
    private UsageScan scan(Source only) throws Exception {
        phases.clear();
        data = new JsonArray();
        UsageScan scan = new UsageScan(roots(),()->false,update -> {
            phases.add(update.phase());
            if (update.batch()!=null) data = update.batch();
        });
        scan.run(only,Long.MAX_VALUE);
        return scan;
    }
    private int total(Source source) {
        int total = 0;
        for (var element : data) {
            var row = element.getAsJsonArray();
            if (row.get(0).getAsString().equals(source.name())) {
                for (int i=4;i<=7;i++) total+=row.get(i).getAsInt();
            }
        }
        return total;
    }

    @Test public void snapshotsAppendReplaceTruncateDeleteAndCorruption() throws Exception {
        String line = claude("private-id");
        Path a = file("profile/projects/p/main.jsonl",line+line);
        Path b = file("profile/projects/p/fork.jsonl",line);
        assertEquals(2,scan(null).parsed);
        assertEquals(List.of("find","read","save","batch","done"),phases);
        assertEquals(24,total(Source.Claude));
        var row = data.get(0).getAsJsonArray();
        assertEquals(5,row.get(5).getAsInt());
        assertEquals(3,row.get(7).getAsInt());
        assertEquals((30+120+15+.6)/1e6,row.get(8).getAsDouble(),1e-9);
        assertEquals(0,scan(null).parsed);
        assertEquals("cached",phases.get(1));
        Files.delete(b);
        Files.writeString(a,claude("second"),StandardOpenOption.APPEND);
        assertTrue(scan(null).bytesRead<line.length()*2);
        assertEquals(48,total(Source.Claude));
        Files.writeString(a,claude("other"));
        scan(null);
        // The rewritten log replaces its rows. The deleted fork keeps its copy of private-id.
        assertEquals(48,total(Source.Claude));
        Files.move(file("new",line+claude("x")),a,StandardCopyOption.REPLACE_EXISTING);
        scan(null);
        assertEquals(48,total(Source.Claude));
        Path db = roots().directory().resolve("usage-v3.db");
        String raw = new String(Files.readAllBytes(db),java.nio.charset.StandardCharsets.ISO_8859_1);
        for (String secret : List.of("private-id","sk-SECRET","/private/","main.jsonl")) assertFalse(raw.contains(secret));
        Files.writeString(db,"corrupted");
        assertEquals(1,scan(null).parsed);
        assertEquals(48,total(Source.Claude));
        // Claude Code deletes old transcripts. Their usage stays in the report.
        Files.delete(a);
        scan(null);
        assertEquals(48,total(Source.Claude));
    }

    @Test public void refreshesOldCostsEvenOnAppendAndKeepsDeletedTranscripts() throws Exception {
        Path log = file("profile/projects/p/main.jsonl", claude("first"));
        file("profile/projects/p/stable.jsonl", claude("stable"));
        Path deleted = file("profile/projects/p/old.jsonl", claude("deleted"));
        assertEquals(3, scan(null).parsed);
        Files.delete(deleted);
        Path db = roots().directory().resolve("usage-v3.db");
        try (var conn = DriverManager.getConnection("jdbc:sqlite:" + db); var sql = conn.createStatement()) {
            sql.execute("UPDATE files SET cursor=json_remove(cursor, '$.pricingVersion')");
            sql.execute("UPDATE contributions SET usd=1");
        }
        Files.writeString(log, claude("second"), StandardOpenOption.APPEND);
        assertEquals(2, scan(null).parsed);
        assertEquals(96, total(Source.Claude));
        // The missing log keeps its last known cost. All three available requests get repriced.
        assertEquals(1 + 3 * (30 + 120 + 15 + .6) / 1e6, data.get(0).getAsJsonArray().get(8).getAsDouble(), 1e-9);
        assertEquals(0, scan(null).parsed);
    }

    @Test public void cumulativeAndPartialLines() throws Exception {
        Path log = file("cx/sessions/rollout-1.jsonl","""
                {"type":"turn_context","payload":{"model":"gpt-5.4"}}
                """+codex(10)+codex(10)+codex(15));
        scan(null);
        assertEquals(24,total(Source.Codex));
        assertEquals(5,data.get(0).getAsJsonArray().get(6).getAsInt());
        String next = codex(17);
        Files.writeString(log,next.substring(0,40),StandardOpenOption.APPEND);
        scan(null);
        assertEquals(24,total(Source.Codex));
        assertEquals(0,scan(null).parsed);
        Files.writeString(log,next.substring(40),StandardOpenOption.APPEND);
        scan(null);
        assertEquals(26,total(Source.Codex));
        Files.writeString(log,codex(9),StandardOpenOption.APPEND);
        scan(null);
        assertEquals(44,total(Source.Codex));
    }

    @Test public void sourcesFailureAndTargetedRetry() throws Exception {
        // Without a Node executable the compressed session cannot be read.
        Path bad = file("ds/sessions/project/abc/session.v4.jsonl.zstd","bad");
        file("gm/tmp/a/chats/session-42.json","""
                {"messages":[{"timestamp":"%s","model":"gemini-4-carbon","tokens":{"input":8,"cached":2,"output":4,"thoughts":1,"total":13}}]}
                """.formatted(DATE));
        file("oc/storage/message/session/msg_1.json","""
                {"id":"abc","time":{"created":1770000000000},"role":"assistant","tokens":{"input":1,"output":2,"reasoning":3,"cache":{"read":4,"write":5}}}
                """);
        file("gm/antigravity/brain/test/.system_generated/logs/transcript.jsonl","""
                {"type":"PLANNER_RESPONSE","created_at":"%s","usage":{"input_tokens":10,"output_tokens":20}}
                """.formatted(DATE));
        scan(null);
        assertTrue(phases.contains("error"));
        assertEquals(13,total(Source.Gemini));
        assertEquals(15,total(Source.OpenCode));
        assertEquals(30,total(Source.Antigravity));
        String dsh = """
                {"type":"assistant/message","time":1770000000000,"data":{"message":{"id":"once","source":{"model":"deepseek/deepseek-v4-pro"}},"usage":{"inputTokens":10,"outputTokens":5,"cacheReadTokens":2,"cacheWriteTokens":3,"reasoningTokens":4}}}
                """;
        Files.delete(bad);
        file("ds/sessions/project/abc/session.v4.jsonl",dsh+dsh);
        assertEquals(1,scan(Source.DSH).parsed);
        assertEquals(24,total(Source.DSH));
        assertEquals(13,total(Source.Gemini));
        assertTrue(phases.contains("done"));
        assertNull(UsageCache.cost("unknown",new Tokens(1,2,3,4,5),0));
    }

    @Test public void pricesAndTokenGroupsAreDisjoint() {
        assertEquals(3.0,UsageCache.cost("claude-sonnet-4-6-20260101",new Tokens(1_000_000,0,0,0,0),1),1e-9);
        assertEquals(16+60,UsageCache.cost("gpt-6.3-astra",new Tokens(1_000_000,500_000,0,0,500_000),2),1e-9);
        assertEquals(.66,UsageCache.cost("deepseek-v4-pro",new Tokens(1_000_000,0,0,0,0),5),1e-9);
        assertEquals(1.32,UsageCache.cost("deepseek-v4-pro",new Tokens(1_000_000,0,0,0,0),8),1e-9);
        assertNull(UsageCache.cost("gpt-5.4",new Tokens(1,0,0,1,0),2));
    }

    @Test public void ignoresUnrelatedAndLinkedLogsAndCountsOnlyUserText() throws Exception {
        String turns = """
                {"type":"user","uuid":"user-id","timestamp":"%s","message":{"content":[{"type":"text","text":"sk-SECRET"}]}}
                {"type":"user","uuid":"tool-id","timestamp":"%s","message":{"content":[{"type":"tool_result"}]}}
                """.formatted(DATE,DATE);
        file("profile/projects/p/turns.jsonl",turns+turns+claude("id"));
        Path unrelated = file("cx/sessions/private.jsonl",codex(50));
        file("gm/tmp/other/private/session-a.jsonl",turns);
        if (!System.getProperty("os.name").startsWith("Windows"))
            Files.createSymbolicLink(unrelated.resolveSibling("rollout-link.jsonl"),unrelated);
        assertEquals(1,scan(null).parsed);
        int chats = 0;
        for (var row : data) chats += row.getAsJsonArray().get(9).getAsInt();
        assertEquals(1,chats);
        assertEquals(24,total(Source.Claude));
        assertEquals(0,total(Source.Codex));
    }

    @Test public void nativeDatabases() throws Exception {
        Class.forName("org.sqlite.JDBC");
        Path db = file("gm/antigravity-cli/conversations/native.db","");
        try (var conn = DriverManager.getConnection("jdbc:sqlite:"+db); var sql = conn.createStatement()) {
            sql.execute("CREATE TABLE gen_metadata(idx INTEGER,data BLOB)");
            sql.execute("INSERT INTO gen_metadata VALUES(1,x'0A16220A100518072802480350044A08220608808BD2BB06')");
        }
        Path steps = file("gm/antigravity/conversations/step-only.db","");
        try (var conn = DriverManager.getConnection("jdbc:sqlite:"+steps); var sql = conn.createStatement()) {
            sql.execute("CREATE TABLE steps(idx INTEGER,step_type INTEGER,metadata BLOB)");
            sql.execute("INSERT INTO steps VALUES(1,14,x'0A0608808BD2BB06'),(2,15,x'0A0608808BD2BB064A0410051807')");
        }
        Path oc = file("oc/opencode.db","");
        try (var conn = DriverManager.getConnection("jdbc:sqlite:"+oc); var sql = conn.createStatement()) {
            sql.execute("CREATE TABLE message(id TEXT,time_created INTEGER,data TEXT)");
            sql.execute("INSERT INTO message VALUES('m',1770000000000,'{\"role\":\"assistant\",\"tokens\":{\"input\":5}}')");
        }
        scan(null);
        assertEquals(5,total(Source.OpenCode));
        assertEquals(26,total(Source.Antigravity));
        assertFalse(Files.exists(Path.of(db+"-wal")));
    }

    @Test public void antigravityReadsUsageAfterLargeChatContent() throws Exception {
        Path db = file("gm/antigravity/conversations/large.db","");
        try (var conn = DriverManager.getConnection("jdbc:sqlite:"+db); var sql = conn.createStatement()) {
            sql.execute("CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY,data BLOB)");
            // Chat field 2 contains 9 MiB of content before the usage and timestamp.
            sql.execute("""
                    INSERT INTO gen_metadata VALUES
                      (1,x'0A16220A100518072802480350044A08220608808BD2BB06'),
                      (2,CAST(x'0A9B80C004128080C004' || zeroblob(9*1024*1024) ||
                         x'220A100518072802480350044A08220608808BD2BB06' AS BLOB))
                    """);
        }
        scan(Source.Antigravity);
        assertTrue(phases.contains("done"));
        assertEquals(28,total(Source.Antigravity));
        assertEquals(0,scan(Source.Antigravity).parsed);
    }

    @Test public void antigravityReadsSplitModelTagAndFallsBackToStepTime() throws Exception {
        Path db = file("gm/antigravity/conversations/split.db","");
        try (var conn = DriverManager.getConnection("jdbc:sqlite:"+db); var sql = conn.createStatement()) {
            sql.execute("CREATE TABLE steps(idx INTEGER,metadata BLOB)");
            sql.execute("INSERT INTO steps VALUES(4,x'0A0608808BD2BB06')");
            sql.execute("CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY,data BLOB)");
            // Field 19 straddles the 1 MiB boundary. Field 20 maps last_step_index to 3.
            sql.execute("""
                    INSERT INTO gen_metadata VALUES(1,CAST(x'0AA8804012F7FF3F' || zeroblob(1048567) ||
                      x'9A01076770742D352E34220A10051807280248035004A201140A0F6C6173745F737465705F696E646578120133' AS BLOB))
                    """);
        }
        scan(Source.Antigravity);
        assertTrue(phases.contains("done"));
        assertEquals(14,total(Source.Antigravity));
        assertEquals("gpt-5.4",data.get(0).getAsJsonArray().get(2).getAsString());
    }

    @Test public void openCodeSessionMessagesUseTypeNestedModelAndSessionDirectory() throws Exception {
        Path db = file("oc/opencode.db","");
        try (var conn = DriverManager.getConnection("jdbc:sqlite:"+db); var sql = conn.createStatement()) {
            sql.execute("CREATE TABLE session_v2(id TEXT PRIMARY KEY,directory TEXT)");
            sql.execute("INSERT INTO session_v2 VALUES('s','/work/sample')");
            sql.execute("CREATE TABLE session_message(id TEXT,session_id TEXT,type TEXT,time_created INTEGER,data TEXT)");
            sql.execute("""
                    INSERT INTO session_message VALUES
                    ('u','s','user',1770000000000,'{}'),
                    ('a','s','assistant',1770000000001,'{"model":{"id":"gpt-5.4"},"tokens":{"input":1,"output":2,"reasoning":3,"cache":{"read":4,"write":5}}}'),
                    ('i','s','idle',1770000000002,'{"tokens":{"input":200}}')
                    """);
        }
        scan(Source.OpenCode);
        assertTrue(phases.contains("done"));
        assertEquals(15,total(Source.OpenCode));
        int chats = 0;
        for (var element : data) {
            var row = element.getAsJsonArray();
            assertEquals("sample",row.get(3).getAsString());
            chats += row.get(9).getAsInt();
            if (row.get(4).getAsInt() > 0) {
                assertEquals("gpt-5.4",row.get(2).getAsString());
                assertEquals(9,row.get(6).getAsInt());
                assertEquals(3,row.get(7).getAsInt());
            }
        }
        assertEquals(1,chats);
        assertEquals(0,scan(Source.OpenCode).parsed);
    }

    @Test public void skipsBadRecordsButWaitsForAPartialLastLine() throws Exception {
        String noTime = claude("2").replace("\"timestamp\":\"" + DATE + "\",","");
        String future = claude("3").replace(DATE,"2099-01-01T00:00:00Z");
        String partial = claude("5");
        Path log = file("profile/projects/p/a.jsonl",claude("1") + "{\"type\":\"assistant\",\"broken\n[]\n{}{}\n"
                + noTime + future + claude("4") + partial.substring(0,40));
        assertEquals(5,scan(null).skipped);
        assertTrue(phases.contains("done"));
        assertEquals(48,total(Source.Claude));
        Files.writeString(log,partial.substring(40),StandardOpenOption.APPEND);
        scan(null);
        assertEquals(72,total(Source.Claude));
    }

    @Test public void unreadableDirectoryKeepsReadableLogsAndReportsThePartialRead() throws Exception {
        file("profile/projects/good/a.jsonl",claude("1"));
        Path locked = file("profile/projects/locked/b.jsonl",claude("2")).getParent();
        org.junit.Assume.assumeTrue(locked.toFile().setReadable(false));
        try {
            org.junit.Assume.assumeFalse(Files.isReadable(locked));
            scan(null);
            assertTrue(phases.contains("error"));
            assertEquals(24,total(Source.Claude));
        } finally {
            locked.toFile().setReadable(true);
        }
    }

    @Test public void claudeFiveCostsAgreeWithTurnFooter() {
        assertClaudeCost("claude-opus-4-7", 0.75, 0.8225);
        assertClaudeCost("claude-opus-5", 0.75, 0.8225);
        assertClaudeCost("claude-sonnet-5", 0.30, 0.329);
        for (String version : List.of("5-5", "5-6", "5.5", "5.6")) {
            assertClaudeCost("claude-opus-" + version, 0.60, 0.654);
            assertClaudeCost("claude-sonnet-" + version, 0.30, 0.327);
        }
        assertClaudeCost("claude-fable-5", 1.50, 1.645);
        assertClaudeCost("claude-fable-5-20261101", 1.50, 1.645);
        assertClaudeCost("claude-fable-5-1", 1.50, 1.630);
        assertClaudeCost("claude-fable-5.1", 1.50, 1.630);
        assertClaudeCost("claude-fable-5-2", 1.20, 1.304);
        assertClaudeCost("claude-fable-5.2", 1.20, 1.304);
        assertClaudeCost("claude-fable-5-2-fast", 2.40, 2.608);
        assertClaudeCost("claude-fable-5.2-fast", 2.40, 2.608);
    }

    @Test public void codexCostsAgreeWithTurnFooter() {
        assertCodexCost("gpt-6.3-astra", 1.208);
        assertCodexCost("gpt-6.2-astra", 1.208);
        assertCodexCost("gpt-6-astra", 1.52);
        assertCodexCost("gpt-6.2-sol", 0.302);
        assertCodexCost("gpt-6.1-sol", 0.302);
        assertCodexCost("gpt-6-sol", 0.304);
        assertCodexCost("gpt-6.1-terra", 0.151);
        assertCodexCost("gpt-6-luna", 0.0152);
        assertCodexCost("gpt-5.6-terra", 0.324);
        assertCodexCost("gpt-5.6-sol", 0.81);
        assertCodexCost("gpt-5.6-luna", 0.0324);
        assertCodexCost("gpt-5.5", 0.81);
        assertCodexCost("openai/gpt-5.5-2026-04-23", 0.81);
        assertCodexCost("gpt-5.5-pro", 5.40);
        assertCodexCost("gpt-5.2-pro", 4.20);
        assertCodexCost("gpt-5.4", 0.405);
        assertCodexCost("gpt-5.2", 0.3185);
    }

    private static void assertCodexCost(String id, double cost) {
        JsonObject usage = new JsonObject();
        usage.addProperty("input_tokens", 100_000);
        usage.addProperty("output_tokens", 10_000);
        usage.addProperty("cached_input_tokens", 20_000);
        assertEquals(id, cost, UsageCache.cost(model(id), new Tokens(100_000, 10_000, 20_000, 0, 0), 12), 1e-9);
        assertEquals(id, cost, UsageCostCalculator.calculateTurnCostUsd("codex", usage, id), 1e-9);
    }

    private static void assertClaudeCost(String id, double standardCost, double cachedCost) {
        JsonObject usage = new JsonObject();
        usage.addProperty("input_tokens", 100_000);
        usage.addProperty("output_tokens", 10_000);
        assertEquals(id, standardCost, UsageCache.cost(model(id), new Tokens(100_000, 10_000, 0, 0, 0), 12), 1e-9);
        assertEquals(id, standardCost, UsageCostCalculator.calculateTurnCostUsd("claude", usage, id), 1e-9);

        usage.addProperty("cache_read_input_tokens", 20_000);
        usage.addProperty("cache_creation_input_tokens", 10_000);
        Tokens tokens = new Tokens(100_000, 10_000, 20_000, 10_000, 0);
        assertEquals(id, cachedCost, UsageCache.cost(model(id + "[1m]"), tokens, 12), 1e-9);
        assertEquals(id, cachedCost, UsageCostCalculator.calculateTurnCostUsd("claude", usage, id + "[1m]"), 1e-9);
    }

    @Test public void codexLongRatesIncludeCacheButExcludeOutputFromThreshold() {
        String id = "gpt-6.3-astra";
        for (int n : new int[]{252_000, 252_001}) {
            JsonObject usage = new JsonObject();
            usage.addProperty("input_tokens", n);
            usage.addProperty("cached_input_tokens", 10_000);
            usage.addProperty("cache_creation_input_tokens", 10_000);
            usage.addProperty("output_tokens", 10_000);
            double expected = n == 252_000 ? 2.52 : 4.840016;
            assertEquals(expected, UsageCache.cost(id, new Tokens(n, 10_000, 10_000, 10_000, 0), 12), 1e-9);
            assertEquals(expected, UsageCostCalculator.calculateTurnCostUsd("codex", usage, id), 1e-9);
        }
    }

    @Test public void codexCacheReadAliasesDoNotChargeTwice() throws Exception {
        file("cx/sessions/rollout-1.jsonl", """
                {"type":"turn_context","payload":{"model":"gpt-6.3-astra"}}
                {"type":"event_msg","timestamp":"%1$s","payload":{"type":"token_count","info":{"last_token_usage":{"input_tokens":100000,"cache_read_input_tokens":20000,"cache_write_input_tokens":10000}}}}
                {"type":"event_msg","timestamp":"%1$s","payload":{"type":"token_count","info":{"last_token_usage":{"input_tokens":110000,"cache_read_input_tokens":20000,"cached_input_tokens":20000}}}}
                """.formatted(DATE));
        scan(Source.Codex);
        assertEquals(210_000, total(Source.Codex));
        assertEquals(.668 + .728, data.get(0).getAsJsonArray().get(8).getAsDouble(), 1e-9);
    }

    @Test public void codexUsesPerRequestTierAndResetsItAcrossTurns() throws Exception {
        Path log = file("cx/sessions/rollout-1.jsonl", """
                {"type":"turn_context","payload":{"model":"gpt-6.1-sol","service_tier":"fast"}}
                """);
        scan(Source.Codex);
        Files.writeString(log, """
                {"type":"event_msg","timestamp":"%1$s","payload":{"type":"token_count","info":{"total_token_usage":{"input_tokens":150000}}}}
                {"type":"event_msg","timestamp":"%1$s","payload":{"type":"token_count","info":{"total_token_usage":{"input_tokens":300000},"last_token_usage":{"input_tokens":150000,"serviceTier":"default"}}}}
                {"type":"turn_context","payload":{"model":"gpt-6.1-sol"}}
                {"type":"event_msg","timestamp":"%1$s","payload":{"type":"token_count","info":{"total_token_usage":{"input_tokens":450000}}}}
                """.formatted(DATE), StandardOpenOption.APPEND);
        scan(Source.Codex);
        assertEquals(450_000, total(Source.Codex));
        // Three short calls, only the first of which was served at Fast rates.
        assertEquals(.60 + .30 + .30, data.get(0).getAsJsonArray().get(8).getAsDouble(), 1e-9);
        JsonObject usage = new JsonObject();
        usage.addProperty("input_tokens", 150_000);
        usage.addProperty("service_tier", "fast");
        assertEquals(.60, UsageCostCalculator.calculateTurnCostUsd("codex", usage, "gpt-6.1-sol"), 1e-9);
    }

    @Test public void claudeReadsSpeedAndOneHourWritesPerRequest() throws Exception {
        file("profile/projects/p/main.jsonl", """
                {"type":"assistant","timestamp":"%1$s","message":{"id":"1","model":"claude-fable-5-2","usage":{"input_tokens":10000,"speed":"fast","cache_creation_input_tokens":20000,"cache_creation":{"ephemeral_1h_input_tokens":10000}}}}
                {"type":"assistant","timestamp":"%1$s","message":{"id":"2","model":"claude-fable-5-2","usage":{"input_tokens":10000}}}
                """.formatted(DATE));
        scan(Source.Claude);
        assertEquals(40_000, total(Source.Claude));
        assertEquals(.16 + .20 + .32 + .08, data.get(0).getAsJsonArray().get(8).getAsDouble(), 1e-9);
    }

    @Test public void claudeStandardFallbackKeepsModelLabel() throws Exception {
        String id = "claude-fable-5-2-fast";
        file("profile/projects/p/main.jsonl", """
                {"type":"assistant","timestamp":"%s","message":{"id":"1","model":"%s","usage":{"input_tokens":10000,"speed":"standard"}}}
                """.formatted(DATE, id));
        scan(Source.Claude);
        assertEquals(id, data.get(0).getAsJsonArray().get(2).getAsString());
        assertEquals(.08, data.get(0).getAsJsonArray().get(8).getAsDouble(), 1e-9);
    }

    @Test public void haikuUsesPromptLengthIncludingCache() {
        assertEquals(.015, UsageCache.cost("claude-haiku-5-5", new Tokens(100_000,10_000,0,0,0), 12), 1e-9);
        assertEquals(.07500005, UsageCache.cost("claude-haiku-5.5", new Tokens(100_000,10_000,1,0,0), 12), 1e-9);
    }

    @Test public void normalizesVendorAndEffortModelNames() {
        assertEquals("claude-sonnet-4-5-20250929",model("us.anthropic.claude-sonnet-4-5-20250929-v1:0"));
        assertEquals("claude-opus-4-5-20251101",model("arn:aws:bedrock:us-east-1:1:inference-profile/global.anthropic.claude-opus-4-5-20251101-v1:0"));
        assertEquals("claude-sonnet-4-5-20250929",model("claude-sonnet-4-5@20250929"));
        assertEquals("claude-opus-4-6",model("claude-opus-4-6[1m]"));
        assertEquals("claude-opus-5-5",model("claude-opus-5-5-medium"));
        assertEquals("gpt-5.4",model("gpt-5.4-xhigh"));
        assertEquals("claude-opus-5-fast",model("claude-opus-5-fast"));
        assertEquals("deepseek-v4-pro",model("deepseek/deepseek-v4-pro"));
        assertEquals("",model("sk-ant-api03-secret"));
        assertNotNull(UsageCache.cost(model("claude-opus-5-5-high"),new Tokens(1,1,0,0,0),3));
    }

    @Test public void codexUsesProvenanceModelAndExcludesCacheWritesFromInput() throws Exception {
        file("cx/sessions/rollout-2.jsonl","""
                {"type":"session_meta","timestamp":"%1$s","payload":{"id":"s","base_instructions":{"text":"x","provenance":{"model":"gpt-5.4"}}}}
                {"type":"event_msg","timestamp":"%1$s","payload":{"type":"token_count","info":{"total_token_usage":{"input_tokens":100,"cached_input_tokens":20,"cache_write_input_tokens":30,"output_tokens":9}}}}
                """.formatted(DATE));
        scan(null);
        var row = data.get(0).getAsJsonArray();
        assertEquals("gpt-5.4",row.get(2).getAsString());
        assertEquals(50,row.get(4).getAsInt());
        assertEquals(50,row.get(6).getAsInt());
        assertEquals(109,total(Source.Codex));
    }

    @Test public void sqliteUrlsKeepUncPathsAndEscapeUriCharacters() throws Exception {
        assertEquals("jdbc:sqlite:file:\\\\wsl.localhost\\Ubuntu\\home\\u\\opencode.db?mode=ro",
                NativeUsage.url("\\\\wsl.localhost\\Ubuntu\\home\\u\\opencode.db"));
        Path db = file("oc%41 #?\u4e2d/opencode.db","");
        try (var conn = DriverManager.getConnection("jdbc:sqlite:"+db); var sql = conn.createStatement()) {
            sql.execute("CREATE TABLE message(id TEXT,time_created INTEGER,data TEXT)");
            sql.execute("INSERT INTO message VALUES('m',1770000000000,'{\"role\":\"assistant\",\"tokens\":{\"input\":5}}')");
        }
        List<Entry> entries = new ArrayList<>();
        NativeUsage.read(db,Source.OpenCode,()->{},entries::add);
        assertEquals(5,entries.get(0).tokens().input());
    }

    @Test public void aNewerArtifactReplacesTheRowsOfOneThatStillExists() throws Exception {
        file("gm/antigravity/brain/conv/.system_generated/logs/transcript.jsonl","""
                {"type":"PLANNER_RESPONSE","created_at":"%s","usage":{"input_tokens":10,"output_tokens":20}}
                """.formatted(DATE));
        String dsh = """
                {"type":"assistant/message","time":1770000000000,"data":{"message":{"id":"%s"},"usage":{"inputTokens":10,"outputTokens":5,"cacheReadTokens":2,"cacheWriteTokens":3,"reasoningTokens":4}}}
                """;
        Path v4 = file("ds/sessions/project/abc/session.v4.jsonl",dsh.formatted("old"));
        scan(null);
        assertEquals(30,total(Source.Antigravity));
        assertEquals(24,total(Source.DSH));
        Path db = file("gm/antigravity/conversations/conv.db","");
        try (var conn = DriverManager.getConnection("jdbc:sqlite:"+db); var sql = conn.createStatement()) {
            sql.execute("CREATE TABLE gen_metadata(idx INTEGER,data BLOB)");
            sql.execute("INSERT INTO gen_metadata VALUES(1,x'0A16220A100518072802480350044A08220608808BD2BB06')");
        }
        Path v5 = file("ds/sessions/project/abc/session.v5.jsonl",dsh.formatted("new").replace("10,","20,"));
        Files.setLastModifiedTime(v5,java.nio.file.attribute.FileTime.fromMillis(Files.getLastModifiedTime(v4).toMillis()+1000));
        scan(null);
        assertEquals(14,total(Source.Antigravity));
        assertEquals(34,total(Source.DSH));
    }

    @Test public void anotherWindowDoesNotReadLogsOrWriteCache() throws Exception {
        file("profile/projects/p/log.jsonl",claude("1"));
        Files.createDirectories(roots().directory());
        try (var channel = java.nio.channels.FileChannel.open(roots().directory().resolve("lock"),
                StandardOpenOption.CREATE,StandardOpenOption.WRITE); var lock=channel.lock()) {
            assertEquals(0,scan(null).parsed);
            assertEquals(List.of("busy"),phases);
        }
        assertEquals(1,scan(null).parsed);
    }

    @Test public void compressedDshWhenNodeSupportsZstd() throws Exception {
        String node = System.getenv("USAGE_TEST_NODE");
        org.junit.Assume.assumeTrue(node!=null);
        Path path = file("ds/sessions/project/session/session.v4.jsonl.zstd","");
        Files.write(path,Base64.getDecoder().decode("KLUv/SBvtQIAUsURF4A1buRoI3XZSIJbFIAxNb0eCR1wVLHDQncbRbmvpkAdzJayk34CVP1+0Nu93ZHxnBDGlHsmxCfPAO5mGliRF+3i77kG/BYEADkBAvgupQh6AZ4="));
        new UsageScan(roots(),()->false,u->{ if (u.batch()!=null) data=u.batch(); },()->node)
                .run(Source.DSH,Long.MAX_VALUE);
        assertEquals(123,total(Source.DSH));
        assertEquals(0,scan(null).parsed);
    }

    @Test public void cancellationResumesAtCheckpoint() throws Exception {
        String block = "{\"type\":\"other\",\"content\":\""+"x".repeat(65536)+"\"}\n";
        file("profile/projects/p/a.jsonl",claude("1")+block.repeat(180)+claude("2"));
        UsageScan[] work = new UsageScan[1];
        work[0] = new UsageScan(roots(),()->work[0].bytesRead>9_000_000,ignored->{});
        assertThrows(CancellationException.class,()->work[0].run(null,Long.MAX_VALUE));
        assertTrue(scan(null).bytesRead<4_000_000);
        assertEquals(48,total(Source.Claude));
    }
}
