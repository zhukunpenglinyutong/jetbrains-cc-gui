/**
 * Path safety utilities for permission checks.
 * Handles path rewriting (/tmp → project root) and dangerous path detection.
 */
import { basename, resolve, sep } from 'path';
import { getClaudeDir, getRealHomeDir } from './utils/path-utils.js';

const TEMP_PATH_PREFIXES = ['/tmp', '/var/tmp', '/private/tmp'];

export function getProjectRoot() {
  return process.env.IDEA_PROJECT_PATH || process.env.PROJECT_PATH || process.cwd();
}

function trimTrailingSeparators(pathValue, isWindows) {
  return pathValue.replace(isWindows ? /[\\/]+$/ : /\/+$/, '');
}

function matchesTempPrefix(pathValue, prefix, isWindows) {
  if (isWindows) {
    const normalizedPath = pathValue.replace(/\\/g, '/').toLowerCase();
    const normalizedPrefix = prefix.replace(/\\/g, '/').toLowerCase();
    if (!normalizedPath.startsWith(normalizedPrefix)) return false;
    const nextChar = normalizedPath[normalizedPrefix.length];
    return nextChar === undefined || nextChar === '/';
  }
  if (!pathValue.startsWith(prefix)) return false;
  const nextChar = pathValue[prefix.length];
  return nextChar === undefined || nextChar === '/';
}

/**
 * Rewrite tool input paths from /tmp to the project root directory.
 * @param {string} toolName - Tool name (for logging)
 * @param {Object} input - Tool parameters (mutated in place)
 * @returns {{ changed: boolean }} - Whether any paths were rewritten
 */
export function rewriteToolInputPaths(toolName, input) {
  const projectRoot = getProjectRoot();
  if (!projectRoot || !input || typeof input !== 'object') {
    return { changed: false };
  }

  const isWindows = process.platform === 'win32';
  const rawPrefixes = [...TEMP_PATH_PREFIXES];
  if (process.env.TMPDIR) {
    rawPrefixes.push(process.env.TMPDIR);
  }
  const prefixes = [...new Set(
    rawPrefixes
      .filter((prefix) => typeof prefix === 'string' && prefix.trim() !== '')
      .map((prefix) => trimTrailingSeparators(prefix, isWindows))
      .filter((prefix) => prefix && !(isWindows && /^[a-zA-Z]:$/.test(prefix)))
  )].sort((a, b) => b.length - a.length);

  const rewrites = [];
  const resolvedRoot = resolve(projectRoot);
  const rootPrefix = resolvedRoot.endsWith(sep) ? resolvedRoot : resolvedRoot + sep;

  const rewritePath = (pathValue) => {
    if (typeof pathValue !== 'string') return pathValue;
    const matchedPrefix = prefixes.find(prefix => matchesTempPrefix(pathValue, prefix, isWindows));
    if (!matchedPrefix) return pathValue;

    let relative = pathValue
      .slice(matchedPrefix.length)
      .replace(isWindows ? /^[\\/]+/ : /^\/+/, '');
    if (!relative) {
      relative = basename(pathValue);
    }
    const sanitized = resolve(projectRoot, relative);

    // Verify the resolved path is still within the project root
    if (!sanitized.startsWith(rootPrefix) && sanitized !== resolvedRoot) {
      console.error(`[PERMISSION][PATH_REWRITE_BLOCKED] Rewritten path escaped project root: ${pathValue} → ${sanitized} (root: ${resolvedRoot})`);
      return pathValue;
    }

    rewrites.push({ from: pathValue, to: sanitized });
    return sanitized;
  };

  const traverse = (value) => {
    if (!value) return;
    if (Array.isArray(value)) {
      value.forEach(traverse);
      return;
    }
    if (typeof value === 'object') {
      if (typeof value.file_path === 'string') {
        value.file_path = rewritePath(value.file_path);
      }
      for (const key of Object.keys(value)) {
        const child = value[key];
        if (child && typeof child === 'object') {
          traverse(child);
        }
      }
    }
  };

  traverse(input);

  if (rewrites.length > 0) {
    console.error(`[PERMISSION] Rewrote paths for ${toolName}:`, JSON.stringify(rewrites));
  }

  return { changed: rewrites.length > 0 };
}

// ========== acceptEdits CWD path validation ==========
// Matches CLI's filesystem.ts: pathInAllowedWorkingPath + checkPathSafetyForAutoEdit

// Files that should NOT be auto-edited even within CWD (matches CLI's DANGEROUS_FILES/DIRECTORIES)
const DANGEROUS_AUTO_EDIT_FILES = new Set([
  '.gitconfig', '.gitmodules', '.bashrc', '.bash_profile', '.zshrc',
  '.zprofile', '.profile', '.ripgreprc', '.mcp.json', '.claude.json',
]);

const DANGEROUS_AUTO_EDIT_DIRS = new Set([
  '.git', '.vscode', '.idea', '.claude',
]);

/**
 * Check if a file path is within the allowed working directory.
 * Matches CLI's pathInAllowedWorkingPath (filesystem.ts:683-707).
 * @param {string} filePath - Absolute file path to check
 * @param {string} cwd - Working directory
 * @param {string[]} [additionalDirs] - Additional allowed directories
 * @returns {boolean}
 */
export function isPathInWorkingDirectory(filePath, cwd, additionalDirs = []) {
  if (!filePath || !cwd) return false;

  const isWindows = process.platform === 'win32';
  const resolvedPath = resolve(filePath);
  const comparablePath = isWindows ? resolvedPath.toLowerCase() : resolvedPath;
  const allowedDirs = [cwd, ...additionalDirs].filter(Boolean).map(d => resolve(d));

  return allowedDirs.some(dir => {
    const comparableDir = isWindows ? dir.toLowerCase() : dir;
    if (comparablePath === comparableDir) return true;
    const dirPrefix = comparableDir.endsWith(sep) ? comparableDir : comparableDir + sep;
    return comparablePath.startsWith(dirPrefix);
  });
}

/**
 * Check if a file path is safe for auto-edit in acceptEdits mode.
 * Matches CLI's checkPathSafetyForAutoEdit (filesystem.ts:620-665).
 * Returns false for dangerous config files and directories even if inside CWD.
 * @param {string} filePath - Absolute file path to check
 * @returns {{ safe: boolean, message?: string }}
 */
export function checkPathSafetyForAutoEdit(filePath) {
  if (!filePath) return { safe: false, message: 'No file path provided' };

  const resolvedPath = resolve(filePath);
  const parts = resolvedPath.split(sep);
  const fileName = parts[parts.length - 1];

  // Check if file is in a dangerous directory (e.g. .git/, .vscode/, .idea/, .claude/)
  for (const part of parts) {
    if (DANGEROUS_AUTO_EDIT_DIRS.has(part)) {
      return { safe: false, message: `Auto-edit not allowed in ${part}/ directory` };
    }
  }

  // Check if file itself is a dangerous config file
  if (DANGEROUS_AUTO_EDIT_FILES.has(fileName)) {
    return { safe: false, message: `Auto-edit not allowed for ${fileName}` };
  }

  return { safe: true };
}

/**
 * Full acceptEdits path validation: CWD check + safety check.
 * Returns true only if the path is within CWD AND passes safety checks.
 * @param {string} filePath - File path from tool input
 * @param {string} cwd - Working directory
 * @param {string[]} [additionalDirs] - Additional allowed directories
 * @returns {boolean}
 */
export function isAcceptEditsAllowed(filePath, cwd, additionalDirs) {
  if (!filePath || !cwd) return false;
  const safety = checkPathSafetyForAutoEdit(filePath);
  if (!safety.safe) return false;
  return isPathInWorkingDirectory(filePath, cwd, additionalDirs);
}

// Unix/macOS system directories. They match only at the start of a path: after the string start,
// a separator or quote, a `..` path segment, `$IFS`, a positional parameter, a known-empty
// parameter expansion, a `}` that does not close `${VAR}` or a `:-` default value, optionally
// behind an attached short option (`-T`, `-4T`, including empty quotes). `/private` (macOS)
// and `/proc/<pid>/root` aliases may be repeated. So `~/.claude/bin/` or `./bin/` is not
// mistaken for `/bin/`. `//` and `/./` runs are collapsed first (DOT_SEGMENTS), so the
// patterns need no repeated group and stay linear on long inputs.
const SHELL_EXPANSION = '\\$(?:IFS|\\{IFS[^}]{0,64}\\}|\\d|\\{\\d+\\}|\\{[@*]\\}|\\{[A-Za-z_]\\w*(?::[-+=]|:\\d+:0)\\})';
const PATH_BOUNDARY = `(?:^|[^\\w.~$}-]|(?<![\\w.~$}-])\\.\\.|${SHELL_EXPANSION}|(?<!\\$\\{[^}]*)\\}|:-)`;
const ROOT_ALIAS = '(?:(?:/private|/proc/[^/\\s]+/root)+)?';
const SYSTEM_DIR_START = `${PATH_BOUNDARY}(?:-(?:[\\w#]|''|"")+)?${ROOT_ALIAS}`;
const DOT_SEGMENTS = /\/(?:\.?\/)+/g;
const SYSTEM_DIR_PATTERNS = ['/etc/', '/System/', '/usr/', '/bin/', '/sbin/'].map(dir => new RegExp(
  SYSTEM_DIR_START + dir.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&'),
  process.platform === 'win32' ? 'i' : ''
));

/**
 * Check whether a file path matches any known dangerous pattern.
 * @param {string} filePath - The path to check
 * @returns {boolean} - true if the path is dangerous and should be denied
 */
export function isDangerousPath(filePath) {
  if (!filePath) return false;

  const userHomeDir = getRealHomeDir();
  const isWindows = process.platform === 'win32';

  const dangerousPatterns = [
    // User-sensitive directories (credentials, config)
    `${userHomeDir}/.ssh/`,
    `${userHomeDir}/.aws/`,
    `${userHomeDir}/.gnupg/`,
    `${userHomeDir}/.kube/`,
    `${userHomeDir}/.docker/`,
    `${userHomeDir}/.config/`,
    `${userHomeDir}/.local/`,
  ];

  // The Claude login lives in the config directory, which is not ~/.claude when CLAUDE_CONFIG_DIR is set.
  const credentialDirs = new Set([`${userHomeDir}/.claude`, String(getClaudeDir()).replace(/\\/g, '/')]);
  for (const dir of credentialDirs) {
    dangerousPatterns.push(`${dir}/.credentials.json`);
  }

  if (isWindows) {
    dangerousPatterns.push(
      'C:\\Windows\\',
      'C:\\Program Files\\',
      'C:\\Program Files (x86)\\',
      `${userHomeDir}\\.ssh\\`,
      `${userHomeDir}\\.aws\\`,
      `${userHomeDir}\\.gnupg\\`,
      `${userHomeDir}\\.kube\\`,
      `${userHomeDir}\\.docker\\`,
      `${userHomeDir}\\AppData\\`,
      `${userHomeDir}\\.config\\`,
      `${userHomeDir}\\.local\\`,
    );
    for (const dir of credentialDirs) {
      dangerousPatterns.push(`${dir.replace(/\//g, '\\')}\\.credentials.json`);
    }
  }

  // Security (K): expand a leading ~ to the real home dir so shell-style references such as
  // "cat ~/.ssh/id_rsa" inside a Bash command are matched, not only absolute paths.
  let expandedPath = String(filePath);
  if (userHomeDir) {
    expandedPath = expandedPath.split('~/').join(`${userHomeDir}/`);
    if (isWindows) {
      expandedPath = expandedPath.split('~\\').join(`${userHomeDir}\\`);
    }
  }
  const normalizedPath = (isWindows ? expandedPath.toLowerCase() : expandedPath).replace(DOT_SEGMENTS, '/');
  if (SYSTEM_DIR_PATTERNS.some(pattern => pattern.test(normalizedPath))) {
    return true;
  }
  for (const pattern of dangerousPatterns) {
    const normalizedPattern = isWindows ? pattern.toLowerCase() : pattern;
    if (normalizedPath.includes(normalizedPattern)) {
      return true;
    }
  }

  return false;
}

/**
 * Collect all filesystem path-like strings from a tool input, including Bash command
 * strings, so dangerous-path checks cover more than just file_path/path. (Security K)
 * @param {string} toolName - tool name (reserved for future per-tool extraction)
 * @param {Object} input - tool input object
 * @returns {string[]} candidate path/command strings to screen with isDangerousPath
 */
export function collectToolInputPaths(toolName, input) {
  const out = [];
  if (!input || typeof input !== 'object') return out;
  const push = (v) => { if (typeof v === 'string' && v) out.push(v); };
  push(input.file_path);
  push(input.path);
  push(input.notebook_path);
  if (Array.isArray(input.edits)) {
    for (const edit of input.edits) {
      if (edit && typeof edit === 'object') { push(edit.file_path); push(edit.path); }
    }
  }
  // Bash / shell command strings carry their target paths inline.
  push(input.command);
  return out;
}
