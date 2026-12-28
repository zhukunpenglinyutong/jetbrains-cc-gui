import { useCallback } from 'react';
import { selectedCodexSkillInputs } from '../../components/ChatInputBox/providers/dollarCommandProvider';
import {
  getAvailableReasoningLevels,
  reasoningEffortPayload,
  resolveCurrentReasoningLevel,
} from '../../components/ChatInputBox/reasoningUtils';
import {
  apply1MContextSuffix,
  type Attachment,
  type FileTagInfo,
  type PermissionMode,
  type QueueMessageMetadata,
  type ReasoningEffort,
  type SelectedAgent,
} from '../../components/ChatInputBox/types';
import { sendBridgeEvent } from '../../utils/bridge';
import { codexModelReasoningEfforts } from '../../utils/codexReasoningCapabilities';
import type { UseMessageSenderOptions } from '../useMessageSender';
import { bridgeAttachments } from './bridge';

function turnEffort(currentProvider: string, selectedModel: string, reasoningEffort: ReasoningEffort) {
  // Read current capabilities synchronously: a settled catalog can arrive
  // before the picker's reconciliation effect updates the selected effort.
  const codexEfforts = currentProvider === 'codex' ? codexModelReasoningEfforts(selectedModel) : undefined;
  // omp resolves a level its model lacks by itself, so its stored effort goes out unchanged;
  // a Codex-only 'ultra' becomes omp's top level, which is what its picker shows.
  const effectiveEffort = currentProvider === 'omp'
    ? (reasoningEffort === 'ultra' ? 'max' : reasoningEffort)
    : currentProvider === 'codex' && reasoningEffort !== 'ultra'
      ? reasoningEffort
      : resolveCurrentReasoningLevel(reasoningEffort,
        getAvailableReasoningLevels(currentProvider, selectedModel, undefined, codexEfforts))?.id;
  return reasoningEffortPayload(currentProvider, selectedModel, effectiveEffort);
}

interface OutgoingTurn {
  text: string;
  attachments?: Attachment[];
  agent: SelectedAgent | null;
  fileTags: FileTagInfo[] | null;
  permissionMode: PermissionMode;
  clientMessageId: string;
  skills?: QueueMessageMetadata['skills'];
}

/** The provider is already synchronized. A routed Claude model must precede the send. */
export function useSendMessageToBackend({
  currentProvider,
  selectedModel,
  reasoningEffort,
  claudeUltracode = false,
  geminiSandbox = false,
  codexFastMode,
  codexCollaborationMode = 'default',
  codexApprovalPreset: savedCodexPreset = 'request',
  codexSandboxSelection = 'workspace-write',
  codexNativeAutoReviewAvailable,
  dshPreset,
  ompApprovalMode,
  longContextEnabled,
}: UseMessageSenderOptions) {
  return useCallback(({
    text, attachments, agent, fileTags, permissionMode, clientMessageId, skills,
  }: OutgoingTurn) => {
    const hasAttachments = Array.isArray(attachments) && attachments.length > 0;
    console.debug('[ModeSync][Frontend] send request mode', {
      provider: currentProvider,
      requestedMode: permissionMode,
      effectiveMode: permissionMode,
    });
    const effortPayload = turnEffort(currentProvider, selectedModel, reasoningEffort);

    try {
      const payload = JSON.stringify({
        text,
        ...bridgeAttachments(attachments),
        agent,
        fileTags,
        permissionMode,
        clientMessageId,
        ...effortPayload,
        ...(currentProvider === 'claude' ? { claudeUltracode } : {}),
        ...(currentProvider === 'gemini' ? { geminiSandbox } : {}),
        ...(currentProvider === 'dsh' ? { dshPreset: dshPreset || '' } : {}),
        ...(currentProvider === 'omp' && ompApprovalMode ? { ompApprovalMode } : {}),
        codexFastMode,
        ...(currentProvider === 'codex' ? {
          codexSettings: {
            collaborationMode: permissionMode === 'plan' ? 'plan' : codexCollaborationMode,
            approvalPreset: permissionMode === 'auto' ? 'auto' : savedCodexPreset,
            sandboxSelection: codexSandboxSelection,
            skills: skills ?? selectedCodexSkillInputs(text),
          },
        } : {}),
      });
      // Catalog refreshes can change a route's capability without changing its id.
      // Re-sync at send time so restored or queued messages cannot use stale 1M state.
      if (currentProvider === 'claude' && selectedModel.startsWith('ccs-claude-')) {
        if (!sendBridgeEvent('set_model', apply1MContextSuffix(selectedModel, longContextEnabled ?? false))) return false;
      }
      return sendBridgeEvent(hasAttachments ? 'send_message_with_attachments' : 'send_message', payload);
    } catch {
      // Losing attachments changes the user's task; never retry it as text-only work.
      return false;
    }
  }, [
    claudeUltracode, savedCodexPreset, codexCollaborationMode, codexFastMode, codexNativeAutoReviewAvailable,
    codexSandboxSelection, currentProvider, dshPreset, geminiSandbox, ompApprovalMode,
    selectedModel, reasoningEffort, longContextEnabled,
  ]);
}
