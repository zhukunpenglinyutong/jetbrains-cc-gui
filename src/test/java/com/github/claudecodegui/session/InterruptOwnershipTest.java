package com.github.claudecodegui.session;

import com.github.claudecodegui.provider.claude.ClaudeSDKBridge;
import com.github.claudecodegui.provider.codex.CodexSDKBridge;
import org.junit.After;
import org.junit.Test;

import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;

import static org.junit.Assert.*;

public class InterruptOwnershipTest {
    private final AtomicInteger requests = new AtomicInteger();
    private final ClaudeSession session = new ClaudeSession(null, new ClaudeSDKBridge() {
        @Override public void interruptChannel(String channelId, String sessionId, String epoch) {
            recordRequest();
        }
    }, new CodexSDKBridge() {
        @Override public void interruptChannel(String channelId) {
            recordRequest();
        }
    }, null);

    private void recordRequest() {
        assertFalse(Thread.holdsLock(session.getState().getMessageStateLock()));
        requests.incrementAndGet();
    }

    @After
    public void retireTurn() {
        session.getState().setExecutionChangeListener(null);
        session.getState().setBusy(false);
        session.getState().getExecutionState().rebind();
    }

    /** Force the ownership change after Stop captured its target but before the worker can run. */
    private void interrupt(String provider, Runnable beforeDispatch) throws Exception {
        session.setProvider(provider);
        SessionState state = session.getState();
        state.setChannelId("shared-channel");
        state.beginTurn();
        state.setExecutionChangeListener(() -> {
            if (state.getExecutionSnapshot().phase() == SessionExecutionState.Phase.STOPPING) {
                state.setExecutionChangeListener(null);
                beforeDispatch.run();
            }
        });
        session.interrupt().get(5, TimeUnit.SECONDS);
    }

    @Test
    public void delayedClaudeInterruptCannotStopANewTurnOnTheSameRuntime() throws Exception {
        interrupt("claude", session.getState()::beginTurn);
        assertEquals(SessionExecutionState.Phase.RUNNING, session.getState().getExecutionSnapshot().phase());
        assertTrue(session.getState().isBusy());
        assertEquals(0, requests.get());
    }

    @Test
    public void delayedCodexInterruptCannotStopANewTurnOnTheSameChannel() throws Exception {
        interrupt("codex", session.getState()::beginTurn);
        assertEquals(SessionExecutionState.Phase.RUNNING, session.getState().getExecutionSnapshot().phase());
        assertTrue(session.getState().isBusy());
        assertEquals(0, requests.get());
    }

    @Test
    public void delayedStopChecksTheChannelBeforeCallingTheProvider() throws Exception {
        interrupt("codex", () -> session.getState().setChannelId("replacement"));
        assertEquals(0, requests.get());
    }

    @Test
    public void theCurrentTurnStillInterruptsWithoutHoldingTheStateLock() throws Exception {
        interrupt("claude", () -> { });
        assertEquals(1, requests.get());
    }
}
