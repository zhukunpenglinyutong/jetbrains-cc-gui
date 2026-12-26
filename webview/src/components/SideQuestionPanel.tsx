import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { Check, Copy, Send, Trash2, X } from 'lucide-react';
import MarkdownBlock from './MarkdownBlock';
import { apply1MContextSuffix } from './ChatInputBox/types';
import { copyToClipboard } from '../utils/copyUtils';
import {
  SIDE_QUESTION_CANCELLED_CODE,
  SIDE_QUESTION_SUPERSEDED_CODE,
  clearSideQuestionHistory,
  closeSideQuestion,
  consumeSideQuestionFocus,
  getSideQuestionState,
  subscribeSideQuestion,
} from '../utils/sideQuestionStore';
import { getSessionTransitionPending, subscribeSessionTransition } from '../utils/sessionTransitionState';
import { submitSideQuestion } from '../utils/sideQuestion';
import './SideQuestionPanel.css';

const errorKeys = new Map([
  ['side_question_stale', 'sideQuestion.stale'],
  ['side_question_runtime_busy', 'sideQuestion.busy'],
  ['side_question_model_failed', 'sideQuestion.modelFailed'],
  ['side_question_timeout', 'sideQuestion.timeout'],
  ['daemon_timeout', 'sideQuestion.timeout'],
  ['side_question_unsupported', 'sideQuestion.unsupported'],
  ['daemon_unavailable', 'chat.bridgeUnavailable'],
  ['side_question_no_answer', 'sideQuestion.noAnswer'],
  [SIDE_QUESTION_CANCELLED_CODE, 'sideQuestion.cancelled'],
  [SIDE_QUESTION_SUPERSEDED_CODE, 'sideQuestion.superseded'],
]);

interface SideQuestionPanelProps {
  selectedModel: string;
  longContextEnabled?: boolean;
}

/**
 * Floating /btw side-question panel. Answers live only inside this panel and
 * are never appended to the main conversation.
 */
const SideQuestionPanel = ({ selectedModel, longContextEnabled = false }: SideQuestionPanelProps) => {
  const { t } = useTranslation();
  const state = useSyncExternalStore(subscribeSideQuestion, getSideQuestionState, getSideQuestionState);
  const [draft, setDraft] = useState('');
  const [copiedTurnId, setCopiedTurnId] = useState<string | null>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const panelRef = useRef<HTMLElement>(null);
  const wasOpenRef = useRef(false);
  const copyTimerRef = useRef<number | null>(null);

  const switching = useSyncExternalStore(subscribeSessionTransition, getSessionTransitionPending);

  useEffect(() => {
    if (state.open && !wasOpenRef.current) {
      setDraft('');
      setCopiedTurnId(null);
    }
    wasOpenRef.current = state.open;
  }, [state.open]);

  useEffect(() => {
    if (!state.open || !state.focusRequested) return;
    const input = inputRef.current;
    if (switching) {
      // The input is disabled during a session switch; wait for the switch to
      // settle unless the user moves focus elsewhere first.
      const cancelAutoFocus = (event: Event) => {
        const target = event.target as Node | null;
        if (target && panelRef.current?.contains(target)) return;
        consumeSideQuestionFocus();
      };
      document.addEventListener('pointerdown', cancelAutoFocus, true);
      document.addEventListener('keydown', cancelAutoFocus, true);
      document.addEventListener('focusin', cancelAutoFocus, true);
      return () => {
        document.removeEventListener('pointerdown', cancelAutoFocus, true);
        document.removeEventListener('keydown', cancelAutoFocus, true);
        document.removeEventListener('focusin', cancelAutoFocus, true);
      };
    }
    if (!input || input.disabled) return;
    input.focus();
    consumeSideQuestionFocus();
  }, [state.open, state.focusRequested, switching]);

  const dismissPanel = useCallback(() => {
    closeSideQuestion();
    window.focusChatInput?.();
  }, []);

  useEffect(() => {
    if (!state.open) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      // Escape during IME composition cancels the composition, not the panel.
      if (event.key !== 'Escape' || event.isComposing) return;
      event.stopPropagation();
      dismissPanel();
    };
    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [state.open, dismissPanel]);

  useEffect(() => () => {
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
  }, []);

  useEffect(() => {
    const body = bodyRef.current;
    if (body) {
      body.scrollTop = body.scrollHeight;
    }
  }, [state.turns, state.open]);

  const handleSubmit = useCallback((event: React.FormEvent) => {
    event.preventDefault();
    const question = draft.trim();
    if (!question || switching || getSessionTransitionPending()) return;
    const model = apply1MContextSuffix(selectedModel, longContextEnabled);
    if (submitSideQuestion(question, model)) setDraft('');
  }, [draft, switching, selectedModel, longContextEnabled]);

  const handleCopy = useCallback(async (turnId: string, answer: string) => {
    const ok = await copyToClipboard(answer);
    if (!ok) return;
    setCopiedTurnId(turnId);
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    copyTimerRef.current = window.setTimeout(() => {
      copyTimerRef.current = null;
      setCopiedTurnId((current) => (current === turnId ? null : current));
    }, 1500);
  }, []);

  if (!state.open) return null;

  return (
    <aside
      ref={panelRef}
      className="side-question-panel"
      role="dialog"
      aria-label={t('sideQuestion.title', { defaultValue: 'Side question' })}
    >
      <header className="side-question-header">
        <div className="side-question-heading">
          <span className="side-question-title">/btw</span>
          <span className="side-question-subtitle">
            {t('sideQuestion.subtitle', { defaultValue: 'Side question · not added to conversation' })}
          </span>
        </div>
        <div className="side-question-header-actions">
          <button
            type="button"
            className="side-question-clear"
            onClick={() => clearSideQuestionHistory()}
            disabled={state.turns.length === 0}
            aria-label={t('sideQuestion.clearHistory', { defaultValue: 'Clear side questions' })}
            title={t('sideQuestion.clearHistory', { defaultValue: 'Clear side questions' })}
          >
            <Trash2 size={15} />
          </button>
          <button
            type="button"
            className="side-question-close"
            onClick={dismissPanel}
            aria-label={t('common.close', { defaultValue: 'Close' })}
            title={t('common.close', { defaultValue: 'Close' })}
          >
            <X size={16} />
          </button>
        </div>
      </header>

      <div className="side-question-body" ref={bodyRef}>
        {state.turns.map((turn) => (
          <div key={turn.id} className="side-question-turn">
            <div className="side-question-question">{turn.question}</div>
            {turn.status === 'pending' ? (
              <div className="side-question-pending" role="status">
                <span className="side-question-spinner" aria-hidden="true" />
                <span>{t('sideQuestion.thinking', { defaultValue: 'Thinking…' })}</span>
              </div>
            ) : turn.status === 'error' ? (
              <div className="side-question-error" role="alert">
                {t(errorKeys.get(turn.code ?? '') ?? 'sideQuestion.failed', {
                  defaultValue: turn.error || t('sideQuestion.failed'),
                })}
              </div>
            ) : (
              <div className="side-question-answer">
                <MarkdownBlock content={turn.answer ?? ''} />
                <div className="side-question-answer-actions">
                  <button
                    type="button"
                    className="side-question-copy"
                    onClick={() => handleCopy(turn.id, turn.answer ?? '')}
                    aria-label={t('common.copy', { defaultValue: 'Copy' })}
                    title={t('common.copy', { defaultValue: 'Copy' })}
                  >
                    {copiedTurnId === turn.id ? <Check size={13} /> : <Copy size={13} />}
                  </button>
                </div>
              </div>
            )}
          </div>
        ))}
      </div>

      <form className="side-question-form" onSubmit={handleSubmit}>
        <input
          ref={inputRef}
          className="side-question-input"
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          placeholder={t('sideQuestion.followUpPlaceholder', { defaultValue: 'Ask a follow-up…' })}
          aria-label={t('sideQuestion.followUpPlaceholder', { defaultValue: 'Ask a follow-up…' })}
          disabled={switching}
        />
        <button
          type="submit"
          className="side-question-send"
          disabled={switching || !draft.trim()}
          aria-label={t('sideQuestion.send', { defaultValue: 'Send' })}
          title={t('sideQuestion.send', { defaultValue: 'Send' })}
        >
          <Send size={14} />
        </button>
      </form>
    </aside>
  );
};

export default SideQuestionPanel;
