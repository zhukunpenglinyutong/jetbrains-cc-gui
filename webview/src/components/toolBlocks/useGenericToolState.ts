import { useMemo } from 'react';
import type { TFunction } from 'i18next';
import type { ToolInput, ToolResultBlock } from '../../types';
import { useIsToolDenied } from '../../hooks/useIsToolDenied';
import { useResolvedFileLinkTooltip } from '../../hooks/useResolvedFileLinkTooltip';
import { getFileIcon, getFolderIcon } from '../../utils/fileIcons';
import { isCommandToolName, parseCommandType } from '../../utils/toolCommandPath';
import {
  getToolLineInfo,
  resolveToolTarget,
  type ToolTargetInfo,
} from '../../utils/toolPresentation';
import { extractToolResultImages } from '../../utils/toolResultImages';
import { extractResultText } from '../../utils/subagentResult';
import { normalizeToolInput } from '../../utils/toolInputNormalization';
import { isNonRenderedToolUse, normalizeToolName } from '../../utils/toolConstants';
import {
  extractPatchFiles,
  getOtherParams,
  getToolCodicon,
  getToolDisplayName,
  resolveToolSummary,
  usesQuerySummary,
} from './genericToolMeta';

interface UseGenericToolStateArgs {
  t: TFunction;
  name?: string;
  input?: ToolInput;
  result?: ToolResultBlock | null;
  toolId?: string;
}

// Codex uses 'cmd', others use 'command'
const resolveCommandStr = (input?: ToolInput): string | undefined => {
  if (!input) return undefined;
  if (typeof input.command === 'string') return input.command;
  if (typeof input.cmd === 'string') return input.cmd;
  return undefined;
};

interface FileLinkState {
  effectiveIsFile: boolean;
  filePath: string | undefined;
  tooltipPath: string;
}

const resolveFileLinkState = (
  lowerName: string,
  target: ToolTargetInfo | undefined,
  commandStr: string | undefined,
): FileLinkState => {
  const filePath = target?.rawPath;
  const isFilePath = target?.isFile ?? false;
  // For command-executing tools with read type, treat as file if we have a path
  const isCommandRead = isCommandToolName(lowerName) && !!commandStr && parseCommandType(commandStr).type === 'read';
  const effectiveIsFile = isFilePath || isCommandRead;
  const tooltipPath = target?.displayPath ?? filePath ?? '';
  return { effectiveIsFile, filePath, tooltipPath };
};

interface StatusFlags {
  isCompleted: boolean;
  isError: boolean;
}

const resolveStatusFlags = (
  result: ToolResultBlock | null | undefined,
  isDenied: boolean,
  lowerName: string,
): StatusFlags => {
  // Determine tool call status based on result
  // If denied, treat as completed (show error state)
  const isCompleted = (result !== undefined && result !== null) || isDenied;
  // AskUserQuestion tool should never show as error - it's a user interaction tool
  // The is_error field may be set by SDK but it doesn't indicate a real error
  const isAskUserQuestion = lowerName === 'askuserquestion';
  // If denied, show as error state
  const isError = isDenied || (isCompleted && result?.is_error === true && !isAskUserQuestion);
  return { isCompleted, isError };
};

const resolveFileIconSvg = (target: ToolTargetInfo | undefined): string => {
  if (!target) return '';
  if (target.isDirectory) {
    return getFolderIcon(target.cleanFileName);
  }
  const extension = target.cleanFileName.includes('.') ? target.cleanFileName.split('.').pop() : '';
  return getFileIcon(extension ?? '', target.cleanFileName);
};

const EMPTY_LINE_INFO: { start?: number; end?: number } = {};

/**
 * Derived state for GenericToolBlock. Everything feeding
 * useResolvedFileLinkTooltip is computed with null guards so hooks run
 * unconditionally; the component keeps its early returns below the hook call.
 */
export function useGenericToolState({ t, name, input: rawInput, result, toolId }: UseGenericToolStateArgs) {
  const isDenied = useIsToolDenied(toolId);
  const lowerName = normalizeToolName(name ?? '');
  const isHidden = !rawInput || isNonRenderedToolUse({ type: 'tool_use', name, input: rawInput }, true);

  const prepared = useMemo(() => {
    if (isHidden || !rawInput) return null;
    const input = normalizeToolInput(name, rawInput) ?? rawInput;
    const target = resolveToolTarget(rawInput, name);
    const commandStr = resolveCommandStr(input);
    const { effectiveIsFile, filePath, tooltipPath } = resolveFileLinkState(lowerName, target, commandStr);
    return { input, target, commandStr, effectiveIsFile, filePath, tooltipPath };
  }, [isHidden, name, lowerName, rawInput]);

  const fileLinkTooltip = useResolvedFileLinkTooltip(
    prepared?.effectiveIsFile ? prepared.filePath : undefined,
    prepared?.tooltipPath || undefined,
  );

  return useMemo(() => {
    if (!prepared || !rawInput) {
      return {
        lowerName,
        target: undefined,
        isCompleted: false,
        isError: false,
        displayName: '',
        codicon: 'codicon-tools',
        summary: null,
        otherParams: [] as [string, unknown][],
        patchFiles: [] as string[],
        resultImages: [] as ReturnType<typeof extractToolResultImages>,
        hasExpandableContent: false,
        isDirectoryPath: false,
        lineInfo: EMPTY_LINE_INFO,
        fileIconSvg: '',
        effectiveIsFile: false,
        fileLinkTooltip,
      };
    }

    const { input, target, commandStr, effectiveIsFile } = prepared;
    const { isCompleted, isError } = resolveStatusFlags(result, isDenied, lowerName);

    const displayName = getToolDisplayName(t, name, input);
    const codicon = getToolCodicon(name, input);
    const summary = resolveToolSummary(input, target, commandStr, lowerName);
    const otherParams = getOtherParams(rawInput, lowerName, summary);
    // Typed resources have no text or image view; keep their receipt inspectable.
    const otherResultBlocks = Array.isArray(result?.content)
      ? result.content.filter(block => block && block.type !== 'image' && typeof block.text !== 'string') : [];
    const resultText = [extractResultText(result), otherResultBlocks.length ? JSON.stringify(otherResultBlocks, null, 2) : undefined]
      .filter(Boolean).join('\n');
    if (resultText) otherParams.push([t('subagent.process.result'), resultText]);
    // Extract all file paths for apply_patch tool
    const patchFiles = extractPatchFiles(lowerName, input);

    // Nested image blocks in the tool_result (Read of image files, screenshots)
    const resultImages = extractToolResultImages(result);

    const hasExpandableContent = otherParams.length > 0 || resultImages.length > 0;
    // Query-summarized searches display the query string in the header rather than the directory.
    const querySummary = usesQuerySummary(lowerName, input);
    const isDirectoryPath = !querySummary && (target?.isDirectory ?? false);
    const lineInfo = target ? getToolLineInfo(input, target) : EMPTY_LINE_INFO;
    const fileIconSvg = querySummary ? '' : resolveFileIconSvg(target);

    return {
      lowerName,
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
    };
  }, [prepared, rawInput, result, isDenied, lowerName, name, t, fileLinkTooltip]);
}
