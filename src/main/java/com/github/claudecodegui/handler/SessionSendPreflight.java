package com.github.claudecodegui.handler;

import com.github.claudecodegui.bridge.NodeDetector;
import com.github.claudecodegui.handler.core.HandlerContext;
import com.github.claudecodegui.model.NodeDetectionResult;
import com.github.claudecodegui.session.ClaudeSession;
import com.intellij.openapi.diagnostic.Logger;

import java.util.concurrent.CompletableFuture;
import java.util.concurrent.atomic.AtomicInteger;

/** Tracks sends from bridge acceptance until the session starts a turn or Node rejects it. */
final class SessionSendPreflight {
    private static final Logger LOG = Logger.getInstance(SessionSendPreflight.class);

    private final HandlerContext context;
    private final AtomicInteger pending = new AtomicInteger();
    private final Object replyLock = new Object();
    private volatile boolean publishingRejection;

    SessionSendPreflight(HandlerContext context) {
        this.context = context;
    }

    /** A deferred Stop must not overtake a rejection or wait for its worker on the EDT. */
    boolean hasPendingSend() {
        return pending.get() > 0 || publishingRejection;
    }

    /**
     * Checking a cold Node version cache can block on a subprocess. Run the
     * check and send on the same pooled worker, never on the JCEF thread.
     * The send starts its turn synchronously before returning to this worker.
     */
    CompletableFuture<Void> run(String clientMessageId, Runnable send) {
        pending.incrementAndGet();
        return CompletableFuture.runAsync(() -> {
            String rejection = null;
            try {
                rejection = nodeVersionError();
                if (rejection == null) {
                    send.run();
                }
            } finally {
                finish(clientMessageId, rejection);
            }
        });
    }

    private void finish(String clientMessageId, String rejection) {
        if (rejection == null) {
            pending.decrementAndGet();
            return;
        }
        // Serialize the rejection with loading replies. An early idle reply
        // could drain the queue. A late busy reply would leave it stuck.
        synchronized (replyLock) {
            publishingRejection = true;
            try {
                pending.decrementAndGet();
                sendRejection(clientMessageId, rejection);
            } finally {
                publishingRejection = false;
            }
        }
    }

    private void sendRejection(String clientMessageId, String rejection) {
        String error = context.escapeJs(rejection);
        if (clientMessageId == null || clientMessageId.isBlank()) {
            context.callJavaScript("addErrorMessage", error);
        } else {
            context.callJavaScript("addErrorMessage", error, context.escapeJs(clientMessageId));
        }
    }

    /** Recheck loading after the webview suppressed a reset while the next send was starting. */
    void syncLoadingState() {
        synchronized (replyLock) {
            ClaudeSession session = context.getSession();
            if (session == null) {
                return;
            }
            // A successful send publishes the turn before dropping its pending
            // count. Read in reverse order so the handoff cannot look idle.
            // A check made from the rejection callback must already see the
            // rejected request as idle, even while Stop remains guarded.
            boolean loading = pending.get() > 0 || session.isLoading();
            context.callJavaScript("showLoading", String.valueOf(loading));
        }
    }

    /**
     * Resolves the cached Node.js version, attempting recovery when the cache is stale.
     * If the version is absent but a cached path exists, re-verifies the path to restore
     * the detection result (e.g. after a new window resets the cache via setNodeExecutable).
     *
     * @return the Node.js version string, or null if detection fails entirely
     */
    private String resolveNodeVersion() {
        String nodeVersion = context.getClaudeSDKBridge().getCachedNodeVersion();
        if (nodeVersion != null) {
            return nodeVersion;
        }
        // Version absent — try to recover using the cached path (path may still be valid).
        String cachedPath = context.getClaudeSDKBridge().getCachedNodePath();
        if (cachedPath == null || cachedPath.isEmpty()) {
            return null;
        }
        LOG.info("[SessionHandler] Node version cache miss, re-verifying path: " + cachedPath);
        NodeDetectionResult recovery = context.getClaudeSDKBridge().verifyAndCacheNodePath(cachedPath);
        if (recovery != null && recovery.isFound()) {
            return recovery.getNodeVersion();
        }
        return null;
    }

    /** Run on a pooled thread: a cache miss may need to probe the Node executable. */
    private String nodeVersionError() {
        String nodeVersion = resolveNodeVersion();
        if (nodeVersion == null) {
            return "未检测到有效的 Node.js 版本，请在设置中配置或重新打开工具窗口。";
        }
        if (!NodeDetector.isVersionSupported(nodeVersion)) {
            return "Node.js 版本过低 (" + nodeVersion + ")，插件需要 v" + NodeDetector.MIN_NODE_MAJOR_VERSION
                    + " 或更高版本才能正常运行。请在设置中配置正确的 Node.js 路径。";
        }
        return null;
    }
}
