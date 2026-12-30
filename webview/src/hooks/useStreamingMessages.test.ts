import { renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { useStreamingMessages } from './useStreamingMessages';
import type { ClaudeMessage } from '../types';
import { getContentBlocks, normalizeBlocks } from '../utils/messageUtils';

const localizeMessage = (text: string) => text;
const t = ((key: string) => key) as any;

const getRenderedBlocks = (message: ClaudeMessage) =>
  getContentBlocks(
    message,
    (raw) => normalizeBlocks(raw, localizeMessage, t),
    localizeMessage,
  );

// Enumerate every way the bridge can coalesce adjacent deltas, in order.
function* deltaBatches(tokens: string[]): Generator<string[]> {
  if (tokens.length === 0) {
    yield [];
    return;
  }
  for (let size = 1; size <= tokens.length; size++) {
    for (const rest of deltaBatches(tokens.slice(size))) {
      yield [tokens.slice(0, size).join(''), ...rest];
    }
  }
}

describe('useStreamingMessages', () => {
  it('reads and extends the same block array as the replay baseline', () => {
    const { result } = renderHook(() => useStreamingMessages());
    const stream = result.current;
    const blocks = [{ type: 'thinking' as const, thinking: 'start' }];
    const nested = { content: [{ type: 'text' as const, text: 'outer' }], message: { content: blocks } };
    const outer = { content: blocks, message: { content: 'summary' } };
    stream.streamingThinkingRef.current = 'start here';
    for (const raw of [nested, outer]) {
      const patched = stream.patchAssistantForStreaming({ type: 'assistant', raw });
      expect(stream.extractRawBlocks(patched.raw)).toMatchObject([{ thinking: 'start here' }]);
      expect(getRenderedBlocks(patched)).toMatchObject([{ type: 'thinking', thinking: 'start here' }]);
      expect(stream.extractRawBlocks(raw)).toBe(blocks);
      expect(stream.patchAssistantForStreaming(patched).raw).toBe(patched.raw);
    }
  });

  it('keeps closed thoughts by reference while extending a later thought across a tool', () => {
    const { result } = renderHook(() => useStreamingMessages());
    const stream = result.current;
    const closed = { type: 'thinking' as const, thinking: '思考🧩'.repeat(250_000) };
    const tool = { type: 'tool_use' as const, id: 'read' };
    stream.streamingThinkingRef.current = closed.thinking;
    stream.recordStreamingBlockReset();
    stream.streamingThinkingRef.current += 'new thought';
    const row = stream.patchAssistantForStreaming({
      type: 'assistant', content: '',
      raw: { message: { content: [closed, tool, { type: 'thinking', thinking: 'new' }] } },
    });
    const blocks = stream.extractRawBlocks(row.raw);
    expect(blocks[0]).toBe(closed);
    expect(blocks[1]).toBe(tool);
    expect(blocks[2].thinking).toBe('new thought');
  });

  it('sets .content from streamingContentRef and syncs a single raw text block', () => {
    const { result } = renderHook(() => useStreamingMessages());

    result.current.streamingContentRef.current = 'Hello world';

    const assistant: ClaudeMessage = {
      type: 'assistant',
      content: '',
      isStreaming: false,
      raw: {
        message: {
          content: [{ type: 'text', text: 'Hello' }],
        },
      },
    };

    const patched = result.current.patchAssistantForStreaming(assistant);

    expect(patched.content).toBe('Hello world');
    expect(patched.isStreaming).toBe(true);
    // raw text block should stay aligned with what the UI renders during streaming
    const rawContent = (patched.raw as any).message.content;
    expect(rawContent).toHaveLength(1);
    expect(rawContent[0]).toMatchObject({ type: 'text', text: 'Hello world' });
  });

  it('preserves tool_use blocks in raw unchanged', () => {
    const { result } = renderHook(() => useStreamingMessages());

    result.current.streamingContentRef.current = 'Running command.';

    const assistant: ClaudeMessage = {
      type: 'assistant',
      content: 'Running command.',
      isStreaming: true,
      raw: {
        message: {
          content: [
            { type: 'text', text: 'Running command.' },
            { type: 'tool_use', id: 'bash-1', name: 'run_command', input: { command: 'ls' } },
          ],
        },
      },
    };

    const patched = result.current.patchAssistantForStreaming(assistant);

    expect(patched.content).toBe('Running command.');
    const rawContent = (patched.raw as any).message.content;
    expect(rawContent).toHaveLength(2);
    expect(rawContent[1]).toMatchObject({ type: 'tool_use', id: 'bash-1' });
  });

  it('preserves thinking blocks in raw unchanged', () => {
    const { result } = renderHook(() => useStreamingMessages());

    result.current.streamingContentRef.current = 'Done.';

    const assistant: ClaudeMessage = {
      type: 'assistant',
      content: 'Done.',
      isStreaming: true,
      raw: {
        message: {
          content: [
            { type: 'thinking', thinking: 'Let me think about this.' },
            { type: 'text', text: 'Done.' },
          ],
        },
      },
    };

    const patched = result.current.patchAssistantForStreaming(assistant);

    const rawContent = (patched.raw as any).message.content;
    expect(rawContent).toHaveLength(2);
    expect(rawContent[0]).toMatchObject({ type: 'thinking', thinking: 'Let me think about this.' });
  });

  it('uses backend content when it is longer than delta content (never goes backwards)', () => {
    const { result } = renderHook(() => useStreamingMessages());

    // Delta throttler hasn't flushed yet — streamingContentRef is behind
    result.current.streamingContentRef.current = 'ABC';

    const assistant: ClaudeMessage = {
      type: 'assistant',
      content: 'ABCDE',  // backend snapshot is ahead
      isStreaming: true,
      raw: { message: { content: [{ type: 'text', text: 'ABCDE' }] } },
    };

    const patched = result.current.patchAssistantForStreaming(assistant);

    // Should keep the longer backend content, not jump back to 'ABC'
    expect(patched.content).toBe('ABCDE');
    expect(patched.isStreaming).toBe(true);
  });

  it('uses delta content when it is longer than backend content', () => {
    const { result } = renderHook(() => useStreamingMessages());

    result.current.streamingContentRef.current = 'ABCDEF';

    const assistant: ClaudeMessage = {
      type: 'assistant',
      content: 'ABC',
      isStreaming: true,
      raw: { message: { content: [{ type: 'text', text: 'ABC' }] } },
    };

    const patched = result.current.patchAssistantForStreaming(assistant);

    expect(patched.content).toBe('ABCDEF');
  });

  it('handles missing raw gracefully', () => {
    const { result } = renderHook(() => useStreamingMessages());

    result.current.streamingContentRef.current = 'Response';

    const assistant: ClaudeMessage = {
      type: 'assistant',
      content: '',
      isStreaming: true,
    };

    const patched = result.current.patchAssistantForStreaming(assistant);

    expect(patched.content).toBe('Response');
    expect(patched.isStreaming).toBe(true);
    expect(patched.raw).toBeUndefined();
  });

  it('extractRawBlocks correctly extracts blocks from raw', () => {
    const { result } = renderHook(() => useStreamingMessages());

    const blocks = result.current.extractRawBlocks({
      message: {
        content: [
          { type: 'text', text: 'Hello' },
          { type: 'thinking', thinking: 'Thinking...' },
        ],
      },
    });

    expect(blocks).toHaveLength(2);
    expect(blocks[0]).toMatchObject({ type: 'text', text: 'Hello' });
    expect(blocks[1]).toMatchObject({ type: 'thinking', thinking: 'Thinking...' });
  });

  it('extractRawBlocks returns empty array for null/undefined raw', () => {
    const { result } = renderHook(() => useStreamingMessages());

    expect(result.current.extractRawBlocks(null)).toEqual([]);
    expect(result.current.extractRawBlocks(undefined)).toEqual([]);
    expect(result.current.extractRawBlocks({})).toEqual([]);
  });

  it('keeps rendered text blocks in sync with streaming content when backend raw text is stale', () => {
    const { result } = renderHook(() => useStreamingMessages());

    result.current.streamingContentRef.current = 'ABCDE';

    const assistant: ClaudeMessage = {
      type: 'assistant',
      content: 'ABC',
      isStreaming: true,
      raw: {
        message: {
          content: [{ type: 'text', text: 'ABC' }],
        },
      },
    };

    const patched = result.current.patchAssistantForStreaming(assistant);
    const renderedBlocks = getRenderedBlocks(patched);

    expect(renderedBlocks).toHaveLength(1);
    expect(renderedBlocks[0]).toMatchObject({ type: 'text', text: 'ABCDE' });
  });

  it('creates a visible thinking block before the first backend snapshot arrives', () => {
    const { result } = renderHook(() => useStreamingMessages());

    result.current.streamingThinkingRef.current = 'Thinking before snapshot';

    const assistant: ClaudeMessage = {
      type: 'assistant',
      content: '',
      isStreaming: true,
    };

    const patched = result.current.patchAssistantForStreaming(assistant);
    const renderedBlocks = getRenderedBlocks(patched);

    expect(renderedBlocks).toHaveLength(1);
    expect(renderedBlocks[0]).toMatchObject({
      type: 'thinking',
      thinking: 'Thinking before snapshot',
      text: 'Thinking before snapshot',
    });
  });

  it('does not duplicate earlier thinking content when a second thinking block follows a tool_use', () => {
    // Extended thinking turn:
    //   thinking_seg1 → tool_use → thinking_seg2
    // streamingThinkingRef accumulates the whole turn ("Let me think...Now I need...").
    // Backend raw blocks already split it into [thinking_1, tool_use, thinking_2].
    // The sync function must only assign the suffix ("Now I need...") to the
    // second block, not the cumulative buffer.
    const { result } = renderHook(() => useStreamingMessages());

    result.current.streamingThinkingRef.current = 'Let me think...Now I need...';

    const assistant: ClaudeMessage = {
      type: 'assistant',
      content: '',
      isStreaming: true,
      raw: {
        message: {
          content: [
            { type: 'thinking', thinking: 'Let me think...', text: 'Let me think...' },
            { type: 'tool_use', id: 'search-1', name: 'search', input: { q: 'foo' } },
            { type: 'thinking', thinking: 'Now I need...', text: 'Now I need...' },
          ],
        },
      },
    };

    const patched = result.current.patchAssistantForStreaming(assistant);
    const rawContent = (patched.raw as any).message.content as ContentBlockTest[];

    expect(rawContent).toHaveLength(3);
    expect(rawContent[0]).toMatchObject({ type: 'thinking', thinking: 'Let me think...' });
    expect(rawContent[1]).toMatchObject({ type: 'tool_use', id: 'search-1' });
    // The critical assertion: second thinking block must NOT contain "Let me think..."
    expect(rawContent[2]).toMatchObject({ type: 'thinking', thinking: 'Now I need...' });
  });

  it('places new thinking before the first tool and new prose after it', () => {
    const { result } = renderHook(() => useStreamingMessages());
    const stream = result.current;
    const tool = { type: 'tool_use', name: 'Read', id: 'tool', input: {} } as const;
    stream.streamingThinkingRef.current = 'Plan';
    stream.streamingContentRef.current = 'Answer';
    const patched = stream.patchAssistantForStreaming({ type: 'assistant', raw: { content: [tool] } });
    expect(stream.extractRawBlocks(patched.raw)).toEqual([
      { type: 'thinking', thinking: 'Plan', text: 'Plan' }, tool, { type: 'text', text: 'Answer' },
    ]);
  });

  it('keeps closed prose intact when only a thinking block follows it', () => {
    const { result } = renderHook(() => useStreamingMessages());
    const stream = result.current;
    const blocks = [{ type: 'text', text: 'Intro' } as const, { type: 'thinking', thinking: 'Plan' } as const];
    stream.streamingContentRef.current = 'IntroNext';
    const patched = stream.patchAssistantForStreaming({ type: 'assistant', raw: { content: blocks } });
    expect(patched.content).toBe('IntroNext');
    expect(stream.extractRawBlocks(patched.raw)).toBe(blocks);
    expect(blocks[0]).toEqual({ type: 'text', text: 'Intro' });
  });

  it('reads text-only thinking segments and extends just the matching tail in both fields', () => {
    const { result } = renderHook(() => useStreamingMessages());
    const stream = result.current;
    const first = { type: 'thinking', text: 'First' } as const;
    const last = { type: 'thinking', text: 'Sec', native: true } as const;
    const blocks = [first, last];
    const assistant: ClaudeMessage = { type: 'assistant', raw: { content: blocks } };
    stream.streamingThinkingRef.current = 'FirstDifferent';
    expect(stream.extractRawBlocks(stream.patchAssistantForStreaming(assistant).raw)).toBe(blocks);
    stream.streamingThinkingRef.current = 'FirstSecond';
    const patched = stream.extractRawBlocks(stream.patchAssistantForStreaming(assistant).raw);
    expect(patched[0]).toBe(first);
    expect(patched[1]).toEqual({ ...last, text: 'Second', thinking: 'Second' });
    expect(last.text).toBe('Sec');
  });

  it('appends streamed text after trailing tool_use blocks instead of moving the tool card to the bottom', () => {
    const { result } = renderHook(() => useStreamingMessages());

    const assistant: ClaudeMessage = {
      type: 'assistant',
      content: 'Before tool.',
      isStreaming: true,
      raw: {
        message: {
          content: [
            { type: 'text', text: 'Before tool.' },
            { type: 'tool_use', id: 'bash-1', name: 'shell_command', input: { command: 'git status' } },
          ],
        },
      },
    };

    result.current.streamingContentRef.current = 'Before tool.';
    const toolAppeared = result.current.patchAssistantForStreaming(assistant);
    expect(((toolAppeared.raw as any).message.content as ContentBlockTest[]).map((block) => block.type))
      .toEqual(['text', 'tool_use']);

    result.current.streamingContentRef.current = 'Before tool.After tool.';
    const patched = result.current.patchAssistantForStreaming(toolAppeared);
    const rawContent = (patched.raw as any).message.content as ContentBlockTest[];

    expect(rawContent.map((block) => block.type)).toEqual(['text', 'tool_use', 'text']);
    expect(rawContent[0]).toMatchObject({ type: 'text', text: 'Before tool.' });
    expect(rawContent[1]).toMatchObject({ type: 'tool_use', id: 'bash-1' });
    expect(rawContent[2]).toMatchObject({ type: 'text', text: 'After tool.' });

    result.current.streamingContentRef.current = 'Before tool.After tool.More output.';
    const patchedAgain = result.current.patchAssistantForStreaming(patched);
    const updatedRawContent = (patchedAgain.raw as any).message.content as ContentBlockTest[];

    expect(updatedRawContent.map((block) => block.type)).toEqual(['text', 'tool_use', 'text']);
    expect(updatedRawContent[2]).toMatchObject({ type: 'text', text: 'After tool.More output.' });

    const staleBackendSnapshot: ClaudeMessage = {
      ...patchedAgain,
      content: 'Before tool.',
      raw: assistant.raw,
    };

    const recoveredFromStaleSnapshot = result.current.patchAssistantForStreaming(staleBackendSnapshot);
    const recoveredRawContent = (recoveredFromStaleSnapshot.raw as any).message.content as ContentBlockTest[];

    expect(recoveredRawContent.map((block) => block.type)).toEqual(['text', 'tool_use', 'text']);
    expect(recoveredRawContent[2]).toMatchObject({ type: 'text', text: 'After tool.More output.' });
  });

  it('splits already-buffered text when the first tool snapshot arrives late', () => {
    const { result } = renderHook(() => useStreamingMessages());

    result.current.streamingContentRef.current = 'Before tool.After tool.';

    const assistant: ClaudeMessage = {
      type: 'assistant',
      content: 'Before tool.',
      isStreaming: true,
      raw: {
        message: {
          content: [
            { type: 'text', text: 'Before tool.' },
            { type: 'tool_use', id: 'bash-late', name: 'shell_command', input: { command: 'git status' } },
          ],
        },
      },
    };

    const patched = result.current.patchAssistantForStreaming(assistant);
    const rawContent = (patched.raw as any).message.content as ContentBlockTest[];

    expect(rawContent.map((block) => block.type)).toEqual(['text', 'tool_use', 'text']);
    expect(rawContent[0]).toMatchObject({ type: 'text', text: 'Before tool.' });
    expect(rawContent[1]).toMatchObject({ type: 'tool_use', id: 'bash-late' });
    expect(rawContent[2]).toMatchObject({ type: 'text', text: 'After tool.' });
  });

  it('splits a consecutive thinking block before the backend snapshot arrives', () => {
    const { result } = renderHook(() => useStreamingMessages());

    result.current.streamingThinkingRef.current = 'First summary';
    result.current.recordStreamingBlockReset();
    result.current.streamingThinkingRef.current = 'First summarySecond summary';

    const assistant: ClaudeMessage = {
      type: 'assistant',
      content: '',
      isStreaming: true,
      raw: {
        message: {
          content: [{ type: 'thinking', thinking: 'First summary', text: 'First summary' }],
        },
      },
    };

    const patched = result.current.patchAssistantForStreaming(assistant);
    const rawContent = (patched.raw as any).message.content as ContentBlockTest[];

    expect(rawContent).toHaveLength(2);
    expect(rawContent[0]).toMatchObject({ type: 'thinking', thinking: 'First summary' });
    expect(rawContent[1]).toMatchObject({ type: 'thinking', thinking: 'Second summary' });
  });

  it('splits a merged backend thinking block at a recorded boundary', () => {
    const { result } = renderHook(() => useStreamingMessages());

    result.current.streamingThinkingRef.current = 'First';
    result.current.recordStreamingBlockReset();
    result.current.streamingThinkingRef.current = 'FirstSecond';

    const assistant: ClaudeMessage = {
      type: 'assistant',
      content: '',
      isStreaming: true,
      raw: {
        message: {
          content: [{ type: 'thinking', thinking: 'FirstSecond', text: 'FirstSecond' }],
        },
      },
    };

    const patched = result.current.patchAssistantForStreaming(assistant);
    const rawContent = (patched.raw as any).message.content as ContentBlockTest[];

    expect(rawContent.map((block) => block.thinking)).toEqual(['First', 'Second']);
  });

  it('keeps thinking segments in order across consecutive tool calls and a lagging snapshot', () => {
    const { result } = renderHook(() => useStreamingMessages());
    const stream = result.current;
    const firstThinking = { type: 'thinking', thinking: 'Plan the first call' } as const;
    const firstText = { type: 'text', text: 'Checking the first result.' } as const;
    const firstTool = { type: 'tool_use', id: 'first-tool', name: 'Read', input: {} } as const;
    const secondThinking = { type: 'thinking', thinking: 'Plan the second call' } as const;
    const secondTool = { type: 'tool_use', id: 'second-tool', name: 'Read', input: {} } as const;
    const finalThinking = { type: 'thinking', thinking: 'Combine both results' } as const;
    const firstSnapshot: ClaudeMessage = {
      type: 'assistant',
      content: firstText.text,
      raw: { message: { content: [firstThinking, firstText, firstTool] } },
    };
    const renderedBlocks = (snapshot: ClaudeMessage) => stream.extractRawBlocks(stream.patchAssistantForStreaming(snapshot).raw)
      .map(block => block.thinking ?? block.text ?? block.id);

    stream.streamingThinkingRef.current = firstThinking.thinking;
    stream.recordStreamingBlockReset();
    stream.streamingContentRef.current = firstText.text;
    stream.recordStreamingBlockReset();
    expect(renderedBlocks(firstSnapshot)).toEqual([firstThinking.thinking, firstText.text, firstTool.id]);

    stream.streamingThinkingRef.current += secondThinking.thinking;
    expect(renderedBlocks(firstSnapshot)).toEqual([firstThinking.thinking, firstText.text, firstTool.id, secondThinking.thinking]);

    stream.recordStreamingBlockReset();
    const secondSnapshot: ClaudeMessage = {
      ...firstSnapshot,
      raw: { message: { content: [firstThinking, firstText, firstTool, secondThinking, secondTool] } },
    };
    stream.streamingThinkingRef.current += finalThinking.thinking;
    expect(renderedBlocks(secondSnapshot)).toEqual([
      firstThinking.thinking, firstText.text, firstTool.id, secondThinking.thinking, secondTool.id, finalThinking.thinking,
    ]);
  });

  it.each(['text', 'thinking'] as const)(
    'grows a trailing %s block after the backend revises a closed block',
    (kind) => {
      const { result } = renderHook(() => useStreamingMessages());
      const stream = result.current;
      const buffer = kind === 'text' ? stream.streamingContentRef : stream.streamingThinkingRef;
      const block = (value: string) => kind === 'text' ? { type: kind, text: value } : { type: kind, thinking: value };
      const first = 'Before';
      const revised = 'Before (revised by the backend)';
      const partialTail = 'The ans';
      const completeTail = 'The answer starts here';
      const tool = { type: 'tool_use', name: 'Read', id: 'tool', input: {} } as const;
      buffer.current = first;
      stream.recordStreamingBlockReset();
      buffer.current += completeTail;
      const message: ClaudeMessage = {
        type: 'assistant',
        content: kind === 'text' ? revised + partialTail : '',
        raw: { message: { content: [block(revised), tool, block(partialTail)] } },
      };

      const patched = stream.patchAssistantForStreaming(message);

      expect(stream.extractRawBlocks(patched.raw)).toMatchObject([block(revised), tool, block(completeTail)]);
      expect(patched.content).toBe(kind === 'text' ? revised + completeTail : '');
      expect(buffer.current).toBe(first + completeTail);

      if (kind === 'text') {
        // The bridge's snapshot merge can supply the buffered text in .content.
        expect(stream.patchAssistantForStreaming({ ...message, content: buffer.current })).toMatchObject({
          content: revised + completeTail,
          raw: patched.raw,
        });
      }
      buffer.current = first + 'An unrelated tail';
      expect(stream.extractRawBlocks(stream.patchAssistantForStreaming(message).raw)).toEqual(
        stream.extractRawBlocks(message.raw),
      );
    },
  );

  it.each(['text', 'thinking'] as const)(
    'preserves tool order and the longest matching %s suffix across delta batches and snapshot replays',
    (kind) => {
      const { result } = renderHook(() => useStreamingMessages());
      const stream = result.current;
      const active = kind === 'text' ? stream.streamingContentRef : stream.streamingThinkingRef;
      const block = (value: string) => kind === 'text' ? { type: kind, text: value } : { type: kind, thinking: value };
      const tokens = ['答', '🚀', 'a', '!'];
      const tools = ['first', 'second'].map(id => ({ type: 'tool_use', id, name: 'Read', input: { path: id } } as const));

      for (const revised of [false, true]) {
        const thinking = revised ? 'Updated plan' : 'Plan🤔';
        const text = revised ? 'Updated intro' : 'Intro📚';
        const closed = [{ type: 'thinking', thinking } as const, { type: 'text', text } as const, ...tools];
        const summary = (tail: string) => kind === 'text' ? text + tail : text;
        // A revised snapshot needs a nonempty prefix to identify the active
        // block. Without a rewrite the snapshot can lag behind both channels.
        for (let length = revised ? 1 : 0; length <= tokens.length; length++) {
          const prefix = tokens.slice(0, length).join('');
          const snapshot: ClaudeMessage = prefix ? {
            type: 'assistant',
            content: summary(prefix),
            raw: { message: { content: [...closed, block(prefix)] } },
          } : {
            type: 'assistant',
            content: 'Intro',
            raw: { message: { content: [{ type: 'thinking', thinking: 'Plan' }, { type: 'text', text: 'Intro' }, ...tools] } },
          };
          for (const batches of deltaBatches(tokens)) {
            const scenario = JSON.stringify({ revised, prefix, batches });
            stream.clearStreamingBlockResets();
            stream.streamingContentRef.current = '';
            stream.streamingThinkingRef.current = 'Plan🤔';
            stream.recordStreamingBlockReset();
            stream.streamingContentRef.current = 'Intro📚';
            stream.recordStreamingBlockReset();

            let message = snapshot;
            let received = '';
            for (const batch of batches) {
              received += batch;
              active.current += batch;
              message = stream.patchAssistantForStreaming(message);
              const tail = received.length > prefix.length ? received : prefix;
              expect(message, scenario).toMatchObject({
                content: summary(tail),
                raw: { message: { content: [...closed, block(tail)] } },
              });
            }
            expect(stream.patchAssistantForStreaming(snapshot), scenario).toEqual(message);
          }
        }
      }
    },
  );

  it('extends a short backend thinking block before adding the next block', () => {
    const { result } = renderHook(() => useStreamingMessages());

    result.current.streamingThinkingRef.current = 'First';
    result.current.recordStreamingBlockReset();
    result.current.streamingThinkingRef.current = 'FirstSecond';

    const assistant: ClaudeMessage = {
      type: 'assistant',
      content: '',
      isStreaming: true,
      raw: {
        message: {
          content: [{ type: 'thinking', thinking: 'Fi', text: 'Fi' }],
        },
      },
    };

    const patched = result.current.patchAssistantForStreaming(assistant);
    const rawContent = (patched.raw as any).message.content as ContentBlockTest[];

    expect(rawContent.map((block) => block.thinking)).toEqual(['First', 'Second']);
  });

  it('splits a merged backend text block at a recorded boundary', () => {
    const { result } = renderHook(() => useStreamingMessages());

    result.current.streamingContentRef.current = 'Before';
    result.current.recordStreamingBlockReset();
    result.current.streamingContentRef.current = 'BeforeAfter';

    const assistant: ClaudeMessage = {
      type: 'assistant',
      content: 'BeforeAfter',
      isStreaming: true,
      raw: {
        message: {
          content: [{ type: 'text', text: 'BeforeAfter' }],
        },
      },
    };

    const patched = result.current.patchAssistantForStreaming(assistant);
    const rawContent = (patched.raw as any).message.content as ContentBlockTest[];

    expect(rawContent.map((block) => block.text)).toEqual(['Before', 'After']);
  });

  it('fills lagging thinking placeholders before splitting later blocks', () => {
    const { result } = renderHook(() => useStreamingMessages());

    result.current.streamingThinkingRef.current = 'First';
    result.current.recordStreamingBlockReset();
    result.current.streamingThinkingRef.current = 'FirstSecond';
    result.current.recordStreamingBlockReset();
    result.current.streamingThinkingRef.current = 'FirstSecondThird';

    const assistant: ClaudeMessage = {
      type: 'assistant',
      content: '',
      isStreaming: true,
      raw: {
        message: {
          content: [
            { type: 'thinking', thinking: 'First', text: 'First' },
            { type: 'thinking', thinking: '', text: '' },
            { type: 'thinking', thinking: '', text: '' },
          ],
        },
      },
    };

    const patched = result.current.patchAssistantForStreaming(assistant);
    const rawContent = (patched.raw as any).message.content as ContentBlockTest[];

    expect(rawContent).toHaveLength(3);
    expect(rawContent.map((block) => block.thinking)).toEqual(['First', 'Second', 'Third']);
  });

  it('materializes the full block sequence when no backend block has arrived yet', () => {
    const { result } = renderHook(() => useStreamingMessages());

    result.current.streamingThinkingRef.current = 'First';
    result.current.recordStreamingBlockReset();
    result.current.streamingThinkingRef.current = 'FirstSecond';
    result.current.recordStreamingBlockReset();
    result.current.streamingThinkingRef.current = 'FirstSecondThird';

    const assistant: ClaudeMessage = {
      type: 'assistant',
      content: '',
      isStreaming: true,
      raw: { message: { content: [] } },
    };

    const patched = result.current.patchAssistantForStreaming(assistant);
    const rawContent = (patched.raw as any).message.content as ContentBlockTest[];

    expect(rawContent).toHaveLength(3);
    expect(rawContent.map((block) => block.thinking)).toEqual(['First', 'Second', 'Third']);
  });

  it('keeps materializing later blocks when earlier boundaries are already covered by the backend', () => {
    const { result } = renderHook(() => useStreamingMessages());

    result.current.streamingThinkingRef.current = 'First';
    result.current.recordStreamingBlockReset();
    result.current.streamingThinkingRef.current = 'FirstSecond';
    result.current.recordStreamingBlockReset();
    result.current.streamingThinkingRef.current = 'FirstSecondThird';

    const assistant: ClaudeMessage = {
      type: 'assistant',
      content: '',
      isStreaming: true,
      raw: {
        message: {
          content: [
            { type: 'thinking', thinking: 'First', text: 'First' },
            { type: 'thinking', thinking: 'Second', text: 'Second' },
          ],
        },
      },
    };

    const patched = result.current.patchAssistantForStreaming(assistant);
    const rawContent = (patched.raw as any).message.content as ContentBlockTest[];

    expect(rawContent).toHaveLength(3);
    expect(rawContent.map((block) => block.thinking)).toEqual(['First', 'Second', 'Third']);
  });

  it('extends the last thinking block as new deltas arrive (single segment)', () => {
    const { result } = renderHook(() => useStreamingMessages());

    // Backend snapshot is one frame behind the delta channel
    result.current.streamingThinkingRef.current = 'Thinking longer now';

    const assistant: ClaudeMessage = {
      type: 'assistant',
      content: '',
      isStreaming: true,
      raw: {
        message: {
          content: [{ type: 'thinking', thinking: 'Thinking', text: 'Thinking' }],
        },
      },
    };

    const patched = result.current.patchAssistantForStreaming(assistant);
    const rawContent = (patched.raw as any).message.content as ContentBlockTest[];

    expect(rawContent).toHaveLength(1);
    expect(rawContent[0]).toMatchObject({ type: 'thinking', thinking: 'Thinking longer now' });
  });

  it('keeps backend raw structure intact when the cumulative thinking buffer cannot be reconciled', () => {
    const { result } = renderHook(() => useStreamingMessages());

    // streamingThinkingRef does not start with the earlier block's text — could
    // happen if the backend rewrote earlier blocks via dedup.  Sync function
    // should leave structure untouched rather than overwriting incorrectly.
    result.current.streamingThinkingRef.current = 'Completely different content';

    const assistant: ClaudeMessage = {
      type: 'assistant',
      content: '',
      isStreaming: true,
      raw: {
        message: {
          content: [
            { type: 'thinking', thinking: 'Original first', text: 'Original first' },
            { type: 'tool_use', id: 't1', name: 'noop', input: {} },
            { type: 'thinking', thinking: 'Original second', text: 'Original second' },
          ],
        },
      },
    };

    const patched = result.current.patchAssistantForStreaming(assistant);
    const rawContent = (patched.raw as any).message.content as ContentBlockTest[];

    expect(rawContent[0]).toMatchObject({ thinking: 'Original first' });
    expect(rawContent[2]).toMatchObject({ thinking: 'Original second' });
  });

  it('preserves the latest thinking block until the buffer can extend its snapshot', () => {
    const { result } = renderHook(() => useStreamingMessages());

    const assistant: ClaudeMessage = {
      type: 'assistant',
      content: '',
      isStreaming: true,
      raw: {
        message: {
          content: [
            { type: 'thinking', thinking: 'ABC', text: 'ABC' },
            { type: 'tool_use', id: 't1', name: 'noop', input: {} },
            { type: 'thinking', thinking: 'A full thought', text: 'A full thought' },
          ],
        },
      },
    };

    // A delayed prefix and a divergent buffer both leave the snapshot intact,
    // even when the divergent buffer is longer than the whole snapshot.
    for (const buffered of ['ABCA full', 'ABC full thought with live output']) {
      result.current.streamingThinkingRef.current = buffered;
      expect(getRenderedBlocks(result.current.patchAssistantForStreaming(assistant))[2])
        .toMatchObject({ type: 'thinking', thinking: 'A full thought' });
    }

    result.current.streamingThinkingRef.current = 'ABCA full thought with live output';
    expect(getRenderedBlocks(result.current.patchAssistantForStreaming(assistant))[2])
      .toMatchObject({ type: 'thinking', thinking: 'A full thought with live output' });
  });

  it('does not shrink a fuller snapshot text block when the delta buffer fell behind', () => {
    const { result } = renderHook(() => useStreamingMessages());

    result.current.streamingContentRef.current = 'Continued text';

    const assistant: ClaudeMessage = {
      type: 'assistant',
      content: 'Continued text',
      isStreaming: true,
      raw: {
        message: {
          content: [
            { type: 'text', text: 'Continued text and more' },
          ],
        },
      },
    };

    const patched = result.current.patchAssistantForStreaming(assistant);
    const rawContent = (patched.raw as any).message.content as ContentBlockTest[];

    expect(rawContent[0]).toMatchObject({ type: 'text', text: 'Continued text and more' });
  });

  it('keeps previously missing prose before the tool when its snapshot catches up', () => {
    const { result } = renderHook(() => useStreamingMessages());
    const snapshot = (text: string): ClaudeMessage => ({
      type: 'assistant',
      content: text,
      raw: { message: { content: [{ type: 'text', text }, { type: 'tool_use', id: 't1', name: 'Read', input: {} }] } },
    });

    result.current.streamingContentRef.current = 'Before';
    result.current.patchAssistantForStreaming(snapshot('Before'));
    result.current.recordStreamingBlockReset();

    const complete = snapshot('Before tool.');
    expect(getRenderedBlocks(result.current.patchAssistantForStreaming(complete))).toMatchObject([
      { type: 'text', text: 'Before tool.' },
      { type: 'tool_use', id: 't1' },
    ]);

    result.current.streamingContentRef.current = 'Before tool.After tool.';
    const blocks = getRenderedBlocks(result.current.patchAssistantForStreaming(complete));
    expect(blocks).toMatchObject([
      { type: 'text', text: 'Before tool.' },
      { type: 'tool_use', id: 't1' },
      { type: 'text', text: 'After tool.' },
    ]);
  });

  it('keeps a trailing snapshot text block when buffered text diverges', () => {
    const { result } = renderHook(() => useStreamingMessages());
    result.current.streamingContentRef.current = 'Partial. A longer divergent buffer.';
    const assistant: ClaudeMessage = {
      type: 'assistant', content: 'Corrected.',
      raw: { message: { content: [{ type: 'text', text: 'Corrected.' }] } },
    };

    const patched = result.current.patchAssistantForStreaming(assistant);
    expect(patched.content).toBe('Corrected.');
    expect(getRenderedBlocks(patched)).toMatchObject([{ type: 'text', text: 'Corrected.' }]);
  });

  it('uses raw snapshot text when the summary and a divergent delta share a shorter prefix', () => {
    const { result } = renderHook(() => useStreamingMessages());
    result.current.streamingContentRef.current = 'Read a different message.';
    const assistant: ClaudeMessage = {
      type: 'assistant', content: 'Read',
      raw: { message: { content: [{ type: 'text', text: 'Read the full snapshot.' }] } },
    };

    const patched = result.current.patchAssistantForStreaming(assistant);
    expect(patched.content).toBe('Read the full snapshot.');
    expect(getRenderedBlocks(patched)).toMatchObject([{ type: 'text', text: 'Read the full snapshot.' }]);
  });

  it('does not overwrite a finalized thinking block when the new turn block has not arrived yet', () => {
    // Problem 2 (regression): Turn 1 ended with a tool_use so its thinking
    // block is finalized. Turn 2's thinking delta arrives BEFORE the backend
    // snapshot appended Turn 2's own block. streamingThinkingRef now carries
    // both turns (onBlockReset no longer clears it). The sync function must
    // leave Turn 1's block untouched and wait for updateMessages — NOT leak
    // Turn 2's content into Turn 1's block.
    const { result } = renderHook(() => useStreamingMessages());

    result.current.streamingThinkingRef.current = 'Turn1ThinkingTurn2Thinking';

    const assistant: ClaudeMessage = {
      type: 'assistant',
      content: '',
      isStreaming: true,
      raw: {
        message: {
          content: [
            { type: 'thinking', thinking: 'Turn1Thinking', text: 'Turn1Thinking' },
            { type: 'text', text: 'Turn1Content' },
            { type: 'tool_use', id: 'bash-1', name: 'run', input: {} },
          ],
        },
      },
    };

    const patched = result.current.patchAssistantForStreaming(assistant);
    const rawContent = (patched.raw as any).message.content as ContentBlockTest[];

    // Turn 1's thinking block preserved (NOT overwritten with the cumulative buffer).
    expect(rawContent[0]).toMatchObject({ type: 'thinking', thinking: 'Turn1Thinking' });
    // Structure unchanged — no premature Turn 2 block fabricated from the buffer.
    expect(rawContent.map((b) => b.type)).toEqual(['thinking', 'text', 'tool_use']);
  });

  it('streams the new turn thinking into its own trailing block once the backend delivers it', () => {
    // Problem 1 (regression): same cumulative buffer, but the backend snapshot
    // HAS appended Turn 2's thinking block at the tail. Prefix reconciliation
    // must assign only the Turn 2 suffix to that trailing block, restoring
    // live streaming instead of dropping every Turn 2 delta.
    const { result } = renderHook(() => useStreamingMessages());

    result.current.streamingThinkingRef.current = 'Turn1ThinkingTurn2Thinking';

    const assistant: ClaudeMessage = {
      type: 'assistant',
      content: '',
      isStreaming: true,
      raw: {
        message: {
          content: [
            { type: 'thinking', thinking: 'Turn1Thinking', text: 'Turn1Thinking' },
            { type: 'tool_use', id: 'bash-1', name: 'run', input: {} },
            { type: 'thinking', thinking: '', text: '' },
          ],
        },
      },
    };

    const patched = result.current.patchAssistantForStreaming(assistant);
    const rawContent = (patched.raw as any).message.content as ContentBlockTest[];

    expect(rawContent).toHaveLength(3);
    expect(rawContent[0]).toMatchObject({ type: 'thinking', thinking: 'Turn1Thinking' });
    expect(rawContent[1]).toMatchObject({ type: 'tool_use', id: 'bash-1' });
    // Turn 2's block receives exactly its suffix — streaming resumed.
    expect(rawContent[2]).toMatchObject({ type: 'thinking', thinking: 'Turn2Thinking' });
  });

  it('cross-turn thinking: waits patiently, then streams as the turn 2 block grows', () => {
    // End-to-end pacing for both regressions together.
    const { result } = renderHook(() => useStreamingMessages());

    // Turn 2's first delta arrives before its block exists in the snapshot.
    result.current.streamingThinkingRef.current = 'Turn1ThinkingTurn2a';
    const beforeTurn2Block: ClaudeMessage = {
      type: 'assistant',
      content: '',
      isStreaming: true,
      raw: {
        message: {
          content: [
            { type: 'thinking', thinking: 'Turn1Thinking', text: 'Turn1Thinking' },
            { type: 'tool_use', id: 'bash-1', name: 'run', input: {} },
          ],
        },
      },
    };
    const patchedBefore = result.current.patchAssistantForStreaming(beforeTurn2Block);
    expect((patchedBefore.raw as any).message.content[0]).toMatchObject({ thinking: 'Turn1Thinking' });
    expect((patchedBefore.raw as any).message.content.map((b: ContentBlockTest) => b.type))
      .toEqual(['thinking', 'tool_use']);

    // A second Turn 2 delta arrives; ref keeps accumulating across the turn.
    result.current.streamingThinkingRef.current = 'Turn1ThinkingTurn2ab';
    const withTurn2Block: ClaudeMessage = {
      type: 'assistant',
      content: '',
      isStreaming: true,
      raw: {
        message: {
          content: [
            { type: 'thinking', thinking: 'Turn1Thinking', text: 'Turn1Thinking' },
            { type: 'tool_use', id: 'bash-1', name: 'run', input: {} },
            { type: 'thinking', thinking: 'Turn2a', text: 'Turn2a' },
          ],
        },
      },
    };
    const patchedAfter = result.current.patchAssistantForStreaming(withTurn2Block);
    const rawAfter = (patchedAfter.raw as any).message.content as ContentBlockTest[];
    expect(rawAfter).toHaveLength(3);
    expect(rawAfter[0]).toMatchObject({ thinking: 'Turn1Thinking' });
    // Turn 2 block now streams the latest suffix live.
    expect(rawAfter[2]).toMatchObject({ thinking: 'Turn2ab' });
  });

  it('does not overwrite a closed pre-tool text block when the content buffer diverges', () => {
    // Content-path mirror of the thinking trailing-block guard. The pre-tool
    // text block is finalized (a tool_use follows it). The cumulative content
    // buffer has diverged from that block (no prefix relationship — e.g. a
    // snapshot-mode provider dedup-rewrote the closed block). The sync function
    // must leave the closed block untouched and wait for updateMessages, NOT
    // overwrite it with the new turn's post-tool content. Before the guard, the
    // single-block happy path overwrote block[0] with the whole buffer.
    const { result } = renderHook(() => useStreamingMessages());

    result.current.streamingContentRef.current = 'Completely different post-tool content';

    const assistant: ClaudeMessage = {
      type: 'assistant',
      content: 'XYZ',
      isStreaming: true,
      raw: {
        message: {
          content: [
            { type: 'text', text: 'XYZ' },
            { type: 'tool_use', id: 't1', name: 'run', input: {} },
          ],
        },
      },
    };

    const patched = result.current.patchAssistantForStreaming(assistant);
    const rawContent = (patched.raw as any).message.content as ContentBlockTest[];

    // Closed pre-tool block preserved (NOT overwritten with the diverged buffer).
    expect(rawContent[0]).toMatchObject({ type: 'text', text: 'XYZ' });
    // Structure unchanged — no leak into the previous segment.
    expect(rawContent.map((b) => b.type)).toEqual(['text', 'tool_use']);
  });

  it('keeps backend raw structure intact when the cumulative content buffer cannot be reconciled (multi-block)', () => {
    // Content-path mirror of the thinking "cannot be reconciled" regression.
    // prefixText is 'A' (the earlier text block); the buffer 'disjoint' does not
    // start with it, so the structure must be returned untouched.
    const { result } = renderHook(() => useStreamingMessages());

    result.current.streamingContentRef.current = 'disjoint';

    const assistant: ClaudeMessage = {
      type: 'assistant',
      content: '',
      isStreaming: true,
      raw: {
        message: {
          content: [
            { type: 'text', text: 'A' },
            { type: 'tool_use', id: 't1', name: 'run', input: {} },
            { type: 'text', text: 'B' },
          ],
        },
      },
    };

    const patched = result.current.patchAssistantForStreaming(assistant);
    const rawContent = (patched.raw as any).message.content as ContentBlockTest[];

    expect(rawContent.map((b) => b.type)).toEqual(['text', 'tool_use', 'text']);
    expect(rawContent[0]).toMatchObject({ type: 'text', text: 'A' });
    expect(rawContent[2]).toMatchObject({ type: 'text', text: 'B' });
  });

  it('streams post-tool text into its own trailing block, never the pre-tool block (cross-turn)', () => {
    // Happy-path cross-turn regression anchor: the boundary mechanism routes the
    // new turn's text into a freshly fabricated trailing block instead of growing
    // (or overwriting) the closed pre-tool block. Passes before AND after the
    // guard change — locks the correct streaming behavior in place.
    const { result } = renderHook(() => useStreamingMessages());

    result.current.streamingContentRef.current = 'Turn1Content';
    const beforeTurn2: ClaudeMessage = {
      type: 'assistant',
      content: 'Turn1Content',
      isStreaming: true,
      raw: {
        message: {
          content: [
            { type: 'text', text: 'Turn1Content' },
            { type: 'tool_use', id: 'b1', name: 'run', input: {} },
          ],
        },
      },
    };
    const patchedBefore = result.current.patchAssistantForStreaming(beforeTurn2);
    expect((patchedBefore.raw as any).message.content.map((b: ContentBlockTest) => b.type))
      .toEqual(['text', 'tool_use']);

    result.current.streamingContentRef.current = 'Turn1ContentTurn2Content';
    const patchedAfter = result.current.patchAssistantForStreaming(patchedBefore);
    const rawAfter = (patchedAfter.raw as any).message.content as ContentBlockTest[];

    expect(rawAfter.map((b) => b.type)).toEqual(['text', 'tool_use', 'text']);
    expect(rawAfter[0]).toMatchObject({ type: 'text', text: 'Turn1Content' });
    expect(rawAfter[2]).toMatchObject({ type: 'text', text: 'Turn2Content' });
  });

  it('continues a Grok replay when the summary contains only the post-tool segment', () => {
    const { result } = renderHook(() => useStreamingMessages());
    const stream = result.current;
    stream.seedReplayStreamingBaseline(JSON.stringify({
      content: 'Checking.Result',
      boundaries: [{ contentLength: 9, thinkingLength: 0 }],
    }));
    stream.streamingContentRef.current += ' ready';
    const patched = stream.patchAssistantForStreaming({
      type: 'assistant', content: 'Result',
      raw: { message: { content: [
        { type: 'text', text: 'Checking.' },
        { type: 'tool_use', id: 't', name: 'Read', input: {} },
        { type: 'text', text: 'Result' },
      ] } },
    });
    expect(patched.content).toBe('Checking.Result ready');
    expect(stream.extractRawBlocks(patched.raw)).toMatchObject([
      { type: 'text', text: 'Checking.' }, { type: 'tool_use', id: 't' }, { type: 'text', text: 'Result ready' },
    ]);
  });

  it('restores replay block offsets before applying the next thinking delta', () => {
    const { result } = renderHook(() => useStreamingMessages());
    const stream = result.current;
    stream.seedReplayStreamingBaseline(JSON.stringify({
      content: 'Checked.',
      thinking: 'Initial thought.',
      boundaries: [
        { contentLength: 0, thinkingLength: 'Initial thought.'.length },
        { contentLength: 'Checked.'.length, thinkingLength: 'Initial thought.'.length },
      ],
    }));
    stream.streamingThinkingRef.current += 'Next thought.';

    const patched = stream.patchAssistantForStreaming({
      type: 'assistant',
      content: 'Checked.',
      raw: {
        message: {
          content: [
            { type: 'thinking', thinking: 'Initial thought.' },
            { type: 'text', text: 'Checked.' },
            { type: 'tool_use', id: 't1', name: 'Read', input: {} },
          ],
        },
      },
    });

    expect(stream.extractRawBlocks(patched.raw)).toMatchObject([
      { type: 'thinking', thinking: 'Initial thought.' },
      { type: 'text', text: 'Checked.' },
      { type: 'tool_use', id: 't1' },
      { type: 'thinking', thinking: 'Next thought.' },
    ]);
  });

  it('falls back to an empty replay baseline when the payload is malformed', () => {
    const { result } = renderHook(() => useStreamingMessages());
    const stream = result.current;
    stream.seedReplayStreamingBaseline(JSON.stringify({
      content: 'stale', thinking: 'stale', boundaries: [{ contentLength: 1, thinkingLength: 1 }],
    }));

    stream.seedReplayStreamingBaseline('{not json');
    expect(stream.streamingContentRef.current).toBe('');
    expect(stream.streamingThinkingRef.current).toBe('');

    // A well-formed payload with a wrong-typed field keeps the remaining fields usable.
    stream.seedReplayStreamingBaseline(JSON.stringify({
      content: 'text', thinking: 7, boundaries: 'nope',
    }));
    expect(stream.streamingContentRef.current).toBe('text');
    expect(stream.streamingThinkingRef.current).toBe('');
  });

});

interface ContentBlockTest {
  type: string;
  thinking?: string;
  text?: string;
  id?: string;
}
