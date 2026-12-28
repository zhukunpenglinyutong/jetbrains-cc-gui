import { useState, useEffect, useCallback, useSyncExternalStore } from 'react';
import {
  getSkipNewSessionConfirm,
  SKIP_NEW_SESSION_CONFIRM_EVENT,
  type SkipNewSessionConfirmChangedDetail,
} from '../../../utils/skipNewSessionConfirm';
import {
  DETAILED_OUTPUT_ENABLED_EVENT,
  getDetailedOutputEnabled,
  setDetailedOutputEnabled,
  type DetailedOutputEnabledChangedDetail,
} from '../../../utils/detailedOutputPreference';
import { bashGroupCollapsePreference } from '../../../utils/bashGroupCollapsePreference';
import { editGroupCollapsePreference } from '../../../utils/editGroupCollapsePreference';
import { toolActivityExpandPreference } from '../../../utils/toolActivityExpandPreference';
import { sendToJava } from './settingsMessage';

function useFeatures() {
  const [commitGenerationEnabled, setCommitGenerationEnabled] = useState<boolean>(true);
  const [aiTitleGenerationEnabled, setAiTitleGenerationEnabled] = useState<boolean>(true);
  const [sessionGitRepositoryMatchingEnabled, setSessionGitRepositoryMatchingEnabled] = useState<boolean>(false);
  const [statusBarWidgetEnabled, setStatusBarWidgetEnabled] = useState<boolean>(true);

  const handleCommitGenerationEnabledChange = useCallback((enabled: boolean) => {
    setCommitGenerationEnabled(enabled);
    const payload = { commitGenerationEnabled: enabled };
    sendToJava(`set_commit_generation_enabled:${JSON.stringify(payload)}`);
  }, []);

  const handleAiTitleGenerationEnabledChange = useCallback((enabled: boolean) => {
    setAiTitleGenerationEnabled(enabled);
    const payload = { aiTitleGenerationEnabled: enabled };
    sendToJava(`set_ai_title_generation_enabled:${JSON.stringify(payload)}`);
  }, []);

  const handleSessionGitRepositoryMatchingEnabledChange = useCallback((enabled: boolean) => {
    setSessionGitRepositoryMatchingEnabled(enabled);
    sendToJava(`set_session_git_repository_matching_enabled:${JSON.stringify({ sessionGitRepositoryMatchingEnabled: enabled })}`);
  }, []);

  const handleStatusBarWidgetEnabledChange = useCallback((enabled: boolean) => {
    setStatusBarWidgetEnabled(enabled);
    const payload = { statusBarWidgetEnabled: enabled };
    sendToJava(`set_status_bar_widget_enabled:${JSON.stringify(payload)}`);
  }, []);

  return {
    commitGenerationEnabled,
    setCommitGenerationEnabled,
    handleCommitGenerationEnabledChange,
    aiTitleGenerationEnabled,
    setAiTitleGenerationEnabled,
    handleAiTitleGenerationEnabledChange,
    sessionGitRepositoryMatchingEnabled,
    setSessionGitRepositoryMatchingEnabled,
    handleSessionGitRepositoryMatchingEnabledChange,
    statusBarWidgetEnabled,
    setStatusBarWidgetEnabled,
    handleStatusBarWidgetEnabledChange,
  };
}

function useDetailedOutput() {
  const [detailedOutputEnabled, setDetailedOutputEnabledState] = useState<boolean>(() =>
    getDetailedOutputEnabled()
  );

  useEffect(() => {
    const handler = (event: Event) => {
      const custom = event as CustomEvent<DetailedOutputEnabledChangedDetail>;
      if (custom.detail && typeof custom.detail.enabled === 'boolean') {
        setDetailedOutputEnabledState(custom.detail.enabled);
      }
    };
    window.addEventListener(DETAILED_OUTPUT_ENABLED_EVENT, handler);
    return () => window.removeEventListener(DETAILED_OUTPUT_ENABLED_EVENT, handler);
  }, []);

  const handleDetailedOutputEnabledChange = useCallback((enabled: boolean) => {
    setDetailedOutputEnabledState(enabled);
    setDetailedOutputEnabled(enabled);
  }, []);

  return { detailedOutputEnabled, handleDetailedOutputEnabledChange };
}

export function useDisplaySettings() {
  // Diff expanded by default configuration (localStorage-only)
  const [diffExpandedByDefault, setDiffExpandedByDefault] = useState<boolean>(() => {
    try {
      return localStorage.getItem('diffExpandedByDefault') === 'true';
    } catch {
      return false;
    }
  });

  // Independent batch command and file edit display preferences (localStorage-only).
  const bashGroupCollapsedByDefault = useSyncExternalStore(
    bashGroupCollapsePreference.subscribe,
    bashGroupCollapsePreference.get,
  );
  const editGroupCollapsedByDefault = useSyncExternalStore(
    editGroupCollapsePreference.subscribe,
    editGroupCollapsePreference.get,
  );
  const toolActivityExpandedByDefault = useSyncExternalStore(
    toolActivityExpandPreference.subscribe,
    toolActivityExpandPreference.get,
  );

  // History completion toggle configuration
  const [historyCompletionEnabled, setHistoryCompletionEnabled] = useState<boolean>(() => {
    const saved = localStorage.getItem('historyCompletionEnabled');
    return saved !== 'false'; // Enabled by default
  });

  // "Skip new-session confirm dialog" preference (localStorage-only, default: false).
  // Synced bidirectionally with the dialog checkbox via CustomEvent so toggling
  // either surface (dialog or settings page) updates the other immediately.
  const [skipNewSessionConfirm, setSkipNewSessionConfirm] = useState<boolean>(() =>
    getSkipNewSessionConfirm()
  );
  useEffect(() => {
    const handler = (event: Event) => {
      const custom = event as CustomEvent<SkipNewSessionConfirmChangedDetail>;
      if (custom.detail && typeof custom.detail.enabled === 'boolean') {
        setSkipNewSessionConfirm(custom.detail.enabled);
      }
    };
    window.addEventListener(SKIP_NEW_SESSION_CONFIRM_EVENT, handler);
    return () => window.removeEventListener(SKIP_NEW_SESSION_CONFIRM_EVENT, handler);
  }, []);

  const features = useFeatures();
  const detailedOutput = useDetailedOutput();

  useEffect(() => {
    try {
      if (diffExpandedByDefault) {
        localStorage.setItem('diffExpandedByDefault', 'true');
      } else {
        localStorage.removeItem('diffExpandedByDefault');
      }
    } catch { /* ignore storage errors */ }
  }, [diffExpandedByDefault]);

  return {
    preferences: {
      diffExpandedByDefault,
      setDiffExpandedByDefault,
      bashGroupCollapsedByDefault,
      handleBashGroupCollapsedByDefaultChange: bashGroupCollapsePreference.set,
      editGroupCollapsedByDefault,
      handleEditGroupCollapsedByDefaultChange: editGroupCollapsePreference.set,
      toolActivityExpandedByDefault,
      handleToolActivityExpandedByDefaultChange: toolActivityExpandPreference.set,
      historyCompletionEnabled,
      setHistoryCompletionEnabled,
      skipNewSessionConfirm,
      setSkipNewSessionConfirm,
    },
    features,
    detailedOutput,
  };
}
