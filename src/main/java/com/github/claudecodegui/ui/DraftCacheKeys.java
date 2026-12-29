package com.github.claudecodegui.ui;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import com.intellij.ide.util.PropertiesComponent;

import java.util.ArrayDeque;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.function.Predicate;
import java.util.function.Supplier;

/**
 * Only the tab UUID is saved with the project. Draft contents stay on the client.
 * The installation scope separates different Gateway hosts sharing a client's storage.
 */
public final class DraftCacheKeys {

    private static final String SCOPE_PROPERTY = "ccgui.draftCacheScope";
    private static final int MAX_RECENT_CLOSURES = 32; // Matches DRAFT_MAX_ENTRIES on the client.
    private static final DraftCacheKeys INSTANCE = new DraftCacheKeys(DraftCacheKeys::loadPersistentScope);

    private final Supplier<String> scopeLoader;
    private final Map<String, Registration> openWindows = new ConcurrentHashMap<>();
    // Repeat recent closures on page readiness. A closing tab can have no ready peer.
    private final ArrayDeque<String> recentlyClosed = new ArrayDeque<>();
    private volatile String scope;

    public static final class Registration {
        private final String id;
        private final String key;
        private final Predicate<String> pruner;

        private Registration(String id, String key, Predicate<String> pruner) {
            this.id = id;
            this.key = key;
            this.pruner = pruner;
        }

        public String id() { return id; }
        public String key() { return key; }
    }

    DraftCacheKeys(Supplier<String> scopeLoader) {
        this.scopeLoader = scopeLoader;
    }

    public static DraftCacheKeys getInstance() {
        return INSTANCE;
    }

    /** Duplicate saved IDs must never give two live editors the same draft. */
    public Registration register(String projectHash, String restoredId, Predicate<String> pruner) {
        String prefix = scope() + ":tab:" + projectHash + ":";
        String id = validId(restoredId) ? restoredId : UUID.randomUUID().toString();
        while (true) {
            Registration tab = new Registration(id, prefix + id, pruner);
            synchronized (recentlyClosed) {
                if (!recentlyClosed.contains(tab.key) && openWindows.putIfAbsent(tab.key, tab) == null) {
                    return tab;
                }
            }
            id = UUID.randomUUID().toString();
        }
    }

    private static boolean validId(String id) {
        if (id == null || id.length() != 36) {
            return false;
        }
        try {
            return UUID.fromString(id).toString().equals(id);
        } catch (IllegalArgumentException ignored) {
            return false;
        }
    }

    /** Releasing a project on IDE shutdown is not a request to discard its drafts. */
    public void unregister(Registration tab, boolean explicitlyClosed) {
        synchronized (recentlyClosed) {
            if (tab == null || !openWindows.remove(tab.key, tab) || !explicitlyClosed) {
                return;
            }
            recentlyClosed.addLast(tab.key);
            if (recentlyClosed.size() > MAX_RECENT_CLOSURES) {
                recentlyClosed.removeFirst();
            }
        }
        String request = openWindowsJson();
        for (Registration remaining : openWindows.values()) {
            if (remaining.pruner.test(request)) {
                return;
            }
        }
    }

    public String openWindowsJson() {
        // The page can receive this list after another window has registered and saved its draft.
        long capturedAt = System.currentTimeMillis();
        JsonArray open = new JsonArray();
        openWindows.keySet().forEach(open::add);
        JsonObject request = new JsonObject();
        request.addProperty("scope", scope() + ":");
        request.add("open", open);
        request.addProperty("capturedAt", capturedAt);
        synchronized (recentlyClosed) {
            JsonArray closed = new JsonArray();
            recentlyClosed.forEach(closed::add);
            request.add("closed", closed);
        }
        return request.toString();
    }

    private String scope() {
        String current = scope;
        if (current != null) {
            return current;
        }
        synchronized (this) {
            if (scope == null) {
                scope = scopeLoader.get();
            }
            return scope;
        }
    }

    private static String loadPersistentScope() {
        PropertiesComponent properties = PropertiesComponent.getInstance();
        String stored = properties.getValue(SCOPE_PROPERTY);
        if (stored == null || stored.isBlank()) {
            stored = UUID.randomUUID().toString();
            properties.setValue(SCOPE_PROPERTY, stored);
        }
        return stored;
    }
}
