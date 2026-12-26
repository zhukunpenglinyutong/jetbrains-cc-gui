/**
 * Input box component type definitions
 * Feature: 004-refactor-input-box
 */

// ============================================================
// Core Entity Types
// ============================================================
import { pickerModelSupports1MContext } from '../../utils/claudeModelCapabilities';

/**
 * File tag information for backend context injection (Codex mode)
 */
export interface FileTagInfo {
  /** Display path (as shown in tag) */
  displayPath: string;
  /** Absolute path (for file reading) */
  absolutePath: string;
}

/** UTF-16 position of a file chip in the editable, unexpanded draft. */
export interface FileTagSpan extends FileTagInfo {
  offset: number;
}

export interface QueueMessageMetadata {
  fileTags?: FileTagInfo[];
  skills?: { name: string; path: string }[];
  quotes?: Readonly<Record<string, string>>;
  fileReferences?: Record<string, string>;
  /** Display text and chip targets for re-editing a resolved Claude submission. */
  draftContent?: string;
  draftFileReferences?: Record<string, string>;
  draftFileSpans?: FileTagSpan[];
}

export interface Attachment {
  /** Unique identifier */
  id: string;
  /** Original filename */
  fileName: string;
  /** MIME type */
  mediaType: string;
  /** Base64 encoded content */
  data: string;
}

/**
 * Code snippet (from editor selection)
 */
export interface CodeSnippet {
  /** Unique identifier */
  id: string;
  /** File path (relative) */
  filePath: string;
  /** Start line number */
  startLine?: number;
  /** End line number */
  endLine?: number;
}

/**
 * Image media type constants
 */
export const IMAGE_MEDIA_TYPES = [
  'image/jpeg',
  'image/png',
  'image/gif',
  'image/webp',
  'image/svg+xml',
] as const;

export type ImageMediaType = (typeof IMAGE_MEDIA_TYPES)[number];

/**
 * Check if attachment is an image
 */
export function isImageAttachment(attachment: Attachment): boolean {
  return IMAGE_MEDIA_TYPES.includes(attachment.mediaType as ImageMediaType);
}

// ============================================================
// Completion System Types
// ============================================================

/**
 * Completion item type
 */
export type CompletionType =
  | 'file'
  | 'directory'
  | 'command'
  | 'agent'
  | 'prompt'
  | 'terminal'
  | 'service'
  | 'info'
  | 'separator'
  | 'section-header';

/**
 * Dropdown menu item data
 */
export interface DropdownItemData {
  /** Unique identifier */
  id: string;
  /** Display text */
  label: string;
  /** Description text */
  description?: string;
  /** Native catalog effort metadata when the provider exposes it. */
  supportedReasoningEfforts?: string[];
  /** Icon class name */
  icon?: string;
  /** Item type */
  type: CompletionType;
  /** Semantic command content type, used by the Codex picker */
  contentType?: 'command' | 'skill';
  /** Whether selected (for selectors) */
  checked?: boolean;
  /** Associated data */
  data?: Record<string, unknown>;
}

/**
 * File item (returned from Java)
 */
export interface FileItem {
  /** Filename */
  name: string;
  /** Relative path */
  path: string;
  /** Absolute path (optional) */
  absolutePath?: string;
  /** Type */
  type: 'file' | 'directory' | 'terminal' | 'service';
  /** Extension */
  extension?: string;
}

/**
 * Command item (returned from Java)
 */
export interface CommandItem {
  /** Original path from the native Codex skill catalog. */
  nativeSkillPath?: string;
  /** Command identifier */
  id: string;
  /** Display name */
  label: string;
  /** Description */
  description?: string;
  /** Category */
  category?: string;
  /** Semantic content type used to choose the invocation prefix */
  contentType?: 'command' | 'skill';
}

/**
 * Dropdown menu position
 */
export interface DropdownPosition {
  /** Top coordinate (px) */
  top: number;
  /** Left coordinate (px) */
  left: number;
  /** Width (px) */
  width: number;
  /** Height (px) */
  height: number;
}

/**
 * Trigger query information
 */
export interface TriggerQuery {
  /** Trigger symbol ('@', '/', '#', '!' or '$') */
  trigger: string;
  /** Search keyword */
  query: string;
  /** Character offset position of trigger symbol */
  start: number;
  /** Character offset position of query end */
  end: number;
}

/**
 * Selected agent information
 */
export interface SelectedAgent {
  id: string;
  name: string;
  prompt?: string;
}

// ============================================================
// Mode and Model Types
// ============================================================

/**
 * Permission mode for conversations.
 *
 * The union literals are the static modes known to the Java backend
 * (SessionState.VALID_PERMISSION_MODES). The `(string & {})` tail keeps
 * literal autocomplete while allowing dynamic OMP model-role ids (e.g.
 * 'designer') discovered at runtime via the listModels payload — those are
 * NEVER sent as `set_mode` (use isValidPermissionMode to gate that); the
 * role travels via `set_model` instead.
 */
export type PermissionMode =
  | 'default'
  | 'acceptEdits'
  | 'plan'
  | 'auto'
  | 'bypassPermissions'
  | 'smol'
  | 'slow'
  | 'sandbox'
  | (string & {});

/**
 * Mode information
 */
export interface ModeInfo {
  id: PermissionMode;
  label: string;
  icon: string;
  disabled?: boolean;
  tooltip?: string;
  description?: string;
}

/**
 * Available permission modes
 */
export const AVAILABLE_MODES: ModeInfo[] = [
  {
    id: 'default',
    label: 'Default Mode',
    icon: 'codicon-comment-discussion',
    tooltip: 'Standard permission behavior',
    description: 'Requires manual confirmation for each operation',
  },
  {
    id: 'plan',
    label: 'Plan Mode',
    icon: 'codicon-tasklist',
    tooltip: 'Plan mode - read-only analysis',
    description: 'Read-only tools only, generates plan for user approval',
  },
  {
    id: 'acceptEdits',
    label: 'Agent Mode',
    icon: 'codicon-robot',
    tooltip: 'Auto-accept file edits',
    description: 'Auto-accept file creation/editing, fewer confirmations',
  },
  {
    id: 'auto',
    label: 'Auto Mode',
    icon: 'codicon-shield',
    tooltip: 'Let the provider review approval requests automatically',
    description: 'Uses the provider-native reviewer while retaining safety boundaries',
  },
  {
    id: 'bypassPermissions',
    label: 'Full Auto',
    icon: 'codicon-zap',
    tooltip: 'Bypass all permission checks',
    description: 'Fully automated, bypasses all permission checks [use with caution]',
  },
  {
    id: 'sandbox',
    label: 'Sandbox Mode',
    icon: 'codicon-shield',
    tooltip: 'Sandboxed execution (Gemini CLI only)',
    description: 'Runs in a sandbox with terminal restrictions enabled (Gemini CLI)',
  },
  {
    id: 'smol',
    label: 'Smol Mode',
    icon: 'codicon-zap',
    tooltip: 'Fast model role (OMP only)',
    description: 'Runs with the model configured for omp\'s smol role',
  },
  {
    id: 'slow',
    label: 'Slow Mode',
    icon: 'codicon-lightbulb',
    tooltip: 'Reasoning model role (OMP only)',
    description: 'Runs with the model configured for omp\'s slow role',
  },
];

/**
 * Set of valid permission mode IDs, derived from AVAILABLE_MODES.
 * Use isValidPermissionMode() for validation instead of inline checks.
 */
export const VALID_PERMISSION_MODE_IDS: ReadonlySet<string> = new Set(
  AVAILABLE_MODES.map((m) => m.id)
);

/**
 * Check whether a string is a recognized PermissionMode.
 */
export function isValidPermissionMode(mode: string | undefined | null): mode is PermissionMode {
  return typeof mode === 'string' && VALID_PERMISSION_MODE_IDS.has(mode);
}

/**
 * Model information
 */
export interface ModelInfo {
  id: string;
  label: string;
  description?: string;
  /** Native Codex reasoning efforts advertised by model/list. */
  supportedReasoningEfforts?: string[];
  /** Explicit context capability advertised by the Claude settings picker. */
  supports1MContext?: boolean;
  /** True for user-defined models (Settings → custom models). */
  isCustom?: boolean;
  supplierId?: string;
}

/**
 * Check if a model supports 1M context window.
 * Gateway routes require an explicit picker capability; built-ins retain their defaults.
 */
export function modelSupports1MContext(modelId: string | undefined | null): boolean {
  if (!modelId) {
    return false;
  }
  if (modelId.startsWith('ccs-claude-')) return pickerModelSupports1MContext(modelId);
  return !modelId.replace(/\[1m\]$/i, '').toLowerCase().includes('haiku');
}

/**
 * Check if a model ID already has [1m] suffix.
 */
export function has1MContextSuffix(modelId: string | undefined | null): boolean {
  if (!modelId) {
    return false;
  }
  return /\[1m\]$/i.test(modelId);
}

/**
 * Apply [1m] suffix to model ID if supported and enabled.
 * Returns the original model ID if the model doesn't support 1M context.
 */
export function apply1MContextSuffix(modelId: string, enabled: boolean): string {
  if (!enabled || !modelSupports1MContext(modelId)) {
    // Remove any existing [1m] suffix if disabled
    return modelId.replace(/\[1m\]$/i, '');
  }
  // Remove existing suffix first, then add new one
  const baseId = modelId.replace(/\[1m\]$/i, '');
  return `${baseId}[1m]`;
}

/**
 * Remove [1m] suffix from model ID for display/storage purposes.
 */
export function strip1MContextSuffix(modelId: string | undefined | null): string {
  if (!modelId) {
    return '';
  }
  return modelId.replace(/\[1m\]$/i, '');
}

/**
 * Fallback Claude model when nothing valid is saved. Must stay in sync with the
 * entry marked "Use the default model" in CLAUDE_MODELS — never derive this from
 * CLAUDE_MODELS[0], which is the newest tier and the most likely to be missing
 * from a user's API relay.
 */
export const DEFAULT_CLAUDE_MODEL_ID = 'claude-sonnet-5-5';

/**
 * Retired model IDs -> their current-generation replacement. Lookup happens after
 * the [1m] suffix is stripped, so keys must be base IDs. Without an entry here a
 * saved retired model fails validation and silently resets to the fallback.
 * Retired ids must always map to a LIVE model - mapping one retired id to another
 * (sonnet-4-6 -> sonnet-4-7) kept restoring tabs pinned to a dead model (#1678).
 * Only list ids that actually fail at the API: claude-opus-4-6 is still served
 * (verified with `claude -p --model claude-opus-4-6[1m]`) and users add it as a
 * custom model, so it must NOT be rewritten.
 */
const LEGACY_CLAUDE_MODEL_ID_ALIASES: Record<string, string> = {
  'claude-sonnet-4-6': DEFAULT_CLAUDE_MODEL_ID,
  'claude-sonnet-4-7': DEFAULT_CLAUDE_MODEL_ID,
  'claude-opus-4-8': 'claude-opus-5-5',
};

/**
 * Ids dropped from CLAUDE_MODELS that the API still serves -> the built-in entry
 * that replaces them. A saved built-in selection is migrated (otherwise it fails
 * validation and resets to the Sonnet fallback), but unlike the retired table a
 * custom model with one of these ids is not labelled "Retired".
 */
const DELISTED_CLAUDE_MODEL_ID_ALIASES: Record<string, string> = {
  'claude-fable-5': 'claude-fable-5-2',
  'claude-opus-5': 'claude-opus-5-5',
  'claude-sonnet-5': DEFAULT_CLAUDE_MODEL_ID,
};

/**
 * Map a saved/restored Claude model id to the id that should be used now.
 *
 * Retired ids are migrated to their live replacement. Ids listed in
 * `customModelIds` (the user's own custom models) are returned unchanged even
 * when retired: the user typed that id on purpose, so the plugin must send it
 * as-is and let the API report an error rather than silently substitute
 * another model. Callers on restore paths pass the custom set; a caller that
 * omits it gets the plain migration.
 */
export function normalizeClaudeModelId(
  modelId: string | undefined | null,
  customModelIds?: ReadonlySet<string>,
): string {
  if (!modelId) {
    return DEFAULT_CLAUDE_MODEL_ID;
  }
  // First strip any [1m] suffix
  const stripped = strip1MContextSuffix(modelId);
  if (customModelIds?.has(stripped)) {
    return stripped;
  }
  return LEGACY_CLAUDE_MODEL_ID_ALIASES[stripped]
    ?? DELISTED_CLAUDE_MODEL_ID_ALIASES[stripped]
    ?? stripped;
}

/**
 * Whether the id is in the retired-model migration table, i.e. the API no
 * longer serves it. Used to label custom models that point at a dead id.
 */
export function isRetiredClaudeModelId(modelId: string | undefined | null): boolean {
  if (!modelId) {
    return false;
  }
  return strip1MContextSuffix(modelId) in LEGACY_CLAUDE_MODEL_ID_ALIASES;
}

/**
 * Claude model list (base IDs without [1m] suffix).
 * The 1M context suffix is applied dynamically via toggle.
 */
export const CLAUDE_MODELS: ModelInfo[] = [
  {
    id: 'claude-fable-5-2',
    label: 'Fable 5.2',
    description: 'Fable 5.2 · Most powerful · Mythos-class',
  },
  {
    id: 'claude-fable-5-1',
    label: 'Fable 5.1',
    description: 'Fable 5.1 · Previous Fable generation',
  },
  {
    id: 'claude-opus-5-6',
    label: 'Opus 5.6',
    description: 'Opus 5.6 · Latest Opus upgrade',
  },
  {
    id: 'claude-opus-5-5',
    label: 'Opus 5.5',
    description: 'Opus 5.5 · Previous Opus generation',
  },
  {
    id: 'claude-sonnet-5-6',
    label: 'Sonnet 5.6',
    description: 'Sonnet 5.6 · Latest Sonnet upgrade',
  },
  {
    id: 'claude-sonnet-5-5',
    label: 'Sonnet 5.5',
    description: 'Sonnet 5.5 · Use the default model',
  },
  {
    id: 'claude-haiku-4-5',
    label: 'Haiku 4.5',
    description: 'Haiku 4.5 · Fastest for quick answers',
  },
];

/**
 * Codex model list
 */
export const CODEX_MODELS: ModelInfo[] = [
  {
    id: 'gpt-6-astra',
    label: 'GPT-6 Astra',
    description: 'New-generation flagship for autonomous computer use and long agentic tasks.',
  },
  {
    id: 'gpt-6.1-sol',
    label: 'GPT-6.1 Sol',
    description: 'GPT-6.1 frontier model for complex professional work.',
  },
  {
    id: 'gpt-6-sol',
    label: 'GPT-6 Sol',
    description: 'GPT-6 frontier model for complex professional work.',
  },
  {
    id: 'gpt-5.6-sol',
    label: 'GPT-5.6 Sol',
    description: 'Frontier model for complex professional work.',
  },
  {
    id: 'gpt-5.6-terra',
    label: 'GPT-5.6 Terra',
    description: 'GPT-5.6 model that balances intelligence and cost.',
  },
  {
    id: 'gpt-6-luna',
    label: 'GPT-6 Luna',
    description: 'GPT-6 model optimized for cost-sensitive workloads.',
  },
  {
    id: 'gpt-5.6-luna',
    label: 'GPT-5.6 Luna',
    description: 'GPT-5.6 model optimized for cost-sensitive workloads.',
  },
  {
    id: 'gpt-5.5',
    label: 'GPT-5.5',
    description: 'Latest frontier model with stronger capabilities.',
  },
];

/**
 * Default model id sent to the Grok ACP CLI via `session/set_model` /
 * `_meta.modelId`. The ACP CLI only accepts real upstream model ids —
 * sentinel values like `grok` / `default` / `(default)` are rejected with
 * "unknown model id", so the bridge (`normalizeGrokModelId`) and the Java
 * side (`normalizeCliModelForProvider`) normalize them to this value.
 *
 * Note: this id goes straight to the upstream API; it does NOT resolve
 * `~/.grok/config.toml` `[model."name"]` profiles the way the legacy
 * `-m <profile>` path did, so custom per-profile base_url/api_key from
 * config.toml may not apply here.
 */
export const GROK_DEFAULT_MODEL_ID = 'grok-4.6';

/**
 * Grok CLI model picker entries.
 * id = model ID passed via ACP session/set_model or _meta.modelId.
 */
export const GROK_MODELS: ModelInfo[] = [
  {
    id: GROK_DEFAULT_MODEL_ID,
    label: 'Grok 4.6',
    description: 'xAI Grok 4.6',
  },
  {
    id: 'grok-3',
    label: 'Grok 3',
    description: 'xAI Grok 3',
  },
  {
    id: 'grok-2',
    label: 'Grok 2',
    description: 'xAI Grok 2',
  },
  {
    id: 'grok-beta',
    label: 'Grok Beta',
    description: 'xAI Grok Beta',
  },
];

/** Kimi CLI default: omit `--model` when empty / auto. */
export const KIMI_DEFAULT_MODEL_ID = 'auto';

export const KIMI_MODELS: ModelInfo[] = [
  {
    id: KIMI_DEFAULT_MODEL_ID,
    label: 'Kimi Auto',
    description: 'Use Kimi CLI default model',
  },
  {
    id: 'kimi-k2.5',
    label: 'Kimi K2.5',
    description: 'Moonshot Kimi coding model',
  },
  {
    id: 'kimi-k3',
    label: 'Kimi K3',
    description: 'Moonshot Kimi K3',
  },
];

/** OpenCode default: omit `--model` so CLI resolves its own default. */
export const OPENCODE_DEFAULT_MODEL_ID = 'opencode-default';

export const OPENCODE_MODELS: ModelInfo[] = [
  {
    id: OPENCODE_DEFAULT_MODEL_ID,
    label: 'OpenCode Default',
    description: 'Use OpenCode CLI default model',
  },
];

/** PI default: omit `--model` so CLI resolves its own default. */
export const PI_DEFAULT_MODEL_ID = 'auto';

export const PI_MODELS: ModelInfo[] = [
  {
    id: PI_DEFAULT_MODEL_ID,
    label: 'PI Auto',
    description: 'Use PI CLI default model',
  },
];

/** OMP default: omit `--model` so CLI resolves its own default. */
export const OMP_DEFAULT_MODEL_ID = 'auto';

export const OMP_MODELS: ModelInfo[] = [
  {
    id: OMP_DEFAULT_MODEL_ID,
    label: 'OMP Auto',
    description: 'Use OMP CLI default model',
  },
];

/**
 * OMP model roles — `omp --model <role>` resolves role names natively.
 * Shown in the mode selector (ModeSelect); selecting a role sets the model
 * to the role id. They deliberately do NOT appear in the model dropdown.
 */
export const OMP_ROLE_MODELS: ModelInfo[] = [
  {
    id: 'smol',
    label: 'Smol (role)',
    description: 'Fast model role — resolved by OMP CLI (--model smol)',
  },
  {
    id: 'slow',
    label: 'Slow (role)',
    description: 'Reasoning model role — resolved by OMP CLI (--model slow)',
  },
  {
    id: 'plan',
    label: 'Plan (role)',
    description: 'Planning model role — resolved by OMP CLI (--model plan)',
  },
];

/**
 * DSH default: skip `session.selectModel` so the host serves whatever the DSH
 * Web UI configured. The runtime catalog (`provider/model` ids) is fetched
 * from the host via `llm.models` — this static entry is the offline fallback.
 */
export const DSH_DEFAULT_MODEL_ID = 'auto';

export const DSH_MODELS: ModelInfo[] = [
  {
    id: DSH_DEFAULT_MODEL_ID,
    label: 'DSH Auto',
    description: 'Use the model configured in the DSH Web UI',
  },
];

/**
 * Gemini default: omit `--model` so the Antigravity CLI resolves its own
 * default. There is no advertised default slug to hardcode — and a fabricated
 * one could send a wrong-vendor model — so 'auto' is the offline fallback's
 * single entry (the real catalog is fetched live from `agy models`).
 */
export const GEMINI_DEFAULT_MODEL_ID = 'auto';

export const GEMINI_MODELS: ModelInfo[] = [
  {
    id: GEMINI_DEFAULT_MODEL_ID,
    label: 'Default (CLI)',
    description: 'Use the Antigravity CLI default model',
  },
];

/** No DSH agent preset: use the default headless composition. */
export const DSH_PRESET_NONE = '';

export interface DshPresetOption {
  id: string;
  label?: string;
  labelKey?: string;
  descriptionKey?: string;
}

export const DSH_PRESETS: DshPresetOption[] = [
  { id: DSH_PRESET_NONE, labelKey: 'dshPresets.none.label', descriptionKey: 'dshPresets.none.description' },
  { id: 'standard', labelKey: 'dshPresets.standard.label', descriptionKey: 'dshPresets.standard.description' },
  { id: 'code', labelKey: 'dshPresets.code.label', descriptionKey: 'dshPresets.code.description' },
  { id: 'minimal', labelKey: 'dshPresets.minimal.label', descriptionKey: 'dshPresets.minimal.description' },
  { id: 'cordis', labelKey: 'dshPresets.cordis.label', descriptionKey: 'dshPresets.cordis.description' },
];

export const getUserDshPresetOptions = (): DshPresetOption[] => {
  const injected = window.__INITIAL_DSH_PRESETS__;
  if (!Array.isArray(injected)) return [];
  const curated = new Set(DSH_PRESETS.map((preset) => preset.id));
  return injected
    .filter((id): id is string => typeof id === 'string' && id.trim() !== '' && !curated.has(id))
    .map((id) => ({ id, label: id, descriptionKey: 'dshPresets.user.description' }));
};

export type DshPreset = string;

export const isValidDshPreset = (value: unknown): value is DshPreset =>
  typeof value === 'string'
  && (DSH_PRESETS.some((preset) => preset.id === value)
    || getUserDshPresetOptions().some((preset) => preset.id === value));

/** OMP approval mode: `default` defers to OMP's own `tools.approvalMode` setting. */
export type OmpApprovalMode = 'default' | 'always-ask' | 'write' | 'yolo';

export const OMP_APPROVAL_DEFAULT: OmpApprovalMode = 'default';

export interface OmpApprovalOption {
  id: OmpApprovalMode;
  labelKey: string;
  descriptionKey: string;
  label: string;
  description: string;
  icon: string;
}

export const OMP_APPROVAL_OPTIONS: OmpApprovalOption[] = [
  {
    id: 'default',
    labelKey: 'ompApprovals.default.label',
    descriptionKey: 'ompApprovals.default.description',
    label: 'Default',
    description: "Full auto unless OMP's tools.approvalMode is set",
    icon: 'codicon-circle-outline',
  },
  {
    id: 'always-ask',
    labelKey: 'ompApprovals.alwaysAsk.label',
    descriptionKey: 'ompApprovals.alwaysAsk.description',
    label: 'Ask',
    description: 'Asks before edits and commands',
    icon: 'codicon-shield',
  },
  {
    id: 'write',
    labelKey: 'ompApprovals.write.label',
    descriptionKey: 'ompApprovals.write.description',
    label: 'Auto-approve edits',
    description: 'Asks only before commands',
    icon: 'codicon-edit',
  },
  {
    id: 'yolo',
    labelKey: 'ompApprovals.yolo.label',
    descriptionKey: 'ompApprovals.yolo.description',
    label: 'Full auto',
    description: 'Never asks',
    icon: 'codicon-rocket',
  },
];

export const isValidOmpApprovalMode = (value: unknown): value is OmpApprovalMode =>
  OMP_APPROVAL_OPTIONS.some((option) => option.id === value);

/** MiniMax Code default: omit `--model` so the CLI resolves its own default. */
export const MINIMAX_DEFAULT_MODEL_ID = 'auto';

export const MINIMAX_MODELS: ModelInfo[] = [
  {
    id: MINIMAX_DEFAULT_MODEL_ID,
    label: 'MiniMax Auto',
    description: 'Use MiniMax Code default model',
  },
  {
    id: 'minimax/MiniMax-M2.7',
    label: 'MiniMax M2.7',
    description: 'MiniMax coding model (thinking forced on)',
  },
  {
    id: 'minimax/MiniMax-M2.7-highspeed',
    label: 'MiniMax M2.7 Highspeed',
    description: 'MiniMax low-latency coding model',
  },
  {
    id: 'minimax/MiniMax-M3',
    label: 'MiniMax M3',
    description: 'MiniMax multimodal coding model',
  },
];

/** ZCode default: GLM coding models served by the ZCode app-server. */
export const ZCODE_DEFAULT_MODEL_ID = 'GLM-5.3';

export const ZCODE_MODELS: ModelInfo[] = [
  {
    id: ZCODE_DEFAULT_MODEL_ID,
    label: 'GLM-5.3',
    description: 'ZCode coding model',
  },
  {
    id: 'GLM-5.3-Flash',
    label: 'GLM-5.3 Flash',
    description: 'ZCode fast coding model',
  },
  {
    id: 'GLM-5-Turbo',
    label: 'GLM-5 Turbo',
    description: 'ZCode coding model',
  },
];

/**
 * Available models (backward compatibility)
 */
export const AVAILABLE_MODELS = CLAUDE_MODELS;

/**
 * AI provider information
 */
export interface ProviderInfo {
  id: string;
  label: string;
  icon: string;
  enabled: boolean;
}

/**
 * Available AI providers
 */
export const AVAILABLE_PROVIDERS: ProviderInfo[] = [
  { id: 'claude', label: 'Claude Code', icon: 'codicon-terminal', enabled: true },
  { id: 'codex', label: 'Codex', icon: 'codicon-terminal', enabled: true },
  { id: 'grok', label: 'Grok CLI', icon: 'codicon-terminal', enabled: true },
  { id: 'kimi', label: 'Kimi CLI', icon: 'codicon-terminal', enabled: true },
  { id: 'opencode', label: 'OpenCode', icon: 'codicon-terminal', enabled: true },
  { id: 'pi', label: 'PI CLI', icon: 'codicon-terminal', enabled: true },
  { id: 'omp', label: 'OMP CLI', icon: 'codicon-terminal', enabled: true },
  { id: 'dsh', label: 'DeepSeek Harness', icon: 'codicon-terminal', enabled: true },
  { id: 'gemini', label: 'Antigravity CLI', icon: 'codicon-terminal', enabled: true },
  { id: 'minimax', label: 'MiniMax Code', icon: 'codicon-terminal', enabled: true },
  { id: 'zcode', label: 'ZCode', icon: 'codicon-terminal', enabled: true },
];

/**
 * Claude models that support adaptive thinking with effort parameter.
 * Based on: https://code.claude.com/docs/en/model-config#adjust-effort-level
 */
export const EFFORT_SUPPORTED_CLAUDE_MODELS = new Set([
  'claude-fable-5-2',
  'claude-fable-5-1',
  'claude-fable-5',
  'claude-opus-5-6',
  'claude-opus-5-5',
  'claude-opus-5',
  'claude-opus-4-8',
  'claude-opus-4-6',
  'claude-opus-4-6[1m]',
  'claude-sonnet-5-6',
  'claude-sonnet-5-5',
  'claude-sonnet-5',
  'claude-sonnet-4-7',
  'claude-sonnet-4-6',
]);

/**
 * Claude models that additionally support the 'xhigh' effort level.
 */
export const XHIGH_EFFORT_CLAUDE_MODELS = new Set([
  'claude-sonnet-5-6',
  'claude-sonnet-5-5',
  'claude-fable-5-2',
  'claude-fable-5-1',
  'claude-fable-5',
  'claude-opus-5-6',
  'claude-opus-5-5',
  'claude-opus-5',
  'claude-opus-4-8',
]);

/**
 * Claude models that support the 'max' effort level.
 */
export const MAX_EFFORT_CLAUDE_MODELS = new Set([
  'claude-fable-5-2',
  'claude-fable-5-1',
  'claude-fable-5',
  'claude-opus-5-6',
  'claude-opus-5-5',
  'claude-opus-5',
  'claude-opus-4-8',
  'claude-opus-4-6',
  'claude-opus-4-6[1m]',
  'claude-sonnet-5-6',
  'claude-sonnet-5-5',
  'claude-sonnet-5',
  'claude-sonnet-4-7',
  'claude-sonnet-4-6',
]);

export function codexModelSupportsMaxEffort(modelId: string): boolean {
  return modelId.trim().toLowerCase().includes('gpt-5.6') || modelId.trim().toLowerCase().includes('gpt-6');
}

/**
 * Reasoning Effort (thinking depth)
 * Controls the depth of reasoning for AI models
 * Claude API values: low, medium, high, xhigh, max
 * Codex values follow model/list capabilities, including native Ultra delegation.
 * Grok CLI values: low, medium, high, xhigh
 */
export type ReasoningEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra';

/**
 * Codex execution speed mode.
 * Standard uses Codex defaults; Fast maps to service_tier=fast at send time.
 */
export type CodexFastMode = 'normal' | 'fast';

/** Which key combination sends the message: plain Enter, or Cmd/Ctrl+Enter. */
export type SendShortcut = 'enter' | 'cmdEnter';

/**
 * Reasoning level information
 */
export interface ReasoningInfo {
  id: ReasoningEffort;
  label: string;
  icon: string;
  description?: string;
}

/**
 * Available reasoning levels
 */
export const REASONING_LEVELS: ReasoningInfo[] = [
  {
    id: 'low',
    label: 'Low',
    icon: 'codicon-circle-small',
    description: 'Quick responses with basic reasoning',
  },
  {
    id: 'medium',
    label: 'Medium',
    icon: 'codicon-circle-filled',
    description: 'Balanced thinking with moderate token savings',
  },
  {
    id: 'high',
    label: 'High',
    icon: 'codicon-circle-large-filled',
    description: 'Deep reasoning for complex tasks (default)',
  },
  {
    id: 'xhigh',
    label: 'XHigh',
    icon: 'codicon-flame',
    description: 'Extra deep reasoning for demanding tasks',
  },
  {
    id: 'max',
    label: 'Max',
    icon: 'codicon-rocket',
    description: 'Maximum reasoning depth',
  },
  {
    id: 'ultra',
    label: 'Ultra',
    icon: 'codicon-organization',
    description: 'Maximum reasoning with automatic task delegation',
  },
];

// ============================================================
// Usage Types
// ============================================================

/**
 * Usage information
 */
export interface UsageInfo {
  /** Usage percentage (0-100) */
  percentage: number;
  /** Used amount */
  used?: number;
  /** Total amount */
  total?: number;
}

// ============================================================
// Component Ref Handle Types
// ============================================================

/**
 * ChatInputBox imperative API
 * Used for performance optimization - uncontrolled mode with imperative access
 */
export interface ChatInputBoxHandle {
  /** Get current input text content */
  getValue: (spans?: FileTagSpan[]) => string;
  /** Set input text content */
  setValue: (value: string, fileReferences?: Record<string, string>, spans?: FileTagSpan[]) => void;
  /** Focus the input element */
  focus: () => void;
  /** Clear input content */
  clear: () => void;
  /** Check if input has content */
  hasContent: () => boolean;
  /** Get file tags from input (for Codex context injection) */
  getFileTags: () => FileTagInfo[];
  /** Get the draft attachments currently staged on the input */
  getAttachments: () => Attachment[];
  /**
   * Replace the draft attachments (used to restore a queued message for
   * editing). Returns false when attachments are externally controlled, so the
   * caller can tell the user that nothing was restored.
   */
  setAttachments: (attachments: Attachment[]) => boolean;
  /**
   * Whether `setAttachments` can take attachments at all — false when the
   * parent owns them. Lets a caller vet a restore before it removes anything.
   */
  canApplyAttachments: () => boolean;
  /**
   * Whether a pasted image is still on its way into the draft. `setValue`
   * cancels such a paste, so a caller that merges into the draft waits first.
   */
  hasPendingImagePastes: () => boolean;
}

// ============================================================
// Component Props Types
// ============================================================

/**
 * ChatInputBox component props
 */
export interface ChatInputBoxProps {
  /** Whether loading */
  isLoading?: boolean;
  /** Tasks that remain stoppable between replies while sending is available. */
  backgroundTaskCount?: number;
  /** Current model */
  selectedModel?: string;
  /** Current permission mode */
  permissionMode?: PermissionMode;
  /** Current provider */
  currentProvider?: string;
  /** Whether the installed Codex SDK supports native auto review */
  codexNativeAutoReviewAvailable?: boolean;
  /** Usage percentage */
  usagePercentage?: number;
  /** Used context tokens */
  usageUsedTokens?: number;
  /** Maximum context tokens */
  usageMaxTokens?: number;
  /** Whether to show usage */
  showUsage?: boolean;
  /** Whether always thinking is enabled */
  alwaysThinkingEnabled?: boolean;
  /** Attachment list */
  attachments?: Attachment[];
  /** Placeholder text */
  placeholder?: string;
  /** Whether disabled */
  disabled?: boolean;
  /** Controlled mode: input content */
  value?: string;

  /** Current active file */
  activeFile?: string;
  /** Selected lines info (e.g., "L10-20") */
  selectedLines?: string;

  /** Clear context callback */
  onClearContext?: () => void;
  /** Remove code snippet callback */
  onRemoveCodeSnippet?: (id: string) => void;

  // Event callbacks
  /** Submit message */
  onSubmit?: (content: string, attachments?: Attachment[], metadata?: QueueMessageMetadata, target?: 'outgoing') => void;
  /** Stop generation */
  onStop?: () => void;
  /** Input change */
  onInput?: (content: string) => void;
  /** Add attachment */
  onAddAttachment?: (files: FileList) => void;
  /** Remove attachment */
  onRemoveAttachment?: (id: string) => void;
  /** Switch mode */
  onModeSelect?: (mode: PermissionMode) => void;
  /** Switch model */
  onModelSelect?: (modelId: string) => void;
  /** Switch provider */
  onProviderSelect?: (providerId: string) => void;
  /** Current reasoning effort */
  reasoningEffort?: ReasoningEffort;
  /** Switch reasoning effort callback */
  onReasoningChange?: (effort: ReasoningEffort) => void;
  /** Claude native workflow mode, independent of reasoning effort. */
  claudeUltracode?: boolean;
  onClaudeUltracodeChange?: (enabled: boolean) => void;
  /** Codex speed mode */
  codexFastMode?: CodexFastMode;
  /** DSH agent preset */
  dshPreset?: string;
  /** Switch Codex speed mode callback */
  onCodexFastModeChange?: (mode: CodexFastMode) => void;
  /** Switch DSH agent preset callback */
  onDshPresetChange?: (preset: string) => void;
  /** OMP approval mode */
  ompApprovalMode?: OmpApprovalMode;
  /** Switch OMP approval mode callback */
  onOmpApprovalModeChange?: (mode: OmpApprovalMode) => void;
  /** Toggle thinking mode */
  onToggleThinking?: (enabled: boolean) => void;
  /** Whether streaming is enabled */
  streamingEnabled?: boolean;
  /** Toggle streaming */
  onStreamingEnabledChange?: (enabled: boolean) => void;

  /** Send shortcut setting: 'enter' = Enter sends | 'cmdEnter' = Cmd/Ctrl+Enter sends */
  sendShortcut?: SendShortcut;

  /** Currently selected agent */
  selectedAgent?: SelectedAgent | null;
  /** Select agent callback */
  onAgentSelect?: (agent: SelectedAgent | null) => void;
  /** Clear agent callback */
  onClearAgent?: () => void;
  /** Open agent settings callback */
  onOpenAgentSettings?: () => void;
  /** Open prompt settings callback */
  onOpenPromptSettings?: () => void;
  /** Open model settings (navigate to provider management to add models) */
  onOpenModelSettings?: () => void;
  /** Open CLI management settings (Settings → Providers → CLI) */
  onOpenCliSettings?: () => void;

  /** Whether has messages (for rewind button display) */
  hasMessages?: boolean;
  /** Rewind file callback */
  onRewind?: () => void;

  /** Whether StatusPanel is expanded */
  statusPanelExpanded?: boolean;
  /** Toggle StatusPanel expand/collapse */
  onToggleStatusPanel?: () => void;

  /** SDK installed status (disable input when not installed) */
  sdkInstalled?: boolean;
  /** SDK status loading state */
  sdkStatusLoading?: boolean;
  /** SDK status query failed; chat remains available until the user retries */
  sdkStatusError?: boolean;
  /** Retry SDK status query callback */
  onRetrySdkStatus?: () => void;
  /** Go to install SDK callback */
  onInstallSdk?: () => void;
  /** Show toast message */
  addToast?: (message: string, type: 'info' | 'success' | 'warning' | 'error') => void;

  /** Message queue items */
  messageQueue?: QueuedMessage[];
  /** Recovery actions can be available before any messages are queued. */
  queueNotice?: React.ReactNode;
  /** Remove message from queue callback */
  onRemoveFromQueue?: (id: string) => void;
  /** Send the selected message now, interrupting any active turn. */
  onSendFromQueue?: (id: string) => void;
  /**
   * Edit queued message callback: removes the message from the queue and
   * restores its content and attachments into the input draft.
   */
  onEditFromQueue?: (id: string) => void;
  /** Reorder message queue callback (orderedIds[0] executes first) */
  onReorderQueue?: (orderedIds: string[]) => void;
  /** Put a `steered-failed` row back in the queue as `queued` (in place) */
  onRequeue?: (id: string) => void;
  /** Inject a queued row into the running turn */
  onSteer?: (id: string) => void;
  /** Whether the live runtime accepts steers (capability gate, design §2.1) */
  canSteer?: boolean;

  /** Whether auto open file is enabled */
  autoOpenFileEnabled?: boolean;
  /** Toggle auto open file enabled */
  onAutoOpenFileEnabledChange?: (enabled: boolean) => void;
  /** Whether long context (1M) is enabled */
  longContextEnabled?: boolean;
  /** Toggle long context callback */
  onLongContextChange?: (enabled: boolean) => void;
}

/**
 * ButtonArea component props
 */
export interface ButtonAreaProps {
  /** Whether submit disabled */
  disabled?: boolean;
  /** Whether has input content */
  hasInputContent?: boolean;
  /** Whether in conversation */
  isLoading?: boolean;
  /** Stop action offered in place of the disabled Send button between replies. */
  backgroundStopLabel?: string;
  /** Whether enhancing prompt */
  isEnhancing?: boolean;
  /** Current model */
  selectedModel?: string;
  /** Current mode */
  permissionMode?: PermissionMode;
  /** Current provider */
  currentProvider?: string;
  /** Whether the installed Codex SDK supports native auto review */
  codexNativeAutoReviewAvailable?: boolean;
  /** Current reasoning effort */
  reasoningEffort?: ReasoningEffort;
  /** Claude native workflow mode, independent of reasoning effort. */
  claudeUltracode?: boolean;
  onClaudeUltracodeChange?: (enabled: boolean) => void;
  /** Codex speed mode */
  codexFastMode?: CodexFastMode;
  /** DSH agent preset */
  dshPreset?: string;
  /** OMP approval mode */
  ompApprovalMode?: OmpApprovalMode;

  // Event callbacks
  onSubmit?: () => void;
  onStop?: () => void;
  onModeSelect?: (mode: PermissionMode) => void;
  onModelSelect?: (modelId: string) => void;
  onProviderSelect?: (providerId: string) => void;
  /** Switch reasoning effort callback */
  onReasoningChange?: (effort: ReasoningEffort) => void;
  /** Switch Codex speed mode callback */
  onCodexFastModeChange?: (mode: CodexFastMode) => void;
  /** Switch DSH agent preset callback */
  onDshPresetChange?: (preset: string) => void;
  /** Switch OMP approval mode callback */
  onOmpApprovalModeChange?: (mode: OmpApprovalMode) => void;
  /** Enhance prompt callback */
  onEnhancePrompt?: () => void;
  /** Whether always thinking enabled */
  alwaysThinkingEnabled?: boolean;
  /** Toggle thinking mode */
  onToggleThinking?: (enabled: boolean) => void;
  /** Whether streaming enabled */
  streamingEnabled?: boolean;
  /** Toggle streaming */
  onStreamingEnabledChange?: (enabled: boolean) => void;
  /** Currently selected agent */
  selectedAgent?: SelectedAgent | null;
  /** Agent selection callback */
  onAgentSelect?: (agent: SelectedAgent) => void;
  /** Clear agent callback */
  onClearAgent?: () => void;
  /** Open agent settings callback */
  onOpenAgentSettings?: () => void;
  /** Navigate to model management to add models */
  onAddModel?: () => void;
  /** Open CLI management settings (Settings → Providers → CLI) */
  onOpenCliSettings?: () => void;
  /** Whether long context (1M) is enabled */
  longContextEnabled?: boolean;
  /** Toggle long context callback */
  onLongContextChange?: (enabled: boolean) => void;
  /** Surface transient notices (e.g. a vanished model selection) as toasts. */
  addToast?: (message: string, type: 'info' | 'success' | 'warning' | 'error') => void;
}

/**
 * Dropdown component props
 */
export interface DropdownProps {
  /** Whether visible */
  isVisible: boolean;
  /** Position information */
  position: DropdownPosition | null;
  /** Width */
  width?: number;
  /** Y offset */
  offsetY?: number;
  /** X offset */
  offsetX?: number;
  /** Selected index */
  selectedIndex?: number;
  /** Close callback */
  onClose?: () => void;
  /** Children */
  children: React.ReactNode;
}

/**
 * TokenIndicator component props
 */
export interface TokenIndicatorProps {
  /** Percentage (0-100) */
  percentage: number;
  /** Size */
  size?: number;
  /** Used context tokens */
  usedTokens?: number;
  /** Maximum context tokens */
  maxTokens?: number;
}

/**
 * AttachmentList component props
 */
export interface AttachmentListProps {
  /** Attachment list */
  attachments: Attachment[];
  /** Remove attachment callback */
  onRemove?: (id: string) => void;
  /** Preview image callback */
  onPreview?: (attachment: Attachment) => void;
}

/**
 * DropdownItem component props
 */
export interface DropdownItemProps {
  /** Item data */
  item: DropdownItemData;
  /** Whether highlighted */
  isActive?: boolean;
  /** Click callback */
  onClick?: () => void;
  /** Mouse enter callback */
  onMouseEnter?: () => void;
}

// ============================================================
// Message Queue Types
// ============================================================

/**
 * Queued message item
 * When AI is processing (loading), new messages are queued here
 */
export interface QueuedMessage {
  /** Unique identifier */
  id: string;
  /** Message content */
  content: string;
  /** Attachments (optional) */
  attachments?: Attachment[];
  /** Timestamp when queued */
  queuedAt: number;
}
