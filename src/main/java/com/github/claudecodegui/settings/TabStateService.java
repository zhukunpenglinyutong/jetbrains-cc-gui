package com.github.claudecodegui.settings;

import com.intellij.openapi.components.*;
import com.intellij.openapi.diagnostic.Logger;
import com.intellij.openapi.project.Project;
import org.jetbrains.annotations.NotNull;
import org.jetbrains.annotations.Nullable;

import java.util.HashMap;
import java.util.HashSet;
import java.util.Map;
import java.util.Set;

/**
 * Tab State Persistence Service.
 * Saves and restores custom tab names plus per-tab session binding state.
 */
@State(
    name = "ClaudeCodeTabState",
    storages = @Storage("claudeCodeTabState.xml")
)
@Service(Service.Level.PROJECT)
public final class TabStateService implements PersistentStateComponent<TabStateService.State> {

    private static final Logger LOG = Logger.getInstance(TabStateService.class);

    private State myState = new State();
    // Floating tabs occupy the tail of the persisted list and reopen docked on restart.
    private final Set<String> detached = new HashSet<>();

    public static TabStateService getInstance(@NotNull Project project) {
        return project.getService(TabStateService.class);
    }

    @Override
    public @Nullable State getState() {
        return myState;
    }

    @Override
    public void loadState(@NotNull State state) {
        myState = state;
        if (myState.tabNames == null) {
            myState.tabNames = new HashMap<>();
        }
        if (myState.tabSessions == null) {
            myState.tabSessions = new HashMap<>();
        }
        LOG.info("[TabStateService] Loaded tab state with " + myState.tabNames.size()
                + " tab names and " + myState.tabSessions.size() + " tab sessions");
    }

    /**
     * Save a tab name.
     * @param tabIndex the tab index
     * @param tabName the tab name
     */
    public void saveTabName(int tabIndex, String tabName) {
        if (tabName != null && !tabName.trim().isEmpty()) {
            myState.tabNames.put(tabIndex, tabName);
            LOG.info("[TabStateService] Saved tab name: index=" + tabIndex + ", name=" + tabName);
        }
    }

    /**
     * Get a tab name.
     * @param tabIndex the tab index
     * @return the tab name, or null if not set
     */
    @Nullable
    public String getTabName(int tabIndex) {
        return myState.tabNames.get(tabIndex);
    }

    /**
     * Save or update session binding state for a tab.
     */
    public void saveTabSessionState(int tabIndex, @Nullable TabSessionState sessionState) {
        if (sessionState == null) {
            myState.tabSessions.remove(tabIndex);
            LOG.info("[TabStateService] Cleared tab session state: index=" + tabIndex);
            return;
        }
        myState.tabSessions.put(tabIndex, sessionState.copy());
        LOG.info("[TabStateService] Saved tab session state: index=" + tabIndex
                + ", provider=" + sessionState.provider
                + ", sessionId=" + sessionState.sessionId
                + ", cwd=" + sessionState.cwd + ")");
    }

    /**
     * Get session binding state for a tab.
     */
    @Nullable
    public TabSessionState getTabSessionState(int tabIndex) {
        TabSessionState state = myState.tabSessions.get(tabIndex);
        return state != null ? state.copy() : null;
    }

    /**
     * Remove a tab name and session state.
     * @param tabIndex the tab index
     */
    public void removeTabName(int tabIndex) {
        myState.tabNames.remove(tabIndex);
        myState.tabSessions.remove(tabIndex);
        LOG.info("[TabStateService] Removed tab state for index: " + tabIndex);
    }

    /**
     * Get all tab names.
     * @return a map from tab index to tab name
     */
    public Map<Integer, String> getAllTabNames() {
        return new HashMap<>(myState.tabNames);
    }

    /**
     * Clear all tab names and session state.
     */
    public void clearAllTabNames() {
        detached.clear();
        myState.tabNames.clear();
        myState.tabSessions.clear();
        myState.selectedTabIndex = 0;
        LOG.info("[TabStateService] Cleared all tab names and session state");
    }

    public int getDockedTabCount() {
        return Math.max(1, myState.tabCount - detached.size());
    }

    public int detachedTabIndex(String draftId) {
        if (detached.contains(draftId)) {
            for (var entry : myState.tabSessions.entrySet()) {
                if (draftId.equals(entry.getValue().draftId)) {
                    return entry.getKey();
                }
            }
        }
        return -1;
    }

    /** Keep docked indexes aligned with ContentManager while a tab has no Content. */
    public void onTabDetached(int index) {
        TabSessionState tab = myState.tabSessions.get(index);
        if (tab != null && tab.draftId != null && detached.add(tab.draftId)) {
            moveTab(index, getTabCount() - 1);
        }
    }

    public void onTabAdded(int index, @Nullable String existingDraftId) {
        if (index < 0) {
            return;
        }
        if (existingDraftId != null) {
            // Both restored and reattached tabs already have a slot.
            int previous = detachedTabIndex(existingDraftId);
            if (previous >= 0) {
                detached.remove(existingDraftId);
                moveTab(previous, index);
            }
            return;
        }
        // The IDE can insert a chat before floating tabs or tabs still waiting for startup.
        int last = Math.max(index, myState.tabCount);
        if (last > index) {
            removeTabName(last);
            moveTab(last, index);
        }
        saveTabCount(last + 1);
    }

    public void onDetachedTabClosed(String draftId) {
        int index = detachedTabIndex(draftId);
        if (index >= 0) {
            detached.remove(draftId);
            onTabRemoved(index);
        }
    }

    private void moveTab(int from, int to) {
        moveEntry(myState.tabNames, from, to);
        moveEntry(myState.tabSessions, from, to);
    }

    private static <T> void moveEntry(Map<Integer, T> slots, int from, int to) {
        T moved = slots.remove(from);
        int step = Integer.compare(to, from);
        for (int index = from; index != to; index += step) {
            T next = slots.remove(index + step);
            if (next != null) {
                slots.put(index, next);
            }
        }
        if (moved != null) {
            slots.put(to, moved);
        }
    }

    /**
     * Update tab indexes when a tab is removed (re-maps all indexes accordingly).
     * @param removedIndex the index of the removed tab
     */
    public void onTabRemoved(int removedIndex) {
        myState.tabNames.remove(removedIndex);
        myState.tabSessions.remove(removedIndex);

        Map<Integer, String> newTabNames = new HashMap<>();
        for (Map.Entry<Integer, String> entry : myState.tabNames.entrySet()) {
            int oldIndex = entry.getKey();
            if (oldIndex > removedIndex) {
                newTabNames.put(oldIndex - 1, entry.getValue());
            } else {
                newTabNames.put(oldIndex, entry.getValue());
            }
        }
        myState.tabNames = newTabNames;

        Map<Integer, TabSessionState> newTabSessions = new HashMap<>();
        for (Map.Entry<Integer, TabSessionState> entry : myState.tabSessions.entrySet()) {
            int oldIndex = entry.getKey();
            if (oldIndex > removedIndex) {
                newTabSessions.put(oldIndex - 1, entry.getValue());
            } else {
                newTabSessions.put(oldIndex, entry.getValue());
            }
        }
        myState.tabSessions = newTabSessions;

        if (myState.tabCount > 0) {
            myState.tabCount--;
        }
        // Keep the same conversation selected when an earlier tab is closed.
        if (myState.selectedTabIndex > removedIndex) {
            myState.selectedTabIndex--;
        }
        myState.selectedTabIndex = getSelectedTabIndex();

        LOG.info("[TabStateService] Updated tab indexes after removal of index: " + removedIndex
                + ", new count: " + myState.tabCount);
    }

    /**
     * Save the tab count.
     * @param count the number of tabs
     */
    public void saveTabCount(int count) {
        myState.tabCount = count;
        LOG.info("[TabStateService] Saved tab count: " + count);
    }

    /**
     * Get the tab count.
     * @return the number of tabs, defaults to 1
     */
    public int getTabCount() {
        return Math.max(1, myState.tabCount);
    }

    /** Persist selection per project, independently of browser storage or page recreation. */
    public void saveSelectedTabIndex(int index) {
        myState.selectedTabIndex = Math.max(0, Math.min(index, getTabCount() - 1));
    }

    public int getSelectedTabIndex() {
        return Math.max(0, Math.min(myState.selectedTabIndex, getTabCount() - 1));
    }

    /**
     * Per-tab persisted session snapshot.
     */
    public static class TabSessionState {
        /**
         * Project base path that owns this session binding.
         */
        public String projectPath;
        public String provider;
        public String sessionId;
        public String cwd;
        public String model;
        public String permissionMode;
        public String reasoningEffort;
        public String claudeSupplierId;
        public String codexSupplierId;
        /** OMP approval mode chosen in this tab; empty or null follows OMP's own setting. */
        public String ompApprovalMode;
        /** SSH connection the session runs on; empty or null runs on this machine. */
        public String remoteTargetId;
        public boolean unread;
        public boolean claudeUltracode;
        public Boolean geminiSandbox;
        public String reviewTargetId;
        /** Opaque client-side draft owner. Never persist input text in project XML. */
        public String draftId;

        public TabSessionState copy() {
            TabSessionState copy = new TabSessionState();
            copy.projectPath = this.projectPath;
            copy.provider = this.provider;
            copy.sessionId = this.sessionId;
            copy.cwd = this.cwd;
            copy.model = this.model;
            copy.permissionMode = this.permissionMode;
            copy.reasoningEffort = this.reasoningEffort;
            copy.claudeSupplierId = this.claudeSupplierId;
            copy.codexSupplierId = this.codexSupplierId;
            copy.ompApprovalMode = this.ompApprovalMode;
            copy.remoteTargetId = this.remoteTargetId;
            copy.unread = this.unread;
            copy.claudeUltracode = this.claudeUltracode;
            copy.geminiSandbox = this.geminiSandbox;
            copy.reviewTargetId = this.reviewTargetId;
            copy.draftId = this.draftId;
            return copy;
        }
    }

    /**
     * Persistent state class.
     */
    public static class State {
        /**
         * Map from tab index to tab name.
         */
        public Map<Integer, String> tabNames = new HashMap<>();

        /**
         * Map from tab index to tab session state.
         */
        public Map<Integer, TabSessionState> tabSessions = new HashMap<>();

        /**
         * Number of tabs.
         */
        public int tabCount = 1;
        public int selectedTabIndex = 0;
    }
}
