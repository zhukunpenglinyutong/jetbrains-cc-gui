import { ClassifiedError } from './codex-appserver-client.js';

function managedSettings(settings) {
  const native = {};
  for (const key of [
    'model', 'effort', 'serviceTier', 'approvalPolicy', 'approvalsReviewer', 'collaborationMode', 'cwd',
  ]) {
    if (settings[key] !== undefined) {
      native[key] = settings[key];
    }
  }
  return native;
}

/**
 * Convert plugin settings into the strict thread/settings/update contract.
 * Internal revision metadata and UI-only developerInstructions are never sent
 * as unknown top-level protocol fields.
 */
export function toNativeThreadSettings(settings, threadId) {
  if (!threadId) {
    throw new ClassifiedError('NO_THREAD', 'thread/settings/update requires a thread id');
  }
  const native = { threadId, ...managedSettings(settings) };
  if (settings.sandboxPolicy !== undefined) {
    native.sandboxPolicy = settings.sandboxPolicy;
  } else if (settings.sandbox !== undefined) {
    native.sandboxPolicy = nativeSandboxPolicy(settings.sandbox);
  }
  return native;
}

export function nativeSandboxPolicy(mode) {
  if (mode === 'danger-full-access') {
    return { type: 'dangerFullAccess' };
  }
  if (mode === 'read-only') {
    return { type: 'readOnly', networkAccess: false };
  }
  return {
    type: 'workspaceWrite',
    writableRoots: [],
    networkAccess: false,
    excludeTmpdirEnvVar: false,
    excludeSlashTmp: false,
  };
}

function matchesManagedValues(actual, expected) {
  if (!expected || typeof expected !== 'object') return actual === expected;
  if (Array.isArray(expected)) {
    return Array.isArray(actual) && expected.length === actual.length
      && expected.every((value, index) => matchesManagedValues(actual[index], value));
  }
  return actual && typeof actual === 'object' && Object.entries(expected)
    .every(([key, value]) => matchesManagedValues(actual[key], value));
}

function normalizedServiceTier(tier) {
  // Native snapshots echo these two request values as their explicit routing sentinels.
  return tier === 'fast' ? 'priority' : tier === null ? 'default' : tier;
}

export function matchesEffectiveThreadSettings(effectiveSettings, settings) {
  if (!effectiveSettings || !settings) {
    return false;
  }
  // Compare the subset the plugin manages. The native notification exposes
  // sandboxPolicy while the UI stores the compact sandbox mode string.
  const collaborationMode = settings.collaborationMode ? structuredClone(settings.collaborationMode) : undefined;
  // Native null selects the mode's built-in instructions, whose echoed text is intentionally different.
  if (collaborationMode?.settings?.developer_instructions === null) {
    delete collaborationMode.settings.developer_instructions;
  }
  // A null policy is explicit on the wire, but matching falls back to the selected mode.
  const expected = {
    ...managedSettings(settings),
    collaborationMode,
    sandboxPolicy: settings.sandboxPolicy
      ?? (settings.sandbox ? nativeSandboxPolicy(settings.sandbox) : undefined),
  };
  for (const [key, value] of Object.entries(expected)) {
    const actual = effectiveSettings[key];
    if (value !== undefined
        && !(key === 'serviceTier' ? normalizedServiceTier(actual) === normalizedServiceTier(value)
          : matchesManagedValues(actual, value))) {
      return false;
    }
  }
  return true;
}
