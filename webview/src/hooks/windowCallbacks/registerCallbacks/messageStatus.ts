import type { UseWindowCallbacksOptions } from '../../useWindowCallbacks';
import type { ContextUsageData } from '../../../components/ContextUsageDialog';
import { sendBridgeEvent } from '../../../utils/bridge';
import { debugError } from '../../../utils/debug';
import { historyForProvider } from '../../../utils/historyProvider';
import { handleSideQuestionResult } from '../../../utils/sideQuestion';
import {
  acceptSendPreflight,
  clearPendingStreamStart,
  shouldSuppressLoadingReset,
  rejectSendPreflight,
  scheduleLoadingResyncAfterImmunity,
} from '../../../utils/streamLifecycle';

const isTruthy = (v: unknown) => v === true || v === 'true';

function registerLoading({ isStreamingRef, setLoading, setLoadingStartTime, setMessages }: UseWindowCallbacksOptions) {
  window.showLoading = (value, streamId) => {
    const isLoading = isTruthy(value);

    // FIX: Ignore loading=false during streaming — onStreamEnd handles it uniformly.
    if (!isLoading && isStreamingRef.current) {
      return;
    }

    // FIX: Ignore loading=false while a freshly dispatched turn is still
    // waiting for its stream to start. After an interrupt, the backend emits
    // late cleanup echoes (showLoading(false) via notifyStateChange and the
    // interrupt handler) once the killed process tree is reaped; those echoes
    // must not reset the loading state the newly dispatched turn just
    // claimed, or the queue drain dispatches the next item while the
    // previous send is still booting (overlapping turns on one Codex thread).
    // The swallowed reset may also be the new turn's own, so re-check with
    // the backend once the window closes.
    if (!isLoading && shouldSuppressLoadingReset(streamId)) {
      scheduleLoadingResyncAfterImmunity();
      return;
    }
    if (!isLoading) clearPendingStreamStart();
    // Streaming can be disabled, or startup can fail before onStreamStart.
    if (isLoading && !isStreamingRef.current) window.__tabCompletion = undefined;

    // Notify backend about loading state change for tab indicator
    sendBridgeEvent('tab_loading_changed', JSON.stringify({ loading: isLoading }));

    setLoading((prevLoading) => {
      if (isLoading) {
        if (!prevLoading) {
          setLoadingStartTime(Date.now());
        }
      } else {
        // Stamp durationMs on the last assistant message when loading ends.
        // Skip if onStreamEnd already stamped it (avoids double-write race).
        setLoadingStartTime((prevStartTime) => {
          if (prevStartTime != null) {
            const durationMs = Date.now() - prevStartTime;
            setMessages((prev) => {
              for (let i = prev.length - 1; i >= 0; i--) {
                if (prev[i].type === 'assistant') {
                  if (typeof prev[i].durationMs === 'number') return prev;
                  const next = [...prev];
                  next[i] = { ...next[i], durationMs };
                  return next;
                }
              }
              return prev;
            });
          }
          return null;
        });
      }
      return isLoading;
    });
  };
}

export function registerMessageStatus(options: UseWindowCallbacksOptions) {
  const { setStatus, suppressNextStatusToastRef, addToast, setIsThinking, setHistoryData } = options;
  window.updateStatus = (text) => {
    // Do not release the transition guard from generic status updates.
    setStatus(text);
    if (suppressNextStatusToastRef.current) {
      suppressNextStatusToastRef.current = false;
      return;
    }
    addToast(text);
  };

  registerLoading(options);
  window.showThinkingStatus = (value) => setIsThinking(isTruthy(value));
  window.showSummary = (summary) => {
    if (!summary || !summary.trim()) return;
    setStatus(summary);
  };
  window.setHistoryData = (data) => {
    // A delayed reload for a different provider must not replace the visible history.
    const provider = options.currentProviderRef?.current;
    if (typeof data === 'function' || !data || !provider) {
      setHistoryData(data);
      return;
    }
    const scoped = historyForProvider(data, provider);
    if (scoped) setHistoryData(scoped.provider ? scoped : { ...scoped, provider });
  };

  const pendingStatus = window.__pendingStatusText;
  if (typeof pendingStatus === 'string' && pendingStatus.length > 0) {
    delete window.__pendingStatusText;
    window.updateStatus?.(pendingStatus);
  }

  const pendingLoading = window.__pendingLoadingState;
  if (typeof pendingLoading === 'boolean') {
    delete window.__pendingLoadingState;
    window.showLoading?.(pendingLoading);
  }

  const pendingUserMessage = window.__pendingUserMessage;
  if (typeof pendingUserMessage === 'string' && pendingUserMessage.length > 0) {
    delete window.__pendingUserMessage;
    window.addUserMessage?.(pendingUserMessage);
  }

  const pendingSummary = window.__pendingSummaryText;
  if (typeof pendingSummary === 'string' && pendingSummary.length > 0) {
    delete window.__pendingSummaryText;
    window.showSummary?.(pendingSummary);
  }
}

export function registerMessageDialogs(
  { addToast, updateContextUsageData, closeContextUsageDialog }: UseWindowCallbacksOptions,
) {
  window.onSendPreflightResult = (id, result) => {
    if (result === 'accepted') acceptSendPreflight(id);
    if (result === 'cancelled' && rejectSendPreflight(id)) {
      sendBridgeEvent('tab_loading_changed', JSON.stringify({ loading: false }));
    }
  };
  window.addErrorMessage = (message, rejectedClientMessageId) => {
    if (rejectedClientMessageId) {
      if (!rejectSendPreflight(rejectedClientMessageId)) return;
      sendBridgeEvent('tab_loading_changed', JSON.stringify({ loading: false }));
    }
    addToast(message, 'error');
  };

  window.showContextUsageDialog = (json: string) => {
    try {
      const result = JSON.parse(json);
      const requestId = typeof result.requestId === 'string' ? result.requestId : null;
      const data: ContextUsageData = result.data || result;
      if (result.success === false) {
        if (closeContextUsageDialog(requestId)) {
          addToast(result.error || 'Failed to get context usage', 'error');
        }
        return;
      }
      updateContextUsageData(requestId, data);
    } catch (e) {
      debugError('[ContextUsage] Failed to parse context usage result:', e);
      closeContextUsageDialog();
      addToast('Failed to parse context usage data', 'error');
    }
  };

  window.onContextUsageError = (message: string, requestId?: string) => {
    if (closeContextUsageDialog(requestId)) {
      addToast(message, 'error');
    }
  };

  window.onSideQuestionResult = (json: string) => {
    handleSideQuestionResult(json);
  };
}
