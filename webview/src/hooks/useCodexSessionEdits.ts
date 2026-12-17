import { useEffect, useMemo, useRef, useState } from 'react';
import type { ClaudeMessage, ClaudeRawMessage } from '../types';
import { sendToJava } from '../utils/bridge';
import { isMcpToolCall } from '../utils/mcpFileToolInput';

const mcpKey = (raw: ClaudeRawMessage, id: string) => JSON.stringify([raw.codexTurnId, id]);

function hasMatchingReceipt(call: ClaudeRawMessage, id: string, next?: ClaudeMessage): boolean {
  const receipt = next?.raw;
  if (next?.type !== 'user' || !receipt || typeof receipt !== 'object'
    || receipt.codexThreadId !== call.codexThreadId || receipt.codexTurnId !== call.codexTurnId
    || receipt.codexItemType !== call.codexItemType || call.codexItemId !== id
    || receipt.codexItemId !== id + ':result') return false;
  const results = receipt.message?.content ?? receipt.content;
  const result = Array.isArray(results) && results.length === 1 ? results[0] : undefined;
  return result?.type === 'tool_result' && result.tool_use_id === id && result.is_error === false;
}

/** Reads the file ledger without expanding every historical message into the chat. */
export function useCodexSessionEdits(provider: string, sessionId: string | null,
  messages: ClaudeMessage[], streaming: boolean): ClaudeMessage[] {
  const [snapshot, setSnapshot] = useState<{ sessionId: string; messages: ClaudeMessage[] } | null>(null);
  const pending = useRef<string | null>(null);
  useEffect(() => {
    if (provider !== 'codex' || !sessionId) return;
    const receive = (event: Event) => {
      const data = (event as CustomEvent).detail;
      if (data?.requestType !== 'codex_native_read_thread' || data.requestId !== pending.current
        || data.thread?.id !== sessionId || !Array.isArray(data.fileChangeMessages) || data.error) return;
      pending.current = null;
      if (typeof data.thread.name === 'string' && data.thread.name.trim()) {
        window.updateSessionTitle?.(sessionId, data.thread.name);
      }
      setSnapshot({ sessionId, messages: data.fileChangeMessages.map((raw: ClaudeRawMessage) => ({
        type: raw.type, raw,
      })) });
    };
    window.addEventListener('codex-native-data', receive);
    return () => { pending.current = null; window.removeEventListener('codex-native-data', receive); };
  }, [provider, sessionId]);
  useEffect(() => {
    if (provider !== 'codex' || !sessionId || streaming) return;
    const requestId = `session-edits-${crypto.randomUUID()}`;
    pending.current = requestId;
    sendToJava('codex_native_read_thread', { threadId: sessionId, requestId, params: { fileChangesOnly: true } });
  }, [provider, sessionId, streaming]);

  return useMemo(() => {
    if (provider !== 'codex' || snapshot?.sessionId !== sessionId) return messages;
    // Native item IDs unify saved and live snapshots. A native file-only
    // projection cannot erase legacy tools omitted by that protocol surface.
    const merged = new Map<string, ClaudeMessage>();
    for (const message of [...snapshot.messages, ...messages]) {
      if (message.type !== 'assistant' || !message.raw || typeof message.raw !== 'object') continue;
      if (message.raw.codexThreadId && message.raw.codexThreadId !== sessionId) continue;
      const content = message.raw.message?.content ?? message.raw.content;
      if (!Array.isArray(content)) continue;
      for (const block of content) {
        if (block.type !== 'tool_use' || block.name !== 'file_change' || !block.id || isMcpToolCall(block.name, block.input ?? {})) continue;
        const previous = merged.get(block.id)?.raw;
        const previousBlocks = previous && typeof previous === 'object' ? previous.message?.content : undefined;
        const previousBlock = Array.isArray(previousBlocks) ? previousBlocks[0] : undefined;
        const previousInput = previousBlock?.type === 'tool_use' ? previousBlock.input : undefined;
        if (previousInput?.status === 'completed' && block.input?.status !== 'completed') continue;
        merged.set(block.id, { ...message, raw: { ...message.raw, message: { content: [block] } } });
      }
    }
    const visibleNativeIds = new Set<string>();
    const visibleMcp = new Set<string>();
    const retained = messages.flatMap(message => {
      if (message.type !== 'assistant' || !message.raw || typeof message.raw !== 'object') return [message];
      // Same thread guard as the merge loop: a cross-thread message never
      // entered `merged`, so its file_change blocks must not be dropped here.
      if (message.raw.codexThreadId && message.raw.codexThreadId !== sessionId) return [message];
      const raw = message.raw;
      const content = raw.message?.content ?? raw.content;
      if (!Array.isArray(content)) return [message];
      const blocks = content.flatMap(block => {
        if (block.type !== 'tool_use' || !block.id) return [block];
        if (isMcpToolCall(block.name, block.input ?? {})) {
          visibleMcp.add(mcpKey(raw, block.id));
          return [block];
        }
        if (block.name !== 'file_change') return [block];
        const canonical = merged.get(block.id)?.raw;
        if (!canonical || typeof canonical !== 'object' || visibleNativeIds.has(block.id)) return [];
        visibleNativeIds.add(block.id);
        const canonicalBlocks = canonical.message?.content;
        return Array.isArray(canonicalBlocks) ? canonicalBlocks : [block];
      });
      if (blocks.length === content.length && blocks.every((block, index) => block === content[index])) return [message];
      if (!blocks.length) return [];
      return [{ ...message, raw: { ...message.raw, message: { ...message.raw.message, content: blocks } } }];
    });
    // Walk the snapshot in order. Keep an older MCP call and its compact receipt
    // together, never attaching a saved result to a revised visible call.
    const earlier: ClaudeMessage[] = [];
    for (const [index, message] of snapshot.messages.entries()) {
      const raw = message.raw;
      if (message.type !== 'assistant' || !raw || typeof raw !== 'object'
        || (raw.codexThreadId && raw.codexThreadId !== sessionId)) continue;
      const content = raw.message?.content ?? raw.content;
      if (!Array.isArray(content)) continue;
      for (const block of content) {
        if (block.type !== 'tool_use' || !block.id) continue;
        if (isMcpToolCall(block.name, block.input ?? {})) {
          const key = mcpKey(raw, block.id);
          const next = snapshot.messages[index + 1];
          if (content.length !== 1 || visibleMcp.has(key) || !hasMatchingReceipt(raw, block.id, next)) continue;
          visibleMcp.add(key);
          earlier.push(message, next);
        } else if (block.name === 'file_change' && !visibleNativeIds.has(block.id)) {
          const canonical = merged.get(block.id);
          if (!canonical) continue;
          visibleNativeIds.add(block.id);
          earlier.push(canonical);
        }
      }
    }
    return earlier.concat(retained);
  }, [provider, sessionId, snapshot, messages]);
}
