import { useEffect, useState, useCallback, useEffectEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { formatCountdown } from '../utils/helpers';
import { useDialogCountdownTimeout } from '../hooks/useDialogCountdownTimeout';
import { DEFAULT_PERMISSION_DIALOG_TIMEOUT_SECONDS } from '../utils/permissionDialogTimeout';
import MarkdownBlock from './MarkdownBlock';
import { useSheetControl } from './RequestJournal';
import { useDialogResize } from '../hooks/useDialogResize';
import { useRequestKeyGuard } from '../hooks/useRequestKeyGuard';
import { clearDialogDraft, readDialogDraft, writeDialogDraft } from '../utils/dialogStateStorage';
import './PlanApprovalDialog.css';

export interface AllowedPrompt {
  tool: string;
  prompt: string;
}

export interface PlanApprovalRequest {
  requestId: string;
  toolName: string;
  plan?: string;
  allowedPrompts?: AllowedPrompt[];
  devinModes?: string[];
  timestamp?: string;
  deadlineMs?: number;
  dialogToken?: string;
}

interface PlanApprovalDialogProps {
  provider?: string;
  isOpen: boolean;
  request: PlanApprovalRequest | null;
  onApprove: (requestId: string, targetMode: string) => void | boolean;
  onReject: (requestId: string, message?: string) => void | boolean;
  onExpired?: () => void;
  timeoutSeconds?: number;
}

interface PlanApprovalDraft {
  deadlineMs?: number;
  dialogToken?: string;
  selectedMode?: string;
  feedback?: string;
  revising?: boolean;
  isCollapsed?: boolean;
}

// Execution modes available after plan approval
const EXECUTION_MODES = [
  { id: 'default', labelKey: 'modes.default.label', descriptionKey: 'modes.default.description' },
  { id: 'acceptEdits', labelKey: 'modes.acceptEdits.label', descriptionKey: 'modes.acceptEdits.description' },
  { id: 'auto', labelKey: 'modes.auto.label', descriptionKey: 'modes.auto.description' },
  { id: 'bypassPermissions', labelKey: 'modes.bypassPermissions.label', descriptionKey: 'modes.bypassPermissions.description' },
];

const DEVIN_MODES = ['default', 'auto', 'bypassPermissions'].map(id => ({
  id, labelKey: `devinModes.${id}.label`, descriptionKey: `devinModes.${id}.description`,
}));

const PlanApprovalDialog = ({
  provider,
  isOpen,
  request,
  onApprove,
  onReject,
  onExpired,
  timeoutSeconds = DEFAULT_PERMISSION_DIALOG_TIMEOUT_SECONDS,
}: PlanApprovalDialogProps) => {
  const { t } = useTranslation();
  const isDevin = provider === 'devin' || Array.isArray(request?.devinModes);
  const modes = isDevin
    ? DEVIN_MODES.filter(mode => !request?.devinModes || request.devinModes.includes(mode.id))
    : EXECUTION_MODES;
  const [selectedMode, setSelectedMode] = useState('default');
  const canApprove = modes.some(mode => mode.id === selectedMode);
  const [isCollapsed, setIsCollapsed] = useState(false);
  const [hydratedRequestKey, setHydratedRequestKey] = useState<string | null>(null);
  const [revising, setRevising] = useState(false);
  const [feedback, setFeedback] = useState('');
  const { dialogRef, dialogHeight, setDialogHeight, handleResizeStart } = useDialogResize({ minHeight: 200 });
  const { armKeys, ignoresKey } = useRequestKeyGuard(isOpen);

  useSheetControl(isOpen && !!request, isCollapsed, setIsCollapsed);
  const handleTimeout = useCallback(() => {
    if (request) {
      if (onReject(request.requestId) === false) return false;
      clearDialogDraft('planApproval', request.requestId, request.dialogToken);
      onExpired?.();
    }
  }, [request, onReject, onExpired]);

  const { remainingSeconds, isTimeWarning, markSubmitted, restoreSubmission } = useDialogCountdownTimeout({
    isOpen,
    requestKey: request?.dialogToken ?? request?.requestId,
    timeoutSeconds,
    deadlineMs: request?.deadlineMs,
    onTimeout: handleTimeout,
  });

  const handleApprove = useCallback(() => {
    if (!request || !canApprove || !markSubmitted()) return;
    if (onApprove(request.requestId, selectedMode) === false) restoreSubmission();
    else clearDialogDraft('planApproval', request.requestId, request.dialogToken);
  }, [request, canApprove, selectedMode, markSubmitted, restoreSubmission, onApprove]);

  const handleReject = useCallback((message?: string) => {
    if (!request || !markSubmitted()) return;
    const sent = message ? onReject(request.requestId, message) : onReject(request.requestId);
    if (sent === false) restoreSubmission();
    else clearDialogDraft('planApproval', request.requestId, request.dialogToken);
  }, [request, markSubmitted, restoreSubmission, onReject]);

  // Hydrate draft state exactly once per request via render-time adjustment:
  // the key is derived during render and the previous-key state tracks which
  // request has already been hydrated (no effect chain, no extra commit).
  const requestKey = isOpen && request ? request.dialogToken ?? request.requestId : null;
  if (hydratedRequestKey !== requestKey) {
    setHydratedRequestKey(requestKey);
    if (requestKey !== null && request) {
      const draft = readDialogDraft<PlanApprovalDraft>('planApproval', request.requestId, request.deadlineMs, request.dialogToken);
      const restoredMode = draft?.selectedMode;
      const selectedModeIsValid = modes.some((mode) => mode.id === restoredMode);
      setSelectedMode(selectedModeIsValid ? restoredMode! : 'default');
      setIsCollapsed(draft?.isCollapsed === true);
      setRevising(!isDevin && draft?.revising === true);
      setFeedback(typeof draft?.feedback === 'string' ? draft.feedback : '');
      setDialogHeight(null);
    }
  }

  useEffect(() => {
    const requestId = request?.requestId;
    const deadlineMs = request?.deadlineMs;
    if (!isOpen || requestId === undefined) {
      return;
    }
    writeDialogDraft('planApproval', requestId, {
      deadlineMs,
      dialogToken: request?.dialogToken,
      selectedMode, feedback, revising,
      isCollapsed,
    });
  }, [isCollapsed, isOpen, request?.requestId, request?.dialogToken, request?.deadlineMs, selectedMode, feedback, revising]);

  // Keyboard event handling
  const handleDialogKeyDown = useEffectEvent((e: KeyboardEvent) => {
    if (isCollapsed || e.isComposing || e.repeat || e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey
        || ignoresKey(e)) {
      return;
    }

    if (e.key === 'Escape') {
      if (revising) setRevising(false);
      else handleReject();
    } else if (e.key === 'Enter' && !revising && !(e.target instanceof Element && e.target.closest('button,a,[role=separator]'))) {
      e.preventDefault();
      handleApprove();
    }
  });

  useEffect(() => {
    if (isOpen && request) {
      window.addEventListener('keydown', handleDialogKeyDown);
      return () => window.removeEventListener('keydown', handleDialogKeyDown);
    }
  }, [isOpen, request]);

  if (!isOpen || !request) {
    return null;
  }

  const handleModeChange = (modeId: string) => {
    setSelectedMode(modeId);
  };

  // Render collapsed mode
  if (isCollapsed) {
    return (
      <div className="permission-dialog-overlay collapsed-mode" onPointerDown={armKeys} onFocus={armKeys}>
        <div className="plan-approval-dialog-collapsed" onClick={() => setIsCollapsed(false)}>
          <div className="collapsed-header">
            <span className="collapsed-title">
              {t('planApproval.title', '计划已准备就绪')}
            </span>
            <span className={`countdown-timer ${isTimeWarning ? 'warning' : ''}`}>
              <span className="codicon codicon-clock" />
              <span className="countdown-time">{formatCountdown(remainingSeconds)}</span>
            </span>
          </div>
          <button
            className="expand-button"
            onClick={() => setIsCollapsed(false)}
            title={t('common.expand', '展开')}
          >
            <span className="codicon codicon-chevron-up" />
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className={`permission-dialog-overlay ${isTimeWarning ? 'warning-mode' : ''}`} onPointerDown={armKeys} onFocus={armKeys}>
      <div
        ref={dialogRef}
        className="plan-approval-dialog" role="dialog" aria-label={t('planApproval.title')}
        style={dialogHeight ? { height: dialogHeight } : undefined}
      >
        {/* Resize handle at the top edge */}
        <div className="plan-approval-resize-handle" onPointerDown={handleResizeStart} onDoubleClick={() => setDialogHeight(null)} />
        {/* Timeout warning notice */}
        {isTimeWarning && (
          <div className="timeout-warning-banner">
            <span className="codicon codicon-warning" />
            <span>{t('planApproval.timeoutWarning', '请尽快做出选择，对话框将在 {{seconds}} 秒后自动关闭', { seconds: remainingSeconds })}</span>
          </div>
        )}

        {/* Header with collapse button and countdown */}
        <div className="plan-approval-dialog-header">
          <span className="codicon codicon-checklist decision-symbol" aria-hidden />
          <div className="header-left">
            <h3 className="plan-approval-dialog-title">
              {t('planApproval.title', '计划已准备就绪')}
            </h3>
            {!isDevin && <p className="plan-approval-dialog-subtitle">
              {t('planApproval.subtitle', 'Claude 已完成规划，准备执行。')}
            </p>}
          </div>
          <div className="header-right">
            {/* Countdown display */}
            <span className={`countdown-timer ${isTimeWarning ? 'warning' : ''}`}>
              <span className="codicon codicon-clock" />
              <span className="countdown-time">{formatCountdown(remainingSeconds)}</span>
            </span>
            {/* Collapse button */}
            <button
              className="collapse-button"
              onClick={() => setIsCollapsed(true)}
              title={t('common.collapse', '收起')}
            >
              <span className="codicon codicon-chevron-down" />
            </button>
          </div>
        </div>

        <div className="decision-scroll" key={revising ? 'feedback' : 'modes'}>
        {/* Plan content (markdown) */}
        {request.plan && (
          <div className="plan-approval-content">
            <MarkdownBlock content={request.plan} isStreaming={false} />
          </div>
        )}

        {/* Execution Mode Selection */}
        {revising ? <textarea className="plan-feedback" aria-label={t('planApproval.revise', '提出修改')}
          placeholder={t('planApproval.revise', '提出修改')} rows={3} value={feedback} autoFocus
          maxLength={4000} onChange={event => setFeedback(event.target.value)} /> :
        <div className="plan-approval-mode-section">
          <h4 className="mode-header">
            {t('planApproval.executionMode', '执行模式')}
          </h4>
          {!isDevin && <p className="mode-description">
            {t('planApproval.executionModeDescription', '选择 Claude 执行计划的方式：')}
          </p>}
          <div className="mode-options">
            {modes.map((mode) => (
              <button
                key={mode.id} aria-pressed={selectedMode === mode.id}
                className={`mode-option ${selectedMode === mode.id ? 'selected' : ''}`}
                onClick={() => handleModeChange(mode.id)}
              >
                <div className="mode-radio">
                  <span className={`codicon codicon-${selectedMode === mode.id ? 'circle-filled' : 'circle-outline'}`} />
                </div>
                <div className="mode-content">
                  <div className="mode-label">{t(mode.labelKey, mode.id)}</div>
                  <div className="mode-option-description">{t(mode.descriptionKey, '')}</div>
                </div>
              </button>
            ))}
          </div>
        </div>}
        </div>

        {/* Actions */}
        <div className="plan-approval-dialog-actions">
          <button className="action-button secondary" onClick={() => revising ? setRevising(false) : handleReject()}>
            {revising ? t('common.back', '返回') : t('planApproval.reject', '拒绝')}
          </button>
          {revising
            ? <button className="action-button primary" disabled={!feedback.trim()} onClick={() => handleReject(feedback.trim())}>
                {t('planApproval.sendFeedback', '提交修改意见')}
              </button>
            : <div className="action-buttons-right">
              {!isDevin && <button className="action-button secondary" onClick={() => setRevising(true)}>{t('planApproval.revise', '提出修改')}</button>}
              <button className="action-button primary" disabled={!canApprove} onClick={handleApprove}>{t('planApproval.approve', '批准并执行')}</button>
            </div>}
        </div>
      </div>
    </div>
  );
};

export default PlanApprovalDialog;
