import type { CommandItem, DropdownItemData } from '../types';
import { selectedNativeSkills, selectedCodexSkillInputs } from './codexSkillSelection';
export { selectedCodexSkillInputs } from './codexSkillSelection';
import { debugLog, debugWarn } from '../../../utils/debug.js';
import { sendBridgeEvent } from '../../../utils/bridge';
import i18n from '../../../i18n/config';

// ============================================================================
// State Management
// ============================================================================

interface DollarCommandItem {
  name: string;
  description?: string;
  type?: string;
  source?: string;
}

function isDollarCommandItem(value: unknown): value is DollarCommandItem {
  if (typeof value !== 'object' || value === null) return false;
  const name = (value as { name?: unknown }).name;
  return typeof name === 'string' && name.length > 0 && name.length <= 128;
}

type LoadingState = 'idle' | 'loading' | 'success' | 'failed';

let cachedCommands: CommandItem[] = [];
let loadingState: LoadingState = 'idle';
let callbackRegistered = false;
let nativeCatalogActive = false;
let pendingScanId: string | undefined;
let allowLegacyScan = true;
let pendingWaiters: Array<() => void> = [];
// Match slash-command wait: Codex skill scan is local but can hitch on large trees,
// and the merged picker would otherwise return commands while skills are still in flight.
const LOADING_TIMEOUT = 30000;

function notifyDollarWaiters(): void {
  const waiters = pendingWaiters;
  pendingWaiters = [];
  waiters.forEach(resolve => resolve());
}

// ============================================================================
// Core Functions
// ============================================================================

/** Retire old paths without treating an invalidated catalog as a verified empty result. */
export function invalidateCodexSkills() {
  cachedCommands = [];
  loadingState = 'idle';
  nativeCatalogActive = false;
  pendingScanId = undefined;
  allowLegacyScan = false;
  selectedNativeSkills.clear();
  notifyDollarWaiters();
}

/** Register a fresh page, where older IDEs may still deliver an unnumbered initial scan. */
export function resetDollarCommandsState() {
  invalidateCodexSkills();
  allowLegacyScan = true;
  callbackRegistered = false;
  // Clear the window callback to prevent handler chain growth on repeated provider switches
  if (typeof window !== 'undefined') {
    delete window.updateDollarCommands;
  }
  debugLog('[DollarCommand] State reset');
}

/**
 * Register window.updateDollarCommands callback to receive $ commands from backend.
 */
export function setupDollarCommandsCallback() {
  if (typeof window === 'undefined') return;
  if (callbackRegistered && window.updateDollarCommands) return;

  if (!nativeCatalogActive) loadingState = 'loading';

  const handler = (json: string) => {
    if (nativeCatalogActive) return;
    debugLog('[DollarCommand] Received data from backend, length=' + (typeof json === 'string' ? json.length : 0));
    try {
      if (typeof json !== 'string') {
        throw new Error('Dollar commands payload must be a string');
      }
      const payload = JSON.parse(json);
      if (Array.isArray(payload)) {
        if (!allowLegacyScan) return;
      } else {
        if (!pendingScanId || payload?.requestId !== pendingScanId) return;
        allowLegacyScan = false;
      }
      pendingScanId = undefined;
      const parsed: unknown = Array.isArray(payload) ? payload : payload.commands;
      if (!Array.isArray(parsed)) {
        debugWarn('[DollarCommand] Invalid payload (not array)');
        loadingState = 'failed';
        notifyDollarWaiters();
        return;
      }

      cachedCommands = parsed.flatMap(item => {
        if (!isDollarCommandItem(item)) {
          return [];
        }
        return [{
          id: item.name.replace(/^\$/, ''),
          label: item.name.startsWith('$') ? item.name : `$${item.name}`,
          description: typeof item.description === 'string'
            ? item.description.substring(0, 1024)
            : '',
          category: 'skill',
          contentType: (typeof item.type === 'string' && item.type.toLowerCase() === 'command')
            || (typeof item.source === 'string' && item.source.toLowerCase() === 'codex-command')
            ? 'command'
            : 'skill',
        }];
      });

      loadingState = 'success';
      notifyDollarWaiters();
      debugLog('[DollarCommand] Loaded ' + cachedCommands.length + ' commands');
    } catch (error) {
      loadingState = 'failed';
      notifyDollarWaiters();
      debugWarn('[DollarCommand] Failed to parse commands: ' + error);
    }
  };

  // Preserve original handler for chaining (e.g., main.tsx placeholder)
  const originalHandler = window.updateDollarCommands;

  window.updateDollarCommands = (json: string) => {
    handler(json);
    originalHandler?.(json);
  };
  callbackRegistered = true;
  debugLog('[DollarCommand] Callback registered');

  // Process pending data if backend sent before callback was registered
  if (window.__pendingDollarCommands) {
    debugLog('[DollarCommand] Processing pending commands');
    const pending = window.__pendingDollarCommands;
    window.__pendingDollarCommands = undefined;
    handler(pending);
  }
}

function waitForDollarCommands(signal: AbortSignal, timeoutMs: number): Promise<void> {
  if (loadingState === 'success' || loadingState === 'failed') {
    return Promise.resolve();
  }

  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }

    const cleanup = () => {
      pendingWaiters = pendingWaiters.filter(item => item !== settle);
      clearTimeout(timeoutId);
      signal.removeEventListener('abort', onAbort);
    };

    const onAbort = () => {
      cleanup();
      reject(new DOMException('Aborted', 'AbortError'));
    };

    const timeoutId = window.setTimeout(() => {
      cleanup();
      // Fail fast on later queries instead of re-waiting the full timeout each
      // keystroke when the backend never pushes the dollar payload. A late
      // payload still recovers through the registered handler.
      if (loadingState !== 'success' && loadingState !== 'failed') {
        loadingState = 'failed';
        debugWarn('[DollarCommand] Loading timeout');
        notifyDollarWaiters();
      }
      resolve();
    }, timeoutMs);

    const settle = () => {
      cleanup();
      resolve();
    };

    signal.addEventListener('abort', onAbort, { once: true });
    pendingWaiters.push(settle);
    if (loadingState === 'success' || loadingState === 'failed') {
      settle();
    }
  });
}

/**
 * Dollar command provider for $ autocomplete.
 * Filters cached commands by query string.
 */
export async function dollarCommandProvider(
  query: string,
  signal: AbortSignal,
  scanCodexSkills = false,
): Promise<CommandItem[]> {
  if (signal.aborted) {
    throw new DOMException('Aborted', 'AbortError');
  }

  setupDollarCommandsCallback();

  if (loadingState !== 'success' && loadingState !== 'failed') {
    // Only scan on demand while the native catalog is unavailable, once per workspace.
    if (scanCodexSkills && !pendingScanId) {
      pendingScanId = crypto.randomUUID();
      if (!sendBridgeEvent('codex_scan_skills', JSON.stringify({ requestId: pendingScanId }))) {
        pendingScanId = undefined;
      }
    }
    await waitForDollarCommands(signal, LOADING_TIMEOUT);
  }

  if (loadingState === 'success') {
    if (!query) return cachedCommands;

    const lowerQuery = query.toLowerCase();
    return cachedCommands.filter(
      cmd =>
        cmd.label.toLowerCase().includes(lowerQuery) ||
        cmd.description?.toLowerCase().includes(lowerQuery)
    );
  }

  if (loadingState === 'failed') {
    return [{
      id: '__error__',
      label: i18n.t('chat.loadingFailed'),
      description: i18n.t('chat.pleaseCloseAndReopen'),
      category: 'system',
    }];
  }

  // loading or idle
  return [{
    id: '__loading__',
    label: i18n.t('chat.loadingSlashCommands'),
    description: i18n.t('chat.pleaseWait'),
    category: 'system',
  }];
}

/**
 * Convert a $ command CommandItem to a DropdownItemData.
 */
export function dollarCommandToDropdownItem(cmd: CommandItem): DropdownItemData {
  return {
    id: cmd.id,
    label: cmd.label,
    description: cmd.description,
    icon: 'codicon-symbol-event',
    type: 'command',
    data: { command: cmd },
  };
}

export default dollarCommandProvider;

/** Replaces file-scan candidates with the effective native skill inventory. */
export function publishNativeCodexSkills(skills: Record<string, unknown>[]): void {
  nativeCatalogActive = true;
  pendingScanId = undefined;
  cachedCommands = skills.flatMap((skill) => {
    if (typeof skill.name !== 'string' || typeof skill.path !== 'string'
      || skill.enabled === false) return [];
    return [{ id: `${skill.name}:${skill.path}`, label: `$${skill.name}`,
      description: typeof skill.description === 'string' ? skill.description : '',
      contentType: 'skill' as const, category: 'skill', nativeSkillPath: skill.path }];
  });
  for (const [name, selected] of selectedNativeSkills) {
    if (!skills.some((skill) => skill.name === name && skill.path === selected.path
      && skill.enabled !== false)) selectedNativeSkills.delete(name);
  }
  loadingState = 'success';
  notifyDollarWaiters();
}

/** Remembers the chosen path when several native skills share a display name. */
export function rememberNativeCodexSkill(command: CommandItem): boolean {
  if (!command.nativeSkillPath) return true;
  if (!cachedCommands.some(item => item.nativeSkillPath === command.nativeSkillPath && item.label === command.label)) {
    return false;
  }
  const name = command.label.replace(/^\$/, '');
  selectedNativeSkills.set(name, { name, path: command.nativeSkillPath });
  return true;
}

/** Never replace an active draft's same-name choice or revive a stale catalog entry. */
export function restoreQueuedCodexSkills(skills: { name: string; path: string }[], draft: string): boolean {
  const current = selectedCodexSkillInputs(draft);
  if (skills.some(({ name, path }) =>
    current.some(skill => skill.name === name && skill.path !== path)
    || !cachedCommands.some(item => item.nativeSkillPath === path && item.label === '$' + name))) {
    return false;
  }
  for (const skill of skills) selectedNativeSkills.set(skill.name, skill);
  return true;
}
