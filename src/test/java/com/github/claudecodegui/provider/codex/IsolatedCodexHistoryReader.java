package com.github.claudecodegui.provider.codex;

import com.github.claudecodegui.cache.SessionIndexManager;
import com.google.gson.Gson;

import java.nio.file.Path;

/** Exercise the real reader without touching the developer's sessions or disk index. */
public final class IsolatedCodexHistoryReader extends CodexHistoryReader {
    public IsolatedCodexHistoryReader(Path home, SessionIndexManager index) {
        super(home.resolve(".codex/sessions"), new Gson(), index);
    }
}
