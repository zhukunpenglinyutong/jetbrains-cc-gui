import { DEFAULT_PERMISSION_DIALOG_TIMEOUT_SECONDS } from '../../../utils/permissionDialogTimeout';
import { PermissionDialogTimeoutSetting } from './PermissionDialogTimeoutSetting';
import { SettingsGroup, ToggleSetting } from '../preview/SettingRow';
import Send from 'kubai-icons-react/line/icons/send';
import History from 'kubai-icons-react/line/icons/history';
import Timer from 'kubai-icons-react/line/icons/timer';
import Code from 'kubai-icons-react/line/icons/code';
import { SendShortcutSection } from './SendShortcutSection';
import { NotificationSettingsGroup } from './NotificationSettingsGroup';
import { HistoryLoadTimeoutSetting } from './HistoryLoadTimeoutSetting';
import { DEFAULT_HISTORY_LOAD_TIMEOUT_SECONDS } from '../../../utils/historyLoadTimeout';
import { MarkdownReviewSettings } from './MarkdownReviewSettings';
import { SelectionToolbarSetting } from './SelectionToolbarSetting';

export interface BehaviorTabProps {
  sendShortcut?: 'enter' | 'cmdEnter';
  onSendShortcutChange?: (shortcut: 'enter' | 'cmdEnter') => void;
  streamingEnabled?: boolean;
  onStreamingEnabledChange?: (enabled: boolean) => void;
  autoOpenFileEnabled?: boolean;
  onAutoOpenFileEnabledChange?: (enabled: boolean) => void;
  loadHistoryOnStartup?: boolean;
  onLoadHistoryOnStartupChange?: (enabled: boolean) => void;
  historyLoadTimeoutSeconds?: number;
  onHistoryLoadTimeoutChange?: (seconds: number) => void;
  diffExpandedByDefault?: boolean;
  onDiffExpandedByDefaultChange?: (enabled: boolean) => void;
  bashGroupCollapsedByDefault?: boolean;
  onBashGroupCollapsedByDefaultChange?: (collapsed: boolean) => void;
  editGroupCollapsedByDefault?: boolean;
  onEditGroupCollapsedByDefaultChange?: (collapsed: boolean) => void;
  toolActivityExpandedByDefault?: boolean;
  onToolActivityExpandedByDefaultChange?: (expanded: boolean) => void;
  commitGenerationEnabled?: boolean;
  onCommitGenerationEnabledChange?: (enabled: boolean) => void;
  sessionGitRepositoryMatchingEnabled?: boolean;
  onSessionGitRepositoryMatchingEnabledChange?: (enabled: boolean) => void;
  statusBarWidgetEnabled?: boolean;
  onStatusBarWidgetEnabledChange?: (enabled: boolean) => void;
  aiTitleGenerationEnabled?: boolean;
  onAiTitleGenerationEnabledChange?: (enabled: boolean) => void;
  /**
   * Whether the "create new session with existing messages" confirm dialog is
   * enabled (i.e. shown). Positive semantics: `true` = dialog shows, `false` =
   * silently create the new session. Default `true` to preserve safer behaviour
   * for upgrading users.
   */
  newSessionConfirmEnabled?: boolean;
  onNewSessionConfirmEnabledChange?: (enabled: boolean) => void;
  soundNotificationEnabled?: boolean;
  onSoundNotificationEnabledChange?: (enabled: boolean) => void;
  soundOnlyWhenUnfocused?: boolean;
  onSoundOnlyWhenUnfocusedChange?: (enabled: boolean) => void;
  selectedSound?: string;
  onSelectedSoundChange?: (soundId: string) => void;
  customSoundPath?: string;
  onCustomSoundPathChange?: (path: string) => void;
  onSaveCustomSoundPath?: () => void;
  onTestSound?: () => void;
  onBrowseSound?: () => void;
  taskCompletionNotificationEnabled?: boolean;
  onTaskCompletionNotificationEnabledChange?: (enabled: boolean) => void;
  askUserQuestionNotificationEnabled?: boolean;
  onAskUserQuestionNotificationEnabledChange?: (enabled: boolean) => void;
  detailedOutputEnabled?: boolean;
  onDetailedOutputEnabledChange?: (enabled: boolean) => void;
  systemNotificationOnlyWhenUnfocused?: boolean;
  onSystemNotificationOnlyWhenUnfocusedChange?: (enabled: boolean) => void;
  askUserQuestionSoundNotificationEnabled?: boolean;
  onAskUserQuestionSoundNotificationEnabledChange?: (enabled: boolean) => void;
  permissionDialogTimeoutSeconds?: number;
  onPermissionDialogTimeoutChange?: (seconds: number) => void;
}

const BehaviorTab = ({
  sendShortcut = 'enter',
  onSendShortcutChange = () => {},
  streamingEnabled = true,
  onStreamingEnabledChange = () => {},
  autoOpenFileEnabled = true,
  onAutoOpenFileEnabledChange = () => {},
  loadHistoryOnStartup = true,
  onLoadHistoryOnStartupChange = () => {},
  historyLoadTimeoutSeconds = DEFAULT_HISTORY_LOAD_TIMEOUT_SECONDS,
  onHistoryLoadTimeoutChange = () => {},
  diffExpandedByDefault = false,
  onDiffExpandedByDefaultChange = () => {},
  bashGroupCollapsedByDefault = false,
  onBashGroupCollapsedByDefaultChange = () => {},
  editGroupCollapsedByDefault = false,
  onEditGroupCollapsedByDefaultChange = () => {},
  toolActivityExpandedByDefault = false,
  onToolActivityExpandedByDefaultChange = () => {},
  commitGenerationEnabled = true,
  onCommitGenerationEnabledChange = () => {},
  sessionGitRepositoryMatchingEnabled = false,
  onSessionGitRepositoryMatchingEnabledChange = () => {},
  statusBarWidgetEnabled = true,
  onStatusBarWidgetEnabledChange = () => {},
  aiTitleGenerationEnabled = true,
  onAiTitleGenerationEnabledChange = () => {},
  newSessionConfirmEnabled = true,
  onNewSessionConfirmEnabledChange = () => {},
  soundNotificationEnabled = false,
  onSoundNotificationEnabledChange = () => {},
  soundOnlyWhenUnfocused = false,
  onSoundOnlyWhenUnfocusedChange = () => {},
  selectedSound = 'default',
  onSelectedSoundChange = () => {},
  customSoundPath = '',
  onCustomSoundPathChange = () => {},
  onSaveCustomSoundPath = () => {},
  onTestSound = () => {},
  onBrowseSound = () => {},
  taskCompletionNotificationEnabled = false,
  onTaskCompletionNotificationEnabledChange = () => {},
  askUserQuestionNotificationEnabled = false,
  onAskUserQuestionNotificationEnabledChange = () => {},
  detailedOutputEnabled = false,
  onDetailedOutputEnabledChange = () => {},
  systemNotificationOnlyWhenUnfocused = false,
  onSystemNotificationOnlyWhenUnfocusedChange = () => {},
  askUserQuestionSoundNotificationEnabled = false,
  onAskUserQuestionSoundNotificationEnabledChange = () => {},
  permissionDialogTimeoutSeconds = DEFAULT_PERMISSION_DIALOG_TIMEOUT_SECONDS,
  onPermissionDialogTimeoutChange = () => {},
}: BehaviorTabProps) => {

  return (
    <>
      <SettingsGroup group="replies" icon={Send}>
        <SendShortcutSection sendShortcut={sendShortcut} onSendShortcutChange={onSendShortcutChange} />
        <ToggleSetting id="stream" checked={streamingEnabled} onChange={onStreamingEnabledChange} />
        <ToggleSetting id="files" checked={autoOpenFileEnabled} onChange={onAutoOpenFileEnabledChange} />
        <ToggleSetting id="usage" checked={detailedOutputEnabled} onChange={onDetailedOutputEnabledChange} />
      </SettingsGroup>

      <SettingsGroup group="sessions" icon={History}>
        <ToggleSetting id="title" checked={aiTitleGenerationEnabled} onChange={onAiTitleGenerationEnabledChange} />
        <ToggleSetting id="confirm" checked={newSessionConfirmEnabled} onChange={onNewSessionConfirmEnabledChange} />
        <ToggleSetting id="restore" checked={loadHistoryOnStartup} onChange={onLoadHistoryOnStartupChange} />
        <ToggleSetting id="repo" checked={sessionGitRepositoryMatchingEnabled} onChange={onSessionGitRepositoryMatchingEnabledChange} />
      </SettingsGroup>

      <NotificationSettingsGroup
        soundNotificationEnabled={soundNotificationEnabled}
        onSoundNotificationEnabledChange={onSoundNotificationEnabledChange}
        soundOnlyWhenUnfocused={soundOnlyWhenUnfocused}
        onSoundOnlyWhenUnfocusedChange={onSoundOnlyWhenUnfocusedChange}
        selectedSound={selectedSound}
        onSelectedSoundChange={onSelectedSoundChange}
        customSoundPath={customSoundPath}
        onCustomSoundPathChange={onCustomSoundPathChange}
        onSaveCustomSoundPath={onSaveCustomSoundPath}
        onTestSound={onTestSound}
        onBrowseSound={onBrowseSound}
        taskCompletionNotificationEnabled={taskCompletionNotificationEnabled}
        onTaskCompletionNotificationEnabledChange={onTaskCompletionNotificationEnabledChange}
        askUserQuestionNotificationEnabled={askUserQuestionNotificationEnabled}
        onAskUserQuestionNotificationEnabledChange={onAskUserQuestionNotificationEnabledChange}
        systemNotificationOnlyWhenUnfocused={systemNotificationOnlyWhenUnfocused}
        onSystemNotificationOnlyWhenUnfocusedChange={onSystemNotificationOnlyWhenUnfocusedChange}
        askUserQuestionSoundNotificationEnabled={askUserQuestionSoundNotificationEnabled}
        onAskUserQuestionSoundNotificationEnabledChange={onAskUserQuestionSoundNotificationEnabledChange}
      />

      <SettingsGroup group="time" icon={Timer}>
        <PermissionDialogTimeoutSetting
          permissionDialogTimeoutSeconds={permissionDialogTimeoutSeconds}
          onPermissionDialogTimeoutChange={onPermissionDialogTimeoutChange}
        />
        <HistoryLoadTimeoutSetting seconds={historyLoadTimeoutSeconds} onChange={onHistoryLoadTimeoutChange} />
      </SettingsGroup>

      <SettingsGroup group="tools" icon={Code}>
        <SelectionToolbarSetting />
        <ToggleSetting id="diff" checked={diffExpandedByDefault} onChange={onDiffExpandedByDefaultChange} />
        <ToggleSetting id="expand" checked={toolActivityExpandedByDefault} onChange={onToolActivityExpandedByDefaultChange} />
        <ToggleSetting id="tools" checked={bashGroupCollapsedByDefault} onChange={onBashGroupCollapsedByDefaultChange} />
        <ToggleSetting id="batch" checked={editGroupCollapsedByDefault} onChange={onEditGroupCollapsedByDefaultChange} />
        <ToggleSetting id="commit" checked={commitGenerationEnabled} onChange={onCommitGenerationEnabledChange} />
        <ToggleSetting id="status" checked={statusBarWidgetEnabled} onChange={onStatusBarWidgetEnabledChange} />
      </SettingsGroup>

      <MarkdownReviewSettings />
    </>
  );
};

export default BehaviorTab;
