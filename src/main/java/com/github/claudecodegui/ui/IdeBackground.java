package com.github.claudecodegui.ui;

import com.github.claudecodegui.handler.core.HandlerContext;
import com.intellij.ide.ui.UISettings;
import com.intellij.ide.ui.UISettingsListener;
import com.intellij.ide.util.PropertiesComponent;
import com.intellij.openapi.application.ApplicationManager;
import com.intellij.openapi.diagnostic.Logger;
import com.intellij.openapi.project.Project;
import com.intellij.openapi.wm.impl.IdeBackgroundUtil;
import com.intellij.util.messages.MessageBusConnection;
import com.intellij.util.messages.Topic;

import javax.imageio.ImageIO;
import javax.imageio.stream.MemoryCacheImageOutputStream;
import javax.swing.JComponent;
import javax.swing.Timer;
import java.awt.Color;
import java.awt.Graphics2D;
import java.awt.event.ComponentAdapter;
import java.awt.event.ComponentEvent;
import java.awt.event.HierarchyBoundsListener;
import java.awt.event.HierarchyEvent;
import java.awt.event.HierarchyListener;
import java.awt.image.BufferedImage;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.util.UUID;

/** The preference is shared across tabs, but the painted area belongs to one browser page. */
public final class IdeBackground extends ComponentAdapter implements HierarchyBoundsListener, HierarchyListener {
    static final String URL_PREFIX = WebviewAssetRequestHandler.WEBVIEW_ASSET_ORIGIN + "/background/";
    private static final Logger LOG = Logger.getInstance(IdeBackground.class);
    private static final String KEY = "ccgui.followIdeBackground";
    private static final Topic<Runnable> PREFERENCE_CHANGED = Topic.create("CC GUI background", Runnable.class);
    private static final Topic<Runnable> UI_SETTINGS_CHANGED = Topic.create("CC GUI background refresh", Runnable.class);
    private static final int MAX_PIXELS = 2_000_000;

    private final Project project;
    private final JComponent component;
    private final Timer refresh = new Timer(140, event -> paint());
    private MessageBusConnection connection;
    private HandlerContext.JsSender page;
    private boolean enabled;
    private boolean disposed;
    private int generation;
    // The JCEF resource thread reads only the last completed PNG, never Swing state.
    private volatile Image image;

    private record Image(String url, byte[] png) {}

    /** Listen declaratively because UISettingsListener.TOPIC is internal in IDEA 2024.2. */
    public static final class SettingsListener implements UISettingsListener {
        @Override
        public void uiSettingsChanged(UISettings settings) {
            ApplicationManager.getApplication().getMessageBus().syncPublisher(UI_SETTINGS_CHANGED).run();
        }
    }

    public IdeBackground(Project project, JComponent component) {
        this.project = project;
        this.component = component;
        refresh.setRepeats(false);
    }

    /** A null choice subscribes a new page without writing a preference. */
    public void sync(Boolean choice, HandlerContext.JsSender sender) {
        ApplicationManager.getApplication().invokeLater(() -> {
            if (disposed) {
                return;
            }
            page = sender;
            var bus = ApplicationManager.getApplication().getMessageBus();
            if (connection == null) {
                connection = bus.connect();
                connection.subscribe(PREFERENCE_CHANGED, this::applyPreference);
                connection.subscribe(UI_SETTINGS_CHANGED, this::schedule);
            }
            if (choice == null) {
                applyPreference();
            } else {
                PropertiesComponent.getInstance().setValue(KEY, choice, false);
                bus.syncPublisher(PREFERENCE_CHANGED).run();
            }
        });
    }

    private void applyPreference() {
        if (disposed) {
            return;
        }
        detach();
        enabled = PropertiesComponent.getInstance().getBoolean(KEY, false);
        if (enabled) {
            component.addComponentListener(this);
            component.addHierarchyBoundsListener(this);
            component.addHierarchyListener(this);
            schedule();
        }
        publish(null);
    }

    private void schedule() {
        if (enabled) {
            generation++;
            refresh.restart();
        }
    }

    @Override
    public void componentResized(ComponentEvent e) {
        schedule();
    }

    @Override
    public void componentMoved(ComponentEvent e) {
        schedule();
    }

    @Override
    public void ancestorMoved(HierarchyEvent e) {
        schedule();
    }

    @Override
    public void ancestorResized(HierarchyEvent e) {
        schedule();
    }

    @Override
    public void hierarchyChanged(HierarchyEvent e) {
        if ((e.getChangeFlags() & HierarchyEvent.SHOWING_CHANGED) != 0) {
            schedule();
        }
    }

    private void paint() {
        if (!enabled) {
            return;
        }
        BufferedImage crop = null;
        try {
            if (component.isShowing() && !IdeBackgroundUtil.getBackgroundSpec(project, IdeBackgroundUtil.EDITOR_PROP).isBlank()) {
                crop = paintWallpaper(component);
            }
        } catch (RuntimeException | LinkageError failure) {
            LOG.debug("IDE wallpaper unavailable", failure);
        }
        if (crop == null) {
            if (image != null) {
                publish(null);
            }
            return;
        }
        int requested = generation;
        BufferedImage snapshot = crop;
        ApplicationManager.getApplication().executeOnPooledThread(() -> {
            byte[] png = encode(snapshot);
            ApplicationManager.getApplication().invokeLater(() -> {
                if (generation == requested) {
                    publish(png);
                }
            });
        });
    }

    /** Paint only the native wallpaper, never the actual contents of the component or screen. */
    static BufferedImage paintWallpaper(JComponent target) {
        int width = target.getWidth();
        int height = target.getHeight();
        if (width < 2 || height < 2) {
            return null;
        }
        double scale = Math.min(1, Math.sqrt(MAX_PIXELS / ((double) width * height)));
        BufferedImage crop = new BufferedImage(Math.max(1, (int) (width * scale)),
                Math.max(1, (int) (height * scale)), BufferedImage.TYPE_INT_ARGB);
        Graphics2D graphics = crop.createGraphics();
        try {
            graphics.scale((double) crop.getWidth() / width, (double) crop.getHeight() / height);
            Graphics2D painter = IdeBackgroundUtil.withEditorBackground(graphics, target);
            if (painter == graphics) {
                return null;
            }
            // An opaque drawing color triggers the IDE painter. Clearing to transparent
            // preserves the configured image opacity over the webview's own chat color.
            painter.setColor(Color.WHITE);
            painter.setBackground(new Color(0, true));
            painter.clearRect(0, 0, width, height);
            return crop;
        } finally {
            graphics.dispose();
        }
    }

    static byte[] encode(BufferedImage crop) {
        ByteArrayOutputStream output = new ByteArrayOutputStream();
        try (var stream = new MemoryCacheImageOutputStream(output)) {
            if (!ImageIO.write(crop, "png", stream)) {
                return null;
            }
        } catch (IOException | RuntimeException failure) {
            LOG.debug("Unable to encode IDE background", failure);
            return null;
        }
        return output.toByteArray();
    }

    void publish(byte[] png) {
        String url = png == null ? "" : URL_PREFIX + UUID.randomUUID() + ".png";
        image = png == null ? null : new Image(url, png);
        page.send("window.onIdeBackgroundChanged?.(" + enabled + ",'" + url + "');");
    }

    byte[] imageFor(String url) {
        Image current = image;
        return current != null && current.url().equals(url) ? current.png() : null;
    }

    private void detach() {
        generation++;
        refresh.stop();
        image = null;
        if (enabled) {
            component.removeComponentListener(this);
            component.removeHierarchyBoundsListener(this);
            component.removeHierarchyListener(this);
            enabled = false;
        }
    }

    public void dispose() {
        disposed = true;
        detach();
        if (connection != null) {
            connection.disconnect();
            connection = null;
        }
        page = null;
    }
}
