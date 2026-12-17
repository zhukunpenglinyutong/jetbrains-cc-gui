package com.github.claudecodegui.ui;

import com.intellij.ide.ui.UISettingsListener;
import com.intellij.ide.util.AppPropertyService;
import com.intellij.ide.util.PropertiesComponent;
import com.intellij.mock.MockApplication;
import com.intellij.openapi.application.ApplicationManager;
import com.intellij.openapi.util.Disposer;
import org.junit.Test;
import org.xml.sax.InputSource;

import javax.imageio.ImageIO;
import javax.swing.JPanel;
import javax.swing.SwingUtilities;
import javax.xml.xpath.XPathFactory;
import java.awt.image.BufferedImage;
import java.io.ByteArrayInputStream;
import java.util.ArrayList;
import java.util.List;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

public class IdeBackgroundTest {
    private static final String OFF = "window.onIdeBackgroundChanged?.(false,'');";
    private static final String ON_WITHOUT_IMAGE = "window.onIdeBackgroundChanged?.(true,'');";

    @Test
    public void listensForUiChangesWithoutAccessingTheInternalTopic() throws Exception {
        var xpath = XPathFactory.newInstance().newXPath();
        String listener = xpath.evaluate(
                "/idea-plugin/applicationListeners/listener[@topic='" + UISettingsListener.class.getName() + "']/@class",
                new InputSource("src/main/resources/META-INF/plugin.xml"));
        assertEquals(IdeBackground.SettingsListener.class.getName(), listener);
        assertTrue(UISettingsListener.class.isAssignableFrom(IdeBackground.SettingsListener.class));
    }

    @Test
    public void preferenceIsSharedButImagesArePrivateAndExpireOnDisableOrDisposal() throws Exception {
        SwingUtilities.invokeAndWait(() -> {
            var firstPanel = new JPanel();
            var first = new IdeBackground(null, firstPanel);
            var second = new IdeBackground(null, new JPanel());
            var root = Disposer.newDisposable();
            var previous = ApplicationManager.getApplication();
            var app = new MockApplication(root) {
                @Override
                public void invokeLater(Runnable task) {
                    task.run();
                }
            };
            try {
                ApplicationManager.setApplication(app);
                app.registerService(PropertiesComponent.class, new AppPropertyService());
                List<String> firstReplies = new ArrayList<>();
                List<String> secondReplies = new ArrayList<>();
                int initialListeners = firstPanel.getComponentListeners().length;
                first.sync(null, firstReplies::add);
                assertEquals(List.of(OFF), firstReplies);
                assertEquals(initialListeners, firstPanel.getComponentListeners().length);

                first.sync(true, firstReplies::add);
                assertEquals(ON_WITHOUT_IMAGE, firstReplies.get(1));
                assertEquals(initialListeners + 1, firstPanel.getComponentListeners().length);
                second.sync(null, secondReplies::add);
                assertEquals(List.of(ON_WITHOUT_IMAGE), secondReplies);

                byte[] png = IdeBackground.encode(new BufferedImage(4, 4, BufferedImage.TYPE_INT_ARGB));
                first.publish(png);
                String url = firstReplies.get(2).split("'")[1];
                assertTrue(url.startsWith(IdeBackground.URL_PREFIX));
                assertArrayEquals(png, first.imageFor(url));
                assertNull(first.imageFor(url + "?other"));
                assertNull(second.imageFor(url));
                second.sync(false, secondReplies::add);
                assertEquals(OFF, firstReplies.get(3));
                assertNull(first.imageFor(url));
                assertEquals(initialListeners, firstPanel.getComponentListeners().length);

                first.sync(true, firstReplies::add);
                first.publish(png);
                String replacement = firstReplies.get(5).split("'")[1];
                assertNull(first.imageFor(url));
                first.dispose();
                assertNull(first.imageFor(replacement));
                assertEquals(initialListeners, firstPanel.getComponentListeners().length);
                second.sync(false, secondReplies::add);
                assertEquals(6, firstReplies.size());
            } finally {
                first.dispose();
                second.dispose();
                ApplicationManager.setApplication(previous);
                Disposer.dispose(root);
            }
        });
    }

    @Test
    public void absentPainterDoesNotCaptureThePanelItself() throws Exception {
        SwingUtilities.invokeAndWait(() -> {
            JPanel panel = new JPanel();
            assertNull(IdeBackground.paintWallpaper(panel));
            panel.setSize(250, 450);
            assertNull(IdeBackground.paintWallpaper(panel));
        });
    }

    @Test
    public void pngRetainsWallpaperOpacityAndTransparentAreas() throws Exception {
        var crop = new BufferedImage(2, 2, BufferedImage.TYPE_INT_ARGB);
        crop.setRGB(1, 0, 0x4dff0000);
        var restored = ImageIO.read(new ByteArrayInputStream(IdeBackground.encode(crop)));
        assertEquals(0x4dff0000, restored.getRGB(1, 0));
        assertEquals(0, restored.getRGB(0, 0));
    }
}
