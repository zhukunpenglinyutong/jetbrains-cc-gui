package com.github.claudecodegui.session;

import com.github.claudecodegui.handler.PermissionHandler;
import com.github.claudecodegui.handler.core.HandlerContext;
import org.junit.After;
import org.junit.Before;
import org.junit.Test;

import java.util.ArrayList;
import java.util.List;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;

public class SessionCallbackAdapterTest {
    private RecordingJsTarget jsTarget;
    private RecordingPermissionHandler permissionHandler;
    private SessionCallbackAdapter adapter;

    @Before
    public void setUp() {
        jsTarget = new RecordingJsTarget();
        permissionHandler = new RecordingPermissionHandler();
        adapter = new SessionCallbackAdapter(
                null,
                jsTarget,
                permissionHandler,
                () -> false,
                () -> {
                }
        );
    }

    @After
    public void tearDown() {
        if (adapter != null) {
            adapter.deactivate();
        }
    }

    @Test
    public void skipsNativeReviewPreCheckForOrdinaryStreamingEvents() {
        String deltaEvent = "{\"kind\":\"itemUpdated\",\"payload\":{\"delta\":\"hello\"}}";
        adapter.onCodexRuntimeEvent(deltaEvent);

        assertTrue("Streaming deltas must bypass handleCodexFileReview",
                permissionHandler.handledEvents.isEmpty());
        assertEquals(1, jsTarget.functions.size());
        assertEquals("onCodexRuntimeEvent", jsTarget.functions.get(0));
    }

    @Test
    public void interceptsApprovalWhenHandlerClaimsEventAndForwardsWhenDeclined() {
        String approvalEvent = "{\"kind\":\"interactionRequested\",\"payload\":{\"method\":\"item/fileChange/requestApproval\"}}";
        permissionHandler.claimResult = true;
        adapter.onCodexRuntimeEvent(approvalEvent);

        assertEquals(List.of(approvalEvent), permissionHandler.handledEvents);
        assertTrue("Claimed file approval must not also be forwarded to webview",
                jsTarget.functions.isEmpty());

        String resolvedEvent = "{\"kind\":\"interactionResolved\",\"resolved\":true}";
        permissionHandler.claimResult = false;
        adapter.onCodexRuntimeEvent(resolvedEvent);

        assertEquals(List.of(approvalEvent, resolvedEvent), permissionHandler.handledEvents);
        assertEquals(List.of("onCodexRuntimeEvent"), jsTarget.functions);
    }

    @Test
    public void deactivateCancelsNativeReviewsOnceAndDropsLaterEvents() {
        adapter.deactivate();
        adapter.deactivate();

        assertEquals(1, permissionHandler.cancelCount);

        String approvalEvent = "{\"kind\":\"interactionRequested\",\"payload\":{\"method\":\"item/fileChange/requestApproval\"}}";
        adapter.onCodexRuntimeEvent(approvalEvent);

        assertTrue(permissionHandler.handledEvents.isEmpty());
        assertTrue(jsTarget.functions.isEmpty());
    }

    private static final class RecordingJsTarget implements SessionCallbackAdapter.JsTarget {
        final List<String> functions = new ArrayList<>();

        @Override
        public void callJavaScript(String functionName, String... args) {
            functions.add(functionName);
        }
    }

    private static final class RecordingPermissionHandler extends PermissionHandler {
        final List<String> handledEvents = new ArrayList<>();
        boolean claimResult;
        int cancelCount;

        RecordingPermissionHandler() {
            super(new HandlerContext(null, null, null, null, new HandlerContext.JsCallback() {
                @Override
                public void callJavaScript(String functionName, String... args) {
                }

                @Override
                public void executeJavaScript(String jsCode) {
                }

                @Override
                public String escapeJs(String str) {
                    return str;
                }
            }));
        }

        @Override
        public boolean handleCodexFileReview(String eventJson) {
            handledEvents.add(eventJson);
            return claimResult;
        }

        @Override
        public void cancelCodexFileReviews() {
            cancelCount++;
        }
    }
}
