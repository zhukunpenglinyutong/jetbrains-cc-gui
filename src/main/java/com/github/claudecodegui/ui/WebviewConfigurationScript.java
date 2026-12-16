package com.github.claudecodegui.ui;

import com.github.claudecodegui.util.JsUtils;

import java.util.List;

/** Builds the ordered font and language bootstrap for a single page generation. */
final class WebviewConfigurationScript {
    private WebviewConfigurationScript() {}

    static String build(
            int pageGeneration,
            String editorFontConfig,
            String uiFontConfig,
            String codeFontConfig,
            String languageConfig
    ) {
        String configurationScript = joinConfigurationInjections(buildConfigurationInjections(
                editorFontConfig, uiFontConfig, codeFontConfig, languageConfig));
        return
                "if (window.__CCG_CONFIG_GENERATION__ !== " + pageGeneration + ") {"
                + configurationScript
                + "window.__CCG_CONFIG_GENERATION__ = " + pageGeneration + ";"
                + "}";
    }

    static String joinConfigurationInjections(List<String> injections) {
        return String.join(";", injections) + ";";
    }

    static List<String> buildConfigurationInjections(
            String editorFontConfig,
            String uiFontConfig,
            String codeFontConfig,
            String languageConfig
    ) {
        String escapedUiFontConfig = JsUtils.escapeJs(uiFontConfig);
        String escapedCodeFontConfig = JsUtils.escapeJs(codeFontConfig);
        return List.of(
                String.format(
                        "if (window.applyIdeaFontConfig) { window.applyIdeaFontConfig(%s); } " +
                                "else { window.__pendingFontConfig = %s; }",
                        editorFontConfig, editorFontConfig),
                String.format(
                        "(function(){ var c = JSON.parse('%s'); " +
                                "if (window.applyUiFontConfig) { window.applyUiFontConfig(c, true); } " +
                                "else { window.__pendingUiFontConfig = c; } })()",
                        escapedUiFontConfig),
                String.format(
                        "(function(){ var c = JSON.parse('%s'); " +
                                "if (window.applyCodeFontConfig) { window.applyCodeFontConfig(c); } " +
                                "else { window.__pendingCodeFontConfig = c; } })()",
                        escapedCodeFontConfig),
                String.format(
                        "if (window.applyIdeaLanguageConfig) { window.applyIdeaLanguageConfig(%s); } " +
                                "else { window.__pendingLanguageConfig = %s; }",
                        languageConfig, languageConfig)
        );
    }
}
