import { useRef, useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { useDialogCountdownTimeout } from '../hooks/useDialogCountdownTimeout';
import { DEFAULT_PERMISSION_DIALOG_TIMEOUT_SECONDS } from '../utils/permissionDialogTimeout';
import CollapsedHint from './AskUserQuestionDialog/CollapsedHint';
import DialogHeader from './AskUserQuestionDialog/DialogHeader';
import ExpandedContent from './AskUserQuestionDialog/ExpandedContent';
import FallbackDialog from './AskUserQuestionDialog/FallbackDialog';
import TimeoutWarningBanner from './AskUserQuestionDialog/TimeoutWarningBanner';
import { normalizeQuestions } from './AskUserQuestionDialog/answerState';
import { useAskUserQuestionState } from './AskUserQuestionDialog/useAskUserQuestionState';
import { clearDialogDraft } from '../utils/dialogStateStorage';
import './AskUserQuestionDialog.css';

export interface QuestionOption {
  label: string;
  description: string;
  /** Checked when the dialog opens, like a form's preselected checkbox. */
  selected?: boolean;
}

/** Presentation intent a capable UI may recognise (DSH `plan-review` today). */
export interface QuestionIntent {
  kind: string;
  /** Option label that approves, for `plan-review`. */
  approve?: string;
}

export interface Question {
  id?: string;
  question: string;
  header: string;
  options: QuestionOption[];
  multiSelect: boolean;
  /** Optional MCP form fields may be left blank. */
  required?: boolean;
  isSecret?: boolean;
  /** Only the listed options are valid answers: no "Other" row and no free text. */
  choiceOnly?: boolean;
  /** Text the answer box of a question without options opens with, like a prefilled form input. */
  defaultText?: string;
  /** Hint the empty answer box shows instead of the usual one, like a form input's placeholder. */
  placeholder?: string;
  /**
   * Supporting detail rendered with the question but kept out of the option
   * labels — DSH carries the plan under review here, so dropping it left the
   * user approving a plan they could not read.
   */
  detail?: string;
  intent?: QuestionIntent;
}

export interface AskUserQuestionRequest {
  requestId: string;
  toolName: string;
  questions: Question[];
  provider?: 'claude' | 'codex' | 'dsh' | 'grok' | 'omp';
  /** Native Codex request may be visible without blocking the active turn. */
  isBlocking?: boolean;
  deadlineMs?: number;
  dialogToken?: string;
  /** Opaque key for a native Codex server request. */
  codexInteractionKey?: string;
  /** Native method retained for typed response routing. */
  codexMethod?: string;
  /** Native MCP elicitation metadata used to build the typed response union. */
  codexElicitation?: {
    mode: 'form' | 'url' | 'userVerification' | 'unsupported';
    serverName?: string;
    url?: string;
    requestedSchema?: Record<string, unknown>;
    meta?: unknown;
  };
}

interface AskUserQuestionDialogProps {
  isOpen: boolean;
  request: AskUserQuestionRequest | null;
  onSubmit: (requestId: string, answers: Record<string, string | string[]>) => void | boolean;
  onCancel: (requestId: string) => void | boolean;
  timeoutSeconds?: number;
}

const AskUserQuestionDialog = ({
  isOpen,
  request,
  onSubmit,
  onCancel,
  timeoutSeconds = DEFAULT_PERMISSION_DIALOG_TIMEOUT_SECONDS,
}: AskUserQuestionDialogProps) => {
  const { t } = useTranslation();
  const customInputRef = useRef<HTMLTextAreaElement>(null);
  const timeoutEnabled = request?.isBlocking !== false;

  const handleTimeout = useCallback(() => {
    if (request) {
      clearDialogDraft('askUserQuestion', request.requestId, request.dialogToken);
      onCancel(request.requestId);
    }
  }, [request, onCancel]);

  const { remainingSeconds, isTimeWarning, markSubmitted, restoreSubmission } = useDialogCountdownTimeout({
    isOpen,
    requestKey: request?.dialogToken ?? request?.requestId,
    timeoutSeconds,
    deadlineMs: request?.deadlineMs,
    timeoutEnabled,
    onTimeout: handleTimeout,
  });

  const normalizedQuestions = normalizeQuestions(request?.questions);
  const isCodexRequest = request?.provider === 'codex' || request?.toolName === 'request_user_input';
  const isDshRequest = request?.provider === 'dsh';
  const isGrokRequest = request?.provider === 'grok';
  const isOmpRequest = request?.provider === 'omp';
  const dialogTitle = isGrokRequest
    ? t('askUserQuestion.grokTitle', 'Grok has some questions for you')
    : isOmpRequest
      ? t('askUserQuestion.ompTitle', 'OMP has some questions for you')
      : isDshRequest
        ? t('askUserQuestion.dshTitle', 'DeepSeek Harness 有一些问题想问你')
        : isCodexRequest
          ? t('askUserQuestion.codexTitle', 'Codex 有一些问题想问你')
          : t('askUserQuestion.title', 'Claude 有一些问题想问你');

  const handleCancel = useCallback(() => {
    if (request && markSubmitted()) {
      if (onCancel(request.requestId) === false) restoreSubmission();
      else clearDialogDraft('askUserQuestion', request.requestId, request.dialogToken);
    }
  }, [request, markSubmitted, restoreSubmission, onCancel]);

  const {
    isCollapsed,
    setIsCollapsed,
    safeQuestionIndex,
    currentQuestion,
    currentAnswerSet,
    currentCustomInput,
    canProceed,
    handleOptionToggle,
    handleCustomInputChange,
    handleNext,
    handleBack,
  } = useAskUserQuestionState({
    isOpen,
    request,
    normalizedQuestions,
    customInputRef,
    markSubmitted,
    restoreSubmission,
    onSubmit,
    onCancel: handleCancel,
  });

  if (!isOpen || !request) {
    return null;
  }

  if (normalizedQuestions.length === 0) {
    return (
      <FallbackDialog
        title={dialogTitle}
        message={t('askUserQuestion.invalidFormat', '问题数据格式不支持，请取消后重试。')}
        onCancel={handleCancel}
      />
    );
  }

  // FIX: Additional defensive check to prevent currentQuestion being undefined in edge cases
  // This can happen during React concurrent rendering or state update timing issues
  if (!currentQuestion) {
    return (
      <FallbackDialog
        title={dialogTitle}
        message={t('askUserQuestion.loading', '正在加载问题...')}
        onCancel={handleCancel}
      />
    );
  }

  return (
    <div className={`permission-dialog-overlay ${isCollapsed ? 'collapsed-mode' : ''} ${request.isBlocking === false ? 'non-blocking-question' : ''}`}>
      <div className={`ask-user-question-dialog ${isCollapsed ? 'collapsed' : 'expanded'} ${isTimeWarning ? 'time-warning' : ''}`}>
        {/* Header area - with collapse/expand button */}
        <DialogHeader
          title={dialogTitle}
          isCollapsed={isCollapsed}
          onToggle={() => setIsCollapsed(!isCollapsed)}
        />

        {/* Timeout warning notice */}
        {isTimeWarning && !isCollapsed && (
          <TimeoutWarningBanner remainingSeconds={remainingSeconds} />
        )}

        {/* Brief hint in collapsed state */}
        {isCollapsed ? (
          <CollapsedHint
            current={safeQuestionIndex + 1}
            total={normalizedQuestions.length}
            isTimeWarning={isTimeWarning}
            remainingSeconds={remainingSeconds}
            onExpand={() => setIsCollapsed(false)}
          />
        ) : (
          <ExpandedContent
            current={safeQuestionIndex + 1}
            total={normalizedQuestions.length}
            remainingSeconds={remainingSeconds}
            isTimeWarning={isTimeWarning}
            question={currentQuestion}
            showCountdown={timeoutEnabled}
            selectedLabels={currentAnswerSet}
            customInput={currentCustomInput}
            customInputRef={customInputRef}
            onOptionToggle={handleOptionToggle}
            onCustomInputChange={handleCustomInputChange}
            canProceed={canProceed}
            onCancel={handleCancel}
            onBack={handleBack}
            onNext={handleNext}
          />
        )}
      </div>
    </div>
  );
};

export default AskUserQuestionDialog;
