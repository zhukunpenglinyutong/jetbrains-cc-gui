package com.github.claudecodegui.handler.history;

import com.github.claudecodegui.cli.CliToolId;
import com.github.claudecodegui.provider.claude.ClaudeHistoryReader;
import com.github.claudecodegui.provider.codex.CodexHistoryReader;
import com.github.claudecodegui.provider.devin.DevinHistoryReader;
import com.github.claudecodegui.provider.dsh.DshHistoryReader;
import com.github.claudecodegui.provider.gemini.GeminiHistoryReader;
import com.github.claudecodegui.provider.grok.GrokHistoryReader;
import com.github.claudecodegui.provider.kimi.KimiHistoryReader;
import com.github.claudecodegui.provider.minimax.MiniMaxHistoryReader;
import com.github.claudecodegui.provider.omp.OmpHistoryReader;
import com.github.claudecodegui.provider.opencode.OpenCodeHistoryReader;
import com.github.claudecodegui.provider.pi.PiHistoryReader;
import com.github.claudecodegui.provider.zcode.ZcodeHistoryReader;

/** History supports Claude in addition to the CLI registry. Readers are request-scoped. */
class HistoryReaders {
    static CliToolId resolveCli(String provider) {
        if (provider == null || provider.isBlank() || "claude".equals(provider)) {
            return null;
        }
        CliToolId cli = CliToolId.fromId(provider);
        if (cli == null || !cli.getId().equals(provider)) {
            throw new IllegalArgumentException("Unsupported history provider");
        }
        return cli;
    }

    ClaudeHistoryReader claude() { return new ClaudeHistoryReader(); }
    CodexHistoryReader codex() { return new CodexHistoryReader(); }
    DevinHistoryReader devin() { return new DevinHistoryReader(); }
    DshHistoryReader dsh() { return new DshHistoryReader(); }
    GeminiHistoryReader gemini() { return new GeminiHistoryReader(); }
    GrokHistoryReader grok() { return new GrokHistoryReader(); }
    KimiHistoryReader kimi() { return new KimiHistoryReader(); }
    MiniMaxHistoryReader minimax() { return new MiniMaxHistoryReader(); }
    OmpHistoryReader omp() { return new OmpHistoryReader(); }
    OpenCodeHistoryReader opencode() { return new OpenCodeHistoryReader(); }
    PiHistoryReader pi() { return new PiHistoryReader(); }
    ZcodeHistoryReader zcode() { return new ZcodeHistoryReader(); }
}
