package com.github.claudecodegui.handler;

import com.github.claudecodegui.bridge.NodeDetector;
import com.github.claudecodegui.handler.core.HandlerContext;
import com.github.claudecodegui.i18n.ClaudeCodeGuiBundle;
import com.github.claudecodegui.model.NodeDetectionResult;
import com.github.claudecodegui.session.ClaudeSession;
import com.intellij.openapi.diagnostic.Logger;

import java.util.concurrent.CompletableFuture;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.function.Consumer;
import java.util.function.Supplier;

/** Tracks sends from bridge acceptance until the session starts a turn or Node rejects it. */
final class SessionSendPreflight {
    private static final Logger LOG = Logger.getInstance(SessionSendPreflight.class);

    private final HandlerContext context;
    private final AtomicInteger pending = new AtomicInteger();
    private final Object replyLock = new Object();
    private volatile boolean publishingRejection;
    private volatile Object stopGeneration = new Object();

    // SessionState replaces the turn owner on provider, runtime and history
    // rebinding, including Codex thread changes on the same facade.
    record Target(ClaudeSession session, Object turnOwner, Object stopGeneration) {}

    SessionSendPreflight(HandlerContext context) {
        this.context = context;
    }

    /** A deferred Stop must not overtake a rejection or wait for its worker on the EDT. */
    boolean hasPendingSend() {
        return pending.get() > 0 || publishingRejection;
    }

    Target capture() {
        Object generation = stopGeneration;
        ClaudeSession session = context.getSession();
        return new Target(session, session == null ? null : session.getState().getTurnOwner(), generation);
    }

    /** Called under the same session lock used for the handoff below. */
    void cancelPending() {
        stopGeneration = new Object();
    }

    private boolean ownsTarget(Target target) {
        return target.session() != null && !context.isDisposed() && !context.isSessionTransitionPending()
                && target.stopGeneration() == stopGeneration && target.session() == context.getSession()
                && target.session().getState().isCurrentTurn(target.turnOwner());
    }

    /** Node detection and directory resolution may block. Only serialize the synchronous turn handoff. */
    CompletableFuture<Void> run(Target target, String clientMessageId,
                                Supplier<String> workingDirectory, Consumer<String> send) {
        pending.incrementAndGet();
        return CompletableFuture.runAsync(() -> {
            String rejection = null;
            boolean started = false;
            try {
                if (!ownsTarget(target)) {
                    return;
                }
                rejection = nodeVersionError();
                if (rejection != null || !ownsTarget(target)) {
                    return;
                }
                String cwd = workingDirectory.get();
                synchronized (target.session().getState().getMessageStateLock()) {
                    // A concurrent Stop either retires this ticket or interrupts
                    // the real turn registered by sendWithPreferences.
                    synchronized (context) {
                        if (ownsTarget(target)) {
                            send.accept(cwd);
                            started = true;
                        }
                    }
                }
            } catch (RuntimeException failure) {
                LOG.warn("Could not start the submitted turn", failure);
                rejection = ClaudeCodeGuiBundle.message("send.failed", failure.getMessage());
            } finally {
                finish(clientMessageId, rejection, started);
            }
        });
    }

    private void finish(String clientMessageId, String rejection, boolean started) {
        if (started) {
            pending.decrementAndGet();
            publishResult(clientMessageId, "accepted");
            return;
        }
        // Serialize the rejection with loading replies. An early idle reply
        // could drain the queue. A late busy reply would leave it stuck.
        synchronized (replyLock) {
            publishingRejection = true;
            try {
                pending.decrementAndGet();
                if (rejection == null) {
                    publishResult(clientMessageId, "cancelled");
                } else {
                    sendRejection(clientMessageId, rejection);
                }
            } finally {
                publishingRejection = false;
            }
        }
    }

    private void publishResult(String clientMessageId, String result) {
        if (clientMessageId != null && !clientMessageId.isBlank()) {
            context.callJavaScript("onSendPreflightResult", context.escapeJs(clientMessageId), result);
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
