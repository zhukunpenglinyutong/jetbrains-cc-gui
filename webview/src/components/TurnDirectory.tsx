import { memo, useEffect, useEffectEvent, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent, RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import type { ClaudeMessage } from '../types';
import { getLogicalOffsetTop } from '../utils/viewport';
import type { MessageListRevealHandle } from './ConversationSearch/types';
import type { HistoryDirectory } from '../hooks/useHistoryDirectory';
import type { TurnWindow } from './MessageList';
import './TurnDirectory.less';

const HOVER_CLOSE_DELAY = 180;
const ROW_HEIGHT = 56;
const OVERSCAN = 12;

interface TurnDirectoryProps {
  turns: TurnWindow;
  directory: HistoryDirectory;
  messages: ClaudeMessage[];
  messageKeys: readonly string[];
  getMessageText: (message: ClaudeMessage) => string;
  containerRef: RefObject<HTMLDivElement | null>;
  messageNodeMap: RefObject<Map<string, HTMLDivElement>>;
  messageListRef: RefObject<MessageListRevealHandle | null>;
  isUserAtBottomRef: RefObject<boolean>;
}

// The time/actions row, images and bubble can have different widths and zoom levels.
// Only the children that actually cross the trigger's top band need horizontal clearance.
function canShare(node: HTMLElement, bar: HTMLElement, button: HTMLElement) {
  const top = node.getBoundingClientRect().top;
  const height = bar.getBoundingClientRect().height;
  const right = button.getBoundingClientRect().right + 6;
  for (const child of node.children) {
    const rect = child.getBoundingClientRect();
    if (rect.width && rect.top - top < height && rect.left < right) return false;
  }
  return true;
}

function startsConversation(node: HTMLElement) {
  return !node.previousElementSibling && !node.parentElement?.previousElementSibling;
}

export const TurnDirectory = memo(function TurnDirectory({
  turns: { startIndexes, hiddenTurns }, directory, messages, messageKeys, getMessageText,
  containerRef, messageNodeMap, messageListRef, isUserAtBottomRef,
}: TurnDirectoryProps) {
  const { t } = useTranslation();
  const barRef = useRef<HTMLElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const pending = useRef<string | null>(null);
  const bottomTarget = useRef<number | null>(null);
  const panelId = useId();
  const total = startIndexes.length;
  const offset = directory.earlier.length;
  const [inHistory, setInHistory] = useState(false);
  const [active, setActive] = useState(total - 1);
  const [mode, setMode] = useState<'hover' | 'pinned' | null>(null);
  const leaveTimer = useRef<number | undefined>(undefined);
  const open = mode !== null;
  const [inline, setInline] = useState(false);
  const [clear, setClear] = useState(false);
  const current = inHistory && directory.selectedIndex >= 0 ? directory.selectedIndex
    : offset + Math.min(total - 1, Math.max(hiddenTurns, active));

  function nodeAt(turn: number) {
    return messageNodeMap.current.get(messageKeys[startIndexes[turn]]);
  }

  // Binary search mounted turns. A long reply keeps its own number even when the
  // question is above the viewport. No scan of all history on each scroll event.
  const measure = useEffectEvent(() => {
    const container = containerRef.current;
    const bar = barRef.current;
    const button = buttonRef.current;
    if (!container || !bar || !button || !container.clientHeight) return;
    const bounds = bar.getBoundingClientRect();
    const preview = directory.selection && container.querySelector('.directory-history-turn');
    setInHistory(!!preview && preview.getBoundingClientRect().bottom > bounds.bottom + 2);
    let lo = hiddenTurns;
    let hi = total;
    while (lo + 1 < hi) {
      const mid = Math.floor((lo + hi) / 2);
      const node = nodeAt(mid);
      if (node && node.getBoundingClientRect().top <= bounds.bottom + 2) lo = mid;
      else hi = mid;
    }
    const atBottom = container.scrollHeight - container.scrollTop - container.clientHeight < 2;
    if (!atBottom) bottomTarget.current = null;
    // A short conversation may fit in one viewport. The counter can show the
    // last turn while the first question still shares the trigger's row.
    const node = nodeAt(lo);
    const top = node?.getBoundingClientRect().top;
    setClear(!!node && top !== undefined && Math.abs(top - bounds.top) < 2 && canShare(node, bar, button));
    setActive(atBottom ? (bottomTarget.current ?? total - 1) : lo);
  });

  const measureFirst = useEffectEvent(() => {
    const first = nodeAt(0);
    const bar = barRef.current;
    const button = buttonRef.current;
    setInline(!!(first && bar && button && startsConversation(first) && canShare(first, bar, button)));
  });

  useLayoutEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    let frame = 0;
    const schedule = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => { frame = 0; measure(); });
    };
    const observer = new ResizeObserver(() => { measureFirst(); schedule(); });
    observer.observe(container);
    const content = container.querySelector('.conversation-zoom');
    if (content) observer.observe(content);
    if (buttonRef.current) observer.observe(buttonRef.current);
    container.addEventListener('scroll', schedule, { passive: true });
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
      container.removeEventListener('scroll', schedule);
    };
  }, [containerRef]);

  function navigate(turn: number) {
    const node = nodeAt(turn);
    const container = containerRef.current;
    const bar = barRef.current;
    const button = buttonRef.current;
    if (!node || !container || !bar || !button) return;
    const gap = canShare(node, bar, button) ? 0 : bar.offsetHeight;
    // Revealing the first turn removes the paging link and may remove the top inset.
    const top = startsConversation(node) ? 0
      : Math.max(0, container.scrollTop + getLogicalOffsetTop(node, container) - gap);
    // Navigation is user intent. Update follow state before any queued resize/stream frame.
    const endsHere = top >= container.scrollHeight - container.clientHeight - 1;
    isUserAtBottomRef.current = endsHere;
    bottomTarget.current = endsHere ? turn : null;
    container.scrollTop = top;
    setInHistory(false);
    setActive(turn);
    if (!window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      node.querySelector('.message-content')?.animate(
        [{ boxShadow: '0 0 0 2px var(--accent-secondary)' }, { boxShadow: '0 0 0 2px transparent' }],
        { duration: 250, easing: 'ease-out' },
      );
    }
  }

  const onWindowChange = useEffectEvent(() => {
    measureFirst();
    bottomTarget.current = null;
    if (pending.current) {
      const turn = startIndexes.findIndex(index => messageKeys[index] === pending.current);
      if (turn < 0 || turn >= hiddenTurns) pending.current = null;
      if (turn >= hiddenTurns) navigate(turn);
    }
    measure();
  });
  useLayoutEffect(() => {
    const container = containerRef.current;
    if (directory.selection && container) {
      isUserAtBottomRef.current = false;
      container.scrollTop = 0;
    }
  }, [directory.selection, containerRef, isUserAtBottomRef]);
  useLayoutEffect(() => { onWindowChange(); }, [startIndexes, hiddenTurns, directory.selection]);
  useLayoutEffect(() => { measure(); }, [inline, offset]);

  function close() {
    setMode(null);
    buttonRef.current?.focus({ preventScroll: true });
  }

  function select(ordinal: number) {
    close();
    if (ordinal < offset) {
      pending.current = null;
      directory.open(ordinal);
      return;
    }
    const turn = ordinal - offset;
    if (turn < hiddenTurns || directory.selection) {
      // Resolve the destination after removing the preview changes the layout.
      pending.current = messageKeys[startIndexes[turn]];
      isUserAtBottomRef.current = false;
      directory.clear();
      if (turn < hiddenTurns) messageListRef.current?.revealTurn(turn);
    } else {
      directory.cancel();
      navigate(turn);
    }
  }

  const { load } = directory;
  useEffect(() => {
    if (open) load();
  }, [open, load]);

  useEffect(() => {
    if (!open) return;
    function dismiss(event: Event) {
      if (event.target instanceof Node && !barRef.current?.contains(event.target)) setMode(null);
    }
    function escape(event: globalThis.KeyboardEvent) {
      if (event.key !== 'Escape' || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      // A mouse preview leaves focus (and any draft selection) in the composer.
      if (barRef.current?.contains(document.activeElement)) close();
      else setMode(null);
    }
    document.addEventListener('pointerdown', dismiss, true);
    document.addEventListener('focusin', dismiss);
    document.addEventListener('keydown', escape, true);
    return () => {
      window.clearTimeout(leaveTimer.current);
      document.removeEventListener('pointerdown', dismiss, true);
      document.removeEventListener('focusin', dismiss);
      document.removeEventListener('keydown', escape, true);
    };
  }, [open]);

  const title = t('chat.directory.title');
  const count = Math.max(current + 1, 0) + ' / ' + (offset + total);
  const icon = directory.status === 'failed' ? 'codicon-warning'
    : directory.status ? 'codicon-loading codicon-modifier-spin' : 'codicon-list-unordered';
  return (
    <nav ref={barRef} aria-label={title}
      className={`turn-directory${inline ? ' is-inline' : ''}${clear ? ' is-clear' : ''}`}
      onPointerEnter={event => {
        window.clearTimeout(leaveTimer.current);
        if (!open && event.pointerType === 'mouse' && event.buttons === 0) setMode('hover');
      }}
      onPointerLeave={event => {
        if (mode !== 'hover' || event.pointerType !== 'mouse') return;
        // Allow the pointer to cross the gap between trigger and panel.
        leaveTimer.current = window.setTimeout(() => {
          setMode(previous => previous === 'hover' ? null : previous);
        }, HOVER_CLOSE_DELAY);
      }}
      onFocus={event => {
        if (event.target !== buttonRef.current) setMode('pinned');
      }}>
      <button ref={buttonRef} type="button" className="turn-directory-trigger"
        aria-label={`${title} ${count}`} aria-busy={directory.status === 'index' || directory.status === 'turn'}
        aria-expanded={open} aria-controls={open ? panelId : undefined}
        onClick={() => setMode(mode === 'pinned' ? null : 'pinned')}>
        <span className={`codicon ${icon}`} aria-hidden="true" />
        {count}
        <span className="codicon codicon-chevron-down" aria-hidden="true" />
      </button>
      {open && <DirectoryPanel id={panelId} focusSearch={mode === 'pinned'} current={current} indexes={startIndexes}
        directory={directory} messages={messages} getMessageText={getMessageText} onSelect={select} onClose={close} />}
    </nav>
  );
});

interface DirectoryPanelProps {
  id: string;
  focusSearch: boolean;
  current: number;
  indexes: readonly number[];
  directory: HistoryDirectory;
  messages: ClaudeMessage[];
  getMessageText: TurnDirectoryProps['getMessageText'];
  onSelect: (turn: number) => void;
  onClose: () => void;
}

function DirectoryPanel({ id, focusSearch, current, indexes, directory, messages, getMessageText, onSelect, onClose }: DirectoryPanelProps) {
  const { t } = useTranslation();
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState('');
  // Assistant-only revisions reuse the exact turn starts. Do not rescan
  // the entire directory while a reply streams under the open panel.
  const entries = useMemo(() => {
    function entry(turn: number, message: ClaudeMessage) {
      const text = getMessageText(message).replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '').replace(/\s+/g, ' ').trim();
      const label = text || t('chat.attachmentsUploaded');
      return { turn, text: label, search: label.toLowerCase() };
    }
    const rows = directory.earlier.map(({ text }, turn) =>
      entry(turn, { type: 'user', content: text, raw: { content: text } }));
    indexes.forEach((index, turn) => {
      if (messages[index]) rows.push(entry(directory.earlier.length + turn, messages[index]));
    });
    return rows;
  }, [directory.earlier, indexes, getMessageText, t]);
  const needle = query.trim().toLowerCase();
  const results = useMemo(() => needle ? entries.filter(entry => entry.search.includes(needle)) : entries, [entries, needle]);
  // Keep small menus naturally sized. A fixed two-line slot lets large menus
  // seek directly to any question without measuring the preceding entries.
  const windowed = results.length > 300;
  const [firstRow, setFirstRow] = useState(0);
  const focusRow = useRef<number | null>(null);
  const start = windowed ? Math.max(0, firstRow - OVERSCAN) : 0;
  const end = windowed ? Math.min(results.length, firstRow + 2 * OVERSCAN) : results.length;

  useLayoutEffect(() => {
    if (focusSearch && !list.current?.contains(document.activeElement)) input.current?.focus({ preventScroll: true });
  }, [focusSearch]);

  useLayoutEffect(() => {
    const node = list.current;
    if (!node) return;
    if (windowed || needle) {
      node.scrollTop = needle ? 0 : Math.max(0, current * ROW_HEIGHT - (node.clientHeight - ROW_HEIGHT) / 2);
      setFirstRow(Math.floor(node.scrollTop / ROW_HEIGHT));
    } else {
      node.querySelector('[aria-current]')?.scrollIntoView({ block: 'nearest' });
    }
  }, [directory.earlier.length, needle, windowed]);

  useLayoutEffect(() => {
    if (focusRow.current === null) return;
    list.current?.querySelector<HTMLButtonElement>(`[data-row="${focusRow.current}"]`)?.focus();
    focusRow.current = null;
  }, [firstRow]);

  function handleKey(event: KeyboardEvent<HTMLDivElement>) {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Enter' && event.target === input.current) {
      event.preventDefault();
      if (results.length) onSelect(results[0].turn);
      return;
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    event.preventDefault();
    if (!list.current || !results.length) return;
    const down = event.key === 'ArrowDown';
    const index = Number((event.target as HTMLElement).dataset.row ?? -1);
    const next = index < 0 ? (down ? 0 : results.length - 1) : index + (down ? 1 : -1);
    if (next < 0 || next >= results.length) {
      input.current?.focus();
    } else if (next < start || next >= end) {
      focusRow.current = next;
      list.current.scrollTop = next * ROW_HEIGHT;
      setFirstRow(Math.floor(list.current.scrollTop / ROW_HEIGHT));
    } else {
      list.current.querySelector<HTMLButtonElement>(`[data-row="${next}"]`)?.focus();
    }
  }

  return (
    <div className="turn-directory-panel" id={id} onKeyDown={handleKey}>
      <strong>{t('chat.directory.title')}</strong>
      <label>
        <span className="codicon codicon-search" aria-hidden="true" />
        <input ref={input} value={query} aria-label={t('chat.directory.search')}
          placeholder={t('chat.directory.search')} onChange={event => setQuery(event.target.value)} />
      </label>
      {directory.status === 'failed' && (
        <button type="button" className="turn-directory-retry" onClick={() => {
          if (directory.earlier.length) onClose();
          directory.retry();
        }}>
          {t('chat.loadingFailed')} · {t('startupHistory.retry')}
        </button>
      )}
      {directory.status === 'index' && <div role="status">{t('chat.loadingEarlierTurns')}</div>}
      <div className="turn-directory-list" ref={list}
        onScroll={windowed ? event => setFirstRow(Math.floor(event.currentTarget.scrollTop / ROW_HEIGHT)) : undefined}>
        {results.length === 0 && !directory.status && <div role="status">{t('chat.search.noResults')}</div>}
        {windowed && <div aria-hidden="true" style={{ height: start * ROW_HEIGHT }} />}
        {results.slice(start, end).map(({ turn, text }, index) => (
          <button key={turn} type="button" className="turn-directory-item" data-row={start + index}
            style={windowed ? { height: ROW_HEIGHT } : undefined}
            aria-current={turn === current ? 'location' : undefined} onClick={() => onSelect(turn)}>
            <small>{String(turn + 1).padStart(2, '0')}</small>
            <span>{text.slice(0, 300)}</span>
          </button>
        ))}
        {windowed && <div aria-hidden="true" style={{ height: (results.length - end) * ROW_HEIGHT }} />}
      </div>
    </div>
  );
}
