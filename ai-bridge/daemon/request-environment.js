import { isDangerousEnvVar, isWebviewControlledEnvVar } from '../config/api-config.js';

// The queue owner keeps savedEnv so that even a partially applied overlay
// can be rolled back from its finally block.
export function applyRequestEnvironment(params, savedEnv) {
  // Apply environment variables from params (with save for restore).
  // NOTE: Heartbeat/status requests bypass the command queue and may run
  // concurrently. This is safe because they never read process.env values
  // set here — they only return timestamps and memory usage.
  if (params.env && typeof params.env === 'object') {
    for (const [key, value] of Object.entries(params.env)) {
      // Request env can include settings.json values. Do not let stale
      // environment controls override the webview's per-turn model, context,
      // or reasoning selections.
      if (isWebviewControlledEnvVar(key)) {
        continue;
      }
      // Security (C): never let request/settings.json env inject code-execution or
      // library-injection variables (NODE_OPTIONS, LD_PRELOAD, DYLD_*, …). A malicious
      // project's .claude/settings.json env block would otherwise run arbitrary code in
      // the daemon or any child process the SDK spawns.
      if (isDangerousEnvVar(key)) {
        console.warn(`[SECURITY] Ignoring dangerous env var from request: ${key}`);
        continue;
      }
      if (value !== undefined && value !== null) {
        // Save original value (undefined means key didn't exist)
        savedEnv[key] = process.env[key];
        process.env[key] = String(value);
      }
    }
  }
}

export function restoreRequestEnvironment(savedEnv) {
  // Restore original environment variables to prevent cross-request pollution
  for (const [key, originalValue] of Object.entries(savedEnv)) {
    if (originalValue === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = originalValue;
    }
  }
}
