package com.github.claudecodegui.ui.editor;

import com.intellij.ide.util.AppPropertyService;
import com.intellij.ide.util.PropertiesComponent;
import com.intellij.mock.MockProject;
import com.intellij.openapi.Disposable;
import com.intellij.openapi.util.Disposer;
import org.junit.After;
import org.junit.Test;

import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

public class SelectionFloatingToolbarControllerTest {
    private final Disposable root = Disposer.newDisposable();

    @After
    public void tearDown() {
        Disposer.dispose(root);
    }

    @Test
    public void toolbarIsOffUntilEnabledForThisProject() {
        var project = newProject();
        var toolbar = controller(project);
        assertFalse(toolbar.isEnabled());

        toolbar.setEnabled(true);
        assertTrue(toolbar.isEnabled());
        assertFalse(controller(newProject()).isEnabled());
    }

    @Test
    public void manualChoiceSurvivesControllerRecreation() {
        var project = newProject();
        controller(project).setEnabled(true);
        var reopened = controller(project);
        assertTrue(reopened.isEnabled());

        reopened.setEnabled(false);
        assertFalse(reopened.isEnabled());
        assertFalse(controller(project).isEnabled());
    }

    private MockProject newProject() {
        var project = new MockProject(null, root);
        project.registerService(PropertiesComponent.class, new AppPropertyService());
        return project;
    }

    private SelectionFloatingToolbarController controller(MockProject project) {
        var controller = new SelectionFloatingToolbarController(project);
        Disposer.register(project, controller);
        return controller;
    }
}
