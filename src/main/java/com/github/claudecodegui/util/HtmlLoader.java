package com.github.claudecodegui.util;

import com.intellij.openapi.application.ApplicationInfo;
import com.intellij.openapi.diagnostic.Logger;
import com.intellij.openapi.util.registry.Registry;

import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;

/**
 * HTML loader.
 * Handles HTML file loading and IDE theme injection.
 */
public class HtmlLoader {

    private static final Logger LOG = Logger.getInstance(HtmlLoader.class);
    private static final Map<String, String> CHAT_HTML_CACHE = new ConcurrentHashMap<>();
    private static final Object CHAT_HTML_CACHE_LOCK = new Object();
    private final Class<?> resourceClass;

    public HtmlLoader(Class<?> resourceClass) {
        this.resourceClass = resourceClass;
    }

    /**
     * Load the chat interface HTML.
     * @return the HTML content, or fallback HTML if loading fails
     */
    public String loadChatHtml() {
        // Read the theme once: theme and background color are both derived from the same
        // observation, so a mid-read theme switch cannot produce a mixed dark/light injection.
        boolean isDark = ThemeConfigService.getIdeThemeConfig().get("isDark").getAsBoolean();
        String theme = isDark ? "dark" : "light";
        String bgColor = isDark ? ThemeConfigService.DARK_BG_HEX : ThemeConfigService.LIGHT_BG_HEX;
        String cacheKey = resourceClass.getName() + "\n" + theme;
        String cachedHtml = CHAT_HTML_CACHE.get(cacheKey);
        if (cachedHtml != null) {
            return cachedHtml;
        }

        // Several tabs can initialize concurrently. Serialize the one-time resource
        // transformation so a burst of tabs does not duplicate the same allocation and I/O.
        synchronized (CHAT_HTML_CACHE_LOCK) {
            cachedHtml = CHAT_HTML_CACHE.get(cacheKey);
            if (cachedHtml != null) {
                return cachedHtml;
            }

            try (InputStream is = resourceClass.getResourceAsStream("/html/claude-chat.html")) {
                if (is != null) {
                    String html = new String(is.readAllBytes(), StandardCharsets.UTF_8);

                    // Prepare the complete static page once per theme. Per-tab state is added
                    // later, after this shared result is returned.
                    html = injectIdeTheme(html, theme, bgColor, describeHost());
                    CHAT_HTML_CACHE.put(cacheKey, html);
                    return html;
                }
            } catch (Exception e) {
                LOG.error("Failed to load claude-chat.html: " + e.getMessage(), e);
            }
        }

        return generateFallbackHtml();
    }

    /**
     * Injects theme bootstrap data with one linear pass over the static document.
     *
     * The bundled JavaScript contains HTML examples, so the body lookup uses the last body
     * before the document's closing tag and cannot accidentally modify an embedded string.
     *
     * @param html the static HTML document.
     * @param theme the IDE theme name.
     * @param bgColor the startup background color, used as the CSS variable fallback.
     * @param hostInfo plugin/IDE description shown if the frontend fails to start.
     * @return the HTML with the initial theme bootstrap.
     */
    static String injectIdeTheme(String html, String theme, String bgColor, String hostInfo) {
        int htmlTagEnd = findOpeningTagEnd(html, "<html", 0);
        int headTagEnd = findOpeningTagEnd(html, "<head", htmlTagEnd + 1);
        int htmlClosingTagStart = html.lastIndexOf("</html>");
        int bodyTagEnd = findLastOpeningTagEnd(
                html, "<body", htmlClosingTagStart >= 0 ? htmlClosingTagStart : html.length());

        // Reference the chat background variable with the startup color as its fallback. An
        // inline background-color outranks the stylesheet, so a plain color would pin the page
        // root (and the area around the status panel) to the startup theme after the user picks
        // a custom chat background.
        String styleAttribute = " style=\"background-color:var(--bg-chat," + bgColor + ");\"";
        String scriptInjection = "\n    <script>window.__INITIAL_IDE_THEME__ = '"
                + theme + "';window.__CCGUI_HOST_INFO__ = '" + escapeForSingleQuotedJs(hostInfo) + "';</script>";
        StringBuilder result = new StringBuilder(html.length() + styleAttribute.length() * 2
                + scriptInjection.length());
        int cursor = 0;

        if (htmlTagEnd >= cursor) {
            result.append(html, cursor, htmlTagEnd);
            result.append(styleAttribute);
            cursor = htmlTagEnd;
        }
        if (headTagEnd >= cursor) {
            result.append(html, cursor, headTagEnd + 1);
            result.append(scriptInjection);
            cursor = headTagEnd + 1;
        }
        if (bodyTagEnd >= cursor) {
            result.append(html, cursor, bodyTagEnd);
            result.append(styleAttribute);
            cursor = bodyTagEnd;
        }
        result.append(html, cursor, html.length());

        LOG.info("Successfully injected IDE theme (inline styles): " + theme + ", background: " + bgColor);
        return result.toString();
    }

    /** Describes the plugin and host runtime for both HTML and native startup failure reports. */
    public static String describeHost() {
        StringBuilder info = new StringBuilder("CC GUI ").append(PluginMetadata.getPluginVersion());
        try {
            ApplicationInfo app = ApplicationInfo.getInstance();
            info.append(" | ").append(app.getFullApplicationName())
                    .append(" (").append(app.getBuild().asString()).append(')')
                    .append(" | JCEF out-of-process=")
                    .append(Registry.is("ide.browser.jcef.out-of-process.enabled", false));
        } catch (Exception | LinkageError e) {
            // No application in unit tests; the remaining fields are still useful.
        }
        return info.append(" | ").append(System.getProperty("os.name"))
                .append(' ').append(System.getProperty("os.version"))
                .append(" | JBR ").append(System.getProperty("java.runtime.version"))
                .toString();
    }

    private static int findOpeningTagEnd(String html, String tagPrefix, int fromIndex) {
        int tagStart = html.indexOf(tagPrefix, Math.max(0, fromIndex));
        while (tagStart >= 0) {
            int nameEnd = tagStart + tagPrefix.length();
            if (nameEnd >= html.length()
                    || Character.isWhitespace(html.charAt(nameEnd))
                    || html.charAt(nameEnd) == '>') {
                return html.indexOf('>', nameEnd);
            }
            tagStart = html.indexOf(tagPrefix, nameEnd);
        }
        return -1;
    }

    private static int findLastOpeningTagEnd(String html, String tagPrefix, int beforeIndex) {
        int tagStart = html.lastIndexOf(tagPrefix, Math.max(0, beforeIndex - 1));
        while (tagStart >= 0) {
            int nameEnd = tagStart + tagPrefix.length();
            if (nameEnd >= html.length()
                    || Character.isWhitespace(html.charAt(nameEnd))
                    || html.charAt(nameEnd) == '>') {
                return html.indexOf('>', nameEnd);
            }
            tagStart = html.lastIndexOf(tagPrefix, tagStart - 1);
        }
        return -1;
    }

    /**
     * Injects all page-start state in one rewrite of the large HTML document.
     *
     * Combining the snippets avoids creating three additional full-size strings when a tab
     * starts or a watchdog recreates the browser.
     *
     * The provider/model pair is injected so each tab can prefer the backend-restored values
     * over the shared localStorage snapshot ("model-selection-state") — without it, every tab
     * in a multi-tab setup hydrates from the same key and clobbers the per-tab provider that
     * ClaudeChatWindow.restorePersistedTabSessionState already applied to the session
     * (issue #1353). Null/empty values are injected as empty strings; the frontend treats an
     * empty string as "no backend preference" and falls back to localStorage.
     *
     * @param html the static HTML document.
     * @param provider the restored provider, or {@code null}.
     * @param model the restored model, or {@code null}.
     * @param presetIds locally available DSH preset IDs.
     * @return the HTML with all page-start state injected.
     */
    public String injectInitialPageState(
            String html,
            String provider,
            String model,
            List<String> presetIds
    ) {
        return injectInitialPageState(html, provider, model, presetIds, null, null, null);
    }

    /**
     * Same as {@link #injectInitialPageState(String, String, String, List)}, plus the chat
     * window's draft cache key. The key survives renderer/browser recreation and keeps each
     * tab's unsent draft isolated; {@code null} leaves draft persistence disabled.
     *
     * @param draftCacheKey the stable chat-window draft key, or {@code null}.
     * @return the HTML with all page-start state injected.
     */
    public String injectInitialPageState(
            String html,
            String provider,
            String model,
            List<String> presetIds,
            String draftCacheKey
    ) {
        return injectInitialPageState(html, provider, model, presetIds, null, null, draftCacheKey);
    }

    /** Adds per-tab native effort and workflow preferences before shared-storage hydration. */
    public String injectInitialPageState(
            String html,
            String provider,
            String model,
            List<String> presetIds,
            String reasoningEffort,
            Boolean claudeUltracode
    ) {
        return injectInitialPageState(html, provider, model, presetIds, reasoningEffort, claudeUltracode, null);
    }

    /** Combines per-tab native preferences with the stable draft cache identity. */
    public String injectInitialPageState(
            String html,
            String provider,
            String model,
            List<String> presetIds,
            String reasoningEffort,
            Boolean claudeUltracode,
            String draftCacheKey
    ) {
        return injectInitialPageState(
                html, provider, model, presetIds, reasoningEffort, claudeUltracode, null, draftCacheKey);
    }

    /** Combines per-tab native preferences (including Gemini sandbox toggle) with the stable draft cache identity. */
    public String injectInitialPageState(
            String html,
            String provider,
            String model,
            List<String> presetIds,
            String reasoningEffort,
            Boolean claudeUltracode,
            Boolean geminiSandbox,
            String draftCacheKey
    ) {
        return injectInitialPageState(html, provider, model, presetIds, reasoningEffort, claudeUltracode,
                geminiSandbox, draftCacheKey, null);
    }

    /** Only the replacement page may claim the previous browser's one-time draft snapshot. */
    public String injectInitialPageState(
            String html,
            String provider,
            String model,
            List<String> presetIds,
            String reasoningEffort,
            Boolean claudeUltracode,
            Boolean geminiSandbox,
            String draftCacheKey,
            java.util.UUID recoveryDraftToken
    ) {
        try {
            String safeProvider = escapeForSingleQuotedJs(provider == null ? "" : provider);
            String safeModel = escapeForSingleQuotedJs(model == null ? "" : model);
            String nativePreferences = (claudeUltracode == null ? ""
                    : "window.__INITIAL_TAB_REASONING_EFFORT__ = "
                    + (reasoningEffort == null ? "null" : "'" + escapeForSingleQuotedJs(reasoningEffort) + "'") + ";"
                    + "window.__INITIAL_TAB_CLAUDE_ULTRACODE__ = " + claudeUltracode + ";")
                    + (geminiSandbox == null ? ""
                    : "window.__INITIAL_TAB_GEMINI_SANDBOX__ = " + geminiSandbox + ";");
            StringBuilder presetValues = new StringBuilder("[");
            if (presetIds != null) {
                boolean first = true;
                for (String presetId : presetIds) {
                    if (presetId == null || presetId.isBlank()) {
                        continue;
                    }
                    if (!first) {
                        presetValues.append(',');
                    }
                    presetValues.append('\'')
                            .append(escapeForSingleQuotedJs(presetId.trim()))
                            .append('\'');
                    first = false;
                }
            }
            presetValues.append(']');

            String scriptInjection = "\n    <script>"
                    + "window.__CCG_PAGE_GENERATION__ = undefined;"
                    + "window.__CCGUI_PAGE_CONTEXT_READY__ = false;"
                    + "window.__CCGUI_PAGE_LOAD_KIND__ = undefined;"
                    + "window.__CCGUI_RECOVERY_RELOAD__ = undefined;"
                    + "window.__CCGUI_RECOVERY_STATE_APPLIED__ = false;"
                    + "</script>"
                    + "\n    <script>window.__INITIAL_DSH_PRESETS__ = "
                    + presetValues + ";</script>"
                    + "\n    <script>"
                    + "window.__INITIAL_TAB_PROVIDER__ = '" + safeProvider + "';"
                    + "window.__INITIAL_TAB_MODEL__ = '" + safeModel + "';"
                    + nativePreferences
                    + "</script>";
            if (draftCacheKey != null && !draftCacheKey.isBlank()) {
                scriptInjection += "\n    <script>window.__CCGUI_DRAFT_CACHE_KEY__ = '"
                        + escapeForSingleQuotedJs(draftCacheKey) + "';</script>";
                if (recoveryDraftToken != null) {
                    scriptInjection += "\n    <script>window.__CCGUI_RECOVERY_DRAFT_TOKEN__ = '"
                            + recoveryDraftToken + "';</script>";
                }
            }
            int headIndex = html.indexOf("<head>");
            if (headIndex != -1) {
                int insertPos = headIndex + "<head>".length();
                return html.substring(0, insertPos) + scriptInjection + html.substring(insertPos);
            }
        } catch (Exception e) {
            LOG.error("Failed to inject initial page state: " + e.getMessage(), e);
        }
        return html;
    }

    private static String escapeForSingleQuotedJs(String value) {
        // Restricted set — provider/model IDs only contain safe chars in
        // practice, but a malicious settings.json provider list could carry
        // arbitrary text. Reject the small set that can break out of the
        // single-quoted literal.
        return value
                .replace("\\", "\\\\")
                .replace("'", "\\'")
                .replace("\n", "\\n")
                .replace("\r", "\\r")
                .replace("<", "\\u003c")
                .replace(">", "\\u003e")
                .replace("\u2028", "\\u2028")   // Line separator — string-literal break in pre-ES2019 JS engines
                .replace("\u2029", "\\u2029");  // Paragraph separator — same risk
    }

    /**
     * Generate fallback HTML.
     */
    public String generateFallbackHtml() {
        return "<!DOCTYPE html>" +
            "<html>" +
            "<head>" +
            "<meta charset=\"UTF-8\">" +
            "<title>CC GUI（Claude or Codex）</title>" +
            "<style>" +
            "body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; " +
            "background: #1e1e1e; color: #fff; display: flex; align-items: center; " +
            "justify-content: center; height: 100vh; margin: 0; }" +
            ".error { text-align: center; padding: 40px; }" +
            "h1 { color: #f85149; }" +
            "</style>" +
            "</head>" +
            "<body>" +
            "<div class=\"error\">" +
            "<h1>Failed to load chat interface</h1>" +
            "<p>Please verify that the HTML resource file exists</p>" +
            "</div>" +
            "</body>" +
            "</html>";
    }
}
