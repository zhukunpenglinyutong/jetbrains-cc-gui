import { useMemo } from 'react';
import type { ToolInput, ToolResultBlock } from '../../types';
import { useIsToolDenied } from '../../hooks/useIsToolDenied';
import { stripAnsi } from '../../utils/stripAnsi';
import { useTranslation } from 'react-i18next';
import { presentCommand } from '../../utils/commandPresentation';

interface UseBashToolStateArgs {
  name?: string;
  input?: ToolInput;
  result?: ToolResultBlock | null;
  toolId?: string;
}

export function useBashToolState({ name, input, result, toolId }: UseBashToolStateArgs) {
  const isDenied = useIsToolDenied(toolId);
  const { t } = useTranslation();
  const { command, description, justification } = useMemo(
    () => presentCommand(input, t, name),
    [input, t, name],
  );

  // Determine tool call status based on result
  // If denied, treat as completed (show error state)
  const isCompleted = (result !== undefined && result !== null) || isDenied;
  // If denied, show as error state
  const isError = isDenied || (isCompleted && result?.is_error === true);

  const output = useMemo(() => {
    if (!result) return '';
    const content = result.content;
    let rawOutput = '';
    if (typeof content === 'string') {
      rawOutput = content;
    } else if (Array.isArray(content)) {
      rawOutput = content.map((block) => block.text ?? '').join('\n');
    }
    return stripAnsi(rawOutput);
  }, [result]);

  return { command, description, justification, isCompleted, isError, output };
}
