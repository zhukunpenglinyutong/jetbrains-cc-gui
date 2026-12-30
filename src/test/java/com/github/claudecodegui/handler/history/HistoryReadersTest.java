package com.github.claudecodegui.handler.history;

import com.github.claudecodegui.cli.CliToolId;
import com.github.claudecodegui.provider.claude.ClaudeHistoryReader;
import com.github.claudecodegui.provider.codex.CodexHistoryReader;
import com.github.claudecodegui.provider.dsh.DshHistoryReader;
import com.github.claudecodegui.provider.gemini.GeminiHistoryReader;
import com.github.claudecodegui.provider.grok.GrokHistoryReader;
import com.github.claudecodegui.provider.kimi.KimiHistoryReader;
import com.github.claudecodegui.provider.minimax.MiniMaxHistoryReader;
import com.github.claudecodegui.provider.omp.OmpHistoryReader;
import com.github.claudecodegui.provider.opencode.OpenCodeHistoryReader;
import com.github.claudecodegui.provider.pi.PiHistoryReader;
import com.github.claudecodegui.provider.zcode.ZcodeHistoryReader;
import com.github.claudecodegui.handler.core.HandlerContext;
import com.google.gson.JsonObject;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.junit.runners.Parameterized;

import java.util.ArrayList;
import java.util.List;
import java.util.function.BooleanSupplier;
import java.util.function.Consumer;
import java.util.function.Predicate;

import static org.junit.Assert.*;

@RunWith(Parameterized.class)
public class HistoryReadersTest {
    @Parameterized.Parameters(name = "{0}")
    public static List<String> sources() {
        List<String> ids = new ArrayList<>(List.of("claude"));
        for (CliToolId tool : CliToolId.values()) ids.add(tool.getId());
        return ids;
    }

    @Parameterized.Parameter public String id;

    @Test public void listingAndExportUseTheRequestedReader() throws Exception {
        var context = new HandlerContext(null, null, null, null, null);
        var load = new HistoryLoadService(context, null, fixtures);
        var export = new HistoryExportService(context, fixtures);
        assertEquals(id, load.listSessions(id, "/project", null));
        assertEquals(id, export.loadMessagesForExport(id, "session", "/project")
                .getAsJsonArray().get(0).getAsJsonObject().get("reader").getAsString());
    }

    private static List<JsonObject> messages(String reader) {
        JsonObject row = new JsonObject();
        row.addProperty("reader", reader);
        return List.of(row);
    }

    private final HistoryReaders fixtures = new HistoryReaders() {
        @Override ClaudeHistoryReader claude() {
            return new ClaudeHistoryReader() {
                @Override public String getProjectDataAsJson(String cwd, Predicate<String> match) { return "claude"; }
                @Override public String getSessionMessagesAsJson(String cwd, String session) { return messages("claude").toString(); }
            };
        }
        @Override CodexHistoryReader codex() {
            return new CodexHistoryReader() {
                @Override public String getSessionsForProjectAsJson(String cwd, Predicate<String> match) { return "codex"; }
                @Override public void forEachExportMessage(String session, Consumer<JsonObject> consumer) {
                    assertEquals("session", session);
                    JsonObject row = messages("codex").get(0);
                    row.addProperty("type", "event_msg");
                    JsonObject payload = new JsonObject();
                    payload.addProperty("type", "user_message");
                    payload.addProperty("message", "Export fixture");
                    row.add("payload", payload);
                    consumer.accept(row);
                }
            };
        }
        @Override DshHistoryReader dsh() {
            return new DshHistoryReader() {
                @Override public String getSessionsForProjectAsJson(String cwd) { return "dsh"; }
                @Override public List<JsonObject> getSessionMessages(String session, String cwd, BooleanSupplier cancel) { return messages("dsh"); }
            };
        }
        @Override GeminiHistoryReader gemini() {
            return new GeminiHistoryReader() {
                @Override public String getSessionsForProjectAsJson(String cwd) { return "gemini"; }
                @Override public List<JsonObject> getSessionMessages(String session, String cwd) { return messages("gemini"); }
            };
        }
        @Override GrokHistoryReader grok() {
            return new GrokHistoryReader() {
                @Override public String getSessionsForProjectAsJson(String cwd) { return "grok"; }
                @Override public List<JsonObject> getSessionMessages(String session, String cwd) { return messages("grok"); }
            };
        }
        @Override KimiHistoryReader kimi() {
            return new KimiHistoryReader() {
                @Override public String getSessionsForProjectAsJson(String cwd) { return "kimi"; }
                @Override public List<JsonObject> getSessionMessages(String session, String cwd) { return messages("kimi"); }
            };
        }
        @Override MiniMaxHistoryReader minimax() {
            return new MiniMaxHistoryReader() {
                @Override public String getSessionsForProjectAsJson(String cwd) { return "minimax"; }
                @Override public List<JsonObject> getSessionMessages(String session, String cwd) { return messages("minimax"); }
            };
        }
        @Override OmpHistoryReader omp() {
            return new OmpHistoryReader() {
                @Override public String getSessionsForProjectAsJson(String cwd) { return "omp"; }
                @Override public List<JsonObject> getSessionMessages(String session, String cwd) { return messages("omp"); }
            };
        }
        @Override OpenCodeHistoryReader opencode() {
            return new OpenCodeHistoryReader() {
                @Override public String getSessionsForProjectAsJson(String cwd) { return "opencode"; }
                @Override public List<JsonObject> getSessionMessages(String session, String cwd) { return messages("opencode"); }
            };
        }
        @Override PiHistoryReader pi() {
            return new PiHistoryReader() {
                @Override public String getSessionsForProjectAsJson(String cwd) { return "pi"; }
                @Override public List<JsonObject> getSessionMessages(String session, String cwd) { return messages("pi"); }
            };
        }
        @Override ZcodeHistoryReader zcode() {
            return new ZcodeHistoryReader() {
                @Override public String getSessionsForProjectAsJson(String cwd) { return "zcode"; }
                @Override public List<JsonObject> getSessionMessages(String session, String cwd) { return messages("zcode"); }
            };
        }
    };
}
