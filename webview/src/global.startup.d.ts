/** Initial tab state, page recovery and provider setup. */
interface Window {
  // ============================================================================
  // Theme initialization (Java pre-injects before React boots)
  // ============================================================================

  /**
   * Initial IDE theme injected by Java into the HTML before React boots.
   * Used by useThemeInit to avoid a flash of incorrect theme.
   */
  __INITIAL_IDE_THEME__?: 'light' | 'dark';

  /**
   * Per-tab provider id ("claude" / "codex") injected by Java into the HTML
   * before React boots. Used by useModelStatePersistence to override the
   * global localStorage snapshot ("model-selection-state") when the backend
   * has already restored a provider for this tab. Empty / unset means no
   * backend preference — fall back to localStorage. See issue #1353.
   */
  __INITIAL_TAB_PROVIDER__?: string;

  /**
   * Per-tab model id injected by Java, used the same way as
   * __INITIAL_TAB_PROVIDER__. Empty / unset means no backend preference.
   */
  __INITIAL_TAB_MODEL__?: string;

  /** Explicit per-tab effort; null or unset inherits the last-used preference. */
  __INITIAL_TAB_REASONING_EFFORT__?: string | null;

  /** Native Claude workflow preference for this tab, including explicit off. */
  __INITIAL_TAB_CLAUDE_ULTRACODE__?: boolean;

  /** Independent Gemini sandbox preference for this tab, including explicit off. */
  __INITIAL_TAB_GEMINI_SANDBOX__?: boolean;

  /** User-installed DSH agent preset ids discovered from the DSH home. */
  __INITIAL_DSH_PRESETS__?: string[];

  /** Runtime page generation established by Java before exposing the bridge. */
  __CCG_PAGE_GENERATION__?: number;

  /** Identifies initial load, startup retry, or runtime recovery for this page. */
  __CCGUI_PAGE_LOAD_KIND__?: 'initial_load' | 'startup_retry' | 'runtime_recovery';

  /** True after Java has installed the runtime generation and load context. */
  __CCGUI_PAGE_CONTEXT_READY__?: boolean;

  /** True for a native watchdog reload that reuses the tab's original HTML. */
  __CCGUI_RECOVERY_RELOAD__?: boolean;

  /** True after React applies Java's authoritative recovery provider/model state. */
  __CCGUI_RECOVERY_STATE_APPLIED__?: boolean;

  /** Applies the current Java session configuration without echoing bridge commands. */
  applyBackendTabState?: (json: string) => void;

  /** Buffers backend tab state when Java responds before React callbacks mount. */
  __pendingBackendTabState?: string;

  /** Java's copy of this tab's OMP approval mode, pushed after every page (re)load. */
  onOmpApprovalModeReceived?: (mode: string) => void;

  /** Buffers the OMP approval mode when Java responds before the provider hook mounts. */
  __pendingOmpApprovalMode?: string;

  // ============================================================================
  // "Runs on" picker: SSH connections (SshConnectionHandler)
  // ============================================================================

  /** Saved SSH connections, the session's machine and whether it can change ({@link RemoteTargetsState}). */
  updateRemoteTargets?: (json: string) => void;

  /** Result of save_ssh_connection ({@link SshConnectionSaveResult}). */
  onSshConnectionSaved?: (json: string) => void;

  /** Result of test_ssh_connection ({@link SshConnectionTestResult}). */
  onSshConnectionTestResult?: (json: string) => void;

  /** Path picked by choose_ssh_key_file. */
  onSshKeyFileChosen?: (path: string) => void;

  // ============================================================================
  // Provider settings panel callbacks (registered by ProviderList)
  // ============================================================================

  /**
   * CLI login account info callback. Java pushes the logged-in account email
   * after a successful CLI login to update the settings panel.
   */
  updateCliLoginAccountInfo?: (email: string) => void;

  /**
   * Provider import preview result callback. Java pushes a JSON string or
   * parsed payload describing the providers detected during import preview.
   */
  import_preview_result?: (dataOrStr: string | { providers?: unknown }) => void;

  /**
   * Codex cc-switch import preview result callback. Mirrors import_preview_result
   * but is Codex-scoped so the Codex panel (mounted alongside the Claude panel)
   * owns its own import channel without colliding with the Claude flow.
   */
  codex_import_preview_result?: (dataOrStr: string | { providers?: unknown }) => void;

  /**
   * Codex cc-switch import notification callback (type, title, message),
   * used for success/error/info toasts during Codex import. Codex-scoped to
   * avoid double toasts from the shared backend_notification channel.
   */
  codex_cc_switch_notification?: (...args: unknown[]) => void;

  /**
   * Backend notification callback (variadic for backward compatibility).
   * Modern callers pass (type, title, message); legacy callers pass a single
   * JSON string or object with shape { type, title, message }.
   */
  backend_notification?: (...args: unknown[]) => void;

  /**
   * CLI provider model catalog (Kimi / OpenCode). Java pushes JSON after
   * `get_cli_models:<provider>` via channel-manager `listModels`.
   */
  setCliModels?: (
    dataOrStr:
      | string
      | {
          success?: boolean;
          provider?: string;
          models?: Array<{ id?: string; label?: string; description?: string; supportedReasoningEfforts?: string[] }>;
          /** Dynamic model roles (omp); description = resolved model selector. */
          roles?: Array<{ id?: string; label?: string; description?: string }>;
          error?: string;
          defaultModel?: string;
        }
  ) => void;

  /**
   * DSH host lifecycle status. Java pushes JSON after
   * `get_dsh_status` / `start_dsh_host` / `stop_dsh_host` /
   * `save_dsh_settings:<json>` via channel-manager `dsh status|ensureHost|stopHost`.
   */
  updateDshStatus?: (
    dataOrStr:
      | string
      | {
          success?: boolean;
          provider?: string;
          installed?: boolean;
          version?: string;
          bin?: string;
          origin?: string;
          hostRunning?: boolean;
          ownership?: 'spawned' | 'adopted';
          error?: string;
          describe?: {
            version?: string;
            provider?: string;
            model?: string;
            attachedSessions?: number;
          };
          settings?: {
            bin?: string;
            host?: string;
            port?: number;
            autoStart?: boolean;
          };
        }
  ) => void;
}
