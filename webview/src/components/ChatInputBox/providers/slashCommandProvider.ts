import type { CommandItem, DropdownItemData } from '../types';
import { sendBridgeEvent } from '../../../utils/bridge';
import i18n from '../../../i18n/config';
import { debugError, debugLog, debugWarn } from '../../../utils/debug.js';

/**
 * Claude SDK commands that cannot work inside the plugin and are filtered out
 */
const HIDDEN_COMMANDS = new Set([
  '/cost',
  '/pr-comments',
  '/release-notes',
  '/security-review',
  '/todo',
  '/doctor',
]);

/**
 * Local new session commands (/clear, /new, /reset are aliases for the same command)
 * These commands are handled directly on the frontend, no need to send to SDK
 */
const NEW_SESSION_COMMAND_ALIASES = new Set(['/clear', '/new', '/reset']);

function getLocalNewSessionCommands(): CommandItem[] {
  return [{
    id: 'clear',
    label: '/clear',
    description: i18n.t('chat.clearCommandDescription'),
    category: 'system',
    contentType: 'command',
  }];
}

function getLocalSideQuestionCommand(): CommandItem {
  return {
    id: 'btw',
    label: '/btw',
    description: i18n.t('chat.sideQuestionCommandDescription', {
      defaultValue: 'Ask a side question without adding it to the conversation',
    }),
    category: 'system',
    contentType: 'command',
  };
}

// ============================================================================
// State Management
// ============================================================================

type LoadingState = 'idle' | 'loading' | 'success' | 'failed';

let cachedSdkCommands: CommandItem[] = [];
let loadingState: LoadingState = 'idle';
let lastRefreshTime = 0;
let callbackRegistered = false;
let retryCount = 0;
let pendingWaiters: Array<{ resolve: () => void; reject: (error: unknown) => void }> = [];
const MIN_REFRESH_INTERVAL = 2000;
const LOADING_TIMEOUT = 30000; // Increased to 30s to handle slow initial load for some Windows users
const MAX_RETRY_COUNT = 3;

// ============================================================================
// Core Functions
// ============================================================================

export function hasNativeSideQuestionCommand(): boolean {
  return loadingState === 'success' && cachedSdkCommands.some(command => command.label.toLowerCase() === '/btw');
}

export function resetSlashCommandsState() {
  cachedSdkCommands = [];
  loadingState = 'idle';
  lastRefreshTime = 0;
  retryCount = 0;
  pendingWaiters.forEach(w => w.reject(new Error('Slash commands state reset')));
  pendingWaiters = [];
  debugLog('[SlashCommand] State reset');
}

interface SDKSlashCommand {
  name: string;
  description?: string;
  source?: string;
  type?: string;
}

function isSDKSlashCommand(value: unknown): value is SDKSlashCommand {
  if (typeof value !== 'object' || value === null) return false;
  const name = (value as { name?: unknown }).name;
  return typeof name === 'string' && name.length > 0 && name.length <= 128;
}

function getContentType(command: Pick<SDKSlashCommand, 'name' | 'source' | 'type'>): 'command' | 'skill' {
  const type = typeof command.type === 'string' ? command.type.toLowerCase() : '';
  const source = typeof command.source === 'string' ? command.source.toLowerCase() : '';
  if (type === 'skill' || source === 'codex-skill') {
    return 'skill';
  }
  return command.name.startsWith('$') ? 'skill' : 'command';
}

export function setupSlashCommandsCallback() {
  if (typeof window === 'undefined') return;
  if (callbackRegistered && window.updateSlashCommands) return;

  const handler = (json: string) => {
    debugLog('[SlashCommand] Received data from backend, length=' + (typeof json === 'string' ? json.length : 0));

    try {
      if (typeof json !== 'string') {
        throw new Error('Slash commands payload must be a string');
      }
      const parsed: unknown = JSON.parse(json);
      let commands: CommandItem[] = [];

      if (Array.isArray(parsed)) {
        commands = parsed.flatMap(item => {
          if (isSDKSlashCommand(item)) {
            return [{
              id: item.name.replace(/^\//, ''),
              label: item.name.startsWith('/') ? item.name : `/${item.name}`,
              description: formatCommandDescription(
                typeof item.description === 'string' ? item.description : '',
                typeof item.source === 'string' ? item.source : undefined
              ),
              category: getCategoryFromCommand(item.name),
              contentType: getContentType(item),
            }];
          }

          if (typeof item === 'string' && item.length > 0) {
            return [{
              id: item.replace(/^\//, ''),
              label: item.startsWith('/') ? item : `/${item}`,
              description: '',
              category: getCategoryFromCommand(item),
              contentType: 'command' as const,
            }];
          }

          return [];
        });

        cachedSdkCommands = commands;
        loadingState = 'success';
        retryCount = 0;
        pendingWaiters.forEach(w => w.resolve());
        pendingWaiters = [];
        debugLog('[SlashCommand] Successfully loaded ' + commands.length + ' commands');
      } else {
        loadingState = 'failed';
        const error = new Error('Slash commands payload is not an array');
        pendingWaiters.forEach(w => w.reject(error));
        pendingWaiters = [];
        debugWarn('[SlashCommand] Invalid commands payload');
      }
    } catch (error) {
      loadingState = 'failed';
      pendingWaiters.forEach(w => w.reject(error));
      pendingWaiters = [];
      debugError('[SlashCommand] Failed to parse commands:', error);
    }
  };

  const originalHandler = window.updateSlashCommands;

  window.updateSlashCommands = (json: string) => {
    handler(json);
    originalHandler?.(json);
  };
  callbackRegistered = true;
  debugLog('[SlashCommand] Callback registered');

  if (window.__pendingSlashCommands) {
    debugLog('[SlashCommand] Processing pending commands');
    const pending = window.__pendingSlashCommands;
    window.__pendingSlashCommands = undefined;
    handler(pending);
  }
}

function waitForSlashCommands(signal: AbortSignal, timeoutMs: number): Promise<void> {
  if (loadingState === 'success') return Promise.resolve();

  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }

    const waiter = { resolve: () => {}, reject: (_error: unknown) => {} } as {
      resolve: () => void;
      reject: (error: unknown) => void;
    };

    const cleanup = () => {
      pendingWaiters = pendingWaiters.filter(w => w !== waiter);
      clearTimeout(timeoutId);
      signal.removeEventListener('abort', onAbort);
    };

    const onAbort = () => {
      cleanup();
      reject(new DOMException('Aborted', 'AbortError'));
    };

    const timeoutId = window.setTimeout(() => {
      cleanup();
      reject(new Error('Slash commands loading timeout'));
    }, timeoutMs);

    signal.addEventListener('abort', onAbort, { once: true });

    waiter.resolve = () => {
      cleanup();
      resolve();
    };
    waiter.reject = (error: unknown) => {
      cleanup();
      reject(error);
    };

    pendingWaiters.push(waiter);
    if (loadingState === 'success') {
      waiter.resolve();
    } else if (loadingState === 'failed') {
      waiter.reject(new Error('Slash commands loading failed'));
    }
  });
}

function requestRefresh(): boolean {
  const now = Date.now();

  if (now - lastRefreshTime < MIN_REFRESH_INTERVAL) {
    debugLog('[SlashCommand] Skipping refresh (too soon)');
    return false;
  }

  if (retryCount >= MAX_RETRY_COUNT) {
    debugWarn('[SlashCommand] Max retry count reached');
    loadingState = 'failed';
    return false;
  }

  const attempt = retryCount + 1;
  const sent = sendBridgeEvent('refresh_slash_commands');
  if (!sent) {
    debugLog('[SlashCommand] Bridge not available yet, refresh not sent');
    return false;
  }

  lastRefreshTime = now;
  loadingState = 'loading';
  retryCount = attempt;

  debugLog('[SlashCommand] Requesting refresh from backend (attempt ' + retryCount + '/' + MAX_RETRY_COUNT + ')');
  return true;
}

function isHiddenCommand(name: string, hidden: ReadonlySet<string>): boolean {
  const normalized = name.startsWith('/') ? name : `/${name}`;
  if (hidden.has(normalized)) return true;
  // Hide SDK-returned /clear (use local version instead)
  if (NEW_SESSION_COMMAND_ALIASES.has(normalized)) return true;
  const baseName = normalized.split(' ')[0];
  return hidden.has(baseName) || NEW_SESSION_COMMAND_ALIASES.has(baseName);
}

function getCategoryFromCommand(name: string): string {
  const lowerName = name.toLowerCase();
  if (lowerName.includes('workflow')) return 'workflow';
  if (lowerName.includes('memory') || lowerName.includes('skill')) return 'memory';
  if (lowerName.includes('task')) return 'task';
  if (lowerName.includes('speckit')) return 'speckit';
  if (lowerName.includes('cli')) return 'cli';
  return 'user';
}

function formatCommandDescription(description: string, source?: string): string {
  if (!source) return description;
  const suffix = `[${source}]`;
  if (!description) return suffix;
  return `${description} ${suffix}`;
}

function filterCommands(
  commands: CommandItem[],
  query: string,
  hidden: ReadonlySet<string>,
  includeSideQuestion = true,
): CommandItem[] {
  // The plugin provides its own /btw entry; never duplicate the SDK's one.
  const visibleCommands = commands.filter(cmd =>
    !isHiddenCommand(cmd.label, hidden) && (!includeSideQuestion || cmd.label !== '/btw'));
  const localCommands = includeSideQuestion
    ? [...getLocalNewSessionCommands(), getLocalSideQuestionCommand()]
    : getLocalNewSessionCommands();
  const merged = [...localCommands, ...visibleCommands];

  if (!query) return merged;

  const lowerQuery = query.toLowerCase();
  return merged.filter(cmd =>
    cmd.label.toLowerCase().includes(lowerQuery) ||
    cmd.description?.toLowerCase().includes(lowerQuery) ||
    cmd.id.toLowerCase().includes(lowerQuery)
  );
}

export async function slashCommandProvider(
  query: string,
  signal: AbortSignal,
  hidden: ReadonlySet<string> = HIDDEN_COMMANDS,
  includeSideQuestion = true,
): Promise<CommandItem[]> {
  if (signal.aborted) {
    throw new DOMException('Aborted', 'AbortError');
  }

  setupSlashCommandsCallback();

  const now = Date.now();

  if (loadingState === 'idle' || loadingState === 'failed') {
    requestRefresh();
  } else if (loadingState === 'loading' && now - lastRefreshTime > LOADING_TIMEOUT) {
    debugWarn('[SlashCommand] Loading timeout');
    loadingState = 'failed';
    requestRefresh();
  }

  if (loadingState !== 'success') {
    await waitForSlashCommands(signal, LOADING_TIMEOUT).catch(() => {});
  }

  if (loadingState === 'success') {
    return filterCommands(cachedSdkCommands, query, hidden, includeSideQuestion);
  }

  if (retryCount >= MAX_RETRY_COUNT) {
    return [{
      id: '__error__',
      label: i18n.t('chat.loadingFailed'),
      description: i18n.t('chat.pleaseCloseAndReopen'),
      category: 'system',
    }];
  }

  return [{
    id: '__loading__',
    label: i18n.t('chat.loadingSlashCommands'),
    description: retryCount > 0 ? i18n.t('chat.retrying', { count: retryCount, max: MAX_RETRY_COUNT }) : i18n.t('chat.pleaseWait'),
    category: 'system',
  }];
}

const NO_HIDDEN_COMMANDS: ReadonlySet<string> = new Set();

/**
 * Slash commands for the OMP provider. OMP's catalog only lists commands that
 * run over its RPC mode (its `/todo` among them), so the Claude-oriented hidden
 * list does not apply. The session-reset aliases stay local as for everyone.
 */
export function ompCommandProvider(query: string, signal: AbortSignal): Promise<CommandItem[]> {
  return slashCommandProvider(query, signal, NO_HIDDEN_COMMANDS, false);
}

export function commandToDropdownItem(command: CommandItem): DropdownItemData {
  return {
    id: command.id,
    label: command.label,
    description: command.description,
    icon: 'codicon-terminal',
    type: 'command',
    data: { command },
  };
}

export function forceRefreshSlashCommands(): void {
  debugLog('[SlashCommand] Force refresh requested');
  loadingState = 'idle';
  lastRefreshTime = 0;
  retryCount = 0;
  pendingWaiters.forEach(w => w.reject(new Error('Slash commands refresh requested')));
  pendingWaiters = [];
  requestRefresh();
}

/**
 * Preload slash commands during app initialization
 * Load command data before user types "/" to improve perceived performance
 *
 * Safety guarantees:
 * - Skips if already loading or loaded (checks loadingState)
 * - requestRefresh() has MIN_REFRESH_INTERVAL deduplication protection
 * - Shares state with slashCommandProvider, subsequent calls hit cache directly
 */
export function preloadSlashCommands(): void {
  // Only preload in idle state, don't interfere with in-progress or completed loads
  if (loadingState !== 'idle') {
    debugLog('[SlashCommand] Preload skipped (state=' + loadingState + ')');
    return;
  }

  debugLog('[SlashCommand] Preloading commands on app init');

  // Ensure callback is registered before requesting refresh
  setupSlashCommandsCallback();

  // Request refresh -- built-in deduplication protection
  requestRefresh();
}

export default slashCommandProvider;
