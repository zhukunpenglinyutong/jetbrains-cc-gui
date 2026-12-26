import { memo, useContext, useEffect, useId, useMemo, useState, useSyncExternalStore } from 'react';
import type { TFunction } from 'i18next';
import type { ToolResultBlock } from '../../types';
import { bashGroupCollapsePreference as preference } from '../../utils/bashGroupCollapsePreference';
import { toolActivityExpandPreference } from '../../utils/toolActivityExpandPreference';
import { openFile } from '../../utils/bridge';
import { presentCommand } from '../../utils/commandPresentation';
import { getFileIcon, getFolderIcon } from '../../utils/fileIcons';
import { normalizeFileNavigationTarget } from '../../utils/linkify';
import { resolveInProject, unwrapMcpArguments } from '../../utils/mcpFileToolInput';
import { stripAnsi } from '../../utils/stripAnsi';
import { extractToolDetailText } from '../../utils/subagentResult';
import { normalizeToolName } from '../../utils/toolConstants';
import { normalizeToolInput } from '../../utils/toolInputNormalization';
import { getToolLineInfo, resolveToolTarget } from '../../utils/toolPresentation';
import { extractToolResultImages } from '../../utils/toolResultImages';
import { useResolvedFileLinkTooltip } from '../../hooks/useResolvedFileLinkTooltip';
import { ImageBlock } from './blocks/ImageBlock';
import { LocalImagePreview } from './blocks/LocalImagePreview';
import BashGroupCopyButton from '../toolBlocks/BashGroupCopyButton';
import { activityKind, type ActivityGroup, type ActivityKind, type ToolBlock } from './groupBlocks';
import { ActivityChoices } from './activityTimeline';
import './InlineActivity.less';

interface Props {
  groupKey: string;
  group: ActivityGroup;
  messageIndex: number;
  findToolResult: (toolId: string | undefined, messageIndex: number, block?: ToolBlock) => ToolResultBlock | null | undefined;
  t: TFunction;
  autoOpen: boolean;
  live: boolean;
}

const icons = { command: 'terminal', search: 'search', read: 'file', image: 'file-media' };
const kinds: ActivityKind[] = ['command', 'search', 'read', 'image'];

function firstText(...values: unknown[]): string {
  for (const value of values) if (typeof value === 'string' && value.trim()) return value.trim();
  return '';
}

function timeLabel(timestamp: ToolBlock['timestamp']) {
  if (timestamp == null) return;
  const date = new Date(typeof timestamp === 'number' && timestamp < 1e11 ? timestamp * 1000 : timestamp);
  if (!Number.isFinite(date.getTime())) return;
  return date.toTimeString().slice(0, 8);
}

function describe(block: ToolBlock, kind: ActivityKind, t: TFunction) {
  const input = normalizeToolInput(block.name, unwrapMcpArguments(block.input ?? {})) ?? {};
  const file = kind === 'read' || kind === 'image';
  const path = firstText(input.file_path, input.filePath, input.path, input.Path, input.AbsolutePath,
    input.image_path, input.imagePath, Array.isArray(input.paths) && input.paths[0], input.pathInProject);
  const target = file ? resolveToolTarget(path ? { ...input, file_path: resolveInProject(path, input.projectPath) } : input, block.name) : undefined;
  const lines = getToolLineInfo(input, target);
  const fileName = target?.cleanFileName;
  const svg = fileName && (target.isDirectory ? getFolderIcon(fileName)
    : getFileIcon(fileName.split('.').at(-1), fileName));
  const cmd = kind === 'command' ? presentCommand(input, t, block.name) : undefined;
  const command = cmd && firstText(cmd.command, input.code, input.script, input.patch, input.CommandLine,
    Array.isArray(input.command) && input.command.join(' '));
  const action = input.action as Record<string, unknown> | undefined;
  const query = kind === 'search' && firstText(input.pattern, input.query, input.q, input.regex, input.Query, input.search_term,
    input.url, action?.query, Array.isArray(action?.queries) && action.queries.join(' · '), path);
  const title = firstText(cmd?.description, command, query, target?.fileName, input.description,
    input.summary, input.title, block.name) || t('tools.unknownTool');
  return { kind, input, title, command, justification: cmd?.justification, target, lines, svg, time: timeLabel(block.timestamp) };
}

type RowInfo = ReturnType<typeof describe>;
type Status = 'error' | 'completed' | 'pending' | 'unknown';

function ActivityDetail({ info, result, status, t }: {
  info: RowInfo; result?: ToolResultBlock | null; status: Status; t: TFunction;
}) {
  const { input, command, target, lines, justification } = info;
  const output = stripAnsi(extractToolDetailText(result));
  const images = extractToolResultImages(result);
  // Codex imageView records the viewed path on the call, with an empty success receipt.
  const previewPath = info.kind === 'image' && status === 'completed' && !images.length ? target?.openPath : undefined;
  const pathLabel = info.kind === 'image' && target?.rawPath.startsWith('file:///')
    ? normalizeFileNavigationTarget(target.rawPath) ?? target.rawPath : target?.rawPath;
  const tooltip = useResolvedFileLinkTooltip(target?.openPath, pathLabel);
  // The clickable path is already shown above the output.
  const params = target ? Object.fromEntries(Object.entries(input).filter(([key, value]) =>
    value !== target.rawPath || !/^(file_?path|path|absolute_?path|target_?file|image_?path)$/i.test(key))) : input;
  const body = command || (Object.keys(params).length ? JSON.stringify(params, null, 2) : '');
  const outputLabel = previewPath && !output ? t('chat.imagePreview') : t('tools.bashGroupOutput');
  const label = status === 'pending' ? t('tools.bashGroupRunning') : status === 'error' ? t('tools.bashGroupOutputFailed')
    : status === 'unknown' ? t('tools.activity.unknown') : outputLabel;
  return <div className="activity-detail">
    {target && <button type="button" className="tool-file-link" {...tooltip}
      onClick={() => openFile(target.openPath, lines.start, lines.end)}>{pathLabel}</button>}
    {justification && <div>{t('tools.commandApprovalReason')} · {justification}</div>}
    {command && <div className="activity-command-label">
      {t('chat.backgroundTaskTypes.local_bash')}
      <BashGroupCopyButton text={command} label={t('tools.bashGroupCopyCommand')} />
    </div>}
    {body && <div className="activity-input">
      <pre className="code-font-surface">{body}</pre>
      {!command && <BashGroupCopyButton text={body} label={t('markdown.copyCode')} />}
    </div>}
    <div className="activity-output-label">
      {command && status === 'error' ? `${outputLabel} · ${label}` : label}
      {output && <BashGroupCopyButton text={output} label={t('tools.bashGroupCopyOutput')} />}
    </div>
    {output && <pre className="activity-output code-font-surface">{output}</pre>}
    {previewPath && <LocalImagePreview key={previewPath} path={previewPath} title={info.title} t={t} />}
    {result && !output && !images.length && !previewPath && <div>{t('tools.bashGroupNoOutput')}</div>}
    {images.map((img, index) => <ImageBlock key={index} block={{ type: 'image', ...img, alt: info.title }}
      messageType="assistant" t={t} />)}
  </div>;
}

interface Row {
  key: string;
  block: ToolBlock;
  kind: ActivityKind;
  result?: ToolResultBlock | null;
  status: Status;
}

function ActivityRow({ row, expanded, onToggle, t }: {
  row: Row; expanded: boolean; onToggle: () => void; t: TFunction;
}) {
  const { block, kind, result, status } = row;
  const info = useMemo(() => describe(block, kind, t), [block, kind, t]);
  const id = useId();
  const statusLabel = status === 'error' ? t('tools.bashGroupOutputFailed')
    : status === 'pending' ? t('tools.bashGroupRunning') : '';
  return <div className={`activity-row ${status}`} data-kind={kind} data-tool-id={block.id}
    onKeyDown={event => {
      if (event.key !== 'Escape' || !expanded) return;
      // Escape in the portaled image preview belongs to the preview.
      if (event.target instanceof Element && !event.currentTarget.contains(event.target)) return;
      event.stopPropagation();
      event.currentTarget.querySelector<HTMLButtonElement>('.activity-toggle')?.focus();
      onToggle();
    }}>
    <button type="button" className="activity-toggle" aria-expanded={expanded} aria-controls={id}
      title={info.target?.rawPath || info.command || info.title} onClick={onToggle}>
      {info.svg && <span className="activity-file-icon" aria-hidden dangerouslySetInnerHTML={{ __html: info.svg }} />}
      {statusLabel
        ? <span className={`codicon ${status === 'error' ? 'codicon-error' : 'codicon-loading codicon-modifier-spin'}`}
          role="img" aria-label={statusLabel} />
        : !info.svg && <span className={`codicon codicon-${icons[kind]}`} aria-hidden />}
      <span className="activity-label">
        {info.title}
      </span>
      {info.time && <time>{info.time}</time>}
      <span className="codicon codicon-chevron-right" aria-hidden />
    </button>
    <div id={id} className="activity-fold" inert={!expanded}>
      <div>{expanded && <ActivityDetail info={info} result={result} status={status} t={t} />}</div>
    </div>
  </div>;
}

export const InlineActivity = memo(function InlineActivity({ groupKey, group, messageIndex, findToolResult, autoOpen, live, t }: Props) {
  const collapsed = useSyncExternalStore(preference.subscribe, preference.get);
  const expandByDefault = useSyncExternalStore(toolActivityExpandPreference.subscribe, toolActivityExpandPreference.get);
  const choices = useContext(ActivityChoices);
  const [manual, setManual] = useState(() => choices?.get(groupKey));
  const [detail, setDetail] = useState<string>();
  const open = manual ?? (!collapsed && (expandByDefault || autoOpen));
  const id = useId();
  // Keep the outgoing rows for the height transition only. History starts unmounted.
  const [mounted, setMounted] = useState(open);
  useEffect(() => {
    if (open) { setMounted(true); return; }
    if (!mounted) return;
    const timer = setTimeout(() => { setMounted(false); setDetail(undefined); }, 210);
    return () => clearTimeout(timer);
  }, [open, mounted]);

  const { rows, summary, icon } = useMemo(() => {
    const counts = { command: 0, read: 0, search: 0, image: 0 };
    const occurrences = new Map<string, number>();
    const rows: Row[] = [];
    const lastById = new Map<string, number>();
    group.blocks.forEach((block, index) => {
      const kind = activityKind(normalizeToolName(block.name ?? ''))!;
      const result = findToolResult(block.id, group.sourceIndexes?.[index] ?? messageIndex, block);
      const previous = block.id ? lastById.get(block.id) : undefined;
      if (previous !== undefined && rows[previous].result === result && rows[previous].block.name === block.name
        && !/^(?:tool(?:-1)?|(?:kimi|minimax)-tool-.*)$/.test(block.id!)) {
        // Repeated lifecycle frames enrich the original row without moving it.
        rows[previous].block = block;
        return;
      }
      if (block.id) lastById.set(block.id, rows.length);
      counts[kind]++;
      const denied = !result && block.id && window.__deniedToolIds?.has(block.id);
      const status = denied || result?.is_error ? 'error' : result ? 'completed' : live ? 'pending' : 'unknown';
      const key = block.id || 'missing';
      const occurrence = (occurrences.get(key) ?? 0) + 1;
      occurrences.set(key, occurrence);
      rows.push({ key: key + ':' + occurrence, kind, block, result, status });
    });
    const summary = kinds.filter(kind => counts[kind]).map(kind =>
      t('tools.activity.' + kind, { count: counts[kind] })).join(' · ');
    return { rows, summary, icon: icons[counts.search ? 'search' : rows[0].kind] };
  }, [group, findToolResult, messageIndex, live, t]);
  const busy = !open && rows.some(row => row.status === 'pending');
  return <div className={`inline-activity${live ? ' is-live' : ''}`}>
    <button className="activity-summary" type="button" aria-expanded={open} aria-controls={id}
      title={t(open ? 'tools.activity.collapse' : 'tools.activity.expand')} onClick={() => {
        choices?.set(groupKey, !open);
        setManual(!open);
      }}>
      <span className={`codicon codicon-${busy ? 'loading codicon-modifier-spin' : icon}`} aria-hidden />
      <span className="activity-counts">{summary}</span>
      <span className="codicon codicon-chevron-right" aria-hidden />
      {manual && <small>{t('tools.activity.pinned')}</small>}
    </button>
    <div className="activity-fold" id={id} inert={!open}>
      <div>{(open || mounted) && <div className="activity-list">
        {rows.map(row => <ActivityRow key={row.key} row={row} expanded={detail === row.key} t={t}
          onToggle={() => setDetail(detail === row.key ? undefined : row.key)} />)}
      </div>}</div>
    </div>
  </div>;
});
