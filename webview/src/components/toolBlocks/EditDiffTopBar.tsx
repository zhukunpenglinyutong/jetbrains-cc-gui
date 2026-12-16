import { useTranslation } from 'react-i18next';
import { showDiff, showMultiEditDiff, refreshFile } from '../../utils/bridge';
import { appliedEdits, canPreviewInline, type EditRow } from './useEditToolState';

export default function EditDiffTopBar({ row, toggle }: { row: EditRow; toggle: () => void }) {
  const { t } = useTranslation();
  const preview = canPreviewInline(row);
  function handleDiff() {
    if (preview) { toggle(); return; }
    // Only applied pairs can be reversed against the file on disk.
    const applied = appliedEdits(row);
    if (applied.length > 1) {
      showMultiEditDiff(row.openPath, applied.map(({ oldString, newString, replaceAll }) => ({ oldString, newString, replaceAll })));
      return;
    }
    const edit = applied[0] ?? row.edits[0];
    showDiff(row.openPath, edit.oldString, edit.newString, t('tools.editPrefix', { fileName: row.fileName }));
  }
  return <div className="edit-actions">
    <button type="button" title={t(preview ? 'tools.diffButton' : 'tools.showDiffInIdea')} onClick={handleDiff}>
      <span className="codicon codicon-diff" />
    </button>
    <button type="button" title={t('tools.refreshFileInIdea')} onClick={() => {
      refreshFile(row.openPath);
      window.addToast?.(t('tools.refreshFileInIdeaSuccess'), 'success');
    }}><span className="codicon codicon-refresh" /></button>
  </div>;
}
