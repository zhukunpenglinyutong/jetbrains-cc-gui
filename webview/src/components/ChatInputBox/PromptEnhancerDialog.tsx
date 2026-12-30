import { useEffect, useCallback, useLayoutEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import type { EnhanceFeedback, EnhanceUsageInfo } from './hooks/usePromptEnhancer';
import { PromptEnhancerMeta } from './PromptEnhancerMeta';
import { PromptEnhancerContent } from './PromptEnhancerContent';
import { PromptEnhancerFooter } from './PromptEnhancerFooter';
import { claimEnterPress, isEnterKey, isImeStillHoldingEnter, type EnterKeyRefs } from './utils/enterKeyGuard';

interface PromptEnhancerDialogProps {
  isOpen: boolean;
  isLoading: boolean;
  editableRef?: React.RefObject<HTMLDivElement | null>;
  enterKeyRefs: EnterKeyRefs;
  originalPrompt: string;
  enhancedPrompt: string;
  feedback?: EnhanceFeedback | null;
  usageInfo?: EnhanceUsageInfo | null;
  onUseEnhanced: () => void;
  onKeepOriginal: () => void;
  onClose: () => void;
  onOpenSettings?: () => void;
}

/**
 * PromptEnhancerDialog - Prompt enhancement dialog
 * Displays original and enhanced prompts, letting the user choose which version to use.
 * Shows which mode / CLI / model is performing the enhancement.
 */
export const PromptEnhancerDialog = ({
  isOpen,
  isLoading,
  editableRef,
  enterKeyRefs,
  originalPrompt,
  enhancedPrompt,
  feedback,
  usageInfo = null,
  onUseEnhanced,
  onKeepOriginal,
  onClose,
  onOpenSettings,
}: PromptEnhancerDialogProps) => {
  const { t } = useTranslation();
  const dialogRef = useRef<HTMLDivElement>(null);
  const canUseEnhanced = !isLoading && feedback?.kind !== 'error' && Boolean(enhancedPrompt.trim());

  // The toolbar button becomes disabled on open. Keep keyboard focus in the
  // dialog in that case, while preserving the editor's IME for Cmd+/.
  useLayoutEffect(() => {
    if (isOpen && document.activeElement !== editableRef?.current) {
      dialogRef.current?.focus({ preventScroll: true });
    }
  }, [isOpen, editableRef]);

  const handleKeyDown = useCallback((e: KeyboardEvent) => {
    if (e.defaultPrevented || (e.key !== 'Escape' && !isEnterKey(e.key, e.keyCode))) return;
    const dialog = dialogRef.current;
    if (!dialog || !(e.target instanceof Node)) return;
    if (!dialog.contains(e.target) && !editableRef?.current?.contains(e.target)) return;
    // A request sheet can hide the chat while the enhancer remains mounted.
    if (dialog.checkVisibility?.() === false) return;
    if (e.key === 'Escape') {
      e.stopPropagation();
      onClose();
    } else {
      if (e.repeat) {
        claimEnterPress(e, enterKeyRefs);
        e.stopPropagation();
        return;
      }
      if (isImeStillHoldingEnter('enter', enterKeyRefs, e.isComposing, false)) {
        // Let the IME confirm while reserving the press against JCEF beforeinput.
        enterKeyRefs.submittedOnEnterRef.current = true;
        e.stopPropagation();
        return;
      }
      // Let dialog buttons activate natively, but reserve the press from the editor.
      if (e.target instanceof Element && e.target.closest('.prompt-enhancer-dialog button')) {
        enterKeyRefs.submittedOnEnterRef.current = true;
        return;
      }
      claimEnterPress(e, enterKeyRefs);
      e.stopPropagation();
      if (canUseEnhanced) onUseEnhanced();
    }
  }, [onClose, onUseEnhanced, canUseEnhanced, enterKeyRefs, editableRef]);

  useEffect(() => {
    if (isOpen) {
      window.addEventListener('keydown', handleKeyDown, true);
      return () => window.removeEventListener('keydown', handleKeyDown, true);
    }
  }, [isOpen, handleKeyDown]);

  if (!isOpen) {
    return null;
  }

  // Close on overlay click
  const handleOverlayClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (e.target === e.currentTarget) {
      onClose();
    }
  };

  return (
    <div className="prompt-enhancer-overlay" onClick={handleOverlayClick}>
      <div className="prompt-enhancer-dialog" ref={dialogRef} tabIndex={-1} onClick={(e) => e.stopPropagation()}>
        {/* Header */}
        <div className="prompt-enhancer-header">
          <div className="prompt-enhancer-title">
            <span className="codicon codicon-sparkle" />
            <h3>{t('promptEnhancer.title')}</h3>
          </div>
          <button className="prompt-enhancer-close" onClick={onClose} type="button" aria-label={t('common.close', { defaultValue: 'Close' })}>
            <span className="codicon codicon-close" />
          </button>
        </div>

        {/* Usage meta: mode / CLI / model + settings shortcut */}
        <PromptEnhancerMeta usageInfo={usageInfo} onOpenSettings={onOpenSettings} />

        {/* Content area */}
        <PromptEnhancerContent
          isLoading={isLoading}
          originalPrompt={originalPrompt}
          enhancedPrompt={enhancedPrompt}
          feedback={feedback}
        />

        {/* Footer buttons */}
        <PromptEnhancerFooter
          isLoading={isLoading}
          canUseEnhanced={canUseEnhanced}
          isPartial={feedback?.kind === 'warning'}
          onKeepOriginal={onKeepOriginal}
          onUseEnhanced={onUseEnhanced}
        />
      </div>
    </div>
  );
};

export default PromptEnhancerDialog;
