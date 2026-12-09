import { useState } from 'react';
import styles from './style.module.less';
import { useTranslation } from 'react-i18next';
import type { DiffThemeMode } from '../../../utils/diffTheme';
import type { UiFontConfig, CodeFontConfig } from '../hooks/useSettingsBasicActions';
import AppearanceTab from './AppearanceTab';
import BehaviorTab from './BehaviorTab';
import EnvironmentTab from './EnvironmentTab';

type BasicTab = 'appearance' | 'behavior' | 'environment';

const BASIC_TABS: { key: BasicTab; icon: string; labelKey: string }[] = [
  { key: 'appearance', icon: 'codicon-symbol-color', labelKey: 'settings.basic.tabs.appearance' },
  { key: 'behavior', icon: 'codicon-gear', labelKey: 'settings.basic.tabs.behavior' },
  { key: 'environment', icon: 'codicon-terminal', labelKey: 'settings.basic.tabs.environment' },
];

interface BasicConfigSectionProps {
  theme: 'light' | 'dark' | 'system';
  onThemeChange: (theme: 'light' | 'dark' | 'system') => void;
  fontSizeLevel: number;
  onFontSizeLevelChange: (level: number) => void;
  nodePath: string;
  onNodePathChange: (path: string) => void;
  onSaveNodePath: () => void;
  savingNodePath: boolean;
  nodeVersion?: string | null;
  minNodeVersion?: number;
  claudeCliPath?: string;
  onClaudeCliPathChange?: (path: string) => void;
  onSaveClaudeCliPath?: () => void;
  savingClaudeCliPath?: boolean;
  claudeConfigDir?: string;
  onClaudeConfigDirChange?: (path: string) => void;
  onSaveClaudeConfigDir?: () => void;
  savingClaudeConfigDir?: boolean;
  workingDirectory?: string;
  onWorkingDirectoryChange?: (dir: string) => void;
  onSaveWorkingDirectory?: () => void;
  savingWorkingDirectory?: boolean;
  editorFontConfig?: {
    fontFamily: string;
    fontSize: number;
    lineSpacing: number;
  };
  uiFontConfig?: UiFontConfig;
  codeFontConfig?: CodeFontConfig;
  onUiFontSelectionChange?: (selection: string) => void;
  onSaveUiFontCustomPath?: (path: string) => void;
  onBrowseUiFontFile?: () => void;
  onCodeFontSelectionChange?: (selection: string) => void;
  onSaveCodeFontCustomPath?: (path: string) => void;
  onBrowseCodeFontFile?: () => void;
  // Streaming configuration
  streamingEnabled?: boolean;
  onStreamingEnabledChange?: (enabled: boolean) => void;
  // Auto open file configuration
  autoOpenFileEnabled?: boolean;
  onAutoOpenFileEnabledChange?: (enabled: boolean) => void;
  // Startup history loading configuration
  loadHistoryOnStartup?: boolean;
  onLoadHistoryOnStartupChange?: (enabled: boolean) => void;
  historyLoadTimeoutSeconds?: number;
  onHistoryLoadTimeoutChange?: (seconds: number) => void;
  // Send shortcut configuration
  sendShortcut?: 'enter' | 'cmdEnter';
  onSendShortcutChange?: (shortcut: 'enter' | 'cmdEnter') => void;
  // Chat background color configuration
  chatBgColor?: string;
  onChatBgColorChange?: (color: string) => void;
  // User message bubble color configuration
  userMsgColor?: string;
  onUserMsgColorChange?: (color: string) => void;
  // Shared chat header and status bar color configuration
  chatBarColor?: string;
  onChatBarColorChange?: (color: string) => void;
  // Diff theme configuration
  diffTheme?: DiffThemeMode;
  onDiffThemeChange?: (theme: DiffThemeMode) => void;
  // Diff expanded by default configuration
  diffExpandedByDefault?: boolean;
  onDiffExpandedByDefaultChange?: (enabled: boolean) => void;
  bashGroupCollapsedByDefault?: boolean;
  onBashGroupCollapsedByDefaultChange?: (collapsed: boolean) => void;
  editGroupCollapsedByDefault?: boolean;
  onEditGroupCollapsedByDefaultChange?: (collapsed: boolean) => void;
  // AI commit generation configuration
  commitGenerationEnabled?: boolean;
  onCommitGenerationEnabledChange?: (enabled: boolean) => void;
  // Status bar widget configuration
  sessionGitRepositoryMatchingEnabled?: boolean;
  onSessionGitRepositoryMatchingEnabledChange?: (enabled: boolean) => void;
  statusBarWidgetEnabled?: boolean;
  onStatusBarWidgetEnabledChange?: (enabled: boolean) => void;
  // AI title generation configuration
  aiTitleGenerationEnabled?: boolean;
  onAiTitleGenerationEnabledChange?: (enabled: boolean) => void;
  // New-session confirm dialog (positive semantics: true = shown)
  newSessionConfirmEnabled?: boolean;
  onNewSessionConfirmEnabledChange?: (enabled: boolean) => void;
  // Sound notification configuration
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
  // Task completion notification configuration
  taskCompletionNotificationEnabled?: boolean;
  onTaskCompletionNotificationEnabledChange?: (enabled: boolean) => void;
  // AskUserQuestion reminder notification configuration
  askUserQuestionNotificationEnabled?: boolean;
  onAskUserQuestionNotificationEnabledChange?: (enabled: boolean) => void;
  // Detailed output information configuration
  detailedOutputEnabled?: boolean;
  onDetailedOutputEnabledChange?: (enabled: boolean) => void;
  systemNotificationOnlyWhenUnfocused?: boolean;
  onSystemNotificationOnlyWhenUnfocusedChange?: (enabled: boolean) => void;
  askUserQuestionSoundNotificationEnabled?: boolean;
  onAskUserQuestionSoundNotificationEnabledChange?: (enabled: boolean) => void;
  // Permission dialog timeout configuration
  permissionDialogTimeoutSeconds?: number;
  onPermissionDialogTimeoutChange?: (seconds: number) => void;
  // Environment file configuration
  envFile?: string;
  onEnvFileChange?: (path: string) => void;
  onSaveEnvFile?: () => void;
  savingEnvFile?: boolean;
  envFileState?: 'configured' | 'notConfigured' | 'disabled' | 'unknown';
  onResetEnvFile?: () => void;
  envFileError?: 'invalidCharacters' | 'parentTraversal' | 'tooLong' | null;
}

const BasicConfigSection = (props: BasicConfigSectionProps) => {
  const { t } = useTranslation();
  const [activeTab, setActiveTab] = useState<BasicTab>('appearance');

  return (
    <div className={styles.configSection}>
      <h3 className={styles.sectionTitle}>{t('settings.basic.title')}</h3>
      <p className={styles.sectionDesc}>{t('settings.basic.description')}</p>

      {/* Tab selector */}
      <div className={styles.basicTabSelector}>
        {BASIC_TABS.map((tab) => (
          <button
            key={tab.key}
            className={`${styles.basicTabBtn} ${activeTab === tab.key ? styles.active : ''}`}
            onClick={() => setActiveTab(tab.key)}
          >
            <span className={`codicon ${tab.icon}`} />
            <span>{t(tab.labelKey)}</span>
          </button>
        ))}
      </div>

      {/* Tab content */}
      {activeTab === 'appearance' && (
        <AppearanceTab
          theme={props.theme}
          onThemeChange={props.onThemeChange}
          fontSizeLevel={props.fontSizeLevel}
          onFontSizeLevelChange={props.onFontSizeLevelChange}
          editorFontConfig={props.editorFontConfig}
          uiFontConfig={props.uiFontConfig}
          codeFontConfig={props.codeFontConfig}
          onUiFontSelectionChange={props.onUiFontSelectionChange}
          onSaveUiFontCustomPath={props.onSaveUiFontCustomPath}
          onBrowseUiFontFile={props.onBrowseUiFontFile}
          onCodeFontSelectionChange={props.onCodeFontSelectionChange}
          onSaveCodeFontCustomPath={props.onSaveCodeFontCustomPath}
          onBrowseCodeFontFile={props.onBrowseCodeFontFile}
          chatBgColor={props.chatBgColor}
          onChatBgColorChange={props.onChatBgColorChange}
          userMsgColor={props.userMsgColor}
          onUserMsgColorChange={props.onUserMsgColorChange}
          chatBarColor={props.chatBarColor}
          onChatBarColorChange={props.onChatBarColorChange}
          diffTheme={props.diffTheme}
          onDiffThemeChange={props.onDiffThemeChange}
        />
      )}

      {activeTab === 'behavior' && (
        <BehaviorTab
          sendShortcut={props.sendShortcut}
          onSendShortcutChange={props.onSendShortcutChange}
          streamingEnabled={props.streamingEnabled}
          onStreamingEnabledChange={props.onStreamingEnabledChange}
          autoOpenFileEnabled={props.autoOpenFileEnabled}
          onAutoOpenFileEnabledChange={props.onAutoOpenFileEnabledChange}
          loadHistoryOnStartup={props.loadHistoryOnStartup}
          onLoadHistoryOnStartupChange={props.onLoadHistoryOnStartupChange}
          historyLoadTimeoutSeconds={props.historyLoadTimeoutSeconds}
          onHistoryLoadTimeoutChange={props.onHistoryLoadTimeoutChange}
          diffExpandedByDefault={props.diffExpandedByDefault}
          onDiffExpandedByDefaultChange={props.onDiffExpandedByDefaultChange}
          bashGroupCollapsedByDefault={props.bashGroupCollapsedByDefault}
          onBashGroupCollapsedByDefaultChange={props.onBashGroupCollapsedByDefaultChange}
          editGroupCollapsedByDefault={props.editGroupCollapsedByDefault}
          onEditGroupCollapsedByDefaultChange={props.onEditGroupCollapsedByDefaultChange}
          commitGenerationEnabled={props.commitGenerationEnabled}
          onCommitGenerationEnabledChange={props.onCommitGenerationEnabledChange}
          sessionGitRepositoryMatchingEnabled={props.sessionGitRepositoryMatchingEnabled}
          onSessionGitRepositoryMatchingEnabledChange={props.onSessionGitRepositoryMatchingEnabledChange}
          statusBarWidgetEnabled={props.statusBarWidgetEnabled}
          onStatusBarWidgetEnabledChange={props.onStatusBarWidgetEnabledChange}
          aiTitleGenerationEnabled={props.aiTitleGenerationEnabled}
          onAiTitleGenerationEnabledChange={props.onAiTitleGenerationEnabledChange}
          newSessionConfirmEnabled={props.newSessionConfirmEnabled}
          onNewSessionConfirmEnabledChange={props.onNewSessionConfirmEnabledChange}
          soundNotificationEnabled={props.soundNotificationEnabled}
          onSoundNotificationEnabledChange={props.onSoundNotificationEnabledChange}
          soundOnlyWhenUnfocused={props.soundOnlyWhenUnfocused}
          onSoundOnlyWhenUnfocusedChange={props.onSoundOnlyWhenUnfocusedChange}
          selectedSound={props.selectedSound}
          onSelectedSoundChange={props.onSelectedSoundChange}
          customSoundPath={props.customSoundPath}
          onCustomSoundPathChange={props.onCustomSoundPathChange}
          onSaveCustomSoundPath={props.onSaveCustomSoundPath}
          onTestSound={props.onTestSound}
          onBrowseSound={props.onBrowseSound}
          taskCompletionNotificationEnabled={props.taskCompletionNotificationEnabled}
          onTaskCompletionNotificationEnabledChange={props.onTaskCompletionNotificationEnabledChange}
          askUserQuestionNotificationEnabled={props.askUserQuestionNotificationEnabled}
          onAskUserQuestionNotificationEnabledChange={props.onAskUserQuestionNotificationEnabledChange}
          detailedOutputEnabled={props.detailedOutputEnabled}
          onDetailedOutputEnabledChange={props.onDetailedOutputEnabledChange}
          systemNotificationOnlyWhenUnfocused={props.systemNotificationOnlyWhenUnfocused}
          onSystemNotificationOnlyWhenUnfocusedChange={props.onSystemNotificationOnlyWhenUnfocusedChange}
          askUserQuestionSoundNotificationEnabled={props.askUserQuestionSoundNotificationEnabled}
          onAskUserQuestionSoundNotificationEnabledChange={props.onAskUserQuestionSoundNotificationEnabledChange}
          permissionDialogTimeoutSeconds={props.permissionDialogTimeoutSeconds}
          onPermissionDialogTimeoutChange={props.onPermissionDialogTimeoutChange}
        />
      )}

      {activeTab === 'environment' && (
        <EnvironmentTab
          nodePath={props.nodePath}
          onNodePathChange={props.onNodePathChange}
          onSaveNodePath={props.onSaveNodePath}
          savingNodePath={props.savingNodePath}
          nodeVersion={props.nodeVersion}
          minNodeVersion={props.minNodeVersion}
          claudeCliPath={props.claudeCliPath}
          onClaudeCliPathChange={props.onClaudeCliPathChange}
          onSaveClaudeCliPath={props.onSaveClaudeCliPath}
          savingClaudeCliPath={props.savingClaudeCliPath}
          claudeConfigDir={props.claudeConfigDir}
          onClaudeConfigDirChange={props.onClaudeConfigDirChange}
          onSaveClaudeConfigDir={props.onSaveClaudeConfigDir}
          savingClaudeConfigDir={props.savingClaudeConfigDir}
          workingDirectory={props.workingDirectory}
          onWorkingDirectoryChange={props.onWorkingDirectoryChange}
          onSaveWorkingDirectory={props.onSaveWorkingDirectory}
          savingWorkingDirectory={props.savingWorkingDirectory}
          envFile={props.envFile}
          onEnvFileChange={props.onEnvFileChange}
          onSaveEnvFile={props.onSaveEnvFile}
          savingEnvFile={props.savingEnvFile}
          envFileState={props.envFileState}
          onResetEnvFile={props.onResetEnvFile}
          envFileError={props.envFileError}
        />
      )}
    </div>
  );
};

export default BasicConfigSection;
