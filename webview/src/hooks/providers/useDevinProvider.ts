import { DEVIN_DEFAULT_MODEL_ID } from '../../components/ChatInputBox/types';
import { useCliProviderState } from './useCliProviderState';

/**
 * Devin CLI provider state.
 * Auth/config comes from the Devin CLI itself (`devin auth login`).
 */
export function useDevinProvider() {
  const state = useCliProviderState(DEVIN_DEFAULT_MODEL_ID);
  return {
    selectedDevinModel: state.selectedModel,
    setSelectedDevinModel: state.setSelectedModel,
    devinPermissionMode: state.permissionMode,
    setDevinPermissionMode: state.setPermissionMode,
  };
}

export type UseDevinProviderReturn = ReturnType<typeof useDevinProvider>;
