import { createElement } from 'react';
import { act, render, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useMessages } from '../../../contexts/MessagesContext';
import type { ClaudeMessage } from '../../../types';
import { Providers, sentTurns, useController } from '../../../useAppChatController.fixture';
import { advanceTranscriptIdentity } from '../../../utils/sessionTransitionState';
import * as toolUses from '../unresolvedToolUses';

const timestamp = '2026-11-01T12:00:00Z';
const prompt = (content: string): ClaudeMessage => ({ type: 'user', content, timestamp });
const tools = (...ids: string[]): ClaudeMessage => ({
  type: 'assistant', content: '', timestamp, raw: { message: { content: ids.map(id => ({
    type: 'tool_use' as const, id, name: 'Bash', input: { command: 'pwd' },
  })) } },
});
const result = (id: string): ClaudeMessage => ({
  ...prompt(''), raw: { content: [{ type: 'tool_result', tool_use_id: id, content: 'done' }] },
});

function mount(anonymous = false) {
  const { result } = renderHook(() => {
    useController('codex');
    return { ...useMessages(), shown: [...window.__deniedToolIds!] };
  }, { wrapper: Providers, reactStrictMode: true });
  if (!anonymous) act(() => window.setSessionId!('thread'));
  return result;
}

beforeEach(() => {
  window.__deniedToolIds = new Set();
  window.__previousTurnSequence = undefined;
  window.__historySurfaceRefreshEpoch = 0;
  window.__lastAcceptedMessageCount = undefined;
  window.__pendingHistoryRefreshMessageCount = undefined;
  window.__prependedHistoryMessageCount = 0;
  window.__messageBaseIndex = 0;
});

afterEach(() => {
  vi.restoreAllMocks();
  window.__cancelPendingUpdateMessages?.();
  delete window.__codexHistoryPageInfo;
  delete window.__deniedToolIds;
});

for (const callback of ['historyLoadComplete', 'codexHistoryPageRenderComplete'] as const) {
  for (const sameBatch of [true, false]) {
    it.each([true, false])(callback + ': same batch=' + sameBatch + ', resolved=%s', resolved => {
      const state = mount();
      const rows = [prompt('first'), tools('done', 'open'), result('done')];
      if (resolved) rows.push(result('open'));
      if (!sameBatch) act(() => state.current.setMessages(rows));
      act(() => {
        if (sameBatch) state.current.setMessages(rows);
        window[callback]!();
      });
      expect(state.current.messages).toEqual(rows);
      expect(state.current.messages[0]).not.toBe(rows[0]);
      expect(state.current.shown).toEqual(resolved ? [] : ['open']);
      expect(window.__deniedToolIds).toEqual(new Set(state.current.shown));
    });
  }
}

it('waits for the matching snapshot before acknowledging history and ignores a stale one', () => {
  const state = mount();
  window.__minAcceptedUpdateSequence = 7;
  act(() => {
    window.historyLoadComplete!('2');
    window.updateMessages!(JSON.stringify([prompt('old'), tools('old')]), 6);
  });
  expect(window.sendToJava).not.toHaveBeenCalledWith('history_dom_committed:1');
  act(() => window.updateMessages!(JSON.stringify([prompt('new'), tools('new')]), 7));
  expect(state.current.shown).toEqual(['new']);
  act(() => window.codexHistoryPageRenderComplete!());
  expect(vi.mocked(window.sendToJava!).mock.calls.filter(([m]) => m === 'history_dom_committed:1')).toHaveLength(1);
});

it('discards a queued history scan when another transcript takes the window', () => {
  const state = mount();
  act(() => {
    state.current.setMessages([prompt('old'), tools('old')]);
    window.historyLoadComplete!();
    window.clearMessages!();
    state.current.setMessages([prompt('new'), tools('new')]);
  });
  expect(state.current.shown).toEqual([]);
  expect(state.current.messages).toEqual([prompt('new'), tools('new')]);
});

it('settles an older Codex page without interrupting a running tool in the next turn', () => {
  const state = mount();
  const visible = [prompt('live'), tools('running')];
  act(() => {
    window.onStreamStart!();
    state.current.setMessages(visible);
  });
  const older = [prompt('previous'), tools('interrupted', 'settled'), result('settled')];
  const info = {
    pageId: 'older', mode: 'prepend' as const, sessionId: 'thread', loadedMessageCount: older.length,
    fromTurn: 0, toTurn: 1, totalTurns: 2, hasMore: false,
  };
  window.__codexHistoryPageInfo = { ...info, pageId: 'current', fromTurn: 1, toTurn: 2 };
  act(() => {
    window.beginCodexHistoryPage!(JSON.stringify(info));
    window.appendCodexHistoryPageBatch!('older', JSON.stringify(older));
    window.completeCodexHistoryPage!(JSON.stringify(info));
    window.codexHistoryPageRenderComplete!();
  });
  expect(state.current.messages).toEqual([...older, ...visible]);
  expect(state.current.shown).toEqual(['interrupted']);
  expect(state.current.streamingActive).toBe(true);
  expect(sentTurns()).toEqual([]);
});

it('keeps genuine denials but accepts a result that supersedes a missing history result', () => {
  const state = mount();
  window.__deniedToolIds!.add('denied');
  const rows = [prompt('question'), tools('late', 'denied')];
  act(() => state.current.setMessages(rows));
  act(() => window.historyLoadComplete!());
  expect(state.current.shown).toEqual(['denied', 'late']);
  act(() => window.updateMessages!(JSON.stringify([...rows, result('late')]), 8));
  expect(state.current.shown).toEqual(['denied']);
});

it('reads the final batch when a matching result follows the completion in the same task', () => {
  const state = mount();
  const rows = [prompt('first'), tools('done', 'lost')];
  act(() => {
    state.current.setMessages(rows);
    window.historyLoadComplete!();
    state.current.setMessages([...rows, result('done')]);
  });
  expect(state.current.shown).toEqual(['lost']);
});

it('does not use an old review if the bound session changed before the commit', () => {
  const state = mount();
  act(() => {
    window.updateMessages!(JSON.stringify([prompt('first'), tools('first')]), 1);
    window.historyLoadComplete!(2);
    window.setSessionId!('other');
    state.current.setMessages([prompt('new'), tools('new')]);
  });
  expect(state.current.shown).toEqual([]);
  expect(window.sendToJava).not.toHaveBeenCalledWith('history_dom_committed:1');
});

it('does not retract a denial in another transcript reusing a tool ID', () => {
  const state = mount();
  act(() => {
    state.current.setMessages([prompt('first'), tools('shared')]);
    window.historyLoadComplete!();
  });
  expect(state.current.shown).toEqual(['shared']);
  act(() => {
    window.clearMessages!();
    window.__deniedToolIds!.add('shared');
    state.current.setMessages([prompt('other'), tools('shared'), result('shared')]);
  });
  expect(state.current.shown).toEqual(['shared']);
});

it('does not mark a live partial page without a prompt as interrupted', () => {
  const state = mount();
  act(() => {
    window.onStreamStart!();
    state.current.setMessages([tools('live')]);
    window.codexHistoryPageRenderComplete!();
  });
  expect(state.current.shown).toEqual([]);
  expect(state.current.streamingActive).toBe(true);
});

it('does not rescan or copy the history prefix on deltas after an interrupted tool', () => {
  const state = mount();
  const scan = vi.spyOn(toolUses, 'findUnresolvedToolUseIds');
  act(() => {
    state.current.setMessages([prompt('history'), tools('incomplete')]);
    window.historyLoadComplete!();
  });
  expect(state.current.shown).toEqual(['incomplete']);
  expect(scan).toHaveBeenCalledTimes(1);
  const first = state.current.messages[0];
  act(() => {
    window.addUserMessage!('live');
    window.onStreamStart!();
  });
  for (let i = 0; i < 4; i++) {
    act(() => {
      window.onContentDelta!('x');
      vi.advanceTimersByTime(100);
    });
  }
  expect(state.current.messages.at(-1)?.content).toBe('xxxx');
  expect(state.current.messages[0]).toBe(first);
  expect(scan).toHaveBeenCalledTimes(1);
});

it('preserves a running native operation that has no stream-start event', () => {
  const state = mount();
  act(() => {
    window.dispatchEvent(new CustomEvent('codex-runtime-event', { detail: {
      kind: 'turnStarted', rootThreadId: 'thread', clientOperationId: 'current',
    } }));
    state.current.setMessages([prompt('history'), tools('old'), prompt('new'), tools('running')]);
    window.codexHistoryPageRenderComplete!();
  });
  expect(state.current.streamingActive).toBe(false);
  expect(state.current.shown).toEqual(['old']);
});

it('honors a delayed result for an older call delivered after the live prompt', () => {
  const state = mount();
  act(() => {
    window.onStreamStart!();
    state.current.setMessages([
      prompt('history'), tools('old', 'late'), prompt('new'), tools('running'), result('late'),
    ]);
  });
  act(() => window.codexHistoryPageRenderComplete!());
  expect(state.current.shown).toEqual(['old']);
});

it('protects a running call sharing an ID with an older interrupted call', () => {
  const state = mount();
  act(() => {
    window.onStreamStart!();
    state.current.setMessages([prompt('history'), tools('old', 'shared'), prompt('live'), tools('shared')]);
    window.codexHistoryPageRenderComplete!();
  });
  expect(state.current.shown).toEqual(['old']);
});

it('retracts an inferred denial when the new live turn reuses its ID', () => {
  const state = mount();
  const history = [prompt('history'), tools('old', 'shared')];
  act(() => state.current.setMessages(history));
  act(() => window.historyLoadComplete!());
  expect(state.current.shown).toEqual(['old', 'shared']);
  act(() => {
    window.onStreamStart!();
    state.current.setMessages([...history, prompt('live'), tools('shared')]);
  });
  expect(state.current.shown).toEqual(['old']);
});

it('accepts delayed results in legacy serialized user envelopes', () => {
  const state = mount();
  const history = [prompt('question'), tools('late')];
  act(() => state.current.setMessages(history));
  act(() => window.historyLoadComplete!());
  expect(state.current.shown).toEqual(['late']);
  const receipt = { ...prompt(''), raw: JSON.stringify({ message: result('late').raw }) };
  act(() => window.updateMessages!(JSON.stringify([...history, receipt]), 9));
  expect(state.current.shown).toEqual([]);
});

it('clears only inferred flags when the session changes without a clear', () => {
  const state = mount();
  window.__deniedToolIds!.add('denied');
  act(() => state.current.setMessages([prompt('first'), tools('shared')]));
  act(() => window.historyLoadComplete!());
  expect(state.current.shown).toEqual(['denied', 'shared']);
  act(() => {
    window.setSessionId!('other');
    state.current.setMessages([prompt('other'), tools('shared')]);
  });
  expect(state.current.shown).toEqual(['denied']);
});

it('does not apply an anonymous restore to a later session binding', () => {
  advanceTranscriptIdentity();
  const state = mount(true);
  act(() => {
    window.historyLoadComplete!();
    window.setSessionId!('first');
    window.setSessionId!('other');
    state.current.setMessages([prompt('other'), tools('running')]);
  });
  expect(state.current.shown).toEqual([]);
});

it('waits for corrected cards before acknowledging either a missing or a later result', () => {
  function Cards() {
    useController();
    return createElement('div', { id: 'card' }, window.__deniedToolIds!.has('late') ? 'error' : 'ok');
  }
  render(createElement(Cards), { wrapper: Providers, reactStrictMode: true });
  act(() => window.setSessionId!('thread'));
  const history = [prompt('first'), tools('late')];
  const acknowledged: string[] = [];
  vi.mocked(window.sendToJava!).mockImplementation(message => {
    if (message.startsWith('history_dom_committed:')) {
      acknowledged.push(message + '=' + document.getElementById('card')!.textContent);
    }
  });
  act(() => window.updateMessages!(JSON.stringify(history), 9));
  act(() => window.historyLoadComplete!(2));
  act(() => {
    window.updateMessages!(JSON.stringify([...history, result('late')]), 10);
    window.historyLoadComplete!(3);
  });
  expect(acknowledged).toEqual(['history_dom_committed:1=error', 'history_dom_committed:2=ok']);
});
