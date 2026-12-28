import { useEffect, useState, type CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import { backgroundTaskKey, type BackgroundTask } from '../../utils/backgroundTasks';
import { copyToClipboard } from '../../utils/copyUtils';

const TYPE_ICONS: Record<string, string> = {
  local_bash: 'codicon-terminal',
  schedule: 'codicon-clock',
  local_agent: 'codicon-hubot',
  remote_agent: 'codicon-cloud',
  local_workflow: 'codicon-git-merge',
  in_process_teammate: 'codicon-organization',
  monitor_mcp: 'codicon-pulse',
};

/** Parents first, children right below; tasks whose parent is gone (or in a cycle) become roots. */
export function orderBackgroundTasks(tasks: readonly BackgroundTask[]) {
  const byId = new Map(tasks.map(task => [task.taskId, task]));
  const children = new Map<BackgroundTask, BackgroundTask[]>();
  const roots: BackgroundTask[] = [];
  for (const task of tasks) {
    const parent = task.parentTaskId && byId.get(task.parentTaskId);
    if (!parent) {
      roots.push(task);
      continue;
    }
    const siblings = children.get(parent);
    if (siblings) siblings.push(task);
    else children.set(parent, [task]);
  }
  const placed = new Set<BackgroundTask>();
  const ordered: { task: BackgroundTask; depth: number; parent?: BackgroundTask }[] = [];
  const visit = (task: BackgroundTask, depth: number, parent?: BackgroundTask) => {
    if (placed.has(task)) return;
    placed.add(task);
    ordered.push({ task, depth, parent });
    children.get(task)?.forEach(child => visit(child, depth + 1, task));
  };
  roots.forEach(task => visit(task, 0));
  tasks.forEach(task => visit(task, 0));
  return ordered;
}

export function formatElapsed(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${String(seconds % 60).padStart(2, '0')}s`;
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, '0')}m`;
}

function CopyableId({ value }: { value: string }) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1200);
    return () => clearTimeout(timer);
  }, [copied]);
  return (
    <dd>
      <code title={value}>{value}</code>
      {copied
        ? <span className="claude-bg-copied">{t('markdown.copySuccess')}</span>
        : <button type="button" className="claude-bg-icon-btn" title={t('contextMenu.copy')} aria-label={t('contextMenu.copy')}
          onClick={async () => setCopied(await copyToClipboard(value))}>
          <span className="codicon codicon-copy" aria-hidden="true" />
        </button>}
    </dd>
  );
}

interface RowProps {
  task: BackgroundTask;
  depth: number;
  parent?: BackgroundTask;
  expanded: boolean;
  now: number;
  onToggle: () => void;
  onJumpToParent: () => void;
}

export function ClaudeBackgroundTaskRow({ task, depth, parent, expanded, now, onToggle, onJumpToParent }: RowProps) {
  const { t } = useTranslation();
  const type = task.taskType === 'run_command' ? 'local_bash' : task.taskType;
  const typeLabel = t(`chat.backgroundTaskTypes.${Object.hasOwn(TYPE_ICONS, type) ? type : 'other'}`);
  const elapsed = formatElapsed(now - task.startedAt);
  const indent = { '--claude-bg-depth': depth } as CSSProperties;
  return (
    <li className={`claude-bg-task${expanded ? ' expanded' : ''}`} data-task-key={backgroundTaskKey(task.taskId, task.runId)} style={indent}>
      <button type="button" className="claude-bg-row" aria-expanded={expanded} onClick={onToggle}>
        <span className="codicon codicon-chevron-right claude-bg-chevron" aria-hidden="true" />
        <span className={`codicon ${TYPE_ICONS[type] ?? 'codicon-symbol-event'} claude-bg-type-icon`} aria-hidden="true" />
        <span className="claude-bg-desc" title={task.description}>{task.description}</span>
        <span className="claude-bg-tag">{typeLabel}</span>
        <span className="claude-bg-elapsed">{task.status === 'waiting' ? t('chat.backgroundTaskDetails.waiting') : elapsed}</span>
      </button>
      {expanded && (
        <div className="claude-bg-detail">
          <div className="claude-bg-full">{task.description}</div>
          <dl>
            <dt>{t('chat.backgroundTaskDetails.type')}</dt>
            <dd>{typeLabel} <code>({task.taskType})</code></dd>
            <dt>{t('chat.backgroundTaskDetails.taskId')}</dt>
            <CopyableId value={task.taskId} />
            {task.runId && <>
              <dt>{t('chat.backgroundTaskDetails.runId')}</dt>
              <CopyableId value={task.runId} />
            </>}
            {parent && <>
              <dt>{t('chat.backgroundTaskDetails.parent')}</dt>
              <dd><button type="button" className="claude-bg-link" onClick={onJumpToParent}>{parent.description}</button></dd>
            </>}
            <dt>{t(task.status ? 'chat.backgroundTaskDetails.background' : 'chat.backgroundTaskDetails.elapsed')}</dt>
            <dd>{elapsed}</dd>
          </dl>
        </div>
      )}
    </li>
  );
}
