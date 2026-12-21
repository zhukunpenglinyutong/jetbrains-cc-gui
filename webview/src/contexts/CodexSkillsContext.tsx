import { createContext, useContext, useLayoutEffect, useMemo, useRef, type ReactNode, type RefObject } from 'react';
import { useCodexNativeCatalog, type CodexNativeCatalogState } from '../hooks/useCodexNativeCatalog';
import { publishNativeCodexSkills } from '../components/ChatInputBox/providers/dollarCommandProvider';

type SkillCallbacks = Pick<Window, 'skillToggleResult' | 'skillDeleteResult' | 'skillImportResult'>;
type SkillState = CodexNativeCatalogState & { settingsCallbacks: RefObject<SkillCallbacks> };
const CodexSkillsContext = createContext<SkillState | null>(null);

/** Keep the catalog and selection in sync even while Settings replaces the chat input. */
export function CodexSkillsProvider({ provider, sessionId, children }: {
  provider: string;
  sessionId: string | null;
  children: ReactNode;
}) {
  const active = provider === 'codex';
  const catalog = useCodexNativeCatalog(provider, '', active, 'skills', sessionId);
  const settingsCallbacks = useRef<SkillCallbacks>({});
  const value = useMemo(() => ({ ...catalog, settingsCallbacks }), [catalog]);
  const { applySkillChange, refresh } = catalog;

  useLayoutEffect(() => {
    const route = (key: keyof SkillCallbacks) => (json: string) => {
      const handler = settingsCallbacks.current[key];
      if (handler) return handler(json);
      // The user may already have returned to chat while the IDE was writing the change.
      if (!active) return;
      try {
        const result = JSON.parse(json);
        if (!result.success) return;
        if (result.skillPath && key === 'skillDeleteResult') applySkillChange(result.skillPath);
        if (result.skillPath && key === 'skillToggleResult' && typeof result.enabled === 'boolean') {
          applySkillChange(result.skillPath, result.enabled);
        }
        refresh();
      } catch {
        // An invalid reply does not confirm a change.
      }
    };
    window.skillToggleResult = route('skillToggleResult');
    window.skillDeleteResult = route('skillDeleteResult');
    window.skillImportResult = route('skillImportResult');
    return () => {
      window.skillToggleResult = undefined;
      window.skillDeleteResult = undefined;
      window.skillImportResult = undefined;
    };
  }, [active, applySkillChange, refresh]);

  useLayoutEffect(() => {
    if (!active) return;
    const invalidate = () => publishNativeCodexSkills([]);
    window.addEventListener('codex-skill-context-reset', invalidate);
    return () => {
      window.dispatchEvent(new Event('codex-skill-context-reset'));
      window.removeEventListener('codex-skill-context-reset', invalidate);
    };
  }, [active, sessionId]);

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
