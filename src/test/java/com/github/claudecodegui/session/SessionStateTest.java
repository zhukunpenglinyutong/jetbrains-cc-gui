package com.github.claudecodegui.session;

import org.junit.Assert;
import org.junit.Test;

/**
 * Regression tests for retired Claude model id migration on session state writes
 * (persisted tab / history restore self-heal) - see #1678.
 */
public class SessionStateTest {

    @Test
    public void observerSurvivesExecutionReplacement() {
        SessionState state = new SessionState();
        java.util.concurrent.atomic.AtomicInteger notifications = new java.util.concurrent.atomic.AtomicInteger();
        state.setExecutionChangeListener(notifications::incrementAndGet);
        state.beginTurn();
        SessionExecutionState old = state.getExecutionState();
        state.beginTurn();
        Assert.assertNotSame(old, state.getExecutionState());
        int before = notifications.get();
        state.getExecutionState().beginInteraction(state.getExecutionState().currentTurn(),
                SessionExecutionState.WaitReason.QUESTION);
        Assert.assertEquals(before + 1, notifications.get());
        state.setExecutionChangeListener(null);
        state.getExecutionState().beginTurn();
        Assert.assertEquals(before + 1, notifications.get());
    }

    @Test
    public void claudeWorkflowModeIsIndependentOfEffortAndCanBeDisabled() {
        SessionState state = new SessionState();
        Assert.assertFalse(state.isClaudeUltracode());
        state.setReasoningEffort("high");
        state.setClaudeUltracode(true);
        Assert.assertEquals("high", state.getReasoningEffort());
        state.setReasoningEffort("max");
        Assert.assertTrue(state.isClaudeUltracode());
        state.setClaudeUltracode(false);
        Assert.assertFalse(state.isClaudeUltracode());
        Assert.assertEquals("max", state.getReasoningEffort());
        state.setReasoningEffort("ultra");
        Assert.assertEquals("ultra", state.getReasoningEffort());
    }

    @Test
    public void setModelMigratesRetiredSonnet47ToSonnet55() {
        SessionState state = new SessionState();
        // Saved by versions <= 0.5.2 where sonnet-4-7 was the default model.
        state.setModel("claude-sonnet-4-7");
        Assert.assertEquals("claude-sonnet-5-5", state.getModel());
    }

    @Test
    public void setModelMigratesRetiredSonnet46ToSonnet55() {
        SessionState state = new SessionState();
        state.setModel("claude-sonnet-4-6");
        Assert.assertEquals("claude-sonnet-5-5", state.getModel());
    }

    @Test
    public void setModelMigratesRetiredOpus48ToOpus55() {
        SessionState state = new SessionState();
        state.setModel("claude-opus-4-8");
        Assert.assertEquals("claude-opus-5-5", state.getModel());
    }

    @Test
    public void setModelPreserves1MSuffixWhenMigrating() {
        SessionState state = new SessionState();
        state.setModel("claude-sonnet-4-7[1m]");
        Assert.assertEquals("claude-sonnet-5-5[1m]", state.getModel());
    }

    @Test
    public void setModelLeavesLiveModelsUntouched() {
        SessionState state = new SessionState();
        state.setModel("claude-sonnet-5-6");
        Assert.assertEquals("claude-sonnet-5-6", state.getModel());
        state.setModel("claude-fable-5-1[1m]");
        Assert.assertEquals("claude-fable-5-1[1m]", state.getModel());
        // claude-opus-4-6 is still live and is commonly added as a custom model.
        state.setModel("claude-opus-4-6[1m]");
        Assert.assertEquals("claude-opus-4-6[1m]", state.getModel());
    }

    @Test
    public void setModelLeavesNonClaudeAndUnknownIdsUntouched() {
        SessionState state = new SessionState();
        // Non-Claude provider models must pass through unchanged.
        state.setModel("gpt-5.6-sol");
        Assert.assertEquals("gpt-5.6-sol", state.getModel());
        state.setModel("qwen3.5-plus");
        Assert.assertEquals("qwen3.5-plus", state.getModel());
    }

    @Test
    public void freshSessionHasNoConversationId() {
        // Story 1.3 AC2/AC5: a brand-new session (new chat tab, provider
        // switch, create_new_session) starts with NO conversation id. The send
        // path then serializes it as "" and the gemini bridge omits the
        // --conversation flag, so the CLI starts a fresh conversation — no
        // residual id can ever be reused across the reset.
        Assert.assertNull(new SessionState().getSessionId());
    }

    @Test
    public void setModelHandlesNullAndBlank() {
        SessionState state = new SessionState();
        state.setModel(null);
        Assert.assertNull(state.getModel());
        // Blank input is trimmed like every other normalizeRetiredModelId path.
        state.setModel("  ");
        Assert.assertEquals("", state.getModel());
    }

    @Test
    public void nativeAutoIsAValidPermissionMode() {
        SessionState state = new SessionState();
        state.setPermissionMode("auto");
        Assert.assertEquals("auto", state.getPermissionMode());
        Assert.assertTrue(SessionState.isValidPermissionMode("auto"));
    }

    @Test
    public void unknownPermissionModeDoesNotReplaceCurrentMode() {
        SessionState state = new SessionState();
        state.setPermissionMode("auto");
        state.setPermissionMode("automatic-but-unknown");
        Assert.assertEquals("auto", state.getPermissionMode());
    }

    @Test
    public void legacyAutoEditPermissionModeMigratesToAcceptEdits() {
        SessionState state = new SessionState();
        state.setPermissionMode(" autoEdit ");
        Assert.assertEquals("acceptEdits", state.getPermissionMode());
    }

    @Test
    public void setModelVerbatimKeepsRetiredIdsForExplicitUserSelection() {
        SessionState state = new SessionState();
        // A user-defined custom model that happens to be in the retired table
        // must be stored as typed - the user chose it on purpose.
        state.setModelVerbatim("claude-opus-4-8[1m]");
        Assert.assertEquals("claude-opus-4-8[1m]", state.getModel());
        state.setModelVerbatim("  claude-sonnet-4-7  ");
        Assert.assertEquals("claude-sonnet-4-7", state.getModel());
        state.setModelVerbatim(null);
        Assert.assertNull(state.getModel());
    }

    @Test
    public void defaultModelIsTheLiveSonnet55() {
        SessionState state = new SessionState();
        // The initial value must never be a retired id (#1678).
        Assert.assertEquals("claude-sonnet-5-5", state.getModel());
    }

    @Test
    public void permissionModeWhitelistAcceptsEveryWebviewModeId() {
        // Unknown ids are silently rejected by set_mode, so any id the webview
        // offers (including the gemini sandbox posture) must be whitelisted here.
        for (String mode : new String[] {
            "default", "plan", "acceptEdits", "autoEdit", "bypassPermissions", "smol", "slow", "sandbox",
        }) {
            Assert.assertTrue("whitelist must accept " + mode, SessionState.isValidPermissionMode(mode));
        }
        Assert.assertFalse(SessionState.isValidPermissionMode(null));
        Assert.assertFalse(SessionState.isValidPermissionMode("bogus"));
    }

    @Test
    public void migratesLegacySandboxModeToIndependentGeminiSandboxToggle() {
        SessionState geminiState = new SessionState();
        geminiState.setProvider("gemini");
        geminiState.setPermissionMode("sandbox");
        Assert.assertEquals("default", geminiState.getPermissionMode());
        Assert.assertEquals(Boolean.TRUE, geminiState.getGeminiSandbox());

        SessionState claudeState = new SessionState();
        claudeState.setProvider("claude");
        claudeState.setPermissionMode("sandbox");
        Assert.assertEquals("default", claudeState.getPermissionMode());
        Assert.assertNull(claudeState.getGeminiSandbox());

        SessionState codexState = new SessionState();
        codexState.setProvider("codex");
        codexState.setPermissionMode("sandbox");
        Assert.assertEquals("default", codexState.getPermissionMode());
        Assert.assertNull(codexState.getGeminiSandbox());
    }
}
