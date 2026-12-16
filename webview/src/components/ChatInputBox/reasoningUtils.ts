import { useEffect } from 'react';
import { readClaudeModelMapping } from '../../utils/claudeModelMapping';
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
  const key = MODEL_ID_TO_MAPPING_KEY[strip1MContextSuffix(selectedModel?.trim()).toLowerCase()];
  return !!((key && mapping[key]?.trim()) || mapping.main?.trim());
}

interface ClaudeCapabilityEntry {
  pattern: string;
  prefix: boolean;
  levels: Set<ReasoningEffort>;
}

const BASE_CAPABILITY_LEVELS: ReasoningEffort[] = ['low', 'medium', 'high'];
const CAPABILITY_LEVEL_TOKENS: Record<string, ReasoningEffort> = {
  low: 'low',
  medium: 'medium',
  high: 'high',
  xhigh: 'xhigh',
  max: 'max',
  low_effort: 'low',
  medium_effort: 'medium',
  high_effort: 'high',
  xhigh_effort: 'xhigh',
  max_effort: 'max',
};

function normalizeClaudeCapabilityModelId(value: string): string {
  return strip1MContextSuffix(value.trim()).toLowerCase();
}

function parseClaudeModelCapabilities(raw?: string): ClaudeCapabilityEntry[] {
  if (!raw?.trim()) return [];
  const entries: ClaudeCapabilityEntry[] = [];
  for (const part of raw.split(';')) {
    const separator = part.indexOf('=');
    if (separator <= 0) continue;
    const rawPattern = normalizeClaudeCapabilityModelId(part.slice(0, separator));
    const prefix = rawPattern.endsWith('*');
    const pattern = (prefix ? rawPattern.slice(0, -1) : rawPattern).trim();
    if (!pattern) continue;
    const levels = new Set<ReasoningEffort>();
    for (const token of part.slice(separator + 1).split(',')) {
      const normalized = token.trim().toLowerCase();
      if (!normalized) continue;
      if (normalized === 'effort') {
        for (const level of BASE_CAPABILITY_LEVELS) levels.add(level);
      } else {
        const level = CAPABILITY_LEVEL_TOKENS[normalized];
        if (level) levels.add(level);
      }
    }
    if (levels.size > 0) entries.push({ pattern, prefix, levels });
  }
  return entries;
}

/** CLAUDE_CODE_MODEL_CAPABILITIES: given by a local gateway for custom model ids. */
function resolveClaudeCapabilities(selectedModel?: string): Set<ReasoningEffort> | null {
  if (!selectedModel?.trim()) return null;
  const entries = parseClaudeModelCapabilities(readClaudeModelMapping().modelCapabilities);
  if (entries.length === 0) return null;
  const id = normalizeClaudeCapabilityModelId(selectedModel);
  const exact = entries.find(entry => !entry.prefix && entry.pattern === id);
  if (exact) return exact.levels;
  let matched: Set<ReasoningEffort> | null = null;
  let matchedLength = -1;
  for (const entry of entries) {
    if (entry.prefix && id.startsWith(entry.pattern) && entry.pattern.length > matchedLength) {
      matched = entry.levels;
      matchedLength = entry.pattern.length;
    }
  }
  return matched;
}

export function claudeModelAllowsEffort(selectedModel?: string): boolean {
  const { id, gateway } = resolveClaudeEffortModel(selectedModel);
  // cc-switch routes, configured mappings and gateway-declared capabilities are
  // user-controlled. Forward the selected effort rather than infer capabilities
  // from a client-side alias.
  return gateway
    || hasConfiguredClaudeMapping(selectedModel)
    || resolveClaudeCapabilities(selectedModel) !== null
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
  const claudeCapabilities = currentProvider === 'claude' ? resolveClaudeCapabilities(selectedModel) : null;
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
      : resolveCurrentReasoningLevel(value, availableLevels);

  useEffect(() => {
    if (awaitingUltraCapability || isOmp || !isVisible || availableLevels.some((level) => level.id === value)) {
      return;
    }
    if (currentLevel) {
      onChange(currentLevel.id);
    }
  }, [availableLevels, awaitingUltraCapability, currentLevel, isOmp, isVisible, onChange, value]);

  return { isVisible, availableLevels, currentLevel };
}
