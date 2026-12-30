package com.github.claudecodegui.provider.codex;

import com.github.claudecodegui.cache.SessionIndexManager;
import com.google.gson.Gson;

import java.nio.file.Path;

/** Exercise the real reader without touching the developer's sessions or disk index. */
public final class IsolatedCodexHistoryReader extends CodexHistoryReader {
    public IsolatedCodexHistoryReader(Path codexHome, SessionIndexManager index) {
        super(codexHome.resolve("sessions"), new Gson(), index);
    }
}
