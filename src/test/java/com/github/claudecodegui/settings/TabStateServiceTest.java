package com.github.claudecodegui.settings;

import com.intellij.util.xmlb.XmlSerializer;
import org.junit.Test;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;

public class TabStateServiceTest {
    @Test
    public void openingAChatDuringStartupKeepsTheSlotsThatHaveNotLoadedYet() {
        TabStateService service = new TabStateService();
        service.saveTabCount(3);
        for (int i = 0; i < 3; i++) {
            var tab = new TabStateService.TabSessionState();
            tab.draftId = "saved-" + i;
            service.saveTabSessionState(i, tab);
        }
        // Only the loading panel exists when an IDE action creates the second tab.
        service.onTabAdded(1, null);
        var fresh = new TabStateService.TabSessionState();
        fresh.draftId = "new";
        service.saveTabSessionState(1, fresh);
        assertEquals(4, service.getTabCount());
        service.onTabAdded(2, "saved-1");
        assertEquals(4, service.getTabCount());
        assertEquals("saved-0", service.getTabSessionState(0).draftId);
        assertEquals("new", service.getTabSessionState(1).draftId);
        assertEquals("saved-1", service.getTabSessionState(2).draftId);
        assertEquals("saved-2", service.getTabSessionState(3).draftId);
    }

    @Test
    public void detachedDraftsKeepTheirBindingWhenOtherTabsAreCreatedClosedOrReattached() {
        TabStateService service = new TabStateService();
        service.saveTabCount(3);
        for (int i = 0; i < 3; i++) {
            var tab = new TabStateService.TabSessionState();
            tab.draftId = "draft-" + i;
            service.saveTabSessionState(i, tab);
            service.saveTabName(i, "tab-" + i);
        }
        service.onTabDetached(1);
        assertEquals(2, service.getDockedTabCount());
        assertEquals("draft-2", service.getTabSessionState(1).draftId);
        assertEquals(2, service.detachedTabIndex("draft-1"));
        service.onTabAdded(2, null);
        var fresh = new TabStateService.TabSessionState();
        fresh.draftId = "fresh";
        service.saveTabSessionState(2, fresh);
        assertEquals(4, service.getTabCount());
        assertEquals(3, service.detachedTabIndex("draft-1"));
        service.onTabRemoved(0);
        assertEquals(2, service.detachedTabIndex("draft-1"));
        service.onTabAdded(1, "draft-1");
        assertEquals(3, service.getDockedTabCount());
        assertEquals(-1, service.detachedTabIndex("draft-1"));
        assertEquals("draft-2", service.getTabSessionState(0).draftId);
        assertEquals("tab-1", service.getTabName(1));
        assertEquals("draft-1", service.getTabSessionState(1).draftId);
        assertEquals("fresh", service.getTabSessionState(2).draftId);
        service.onTabDetached(0);
        service.onDetachedTabClosed("draft-2");
        assertEquals(2, service.getTabCount());
        assertEquals("draft-1", service.getTabSessionState(0).draftId);
        assertEquals("fresh", service.getTabSessionState(1).draftId);
    }

    @Test
    public void unsentDraftIdsSurviveTabRemovalAndRestartEvenWithoutASessionId() {
        TabStateService service = new TabStateService();
        service.saveTabCount(3);
        for (int i = 0; i < 3; i++) {
            var tab = new TabStateService.TabSessionState();
            tab.sessionId = i == 2 ? null : "same-history";
            tab.draftId = "draft-" + i;
            service.saveTabSessionState(i, tab);
        }
        service.onTabRemoved(0);
        TabStateService restored = new TabStateService();
        restored.loadState(XmlSerializer.deserialize(
                XmlSerializer.serialize(service.getState()), TabStateService.State.class));
        assertEquals("draft-1", restored.getTabSessionState(0).draftId);
        assertEquals("draft-2", restored.getTabSessionState(1).draftId);
    }

    @Test
    public void supplierBindingsSurviveTabCopyAndProjectXmlRestore() {
        TabStateService service = new TabStateService();
        TabStateService.TabSessionState snapshot = new TabStateService.TabSessionState();
        snapshot.claudeSupplierId = "claude-a";
        snapshot.codexSupplierId = "codex-b";
        snapshot.explicitCodexSupplier = false;
        service.saveTabSessionState(0, snapshot);
        snapshot.claudeSupplierId = "unrelated";
        TabStateService restored = new TabStateService();
        restored.loadState(XmlSerializer.deserialize(XmlSerializer.serialize(service.getState()), TabStateService.State.class));
        assertEquals("claude-a", restored.getTabSessionState(0).claudeSupplierId);
        assertEquals(Boolean.FALSE, restored.getTabSessionState(0).explicitCodexSupplier);
        assertEquals("codex-b", restored.getTabSessionState(0).codexSupplierId);
    }

    /** Unread belongs to a session snapshot and survives copying and project XML reload. */
    @Test
    public void preservesUnreadAcrossSnapshotCopiesAndProjectRestart() {
        TabStateService service = new TabStateService();
        TabStateService.TabSessionState session = new TabStateService.TabSessionState();
        session.sessionId = "unread-session";
        session.unread = true;
        service.saveTabSessionState(0, session);
        session.unread = false;
        assertTrue(service.getTabSessionState(0).unread);
        TabStateService restored = new TabStateService();
        restored.loadState(XmlSerializer.deserialize(
                XmlSerializer.serialize(service.getState()), TabStateService.State.class));
        assertTrue(restored.getTabSessionState(0).unread);
    }

    /** A tab on "Ask" that came back on OMP's own setting would run tools without approval. */
    @Test
    public void preservesOmpApprovalModeAcrossSnapshotCopiesAndProjectRestart() {
        TabStateService service = new TabStateService();
        TabStateService.TabSessionState session = new TabStateService.TabSessionState();
        session.sessionId = "omp-session";
        session.ompApprovalMode = "always-ask";
        service.saveTabSessionState(0, session);
        session.ompApprovalMode = "yolo";
        assertEquals("always-ask", service.getTabSessionState(0).ompApprovalMode);
        TabStateService restored = new TabStateService();
        restored.loadState(XmlSerializer.deserialize(
                XmlSerializer.serialize(service.getState()), TabStateService.State.class));
        assertEquals("always-ask", restored.getTabSessionState(0).ompApprovalMode);
    }

    /** Existing installations have no selected index and keep the first-tab fallback. */
    @Test
    public void legacyStateDefaultsToTheFirstTab() {
        assertEquals(0, new TabStateService().getSelectedTabIndex());
    }

    /** Verify the actual XML state format preserves selection across IDE restarts. */
    @Test
    public void restoresSelectionFromSerializedProjectState() {
        TabStateService service = new TabStateService();
        service.saveTabCount(4);
        service.saveSelectedTabIndex(3);
        TabStateService restored = new TabStateService();
        restored.loadState(XmlSerializer.deserialize(
                XmlSerializer.serialize(service.getState()), TabStateService.State.class));
        assertEquals(4, restored.getTabCount());
        assertEquals(3, restored.getSelectedTabIndex());
    }

    /** Closing an earlier tab must keep the selected conversation, including its session binding. */
    @Test
    public void closingEarlierTabKeepsTheSameConversationSelected() {
        TabStateService service = new TabStateService();
        service.saveTabCount(4);
        service.saveSelectedTabIndex(3);
        TabStateService.TabSessionState session = new TabStateService.TabSessionState();
        session.sessionId = "selected-session";
        service.saveTabSessionState(3, session);
        service.onTabRemoved(1);
        assertEquals(2, service.getSelectedTabIndex());
        assertEquals("selected-session", service.getTabSessionState(2).sessionId);
    }

    /** Closing the last selected tab falls back to the nearest surviving tab. */
    @Test
    public void closingSelectedLastTabClampsToThePreviousTab() {
        TabStateService service = new TabStateService();
        service.saveTabCount(3);
        service.saveSelectedTabIndex(2);
        service.onTabRemoved(2);
        assertEquals(1, service.getSelectedTabIndex());
        service.onTabRemoved(1);
        assertEquals(0, service.getSelectedTabIndex());
    }

    /** Stale or damaged selection must not index beyond the restored content array. */
    @Test
    public void clampsStoredAndNewSelectionsToSurvivingTabs() {
        TabStateService service = new TabStateService();
        TabStateService.State state = new TabStateService.State();
        state.tabCount = 3;
        state.selectedTabIndex = 30;
        service.loadState(state);
        assertEquals(2, service.getSelectedTabIndex());
        service.saveSelectedTabIndex(-1);
        assertEquals(0, service.getSelectedTabIndex());
    }

    /** Clearing saved workspace state also clears its selection. */
    @Test
    public void clearingWorkspaceResetsSelection() {
        TabStateService service = new TabStateService();
        service.saveTabCount(3);
        service.saveSelectedTabIndex(2);
        service.clearAllTabNames();
        assertEquals(0, service.getSelectedTabIndex());
    }
}
