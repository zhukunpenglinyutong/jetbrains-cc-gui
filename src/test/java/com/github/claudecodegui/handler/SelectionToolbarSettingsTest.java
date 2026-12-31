package com.github.claudecodegui.handler;

import com.github.claudecodegui.handler.core.HandlerContext;
import com.github.claudecodegui.ui.editor.SelectionFloatingToolbarController;
import com.intellij.ide.util.AppPropertyService;
import com.intellij.ide.util.PropertiesComponent;
import com.intellij.mock.MockProject;
import com.intellij.openapi.Disposable;
import com.intellij.openapi.util.Disposer;
import org.junit.After;
import org.junit.Test;

import java.util.ArrayList;
import java.util.List;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

public class SelectionToolbarSettingsTest {
    private static final String OFF = "window.onSelectionFloatingToolbarChanged?.(false);";
    private static final String ON = "window.onSelectionFloatingToolbarChanged?.(true);";
    private final Disposable root = Disposer.newDisposable();

    @After
    public void tearDown() {
        Disposer.dispose(root);
    }

    @Test
    public void settingsAndMenuShareOnePreferenceAcrossTabsInTheSameProject() {
        var project = newProject();
        var menu = project.getService(SelectionFloatingToolbarController.class);
        var first = new Panel(project);
        var second = new Panel(project);
        var other = new Panel(newProject());
        first.handler.handleGetSelectionFloatingToolbar();
        second.handler.handleGetSelectionFloatingToolbar();
        other.handler.handleGetSelectionFloatingToolbar();

        first.handler.handleSetSelectionFloatingToolbar("true");
        assertTrue(menu.isEnabled());
        menu.setEnabled(false);
        assertEquals(List.of(OFF, ON, OFF), first.updates);
        assertEquals(first.updates, second.updates);
        assertEquals(List.of(OFF), other.updates);

        first.handler.dispose();
        menu.setEnabled(true);
        second.handler.handleSetSelectionFloatingToolbar("false");
        assertFalse(menu.isEnabled());
        assertEquals(List.of(OFF, ON, OFF, ON, OFF), second.updates);
        assertEquals(List.of(OFF, ON, OFF), first.updates);
    }

    @Test
    public void invalidMessagesAndDisposedPagesCannotChangeTheProjectPreference() {
        var project = newProject();
        var menu = project.getService(SelectionFloatingToolbarController.class);
        menu.setEnabled(true);
        var panel = new Panel(project);
        panel.handler.handleGetSelectionFloatingToolbar();
        assertEquals(List.of(ON), panel.updates);
        for (String value : new String[] { null, "", "FALSE", "0", "{}" }) {
            panel.handler.handleSetSelectionFloatingToolbar(value);
        }
        assertTrue(menu.isEnabled());
        panel.setDisposed(true);
        panel.handler.handleSetSelectionFloatingToolbar("false");
        assertTrue(menu.isEnabled());
    }

    private MockProject newProject() {
        var project = new MockProject(null, root);
        project.registerService(PropertiesComponent.class, new AppPropertyService());
        project.registerService(SelectionFloatingToolbarController.class, new SelectionFloatingToolbarController(project));
        return project;
    }

    private static final class Panel extends HandlerContext {
        private final List<String> updates = new ArrayList<>();
        private final ProjectConfigHandler handler = new ProjectConfigHandler(this, Runnable::run);

        private Panel(MockProject project) {
            super(project, null, null, null, null);
        }

        @Override
        public void executeJavaScriptQueued(String script) {
            updates.add(script);
        }
    }
}
