import { memo } from 'react';
import { useTranslation } from 'react-i18next';
import type { ToolInput } from '../../types';
import { CODEX_QUESTION_DISMISSED, transcriptQuestions } from '../../utils/codexQuestionTranscript';
import MarkdownBlock from '../MarkdownBlock';
import './CodexQuestionBlock.css';

export const CodexQuestionBlock = memo(function CodexQuestionBlock({ input }: { input?: ToolInput }) {
  const { t } = useTranslation();
  const questions = transcriptQuestions(input);
  if (!questions.length) return null;
  const answers = input?.answers && typeof input.answers === 'object'
    ? input.answers as Record<string, unknown> : {};
  const visibleAnswers = questions.map(question => {
    const value = answers[question.id];
    if (question.isSecret || typeof value !== 'string') return undefined;
    return value === CODEX_QUESTION_DISMISSED
      ? t('askUserQuestion.recordSkipped', 'Skipped (closed without an answer)') : value;
  });
  const summary = visibleAnswers.filter(Boolean).join(', ');
  return (
    <details className="codex-question-record request-record inline-activity">
      <summary className="activity-summary">
        <span className="codicon codicon-comment" />
        <span className="tool-title-text">{t('askUserQuestion.recordTitle', 'Codex questions')}</span>
        {summary ? <span className="activity-label">· {summary}</span>
          : questions.length > 1 && <span className="activity-label">{questions.length}</span>}
        <span className="codicon codicon-chevron-right" />
      </summary>
      <div className="activity-list">
      {questions.map((question, index) => {
        const answer = visibleAnswers[index];
        return (
          <div className="codex-question-record-item" key={question.id}>
            <MarkdownBlock content={question.question} />
            {question.options.length > 0 && (
              <div className="markdown-content">
                <ul>{question.options.map((option, index) => (
                  <li key={`${index}:${option.label}`}>
                    {option.label}{option.description ? <> — {option.description}</> : null}
                  </li>
                ))}</ul>
              </div>
            )}
            {typeof answer === 'string' && <div className="codex-question-record-answer">
              <strong>{t('askUserQuestion.recordAnswer', 'Your answer')}: </strong>
              {answer}
            </div>}
          </div>
        );
      })}
      </div>
    </details>
  );
});
