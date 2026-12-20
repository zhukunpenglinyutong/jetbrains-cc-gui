import { useTranslation } from 'react-i18next';
import { isDeniedEdit, useEditToolState } from './useEditToolState';
import { EditStats } from './EditFileHeader';
import EditFileCard from './EditFileCard';
import GenericToolBlock from './GenericToolBlock';
import type { EditToolBlockProps } from './EditToolBlock';
import '../MessageItem/InlineActivity.less';
import './InlineTools.less';

export default function EditToolGroupBlock(props: EditToolBlockProps) {
  const { t } = useTranslation();
  const { rows, labels, single, editItems, opaqueItems, expanded, toggleExpanded, previewKey, togglePreview } = useEditToolState(props);
  const total = editItems.length;
  const additions = rows.reduce((sum, row) => sum + row.additions, 0);
  const deletions = rows.reduce((sum, row) => sum + row.deletions, 0);
  let completed = 0, failed = 0, locations = 0;
  for (const edit of editItems) {
    const error = edit.isError || isDeniedEdit(edit);
    if (edit.isCompleted || error) completed++;
    if (error) failed++;
    locations += edit.locations ?? 1;
  }
  const finished = completed === total && !failed && !rows.some(row => row.isUnknown);
  const files = (single || expanded) && rows.map((row, index) => (
    <EditFileCard key={row.key} row={row} label={labels[index]} single={single}
      expanded={previewKey === row.key} toggle={() => togglePreview(row.key)} />
  ));
  return <>
    {total > 0 && <div className={`inline-activity inline-edits${editItems.some(item => item.patchKind) ? ' file-changes-tool-block' : ''}`}>
      {single ? files : <>
        <div role="button" tabIndex={0} className="task-header activity-summary edit-group-header" aria-expanded={expanded}
          onClick={toggleExpanded} onKeyDown={event => {
            if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); toggleExpanded(); }
          }}>
          <span className="codicon codicon-edit" />
          <span className="edit-summary-text">{t('tools.editBatchTitle')}</span>
          <span className="tool-title-summary">({rows.length})</span>
          {locations > rows.length && <span className="edit-locations">· {t('tools.editGroupEditCount', { count: locations })}</span>}
          <EditStats additions={additions} deletions={deletions} />
          <span className="codicon codicon-chevron-right" />
        </div>
        {/* Outside the button: a button's children are not announced separately. */}
        <span className="edit-progress-accessible" role="status">
          {finished ? t('tools.editGroupAllCompleted') : t('tools.editGroupProgress', { completed, total })}
        </span>
        <div className="activity-fold" inert={!expanded}><div>
          {expanded && <div className="activity-list file-list-container">{files}</div>}
        </div></div>
      </>}
    </div>}
    {opaqueItems.map((item, index) => <GenericToolBlock live={props.live} key={item.toolId ?? index} {...item} />)}
  </>;
}
