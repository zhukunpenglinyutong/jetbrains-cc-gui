import { useCallback, useEffect, useRef, useState } from 'react';
import { sendBridgeEvent } from '../../utils/bridge';
import type { PermissionMode } from '../../components/ChatInputBox/types';
import {
  expectedCodexRuntimeSettings,
  type CodexSettingsSnapshot,
} from '../modelProviderStateHelpers';
import type { UseProviderSettingsOptions } from './useProviderSettings';

type CodexRequest = Omit<CodexSettingsSnapshot, 'migrationVersion'> & { permissionMode: PermissionMode };
type ExpectedSelection = Omit<CodexRequest, 'sandboxSource'>;

/** Owns the outstanding request id and the runtime's last confirmed settings. */
export function useCodexSettingsDispatch(currentProvider: string, { addToast, t }: UseProviderSettingsOptions) {
  const [codexEffectiveSettings, setCodexEffectiveSettings] = useState<Record<string, unknown> | null>(null);
  const [codexSettingsPending, setCodexSettingsPending] = useState(false);
  const pendingCodexSettingsRequest = useRef<string | null>(null);
  const submitCodexSettings = useCallback((settings: CodexRequest) => {
    const requestId = crypto.randomUUID();
    pendingCodexSettingsRequest.current = requestId;
    setCodexSettingsPending(true);
    if (sendBridgeEvent('codex_update_settings', JSON.stringify({ requestId, settings })) === false) {
      pendingCodexSettingsRequest.current = null;
      setCodexSettingsPending(false);
      addToast(t('toast.codexSettingsDispatchFailed'), 'error');
    }
  }, [addToast, t]);

  const invalidateCodexRequest = useCallback(() => {
    pendingCodexSettingsRequest.current = null;
  }, []);

  // A previous provider's confirmation cannot describe a newly selected runtime.
  useEffect(() => {
    setCodexEffectiveSettings(null);
    invalidateCodexRequest();
    setCodexSettingsPending(false);
  }, [currentProvider, invalidateCodexRequest]);

  return {
    submitCodexSettings, invalidateCodexRequest, pendingCodexSettingsRequest,
    codexEffectiveSettings, setCodexEffectiveSettings, codexSettingsPending, setCodexSettingsPending,
  };
}

export type CodexSettingsDispatch = ReturnType<typeof useCodexSettingsDispatch>;

function settingsMatch(payload: unknown, selection: ExpectedSelection) {
  const settings = payload && typeof payload === 'object' ? payload as Record<string, unknown> : {};
  const collaboration = settings.collaborationMode as { mode?: string } | undefined;
  const sandbox = settings.sandboxPolicy as { type?: string } | string | undefined;
  const sandboxType = typeof sandbox === 'string' ? sandbox : sandbox?.type;
  const expected = expectedCodexRuntimeSettings(selection);
  return collaboration?.mode === expected.collaborationMode
    && settings.approvalPolicy === expected.approvalPolicy
    && settings.approvalsReviewer === expected.approvalsReviewer
    && (sandboxType === expected.sandboxPolicyType || sandboxType === expected.sandbox);
}

function matchingFailure(
  detail: unknown,
  pending: CodexSettingsDispatch['pendingCodexSettingsRequest'],
  expected: ExpectedSelection,
): string | null {
  if (typeof detail === 'string') {
    try { detail = JSON.parse(detail); } catch { return null; }
  }
  if (!detail || typeof detail !== 'object' || Array.isArray(detail)) return null;
  const response = detail as Record<string, unknown>;
  if (response.requestType !== 'codex_update_settings' || typeof response.error !== 'string'
    || !pending.current || response.requestId !== pending.current) return null;
  const requested = response.requestedSettings;
  if (!requested || typeof requested !== 'object' || Array.isArray(requested)) return null;
  const values = requested as Record<string, unknown>;
  const keys = (Object.keys(expected) as Array<keyof ExpectedSelection>).filter(key => Object.hasOwn(values, key));
  // A late failure from a previous selection must not clear the current selection's pending state.
  if (!keys.length || keys.some(key => values[key] !== expected[key])) return null;
  return response.error;
}

function settingsErrorKey(error: string) {
  switch (error) {
    case 'Codex runtime access is inactive':
      return 'toast.codexSettingsRuntimeInactive';
    case 'Codex app-server daemon is unavailable':
    case 'Codex bridge is unavailable':
      return 'toast.codexSettingsServiceUnavailable';
    case 'Codex settings update failed':
    case 'Codex settings update returned no acknowledgement':
      return 'toast.codexSettingsUpdateFailed';
    default:
      return null;
  }
}

/** Subscribe after the provider slices have registered their own startup callbacks. */
export function useCodexSettingsEvents(
  currentProvider: string,
  selection: ExpectedSelection,
  { setCodexEffectiveSettings, pendingCodexSettingsRequest, setCodexSettingsPending }: CodexSettingsDispatch,
  { addToast, t }: UseProviderSettingsOptions,
) {
  const { permissionMode, approvalPreset, collaborationMode, sandboxSelection } = selection;

  // Native settings acknowledgements only become effective after the app
  // server emits thread/settings/updated. Keep that boundary visible to the
  // UI so a mid-turn selection is presented as “next turn” until confirmed.
  useEffect(() => {
    const handleRuntimeEvent = (event: Event) => {
      const detail = (event as CustomEvent<Record<string, unknown>>).detail;
      if (currentProvider !== 'codex' || !detail) return;
      const payload = detail.payload;
      const runtimeState = payload && typeof payload === 'object'
        ? (payload as Record<string, unknown>).state : undefined;
      if (detail.kind === 'runtimeReset' || (detail.kind === 'runtimeStateChanged'
        && typeof runtimeState === 'string'
        && ['starting', 'initializing', 'draining', 'stopped', 'failed'].includes(runtimeState))) {
        setCodexEffectiveSettings(null);
        return;
      }
      if (detail.kind !== 'thread/settings/updated'
        || (detail.rootThreadId && detail.threadId !== detail.rootThreadId)) return;
      setCodexEffectiveSettings(payload && typeof payload === 'object' && !Array.isArray(payload)
        ? payload as Record<string, unknown> : null);
      const matches = settingsMatch(payload, { permissionMode, collaborationMode, approvalPreset, sandboxSelection });
      if (matches) pendingCodexSettingsRequest.current = null;
      setCodexSettingsPending((pending) => pending && !matches);
    };
    window.addEventListener('codex-runtime-event', handleRuntimeEvent);
    return () => window.removeEventListener('codex-runtime-event', handleRuntimeEvent);
  }, [currentProvider, permissionMode, approvalPreset, collaborationMode, sandboxSelection,
    setCodexEffectiveSettings, pendingCodexSettingsRequest, setCodexSettingsPending]);

  useEffect(() => {
    const handleSettingsResponse = (event: Event) => {
      if (currentProvider !== 'codex') return;
      const error = matchingFailure((event as CustomEvent<unknown>).detail, pendingCodexSettingsRequest, {
        collaborationMode, approvalPreset, sandboxSelection, permissionMode,
      });
      if (error === null) return;
      pendingCodexSettingsRequest.current = null;
      setCodexSettingsPending(false);
      const errorKey = settingsErrorKey(error);
      addToast(errorKey ? t(errorKey) : error, 'error');
    };
    window.addEventListener('codex-interaction-response', handleSettingsResponse);
    return () => window.removeEventListener('codex-interaction-response', handleSettingsResponse);
  }, [currentProvider, permissionMode, approvalPreset, collaborationMode, sandboxSelection,
    pendingCodexSettingsRequest, setCodexSettingsPending, addToast, t]);
}
