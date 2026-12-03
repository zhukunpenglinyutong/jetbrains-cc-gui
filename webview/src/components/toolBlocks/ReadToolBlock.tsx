import { memo, useCallback, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { ToolInput, ToolResultBlock } from '../../types';
import { useIsToolDenied } from '../../hooks/useIsToolDenied';
import { useResolvedFileLinkTooltip } from '../../hooks/useResolvedFileLinkTooltip';
import { resolveToolTarget } from '../../utils/toolPresentation';
import { normalizeToolInput } from '../../utils/toolInputNormalization';
import ReadFileHeader from './ReadFileHeader';
import ReadToolDetails from './ReadToolDetails';
import { deriveReadToolState } from './readToolDerivedState';

interface ReadToolBlockProps {
  name?: string;
  input?: ToolInput;
  result?: ToolResultBlock | null;
  /** Unique ID of the tool call, used to determine if the user denied permission */
  toolId?: string;
}

const ReadToolBlock = memo(function ReadToolBlock({ name = 'read', input, result, toolId }: ReadToolBlockProps) {
  const [expanded, setExpanded] = useState(false);
  const { t } = useTranslation();
  const isDenied = useIsToolDenied(toolId);

  // Hooks must run unconditionally; normalizedInput/target/isDirectory are
  // guarded so the early return can live below the hook calls.
  const normalizedInput = useMemo(
    () => (input ? normalizeToolInput(name, input) ?? input : undefined),
    [input, name],
  );
  const target = useMemo(
    () => (input ? resolveToolTarget(input, name) : undefined),
    [input, name],
  );
  const filePath = target?.rawPath;
  const isDirectory = target?.isDirectory ?? false;

  const fileLinkTooltip = useResolvedFileLinkTooltip(
    !isDirectory ? filePath : undefined,
    !isDirectory ? (target?.displayPath || filePath || undefined) : undefined,
  );

  const derivedState = useMemo(
    () => (normalizedInput
      ? deriveReadToolState(normalizedInput, target, isDirectory, result, isDenied, t)
      : null),
    [normalizedInput, target, isDirectory, result, isDenied, t],
  );

  const handleToggle = useCallback(() => setExpanded((prev) => !prev), []);

  if (!derivedState) {
    return null;
  }

  const { isCompleted, isError, lineInfo, actionText, params, resultImages } = derivedState;

  return (
    <div className="task-container">
      <ReadFileHeader
        target={target}
        filePath={filePath}
        isDirectory={isDirectory}
        actionText={actionText}
        lineInfo={lineInfo}
        imageCount={resultImages.length}
        isError={isError}
        isCompleted={isCompleted}
        expanded={expanded}
        onToggle={handleToggle}
        fileLinkTooltip={fileLinkTooltip}
      />

      {expanded && (params.length > 0 || resultImages.length > 0) && (
        <ReadToolDetails params={params} resultImages={resultImages} />
      )}
    </div>
  );
});

export default ReadToolBlock;
