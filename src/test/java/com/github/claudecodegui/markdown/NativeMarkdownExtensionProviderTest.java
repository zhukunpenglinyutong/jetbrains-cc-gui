package com.github.claudecodegui.markdown;

import com.intellij.openapi.progress.ProcessCanceledException;
import com.intellij.openapi.project.Project;
import com.intellij.testFramework.LightVirtualFile;
import org.intellij.plugins.markdown.ui.preview.BrowserPipe;
import org.intellij.plugins.markdown.ui.preview.MarkdownHtmlPanel;
import org.junit.Test;

import java.lang.reflect.InvocationHandler;
import java.lang.reflect.Proxy;

import static org.junit.Assert.*;

public class NativeMarkdownExtensionProviderTest {
    @Test
    public void resolvesTheInstalledMarkdownPreviewApi() {
        Project project = proxy(Project.class, (self, method, args) -> null);
        var file = new LightVirtualFile("plan.md");
        BrowserPipe pipe = proxy(BrowserPipe.class, (self, method, args) -> null);
        MarkdownHtmlPanel panel = proxy(MarkdownHtmlPanel.class, (self, method, args) -> switch (method.getName()) {
            case "getProject" -> project;
            case "getVirtualFile" -> file;
            case "getBrowserPipe" -> pipe;
            default -> throw new AssertionError(method);
        });

        var preview = NativeMarkdownExtensionProvider.resolvePreview(panel);
        assertNotNull(preview);
        assertSame(project, preview.project());
        assertSame(file, preview.file());
        assertSame(pipe, preview.pipe());
    }

    @Test
    public void skipsPanelsWithoutPreviewAccess() {
        MarkdownHtmlPanel panel = proxy(MarkdownHtmlPanel.class, (self, method, args) -> null);
        assertNull(NativeMarkdownExtensionProvider.resolvePreview(panel));
        MarkdownHtmlPanel incompatible = proxy(MarkdownHtmlPanel.class, (self, method, args) -> {
            throw new AbstractMethodError(method.getName());
        });
        assertNull(NativeMarkdownExtensionProvider.resolvePreview(incompatible));
    }

    @Test
    public void preservesCancellationFromThePanel() {
        var cancellation = new ProcessCanceledException();
        MarkdownHtmlPanel panel = proxy(MarkdownHtmlPanel.class, (self, method, args) -> {
            throw cancellation;
        });
        assertSame(cancellation, assertThrows(ProcessCanceledException.class,
                () -> NativeMarkdownExtensionProvider.resolvePreview(panel)));
    }

    private static <T> T proxy(Class<T> api, InvocationHandler handler) {
        return api.cast(Proxy.newProxyInstance(api.getClassLoader(), new Class<?>[]{api}, handler));
    }

    @Test
    public void createsTheBridgeOnlyWhenAnnotationsAreEnabled() {
        MarkdownReviewConfig disabled = new MarkdownReviewConfig();
        assertFalse(NativeMarkdownExtensionProvider.shouldCreate(disabled));
        MarkdownReviewConfig enabled = new MarkdownReviewConfig();
        enabled.enabled = true;
        assertTrue(NativeMarkdownExtensionProvider.shouldCreate(enabled));
    }
}
