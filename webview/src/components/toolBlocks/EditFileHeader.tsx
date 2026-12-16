import { useTranslation } from 'react-i18next';
import { useResolvedFileLinkTooltip } from '../../hooks/useResolvedFileLinkTooltip';
import { openFile } from '../../utils/bridge';
import { getFileIcon } from '../../utils/fileIcons';
import type { EditRow } from './useEditToolState';

export function EditStats({ additions, deletions }: { additions: number; deletions: number }) {
  if (!additions && !deletions) return null;
  return <span className="edit-stats">
    {additions > 0 && <span>+{additions}</span>}
    {deletions > 0 && <span className="deleted">-{deletions}</span>}
  </span>;
}

export interface EditRowProps {
  row: EditRow;
  label: string;
  single: boolean;
  expanded: boolean;
  toggle: () => void;
}

export default function EditFileHeader({ row, label, single, expanded, toggle }: EditRowProps) {
  const { t } = useTranslation();
  const tooltip = useResolvedFileLinkTooltip(row.openPath, row.filePath);
  const first = row.edits[0];
  const moved = first.patchKind === 'move' ? first.sourcePath?.split(/[\\/]/).pop() : '';
  const action = first.verb ?? (first.patchKind && first.patchKind !== 'update'
    ? 'tools.patchKind.' + first.patchKind : single ? 'tools.editFileTitle' : '');
  const count = row.edits.reduce((sum, edit) => sum + (edit.locations ?? 1), 0);
  const status = row.isError ? 'error' : row.isUnknown ? 'unknown' : row.isCompleted ? 'completed' : 'pending';
  const open = () => openFile(row.openPath, row.lineStart, row.lineEnd);
  // The row is a mouse target only. The file link and the toggle are sibling controls.
  return <div className="task-header edit-line" data-expanded={expanded} onClick={toggle}>
    {single && <span className="codicon codicon-edit" />}
    {action && <span className="edit-verb">{t(action)}</span>}
    <span className="activity-file-icon" aria-hidden dangerouslySetInnerHTML={{
      __html: getFileIcon(row.fileName.split('.').pop(), row.fileName),
    }} />
    {moved && <span className="edit-origin">{moved} →</span>}
    <span role="link" tabIndex={0} className="clickable-file" {...tooltip}
      onClick={e => { e.stopPropagation(); open(); }}
      onKeyDown={e => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); }
      }}>{label}</span>
    {first.cell && <span className="edit-locations">#{first.cell}</span>}
    {count > 1 && <span className="edit-locations">{t('tools.editGroupEditCount', { count })}</span>}
    <EditStats additions={row.additions} deletions={row.deletions} />
    <span className={`tool-status-indicator ${status}`} title={status === 'unknown' ? t('tools.resultUnknown') : undefined} />
    <button type="button" className="edit-line-toggle" aria-expanded={expanded}
      aria-label={t(action || 'tools.editFileTitle') + ': ' + row.displayPath}
      onClick={e => { e.stopPropagation(); toggle(); }}>
      <span className="codicon codicon-chevron-right" aria-hidden />
    </button>
  </div>;
}
