import { createContext, useContext } from 'react';

export interface ModelConfigTogglesContextValue {
  geminiSandbox?: boolean;
  onGeminiSandboxChange?: (enabled: boolean) => void;
}

/**
 * Provides provider-specific model config toggles directly to toolbar selectors
 * without drilling boolean/callback pairs through ChatScreen -> ChatInputBox -> Footer -> ButtonArea.
 */
export const ModelConfigTogglesContext = createContext<ModelConfigTogglesContextValue>({});

export function useModelConfigToggles(): ModelConfigTogglesContextValue {
  return useContext(ModelConfigTogglesContext);
}
