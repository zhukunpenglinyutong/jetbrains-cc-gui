/**
 * Path utilities module
 * Handles path normalization, temporary directory detection, and working directory selection
 */

import fs from 'fs';
import { resolve, join, dirname } from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { homedir, tmpdir, platform } from 'os';

// Cache the resolved home directory path to avoid redundant computation
let cachedRealHomeDir = null;

/**
 * Get the real (physical) home directory path.
 * Resolves issues on Windows where the home directory may have been moved
 * or accessed via symlinks/junctions.
 * Uses fs.realpathSync to obtain the physical path, ensuring consistency
 * with the actual filesystem.
 * @returns {string} The resolved physical home directory path
 */
export function getRealHomeDir() {
  if (cachedRealHomeDir) {
    return cachedRealHomeDir;
  }

  const rawHome = homedir();
  try {
    // Use realpathSync to get the real physical path, resolving symlinks/junctions
    cachedRealHomeDir = fs.realpathSync(rawHome);
  } catch {
    // If realpath fails, fall back to the raw path
    console.warn('[path-utils] Failed to resolve real home path, using raw path:', rawHome);
    cachedRealHomeDir = rawHome;
  }

  return cachedRealHomeDir;
}

/**
 * Whether the module identified by selfUrl is the process entry script.
 *
 * The naive `import.meta.url === pathToFileURL(process.argv[1]).href` breaks
 * when the entry path crosses a Windows junction/symlink: Node resolves the
 * entry module's URL through realpath, while process.argv[1] keeps the path
 * as given by the launcher (e.g. JetBrains configs migrated to another drive
 * via an AppData\Roaming junction - the launcher passes C:\...\Roaming\...,
 * import.meta.url reports D:\RoamingData\...). The mismatch made service
 * scripts exit silently and their Java callers fail with broken pipes.
 * Realpath both sides (falling back to the raw values) before comparing.
 * @param {string} selfUrl - The caller's own import.meta.url
 * @returns {boolean} True when the caller module is the entry script
 */
export function isMainEntryModule(selfUrl) {
  if (!process.argv[1] || !selfUrl) {
    return false;
  }
  try {
    const entryHref = pathToFileURL(fs.realpathSync(process.argv[1])).href;
    const selfHref = pathToFileURL(fs.realpathSync(fileURLToPath(selfUrl))).href;
    return normalizePathForComparison(entryHref) === normalizePathForComparison(selfHref);
  } catch {
    // Unresolvable paths cannot be proven equal; stay on the safe (non-entry) side
    return false;
  }
}

/**
 * Get the .codemoss configuration directory path.
 * @returns {string} The ~/.codemoss directory path
 */
export function getCodemossDir() {
  return join(getRealHomeDir(), '.codemoss');
}

/**
 * The directory named by CLAUDE_CONFIG_DIR, or null when the variable is unset or blank.
 * @returns {string|null}
 */
function configDirOverride() {
  const override = process.env.CLAUDE_CONFIG_DIR;
  return typeof override === 'string' && override.trim() ? resolve(override.trim()) : null;
}

/**
 * Get the .claude configuration directory path.
 * @returns {string} The ~/.claude directory path
 */
export function getClaudeDir() {
  return configDirOverride() ?? join(getRealHomeDir(), '.claude');
}

/**
 * Path of the settings.json the plugin itself writes for managed providers: settings.json inside
 * the Claude config directory (~/.claude by default, CLAUDE_CONFIG_DIR when set). The Java side
 * (ClaudeSettingsManager) writes the same file, because it resolves the directory the same way and
 * hands it to this process through CLAUDE_CONFIG_DIR.
 * @returns {string}
 */
export function getPluginClaudeSettingsPath() {
  return join(getClaudeDir(), 'settings.json');
}

/**
 * Path of the Claude CLI's global state file (.claude.json: account, MCP servers, project trust).
 * It sits in the home directory by default and moves into CLAUDE_CONFIG_DIR when that is set.
 * @returns {string}
 */
export function getClaudeJsonPath() {
  const override = configDirOverride();
  return override ? join(override, '.claude.json') : join(getRealHomeDir(), '.claude.json');
}

/**
 * Settings path as shown to the user: the familiar ~/.claude/settings.json by default, the real path
 * when CLAUDE_CONFIG_DIR points elsewhere.
 * @returns {string}
 */
export function getClaudeSettingsDisplayPath() {
  return configDirOverride() ? getPluginClaudeSettingsPath() : '~/.claude/settings.json';
}

const CLAUDE_SESSION_ID_PATTERN = /^[A-Za-z0-9._-]+$/;

function encodeClaudeProjectKey(projectPath) {
  return projectPath.replace(/[^a-zA-Z0-9]/g, '-');
}

function getLegacyClaudeProjectKey(projectPath) {
  if (!projectPath || typeof projectPath !== 'string') {
    return '';
  }
  return encodeClaudeProjectKey(projectPath);
}

/**
 * Convert a project path into the directory key used under ~/.claude/projects.
 * Claude Code replaces every non-alphanumeric character with a hyphen and does
 * not truncate long keys.
 *
 * The Claude CLI derives the storage key from realpathSync(process.cwd()), so a
 * session started via a symlinked project path is stored under the physical
 * path's key. Realpath the input here to match; fall back to the raw encoding
 * when the path cannot be resolved (nonexistent/inaccessible), which keeps the
 * previous behavior for ghost paths.
 * @param {string} projectPath
 * @returns {string}
 */
export function getClaudeProjectKey(projectPath) {
  if (!projectPath || typeof projectPath !== 'string') {
    return '';
  }
  let resolved = projectPath;
  try {
    resolved = fs.realpathSync(projectPath);
  } catch {
    // Path does not exist or is inaccessible: encode the raw path as before
  }
  return encodeClaudeProjectKey(resolved);
}

/**
 * Resolve the canonical and legacy Claude session file paths.
 * The legacy path keeps sessions written before symlink-aware keying readable.
 * @param {string} sessionId
 * @param {string|null} cwd
 * @returns {string[]}
 */
export function getClaudeProjectSessionFileCandidates(sessionId, cwd = null) {
  if (typeof sessionId !== 'string' || !CLAUDE_SESSION_ID_PATTERN.test(sessionId)) {
    throw new Error('Invalid session ID');
  }
  const projectsDir = join(getClaudeDir(), 'projects');
  const projectPath = cwd || process.cwd();
  const keys = [getClaudeProjectKey(projectPath), getLegacyClaudeProjectKey(projectPath)];
  return [...new Set(keys)].map((projectKey) => join(projectsDir, projectKey, `${sessionId}.jsonl`));
}

/**
 * Resolve a validated Claude Code JSONL session file path.
 * @param {string} sessionId
 * @param {string|null} cwd
 * @returns {string}
 */
export function getClaudeProjectSessionFilePath(sessionId, cwd = null) {
  return getClaudeProjectSessionFileCandidates(sessionId, cwd)[0];
}

/**
 * Resolve the existing Claude session file, preferring the canonical path.
 * @param {string} sessionId
 * @param {string|null} cwd
 * @returns {string}
 */
export function getExistingClaudeProjectSessionFilePath(sessionId, cwd = null) {
  const candidates = getClaudeProjectSessionFileCandidates(sessionId, cwd);
  return candidates.find((candidate) => fs.existsSync(candidate)) || candidates[0];
}

/**
 * Get the platform-specific path for Claude Code managed settings.
 * Managed settings are typically configured by enterprise IT administrators.
 * - macOS: /Library/Application Support/ClaudeCode/managed-settings.json
 * - Linux: /etc/claude-code/managed-settings.json
 * - Windows: C:\Program Files\ClaudeCode\managed-settings.json
 * @returns {string} The managed-settings.json file path
 */
export function getManagedSettingsPath() {
  const currentPlatform = platform();
  if (currentPlatform === 'win32') {
    return join('C:', 'Program Files', 'ClaudeCode', 'managed-settings.json');
  } else if (currentPlatform === 'darwin') {
    return join('/Library', 'Application Support', 'ClaudeCode', 'managed-settings.json');
  } else {
    return join('/etc', 'claude-code', 'managed-settings.json');
  }
}

function stripTrailingSlashes(normalizedPath) {
  if (!normalizedPath) return '';
  if (/^\/+$/.test(normalizedPath)) return '/';
  if (/^[a-zA-Z]:\/+$/.test(normalizedPath)) return normalizedPath.slice(0, 3);
  return normalizedPath.replace(/\/+$/, '');
}

function normalizeTempPrefix(pathValue) {
  if (!pathValue || typeof pathValue !== 'string') return '';
  return stripTrailingSlashes(normalizePathForComparison(pathValue));
}

/**
 * Get the list of system temporary directory prefixes
 * Supports Windows, macOS, and Linux
 */
export function getTempPathPrefixes() {
  const prefixes = [];

  // 1. Get the system temp directory via os.tmpdir()
  const systemTempDir = tmpdir();
  if (systemTempDir) {
    prefixes.push(normalizeTempPrefix(systemTempDir));
  }

  // 2. Windows-specific environment variables
  if (process.platform === 'win32') {
    for (const varName of ['TEMP', 'TMP']) {
      const value = process.env[varName];
      if (value) {
        prefixes.push(normalizeTempPrefix(value));
      }
    }
    // Windows Temp is typically at LOCALAPPDATA\Temp
    if (process.env.LOCALAPPDATA) {
      prefixes.push(normalizeTempPrefix(join(process.env.LOCALAPPDATA, 'Temp')));
    }
    // Default Windows temp paths
    prefixes.push('c:/windows/temp');
    prefixes.push('c:/temp');
  } else {
    // Unix/macOS temp path prefixes
    prefixes.push('/tmp');
    prefixes.push('/var/tmp');
    prefixes.push('/private/tmp');

    // Environment variables
    if (process.env.TMPDIR) {
      prefixes.push(normalizeTempPrefix(process.env.TMPDIR));
    }
  }

  // Deduplicate
  return [...new Set(prefixes.filter(Boolean))];
}

/**
 * Normalize a path for comparison purposes.
 * On Windows: converts to lowercase and uses forward slashes.
 * @internal Exposed for unit testing; not part of the public API.
 */
export function normalizePathForComparison(pathValue) {
  if (!pathValue) return '';
  let normalized = pathValue.replace(/\\/g, '/');
  if (process.platform === 'win32') {
    normalized = normalized.toLowerCase();
  }
  return normalized;
}

/**
 * Sanitize a path candidate.
 * @param {string} candidate - The candidate path
 * @returns {string|null} The normalized path, or null if invalid
 */
export function sanitizePath(candidate) {
  if (!candidate || typeof candidate !== 'string' || candidate.trim() === '') {
    return null;
  }
  try {
    return resolve(candidate.trim());
  } catch {
    return null;
  }
}

/**
 * Check whether a path is inside a temporary directory.
 * @param {string} pathValue - The path to check
 * @returns {boolean}
 */
export function isTempDirectory(pathValue) {
  if (!pathValue || typeof pathValue !== 'string') return false;

  const normalizedPath = stripTrailingSlashes(normalizePathForComparison(pathValue));
  if (!normalizedPath) return false;
  const tempPrefixes = getTempPathPrefixes();

  return tempPrefixes.some(tempPath => {
    const normalizedPrefix = stripTrailingSlashes(tempPath);
    if (!normalizedPrefix) return false;
    if (normalizedPath === normalizedPrefix) return true;
    const prefixBoundary = normalizedPrefix.endsWith('/') ? normalizedPrefix : `${normalizedPrefix}/`;
    return normalizedPath.startsWith(prefixBoundary);
  });
}

// Cache the resolved ai-bridge install directory path.
let cachedBridgeDir = null;

/**
 * Resolve the ai-bridge install directory from this module's own location.
 * This file lives at <bridge>/utils/path-utils.js, so the bridge root is one
 * level up from its directory. Deriving it from import.meta.url is reliable
 * regardless of process.cwd(), which the daemon mutates via process.chdir()
 * between turns.
 * @returns {string} The resolved physical ai-bridge directory path
 */
function getBridgeDir() {
  if (cachedBridgeDir) {
    return cachedBridgeDir;
  }
  const bridgeDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  try {
    // Match getRealHomeDir(): resolve symlinks/junctions so comparisons against
    // a possibly-realpath'd process.cwd() stay consistent.
    cachedBridgeDir = fs.realpathSync(bridgeDir);
  } catch (err) {
    console.warn('[WARN] getBridgeDir: realpathSync failed, using unresolved path:', err.message);
    cachedBridgeDir = bridgeDir;
  }
  return cachedBridgeDir;
}

/**
 * Check whether a path points at the ai-bridge install directory itself.
 *
 * The daemon launches with process.cwd() === the bridge dir, and a per-process
 * worker falls back to it when no valid cwd is supplied. Resolving the working
 * directory to it makes the Claude SDK persist sessions under
 * ~/.claude/projects/<sanitized-bridge-dir>/, scattering every project's history
 * into one bogus folder (issue #1343). Such a candidate must always be rejected.
 * @param {string} pathValue - The path to check
 * @returns {boolean}
 */
export function isBridgeDirectory(pathValue) {
  if (!pathValue) return false;
  return normalizePathForComparison(pathValue) === normalizePathForComparison(getBridgeDir());
}

/**
 * Intelligently select the working directory.
 * @param {string} requestedCwd - The requested working directory
 * @returns {string} The selected working directory
 */
export function selectWorkingDirectory(requestedCwd) {
  const candidates = [];

  const envProjectPath = process.env.IDEA_PROJECT_PATH || process.env.PROJECT_PATH;

  if (requestedCwd && requestedCwd !== 'undefined' && requestedCwd !== 'null') {
    candidates.push(requestedCwd);
  }
  if (envProjectPath) {
    candidates.push(envProjectPath);
  }

  candidates.push(process.cwd());
  candidates.push(getRealHomeDir());

  console.error('[DEBUG] selectWorkingDirectory candidates:', JSON.stringify(candidates));

  for (const candidate of candidates) {
    const normalized = sanitizePath(candidate);
    if (!normalized) continue;

    // Never resolve the working directory to the ai-bridge install dir itself
    // (issue #1343). The daemon launches with process.cwd() === the bridge dir,
    // so an empty requestedCwd + missing IDEA_PROJECT_PATH would otherwise land
    // here and make the SDK persist sessions under
    // ~/.claude/projects/<sanitized-bridge-dir>/, hiding every project's history.
    if (isBridgeDirectory(normalized)) {
      console.error('[DEBUG] Skipping ai-bridge directory candidate:', normalized);
      continue;
    }

    if (isTempDirectory(normalized) && envProjectPath) {
      console.error('[DEBUG] Skipping temp directory candidate:', normalized);
      continue;
    }

    try {
      const stats = fs.statSync(normalized);
      if (stats.isDirectory()) {
        console.error('[DEBUG] selectWorkingDirectory resolved:', normalized);
        return normalized;
      }
    } catch {
      // Ignore invalid candidates
      console.error('[DEBUG] Candidate is invalid:', normalized);
    }
  }

  console.error('[DEBUG] selectWorkingDirectory fallback triggered');
  // Guard: reject the bridge dir even from IDEA_PROJECT_PATH (e.g. when the user
  // is developing the bridge itself). The home dir is always a safe fallback.
  const fallback = envProjectPath || getRealHomeDir();
  if (isBridgeDirectory(fallback)) {
    console.error('[DEBUG] Fallback env path is bridge dir, using home dir instead');
    return getRealHomeDir();
  }
  return fallback;
}
