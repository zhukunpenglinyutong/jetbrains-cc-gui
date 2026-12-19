/**
 * Antigravity CLI (`agy`) disables its background auto-updater only when this
 * variable equals `"true"` (numeric `"1"` is ignored). Without it, headless IDE
 * probes and sessions on Windows can flash a console window whenever the
 * background updater launches, or contend on `update.lock`.
 */
export const AGY_DISABLE_AUTO_UPDATE_ENV = 'AGY_CLI_DISABLE_AUTO_UPDATE';
export const AGY_DISABLE_AUTO_UPDATE_VALUE = 'true';

/**
 * Return a shallow copy of `baseEnv` with `AGY_CLI_DISABLE_AUTO_UPDATE=true`
 * set canonically, clearing any case-variant keys so Windows `CreateProcess`
 * never receives duplicate entries or retains an ineffective `"1"` value.
 *
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined> | null | undefined} [baseEnv]
 * @returns {Record<string, string | undefined>}
 */
export function applyAgyNoAutoUpdate(baseEnv = process.env) {
  const env = { ...(baseEnv || process.env) };
  for (const key of Object.keys(env)) {
    if (/^AGY_CLI_DISABLE_AUTO_UPDATE$/i.test(key)) {
      delete env[key];
    }
  }
  env[AGY_DISABLE_AUTO_UPDATE_ENV] = AGY_DISABLE_AUTO_UPDATE_VALUE;
  return env;
}
