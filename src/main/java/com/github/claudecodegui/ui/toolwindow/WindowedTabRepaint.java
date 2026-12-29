package com.github.claudecodegui.ui.toolwindow;

import com.github.claudecodegui.util.JBCefBrowserFactory;
import com.intellij.openapi.diagnostic.Logger;
import org.cef.browser.CefBrowser;

import java.util.function.BiConsumer;
import java.util.function.BooleanSupplier;
import java.util.function.Consumer;

/** Bounded, non-destructive repaint of the Windows native child after a tab switch. */
final class WindowedTabRepaint {
    private static final Logger LOG = Logger.getInstance(WindowedTabRepaint.class);
    private static final int REMAP_DELAY_MS = 180;
    private static final int HEARTBEAT_DELAY_MS = 5500;
    private final BiConsumer<Runnable, Integer> schedule;
    private final Consumer<Runnable> unschedule;
    private volatile Runnable pending;

    WindowedTabRepaint(BiConsumer<Runnable, Integer> schedule, Consumer<Runnable> unschedule) {
        this.schedule = schedule;
        this.unschedule = unschedule;
    }

    void start(BooleanSupplier current, BooleanSupplier receivedFrame, Runnable repaint) {
        cancel();
        Runnable task = new Runnable() {
            private boolean checkedRemap;

            @Override
            public void run() {
                if (pending != this) {
                    return;
                }
                if (!current.getAsBoolean() || (checkedRemap && receivedFrame.getAsBoolean())) {
                    pending = null;
                    return;
                }
                // A healthy rAF doesn't prove that the native window was made visible. Always
                // repair the late remap once, then check for hidden or stuck pages after a beat.
                if (checkedRemap) {
                    pending = null;
                } else {
                    checkedRemap = true;
                    schedule.accept(this, HEARTBEAT_DELAY_MS);
                }
                repaint.run();
            }
        };
        pending = task;
        schedule.accept(task, REMAP_DELAY_MS);
    }

    void cancel() {
        Runnable task = pending;
        pending = null;
        if (task != null) {
            unschedule.accept(task);
        }
    }

    static void restore(CefBrowser browser, Runnable refresh) {
        if (JBCefBrowserFactory.isBrowserClosed(browser)) {
            return;
        }
        try {
            // CefBrowserWr normally forwards SHOWING_CHANGED to the native window.
            // Reassert the final state after reparenting without hiding or refocusing Swing.
            browser.setWindowVisibility(true);
        } catch (RuntimeException | LinkageError e) {
            LOG.debug("JCEF could not reassert the windowed tab visibility", e);
        }
        refresh.run();
    }
}
