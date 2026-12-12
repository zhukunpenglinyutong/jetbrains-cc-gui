import { memo } from 'react';
import type { TFunction } from 'i18next';
import type { ClaudeMessage, ToolResultBlock } from '../../types';

import MarkdownBlock from '../MarkdownBlock';
import { ProviderNotConfiguredCard } from './ProviderNotConfiguredCard';
import { ErrorDiagnosticCard } from './ErrorDiagnosticCard';
import type { DiagnosticPattern } from '../../utils/errorMatcher';
import {
  EditToolBlock,
  ReadToolBlock,
  ReadToolGroupBlock,
  BashToolBlock,
  BashToolGroupBlock,
  SearchToolGroupBlock,
  AgentGroupBlock,
} from '../toolBlocks';
import { ContentBlockRenderer } from './ContentBlockRenderer';
import type { GroupedBlock } from './groupBlocks';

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

function getGroupedBlockKey(grouped: GroupedBlock, messageIndex: number, messageKey: string): string {
  switch (grouped.type) {
    case 'read_group':
      return `${messageIndex}-readgroup-${grouped.startIndex}`;
    case 'edit_group':
      return `${messageIndex}-editgroup-${grouped.startIndex}`;
    case 'bash_group':
      return `${messageIndex}-bashgroup-${grouped.startIndex}`;
    case 'search_group':
      return `${messageIndex}-searchgroup-${grouped.startIndex}`;
    case 'agent_group':
      return `${messageKey}-agentgroup-${grouped.startIndex}`;
    default:
      return `${messageIndex}-${grouped.originalIndex}`;
  }
}

interface GroupedBlockViewProps {
  grouped: GroupedBlock;
  messageIndex: number;
  messageType: ClaudeMessage['type'];
  renderedBlockCount: number;
  isMessageStreaming: boolean;
  isThinking: boolean;
  isLast: boolean;
  isThinkingExpanded: (blockIndex: number) => boolean;
  onToggleThinking: (blockIndex: number) => void;
  findToolResult: (toolId: string | undefined, messageIndex: number) => ToolResultBlock | null | undefined;
  t: TFunction;
}

const GroupedBlockView = memo(function GroupedBlockView({
  grouped,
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
  } else if (grouped.type === 'single' || (grouped.type === 'search_group' && grouped.blocks.length === 1)) {
    // Single searches use the generic tool renderer, which resolves its own result.
    const single = grouped.type === 'single';
    const blockIndex = single ? grouped.originalIndex : grouped.startIndex;
    content = (
      <ContentBlockRenderer
        block={single ? grouped.block : grouped.blocks[0]}
        messageIndex={messageIndex}
        messageType={messageType}
        isStreaming={isMessageStreaming}
        isThinkingExpanded={single && isThinkingExpanded(blockIndex)}
        isThinking={isThinking}
        isLastMessage={isLast}
        isLastBlock={blockIndex === renderedBlockCount - 1}
        t={t}
        onToggleThinking={() => { if (single) onToggleThinking(blockIndex); }}
        findToolResult={findToolResult}
      />
    );
  } else {
    const items = grouped.blocks.map(({ name, input, id }) => ({
      name, input, toolId: id, result: findToolResult(id, messageIndex),
    }));
    switch (grouped.type) {
      case 'read_group':
        content = items.length === 1 ? <ReadToolBlock {...items[0]} /> : <ReadToolGroupBlock items={items} />;
        break;
      case 'edit_group':
        // Keep the component mounted when the first edit grows into a batch.
        content = <EditToolBlock items={items} />;
        break;
      case 'bash_group':
        content = items.length === 1
          ? <BashToolBlock {...items[0]} />
          : <BashToolGroupBlock items={items} deniedToolIds={window.__deniedToolIds} />;
        break;
      case 'search_group':
        content = <SearchToolGroupBlock items={items} />;
        break;
    }
  }
  return <div className="content-block">{content}</div>;
});

interface GroupedBlocksRendererProps {
  message: ClaudeMessage;
  messageIndex: number;
  messageKey: string;
  t: TFunction;
  getMessageText: (message: ClaudeMessage) => string;
  findToolResult: (toolId: string | undefined, messageIndex: number) => ToolResultBlock | null | undefined;
  isProviderNotConfigured: boolean;
  errorDiagnosticPattern: DiagnosticPattern | null;
  isEmptyStreamingPlaceholder: boolean;
  currentProvider?: string;
  groupedBlocks: GroupedBlock[];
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
  t,
  getMessageText,
  findToolResult,
  isProviderNotConfigured,
  errorDiagnosticPattern,
  isEmptyStreamingPlaceholder,
  currentProvider,
  groupedBlocks,
  renderedBlockCount,
  isMessageStreaming,
  isThinking,
  isLast,
  isThinkingExpanded,
  onToggleThinking,
  onNavigateToProviderSettings,
  onNavigateToDependencySettings,
}: GroupedBlocksRendererProps) {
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
      {groupedBlocks.map((grouped) => (
        <GroupedBlockView
          key={getGroupedBlockKey(grouped, messageIndex, messageKey)}
          grouped={grouped}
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
        />
      ))}
    </>
  );
});
