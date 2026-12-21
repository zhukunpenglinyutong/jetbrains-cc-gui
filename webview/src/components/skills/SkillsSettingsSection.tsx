import { useState, useEffect, useRef, useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import type { Skill, SkillsConfig, SkillScope, SkillFilter, SkillEnabledFilter } from '../../types/skill';
import { sendBridgeEvent, sendToJava } from '../../utils/bridge';
import { SkillHelpDialog } from './SkillHelpDialog';
import { SkillConfirmDialog } from './SkillConfirmDialog';
import { SkillToolbar } from './SkillToolbar';
import { SkillList } from './SkillList';
import { useSkillToggle } from './useSkillToggle';
import { useFilteredSkills } from './useFilteredSkills';
import { ToastContainer, type ToastMessage } from '../Toast';
import { useCodexSkills } from '../../contexts/CodexSkillsContext';
import { projectNativeSkills } from './nativeSkillCatalog';

interface SkillsSettingsSectionProps {
  currentProvider?: string;
}

/**
 * Skills settings component
 * Manages Claude/Codex Skills
 * Claude: global/local scopes, file-move enable/disable
 * Codex: user/repo scopes, config.toml enable/disable
 */
export function SkillsSettingsSection({ currentProvider = 'claude' }: SkillsSettingsSectionProps) {
  const { t } = useTranslation();
  // Skills data
  const [skills, setSkills] = useState<SkillsConfig>({ global: {}, local: {}, user: {}, repo: {} });
  const [loading, setLoading] = useState(true);
  const [expandedSkills, setExpandedSkills] = useState<Set<string>>(new Set());

  // UI state
  const [showDropdown, setShowDropdown] = useState(false);
  const [currentFilter, setCurrentFilter] = useState<SkillFilter>('all');
  const [enabledFilter, setEnabledFilter] = useState<SkillEnabledFilter>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const dropdownRef = useRef<HTMLDivElement>(null);

  // Dialog state
  const [showHelpDialog, setShowHelpDialog] = useState(false);
  const [showConfirmDialog, setShowConfirmDialog] = useState(false);
  const [deletingSkill, setDeletingSkill] = useState<Skill | null>(null);

  // Toast state
  const [toasts, setToasts] = useState<ToastMessage[]>([]);

  // Toast helper functions
  const addToast = useCallback((message: string, type: ToastMessage['type'] = 'info') => {
    const id = `toast-${Date.now()}-${Math.random()}`;
    setToasts((prev) => [...prev, { id, message, type }]);
  }, []);

  const dismissToast = (id: string) => {
    setToasts((prev) => prev.filter((toast) => toast.id !== id));
  };

  const isCodex = currentProvider === 'codex';
  const nativeCatalog = useCodexSkills();

  const translate = useRef(t);
  translate.current = t;
  const pending = useRef<string | null>(null);
  const refreshRequested = useRef<string | undefined>(undefined);
  const lastFeedback = useRef(nativeCatalog.hasPendingRequests() ? undefined : nativeCatalog.skillRequestId);
  const timeout = useRef<number | undefined>(undefined);
  const finish = useCallback((ok: boolean) => {
    window.clearTimeout(timeout.current);
    setLoading(false);
    if (!ok) addToast(translate.current('toast.operationFailed'), 'error');
    else if (refreshRequested.current && refreshRequested.current === pending.current) addToast(translate.current('skills.refreshed'), 'success');
    refreshRequested.current = undefined;
    pending.current = null;
  }, [addToast]);

  const loadSkills = useCallback((manual = false) => {
    refreshRequested.current = undefined;
    if (isCodex) {
      const requestId = nativeCatalog.refresh();
      if (manual) refreshRequested.current = requestId;
      return;
    }
    setLoading(true);
    window.clearTimeout(timeout.current);
    const requestId = crypto.randomUUID();
    pending.current = requestId;
    if (manual) refreshRequested.current = requestId;
    timeout.current = window.setTimeout(() => finish(false), 15000);
    if (!sendBridgeEvent('get_all_skills', JSON.stringify({ requestId }))) finish(false);
  }, [isCodex, nativeCatalog.refresh, finish]);

  useEffect(() => {
    if (!isCodex) return;
    setSkills(projectNativeSkills(nativeCatalog.skills));
    setLoading(nativeCatalog.loading);
    const requestId = nativeCatalog.skillRequestId;
    if (nativeCatalog.loading || !requestId || requestId === lastFeedback.current) return;
    lastFeedback.current = requestId;
    if (nativeCatalog.error) addToast(nativeCatalog.error, 'error');
    else if (refreshRequested.current === requestId) addToast(translate.current('skills.refreshed'), 'success');
    refreshRequested.current = undefined;
  }, [isCodex, nativeCatalog.skills, nativeCatalog.loading, nativeCatalog.error, nativeCatalog.skillRequestId, addToast]);

  // Keep the fallback consistent with confirmed changes even if the next fetch fails.
  const { togglingSkills, handleToggle, handleToggleResult } = useSkillToggle(
    currentProvider, loadSkills, addToast, nativeCatalog.applySkillChange,
  );

  // Filtered/sorted skill lists and tab counts
  const {
    filteredSkills,
    totalCount,
    primaryCount,
    secondaryCount,
    enabledCount,
    disabledCount,
  } = useFilteredSkills(skills, isCodex, currentFilter, enabledFilter, searchQuery);

  useEffect(() => {
    setCurrentFilter('all');
    setToasts([]);
    if (!isCodex) setSkills({ global: {}, local: {}, user: {}, repo: {} });
  }, [currentProvider, isCodex]);

  // Initialization
  useEffect(() => {
    // Register callback: Java side returns Skills list
    window.updateSkills = (jsonStr: string) => {
      if (isCodex) return;
      try {
        const data: SkillsConfig & { requestId?: string; ok?: boolean } = JSON.parse(jsonStr);
        if (!pending.current || data.requestId !== pending.current) return;
        if (data.ok === false || !data.global || !data.local) {
          finish(false);
          return;
        }
        setSkills(data);
        finish(true);
      } catch {
        // An unparseable reply cannot be correlated. The active request still has its timeout.
      }
    };

    // Register callback: import result
    const callbacks = nativeCatalog.settingsCallbacks.current;
    callbacks.skillImportResult = (jsonStr: string) => {
      try {
        const result = JSON.parse(jsonStr);
        if (result.success) {
          const count = result.count || 0;
          const total = result.total || 0;
          if (result.errors && result.errors.length > 0) {
            addToast(t('skills.importPartialSuccess', { count, total }), 'warning');
          } else if (count === 1) {
            addToast(t('skills.importSuccessOne'), 'success');
          } else if (count > 1) {
            addToast(t('skills.importSuccess', { count }), 'success');
          }
          // Reload
          loadSkills();
        } else {
          addToast(result.error || t('skills.importFailed'), 'error');
        }
      } catch (error) {
        console.error('[SkillsSettings] Failed to parse import result:', error);
      }
    };

    // Register callback: delete result
    callbacks.skillDeleteResult = (jsonStr: string) => {
      try {
        const result = JSON.parse(jsonStr);
        if (result.success) {
          if (isCodex && result.skillPath) nativeCatalog.applySkillChange(result.skillPath);
          addToast(t('skills.deleteSuccess'), 'success');
          loadSkills();
        } else {
          addToast(result.error || t('skills.deleteFailed'), 'error');
        }
      } catch (error) {
        console.error('[SkillsSettings] Failed to parse delete result:', error);
      }
    };

    // Register callback: enable/disable result
    callbacks.skillToggleResult = handleToggleResult;

    // Load Skills
    if (!isCodex || (nativeCatalog.skillRequestId && !nativeCatalog.hasPendingRequests())) loadSkills();

    // Close dropdown when clicking outside
    const handleClickOutside = (event: MouseEvent) => {
      if (dropdownRef.current && !dropdownRef.current.contains(event.target as Node)) {
        setShowDropdown(false);
      }
    };
    document.addEventListener('click', handleClickOutside);

    return () => {
      window.clearTimeout(timeout.current);
      pending.current = null;
      refreshRequested.current = undefined;
      window.updateSkills = undefined;
      callbacks.skillImportResult = undefined;
      callbacks.skillDeleteResult = undefined;
      callbacks.skillToggleResult = undefined;
      document.removeEventListener('click', handleClickOutside);
    };
  }, [isCodex, loadSkills, addToast, handleToggleResult, nativeCatalog.applySkillChange, nativeCatalog.settingsCallbacks]);

  // Toggle expand state (accordion behavior)
  const toggleExpand = (skillId: string) => {
    const newExpanded = new Set<string>();
    if (!expandedSkills.has(skillId)) {
      newExpanded.add(skillId);
    }
    setExpandedSkills(newExpanded);
  };

  // Refresh
  const handleRefresh = () => {
    loadSkills(true);
  };

  // Import Skill
  const handleImport = (scope: SkillScope) => {
    setShowDropdown(false);
    sendToJava('import_skill', { scope });
  };

  // Get the primary/secondary scope values based on provider
  const primaryScope: SkillScope = isCodex ? 'user' : 'global';
  const secondaryScope: SkillScope = isCodex ? 'repo' : 'local';

  // Open in editor
  const handleOpen = (skill: Skill) => {
    sendToJava('open_skill', { path: skill.path });
  };

  // Delete Skill
  const handleDelete = (skill: Skill) => {
    setDeletingSkill(skill);
    setShowConfirmDialog(true);
  };

  // Confirm deletion
  const confirmDelete = () => {
    if (deletingSkill) {
      sendToJava('delete_skill', {
        name: deletingSkill.name,
        scope: deletingSkill.scope,
        enabled: deletingSkill.enabled,
        ...(isCodex && deletingSkill.skillPath ? { skillPath: deletingSkill.skillPath } : {}),
      });
      setExpandedSkills((prev) => {
        const newSet = new Set(prev);
        newSet.delete(deletingSkill.id);
        return newSet;
      });
    }
    setShowConfirmDialog(false);
    setDeletingSkill(null);
  };

  // Cancel deletion
  const cancelDelete = () => {
    setShowConfirmDialog(false);
    setDeletingSkill(null);
  };

  return (
    <div className="skills-settings-section">
      <div className="skills-page-header">
        <h3>{t('settings.skills')}</h3>
        <p>{t('settings.skillsDesc')}</p>
      </div>
      {/* Toolbar */}
      <SkillToolbar
        isCodex={isCodex}
        currentFilter={currentFilter}
        enabledFilter={enabledFilter}
        totalCount={totalCount}
        primaryCount={primaryCount}
        secondaryCount={secondaryCount}
        enabledCount={enabledCount}
        disabledCount={disabledCount}
        searchQuery={searchQuery}
        loading={loading}
        showDropdown={showDropdown}
        dropdownRef={dropdownRef}
        primaryScope={primaryScope}
        secondaryScope={secondaryScope}
        onFilterChange={setCurrentFilter}
        onEnabledFilterChange={setEnabledFilter}
        onSearchChange={setSearchQuery}
        onShowHelp={() => setShowHelpDialog(true)}
        onToggleDropdown={() => setShowDropdown(!showDropdown)}
        onImport={handleImport}
        onRefresh={handleRefresh}
      />

      {/* Skills list */}
      <SkillList
        skills={filteredSkills}
        loading={loading}
        expandedSkills={expandedSkills}
        togglingSkills={togglingSkills}
        onToggleExpand={toggleExpand}
        onToggle={handleToggle}
        onOpen={handleOpen}
        onDelete={handleDelete}
      />
      {isCodex && nativeCatalog.error && <div role="alert">{nativeCatalog.error}</div>}

      {/* Dialogs */}
      {showHelpDialog && (
        <SkillHelpDialog onClose={() => setShowHelpDialog(false)} currentProvider={currentProvider} />
      )}

      {showConfirmDialog && deletingSkill && (
        <SkillConfirmDialog
          title={t('skills.deleteTitle')}
          message={t('skills.deleteMessage', {
            scope: isCodex
              ? ((deletingSkill.scope === 'user') ? t('skills.deleteMessageUser') : t('skills.deleteMessageRepo'))
              : ((deletingSkill.scope === 'global') ? t('skills.deleteMessageGlobal') : t('skills.deleteMessageLocal')),
            name: deletingSkill.name
          })}
          confirmText={t('common.delete')}
          cancelText={t('common.cancel')}
          onConfirm={confirmDelete}
          onCancel={cancelDelete}
        />
      )}

      {/* Toast notifications */}
      <ToastContainer messages={toasts} onDismiss={dismissToast} />
    </div>
  );
}
