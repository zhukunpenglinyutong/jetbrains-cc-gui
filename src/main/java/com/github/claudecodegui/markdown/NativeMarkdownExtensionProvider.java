package com.github.claudecodegui.markdown;

import com.intellij.openapi.application.ApplicationInfo;
import com.intellij.openapi.diagnostic.Logger;
import com.intellij.openapi.project.Project;
import com.intellij.openapi.vfs.VirtualFile;
import org.intellij.plugins.markdown.extensions.MarkdownBrowserPreviewExtension;
import org.intellij.plugins.markdown.ui.preview.BrowserPipe;
import org.intellij.plugins.markdown.ui.preview.MarkdownHtmlPanel;
import org.jetbrains.annotations.NotNull;
import org.jetbrains.annotations.Nullable;

/** Uses the IDE-owned preview; never creates another Markdown renderer/browser. */
public final class NativeMarkdownExtensionProvider implements MarkdownBrowserPreviewExtension.Provider {
    record Preview(Project project, VirtualFile file, BrowserPipe pipe) {}

    /**
     * These accessors are experimental. Skip annotations if the installed Markdown
     * plugin lacks them or returns incompatible types, leaving its own preview intact.
     */
    static @Nullable Preview resolvePreview(MarkdownHtmlPanel panel) {
        try {
            if (MarkdownHtmlPanel.class.getMethod("getProject").invoke(panel) instanceof Project project
                    && MarkdownHtmlPanel.class.getMethod("getVirtualFile").invoke(panel) instanceof VirtualFile file
                    && MarkdownHtmlPanel.class.getMethod("getBrowserPipe").invoke(panel) instanceof BrowserPipe pipe) {
                return new Preview(project, file, pipe);
            }
        } catch (ReflectiveOperationException | LinkageError e) {
            // Reflection wraps exceptions from the panel, including IDE cancellation.
            if (e.getCause() instanceof RuntimeException failure) {
                throw failure;
            }
            if (e.getCause() instanceof Error failure && !(failure instanceof LinkageError)) {
                throw failure;
            }
            Logger.getInstance(NativeMarkdownExtensionProvider.class).debug("Markdown preview API unavailable", e);
        }
        return null;
    }

    /** Package-private so the feature gate stays unit-testable without an IDE. */
    static boolean shouldCreate(MarkdownReviewConfig config) {
        return config.enabled;
    }

    @Override
    public @Nullable MarkdownBrowserPreviewExtension createBrowserExtension(@NotNull MarkdownHtmlPanel panel) {
        if (ApplicationInfo.getInstance().getBuild().getBaselineVersion() < 243) {
            return null;
        }
        Preview preview = resolvePreview(panel);
        if (preview == null) {
            return null;
        }
        if (!shouldCreate(MarkdownReviewService.getInstance(preview.project()).getConfig())) {
            // Zero overhead while the feature is off (the default): no bridge, no listeners.
            return null;
        }
        return new NativeMarkdownAnnotations(preview);
    }
}
