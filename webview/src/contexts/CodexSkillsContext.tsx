import { createContext, useCallback, useContext, useLayoutEffect, useMemo, useRef, useSyncExternalStore,
  type ReactNode, type RefObject } from 'react';
import { useCodexNativeCatalog, type CodexNativeCatalogState } from '../hooks/useCodexNativeCatalog';
import { invalidateCodexSkills, publishNativeCodexSkills } from '../components/ChatInputBox/providers/dollarCommandProvider';
import { useSkillToggle } from '../components/skills/useSkillToggle';
import type { ToastMessage } from '../components/Toast';
import { getDraftIdentity, subscribeTranscript } from '../utils/sessionTransitionState';

type SkillCallbacks = Pick<Window, 'skillDeleteResult' | 'skillImportResult'> & {
  loadSkills?: () => void;
  addToast?: (message: string, type?: ToastMessage['type']) => void;
};
type SkillState = CodexNativeCatalogState & { settingsCallbacks: RefObject<SkillCallbacks> }
  & Pick<ReturnType<typeof useSkillToggle>, 'togglingSkills' | 'handleToggle'>;
const CodexSkillsContext = createContext<SkillState | null>(null);

/** Keep the catalog and selection in sync even while Settings replaces the chat input. */
export function CodexSkillsProvider({ provider, sessionId, children }: {
  provider: string;
  sessionId: string | null;
  children: ReactNode;
}) {
  const active = provider === 'codex';
  const draftIdentity = useSyncExternalStore(subscribeTranscript, getDraftIdentity);
  const catalog = useCodexNativeCatalog(provider, '', active, 'skills', sessionId, draftIdentity);
  const settingsCallbacks = useRef<SkillCallbacks>({});
  const { applySkillChange, refresh } = catalog;

  // The write may outlive a Settings panel. Keep request correlation and timeouts with the catalog.
  const reload = useCallback(() => {
    if (active) refresh();
    else settingsCallbacks.current.loadSkills?.();
  }, [active, refresh]);
  const toast = useCallback((message: string, type?: ToastMessage['type']) =>
    settingsCallbacks.current.addToast?.(message, type), []);
  const { togglingSkills, handleToggle, handleToggleResult } = useSkillToggle(provider, reload, toast, applySkillChange);
  const value = useMemo(() => ({ ...catalog, settingsCallbacks, togglingSkills, handleToggle }),
    [catalog, togglingSkills, handleToggle]);

  useLayoutEffect(() => {
    const route = (key: 'skillDeleteResult' | 'skillImportResult') => (json: string) => {
      const handler = settingsCallbacks.current[key];
      if (handler) return handler(json);
      // The user may already have returned to chat while the IDE was writing the change.
      if (!active) return;
      try {
        const result = JSON.parse(json);
        if (!result.success) return;
        if (result.skillPath && key === 'skillDeleteResult') applySkillChange(result.skillPath);
        refresh();
      } catch {
        // An invalid reply does not confirm a change.
      }
    };
    window.skillToggleResult = handleToggleResult;
    window.skillDeleteResult = route('skillDeleteResult');
    window.skillImportResult = route('skillImportResult');
    return () => {
      window.skillToggleResult = undefined;
      window.skillDeleteResult = undefined;
      window.skillImportResult = undefined;
    };
  }, [active, applySkillChange, refresh, handleToggleResult]);

  useLayoutEffect(() => {
    if (!active) return;
    window.addEventListener('codex-skill-context-reset', invalidateCodexSkills);
    return () => {
      window.dispatchEvent(new Event('codex-skill-context-reset'));
      window.removeEventListener('codex-skill-context-reset', invalidateCodexSkills);
    };
  }, [active, draftIdentity]);

  useLayoutEffect(() => {
    // A failed first read leaves the backend-scanned commands available.
    // A verified empty result, including one with file warnings, retires old commands.
    if (active && catalog.hasSkillResult) publishNativeCodexSkills(catalog.skills);
  }, [active, catalog.skills, catalog.hasSkillResult]);

  return <CodexSkillsContext.Provider value={value}>{children}</CodexSkillsContext.Provider>;
}

export function useCodexSkills() {
  const catalog = useContext(CodexSkillsContext);
  if (!catalog) throw new Error('Skills settings require CodexSkillsProvider');
  return catalog;
}
