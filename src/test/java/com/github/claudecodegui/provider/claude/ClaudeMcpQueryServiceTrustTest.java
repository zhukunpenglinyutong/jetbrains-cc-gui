package com.github.claudecodegui.provider.claude;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import org.junit.Test;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

public class ClaudeMcpQueryServiceTrustTest {

    @Test
    public void statusQueriesCarryTheProjectTrustForTheirWorkingDirectory() {
        JsonObject trusted = ClaudeMcpQueryService.buildStatusInput("/work", true, new JsonArray());
        assertTrue(trusted.get("projectTrusted").getAsBoolean());
        assertEquals("/work", trusted.get("cwd").getAsString());

        assertFalse(ClaudeMcpQueryService.buildStatusInput("/elsewhere", false, new JsonArray())
                .get("projectTrusted").getAsBoolean());
    }

    @Test
    public void toolQueriesCarryTheProjectTrustForTheirWorkingDirectory() {
        JsonObject trusted = ClaudeMcpQueryService.buildToolsInput("server", "/work", true, new JsonArray());
        assertTrue(trusted.get("projectTrusted").getAsBoolean());
        assertEquals("server", trusted.get("serverId").getAsString());

        assertFalse(ClaudeMcpQueryService.buildToolsInput("server", "/work", false, new JsonArray())
                .get("projectTrusted").getAsBoolean());
    }

    @Test
    public void queriesCarryTheStatusesOfRunningSessions() {
        JsonArray statuses = ClaudeMcpQueryService.readSessionStatuses(JsonParser.parseString(
                "{\"result\":{\"statuses\":[{\"name\":\"docs\",\"status\":\"connected\"}]}}").getAsJsonObject());
        assertEquals(1, statuses.size());

        assertEquals(statuses, ClaudeMcpQueryService.buildStatusInput("/work", true, statuses).get("sessionStatuses"));
        assertEquals(statuses,
                ClaudeMcpQueryService.buildToolsInput("docs", "/work", true, statuses).get("sessionStatuses"));
    }

    @Test
    public void anUnexpectedDaemonAnswerMeansNoSessionStatuses() {
        for (String response : new String[]{"{}", "{\"result\":null}", "{\"result\":{\"statuses\":\"docs\"}}"}) {
            assertTrue(ClaudeMcpQueryService.readSessionStatuses(
                    JsonParser.parseString(response).getAsJsonObject()).isEmpty());
        }
    }
}
