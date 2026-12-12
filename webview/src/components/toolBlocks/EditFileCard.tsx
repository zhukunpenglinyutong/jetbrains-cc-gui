import { useTranslation } from 'react-i18next';
import EditDiffTopBar from './EditDiffTopBar';
import EditFileHeader, { type EditRowProps } from './EditFileHeader';
import EditDiffView, { computeTextDiff } from './EditDiffView';
import ToolDetailsAccordion from './ToolDetailsAccordion';
import { isDeniedEdit } from './useEditToolState';

export default function EditFileCard(props: EditRowProps) {
  const { t } = useTranslation();
  const { row, expanded, single, toggle } = props;
  const first = row.edits[0];
  const description = first.patchKind
    ? `${t('tools.patchKind.' + first.patchKind)}: ${first.sourcePath}${first.patchKind === 'move' ? ' → ' + row.openPath : ''}`
    : row.displayPath;
  return <div className={single && !first.partial ? 'edit-file-card' : 'edit-entry'} data-tool-id={first.toolId}>
    <div className={single ? 'edit-line-wrap' : 'edit-line-wrap file-list-item'} title={description}>
      <EditFileHeader {...props} />
      <EditDiffTopBar row={row} toggle={toggle} />
    </div>
    {expanded && <div className="edit-preview">
      {row.edits.map((edit, index) => {
        if (edit.preview !== undefined) return <pre key={index} className="code-font-surface">{edit.preview}</pre>;
        const diff = edit.diff ?? computeTextDiff(edit.oldString, edit.newString);
        return diff.lines.length ? <EditDiffView key={index} diff={diff} />
          : <div key={index} className="edit-empty-diff">{t('tools.patchNoDiff')}</div>;
      })}
      {row.isError && row.errorOutputs.map((output, index) => <ToolDetailsAccordion key={index} expanded
        otherParams={[[t('tools.errorOutput'), output]]} resultImages={[]} />)}
      {row.isError && !row.errorOutputs.length && <div>{t(row.edits.some(isDeniedEdit) ? 'permission.userDenied' : 'tools.bashGroupOutputFailed')}</div>}
      {row.isUnknown && !row.isError && <div>{t('tools.resultUnknown')}</div>}
    </div>}
  </div>;
}
