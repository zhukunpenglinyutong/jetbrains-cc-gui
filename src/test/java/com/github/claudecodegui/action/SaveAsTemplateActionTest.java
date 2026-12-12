package com.github.claudecodegui.action;

import com.github.claudecodegui.model.SessionTemplate;
import com.github.claudecodegui.session.ClaudeSession;
import org.junit.Assert;
import org.junit.Test;

public class SaveAsTemplateActionTest {

    @Test
    public void capturesTheIndependentSandboxToggleFromTheLiveSession() {
        ClaudeSession session = new ClaudeSession(null, null, null, null);
        session.setProvider("gemini");
        session.setPermissionMode("plan");
        for (Boolean enabled : new Boolean[]{true, false}) {
            session.setGeminiSandbox(enabled);
            SessionTemplate template = SaveAsTemplateAction.createTemplate("fixture", session);
            Assert.assertEquals(enabled, template.getGeminiSandbox());
            Assert.assertEquals("plan", template.getPermissionMode());
        }
    }

    @Test
    public void handleNoActiveSessionShowsErrorDialog() {
        TrackingSaveAsTemplateAction action = new TrackingSaveAsTemplateAction();
        action.handleNoActiveSession(null);
        Assert.assertTrue(action.errorShown);
    }

    private static final class TrackingSaveAsTemplateAction extends SaveAsTemplateAction {
        private boolean errorShown = false;

        @Override
        protected void showErrorDialog(com.intellij.openapi.project.Project project, String message, String title) {
            errorShown = true;
        }
    }
}

