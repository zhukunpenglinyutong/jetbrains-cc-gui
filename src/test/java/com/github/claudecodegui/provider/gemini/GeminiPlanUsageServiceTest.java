package com.github.claudecodegui.provider.gemini;

import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import org.junit.Test;

import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.atomic.AtomicReference;
import java.util.stream.StreamSupport;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

/** Verifies the account-wide quota contract and shared request lifetime. */
public class GeminiPlanUsageServiceTest {

    private static final String OUTPUT = """
            {
              "status": "SUCCESS", "conversation_id": "", "num_turns": 0,
              "usage": {"input_tokens": 0, "output_tokens": 0},
              "command": {"name": "usage", "data": {"groups": [
                {"name": "Localized third-party group", "buckets": [
                  {"id": "3p-weekly", "remaining_fraction": 0.25, "reset_time": "2026-10-27T23:16:37Z"},
                  {"id": "3p-5h", "remaining_fraction": 0, "reset_time": "2026-10-21T04:16:37Z"}
                ]},
                {"buckets": [
                  {"id": "gemini-argon-wtu-weekly", "remaining_fraction": 0.8, "reset_time": "2026-10-27T18:00:00Z"},
                  {"id": "gemini-weekly", "remaining_fraction": 0.75, "reset_time": "2026-10-27T15:13:36Z"},
                  {"id": "gemini-5h", "remaining_fraction": 1, "reset_time": "2026-10-21T04:16:37Z"},
                  {"id": "future-bucket", "remaining_fraction": 0.5},
                  {"id": "gemini-5h", "remaining_fraction": 0}
                ]}
              ]}}
            }
            """;

    /** Uses stable IDs and the published billing order rather than group display names. */
    @Test
    public void readsAllRecognizedBucketsInOrderRegardlessOfGroupNames() {
        JsonObject snapshot = GeminiPlanUsageService.parseBridgePayload(parse(OUTPUT), 3000);
        assertEquals("ok", snapshot.get("status").getAsString());
        assertEquals(3000, snapshot.get("fetchedAt").getAsLong());
        List<JsonObject> windows = windows(snapshot);
        assertEquals(List.of("gemini-5h", "gemini-weekly", "gemini-argon-wtu-weekly", "3p-5h", "3p-weekly"),
                windows.stream().map(row -> row.get("id").getAsString()).toList());
        assertEquals(List.of(100.0, 75.0, 80.0, 0.0, 25.0),
                windows.stream().map(row -> row.get("remainingPercent").getAsDouble()).toList());
        assertEquals(Instant.parse("2026-10-27T18:00:00Z").toEpochMilli(), windows.get(2).get("resetsAt").getAsLong());
        assertEquals(Instant.parse("2026-10-27T23:16:37Z").toEpochMilli(), windows.get(4).get("resetsAt").getAsLong());
    }

    /** Missing or malformed native values do not become invented quota windows. */
    @Test
    public void weeklyOnlyAccountDoesNotInventOtherBucketsOrResetTimes() {
        JsonObject snapshot = GeminiPlanUsageService.parseBridgePayload(parse("""
                {"status":"SUCCESS","command":{"name":"usage","data":{"groups":[{"buckets":[
                  {"id":"3p-weekly","remaining_fraction":0.42,"reset_time":"unknown"},
                  {"id":"gemini-weekly"}, {"id":"3p-5h","remaining_fraction":null},
                  {"id":"gemini-5h","remaining_fraction":"0.5"}, {"id":"gemini-argon-wtu-weekly","remaining_fraction":1e400},
                  {"id":"gemini-weekly","remaining_fraction":-0.01}, {"id":"3p-5h","remaining_fraction":1.01}
                ]}]}}}
                """), 3000);
        List<JsonObject> windows = windows(snapshot);
        assertEquals(1, windows.size());
        assertEquals("3p-weekly", windows.get(0).get("id").getAsString());
        assertEquals(42, windows.get(0).get("remainingPercent").getAsDouble(), 0.001);
        assertFalse(windows.get(0).has("resetsAt"));
    }

    /** An unused window reports the Unix epoch as its reset; only a future reset is shown. */
    @Test
    public void dropsResetTimesThatAreNotAfterTheFetch() {
        long fetchedAt = Instant.parse("2026-10-21T04:16:37Z").toEpochMilli();
        JsonObject snapshot = GeminiPlanUsageService.parseBridgePayload(parse("""
                {"status":"SUCCESS","command":{"name":"usage","data":{"groups":[{"buckets":[
                  {"id":"3p-5h","remaining_fraction":1,"reset_time":"1970-01-01T00:00:00Z"},
                  {"id":"3p-weekly","remaining_fraction":0.5,"reset_time":"2026-10-21T04:16:37Z"},
                  {"id":"gemini-5h","remaining_fraction":0.9,"reset_time":"2026-10-21T04:16:38Z"}
                ]}]}}}
                """), fetchedAt);
        List<JsonObject> windows = windows(snapshot);
        assertEquals(List.of("gemini-5h", "3p-5h", "3p-weekly"),
                windows.stream().map(row -> row.get("id").getAsString()).toList());
        assertEquals(fetchedAt + 1000, windows.get(0).get("resetsAt").getAsLong());
        assertFalse(windows.get(1).has("resetsAt"));
        assertFalse(windows.get(2).has("resetsAt"));
        assertEquals(100, windows.get(1).get("remainingPercent").getAsDouble(), 0.001);
    }

    /** Keeps execution failure distinct from a successful query with no known quota. */
    @Test
    public void distinguishesBrokenRepliesFromEmptyQuota() {
        for (String output : List.of(
                OUTPUT.replace("SUCCESS", "ERROR"),
                OUTPUT.replace("\"name\": \"usage\"", "\"name\": \"some-other-command\""),
                "{\"status\":\"SUCCESS\",\"response\":\"100% available\"}",
                "{\"status\":\"unavailable\",\"reasonCode\":\"cli_outdated\"}")) {
            JsonObject snapshot = GeminiPlanUsageService.parseBridgePayload(parse(output), 3000);
            assertEquals("query_failed", snapshot.get("reasonCode").getAsString());
            assertFalse(snapshot.has("windows"));
        }
        JsonObject empty = GeminiPlanUsageService.parseBridgePayload(
                parse("{\"status\":\"SUCCESS\",\"command\":{\"name\":\"usage\",\"data\":{\"groups\":[]}}}"), 3000);
        assertEquals("no_quota", empty.get("reasonCode").getAsString());
    }

    /** A legacy CLI that accidentally ran a model turn should not repeat that turn on the next hover. */
    @Test
    public void suppressesRepeatedLegacyTurnsAfterAMisleadingVersion() {
        AtomicLong clock = new AtomicLong(3000);
        AtomicInteger calls = new AtomicInteger();
        var reader = new GeminiPlanUsageService.QuotaReader(() -> "node", node -> calls.incrementAndGet() == 1
                ? parse("{\"status\":\"unavailable\",\"reasonCode\":\"cli_outdated\",\"minimumVersion\":\"1.5.22\",\"legacyModelTurn\":true}")
                : parse(OUTPUT), clock::get, Runnable::run);
        JsonObject legacy = reader.fetch().join();
        assertEquals("cli_outdated", legacy.get("reasonCode").getAsString());
        assertFalse(legacy.has("legacyModelTurn"));
        clock.addAndGet(GeminiPlanUsageService.UNSUPPORTED_TTL_MS - 1);
        assertEquals(legacy, reader.fetch().join());
        assertEquals(legacy, reader.fetch(true).join());
        assertEquals(1, calls.get());
        clock.incrementAndGet();
        assertEquals("ok", reader.fetch().join().get("status").getAsString());
        assertEquals(2, calls.get());
    }

    /** Cached results retain their original timestamp and never mask a failed refresh. */
    @Test
    public void cachesTheActualFetchTimeAndDoesNotCarryStaleQuotaAcrossFailure() {
        assertEquals(120_000L, GeminiPlanUsageService.CACHE_TTL_MS);
        AtomicLong clock = new AtomicLong(3000);
        AtomicInteger calls = new AtomicInteger();
        var reader = new GeminiPlanUsageService.QuotaReader(() -> "node", node ->{
            if (calls.incrementAndGet() == 1) {
                clock.addAndGet(8000);
                return parse(OUTPUT);
            }
            throw new TimeoutException();
        }, clock::get, Runnable::run);
        JsonObject first = reader.fetch().join();
        assertEquals(11000, first.get("fetchedAt").getAsLong());
        first.remove("windows");
        clock.addAndGet(GeminiPlanUsageService.CACHE_TTL_MS - 1);
        assertEquals(5, windows(reader.fetch().join()).size());
        assertEquals(1, calls.get());
        clock.incrementAndGet();
        JsonObject failed = reader.fetch().join();
        assertEquals("timeout", failed.get("reasonCode").getAsString());
        assertFalse(failed.has("windows"));
        assertEquals(2, calls.get());
        assertEquals(failed, reader.fetch().join());
        assertEquals(2, calls.get());
    }

    /** A cache hit after a quota reset would display a previous window's balance. */
    @Test
    public void expiresTheSnapshotAtTheFirstResetWithoutSchedulingAnotherRead() {
        long reset = Instant.parse("2026-10-21T04:16:37Z").toEpochMilli();
        AtomicLong clock = new AtomicLong(reset - 10_000L);
        AtomicInteger calls = new AtomicInteger();
        var reader = new GeminiPlanUsageService.QuotaReader(() -> "node", node -> {
            calls.incrementAndGet();
            return parse(OUTPUT);
        }, clock::get, Runnable::run);
        reader.fetch().join();
        clock.set(reset - 1);
        reader.fetch().join();
        assertEquals(1, calls.get());
        clock.set(reset);
        reader.fetch().join();
        assertEquals(2, calls.get());
    }

    /** Only an actual failed probe advances backoff, and a success resets it. */
    @Test
    public void backsOffTransientFailuresAtTheSharedReaderAndResetsAfterSuccess() {
        AtomicLong clock = new AtomicLong();
        AtomicInteger calls = new AtomicInteger();
        var reader = new GeminiPlanUsageService.QuotaReader(() -> "node", node -> switch (calls.incrementAndGet()) {
            case 1 -> throw new TimeoutException();
            case 2 -> throw new IllegalStateException();
            case 3 -> parse("{\"status\":\"unavailable\",\"reasonCode\":\"timeout\"}");
            case 6, 8 -> parse(OUTPUT);
            default -> parse("{\"status\":\"unavailable\",\"reasonCode\":\"query_failed\"}");
        }, clock::get, Runnable::run);
        int attempts = 0;
        for (long minutes : List.of(5, 15, 30, 60, 60, 2, 5)) {
            JsonObject snapshot = reader.fetch().join();
            attempts++;
            assertEquals(attempts == 6 ? "ok" : "unavailable", snapshot.get("status").getAsString());
            clock.addAndGet(minutes * 60_000L - 1);
            assertEquals(snapshot, reader.fetch().join());
            assertEquals(attempts, calls.get());
            clock.incrementAndGet();
        }
        assertEquals("ok", reader.fetch().join().get("status").getAsString());
        assertEquals(8, calls.get());
    }

    /** A failed login must not trigger another automatic CLI probe, even after a long idle period. */
    @Test
    public void pausesAfterAuthenticationFailureOnlyForTheAffectedRuntime() {
        AtomicReference<String> runtime = new AtomicReference<>("native");
        AtomicLong clock = new AtomicLong();
        AtomicInteger calls = new AtomicInteger();
        var reader = new GeminiPlanUsageService.QuotaReader(runtime::get, node -> calls.incrementAndGet() == 1
                ? parse("{\"status\":\"unavailable\",\"reasonCode\":\"auth_required\",\"error\":\"private\"}")
                : parse(OUTPUT), clock::get, Runnable::run);
        JsonObject failure = reader.fetch().join();
        assertEquals(parse("{\"status\":\"unavailable\",\"reasonCode\":\"auth_required\"}"), failure);
        clock.addAndGet(30L * 24 * 60 * 60_000);
        assertEquals(failure, reader.fetch().join());
        assertEquals(1, calls.get());
        runtime.set("wsl");
        assertEquals("ok", reader.fetch().join().get("status").getAsString());
        assertEquals(2, calls.get());
    }

    /** A manual retry can bypass a failure, and other consumers join it instead of receiving the old error. */
    @Test
    public void sharesManualRetriesAndReusesTheRecoveredSnapshot() {
        for (String reason : List.of("auth_required", "query_failed", "timeout", "cli_missing", "cli_outdated", "no_quota")) {
            List<Runnable> tasks = new ArrayList<>();
            AtomicInteger calls = new AtomicInteger();
            var reader = new GeminiPlanUsageService.QuotaReader(() -> "node", node -> calls.incrementAndGet() == 1
                    ? parse("{\"status\":\"unavailable\",\"reasonCode\":\"" + reason + "\",\"minimumVersion\":\"1.5.22\"}")
                    : parse(OUTPUT), () -> 3000, tasks::add);
            var first = reader.fetch();
            tasks.get(0).run();
            assertEquals(reason, first.join().get("reasonCode").getAsString());
            assertEquals(first.join(), reader.fetch().getNow(null));

            var retry = reader.fetch(true);
            var simultaneousRetry = reader.fetch(true);
            var automatic = reader.fetch();
            assertEquals(2, tasks.size());
            tasks.get(1).run();
            assertEquals("ok", retry.join().get("status").getAsString());
            assertEquals(retry.join(), simultaneousRetry.join());
            assertEquals(retry.join(), automatic.join());
            assertEquals(retry.join(), reader.fetch(true).getNow(null));
            assertEquals(2, tasks.size());
        }
    }

    /** Additional requests share the in-flight probe without occupying other worker threads. */
    @Test
    public void sharesOneCliProbeAcrossConcurrentRequests() {
        List<Runnable> tasks = new ArrayList<>();
        var reader = new GeminiPlanUsageService.QuotaReader(() -> "node", node ->parse(OUTPUT), () -> 3000, tasks::add);
        var first = reader.fetch();
        var second = reader.fetch();
        assertFalse(first.isDone());
        assertFalse(second.isDone());
        assertEquals(1, tasks.size());
        tasks.get(0).run();
        assertEquals(first.join(), second.join());
        first.join().remove("windows");
        assertTrue(second.join().has("windows"));
    }

    /** A native probe cannot replace a WSL snapshot after the configured runtime changes. */
    @Test
    public void dropsResultsAndCacheFromTheOldRuntime() {
        AtomicReference<String> runtime = new AtomicReference<>("native-node");
        List<Runnable> tasks = new ArrayList<>();
        var reader = new GeminiPlanUsageService.QuotaReader(runtime::get,
                node -> parse("native-node".equals(node) ? OUTPUT : OUTPUT.replace("0.25", "0.15")), () -> 3000, tasks::add);
        var nativeReply = reader.fetch();
        runtime.set("wsl-node");
        var wslReply = reader.fetch();
        assertEquals(2, tasks.size());
        tasks.get(1).run();
        assertEquals(15.0, windows(wslReply.join()).get(4).get("remainingPercent").getAsDouble(), 0.001);
        tasks.get(0).run();
        assertEquals("query_failed", nativeReply.join().get("reasonCode").getAsString());
        assertEquals(wslReply.join(), reader.fetch().join());
        runtime.set("new-native-node");
        assertFalse(reader.fetch().isDone());
        assertEquals(3, tasks.size());
    }

    private static JsonObject parse(String json) {
        return JsonParser.parseString(json).getAsJsonObject();
    }

    private static List<JsonObject> windows(JsonObject snapshot) {
        return StreamSupport.stream(snapshot.getAsJsonArray("windows").spliterator(), false)
                .map(element -> element.getAsJsonObject()).toList();
    }
}
