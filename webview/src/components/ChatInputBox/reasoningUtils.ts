import { useEffect, useSyncExternalStore } from 'react';
import {
  getClaudeModelMappingPending,
  readClaudeModelMapping,
  subscribeClaudeModelMappingPending,
} from '../../utils/claudeModelMapping';
import { MODEL_ID_TO_MAPPING_KEY } from './modelLabelUtils';
import {
  EFFORT_SUPPORTED_CLAUDE_MODELS,
  MAX_EFFORT_CLAUDE_MODELS,
  REASONING_LEVELS,
  XHIGH_EFFORT_CLAUDE_MODELS,
  codexModelSupportsMaxEffort,
  strip1MContextSuffix,
  type ModelInfo,
  type ReasoningEffort,
  type ReasoningInfo,
} from './types';

function resolveClaudeEffortModel(selectedModel?: string): { id: string; gateway: boolean } {
  const id = strip1MContextSuffix(selectedModel?.trim()).toLowerCase();
  const prefix = 'ccs-claude-';
  if (id.startsWith(prefix)) {
    const separator = id.indexOf('--', prefix.length);
    if (separator > prefix.length && separator + 2 < id.length) {
      // Decode only for capability checks; the request keeps the full route id.
      return { id: id.slice(separator + 2), gateway: true };
    }
  }
  return { id, gateway: false };
}

function hasConfiguredClaudeMapping(selectedModel?: string): boolean {
  const mapping = readClaudeModelMapping();
  const normalized = strip1MContextSuffix(selectedModel?.trim()).toLowerCase();
  const key = Object.hasOwn(MODEL_ID_TO_MAPPING_KEY, normalized) ? MODEL_ID_TO_MAPPING_KEY[normalized] : undefined;
  return !!((key && mapping[key]?.trim()) || mapping.main?.trim());
}

type ClaudeCapabilityFlag =
  | 'effort'
  | 'low_effort'
  | 'medium_effort'
  | 'high_effort'
  | 'xhigh_effort'
  | 'max_effort';

interface ClaudeCapabilityRule {
  pattern: string;
  prefix: boolean;
  flags: Array<{ flag: ClaudeCapabilityFlag; enabled: boolean }>;
}

const CAPABILITY_FLAG_NAMES: Record<string, ClaudeCapabilityFlag> = {
  effort: 'effort',
  low: 'low_effort',
  medium: 'medium_effort',
  high: 'high_effort',
  xhigh: 'xhigh_effort',
  max: 'max_effort',
  low_effort: 'low_effort',
  medium_effort: 'medium_effort',
  high_effort: 'high_effort',
  xhigh_effort: 'xhigh_effort',
  max_effort: 'max_effort',
};

const BASE_CAPABILITY_LEVELS: ReasoningEffort[] = ['low', 'medium', 'high'];

const FLAG_LEVEL: Partial<Record<ClaudeCapabilityFlag, ReasoningEffort>> = {
  low_effort: 'low',
  medium_effort: 'medium',
  high_effort: 'high',
  xhigh_effort: 'xhigh',
  max_effort: 'max',
};

/** undefined: no declaration; null: effort explicitly disabled; Set: declared levels. */
type ClaudeCapabilityLevels = Set<ReasoningEffort> | null | undefined;

function normalizeClaudeCapabilityModelId(value: string): string {
  return strip1MContextSuffix(value.trim()).toLowerCase();
}

/**
 * CLAUDE_CODE_MODEL_CAPABILITIES is a declaration-order list of
 * `<pattern>=<flags>` rules. A trailing `*` makes the pattern a prefix; a bare
 * `*` matches every model. A `-` prefix explicitly disables a flag, while an
 * omitted flag leaves the earlier answer unchanged.
 */
let cachedCapabilitiesRaw: string | undefined;
let cachedCapabilitiesRules: ClaudeCapabilityRule[] = [];

function parseClaudeModelCapabilities(raw?: unknown): ClaudeCapabilityRule[] {
  const value = typeof raw === 'string' ? raw : '';
  if (value === cachedCapabilitiesRaw) return cachedCapabilitiesRules;
  cachedCapabilitiesRaw = value;
  if (!value.trim()) {
    cachedCapabilitiesRules = [];
    return cachedCapabilitiesRules;
  }
  const rules: ClaudeCapabilityRule[] = [];
  for (const part of value.split(';')) {
    const separator = part.indexOf('=');
    if (separator < 0) continue;
    const rawPattern = normalizeClaudeCapabilityModelId(part.slice(0, separator));
    if (!rawPattern) continue;
    const prefix = rawPattern.endsWith('*');
    const pattern = prefix && rawPattern !== '*' ? rawPattern.slice(0, -1) : rawPattern;
    const flags: ClaudeCapabilityRule['flags'] = [];
    for (const token of part.slice(separator + 1).split(',')) {
      const normalized = token.trim().toLowerCase();
      if (!normalized) continue;
      const disabled = normalized.startsWith('-');
      const name = disabled ? normalized.slice(1) : normalized;
      const flag = Object.hasOwn(CAPABILITY_FLAG_NAMES, name) ? CAPABILITY_FLAG_NAMES[name] : undefined;
      if (flag) flags.push({ flag, enabled: !disabled });
    }
    if (flags.length > 0) rules.push({ pattern, prefix, flags });
  }
  cachedCapabilitiesRules = rules;
  return cachedCapabilitiesRules;
}

function capabilityRuleMatches(rule: ClaudeCapabilityRule, id: string): boolean {
  if (rule.pattern === '*') return true;
  return rule.prefix ? id.startsWith(rule.pattern) : id === rule.pattern;
}

/** Mirror Node's routing: family mapping, then ANTHROPIC_MODEL, then the id itself. */
function capabilityModelIds(selectedModel?: string): string[] {
  if (!selectedModel?.trim()) return [];
  const normalized = normalizeClaudeCapabilityModelId(selectedModel);
  const decoded = resolveClaudeEffortModel(selectedModel);
  const ids = new Set<string>([normalized]);
  // A cc-switch route already selects its real model; settings cannot remap it.
  if (decoded.gateway) {
    ids.add(decoded.id);
    return [...ids].filter(Boolean);
  }
  const mapping = readClaudeModelMapping();
  const key = Object.hasOwn(MODEL_ID_TO_MAPPING_KEY, normalized) ? MODEL_ID_TO_MAPPING_KEY[normalized] : undefined;
  const mapped = key ? mapping[key]?.trim() : undefined;
  if (mapped) ids.add(normalizeClaudeCapabilityModelId(mapped));
  if (mapping.main?.trim() && /fable|opus|haiku|sonnet/.test(normalized)) {
    ids.add(normalizeClaudeCapabilityModelId(mapping.main.trim()));
  }
  return [...ids].filter(Boolean);
}

/** CLAUDE_CODE_MODEL_CAPABILITIES: given by a local gateway for custom model ids. */
function resolveClaudeCapabilities(selectedModel?: string): ClaudeCapabilityLevels {
  const rules = parseClaudeModelCapabilities(readClaudeModelMapping().modelCapabilities);
  if (rules.length === 0) return undefined;
  const ids = capabilityModelIds(selectedModel);
  if (ids.length === 0) return undefined;
  const flags: Partial<Record<ClaudeCapabilityFlag, boolean>> = {};
  let matched = false;
  for (const rule of rules) {
    if (!ids.some(id => capabilityRuleMatches(rule, id))) continue;
    matched = true;
    for (const { flag, enabled } of rule.flags) flags[flag] = enabled;
  }
  if (!matched) return undefined;
  if (flags.effort === false) return null;
  const levels = new Set<ReasoningEffort>();
  if (flags.effort === true) {
    for (const level of BASE_CAPABILITY_LEVELS) levels.add(level);
  } else if (!Object.values(flags).some(Boolean)) {
    // Only disables declared: keep the model's native levels minus those flags.
    for (const level of BASE_CAPABILITY_LEVELS) levels.add(level);
    if (XHIGH_EFFORT_CLAUDE_MODELS.has(ids[0])) levels.add('xhigh');
    if (MAX_EFFORT_CLAUDE_MODELS.has(ids[0])) levels.add('max');
  }
  for (const flag of Object.keys(flags) as ClaudeCapabilityFlag[]) {
    const level = FLAG_LEVEL[flag];
    if (!level) continue;
    if (flags[flag]) levels.add(level);
    else levels.delete(level);
  }
  return levels.size > 0 ? levels : null;
}

export function claudeModelAllowsEffort(selectedModel?: string): boolean {
  const capabilities = resolveClaudeCapabilities(selectedModel);
  if (capabilities === null) return false;
  const { id, gateway } = resolveClaudeEffortModel(selectedModel);
  // cc-switch routes, configured mappings and gateway-declared capabilities are
  // user-controlled. Forward the selected effort rather than infer capabilities
  // from a client-side alias.
  return gateway
    || hasConfiguredClaudeMapping(selectedModel)
    || capabilities !== undefined
    || EFFORT_SUPPORTED_CLAUDE_MODELS.has(id);
}

export function isReasoningVisible(currentProvider?: string, selectedModel?: string): boolean {
  // Gemini hides the generic effort row: its tiers live inside the model
  // entries themselves (family+effort is one slug), so a standalone effort
  // selector would offer combinations the CLI cannot run.
  if (currentProvider === 'gemini') {
    return false;
  }
  return currentProvider !== 'claude' || !selectedModel || claudeModelAllowsEffort(selectedModel);
}

/** Catalog data omp effort levels are derived from; passed in, never read from a global. */
export interface OmpReasoningCatalog {
  models: ModelInfo[];
  roles: ModelInfo[];
}

/**
 * Levels the selected omp model offers, or null when nothing is known
 * (auto, unresolved role, model without the field, empty intersection).
 * A role id resolves through its selector (`provider/model[:level]`).
 */
function resolveOmpLevelIds(selectedModel: string | undefined, catalog: OmpReasoningCatalog | undefined): Set<ReasoningEffort> | null {
  if (!selectedModel || !catalog) return null;
  const role = catalog.roles.find((item) => item.id === selectedModel);
  // Exact match first: a model id may itself contain ':' (e.g. a local tag).
  const roleSelector = role?.description ?? '';
  const findModel = (id: string) => catalog.models.find((model) => model.id === id);
  const target = role
    ? findModel(roleSelector) ?? findModel(roleSelector.replace(/:[^:/]*$/, ''))
    : findModel(selectedModel);
  const efforts = target?.supportedReasoningEfforts;
  if (!efforts) return null;
  const supported = new Set<ReasoningEffort>(
    REASONING_LEVELS.filter((level) => efforts.includes(level.id)).map((level) => level.id),
  );
  return supported.size > 0 ? supported : null;
}

export function getAvailableReasoningLevels(
  currentProvider?: string,
  selectedModel?: string,
  ompCatalog?: OmpReasoningCatalog,
  supportedReasoningEfforts?: readonly string[],
): ReasoningInfo[] {
  const ompLevelIds = currentProvider === 'omp' ? resolveOmpLevelIds(selectedModel, ompCatalog) : null;
  const { id: claudeModel, gateway } = resolveClaudeEffortModel(selectedModel);
  const configuredEffort = gateway || (currentProvider === 'claude' && hasConfiguredClaudeMapping(selectedModel));
  const claudeCapabilities = currentProvider === 'claude' ? resolveClaudeCapabilities(selectedModel) : undefined;
  return REASONING_LEVELS.filter((level) => {
    // Ultra is a native Codex delegation effort, never a Claude effort alias.
    // The live model catalog is authoritative (even within a model family).
    if (currentProvider === 'codex' && supportedReasoningEfforts) {
      return supportedReasoningEfforts.includes(level.id);
    }
    if (level.id === 'ultra') return false;
    if (currentProvider === 'grok') {
      return level.id === 'low' || level.id === 'medium' || level.id === 'high' || level.id === 'xhigh';
    }
    if (currentProvider === 'codex') {
      return level.id !== 'max' || (selectedModel !== undefined && codexModelSupportsMaxEffort(selectedModel));
    }
    if (currentProvider === 'omp' && ompLevelIds) {
      return ompLevelIds.has(level.id);
    }
    // An omp model the catalog does not describe gets what the other CLI providers get.
    if (currentProvider !== 'claude') {
      return level.id !== 'max';
    }
    if (claudeCapabilities === null) return false;
    if (claudeCapabilities) {
      return claudeCapabilities.has(level.id);
    }
    if (configuredEffort) {
      return true;
    }
    if (!selectedModel) {
      return true;
    }
    if (level.id === 'xhigh') {
      return XHIGH_EFFORT_CLAUDE_MODELS.has(claudeModel);
    }
    if (level.id === 'max') {
      return MAX_EFFORT_CLAUDE_MODELS.has(claudeModel);
    }
    return true;
  });
}

export function resolveCurrentReasoningLevel(
  value: ReasoningEffort,
  availableLevels: ReasoningInfo[],
): ReasoningInfo | undefined {
  return availableLevels.find((level) => level.id === value)
    || availableLevels.find((level) => level.id === 'high')
    || availableLevels[availableLevels.length - 2]
    || availableLevels[0];
}

/**
 * The level omp runs with for a stored effort: the effort itself when the model
 * offers it, else the next lower level the model has, else its lowest one.
 * `omp --thinking` resolves a level the same way, so the stored effort is sent
 * unchanged and this is what the user gets.
 */
export function resolveOmpReasoningLevel(
  value: ReasoningEffort,
  availableLevels: ReasoningInfo[],
): ReasoningInfo | undefined {
  const valueRank = REASONING_LEVELS.findIndex((level) => level.id === value);
  const atOrBelow = availableLevels.filter(
    (candidate) => REASONING_LEVELS.findIndex((level) => level.id === candidate.id) <= valueRank,
  );
  return atOrBelow[atOrBelow.length - 1] ?? availableLevels[0];
}

export function useReasoningEffortGuard(
  value: ReasoningEffort,
  onChange: (effort: ReasoningEffort) => void,
  selectedModel?: string,
  currentProvider?: string,
  ompCatalog?: OmpReasoningCatalog,
  supportedReasoningEfforts?: readonly string[],
  reasoningCapabilitiesUnconfirmed = false,
): {
  isVisible: boolean;
  availableLevels: ReasoningInfo[];
  currentLevel: ReasoningInfo | undefined;
} {
  const isVisible = isReasoningVisible(currentProvider, selectedModel);
  const mappingPending = useSyncExternalStore(subscribeClaudeModelMappingPending, getClaudeModelMappingPending);
  const capabilitiesPending = currentProvider === 'claude' && mappingPending;
  // Mapping changes can keep the same Sonnet/Opus alias. Re-evaluate on every
  // render so switching cc-switch modes does not retain an old filtered list.
  const availableLevels = getAvailableReasoningLevels(currentProvider, selectedModel, ompCatalog, supportedReasoningEfforts);
  // The effort is one value shared by every provider. omp's levels differ per
  // model and omp resolves a missing one itself, so its selector shows the
  // outcome and leaves the stored effort alone: rewriting it would also change
  // the level of whatever provider the user switches to next.
  const isOmp = currentProvider === 'omp';
  // Only a successful catalog can disprove a restored Ultra preference.
  // Loading errors/timeouts keep intent intact without permitting an unverified send.
  const awaitingUltraCapability = currentProvider === 'codex'
    && value === 'ultra' && supportedReasoningEfforts === undefined && reasoningCapabilitiesUnconfirmed;
  const currentLevel = awaitingUltraCapability
    ? REASONING_LEVELS.find(level => level.id === value)
    : isOmp
      ? resolveOmpReasoningLevel(value, availableLevels)
      : capabilitiesPending
        // Keep the stored effort while the supplier's capabilities are still
        // loading; a global mapping must not provisionally rewrite it.
        ? REASONING_LEVELS.find(level => level.id === value) ?? resolveCurrentReasoningLevel(value, availableLevels)
        : resolveCurrentReasoningLevel(value, availableLevels);

  useEffect(() => {
    if (awaitingUltraCapability || capabilitiesPending || isOmp || !isVisible
      || availableLevels.some((level) => level.id === value)) {
      return;
    }
    if (currentLevel) {
      onChange(currentLevel.id);
    }
  }, [availableLevels, awaitingUltraCapability, capabilitiesPending, currentLevel, isOmp, isVisible, onChange, value]);

  return { isVisible, availableLevels, currentLevel };
}
