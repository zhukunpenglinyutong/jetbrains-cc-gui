package com.github.claudecodegui.session;

import com.github.claudecodegui.handler.core.HandlerContext;
import com.intellij.util.Alarm;
import org.junit.Test;

import java.util.ArrayList;
import java.util.List;
import java.util.function.LongConsumer;

import static org.junit.Assert.assertEquals;

/** Exercise the actual delivery callbacks, deferring only snapshot serialization. */
public class SessionCallbackAdapterOwnershipTest {
    private static final class DelayedSnapshots extends StreamMessageCoalescer {
        final List<LongConsumer> completions = new ArrayList<>();
        Runnable duringCheck = () -> { };

        @Override public boolean isSnapshotBuildPending() {
            duringCheck.run();
            return false;
        }

        DelayedSnapshots() {
            super(new JsCallbackTarget() {
                @Override public boolean callJavaScript(String name, String... args) { return true; }
                @Override public boolean isDisposed() { return false; }
                @Override public HandlerContext getHandlerContext() { return null; }
            });
        }

        @Override
        public void flush(List<ClaudeSession.Message> messages, LongConsumer afterFlush) {
            completions.add(afterFlush);
        }
    }

    private static final class ManualAlarm extends Alarm {
        Runnable pending;

        ManualAlarm() {
            super(Alarm.ThreadToUse.SWING_THREAD);
        }

        @Override public void addRequest(Runnable task, int delayMillis) { pending = task; }
        @Override public int cancelAllRequests() {
            boolean hadTask = pending != null;
            pending = null;
            return hadTask ? 1 : 0;
        }
    }

    private static final class Fixture implements AutoCloseable {
        final DelayedSnapshots snapshots = new DelayedSnapshots();
        final List<String> starts = new ArrayList<>();
        final List<List<String>> ends = new ArrayList<>();
        final List<String> loading = new ArrayList<>();
        final List<String> events = new ArrayList<>();
        Runnable duringEnd = () -> { };
        final SessionCallbackAdapter adapter = new SessionCallbackAdapter(snapshots, (name, args) -> {
            events.add(name + ":" + String.join(",", args));
            if ("onStreamStart".equals(name)) starts.add(args[3]);
            if ("showLoading".equals(name)) loading.add(args[0]);
            if ("onStreamEnd".equals(name)) {
                ends.add(List.of(args));
                duringEnd.run();
            }
        }, null, () -> true, null);

        ManualAlarm injectAlarm() throws ReflectiveOperationException {
            // The standalone test VM has no IntelliJ application to drain the Swing alarm.
            var field = SessionCallbackAdapter.class.getDeclaredField("streamEndFallbackAlarm");
            field.setAccessible(true);
            ((Alarm) field.get(adapter)).dispose();
            ManualAlarm alarm = new ManualAlarm();
            field.set(adapter, alarm);
            return alarm;
        }

        @Override public void close() {
            adapter.dispose();
            snapshots.dispose();
        }
    }

    @Test
    public void rejectsDelayedCompletionAndTagsOnlyTheOwningStream() {
        try (Fixture f = new Fixture()) {
            f.adapter.onStreamStart();
            f.adapter.onStreamEnd();
            f.adapter.onStreamStart();
            f.adapter.onStreamEnd();
            f.snapshots.completions.get(0).accept(99);
            f.snapshots.completions.get(1).accept(12);
            f.snapshots.completions.get(1).accept(13);
            assertEquals(List.of(List.of("12", f.starts.get(1))), f.ends);
        }
    }

    @Test
    public void fallbackAndSnapshotShareTheOriginalStreamId() throws ReflectiveOperationException {
        try (Fixture f = new Fixture()) {
            ManualAlarm alarm = f.injectAlarm();
            f.adapter.onStreamStart();
            f.adapter.onStreamEnd();
            alarm.pending.run();
            f.snapshots.completions.get(0).accept(21);
            assertEquals(List.of(List.of("-1", f.starts.get(0))), f.ends);
        }
    }

    @Test
    public void identifiesLateLoadingResetsEvenWhenTheSnapshotAndStateChangeArriveSeparately() {
        try (Fixture f = new Fixture()) {
            f.adapter.onStreamStart();
            f.adapter.onStreamEnd();
            f.events.clear();

            // A native operationDone may already have released queued work in the browser.
            f.adapter.onStateChange(true, false, null);
            f.snapshots.completions.get(0).accept(11);
            String id = f.starts.get(0);
            assertEquals(List.of("showLoading:false," + id, "onStreamEnd:11," + id,
                    "showLoading:false," + id), f.events);
        }
    }

    @Test
    public void startupFailureDoesNotReuseThePreviousStreamId() {
        try (Fixture f = new Fixture()) {
            f.adapter.onStreamStart();
            f.adapter.onStreamEnd();
            f.snapshots.completions.get(0).accept(8);
            f.ends.clear();
            f.adapter.onStateChange(true, true, null);
            f.adapter.onStreamEnd();
            f.snapshots.completions.get(1).accept(-1);
            assertEquals(List.of(List.of("-1", "0")), f.ends);
        }
    }

    @Test
    public void previousAlarmCannotClaimTheNextTurnWhileCheckingTheSnapshot() throws ReflectiveOperationException {
        try (Fixture f = new Fixture()) {
            ManualAlarm alarm = f.injectAlarm();
            f.adapter.onStreamStart();
            f.adapter.onStreamEnd();
            f.snapshots.duringCheck = () -> {
                f.adapter.onStreamStart();
                f.adapter.onStreamEnd();
            };
            alarm.pending.run();
            f.snapshots.completions.get(1).accept(12);
            assertEquals("the second turn must receive its terminal", 1, f.ends.size());
            assertEquals("12", f.ends.get(0).get(0));
        }
    }

    @Test
    public void startingANewStreamDuringEndDeliveryKeepsItsLoadingState() {
        try (Fixture f = new Fixture()) {
            f.adapter.onStreamStart();
            f.adapter.onStreamEnd();
            f.duringEnd = f.adapter::onStreamStart;
            f.snapshots.completions.get(0).accept(11);
            assertEquals(List.of("true", "true"), f.loading);
            f.duringEnd = () -> { };
            f.adapter.onStreamEnd();
            f.snapshots.completions.get(1).accept(12);
            assertEquals(List.of("true", "true", "false"), f.loading);
            assertEquals(2, f.ends.size());
        }
    }

    @Test
    public void retiresAStoppedStreamBeforeTheQueuedSubmissionFailsToStart() throws ReflectiveOperationException {
        try (Fixture f = new Fixture()) {
            ManualAlarm alarm = f.injectAlarm();
            f.adapter.onStreamStart();
            f.adapter.onStreamEnd();
            Runnable previousFallback = alarm.pending;
            f.events.clear();

            // Codex operationDone can release the queue before the Stop reply
            // or the final serialized snapshot reaches the browser.
            f.adapter.onStateChange(true, true, null);
            previousFallback.run();
            f.snapshots.completions.get(0).accept(11);
            f.adapter.onStreamEnd();
            alarm.pending.run();
            f.snapshots.completions.get(1).accept(12);

            assertEquals(List.of("onStreamEnd:-1," + f.starts.get(0), "showLoading:true",
                    "onStreamEnd:-1,0", "showLoading:false"), f.events);
        }
    }

    @Test
    public void anOldFallbackCannotResetLoadingWhileTheNextRequestBoots() throws ReflectiveOperationException {
        try (Fixture f = new Fixture()) {
            ManualAlarm alarm = f.injectAlarm();
            f.adapter.onStreamStart();
            f.adapter.onStreamEnd();
            f.events.clear();
            f.duringEnd = () -> f.adapter.onStateChange(true, true, null);
            alarm.pending.run();
            f.snapshots.completions.get(0).accept(11);

            assertEquals(List.of("onStreamEnd:-1," + f.starts.get(0), "showLoading:true"), f.events);
        }
    }
}
