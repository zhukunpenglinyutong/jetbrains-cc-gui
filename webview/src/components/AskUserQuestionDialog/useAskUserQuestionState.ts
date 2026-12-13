import { useEffect, useState, type RefObject } from 'react';
import type { AskUserQuestionRequest, Question } from '../AskUserQuestionDialog';
import { useRequestKeyGuard } from '../../hooks/useRequestKeyGuard';
import { OTHER_OPTION_MARKER } from './constants';
import {
  buildInitialAnswerState,
  customInputLimit,
  formatAnswers,
  syncOtherSelection,
  toggleAnswerSelection,
} from './answerState';
import { clearDialogDraft, readDialogDraft, writeDialogDraft } from '../../utils/dialogStateStorage';

interface AskUserQuestionDraft {
  deadlineMs?: number;
  dialogToken?: string;
  answers?: Record<string, string[]>;
  customInputs?: Record<string, string>;
  currentQuestionIndex?: number;
  isCollapsed?: boolean;
}

interface UseAskUserQuestionStateParams {
  isOpen: boolean;
  request: AskUserQuestionRequest | null;
  normalizedQuestions: Question[];
  customInputRef: RefObject<HTMLTextAreaElement | null>;
  markSubmitted: () => boolean;
  restoreSubmission?: () => void;
  onSubmit: (requestId: string, answers: Record<string, string | string[]>) => void | boolean;
  onCancel: () => void;
}

export const useAskUserQuestionState = ({
  isOpen,
  request,
  normalizedQuestions,
  customInputRef,
  markSubmitted,
  restoreSubmission,
  onSubmit,
  onCancel,
}: UseAskUserQuestionStateParams) => {
  const { armKeys, ignoresKey } = useRequestKeyGuard(isOpen);
  const [answers, setAnswers] = useState<Record<string, Set<string>>>({});
  const [customInputs, setCustomInputs] = useState<Record<string, string>>({});
  const [currentQuestionIndex, setCurrentQuestionIndex] = useState(0);
  const [isCollapsed, setIsCollapsed] = useState(false);
  const [hydratedRequestKey, setHydratedRequestKey] = useState<string | null>(null);

  // Hydrate draft state exactly once per request via render-time adjustment:
  // the key is derived during render and the previous-key state tracks which
  // request has already been hydrated (no effect chain, no extra commit).
  const requestKey = isOpen && request ? request.dialogToken ?? request.requestId : null;
  if (hydratedRequestKey !== requestKey) {
    setHydratedRequestKey(requestKey);
    if (requestKey !== null && request) {
      const { initialAnswers, initialCustomInputs } = buildInitialAnswerState(request);
      const draft = readDialogDraft<AskUserQuestionDraft>('askUserQuestion', request.requestId, request.deadlineMs, request.dialogToken);
      if (draft?.answers) {
        for (const [question, labels] of Object.entries(draft.answers)) {
          const secretQuestion = normalizedQuestions
            .some((item) => (item.id ?? item.question) === question && item.isSecret);
          if (!secretQuestion && Array.isArray(labels)) {
            initialAnswers[question] = new Set(labels.filter((label): label is string => typeof label === 'string'));
          }
        }
      }
      if (draft?.customInputs && typeof draft.customInputs === 'object') {
        for (const [question, value] of Object.entries(draft.customInputs)) {
          const owner = normalizedQuestions.find((item) => (item.id ?? item.question) === question);
          if (!owner?.isSecret && typeof value === 'string') {
            initialCustomInputs[question] = value.slice(0, customInputLimit(owner));
          }
        }
      }
      setAnswers(initialAnswers);
      setCustomInputs(initialCustomInputs);
      setCurrentQuestionIndex(
        typeof draft?.currentQuestionIndex === 'number' && Number.isInteger(draft.currentQuestionIndex)
          ? Math.max(0, draft.currentQuestionIndex)
          : 0,
      );
      setIsCollapsed(draft?.isCollapsed === true);
    } else {
      // Closing a request must also forget secret drafts held in React state.
      setAnswers({});
      setCustomInputs({});
      setCurrentQuestionIndex(0);
      setIsCollapsed(false);
    }
  }

  useEffect(() => {
    const requestId = request?.requestId;
    const deadlineMs = request?.deadlineMs;
    if (!isOpen || requestId === undefined) {
      return;
    }
    const serializedAnswers: Record<string, string[]> = Object.create(null);
    const secretKeys = new Set(normalizedQuestions
      .filter((question) => question.isSecret)
      .map((question) => question.id ?? question.question));
    for (const [question, labels] of Object.entries(answers)) {
      if (!secretKeys.has(question)) serializedAnswers[question] = Array.from(labels);
    }
    const safeCustomInputs = Object.fromEntries(
      Object.entries(customInputs).filter(([question]) => !secretKeys.has(question)),
    );
    writeDialogDraft('askUserQuestion', requestId, {
      deadlineMs,
      dialogToken: request?.dialogToken,
      answers: serializedAnswers,
      customInputs: safeCustomInputs,
      currentQuestionIndex,
      isCollapsed,
    });
  }, [
    answers,
    customInputs,
    currentQuestionIndex,
    isCollapsed,
    isOpen,
    request?.requestId,
    request?.dialogToken,
    request?.deadlineMs,
    normalizedQuestions,
  ]);

  // Keyboard event handling - separate effect to avoid frequent listener registration/removal
  useEffect(() => {
    if (!isOpen || !request) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      if (isCollapsed || e.isComposing || e.repeat || e.defaultPrevented || ignoresKey(e)) {
        return;
      }

      if (e.key === 'Escape') {
        onCancel();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, request, onCancel, isCollapsed, ignoresKey]);

  // FIX: Ensure currentQuestionIndex does not go out of bounds
  // When request changes cause normalizedQuestions length to decrease,
  // currentQuestionIndex may still hold the old value (since useEffect state updates are async)
  const safeQuestionIndex = Math.max(0, Math.min(currentQuestionIndex, normalizedQuestions.length - 1));
  const currentQuestion = normalizedQuestions[safeQuestionIndex];
  const isLastQuestion = safeQuestionIndex === normalizedQuestions.length - 1;
  const currentQuestionKey = currentQuestion?.id ?? currentQuestion?.question;
  const currentAnswerSet = (currentQuestionKey && answers[currentQuestionKey]) || new Set<string>();
  const currentCustomInput = (currentQuestionKey && customInputs[currentQuestionKey]) || '';

  const handleSubmitFinal = () => {
    if (!markSubmitted() || !request) return;

    if (onSubmit(request.requestId, formatAnswers(normalizedQuestions, answers, customInputs)) === false) {
      restoreSubmission?.();
    } else {
      clearDialogDraft('askUserQuestion', request.requestId, request.dialogToken);
    }
  };

  const handleOptionToggle = (label: string) => {
    if (!currentQuestion) return;

    const questionKey = currentQuestion.id ?? currentQuestion.question;
    setAnswers((prev) => toggleAnswerSelection(prev, questionKey, currentQuestion.multiSelect, label));

    // Single-select questions carry one value: picking a predefined option
    // retires the typed answer, so the box never keeps text that would be
    // silently left out of the submission.
    if (!currentQuestion.multiSelect && label !== OTHER_OPTION_MARKER) {
      setCustomInputs((prev) => (prev[questionKey] ? { ...prev, [questionKey]: '' } : prev));
    }

    // Auto-focus the input field when "Other" option is selected. The box is
    // always mounted now, so it can take focus in the same tick.
    if (label === OTHER_OPTION_MARKER) {
      customInputRef.current?.focus();
    }
  };

  const handleCustomInputChange = (value: string) => {
    if (!currentQuestion) return;

    // Limit input length to prevent excessively long input
    const sanitizedValue = value.slice(0, customInputLimit(currentQuestion));
    const questionKey = currentQuestion.id ?? currentQuestion.question;
    setCustomInputs((prev) => ({
      ...prev,
      [questionKey]: sanitizedValue,
    }));
    // Typing is an answer: attach the "Other" marker so the text is submitted.
    setAnswers((prev) =>
      syncOtherSelection(prev, questionKey, currentQuestion.multiSelect, sanitizedValue.trim().length > 0),
    );
  };

  const handleNext = () => {
    if (isLastQuestion) {
      handleSubmitFinal();
    } else {
      setCurrentQuestionIndex((prev) => prev + 1);
    }
  };

  const handleBack = () => {
    if (safeQuestionIndex > 0) {
      setCurrentQuestionIndex((prev) => Math.max(0, prev - 1));
    }
  };

  // Check if we can proceed:
  // 1. A regular option (not "Other") is selected
  // 2. Or a custom answer has been typed (the box is a valid answer on its own,
  //    even for a question that offers options)
  const hasRegularSelection = Array.from(currentAnswerSet).some(label => label !== OTHER_OPTION_MARKER);
  const hasCustomText = currentCustomInput.trim().length > 0;
  const canProceed = currentQuestion?.required !== true || hasRegularSelection || hasCustomText;

  return {
    armKeys,
    isCollapsed,
    setIsCollapsed,
    safeQuestionIndex,
    currentQuestion,
    isLastQuestion,
    currentAnswerSet,
    currentCustomInput,
    canProceed,
    handleOptionToggle,
    handleCustomInputChange,
    handleNext,
    handleBack,
  };
};
