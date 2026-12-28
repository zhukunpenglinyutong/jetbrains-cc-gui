import { useState, useEffect, useCallback } from 'react';
import type { CommitAiConfig, CommitAiProvider } from '../../../types/aiFeatureConfig';
import {
  DEFAULT_COMMIT_AI_CONFIG,
  pickAutoAiFeatureProvider,
} from '../../../types/aiFeatureConfig';
import type { PromptEnhancerConfig, PromptEnhancerProvider } from '../../../types/promptEnhancer';
import { DEFAULT_PROMPT_ENHANCER_CONFIG } from '../../../types/promptEnhancer';
import { sendToJava } from './settingsMessage';

function useCommitPrompt() {
  // Commit AI prompt configuration
  const [commitPrompt, setCommitPrompt] = useState('');
  const [savingCommitPrompt, setSavingCommitPrompt] = useState(false);

  // Project-level commit AI prompt configuration
  const [projectCommitPrompt, setProjectCommitPrompt] = useState('');
  const [savingProjectCommitPrompt, setSavingProjectCommitPrompt] = useState(false);

  const handleSaveCommitPrompt = useCallback(() => {
    setSavingCommitPrompt(true);
    const payload = { prompt: commitPrompt };
    sendToJava(`set_commit_prompt:${JSON.stringify(payload)}`);
  }, [commitPrompt]);

  const handleSaveProjectCommitPrompt = useCallback(() => {
    setSavingProjectCommitPrompt(true);
    const payload = { prompt: projectCommitPrompt };
    sendToJava(`set_project_commit_prompt:${JSON.stringify(payload)}`);
  }, [projectCommitPrompt]);

  return {
    global: {
      commitPrompt,
      setCommitPrompt,
      savingCommitPrompt,
      setSavingCommitPrompt,
    },
    handleSaveCommitPrompt,
    project: {
      projectCommitPrompt,
      setProjectCommitPrompt,
      savingProjectCommitPrompt,
      setSavingProjectCommitPrompt,
      handleSaveProjectCommitPrompt,
    },
  };
}

function usePromptEnhancer(currentProvider?: string) {
  const [promptEnhancerConfig, setPromptEnhancerConfig] = useState<PromptEnhancerConfig>(
    DEFAULT_PROMPT_ENHANCER_CONFIG
  );

  const handlePromptEnhancerProviderChange = useCallback((provider: PromptEnhancerProvider) => {
    const providerAvailable = promptEnhancerConfig.availability[provider];
    const nextConfig: PromptEnhancerConfig = {
      ...promptEnhancerConfig,
      provider,
      effectiveProvider: providerAvailable ? provider : null,
      resolutionSource: providerAvailable ? 'manual' : 'unavailable',
    };
    setPromptEnhancerConfig(nextConfig);
    sendToJava(`set_prompt_enhancer_config:${JSON.stringify({
      provider,
      models: nextConfig.models,
    })}`);
  }, [promptEnhancerConfig]);

  const handlePromptEnhancerModelChange = useCallback((model: string) => {
    const activeProvider = promptEnhancerConfig.provider ?? promptEnhancerConfig.effectiveProvider ?? 'claude';
    const nextConfig: PromptEnhancerConfig = {
      ...promptEnhancerConfig,
      models: {
        ...promptEnhancerConfig.models,
        [activeProvider]: model,
      },
    };
    setPromptEnhancerConfig(nextConfig);
    sendToJava(`set_prompt_enhancer_config:${JSON.stringify({
      provider: promptEnhancerConfig.provider,
      models: nextConfig.models,
    })}`);
  }, [promptEnhancerConfig]);

  const handlePromptEnhancerResetToDefault = useCallback(() => {
    // Auto mode follows the current chat provider when that CLI is available.
    const autoProvider = pickAutoAiFeatureProvider(
      promptEnhancerConfig.availability,
      currentProvider,
    );
    const nextConfig: PromptEnhancerConfig = {
      ...promptEnhancerConfig,
      provider: null,
      effectiveProvider: autoProvider,
      resolutionSource: autoProvider ? 'auto' : 'unavailable',
    };
    setPromptEnhancerConfig(nextConfig);
    sendToJava(`set_prompt_enhancer_config:${JSON.stringify({
      provider: null,
      models: nextConfig.models,
    })}`);
  }, [promptEnhancerConfig, currentProvider]);

  // Keep auto-mode effectiveProvider in sync when the chat CLI changes.
  useEffect(() => {
    if (promptEnhancerConfig.provider !== null) {
      return;
    }
    const nextEffective = pickAutoAiFeatureProvider(
      promptEnhancerConfig.availability,
      currentProvider,
    );
    if (nextEffective === promptEnhancerConfig.effectiveProvider) {
      return;
    }
    setPromptEnhancerConfig((prev) => {
      if (prev.provider !== null) {
        return prev;
      }
      const resolved = pickAutoAiFeatureProvider(prev.availability, currentProvider);
      if (resolved === prev.effectiveProvider) {
        return prev;
      }
      return {
        ...prev,
        effectiveProvider: resolved,
        resolutionSource: resolved ? 'auto' : 'unavailable',
      };
    });
  }, [
    currentProvider,
    promptEnhancerConfig.provider,
    promptEnhancerConfig.availability,
    promptEnhancerConfig.effectiveProvider,
  ]);

  return {
    promptEnhancerConfig,
    setPromptEnhancerConfig,
    handlePromptEnhancerProviderChange,
    handlePromptEnhancerModelChange,
    handlePromptEnhancerResetToDefault,
  };
}

function useCommitAi(currentProvider?: string) {
  const [commitAiConfig, setCommitAiConfig] = useState<CommitAiConfig>(
    DEFAULT_COMMIT_AI_CONFIG
  );

  const handleCommitAiProviderChange = useCallback((provider: CommitAiProvider) => {
    const providerAvailable = commitAiConfig.availability[provider];
    const nextConfig: CommitAiConfig = {
      ...commitAiConfig,
      provider,
      effectiveProvider: providerAvailable ? provider : null,
      resolutionSource: providerAvailable ? 'manual' : 'unavailable',
    };
    setCommitAiConfig(nextConfig);
    sendToJava(`set_commit_ai_config:${JSON.stringify({
      provider,
      models: nextConfig.models,
    })}`);
  }, [commitAiConfig]);

  const handleCommitAiModelChange = useCallback((model: string) => {
    const activeProvider = commitAiConfig.provider ?? commitAiConfig.effectiveProvider ?? 'codex';
    const nextConfig: CommitAiConfig = {
      ...commitAiConfig,
      models: {
        ...commitAiConfig.models,
        [activeProvider]: model,
      },
    };
    setCommitAiConfig(nextConfig);
    sendToJava(`set_commit_ai_config:${JSON.stringify({
      provider: commitAiConfig.provider,
      models: nextConfig.models,
    })}`);
  }, [commitAiConfig]);

  const handleCommitAiResetToDefault = useCallback(() => {
    // Auto mode follows the current chat provider when that CLI is available.
    const autoProvider = pickAutoAiFeatureProvider(
      commitAiConfig.availability,
      currentProvider,
    );
    const nextConfig: CommitAiConfig = {
      ...commitAiConfig,
      provider: null,
      effectiveProvider: autoProvider,
      resolutionSource: autoProvider ? 'auto' : 'unavailable',
    };
    setCommitAiConfig(nextConfig);
    sendToJava(`set_commit_ai_config:${JSON.stringify({
      provider: null,
      models: nextConfig.models,
    })}`);
  }, [commitAiConfig, currentProvider]);

  // Keep commit AI auto-mode effectiveProvider in sync when the chat CLI changes.
  useEffect(() => {
    if (commitAiConfig.provider !== null) {
      return;
    }
    const nextEffective = pickAutoAiFeatureProvider(
      commitAiConfig.availability,
      currentProvider,
    );
    if (nextEffective === commitAiConfig.effectiveProvider) {
      return;
    }
    setCommitAiConfig((prev) => {
      if (prev.provider !== null) {
        return prev;
      }
      const resolved = pickAutoAiFeatureProvider(prev.availability, currentProvider);
      if (resolved === prev.effectiveProvider) {
        return prev;
      }
      return {
        ...prev,
        effectiveProvider: resolved,
        resolutionSource: resolved ? 'auto' : 'unavailable',
      };
    });
  }, [
    currentProvider,
    commitAiConfig.provider,
    commitAiConfig.availability,
    commitAiConfig.effectiveProvider,
  ]);

  return {
    commitAiConfig,
    setCommitAiConfig,
    handleCommitAiProviderChange,
    handleCommitAiModelChange,
    handleCommitAiResetToDefault,
  };
}

export function useAiSettings(currentProvider?: string) {
  const prompts = useCommitPrompt();
  const enhancer = usePromptEnhancer(currentProvider);
  const commit = useCommitAi(currentProvider);
  return { prompts, commit, enhancer };
}
