import { useCallback, useEffect, useRef, useState } from 'react';
import {
  OMP_APPROVAL_DEFAULT,
  OMP_DEFAULT_MODEL_ID,
  isValidOmpApprovalMode,
  type OmpApprovalMode,
} from '../../components/ChatInputBox/types';
import { sendBridgeEvent } from '../../utils/bridge';
import { useCliProviderState } from './useCliProviderState';

/**
 * OMP CLI provider state.
 * Auth/config comes from OMP CLI native home (~/.omp).
 *
 * The approval mode belongs to the tab and Java keeps it: every change is
 * reported, and a (re)loaded page gets the tab's choice back. A page that
 * forgot it would start at "Default", which leaves approvals to OMP's own
 * setting: full auto unless the user changed it.
 */
export function useOmpProvider() {
  const state = useCliProviderState(OMP_DEFAULT_MODEL_ID);
  // An explicit "default" changes the tab's policy. Leave the override unset until Java replies.
  const [ompApprovalMode, setOmpApprovalMode] = useState<OmpApprovalMode>();
  const pickedHere = useRef(false);

  useEffect(() => {
    // Java only pushes this at page startup. An explicit choice on this page is newer.
    const restore = (mode: string) => {
      if (pickedHere.current) return;
      setOmpApprovalMode(isValidOmpApprovalMode(mode) ? mode : OMP_APPROVAL_DEFAULT);
    };
    const pending = window.__pendingOmpApprovalMode;
    delete window.__pendingOmpApprovalMode;
    if (pending !== undefined) restore(pending);
    window.onOmpApprovalModeReceived = restore;
    return () => {
      if (window.onOmpApprovalModeReceived === restore) delete window.onOmpApprovalModeReceived;
    };
  }, []);

  const handleOmpApprovalModeChange = useCallback((mode: OmpApprovalMode) => {
    if (!isValidOmpApprovalMode(mode)) return;
    pickedHere.current = true;
    setOmpApprovalMode(mode);
    sendBridgeEvent('set_omp_approval_mode', mode);
  }, []);

  return {
    selectedOmpModel: state.selectedModel,
    setSelectedOmpModel: state.setSelectedModel,
    ompPermissionMode: state.permissionMode,
    setOmpPermissionMode: state.setPermissionMode,
    ompApprovalMode,
    handleOmpApprovalModeChange,
  };
}

export type UseOmpProviderReturn = ReturnType<typeof useOmpProvider>;
