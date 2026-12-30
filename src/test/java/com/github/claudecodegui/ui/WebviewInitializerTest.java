package com.github.claudecodegui.ui;

import org.junit.Assert;
import org.junit.Test;
import org.cef.browser.CefBrowser;

import javax.swing.Timer;
import java.awt.event.ActionEvent;
import java.lang.reflect.Proxy;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNull;

/**
 * Unit tests for WebView bootstrap, runtime page generation, and native recovery reload behavior.
 */
public class WebviewInitializerTest {

    @Test
    public void recoveryDraftAcknowledgmentBelongsToOnePageAndOneRequest() {
        var first = new WebviewInitializer.RecoveryDraftHandoff();
        var replacement = new WebviewInitializer.RecoveryDraftHandoff();
        String acknowledgment = "recovery_draft_ready:" + first.token;
        String message = "__CCG_PAGE_GENERATION__:7:" + acknowledgment;
        assertNull(WebviewInitializer.unwrapBridgeMessage(message, 8));
        replacement.handleMessage(acknowledgment);
        Assert.assertFalse(replacement.ready.isDone());
        first.handleMessage(WebviewInitializer.unwrapBridgeMessage(message, 7));
        assertEquals(first.token, first.ready.join());
        Assert.assertTrue(first.canProceed(false, () -> false));
        first.handleMessage("recovery_draft_cancelled:" + replacement.token);
        Assert.assertFalse(first.cancelled);
        first.handleMessage("recovery_draft_cancelled:" + first.token);
        Assert.assertTrue(first.cancelled);
        Assert.assertFalse(first.canProceed(true, () -> true));
        Assert.assertTrue(first.script(7, true).contains("window.__CCG_PAGE_GENERATION__ === 7"));
        Assert.assertTrue(first.script(7, true).contains("__ccguiPrepareRecoveryDraft?.('" + first.token + "',true)"));
        Assert.assertTrue(replacement.script(8, false).contains("'" + replacement.token + "',false)"));
    }

    @Test
    public void lateAcknowledgmentCannotRunASecondRecoveryAfterTimeout() {
        var handoff = new WebviewInitializer.RecoveryDraftHandoff();
        AtomicInteger callbacks = new AtomicInteger();
        handoff.ready.thenAccept(token -> callbacks.incrementAndGet());
        handoff.ready.complete(null);
        handoff.handleMessage("recovery_draft_ready:" + handoff.token);
        assertNull(handoff.ready.join());
        assertEquals(1, callbacks.get());
        Assert.assertFalse(handoff.canProceed(false, () -> { throw new AssertionError("Unexpected auto prompt"); }));
        Assert.assertFalse(handoff.canProceed(true, () -> false));
        Assert.assertTrue(handoff.canProceed(true, () -> true));
        Assert.assertFalse(handoff.canProceed(true, () -> {
            handoff.handleMessage("recovery_draft_cancelled:" + handoff.token);
            return true;
        }));
    }

    @Test
    public void failedHandoffSchedulingReleasesThePendingRequest() {
        var handoff = new WebviewInitializer.RecoveryDraftHandoff();
        AtomicBoolean released = new AtomicBoolean();
        handoff.awaitDraft(action -> { throw new IllegalStateException("Tool window unavailable"); },
                token -> Assert.fail("Cannot replace the browser off the EDT"), error -> released.set(true));
        handoff.handleMessage("recovery_draft_ready:" + handoff.token);
        Assert.assertTrue(released.get());
    }

    /** Verifies that the bootstrap includes every frontend configuration callback. */
    @Test
    public void bootstrapIncludesEveryFrontendConfiguration() {
        List<String> scripts = WebviewConfigurationScript.buildConfigurationInjections(
                "{\"editor\":true}",
                "{\"ui\":true}",
                "{\"code\":true}",
                "{\"language\":true}"
        );
        String bootstrap = String.join("\n", scripts);

        Assert.assertTrue(bootstrap.contains("applyIdeaFontConfig"));
        Assert.assertTrue(bootstrap.contains("window.applyUiFontConfig(c, true)"));
        Assert.assertTrue(bootstrap.contains("window.__pendingUiFontConfig = c"));
        Assert.assertTrue(bootstrap.contains("applyCodeFontConfig"));
        Assert.assertTrue(bootstrap.contains("applyIdeaLanguageConfig"));
    }

    /** Verifies that repeated Shift+Escape injection cannot register duplicate listeners. */
    @Test
    public void shiftEscapeInjectionIsIdempotent() {
        String injection = WebviewInitializer.buildShiftEscInjection("hidePanelQuery();");

        Assert.assertTrue(injection.contains("if (!window.__ccgShiftEscInstalled)"));
        Assert.assertTrue(injection.contains("window.__ccgShiftEscInstalled = true"));
        Assert.assertTrue(injection.contains("hidePanelQuery();"));
    }

    /** Verifies that bridge retries switch from fast startup polling to low-frequency polling. */
    @Test
    public void slowsBridgeInjectionRetriesAfterStartupWindow() {
        int fastDelay = WebviewInitializer.bridgeInjectionRetryDelayMs(50);
        int slowDelay = WebviewInitializer.bridgeInjectionRetryDelayMs(51);

        Assert.assertEquals(fastDelay, WebviewInitializer.bridgeInjectionRetryDelayMs(1));
        Assert.assertTrue(slowDelay > fastDelay);
        Assert.assertEquals(slowDelay, WebviewInitializer.bridgeInjectionRetryDelayMs(500));
    }

    /** Verifies that hidden tabs pause fallback work until activation and ready tabs stop it. */
    @Test
    public void bridgeInjectionRetriesOnlyRunForActiveUnreadyWebviews() {
        Assert.assertFalse(WebviewInitializer.shouldRunBridgeInjectionRetries(false, false, false));
        Assert.assertTrue(WebviewInitializer.shouldRunBridgeInjectionRetries(false, false, true));
        Assert.assertFalse(WebviewInitializer.shouldRunBridgeInjectionRetries(false, true, true));
        Assert.assertFalse(WebviewInitializer.shouldRunBridgeInjectionRetries(true, false, true));
    }

    /** Verifies that a hidden-tab tick clears the real timer and activation installs a replacement. */
    @Test
    public void hiddenBridgeTimerStopsAndActivationRestartsIt() {
        WebviewInitializer.BridgeInjectionTimerLifecycle lifecycle =
                new WebviewInitializer.BridgeInjectionTimerLifecycle();
        AtomicBoolean active = new AtomicBoolean(true);
        lifecycle.beginPageLoad(7);

        try {
            Assert.assertTrue(lifecycle.startIfAbsent(7, active::get, attempt -> true));
            Timer initialTimer = lifecycle.getTimer();
            Assert.assertNotNull(initialTimer);
            Assert.assertTrue(initialTimer.isRunning());

            active.set(false);
            fireTimer(initialTimer);
            assertNull(lifecycle.getTimer());

            active.set(true);
            Assert.assertTrue(lifecycle.startIfAbsent(7, active::get, attempt -> true));
            Assert.assertNotSame(initialTimer, lifecycle.getTimer());
        } finally {
            lifecycle.stop();
        }
    }

    /** Verifies that repeated activation cannot install a second timer for one generation. */
    @Test
    public void repeatedActivationKeepsSingleBridgeTimer() {
        WebviewInitializer.BridgeInjectionTimerLifecycle lifecycle =
                new WebviewInitializer.BridgeInjectionTimerLifecycle();
        lifecycle.beginPageLoad(7);

        try {
            Assert.assertTrue(lifecycle.startIfAbsent(7, () -> true, attempt -> true));
            Timer installedTimer = lifecycle.getTimer();
            installedTimer.stop();

            Assert.assertFalse(lifecycle.startIfAbsent(7, () -> true, attempt -> true));
            Assert.assertSame(installedTimer, lifecycle.getTimer());
        } finally {
            lifecycle.stop();
        }
    }

    /** Verifies that generation changes stop old timers and reject stale-page retry installation. */
    @Test
    public void pageGenerationInvalidatesOldBridgeTimer() {
        WebviewInitializer.BridgeInjectionTimerLifecycle lifecycle =
                new WebviewInitializer.BridgeInjectionTimerLifecycle();
        AtomicBoolean oldRetryAllowed = new AtomicBoolean(true);
        lifecycle.beginPageLoad(7);

        try {
            Assert.assertTrue(lifecycle.startIfAbsent(7, oldRetryAllowed::get, attempt -> true));
            Timer oldTimer = lifecycle.getTimer();
            lifecycle.beginPageLoad(8);

            assertNull(lifecycle.getTimer());
            Assert.assertFalse(oldTimer.isRunning());
            Assert.assertFalse(lifecycle.startIfAbsent(7, () -> true, attempt -> true));
            Assert.assertTrue(lifecycle.startIfAbsent(8, () -> true, attempt -> true));
            Timer currentTimer = lifecycle.getTimer();
            currentTimer.stop();

            oldRetryAllowed.set(false);
            fireTimer(oldTimer);
            Assert.assertSame(currentTimer, lifecycle.getTimer());
            Assert.assertFalse(lifecycle.startIfAbsent(7, () -> false, attempt -> true));
            Assert.assertSame(currentTimer, lifecycle.getTimer());
        } finally {
            lifecycle.stop();
        }
    }

    /** Verifies that ready and disposed state transitions stop the installed timer on its next tick. */
    @Test
    public void readyAndDisposedTransitionsStopBridgeTimer() {
        WebviewInitializer.BridgeInjectionTimerLifecycle lifecycle =
                new WebviewInitializer.BridgeInjectionTimerLifecycle();
        AtomicBoolean ready = new AtomicBoolean(false);
        AtomicBoolean disposed = new AtomicBoolean(false);
        lifecycle.beginPageLoad(7);

        try {
            Assert.assertTrue(lifecycle.startIfAbsent(
                    7,
                    () -> WebviewInitializer.shouldRunBridgeInjectionRetries(
                            disposed.get(), ready.get(), true),
                    attempt -> true));
            Timer readyTimer = lifecycle.getTimer();
            readyTimer.stop();
            ready.set(true);
            fireTimer(readyTimer);
            assertNull(lifecycle.getTimer());

            ready.set(false);
            Assert.assertTrue(lifecycle.startIfAbsent(
                    7,
                    () -> WebviewInitializer.shouldRunBridgeInjectionRetries(
                            disposed.get(), ready.get(), true),
                    attempt -> true));
            Timer disposedTimer = lifecycle.getTimer();
            disposedTimer.stop();
            disposed.set(true);
            fireTimer(disposedTimer);
            assertNull(lifecycle.getTimer());
        } finally {
            lifecycle.stop();
        }
    }

    /** Verifies that configuration resolution runs once per page generation and refreshes after reload. */
    @Test
    public void frontendConfigurationIsCachedPerPageGeneration() {
        WebviewInitializer.PageConfigurationCache cache =
                new WebviewInitializer.PageConfigurationCache();
        AtomicInteger builds = new AtomicInteger();
        cache.reset(7);

        assertEquals("config-1", cache.getOrCreate(7, () -> "config-" + builds.incrementAndGet()));
        assertEquals("config-1", cache.getOrCreate(7, () -> "config-" + builds.incrementAndGet()));
        assertNull(cache.getOrCreate(8, () -> "config-" + builds.incrementAndGet()));
        assertEquals(1, builds.get());

        cache.reset(8);
        assertEquals("config-2", cache.getOrCreate(8, () -> "config-" + builds.incrementAndGet()));
        assertEquals(2, builds.get());
    }

    /** Verifies that bridge injection wakes the frontend startup waiter once available. */
    @Test
    public void bridgeInjectionNotifiesFrontendBootstrapOnceBridgeExists() {
        String injection = WebviewInitializer.buildBridgeInjection("query(msg);");

        Assert.assertTrue(injection.contains("window.sendToJava = function(msg)"));
        Assert.assertTrue(injection.contains("window.__ccgOnBridgeReady();"));
    }

    /** Verifies that messages from a previous runtime page generation are rejected. */
    @Test
    public void bridgeEnvelopeRejectsMessagesFromOtherPageGenerations() {
        String expression = WebviewInitializer.buildBridgeMessageExpression(7);
        String message = "__CCG_PAGE_GENERATION__:7:frontend_ready:";

        Assert.assertTrue(expression.contains("__CCG_PAGE_GENERATION__:7:"));
        assertEquals("frontend_ready:", WebviewInitializer.unwrapBridgeMessage(message, 7));
        assertNull(WebviewInitializer.unwrapBridgeMessage(message, 8));
        assertNull(WebviewInitializer.unwrapBridgeMessage("frontend_ready:", 7));
    }

    /** Verifies that independent frontend configuration snippets remain valid statements. */
    @Test
    public void configurationInjectionsAreSeparatedAsStatements() {
        String script = WebviewConfigurationScript.joinConfigurationInjections(
                List.of("first()", "second()"));

        assertEquals("first();second();", script);
    }

    @Test
    public void executesConfigurationInOrderOnlyForTheActivePage() throws Exception {
        String value = "font'\"\\\n\u2028</script>😃";
        String json = new com.google.gson.Gson().toJson(value);
        String config = WebviewConfigurationScript.build(1, "{}", json, json, "{}");
        String reloadedConfig = WebviewConfigurationScript.build(2, "{}", json, json, "{}");
        String initial = WebviewInitializer.buildPageContextInjection(1, WebviewInitializer.PageLoadKind.INITIAL_LOAD);
        String recovery = WebviewInitializer.buildPageContextInjection(2, WebviewInitializer.PageLoadKind.RUNTIME_RECOVERY);
        String script = """
                const assert = require('node:assert/strict');
                const calls = [];
                const window = {};
                """ + initial + WebviewInitializer.guardPageScript(1, config) + """
                assert.deepEqual(window.__pendingFontConfig, {});
                assert.deepEqual(window.__pendingLanguageConfig, {});
                assert.equal(window.__CCGUI_RECOVERY_RELOAD__, false);
                window.applyIdeaFontConfig = c => calls.push(['editor', c]);
                window.applyUiFontConfig = (c, boot) => calls.push(['ui', c, boot]);
                window.applyCodeFontConfig = c => calls.push(['code', c]);
                window.applyIdeaLanguageConfig = c => calls.push(['language', c]);
                """ + recovery + WebviewInitializer.guardPageScript(1, config) + """
                assert.equal(window.__CCGUI_RECOVERY_RELOAD__, true);
                assert.deepEqual(calls, []);
                """ + WebviewInitializer.guardPageScript(2, reloadedConfig)
                + WebviewInitializer.guardPageScript(2, reloadedConfig) + "const value = " + json + ";\n" + """
                assert.equal(window.__pendingUiFontConfig, value);
                assert.equal(window.__pendingCodeFontConfig, value);
                assert.deepEqual(calls, [['editor', {}], ['ui', value, true], ['code', value], ['language', {}]]);
                """;
        Process process = new ProcessBuilder("node", "-").redirectErrorStream(true).start();
        try {
            try (var input = process.getOutputStream()) {
                input.write(script.getBytes(java.nio.charset.StandardCharsets.UTF_8));
            }
            Assert.assertTrue("Configuration script timed out", process.waitFor(10, TimeUnit.SECONDS));
            String output = new String(process.getInputStream().readAllBytes(), java.nio.charset.StandardCharsets.UTF_8);
            assertEquals(output, 0, process.exitValue());
        } finally {
            process.destroyForcibly();
        }
    }

    /** Verifies that generation-guarded scripts only target their active runtime page. */
    @Test
    public void pageGuardRejectsScriptsForOtherGenerations() {
        String injection = WebviewInitializer.guardPageScript(7, "bootstrap();");

        Assert.assertTrue(injection.startsWith("if (window.__CCG_PAGE_GENERATION__ === 7)"));
        Assert.assertTrue(injection.contains("bootstrap();"));
    }

    /** Verifies that browser recreation cannot reuse a generation accepted by the old browser. */
    @Test
    public void pageGenerationsDoNotRepeatAcrossBrowserRecreation() {
        WebviewInitializer initializer = new WebviewInitializer(null);

        int oldBrowserGeneration = initializer.nextPageGeneration();
        int invalidationGeneration = initializer.nextPageGeneration();
        int replacementBrowserGeneration = initializer.nextPageGeneration();

        Assert.assertTrue(invalidationGeneration > oldBrowserGeneration);
        Assert.assertTrue(replacementBrowserGeneration > invalidationGeneration);
        Assert.assertNotEquals(oldBrowserGeneration, replacementBrowserGeneration);
    }

    /** Verifies that Java distinguishes initial, startup-retry, and runtime-recovery page contexts. */
    @Test
    public void runtimePageContextCarriesGenerationAndRecoveryState() {
        String initial = WebviewInitializer.buildPageContextInjection(
                7, WebviewInitializer.PageLoadKind.INITIAL_LOAD);
        String startupRetry = WebviewInitializer.buildPageContextInjection(
                8, WebviewInitializer.PageLoadKind.STARTUP_RETRY);
        String runtimeRecovery = WebviewInitializer.buildPageContextInjection(
                9, WebviewInitializer.PageLoadKind.RUNTIME_RECOVERY);

        Assert.assertTrue(initial.contains("window.__CCG_PAGE_GENERATION__ = 7"));
        Assert.assertTrue(initial.contains("window.__CCGUI_PAGE_LOAD_KIND__ = 'initial_load'"));
        Assert.assertTrue(initial.contains("window.__CCGUI_RECOVERY_RELOAD__ = false"));
        Assert.assertTrue(initial.contains("window.__CCGUI_PAGE_CONTEXT_READY__ = true"));
        Assert.assertTrue(initial.contains("window.__CCGUI_RECOVERY_STATE_APPLIED__ = true"));
        Assert.assertTrue(startupRetry.contains("window.__CCG_PAGE_GENERATION__ = 8"));
        Assert.assertTrue(startupRetry.contains("window.__CCGUI_PAGE_LOAD_KIND__ = 'startup_retry'"));
        Assert.assertTrue(startupRetry.contains("window.__CCGUI_RECOVERY_RELOAD__ = false"));
        Assert.assertTrue(startupRetry.contains("window.__CCGUI_RECOVERY_STATE_APPLIED__ = true"));
        Assert.assertTrue(runtimeRecovery.contains("window.__CCG_PAGE_GENERATION__ = 9"));
        Assert.assertTrue(runtimeRecovery.contains("window.__CCGUI_PAGE_LOAD_KIND__ = 'runtime_recovery'"));
        Assert.assertTrue(runtimeRecovery.contains("window.__CCGUI_RECOVERY_RELOAD__ = true"));
        Assert.assertTrue(runtimeRecovery.contains("window.__CCGUI_RECOVERY_STATE_APPLIED__ = false"));
        Assert.assertTrue(runtimeRecovery.startsWith("if (window.__CCG_PAGE_GENERATION__ !== 9"));
    }

    /** Verifies that watchdog retries become authoritative only after a frontend was ready once. */
    @Test
    public void recoveryPageKindDependsOnPriorFrontendReadiness() {
        Assert.assertEquals(
                WebviewInitializer.PageLoadKind.STARTUP_RETRY,
                WebviewInitializer.recoveryPageLoadKind(false));
        Assert.assertEquals(
                WebviewInitializer.PageLoadKind.RUNTIME_RECOVERY,
                WebviewInitializer.recoveryPageLoadKind(true));
    }

    /** Verifies that runtime context is executed before every generation-guarded bridge script. */
    @Test
    public void runtimePageContextPrecedesBridgeExposure() {
        String context = WebviewInitializer.buildPageContextInjection(
                9, WebviewInitializer.PageLoadKind.RUNTIME_RECOVERY);
        String bootstrap = WebviewInitializer.joinRuntimePageBootstrap(
                context,
                "bridge();",
                "shortcuts();"
        );

        Assert.assertTrue(bootstrap.indexOf("window.__CCGUI_PAGE_CONTEXT_READY__ = true")
                < bootstrap.indexOf("bridge();"));
        Assert.assertTrue(bootstrap.indexOf("bridge();") < bootstrap.indexOf("shortcuts();"));
    }

    /** Verifies that watchdog soft recovery invokes native CefBrowser reload exactly once. */
    @Test
    public void softRecoveryReloadsCurrentCefPage() {
        AtomicInteger reloadCalls = new AtomicInteger();
        CefBrowser cefBrowser = (CefBrowser) Proxy.newProxyInstance(
                CefBrowser.class.getClassLoader(),
                new Class<?>[]{CefBrowser.class},
                (proxy, method, args) -> {
                    if ("reload".equals(method.getName())) {
                        reloadCalls.incrementAndGet();
                    }
                    return null;
                }
        );

        WebviewInitializer.reloadCurrentPage(cefBrowser);

        Assert.assertEquals(1, reloadCalls.get());
    }

    /** A reload with no main-frame progress uses one five-second check. */
    @Test
    public void reloadStartCheckClaimsOneRecreation() {
        WebviewInitializer.ReloadStartCheck check = new WebviewInitializer.ReloadStartCheck();
        WebviewStartupProgress progress = new WebviewStartupProgress();
        progress.beginPageLoad(1);
        AtomicInteger recreates = new AtomicInteger();
        try {
            check.schedule(() -> progress.tryClaimReloadRecreation(1, () -> true), recreates::incrementAndGet);
            Timer timer = check.getTimer();
            assertEquals(5_000, timer.getDelay());
            fireTimer(timer);
            fireTimer(timer);
            assertEquals(1, recreates.get());
            assertNull(check.getTimer());
        } finally {
            check.cancel();
        }
    }

    /** Starting the main frame leaves the normal startup watchdog responsible for recovery. */
    @Test
    public void reloadStartCheckDoesNotReplaceALoadingPage() {
        WebviewInitializer.ReloadStartCheck check = new WebviewInitializer.ReloadStartCheck();
        WebviewStartupProgress progress = new WebviewStartupProgress();
        progress.beginPageLoad(1);
        AtomicInteger recreates = new AtomicInteger();
        try {
            check.schedule(() -> progress.tryClaimReloadRecreation(1, () -> true), recreates::incrementAndGet);
            progress.mainFrameStarted();
            fireTimer(check.getTimer());
            assertEquals(0, recreates.get());
        } finally {
            check.cancel();
        }
    }

    /** A callback already posted by a cancelled timer cannot claim its replacement's page. */
    @Test
    public void cancelledReloadStartCheckCannotRecreate() {
        WebviewInitializer.ReloadStartCheck check = new WebviewInitializer.ReloadStartCheck();
        AtomicInteger recreates = new AtomicInteger();
        try {
            check.schedule(() -> true, recreates::incrementAndGet);
            Timer oldTimer = check.getTimer();
            check.cancel();
            assertNull(check.getTimer());
            Assert.assertFalse(oldTimer.isRunning());
            check.schedule(() -> true, recreates::incrementAndGet);
            fireTimer(oldTimer);
            assertEquals(0, recreates.get());
            fireTimer(check.getTimer());
            assertEquals(1, recreates.get());
        } finally {
            check.cancel();
        }
    }

    /** A panel hidden after scheduling cannot spend a recovery attempt. */
    @Test
    public void reloadStartCheckRechecksEligibilityAfterScheduling() {
        WebviewInitializer.ReloadStartCheck check = new WebviewInitializer.ReloadStartCheck();
        AtomicBoolean eligible = new AtomicBoolean(true);
        AtomicInteger recreates = new AtomicInteger();
        try {
            check.schedule(eligible::get, recreates::incrementAndGet);
            eligible.set(false);
            fireTimer(check.getTimer());
            assertEquals(0, recreates.get());
        } finally {
            check.cancel();
        }
    }

    private static void fireTimer(Timer timer) {
        Assert.assertNotNull(timer);
        timer.stop();
        for (java.awt.event.ActionListener listener : timer.getActionListeners()) {
            listener.actionPerformed(new ActionEvent(timer, ActionEvent.ACTION_PERFORMED, "test"));
        }
    }

    @Test
    public void disposedOwnerCannotQueueInitialization() {
        List<Runnable> queued = new ArrayList<>();
        AtomicInteger allocations = new AtomicInteger();
        WebviewInitializer.scheduleWhileAlive(() -> true, queued::add, allocations::incrementAndGet);
        Assert.assertTrue(queued.isEmpty());
        assertEquals(0, allocations.get());
    }

    @Test
    public void projectDisposalAfterQueueingCancelsInitialization() {
        List<Runnable> queued = new ArrayList<>();
        AtomicBoolean windowDisposed = new AtomicBoolean();
        AtomicBoolean projectDisposed = new AtomicBoolean();
        AtomicInteger allocations = new AtomicInteger();
        WebviewInitializer.scheduleWhileAlive(
                () -> windowDisposed.get() || projectDisposed.get(), queued::add, allocations::incrementAndGet);
        assertEquals(1, queued.size());
        projectDisposed.set(true);
        queued.get(0).run();
        assertEquals(0, allocations.get());
    }

    @Test
    public void disposalDuringSchedulerLookupIsIgnoredWithoutGlobalFallback() {
        AtomicBoolean disposed = new AtomicBoolean();
        WebviewInitializer.scheduleWhileAlive(disposed::get, action -> {
            disposed.set(true);
            throw new IllegalStateException("Project was disposed during scheduler lookup");
        }, () -> {
            throw new AssertionError("Disposed owner reached native allocation");
        });
    }

    @Test
    public void currentOwnerRunsItsQueuedInitialization() {
        List<Runnable> queued = new ArrayList<>();
        AtomicInteger allocations = new AtomicInteger();
        WebviewInitializer.scheduleWhileAlive(() -> false, queued::add, allocations::incrementAndGet);
        assertEquals(0, allocations.get());
        queued.get(0).run();
        assertEquals(1, allocations.get());
    }

    @Test
    public void disposedProjectCannotFallBackToGlobalInitialization() {
        com.intellij.openapi.project.Project project = (com.intellij.openapi.project.Project) Proxy.newProxyInstance(
                getClass().getClassLoader(), new Class<?>[]{com.intellij.openapi.project.Project.class},
                (proxy, method, args) -> "isDisposed".equals(method.getName()) ? true : null);
        WebviewInitializer.WebviewHost host = (WebviewInitializer.WebviewHost) Proxy.newProxyInstance(
                getClass().getClassLoader(), new Class<?>[]{WebviewInitializer.WebviewHost.class},
                (proxy, method, args) -> {
                    if ("getProject".equals(method.getName())) {
                        return project;
                    }
                    if ("isDisposed".equals(method.getName())) {
                        return false;
                    }
                    throw new AssertionError("Disposed project reached " + method.getName());
                });
        new WebviewInitializer(host).createUIComponents();
    }

    @Test
    public void disposedProjectCannotReloadOrRecreateNativeBrowser() throws Exception {
        com.intellij.openapi.project.Project project = (com.intellij.openapi.project.Project) Proxy.newProxyInstance(
                getClass().getClassLoader(), new Class<?>[]{com.intellij.openapi.project.Project.class},
                (proxy, method, args) -> "isDisposed".equals(method.getName()) ? true : null);
        WebviewInitializer.WebviewHost host = (WebviewInitializer.WebviewHost) Proxy.newProxyInstance(
                getClass().getClassLoader(), new Class<?>[]{WebviewInitializer.WebviewHost.class},
                (proxy, method, args) -> {
                    if ("getProject".equals(method.getName())) {
                        return project;
                    }
                    if ("isDisposed".equals(method.getName())) {
                        return false;
                    }
                    throw new AssertionError("Disposed project reached " + method.getName());
                });
        WebviewInitializer initializer = new WebviewInitializer(host);

        javax.swing.SwingUtilities.invokeAndWait(() -> {
            initializer.reloadWebview("disposed_project");
            initializer.recreateWebview("disposed_project");
            Assert.assertFalse(initializer.canRecoverWebview());
        });
    }

    @Test
    public void stalePreparationCannotCompleteOrReleaseItsReplacement() {
        WebviewInitializer.InitializationState state = new WebviewInitializer.InitializationState();
        int obsolete = state.begin();
        state.invalidate();
        int current = state.begin();
        state.finish(obsolete);
        Assert.assertFalse(state.isCurrent(obsolete));
        Assert.assertTrue(state.isCurrent(current));
        assertEquals(0, state.begin());
        state.finish(current);
        Assert.assertFalse(state.isCurrent(current));
        int next = state.begin();
        state.finish(current);
        Assert.assertTrue(state.isCurrent(next));
    }

    @Test
    public void concurrentPreparationRequestsAdmitOnlyOneWorker() throws Exception {
        WebviewInitializer.InitializationState state = new WebviewInitializer.InitializationState();
        ExecutorService workers = Executors.newFixedThreadPool(4);
        CountDownLatch start = new CountDownLatch(1);
        try {
            List<Future<Integer>> attempts = new ArrayList<>();
            for (int i = 0; i < 32; i++) {
                attempts.add(workers.submit(() -> {
                    start.await();
                    return state.begin();
                }));
            }
            start.countDown();
            List<Integer> accepted = new ArrayList<>();
            for (Future<Integer> attempt : attempts) {
                int generation = attempt.get();
                if (generation != 0) {
                    accepted.add(generation);
                }
            }
            assertEquals(1, accepted.size());
            state.finish(accepted.get(0));
            Assert.assertFalse(state.isInProgress());
            Assert.assertTrue(state.begin() > accepted.get(0));
        } finally {
            workers.shutdownNow();
        }
    }
}
