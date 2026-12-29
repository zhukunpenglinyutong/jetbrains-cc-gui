import { memo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { ToolInput, ToolResultBlock } from '../../types';
import { openFile } from '../../utils/bridge';
import ToolDetailsAccordion from './ToolDetailsAccordion';
import ToolSummarySection from './ToolSummarySection';
import { useGenericToolState } from './useGenericToolState';
import { isNonRenderedToolUse } from '../../utils/toolConstants';
import { isDryRun } from '../../utils/mcpFileToolInput';
import { isBrowserAccessError } from '../../utils/browserAccessError';
import BrowserAccessHint from './BrowserAccessHint';

const EMPTY_INPUT: ToolInput = {};

interface GenericToolBlockProps {
  name?: string;
  title?: string;
  input?: ToolInput;
  result?: ToolResultBlock | null;
  /** Unique ID of the tool call, used to determine if the user denied permission */
  toolId?: string;
  live?: boolean;
}

const GenericToolBlock = memo(function GenericToolBlock({ name, title, input = EMPTY_INPUT, result, toolId, live = true }: GenericToolBlockProps) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  // Hook order is load-bearing (useTranslation → useState → useIsToolDenied →
  // useResolvedFileLinkTooltip): useGenericToolState wraps the latter two and
  // must stay above the early returns.
  const {
    target,
    isCompleted,
    isError,
    displayName,
    codicon,
    summary,
    otherParams,
    patchFiles,
    resultImages,
    hasExpandableContent,
    isDirectoryPath,
    lineInfo,
    fileIconSvg,
    effectiveIsFile,
    fileLinkTooltip,
  } = useGenericToolState({ t, name, input, result, toolId });

  if (isNonRenderedToolUse({ type: 'tool_use', name, input }, true)) {
    return null;
  }


  const handleFileClick = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (target) {
      openFile(target.openPath, lineInfo.start, lineInfo.end);
    }
  };

  const headerStyle: React.CSSProperties = {
    cursor: hasExpandableContent ? 'pointer' : 'default',
  };

  return (
    <div className="task-container inline-tool">
      <div
        className="task-header"
        role={hasExpandableContent ? 'button' : undefined}
        aria-expanded={hasExpandableContent ? expanded : undefined}
        tabIndex={hasExpandableContent ? 0 : undefined}
        onKeyDown={e => {
          if (hasExpandableContent && e.currentTarget === e.target && (e.key === 'Enter' || e.key === ' ')) {
            e.preventDefault();
            setExpanded(value => !value);
          }
        }}
        onClick={hasExpandableContent ? () => setExpanded((prev) => !prev) : undefined}
        style={headerStyle}
      >
        <div className="task-title-section">
          <span className={`codicon ${codicon} tool-title-icon`} />

          <span className="tool-title-text">
            {isDryRun(input) ? t('tools.previewOnly') + ' · ' : ''}{title ?? displayName}
          </span>
          <ToolSummarySection
            summary={summary}
            patchFiles={patchFiles}
            effectiveIsFile={!!effectiveIsFile}
            isDirectoryPath={isDirectoryPath}
            fileLinkTooltip={fileLinkTooltip}
            onFileClick={handleFileClick}
            fileIconSvg={fileIconSvg}
            lineInfo={lineInfo}
            resultImagesCount={resultImages.length}
          />
        </div>

        <div className={`tool-status-indicator ${isError ? 'error' : isCompleted ? 'completed' : live ? 'pending' : 'unknown'}`}
          title={!live && !isCompleted && !isError ? t('tools.resultUnknown') : undefined} />
        {hasExpandableContent && <span className={`codicon codicon-chevron-${expanded ? 'down' : 'right'}`} />}
      </div>
      {isBrowserAccessError(name, input, result) && <BrowserAccessHint />}
      {hasExpandableContent && (
        <ToolDetailsAccordion
          expanded={expanded}
          otherParams={otherParams}
          resultImages={resultImages}
        />
      )}
    </div>
  );
});

export default GenericToolBlock;
