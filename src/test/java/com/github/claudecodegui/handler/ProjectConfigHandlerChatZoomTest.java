package com.github.claudecodegui.handler;

import com.github.claudecodegui.handler.core.HandlerContext;
import com.github.claudecodegui.settings.CodemossSettingsService;
import com.google.gson.JsonObject;
import com.google.gson.JsonParseException;
import org.junit.Test;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.CompletableFuture;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.fail;

/** Verifies conversation zoom persistence and page zoom resets without starting JCEF. */
public class ProjectConfigHandlerChatZoomTest {

    @Test
    public void handlerDoesNotLinkAgainstDevToolsClientMissingFromIdea233() throws IOException {
        // A direct getter call embeds its return type even when guarded by a LinkageError catch.
        try (var stream = ProjectConfigHandler.class.getResourceAsStream("ProjectConfigHandler.class")) {
            String bytecode = new String(stream.readAllBytes(), StandardCharsets.ISO_8859_1);
            assertFalse(bytecode.contains("org/cef/browser/CefDevToolsClient"));
        }
    }

    interface Browser {
        Client getDevToolsClient();
    }

    interface Client {
        CompletableFuture<String> executeDevToolsMethod(String method, String parameters);
    }

    @Test
    public void pinchResetToleratesMissingGetterAndUnavailableClient() {
        ProjectConfigHandler.resetPinchZoom(Object.class, new Object());
        ProjectConfigHandler.resetPinchZoom(Browser.class, () -> null);
    }

    @Test(timeout = 5000)
    public void pinchResetOnlyRestoresTheVisualViewportAndDoesNotWaitForChromium() {
        List<String> commands = new ArrayList<>();
        CompletableFuture<String> pending = new CompletableFuture<>();
        ProjectConfigHandler.resetPinchZoom(Browser.class, () -> (method, parameters) -> {
            commands.add(method + parameters);
            return pending;
        });
        assertEquals(List.of("Emulation.setPageScaleFactor{\"pageScaleFactor\":1}"), commands);
        assertFalse(pending.isDone());
        pending.complete("{}");
    }

    /** Echoes the save identity so equal zoom values from different selections remain distinguishable. */
    @Test
    public void shouldAcknowledgeTheExactZoomSelection() throws Exception {
        RecordingSettings settings = new RecordingSettings();
        ProjectConfigHandler handler = new ProjectConfigHandler(new HandlerContext(null, null, null, settings, null));

        JsonObject response = handler.setChatZoomAndCreateResponse(
                "{\"chatZoom\":1.2,\"chatZoomRequestId\":\"gesture-7\"}");
        assertEquals(1.2, settings.zoom, 0.0);
        assertEquals(1.2, response.get("chatZoom").getAsDouble(), 0.0);
        assertEquals("gesture-7", response.get("chatZoomRequestId").getAsString());

        JsonObject legacyResponse = handler.setChatZoomAndCreateResponse("{\"chatZoom\":0.7}");
        assertEquals(0.7, settings.zoom, 0.0);
        assertFalse(legacyResponse.has("chatZoomRequestId"));
    }

    /** Rejects malformed values before they can replace the last valid zoom. */
    @Test
    public void shouldRejectInvalidSelectionsBeforeSaving() throws Exception {
        RecordingSettings settings = new RecordingSettings();
        ProjectConfigHandler handler = new ProjectConfigHandler(new HandlerContext(null, null, null, settings, null));
        for (String content : new String[]{
                "null", "{}", "{\"chatZoom\":null}", "{\"chatZoom\":\"1.2\"}",
                "{\"chatZoom\":1e999}", "{\"chatZoom\":0.49}", "{\"chatZoom\":2.01}",
                "{\"chatZoom\":1.2,\"chatZoomRequestId\":{}}"
        }) {
            try {
                handler.setChatZoomAndCreateResponse(content);
                fail("Invalid selection must not be saved: " + content);
            } catch (IllegalArgumentException | JsonParseException expected) {
                assertEquals(1.1, settings.zoom, 0.0);
            }
        }
    }

    /** Only a page zoom that actually moved is written back, and its level is what the webview replays. */
    @Test
    public void shouldResetOnlyAChangedPageZoom() {
        List<Double> writes = new ArrayList<>();

        assertEquals(0, ProjectConfigHandler.resetPageZoom(() -> 0.00001, writes::add), 0.0);
        assertTrue(writes.isEmpty());

        assertEquals(0.5227, ProjectConfigHandler.resetPageZoom(() -> 0.5227, writes::add), 0.0);
        assertEquals(-0.3, ProjectConfigHandler.resetPageZoom(() -> -0.3, writes::add), 0.0);
        assertEquals(List.of(0.0, 0.0), writes);
    }

    /** Without a browser the webview still gets its acknowledgement, so the guard cannot wedge. */
    @Test
    public void shouldAcknowledgeResetWithoutBrowser() {
        RecordingSettings settings = new RecordingSettings();
        List<String> calls = new ArrayList<>();
        HandlerContext.JsCallback jsCallback = new HandlerContext.JsCallback() {
            /** Records the callback instead of talking to a webview. */
            @Override
            public void callJavaScript(String functionName, String... args) {
                calls.add(functionName + "(" + (args.length > 0 ? args[0] : "") + ")");
            }

            /** Returns the payload unchanged; there is no script context to escape for. */
            @Override
            public String escapeJs(String str) {
                return str;
            }
        };
        ProjectConfigHandler handler = new ProjectConfigHandler(
                new HandlerContext(null, null, null, settings, jsCallback), Runnable::run);

        handler.handleResetPageZoom("7");

        assertEquals(List.of("window.onPageZoomReset({\"requestId\":\"7\",\"previousZoomLevel\":0.0})"), calls);
    }

    private static class RecordingSettings extends CodemossSettingsService {
        private double zoom = 1.1;

        /** Records only valid writes so tests can detect persistence before validation. */
        @Override
        public void setChatZoom(double zoom) {
            this.zoom = zoom;
        }

        /** Supplies the saved zoom without accessing user configuration. */
        @Override
        public Double getChatZoom() {
            return this.zoom;
        }

        /** No global scale was ever chosen, so the payload never reads user configuration. */
        @Override
        public Integer getFontSizeLevel() {
            return null;
        }

        /** Supplies font defaults without accessing user configuration. */
        @Override
        public JsonObject getUiFontConfig() {
            return new JsonObject();
        }
    }
}
