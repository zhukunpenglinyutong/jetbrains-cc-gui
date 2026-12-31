/** Dependency and CLI status, pending bridge events and IDE shortcuts. */
interface Window {
  // ============================================================================
  // Dependency Management Callbacks
  // ============================================================================

  /**
   * Update dependency status callback
   */
  updateDependencyStatus?: (json: string) => void;

  /**
   * CLI tools install/version detection result (Settings → CLI tab).
   * Payload is a map of tool id → { id, name, binaryName, installed, version?, path?, error? }.
   */
  updateCliStatus?: (json: string) => void;
  onCliUpdateInstall?: (json: string) => void;
  onCliUpdateCheck?: (json: string) => void;

  /**
   * Dependency install progress callback
   */
  dependencyInstallProgress?: (json: string) => void;

  /**
   * Dependency install result callback
   */
  dependencyInstallResult?: (json: string) => void;

  /**
   * Dependency uninstall result callback
   */
  dependencyUninstallResult?: (json: string) => void;

  /**
   * Node environment status callback
   */
  nodeEnvironmentStatus?: (json: string) => void;

  /**
   * Trigger Node environment re-check.
   */
  checkNodeEnvironment?: () => void;

  /**
   * Trigger concurrent Node environment checks for diagnostics.
   */
  runNodeEnvironmentStressTest?: (count?: number) => void;

  /**
   * Dependency update available callback
   */
  dependencyUpdateAvailable?: (json: string) => void;

  /**
   * Dependency versions loaded callback
   */
  dependencyVersionsLoaded?: (json: string) => void;

  /**
   * Pending dependency versions payload before settings initialization
   */
  __pendingDependencyVersions?: string;

  /**
   * Pending dependency updates payload before settings initialization
   */
  __pendingDependencyUpdates?: string;

  /**
   * Pending dependency status payload before React initialization
   */
  __pendingDependencyStatus?: string;
  __dependencyStatusState?: 'pending' | 'ready' | 'error';
  __ccgOnBridgeReady?: () => void;

  /**
   * Pending streaming enabled status before React initialization
   */
  __pendingStreamingEnabled?: string;

  /**
   * Pending send shortcut status before React initialization
   */
  __pendingSendShortcut?: string;

  /**
   * Pending auto open file enabled status before React initialization
   */
  __pendingAutoOpenFileEnabled?: string;

  /**
   * Pending permission dialog timeout before React initialization
   */
  __pendingPermissionDialogTimeout?: string;

  /** Preserves arrival order for dialog events received before React mounts. */
  __pendingDialogEvents?: Array<
    { kind: 'permission' | 'askUserQuestion' | 'planApproval'; type: 'show'; payload: string }
    | { kind: 'permission' | 'askUserQuestion' | 'planApproval'; type: 'close'; targetId: string | null; dialogToken?: string }
  >;

  /**
   * Pending updateMessages payload before React initialization
   */
  __pendingUpdateMessages?: string | { json: string; sequence?: number | null };

  /**
   * Pending status text before React initialization
   */
  __pendingStatusText?: string;

  /**
   * Pending summary text before React initialization
   */
  __pendingSummaryText?: string;

  /**
   * Pending user message before addUserMessage is registered (for Quick Fix feature)
   */
  __pendingUserMessage?: string;

  /**
   * Pending loading state before showLoading is registered (for Quick Fix feature)
   */
  __pendingLoadingState?: boolean;

  /**
   * Pending mode payload before setMode is registered.
   */
  __pendingModeReceived?: string;

  /**
   * Execute context action from IDEA shortcut (copy/cut/send)
   */
  execContextAction?: (action: string) => void;

  /**
   * Clipboard read callback for paste from IDEA shortcut
   */
  onClipboardRead?: (text: string) => void;
}
