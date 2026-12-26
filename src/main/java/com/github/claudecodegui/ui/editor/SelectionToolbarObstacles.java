package com.github.claudecodegui.ui.editor;

import com.intellij.openapi.actionSystem.ActionToolbar;
import com.intellij.openapi.application.ApplicationManager;
import com.intellij.openapi.editor.Editor;
import com.intellij.openapi.ui.popup.JBPopup;
import org.jetbrains.annotations.NotNull;
import org.jetbrains.annotations.Nullable;

import javax.swing.JLayeredPane;
import javax.swing.JRootPane;
import javax.swing.SwingUtilities;
import java.awt.AWTEvent;
import java.awt.Component;
import java.awt.Container;
import java.awt.Point;
import java.awt.Rectangle;
import java.awt.Toolkit;
import java.awt.Window;
import java.awt.event.AWTEventListener;
import java.awt.event.ContainerAdapter;
import java.awt.event.ContainerEvent;
import java.awt.event.ContainerListener;
import java.awt.event.WindowEvent;

/** Finds native editor toolbars in visible popups and observes late arrivals while our popup is open. */
final class SelectionToolbarObstacles {
    private static final String NATIVE_FLOATING_TOOLBAR_PLACE = "EditorFloatingToolbar";

    private @Nullable JLayeredPane watchedLayeredPane;
    private @Nullable ContainerListener layeredPaneListener;
    private @Nullable AWTEventListener windowOpenedListener;

    void attach(Editor editor, JBPopup popup, Runnable recheck) {
        detach();

        JRootPane rootPane = SwingUtilities.getRootPane(editor.getContentComponent());
        if (rootPane != null) {
            JLayeredPane layeredPane = rootPane.getLayeredPane();
            ContainerListener containerListener = new ContainerAdapter() {
                @Override
                public void componentAdded(ContainerEvent e) {
                    Component ownContent = popup.isDisposed() ? null : popup.getContent();
                    Component child = e.getChild();
                    if (ownContent != null && (child == ownContent || SwingUtilities.isDescendingFrom(ownContent, child))) {
                        return;
                    }
                    ApplicationManager.getApplication().invokeLater(recheck);
                }
            };
            layeredPane.addContainerListener(containerListener);
            watchedLayeredPane = layeredPane;
            layeredPaneListener = containerListener;
        }

        AWTEventListener windowListener = event -> {
            if (event.getID() != WindowEvent.WINDOW_OPENED) {
                return;
            }
            Component ownContent = popup.isDisposed() ? null : popup.getContent();
            Window ownWindow = ownContent != null ? SwingUtilities.getWindowAncestor(ownContent) : null;
            if (event.getSource() == ownWindow) {
                return;
            }
            ApplicationManager.getApplication().invokeLater(recheck);
        };
        Toolkit.getDefaultToolkit().addAWTEventListener(windowListener, AWTEvent.WINDOW_EVENT_MASK);
        windowOpenedListener = windowListener;
    }

    void detach() {
        if (watchedLayeredPane != null && layeredPaneListener != null) {
            watchedLayeredPane.removeContainerListener(layeredPaneListener);
        }
        watchedLayeredPane = null;
        layeredPaneListener = null;

        if (windowOpenedListener != null) {
            Toolkit.getDefaultToolkit().removeAWTEventListener(windowOpenedListener);
            windowOpenedListener = null;
        }
    }

    static @Nullable Rectangle find(Editor editor, @Nullable JBPopup activePopup) {
        Component content = editor.getContentComponent();
        Window editorWindow = SwingUtilities.getWindowAncestor(content);
        if (editorWindow == null) {
            return null;
        }
        Rectangle viewport = editor.getScrollingModel().getVisibleArea();
        Point origin = viewport.getLocation();
        SwingUtilities.convertPointToScreen(origin, content);
        Rectangle screenViewport = new Rectangle(origin, viewport.getSize());
        Component ownContent = activePopup != null && !activePopup.isDisposed() ? activePopup.getContent() : null;
        Window ownWindow = ownContent != null ? SwingUtilities.getWindowAncestor(ownContent) : null;

        for (Window owned : editorWindow.getOwnedWindows()) {
            if (owned.isShowing() && owned != ownWindow) {
                Rectangle screenRect = findFloatingToolbarInContainer(owned, owned, screenViewport);
                if (screenRect != null) {
                    return toEditorRect(screenRect, content);
                }
            }
        }
        JRootPane rootPane = SwingUtilities.getRootPane(content);
        if (rootPane != null) {
            JLayeredPane layeredPane = rootPane.getLayeredPane();
            for (Component comp : layeredPane.getComponents()) {
                if (comp.isShowing() && layeredPane.getLayer(comp) >= JLayeredPane.POPUP_LAYER
                        && (ownContent == null || (comp != ownContent && !SwingUtilities.isDescendingFrom(ownContent, comp)))) {
                    Rectangle screenRect = findFloatingToolbarInContainer(comp, comp, screenViewport);
                    if (screenRect != null) {
                        return toEditorRect(screenRect, content);
                    }
                }
            }
        }
        return null;
    }

    private static @Nullable Rectangle findFloatingToolbarInContainer(
            @NotNull Component node,
            @NotNull Component popupRoot,
            @NotNull Rectangle screenViewport
    ) {
        if (!node.isShowing()) {
            return null;
        }
        if (node instanceof ActionToolbar toolbar && NATIVE_FLOATING_TOOLBAR_PLACE.equals(toolbar.getPlace())) {
            // Filter out other split panes using public Swing geometry only.
            Rectangle bounds = new Rectangle(node.getLocationOnScreen(), node.getSize());
            return bounds.intersects(screenViewport)
                    ? new Rectangle(popupRoot.getLocationOnScreen(), popupRoot.getSize()) : null;
        }
        if (node instanceof Container container) {
            for (Component child : container.getComponents()) {
                Rectangle hit = findFloatingToolbarInContainer(child, popupRoot, screenViewport);
                if (hit != null) {
                    return hit;
                }
            }
        }
        return null;
    }

    static @NotNull Rectangle toEditorRect(@NotNull Rectangle screenRect, @NotNull Component editorContent) {
        Point topLeft = new Point(screenRect.x, screenRect.y);
        SwingUtilities.convertPointFromScreen(topLeft, editorContent);
        return new Rectangle(topLeft.x, topLeft.y, screenRect.width, screenRect.height);
    }
}
