/**
 * Map an agy usage object onto the canonical `[USAGE]` wire shape — the key
 * names every downstream consumer already reads (util/TokenUsageUtils.java,
 * the webview footer's turnUsage reader, claude's emitUsageTag output):
 * `input_tokens` / `output_tokens` / `cache_creation_input_tokens` /
 * `cache_read_input_tokens`, plus an additive `thinking_tokens`. Present
 * fields map verbatim (a reported 0 stays 0); absent fields stay absent, and
 * `total_tokens` (the CLI's own sum, read by no consumer) is not carried.
 *
 * Returns null when the object carries nothing displayable: absent, empty,
 * all-zero, or thinking-only (a figure must be showable in the per-turn
 * footer to be worth recording; thinking rides along on real turns, but a
 * thinking-only report maps to nothing at all). Emitting a stored zero
 * would read as a genuinely free turn — a lie — so an all-zero report maps
 * to nothing too.
 * @param {unknown} usage raw CLI usage object
 * @returns {Record<string, number>|null} canonical usage or null (nothing to emit)
 */
export function mapGeminiUsageToCanonical(usage) {
  const mapped = readGeminiUsageFields(usage);
  return hasDisplayableGeminiUsage(mapped) ? mapped : null;
}

const GEMINI_FOOTER_COUNTERS = ['input_tokens', 'output_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens'];

export function hasDisplayableGeminiUsage(usage) {
  // A thinking-only snapshot has no visible counters in the footer.
  return usage && GEMINI_FOOTER_COUNTERS.some(key => usage[key] > 0);
}

export function readGeminiUsageFields(usage) {
  if (!usage || typeof usage !== 'object') return {};
  const mapped = {};
  const num = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : undefined);
  const input = num(usage.input_tokens);
  const output = num(usage.output_tokens);
  const cacheCreation = num(usage.cache_creation_input_tokens);
  const cacheRead = num(usage.cache_read_tokens);
  const thinking = num(usage.thinking_tokens);
  if (input !== undefined) mapped.input_tokens = input;
  if (output !== undefined) mapped.output_tokens = output;
  // A reported cache-creation figure passes through verbatim instead of
  // being dropped.
  if (cacheCreation !== undefined) mapped.cache_creation_input_tokens = cacheCreation;
  if (cacheRead !== undefined) mapped.cache_read_input_tokens = cacheRead;
  if (thinking !== undefined) mapped.thinking_tokens = thinking;
  return mapped;
}

export const STORED_USAGE_DEFAULTS = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, thinking_tokens: 0 };

/** One send may bind a new conversation. Its step IDs reset, but result fallback is turn-wide. */
export function createStepUsageTracker(emitUsage) {
  // Collect per-step usage figures for the current turn so CodexMessageHandler's
  // TurnUsageAccumulator can sum all steps into turnUsage while keeping the
  // latest step in message.usage and the context ring.
  const streamStepUsages = new Map();
  let unnamedStreamStepSeq = 0;
  let activeUnnamedStreamStep = null;
  const emittedUsageStepKeys = new Set();
  let emittedUsageCount = 0;
  let latestUsageIndex = -1;
  const emitStepUsageOnce = (stepKey, numericIdx, mappedUsage) => {
    if (!hasDisplayableGeminiUsage(mappedUsage)) return;
    if (emittedUsageStepKeys.has(stepKey)) return;
    emittedUsageStepKeys.add(stepKey);
    emittedUsageCount += 1;
    // Delayed earlier steps still belong in the total, but cannot replace the
    // newer model step already displayed by the context ring.
    const hasNumericIdx = Number.isFinite(numericIdx);
    const contextSnapshot = !hasNumericIdx || numericIdx >= latestUsageIndex;
    if (hasNumericIdx) latestUsageIndex = Math.max(latestUsageIndex, numericIdx);
    emitUsage(contextSnapshot ? mappedUsage : { ...mappedUsage, contextSnapshot: false });
  };
  let hasStoredTurnCounters = false;
  const emitStoredStepUsage = (idx, usage) => {
    // Even a zero counter can supersede the cumulative result fallback.
    hasStoredTurnCounters ||= GEMINI_FOOTER_COUNTERS.some(key => Object.hasOwn(usage, key));
    const key = String(idx);
    // The DB owns overlapping fields. Stdout can fill counters that the
    // stored snapshot has not recorded for this step.
    emitStepUsageOnce(key, idx, { ...STORED_USAGE_DEFAULTS, ...streamStepUsages.get(key), ...usage });
  };

  let maxSeenStreamStepIndex = -1;
  const completedStreamStepIndices = new Set();

  function record(step, terminal) {
    let usageStepKey = null;
    if (step.step_type === 'agent_response') {
      const fields = readGeminiUsageFields(step.usage);
      const hasUsage = Object.keys(fields).length > 0;
      if (step.step_index != null) {
        usageStepKey = String(step.step_index);
      } else if (activeUnnamedStreamStep !== null || hasUsage) {
        // An unindexed terminal record completes the current unindexed
        // model step, including when it omits counters sent while ACTIVE.
        usageStepKey = activeUnnamedStreamStep ?? `unnamed-${++unnamedStreamStepSeq}`;
        activeUnnamedStreamStep = terminal ? null : usageStepKey;
      }
      // Store the current update before a DB poll can settle this step.
      if (usageStepKey !== null && hasUsage) {
        streamStepUsages.set(usageStepKey, { ...streamStepUsages.get(usageStepKey), ...fields });
      }
    }
    if (typeof step.step_index === 'number') {
      if (step.step_index > maxSeenStreamStepIndex) maxSeenStreamStepIndex = step.step_index;
      if (terminal && step.step_type === 'agent_response') completedStreamStepIndices.add(step.step_index);
    }
    return usageStepKey;
  }

  function isSettled(idx, usage) {
    const complete = Object.hasOwn(usage, 'input_tokens') && Object.hasOwn(usage, 'output_tokens');
    return completedStreamStepIndices.has(idx)
      || (maxSeenStreamStepIndex > idx && complete && !streamStepUsages.has(String(idx)));
  }

  function needsSnapshot(key, cached) {
    const partial = cached && !(Object.hasOwn(cached, 'input_tokens') && Object.hasOwn(cached, 'output_tokens'));
    return key !== null && (streamStepUsages.has(key) || Boolean(partial));
  }

  function settle(key, idx, stored) {
    if (stored) emitStoredStepUsage(idx, stored);
    else emitStepUsageOnce(key, idx, streamStepUsages.get(key));
  }

  function finishStream(boundary, stored, hasUserBoundary, streamAgentStepIndices) {
    for (const [key, usage] of streamStepUsages) {
      const idx = /^-?\d+$/.test(key) ? Number(key) : null;
      if (idx !== null && (idx <= boundary || (stored?.has(idx)
        && (hasUserBoundary || streamAgentStepIndices.has(idx))))) continue;
      emitStepUsageOnce(key, idx, usage);
    }
  }

  function resetConversation() {
    maxSeenStreamStepIndex = -1;
    completedStreamStepIndices.clear();
    streamStepUsages.clear();
    activeUnnamedStreamStep = null;
    emittedUsageStepKeys.clear();
    latestUsageIndex = -1;
  }

  function emitFallback(usage) {
    if (emittedUsageCount === 0 && !hasStoredTurnCounters) {
      emitStepUsageOnce('result-fallback', null, mapGeminiUsageToCanonical(usage));
    }
  }

  return { record, isSettled, needsSnapshot, settle, emitStored: emitStoredStepUsage,
    finishStream, resetConversation, emitFallback };
}
