import { memo, useMemo } from 'react';
import type { TFunction } from 'i18next';
import type { ClaudeMessage, ToolResultBlock } from '../../types';

import MarkdownBlock from '../MarkdownBlock';
import { RequestRecords, type RequestSlot, type RowRequests } from '../RequestJournal';
import { ProviderNotConfiguredCard } from './ProviderNotConfiguredCard';
import { ErrorDiagnosticCard } from './ErrorDiagnosticCard';
import type { DiagnosticPattern } from '../../utils/errorMatcher';
import { AgentGroupBlock, EditToolBlock, GenericToolBlock } from '../toolBlocks';
import { InlineActivity } from './InlineActivity';
import { ContentBlockRenderer } from './ContentBlockRenderer';
import { groupSlotIndex, type GroupedBlock, type ToolBlock } from './groupBlocks';

/** Map provider id to a human-readable label used in UI text. */
function getProviderDisplayName(providerId?: string): string {
  if (providerId === 'codex') return 'Codex';
  if (providerId === 'grok') return 'Grok';
  if (providerId === 'gemini') return 'Gemini';
  if (providerId === 'opencode') return 'OpenCode';
  if (providerId === 'kimi') return 'Kimi';
  if (providerId === 'pi') return 'Pi';
  if (providerId === 'omp') return 'OMP';
  if (providerId === 'dsh') return 'DSH';
  if (providerId === 'zcode') return 'ZCode';
  if (providerId) return providerId.charAt(0).toUpperCase() + providerId.slice(1);
  return 'Claude';
}

function getGroupedBlockKey(grouped: GroupedBlock, messageIndex: number, messageKey: string, scope?: string): string {
  switch (grouped.type) {
    case 'activity':
      return JSON.stringify([scope, grouped.blocks[0].id || [messageKey, grouped.startIndex]]);
    case 'edit_group':
      return JSON.stringify([scope, 'edits', grouped.blocks[0].id || [messageKey, grouped.startIndex]]);
    case 'agent_group':
      return `${messageKey}-agentgroup-${grouped.startIndex}`;
    case 'single':
      if (grouped.block.type === 'tool_use' && grouped.block.id) {
        return JSON.stringify([scope, 'tool', grouped.block.id]);
      }
      return `${messageIndex}-${grouped.originalIndex}`;
  }
}

interface GroupedBlockViewProps {
  grouped: GroupedBlock;
  groupKey: string;
  autoOpen: boolean;
  live: boolean;
  request?: RequestSlot;
  messageIndex: number;
  messageType: ClaudeMessage['type'];
  renderedBlockCount: number;
  isMessageStreaming: boolean;
  isThinking: boolean;
  isLast: boolean;
  isThinkingExpanded: (blockIndex: number) => boolean;
  onToggleThinking: (blockIndex: number) => void;
  findToolResult: (toolId: string | undefined, messageIndex: number, block?: ToolBlock) => ToolResultBlock | null | undefined;
  t: TFunction;
}

const GroupedBlockView = memo(function GroupedBlockView({
  grouped, groupKey, autoOpen, live,
  request,
  messageIndex,
  messageType,
  renderedBlockCount,
  isMessageStreaming,
  isThinking,
  isLast,
  isThinkingExpanded,
  onToggleThinking,
  findToolResult,
  t,
}: GroupedBlockViewProps) {
  // Keep parsed patches and the refresh effect stable when only the surrounding message changes.
  const items = useMemo(() => grouped.type === 'edit_group' ? grouped.blocks.map((block, index) => ({
    name: block.name, input: block.input, toolId: block.id,
    result: findToolResult(block.id, grouped.sourceIndexes?.[index] ?? messageIndex, block),
  })) : [], [grouped, findToolResult, messageIndex]);
  let content: React.ReactElement;
  if (grouped.type === 'agent_group') {
    content = (
      <AgentGroupBlock
        agentBlock={grouped.agentBlock}
        followingBlocks={grouped.followingBlocks}
        messageIndex={messageIndex}
        isStreaming={isMessageStreaming}
        isLastMessage={isLast}
        isThinking={isThinking}
        findToolResult={findToolResult}
      />
    );
  } else if (grouped.type === 'activity') {
    content = <InlineActivity groupKey={groupKey} group={grouped} messageIndex={messageIndex} findToolResult={findToolResult}
      t={t} autoOpen={autoOpen} live={live} />;
  } else if (grouped.type === 'single' && grouped.taskAction !== undefined && grouped.block.type === 'tool_use') {
    const { block, taskAction } = grouped;
    content = <GenericToolBlock name={block.name} input={block.input} toolId={block.id} live={live}
      title={taskAction ? t(`chat.backgroundTaskActions.${taskAction}`, { defaultValue: taskAction }) : t('chat.backgroundTasksTitle')}
      result={findToolResult(block.id, messageIndex, block)} />;
  } else if (grouped.type === 'single') {
    const blockIndex = grouped.originalIndex;
    content = (
      <ContentBlockRenderer
        block={grouped.block}
        messageIndex={messageIndex}
        messageType={messageType}
        isStreaming={grouped.block.type === 'tool_use' ? live : isMessageStreaming}
        isThinkingExpanded={isThinkingExpanded(blockIndex)}
        isThinking={isThinking}
        isLastMessage={isLast}
        isLastBlock={blockIndex === renderedBlockCount - 1}
        t={t}
        onToggleThinking={() => onToggleThinking(blockIndex)}
        findToolResult={findToolResult}
      />
    );
  } else {
    content = <EditToolBlock items={items} autoOpen={autoOpen} live={live} groupKey={groupKey} />;
  }
  return <div className="content-block">
    {content}
    {request && <RequestRecords {...request} />}
  </div>;
});

interface GroupedBlocksRendererProps {
  message: ClaudeMessage;
  messageIndex: number;
  messageKey: string;
  requests?: RowRequests;
  t: TFunction;
  getMessageText: (message: ClaudeMessage) => string;
  findToolResult: (toolId: string | undefined, messageIndex: number, block?: ToolBlock) => ToolResultBlock | null | undefined;
  isProviderNotConfigured: boolean;
  errorDiagnosticPattern: DiagnosticPattern | null;
  isEmptyStreamingPlaceholder: boolean;
  currentProvider?: string;
  groupedBlocks: GroupedBlock[];
  activityScope?: string;
  followActivity?: boolean;
  liveActivity?: boolean;
  renderedBlockCount: number;
  isMessageStreaming: boolean;
  isThinking: boolean;
  isLast: boolean;
  isThinkingExpanded: (blockIndex: number) => boolean;
  onToggleThinking: (blockIndex: number) => void;
  onNavigateToProviderSettings?: () => void;
  onNavigateToDependencySettings?: () => void;
}

export const GroupedBlocksRenderer = memo(function GroupedBlocksRenderer({
  message,
  messageIndex,
  messageKey,
  requests,
  t,
  getMessageText,
  findToolResult,
  isProviderNotConfigured,
  errorDiagnosticPattern,
  isEmptyStreamingPlaceholder,
  currentProvider,
  groupedBlocks, activityScope, followActivity = true, liveActivity,
  renderedBlockCount,
  isMessageStreaming,
  isThinking,
  isLast,
  isThinkingExpanded,
  onToggleThinking,
  onNavigateToProviderSettings,
  onNavigateToDependencySettings,
}: GroupedBlocksRendererProps) {
  const keys = new Set<string>();
  const latest = followActivity ? groupedBlocks.filter(group => group.type === 'activity' || group.type === 'edit_group').at(-1) : undefined;
  if (message.type === 'error') {
    if (isProviderNotConfigured) {
      return (
        <ProviderNotConfiguredCard
          t={t}
          onNavigateToSettings={onNavigateToProviderSettings}
        />
      );
    }
    const errorText = getMessageText(message);
    return (
      <>
        <MarkdownBlock content={errorText} />
        {errorDiagnosticPattern && (
          <ErrorDiagnosticCard
            t={t}
            pattern={errorDiagnosticPattern}
            errorTimestamp={message.timestamp}
            onNavigateToDependencySettings={onNavigateToDependencySettings}
          />
        )}
      </>
    );
  }

  if (isEmptyStreamingPlaceholder) {
    return (
      <div className="streaming-connect-status">
        <span className="streaming-connect-text">
          {t('chat.streamingConnected', { provider: getProviderDisplayName(currentProvider) })}
        </span>
      </div>
    );
  }

  return (
    <>
      {groupedBlocks.map((grouped) => {
        const base = getGroupedBlockKey(grouped, messageIndex, messageKey, activityScope);
        const blockIndex = groupSlotIndex(grouped);
        const groupKey = keys.has(base) ? base + ':' + blockIndex : base;
        keys.add(groupKey);
        return <GroupedBlockView
          key={groupKey}
          groupKey={groupKey}
          autoOpen={grouped === latest}
          live={liveActivity ?? isMessageStreaming}
          grouped={grouped}
          request={requests?.get(blockIndex)}
          messageIndex={messageIndex}
          messageType={message.type}
          renderedBlockCount={renderedBlockCount}
          isMessageStreaming={isMessageStreaming}
          isThinking={isThinking}
          isLast={isLast}
          isThinkingExpanded={isThinkingExpanded}
          onToggleThinking={onToggleThinking}
          findToolResult={findToolResult}
          t={t}
        />;
      })}
    </>
  );
});
