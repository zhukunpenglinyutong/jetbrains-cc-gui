package com.github.claudecodegui.provider.devin;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import org.junit.Test;

import java.io.ByteArrayOutputStream;
import java.io.StringReader;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.TimeUnit;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

public class DevinPlanUsageServiceTest {
    private static final String PROMPT = "Ask Devin to build features, fix bugs, or work on your code";
    private static final String SUGGESTION = "/usage        Show session usage of credits / ACUs";

    private static StringReader chunks(String terminal) {
        return new StringReader(terminal) {
            @Override
            public int read(char[] chars, int off, int len) throws java.io.IOException {
                return super.read(chars, off, Math.min(len, 3));
            }
        };
    }

    @Test
    public void waitsForTheRefreshedPanelAndDoesNotExposeTheStartupBanner() throws Exception {
        String terminal = "\033[6n\033]0;private info\007Max \u00b7 98% remaining\r\n" + PROMPT
                + "\033[2C" + SUGGESTION + "\033[K\r\nFetching account usage...\r\n" + PROMPT
                + "\033[4A\r Usage\r\n Weekly  \u25a0\u25a0  \033[1m5% used\033[0m \u00b7 resets in 5d 1h\r\n"
                + "No usage yet in this session.";
        ByteArrayOutputStream input = new ByteArrayOutputStream();
        JsonObject result = DevinPlanUsageService.readUsage(chunks(terminal), input);
        assertEquals("\033[1;1R/usage\r", input.toString(StandardCharsets.UTF_8));
        assertEquals("ok", result.get("status").getAsString());
        assertFalse(result.toString().contains("private"));
        JsonObject week = result.getAsJsonArray("windows").get(0).getAsJsonObject();
        assertEquals("7d", week.get("id").getAsString());
        assertEquals(5, week.get("usedPct").getAsInt());
        assertEquals(TimeUnit.HOURS.toMillis(121), week.get("resetsAt").getAsLong() - result.get("fetchedAt").getAsLong());
    }

    @Test
    public void cliTimeoutUsesOnlyAnExplicitRemainingBannerWithoutInventingAPeriod() throws Exception {
        for (boolean withBanner : new boolean[]{true, false}) {
            String terminal = PROMPT + SUGGESTION + (withBanner ? "Max \u00b7 94% remaining (resets in 5d 1h)\r\n" : "")
                    + "Timed out fetching account usage.\r\nNo usage yet in this session.";
            JsonObject result = DevinPlanUsageService.readUsage(chunks(terminal), new ByteArrayOutputStream());
            if (withBanner) {
                assertTrue(result.get("stale").getAsBoolean());
                JsonObject account = result.getAsJsonArray("windows").get(0).getAsJsonObject();
                assertEquals("account", account.get("id").getAsString());
                assertEquals(6, account.get("usedPct").getAsInt());
            } else {
                assertEquals("timeout", result.get("reasonCode").getAsString());
                assertFalse(result.has("windows"));
            }
        }
    }

    @Test
    public void neverSubmitsUnrecognizedSlashCommandsOrInteractsWithLoginPrompts() throws Exception {
        for (String screen : new String[]{"Please log in", PROMPT + "\n/usage  Custom prompt\n", PROMPT + "\n/usage"}) {
            ByteArrayOutputStream input = new ByteArrayOutputStream();
            JsonObject result = DevinPlanUsageService.readUsage(new StringReader(screen), input);
            assertFalse(input.toString(StandardCharsets.UTF_8).contains("\r"));
            assertEquals("unavailable", result.get("status").getAsString());
        }
    }

    @Test
    public void handlesBothWindowsWithoutInferringMissingQuotaFromSessionTokens() {
        long now = 123456789L;
        JsonObject result = DevinPlanUsageService.parseWindows(
                "Daily  100% used - resets in 3h 4m\nWeekly 0% used\nSession 50% used", now);
        JsonArray windows = result.getAsJsonArray("windows");
        assertEquals(2, windows.size());
        JsonObject day = windows.get(0).getAsJsonObject();
        assertEquals("1d", day.get("id").getAsString());
        assertEquals(100, day.get("usedPct").getAsInt());
        assertEquals(now + TimeUnit.MINUTES.toMillis(184), day.get("resetsAt").getAsLong());
        assertEquals(0, windows.get(1).getAsJsonObject().get("usedPct").getAsInt());
        assertFalse(windows.get(1).getAsJsonObject().has("resetsAt"));
        assertEquals("unavailable", DevinPlanUsageService.parseWindows(
                "Context: 87% used\nWeekly 101% used\nDaily -1% used\nNo usage yet in this session", now).get("status").getAsString());
    }
}
