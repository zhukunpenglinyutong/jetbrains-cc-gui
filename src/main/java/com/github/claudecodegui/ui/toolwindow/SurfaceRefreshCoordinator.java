package com.github.claudecodegui.ui.toolwindow;

import java.util.function.BooleanSupplier;

/**
 * Retains one native-surface refresh request until its browser and ready epoch can
 * complete a valid resize. Newer page requests replace obsolete pending work.
 */
final class SurfaceRefreshCoordinator {
    private PendingSurfaceRefresh pending;
    private boolean refreshInProgress;

    synchronized void request(Object browserIdentity, long readyEpoch, String reason) {
        if (browserIdentity == null) {
            return;
        }
        // Even an identical request must supersede the candidate of an in-flight resize.
        pending = new PendingSurfaceRefresh(browserIdentity, readyEpoch, reason);
    }

    boolean tryConsume(
            Object currentBrowserIdentity,
            long currentReadyEpoch,
            BooleanSupplier eligible,
            BooleanSupplier refreshAction
    ) {
        PendingSurfaceRefresh candidate;
        synchronized (this) {
            if (refreshInProgress) {
                return false;
            }
            candidate = pending;
            if (candidate == null) {
                return false;
            }
            if (candidate.browserIdentity != currentBrowserIdentity
                    || candidate.readyEpoch != currentReadyEpoch) {
                pending = null;
                return false;
            }
        }
        if (!eligible.getAsBoolean()) {
            return false;
        }
        synchronized (this) {
            if (refreshInProgress || pending != candidate) {
                return false;
            }
            refreshInProgress = true;
        }

        boolean refreshed;
        try {
            refreshed = refreshAction.getAsBoolean();
        } finally {
            synchronized (this) {
                refreshInProgress = false;
            }
        }
        synchronized (this) {
            if (!refreshed || pending != candidate) {
                return false;
            }
            pending = null;
            return true;
        }
    }

    synchronized boolean hasPending() {
        return pending != null;
    }

    synchronized boolean hasPendingFor(Object browserIdentity, long readyEpoch) {
        if (pending == null) {
            return false;
        }
        if (pending.browserIdentity != browserIdentity
                || pending.readyEpoch != readyEpoch) {
            pending = null;
            return false;
        }
        return true;
    }

    synchronized boolean completeCurrent(Object browserIdentity, long readyEpoch) {
        if (!hasPendingFor(browserIdentity, readyEpoch)) {
            return false;
        }
        pending = null;
        return true;
    }

    synchronized String pendingReason() {
        return pending == null ? null : pending.reason;
    }

    synchronized void invalidate() {
        pending = null;
    }

    private record PendingSurfaceRefresh(Object browserIdentity, long readyEpoch, String reason) {}
}
