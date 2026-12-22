import { useState, useRef, useLayoutEffect, useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import type { Skill } from '../../types/skill';
import { sendToJava } from '../../utils/bridge';
import type { ToastMessage } from '../Toast';

interface SkillToggleResult {
  success: boolean;
  enabled?: boolean;
  id?: string;
  requestId?: string;
  name?: string;
  skillPath?: string;
  error?: string;
  conflict?: boolean;
}

/**
 * Enable/disable toggle state machine for skills.
 * Tracks in-flight toggles, matches async Java-side results by requestId,
 * and times out stuck requests.
 */
export function useSkillToggle(
  currentProvider: string,
  loadSkills: () => void,
  addToast: (message: string, type?: ToastMessage['type']) => void,
  applySkillChange: (path: string, enabled: boolean) => void
) {
  const { t } = useTranslation();
  const isCodex = currentProvider === 'codex';

  // Skills currently being toggled (used to disable buttons and prevent duplicate clicks)
  const [togglingSkills, setTogglingSkills] = useState<Set<string>>(new Set());
  const pending = useRef(new Map<string, { requestId: string; skillPath?: string; timeoutId: number }>());

  useLayoutEffect(() => {
    const clear = () => {
      pending.current.forEach(({ timeoutId }) => window.clearTimeout(timeoutId));
      pending.current.clear();
    };
    const reset = () => {
      clear();
      setTogglingSkills(previous => previous.size ? new Set() : previous);
    };
    reset();
    if (isCodex) window.addEventListener('codex-skill-context-reset', reset);
    return () => {
      clear();
      window.removeEventListener('codex-skill-context-reset', reset);
    };
  }, [currentProvider, isCodex]);

  // Enable/disable Skill
  const handleToggle = useCallback((skill: Skill, e: React.MouseEvent) => {
    e.stopPropagation(); // Prevent triggering card expand
    if (pending.current.has(skill.id)) return;

    const requestId = crypto.randomUUID();
    setTogglingSkills(prev => new Set(prev).add(skill.id));
    const timeoutId = window.setTimeout(() => {
      if (pending.current.get(skill.id)?.requestId !== requestId) {
        return;
      }
      pending.current.delete(skill.id);
      setTogglingSkills(prev => {
        const next = new Set(prev);
        next.delete(skill.id);
        return next;
      });
      addToast(t('skills.operationError'), 'error');
    }, 15000);
    pending.current.set(skill.id, { requestId, timeoutId, skillPath: isCodex ? skill.skillPath : undefined });
    sendToJava('toggle_skill', {
      id: skill.id,
      requestId,
      name: skill.name,
      scope: skill.scope,
      enabled: skill.enabled,
      ...(isCodex && skill.skillPath ? { skillPath: skill.skillPath } : {}),
    });
  }, [addToast, isCodex, t]);

  // Handle enable/disable result from the Java side
  const handleToggleResult = useCallback((jsonStr: string) => {
    try {
      const result = JSON.parse(jsonStr) as SkillToggleResult;
      if (!result.id || !result.requestId) return;
      const request = pending.current.get(result.id);
      if (request?.requestId !== result.requestId || (result.skillPath && request.skillPath !== result.skillPath)) return;

      pending.current.delete(result.id);
      window.clearTimeout(request.timeoutId);
      setTogglingSkills(prev => {
        const next = new Set(prev);
        next.delete(result.id as string);
        return next;
      });

      if (result.success) {
        if (isCodex && request.skillPath && typeof result.enabled === 'boolean') {
          applySkillChange(request.skillPath, result.enabled);
        }
        addToast(result.enabled ? t('skills.enableSuccess', { name: result.name }) : t('skills.disableSuccess', { name: result.name }), 'success');
        loadSkills();
      } else {
        if (result.conflict) {
          addToast(t('skills.operationFailed', { error: result.error }), 'warning');
        } else {
          addToast(result.error || t('skills.operationError'), 'error');
        }
      }
    } catch (error) {
      console.error('[SkillsSettings] Failed to parse toggle result:', error);
    }
  }, [addToast, applySkillChange, isCodex, loadSkills, t]);

  return { togglingSkills, handleToggle, handleToggleResult };
}
