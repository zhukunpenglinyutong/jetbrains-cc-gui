import type { AgentConfig } from '../../../types/agent';
import type { HookCatalog, HookMutationResult, HookSourcePayload, HookToggleResult } from '../../../types/hooks';
import type { PromptConfig } from '../../../types/prompt';
import type { SettingsWindowCallbacksDeps } from './useSettingsWindowCallbacks';
type GetDeps = () => SettingsWindowCallbacksDeps;

export function bindAgentsAndHooks(d: GetDeps) {
  // Agent callbacks
  const previousUpdateAgents = window.updateAgents;
  window.updateAgents = (jsonStr: string) => {
    try {
      const agentsList: AgentConfig[] = JSON.parse(jsonStr);
      d().updateAgents(agentsList);
    } catch (error) {
      console.error('[SettingsView] Failed to parse agents:', error);
    }
    previousUpdateAgents?.(jsonStr);
  };

  window.updateHooks = (jsonStr: string) => {
    try {
      const catalog: HookCatalog = JSON.parse(jsonStr);
      if (!Array.isArray(catalog.items) || !Array.isArray(catalog.sources)) {
        throw new Error('Invalid hook catalog');
      }
      d().updateHooks(catalog);
    } catch (error) {
      console.error('[SettingsView] Failed to parse hooks:', error);
    }
  };

  window.hookSourceResult = (jsonStr: string) => {
    try {
      d().updateHookSource(JSON.parse(jsonStr) as HookSourcePayload);
    } catch (error) {
      console.error('[SettingsView] Failed to parse hook source:', error);
    }
  };

  window.hookMutationResult = (jsonStr: string) => {
    try {
      d().updateHookMutationResult(JSON.parse(jsonStr) as HookMutationResult);
    } catch (error) {
      console.error('[SettingsView] Failed to parse hook mutation result:', error);
    }
  };

  window.hookToggleResult = (jsonStr: string) => {
    try {
      d().updateHookToggleResult?.(JSON.parse(jsonStr) as HookToggleResult);
    } catch (error) {
      console.error('[SettingsView] Failed to parse hook toggle result:', error);
    }
  };

  window.agentOperationResult = (jsonStr: string) => {
    try {
      const result = JSON.parse(jsonStr);
      d().handleAgentOperationResult(result);
    } catch (error) {
      console.error('[SettingsView] Failed to parse agent operation result:', error);
    }
  };

  window.agentImportPreviewResult = (jsonStr: string) => {
    try {
      const previewData = JSON.parse(jsonStr);
      if (!Array.isArray(previewData?.items) || typeof previewData?.summary !== 'object') {
        console.error('[SettingsView] Invalid agent import preview data structure');
        return;
      }
      d().handleAgentImportPreviewResult(previewData);
    } catch (error) {
      console.error('[SettingsView] Failed to parse agent import preview result:', error);
    }
  };

  window.agentImportResult = (jsonStr: string) => {
    try {
      const result = JSON.parse(jsonStr);
      d().handleAgentImportResult(result);
    } catch (error) {
      console.error('[SettingsView] Failed to parse agent import result:', error);
    }
  };

  return () => {
    window.updateAgents = previousUpdateAgents;
    window.updateHooks = undefined;
    window.hookSourceResult = undefined;
    window.hookMutationResult = undefined;
    window.hookToggleResult = undefined;
    window.agentOperationResult = undefined;
    window.agentImportPreviewResult = undefined;
    window.agentImportResult = undefined;
  };
}

export function bindPrompts(d: GetDeps) {
  // Prompt library callbacks (legacy support - now primarily handled by PromptSection)
  const previousUpdatePrompts = window.updatePrompts;
  window.updatePrompts = (jsonStr: string) => {
    try {
      const promptsList: PromptConfig[] = JSON.parse(jsonStr);
      d().updatePrompts?.(promptsList);
    } catch (error) {
      console.error('[SettingsView] Failed to parse prompts:', error);
    }
    previousUpdatePrompts?.(jsonStr);
  };

  window.promptOperationResult = (jsonStr: string) => {
    try {
      const result = JSON.parse(jsonStr);
      d().handlePromptOperationResult?.(result);
    } catch (error) {
      console.error('[SettingsView] Failed to parse prompt operation result:', error);
    }
  };

  window.promptImportPreviewResult = (jsonStr: string) => {
    try {
      const previewData = JSON.parse(jsonStr);
      if (!Array.isArray(previewData?.items) || typeof previewData?.summary !== 'object') {
        console.error('[SettingsView] Invalid prompt import preview data structure');
        return;
      }
      d().handlePromptImportPreviewResult?.(previewData);
    } catch (error) {
      console.error('[SettingsView] Failed to parse prompt import preview result:', error);
    }
  };

  window.promptImportResult = (jsonStr: string) => {
    try {
      const result = JSON.parse(jsonStr);
      d().handlePromptImportResult?.(result);
    } catch (error) {
      console.error('[SettingsView] Failed to parse prompt import result:', error);
    }
  };

  return () => {
    window.updatePrompts = previousUpdatePrompts;
    window.promptOperationResult = undefined;
    window.promptImportPreviewResult = undefined;
    window.promptImportResult = undefined;
  };
}
