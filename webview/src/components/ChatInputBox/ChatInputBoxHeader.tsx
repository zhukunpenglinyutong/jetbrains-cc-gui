import type { TFunction } from 'i18next';
import type { Attachment, SelectedAgent, QueuedMessage } from './types.js';
import { AttachmentList } from './AttachmentList.js';
import { ContextBar } from './ContextBar.js';
import { MessageQueue } from './MessageQueue.js';
import { OpenSourceBanner } from './OpenSourceBanner.js';
import { SdkStatusBar } from './SdkStatusBar.js';
import { useSessionSupplier } from '../../contexts/SessionSupplierContext';

export function ChatInputBoxHeader({
  sdkStatusLoading,
  sdkStatusError,
  sdkInstalled,
  currentProvider,
  selectedModel,
  onRetrySdkStatus,
  onInstallSdk,
  t,
  attachments,
  onRemoveAttachment,
  activeFile,
  selectedLines,
  usagePercentage,
  usageUsedTokens,
  usageMaxTokens,
  showUsage,
  onClearContext,
  onAddAttachment,
  selectedAgent,
  onClearAgent,
  hasMessages,
  onRewind,
  statusPanelExpanded,
  onToggleStatusPanel,
  messageQueue,
  queueNotice,
  onRemoveFromQueue,
  onSendFromQueue,
  onEditFromQueue,
  onReorderQueue,
  onRequeue,
  onSteer,
  canSteer = false,
  showOpenSourceBanner,
  onDismissOpenSourceBanner,
  autoOpenFileEnabled,
  onRequestEnableFileContext,
}: {
  sdkInstalled: boolean;
  sdkStatusLoading: boolean;
  sdkStatusError: boolean;
  currentProvider: string;
  selectedModel?: string;
  onRetrySdkStatus?: () => void;
  onInstallSdk?: () => void;
  t: TFunction;
  attachments: Attachment[];
  onRemoveAttachment: (id: string) => void;
  activeFile?: string;
  selectedLines?: string;
  usagePercentage: number;
  usageUsedTokens?: number;
  usageMaxTokens?: number;
  showUsage: boolean;
  onClearContext?: () => void;
  onAddAttachment: (files: FileList) => void;
  selectedAgent?: SelectedAgent | null;
  onClearAgent: () => void;
  hasMessages: boolean;
  onRewind?: () => void;
  statusPanelExpanded: boolean;
  onToggleStatusPanel?: () => void;
  messageQueue?: QueuedMessage[];
  queueNotice?: React.ReactNode;
  onRemoveFromQueue?: (id: string) => void;
  onSendFromQueue?: (id: string) => void;
  onEditFromQueue?: (id: string) => void;
  onReorderQueue?: (orderedIds: string[]) => void;
  onRequeue?: (id: string) => void;
  onSteer?: (id: string) => void;
  canSteer?: boolean;
  showOpenSourceBanner?: boolean;
  onDismissOpenSourceBanner?: () => void;
  autoOpenFileEnabled?: boolean;
  onRequestEnableFileContext?: () => void;
}) {
  const supplier = useSessionSupplier();
  const waitingForClaude = currentProvider === 'claude' && !!messageQueue?.length
    && supplier?.provider === 'claude' && (supplier.pending || supplier.error);
  return (
    <>
      {/* Open source banner */}
      <OpenSourceBanner
        show={showOpenSourceBanner}
        onDismiss={onDismissOpenSourceBanner}
        t={t}
      />

      {/* SDK status loading, query error, or not installed warning bar */}
      <SdkStatusBar
        sdkStatusLoading={sdkStatusLoading}
        sdkStatusError={sdkStatusError}
        sdkInstalled={sdkInstalled}
        currentProvider={currentProvider}
        onRetrySdkStatus={onRetrySdkStatus}
        onInstallSdk={onInstallSdk}
        t={t}
      />

      {waitingForClaude && (
        <div className={`sdk-warning-bar${supplier.pending ? ' sdk-loading' : ''}`} role="status">
          <span className="sdk-warning-text">
            {supplier.pending ? t('chat.claudeCapabilitiesLoading') : t('chat.claudeCapabilitiesFailed')}
          </span>
          {!supplier.pending && (
            <button type="button" className="sdk-install-btn" onClick={supplier.refresh}>
              {t('chat.retrySdkStatus')}
            </button>
          )}
        </div>
      )}

      {/* Message queue */}
      {queueNotice}
      {messageQueue && messageQueue.length > 0 && (
        <MessageQueue
          queue={messageQueue}
          onRemove={onRemoveFromQueue ?? (() => {})}
          onSendNow={onSendFromQueue}
          onEdit={onEditFromQueue}
          onReorder={onReorderQueue}
          onRequeue={onRequeue ?? (() => {})}
          onSteer={onSteer}
          canSteer={canSteer}
          t={t}
        />
      )}

      {/* Attachment list */}
      {attachments.length > 0 && (
        <AttachmentList attachments={attachments} onRemove={onRemoveAttachment} />
      )}

      {/* Context bar (Top Control Bar) */}
      <ContextBar
        activeFile={activeFile}
        selectedLines={selectedLines}
        percentage={usagePercentage}
        usedTokens={usageUsedTokens}
        maxTokens={usageMaxTokens}
        showUsage={showUsage}
        onClearFile={onClearContext}
        onAddAttachment={onAddAttachment}
        selectedAgent={selectedAgent}
        onClearAgent={onClearAgent}
        currentProvider={currentProvider}
        selectedModel={selectedModel}
        hasMessages={hasMessages}
        onRewind={onRewind}
        statusPanelExpanded={statusPanelExpanded}
        onToggleStatusPanel={onToggleStatusPanel}
        autoOpenFileEnabled={autoOpenFileEnabled}
        onRequestEnableFileContext={onRequestEnableFileContext}
      />
    </>
  );
}
