package com.github.claudecodegui.handler;

import com.github.claudecodegui.handler.core.HandlerContext;
import com.google.gson.JsonObject;
import org.junit.Test;

import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.CompletableFuture;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;

/** Verifies the quota callback contract shared by the Codex menu and input bar. */
public class CodexSubscriptionQuotaHandlerTest {
    private final List<String> scripts = new ArrayList<>();
    private final CompletableFuture<JsonObject> quota = new CompletableFuture<>();
    private int page;

    private final HandlerContext context = new HandlerContext(null, null, null, null, new HandlerContext.JsCallback() {
        /** Rejects replies that bypass page binding. */
        @Override
        public void callJavaScript(String functionName, String... args) {
            throw new AssertionError("Quota replies must stay on the originating page");
        }

        /** Keeps test strings unchanged. */
        @Override
        public String escapeJs(String str) {
            return str;
        }

        /** Captures the test page identity. */
        @Override
        public HandlerContext.JsSender captureJavaScriptExecutor() {
            int origin = CodexSubscriptionQuotaHandlerTest.this.page;
            return script -> origin == CodexSubscriptionQuotaHandlerTest.this.page
                    && CodexSubscriptionQuotaHandlerTest.this.scripts.add(script);
        }
    });
    private final CodexSubscriptionQuotaHandler handler = new CodexSubscriptionQuotaHandler(this.context, () -> this.quota);

    /** The poll ID comes back verbatim; a request without one stays untagged. */
    @Test
    public void echoesThePollIdAndKeepsRequestsWithoutOneUntagged() {
        this.handler.handleGetCodexSubscriptionQuota("");
        this.handler.handleGetCodexSubscriptionQuota("42");
        this.quota.complete(new JsonObject());

        assertEquals(2, this.scripts.size());
        assertTrue(this.scripts.contains("window.updateCodexSubscriptionQuota?.(\"{}\");"));
        assertTrue(this.scripts.contains("window.updateCodexSubscriptionQuota?.(\"{}\", \"42\");"));
    }

    /** The new page cannot receive a quota reply requested by the old page. */
    @Test
    public void dropsAReplyAfterPageReplacement() {
        this.handler.handleGetCodexSubscriptionQuota("42");
        this.page++;
        this.quota.complete(new JsonObject());

        assertTrue(this.scripts.isEmpty());
    }
}
