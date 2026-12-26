import { spawn } from 'node:child_process';
import { buildCliSpawnEnv, decodeCliOutput, resolveCliSpawn, resolveGeminiCliPath } from '../../utils/cli-path.js';
import { killChildTree } from '../../utils/cli-spawn.js';
import { isMainEntryModule } from '../../utils/path-utils.js';
import { compareSemver, parseSemver } from './agy-binary-verifier.js';
import { applyAgyNoAutoUpdate } from './agy-env.js';

const MIN_VERSION = '1.5.22';
const MAX_OUTPUT_BYTES = 256 * 1024;

// Generic "authentication required" can be an HTTP 407 from the proxy.
// Only a sign-in prompt or a structured login error should suspend checks.
function requiresLogin(text) {
  return /\b(?:please (?:sign|log) in|not (?:signed|logged) in(?:to)?)\b/i.test(text)
    || /"(?:code|error|status|reasonCode)"\s*:\s*"(?:unauthenticated|(?:auth(?:entication)?|login|sign_?in)_required|invalid_grant)"/i.test(text);
}

function unavailable(reasonCode, extra) {
  return { status: 'unavailable', reasonCode, ...extra };
}

function capture(bin, args, env, timeout) {
  return new Promise((resolve, reject) => {
    const invocation = resolveCliSpawn(bin, args, {
      env, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32',
    });
    const child = spawn(invocation.file, invocation.args, invocation.options);
    const chunks = [];
    let stderrTail = '';
    let loginRequired = false;
    let size = 0;
    const stop = (code) => {
      clearTimeout(timer);
      killChildTree(child, 'Antigravity quota');
      child.stdout.destroy();
      child.stderr.destroy();
      reject(Object.assign(new Error('Antigravity probe did not finish'), { code }));
    };
    const timer = setTimeout(() => stop('ETIMEDOUT'), timeout);
    // A login prompt can span chunks or precede noisy diagnostics. Keep only
    // enough overlap for the longest phrase and never forward the raw text.
    child.stderr.setEncoding('utf8').on('data', (chunk) => {
      if (loginRequired) return;
      const text = stderrTail + chunk;
      loginRequired = requiresLogin(text);
      stderrTail = text.slice(-64);
    });
    child.stdout.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_OUTPUT_BYTES) stop('ENOBUFS');
      else chunks.push(chunk);
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      const stdout = decodeCliOutput(Buffer.concat(chunks));
      if (code !== 0 && args[0] === 'usage' && (loginRequired || requiresLogin(stdout))) {
        reject(Object.assign(new Error('Antigravity sign-in required'), { code: 'EAUTH' }));
        return;
      }
      resolve(code === 0 ? stdout : null);
    });
  });
}

function parseObject(text) {
  try {
    const value = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

export function parseUsageOutput(stdout) {
  const whole = parseObject(stdout.trim());
  if (whole) return whole;
  // Some launchers print notices around a single-line result.
  return stdout.trim().split(/\r?\n/).reduce((result, line) => {
    const candidate = line.trimStart().startsWith('{') ? parseObject(line) : null;
    if (candidate?.status !== 'SUCCESS' && candidate?.status !== 'ERROR') return result;
    return candidate.command?.name === 'usage' || typeof candidate.num_turns === 'number' ? candidate : result;
  }, null);
}

/** Run both commands with the same launcher and environment in the bridge's runtime. */
export async function probeAntigravityQuota({ findCli = resolveGeminiCliPath, run = capture } = {}) {
  try {
    const bin = findCli();
    const env = applyAgyNoAutoUpdate(buildCliSpawnEnv(bin));
    // Query only the CLI login, not an API key or custom endpoint inherited from the IDE.
    for (const key of Object.keys(env)) {
      if (/^(GEMINI_API_KEY|GOOGLE_GEMINI_BASE_URL)$/i.test(key)) delete env[key];
    }
    const versionOutput = await run(bin, ['--version'], env, 5_000);
    if (versionOutput === null) return unavailable('query_failed');
    const versions = versionOutput.split(/\r?\n/).map(parseSemver).filter(Boolean);
    const version = versions[0];
    // A version mentioned inside a diagnostic is not proof that the usage subcommand exists.
    if (versions.length !== 1 || version.prerelease || !(compareSemver(version, MIN_VERSION) >= 0)) {
      return unavailable('cli_outdated', { minimumVersion: MIN_VERSION });
    }

    // Never fall back to print mode: silent authentication failure there launches browser OAuth.
    const stdout = await run(bin, ['usage', '--json'], env, 30_000);
    const result = stdout === null ? null : parseUsageOutput(stdout);
    if (result?.status !== 'SUCCESS') {
      return unavailable(requiresLogin(stdout) ? 'auth_required' : 'query_failed');
    }
    if (result.command?.name === 'usage') return { status: 'SUCCESS', command: result.command };
    if (!result.command && result.num_turns > 0) {
      // A misleading wrapper version can still mask a CLI that treated usage as a prompt.
      return unavailable('cli_outdated', { minimumVersion: MIN_VERSION, legacyModelTurn: true });
    }
    return unavailable('no_quota');
  } catch (error) {
    if (error?.code === 'EAUTH') return unavailable('auth_required');
    return unavailable(error?.code === 'ETIMEDOUT' ? 'timeout' : error?.code === 'ENOENT' ? 'cli_missing' : 'query_failed');
  }
}

if (isMainEntryModule(import.meta.url)) {
  process.stdout.write(JSON.stringify(await probeAntigravityQuota()));
}
