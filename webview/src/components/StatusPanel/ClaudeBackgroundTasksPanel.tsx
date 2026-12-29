import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { backgroundTaskKey, getBackgroundSnapshot, subscribeBackgroundTasks, type BackgroundTask } from '../../utils/backgroundTasks';
import { ClaudeBackgroundTaskRow, orderBackgroundTasks } from './ClaudeBackgroundTaskRow';
import './ClaudeBackgroundTasksPanel.css';

interface Props {
  provider: string;
  sessionId: string | null;
  foregroundActive: boolean;
  onStop: () => void;
}

/** Ticks once a second, only while the details are on screen. */
function useNow(active: boolean): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active]);
  return now;
}

/** Same rule as StatusPanel's popover: open above unless the space below is larger and above is short. */
function useFitToWindow(rootRef: RefObject<HTMLDivElement | null>, active: boolean) {
  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!active || !root) return;
    const fitToWindow = () => {
      // The anchor has zero height; opening above, the popover clears the pill (38px), below it keeps 16px.
      const top = root.getBoundingClientRect().top;
      const headerBottom = document.querySelector('.header')?.getBoundingClientRect().bottom ?? 0;
      const above = Math.max(0, top - headerBottom - 46);
      const below = Math.max(0, window.innerHeight - top - 24);
      const opensAbove = above >= 240 || above >= below;
      root.style.setProperty('--claude-bg-available-height', `${opensAbove ? above : below}px`);
      root.style.setProperty('--claude-bg-popover-top', opensAbove ? 'auto' : '16px');
      root.style.setProperty('--claude-bg-popover-bottom', opensAbove ? '38px' : 'auto');
    };
    fitToWindow();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(fitToWindow);
    if (root.parentElement) observer?.observe(root.parentElement);
    const input = root.parentElement?.querySelector('.input-area');
    if (input) observer?.observe(input);
    window.addEventListener('resize', fitToWindow);
    return () => { observer?.disconnect(); window.removeEventListener('resize', fitToWindow); };
  }, [rootRef, active]);
}

/**
 * Workflows can keep running after the foreground answer. Sending stays available.
 * Rendered as a zero-height anchor right above the status tabs, so the pill rides
 * their top border (or the input area's when the tabs are collapsed).
 */
export const ClaudeBackgroundTasksPanel = memo(function ClaudeBackgroundTasksPanel({
  provider, sessionId, foregroundActive, onStop,
}: Props) {
  const snapshot = useSyncExternalStore(subscribeBackgroundTasks, () => getBackgroundSnapshot(provider, sessionId));
  if (!snapshot.tasks.length) return null;
  return <TaskPanel key={`${provider}:${snapshot.sessionId}`} tasks={snapshot.tasks}
    foregroundActive={foregroundActive} onStop={provider === 'claude' ? onStop : undefined} />;
});

function TaskPanel({ tasks, foregroundActive, onStop }: {
  tasks: readonly BackgroundTask[];
  foregroundActive: boolean;
  onStop?: () => void;
}) {
  const { t } = useTranslation();
  const [isOpen, setOpen] = useState(false);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const rootRef = useRef<HTMLDivElement>(null);
  // The collapsed pill only needs the count. Clock ticks can reuse the open list.
  const rows = useMemo(() => isOpen ? orderBackgroundTasks(tasks) : [], [isOpen, tasks]);
  const now = useNow(isOpen);
  useFitToWindow(rootRef, isOpen);

  useEffect(() => {
    if (!isOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [isOpen]);

  const count = tasks.length;
  const running = useMemo(() => tasks.filter(task => task.status !== 'waiting').length, [tasks]);
  const toggle = (key: string) => setExpanded(previous => {
    const next = new Set(previous);
    if (!next.delete(key)) next.add(key);
    return next;
  });
  const jumpTo = (key: string) => {
    setExpanded(previous => new Set(previous).add(key));
    const rows = rootRef.current?.querySelectorAll<HTMLElement>('[data-task-key]') ?? [];
    Array.from(rows).find(row => row.dataset.taskKey === key)?.scrollIntoView?.({ block: 'nearest' });
  };

  return (
    <div className="claude-background-tasks" ref={rootRef}>
      <button type="button" className={`claude-bg-pill${isOpen ? ' open' : ''}`} aria-expanded={isOpen}
        title={t(running === count ? 'chat.backgroundTasksRunning' : 'chat.backgroundTasksPill', { count })}
        onClick={() => setOpen(value => !value)}>
        <span className="claude-bg-dot" aria-hidden="true" />
        {t('chat.backgroundTasksPill', { count })}
        <span className="codicon codicon-chevron-up" aria-hidden="true" />
      </button>
      {isOpen && (
        <div className="claude-bg-popover" role="dialog" aria-label={t('chat.backgroundTasksTitle')}>
          <div className="claude-bg-head">
            <span className="claude-bg-title">
              {t('chat.backgroundTasksTitle')}
              <span className="claude-bg-sub">{t('chat.backgroundTasksActive', { count: running })}</span>
            </span>
            {onStop && (foregroundActive
              ? <span className="claude-bg-hint">{t('chat.backgroundTasksStopAfterAnswer')}</span>
              : <button type="button" className="claude-bg-stop" onClick={onStop}>
                <span className="codicon codicon-debug-stop" aria-hidden="true" />
                {t('chat.stopBackgroundTasks')}
              </button>)}
            <button type="button" className="claude-bg-icon-btn" title={t('common.close')} aria-label={t('common.close')}
              onClick={() => setOpen(false)}>
              <span className="codicon codicon-close" aria-hidden="true" />
            </button>
          </div>
          <ul className="claude-bg-list">
            {rows.map(({ task, depth, parent }) => {
              const key = backgroundTaskKey(task.taskId, task.runId);
              return (
                <ClaudeBackgroundTaskRow key={key} task={task} depth={depth} parent={parent} now={now}
                  expanded={expanded.has(key)} onToggle={() => toggle(key)}
                  onJumpToParent={() => parent && jumpTo(backgroundTaskKey(parent.taskId, parent.runId))} />
              );
            })}
          </ul>
        </div>
      )}
    </div>
  );
}
