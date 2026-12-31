import type { ProviderConfig, CodexProviderConfig } from '../../../types/provider';
import {
  subscribeActiveCodexProvider,
  subscribeActiveProvider,
  subscribeCodexProviderList,
  subscribeProviderList,
} from '../../../utils/runtimeProviderCapabilities';
import type { SettingsWindowCallbacksDeps } from './useSettingsWindowCallbacks';
type GetDeps = () => SettingsWindowCallbacksDeps;

export function bindProviders(d: GetDeps) {
  // Provider callbacks - subscribe to the registry instead of overriding
  // window callbacks directly. This keeps behavior deterministic when
  // multiple settings/provider state consumers are mounted.
  const unsubscribeProviders = subscribeProviderList((jsonStr: string) => {
    try {
      const providersList: ProviderConfig[] = JSON.parse(jsonStr);
      d().updateProviders(providersList);
    } catch (error) {
      console.error('[SettingsView] Failed to parse providers:', error);
      d().setLoading(false);
    }
  });

  const unsubscribeActiveProvider = subscribeActiveProvider((jsonStr: string) => {
    try {
      const activeProvider: ProviderConfig = JSON.parse(jsonStr);
      if (activeProvider) {
        d().updateActiveProvider(activeProvider);
      }
    } catch (error) {
      console.error('[SettingsView] Failed to parse active provider:', error);
    }
  });

  return () => {
    unsubscribeProviders();
    unsubscribeActiveProvider();
  };
}

export function bindCodexProviders(d: GetDeps) {
  // Codex provider callbacks - subscribe via the registry.
  const unsubscribeCodexProviders = subscribeCodexProviderList((jsonStr: string) => {
    try {
      const providersList: CodexProviderConfig[] = JSON.parse(jsonStr);
      d().updateCodexProviders(providersList);
    } catch (error) {
      console.error('[SettingsView] Failed to parse Codex providers:', error);
      d().setCodexLoading(false);
    }
  });

  const unsubscribeActiveCodexProvider = subscribeActiveCodexProvider((jsonStr: string) => {
    try {
      const activeProvider: CodexProviderConfig = JSON.parse(jsonStr);
      if (activeProvider) {
        d().updateActiveCodexProvider(activeProvider);
      }
    } catch (error) {
      console.error('[SettingsView] Failed to parse active Codex provider:', error);
    }
  });

  window.updateCurrentCodexConfig = (jsonStr: string) => {
    try {
      const config = JSON.parse(jsonStr);
      d().updateCurrentCodexConfig(config);
    } catch (error) {
      console.error('[SettingsView] Failed to parse Codex config:', error);
      d().setCodexConfigLoading(false);
    }
  };

  return () => {
    unsubscribeCodexProviders();
    unsubscribeActiveCodexProvider();
  };
}
