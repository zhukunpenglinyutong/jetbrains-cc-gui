import { memo, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { ToolResultRawContext } from '../contexts/SubagentContext';
import type { HistorySelection } from '../hooks/useHistoryDirectory';
import { useMessageProcessing } from '../hooks/useMessageProcessing';
import type { ClaudeRawMessage } from '../types';
import { extractMarkdownContent } from '../utils/copyUtils';
import { displayToolResults } from '../utils/displayToolResults';
import { reconcileMessageKeys } from '../utils/messageUtils';
import { MessageItem } from './MessageItem';
import { activityTimeline, assistantLayout } from './MessageItem/activityTimeline';

interface Props {
  selection: HistorySelection;
  provider: string;
  sessionId: string;
  ordinal: number;
  onReturn: () => void;
}

// Keep one distant turn above the normal paging link. It owns its tool
// receipts even when a live reply reuses the same tool IDs.
export const HistoryTurn = memo(function HistoryTurn({ selection, provider, sessionId, ordinal, onReturn }: Props) {
  const { t } = useTranslation();
  const { messages, prompt } = selection;
  const { mergedMessages, getMessageText, getContentBlocks } = useMessageProcessing({ messages, currentSessionId: sessionId, t });
  const { keys, layouts, findToolResult, getRaw } = useMemo(() => {
    const rawByTool = new Map<string, ClaudeRawMessage>();
    for (const message of messages) {
      const raw = message.raw;
      if (!raw || typeof raw !== 'object') continue;
      const blocks = raw.content ?? raw.message?.content;
      if (!Array.isArray(blocks)) continue;
      for (const block of blocks) {
        if (block?.type === 'tool_result' && block.tool_use_id) rawByTool.set(block.tool_use_id, raw);
      }
    }
    const findToolResult = displayToolResults(new Set(rawByTool.keys()), messages, mergedMessages, getContentBlocks, () => null);
    return {
      keys: reconcileMessageKeys(mergedMessages, undefined, `history:${prompt.id}`).keys,
      layouts: activityTimeline(mergedMessages, 0, (row, index) => assistantLayout(getContentBlocks(row), false, provider,
        block => findToolResult(block.id, index, block))).layouts,
      findToolResult,
      getRaw: (id: string) => rawByTool.get(id) ?? null,
    };
  }, [messages, mergedMessages, getContentBlocks, prompt.id, provider]);
  return (
    <section className="directory-history-turn">
      <ToolResultRawContext.Provider value={getRaw}>
        {mergedMessages.map((message, i) => (
          <MessageItem key={keys[i]} message={message} messageKey={keys[i]} messageIndex={i}
            isLast={i === mergedMessages.length - 1} streamingActive={false} isThinking={false}
            currentProvider={provider} t={t} layout={layouts.get(i)} findToolResult={findToolResult}
            getMessageText={getMessageText} getContentBlocks={getContentBlocks} extractMarkdownContent={extractMarkdownContent} />
        ))}
      </ToolResultRawContext.Provider>
      <button type="button" onClick={onReturn}>
        {t('chat.directory.return', { number: ordinal })}
        <span className="codicon codicon-arrow-down" aria-hidden="true" />
      </button>
    </section>
  );
});
