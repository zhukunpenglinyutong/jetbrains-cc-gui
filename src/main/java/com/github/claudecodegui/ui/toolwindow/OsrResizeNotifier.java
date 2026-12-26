package com.github.claudecodegui.ui.toolwindow;

import com.intellij.openapi.diagnostic.Logger;

import javax.swing.Timer;
import java.awt.Component;
import java.util.function.BooleanSupplier;

/**
 * JBCefOsrComponent delays resize notifications while Swing keeps moving its left edge.
 * Ask CEF for the new viewport immediately, then at most once per frame during a drag.
 * The platform still owns layout, pixel scaling and the final resize notification.
 */
final class OsrResizeNotifier {
    private static final Logger LOG = Logger.getInstance(OsrResizeNotifier.class);
    private static final int FRAME_MS = 16;

    private final Component surface;
    private final BooleanSupplier active;
    private final Runnable notifyResize;
    private final Timer frame = new Timer(FRAME_MS, event -> sendIfChanged());
    private int lastWidth;
    private int lastHeight;

    OsrResizeNotifier(Component surface, BooleanSupplier active, Runnable notifyResize) {
        this.surface = surface;
        this.active = active;
        this.notifyResize = notifyResize;
    }

    void resized(Component source) {
        // The chat window observes both the wrapper and the actual OSR component.
        if (source == surface && !frame.isRunning()) {
            sendIfChanged();
        }
    }

    private void sendIfChanged() {
        // Keep the timer running until the EDT handles the tick. A one-shot timer can
        // report itself idle while its callback is still queued behind resize events.
        frame.stop();
        int width = surface.getWidth();
        int height = surface.getHeight();
        if (width <= 0 || height <= 0 || (width == lastWidth && height == lastHeight)
                || !surface.isShowing() || !active.getAsBoolean()) {
            return;
        }
        lastWidth = width;
        lastHeight = height;
        // Sample the latest bounds once more even if the drag stops between frames.
        frame.start();
        try {
            notifyResize.run();
        } catch (RuntimeException | LinkageError e) {
            LOG.debug("JCEF could not process an early OSR resize", e);
        }
    }

    void stop() {
        frame.stop();
    }
}
