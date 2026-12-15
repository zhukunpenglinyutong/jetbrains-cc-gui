/**
 * Shared CLI binary path resolution for headless CLI providers (Grok / Kimi / OpenCode / PI).
 *
 * Priority:
 * 1. Explicit env overrides
 * 2. PATH lookup (`which` / `where`)
 * 3. Common home install candidates
 * 4. Bare binary name fallback
 *
 * Windows note: npm global installs create three shims (`pi`, `pi.cmd`, `pi.ps1`).
 * `where pi` often lists the extensionless bash wrapper first. Node's
 * `spawn()` cannot CreateProcess that file (ENOENT). Prefer `.cmd` / `.exe`
 * and launch `.cmd`/`.bat` via `cmd.exe /d /s /c` (see `resolveCliSpawn`).
 */

import { existsSync, readdirSync, realpathSync, readFileSync } from 'fs';
import { homedir } from 'os';
import { join, dirname, isAbsolute, win32 as pathWin32 } from 'path';
import { execFileSync, execSync } from 'child_process';

/** Extensions that can be launched on Windows (`.cmd`/`.bat` via cmd.exe). */
const WINDOWS_SPAWNABLE_EXT = /\.(cmd|bat|exe)$/i;
/** Prefer real PE binaries, then cmd shims, over extensionless npm wrappers. */
const WINDOWS_SPAWNABLE_PRIORITY = ['.exe', '.cmd', '.bat'];

/** Strip one layer of surrounding quotes from a user-configured path. */
export function stripOuterQuotes(value) {
  const s = String(value ?? '').trim();
  if (s.length >= 2 && ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))) {
    return s.slice(1, -1);
  }
  return s;
}

/**
 * Windows npm global installs only ship a `.cmd` / `.bat` shim (no `.exe`),
 * and Node cannot CreateProcess those without going through `cmd.exe`.
 * @param {string} bin - resolved binary path or bare name
 * @returns {boolean}
 */
export function isWindowsCmdShim(bin) {
  return process.platform === 'win32' && /\.(cmd|bat)$/i.test(stripOuterQuotes(bin));
}

/**
 * Detect a Windows `.cmd`/`.bat` shim whose delegation target no longer
 * exists — e.g. an old install dir left on PATH whose `minimax.cmd` still
 * invokes a removed `"D:\npm-global\mcode.cmd"`. Spawning such a shim makes
 * cmd.exe print a localized "file not found" and exit 1, which surfaces as an
 * opaque send error, so CLI discovery skips these candidates.
 *
 * Only a confident answer counts as dead: when the script has exactly ONE
 * delegation line (a line that forwards `%*`) carrying a quoted absolute
 * path with a runnable extension, that path is the delegation target — installers append the real
 * invocation last. Restricting the scan to `%*` lines keeps a trailing REM
 * comment from making a working shim look dead, and requiring exactly one
 * such line keeps an `if exist "new" (...) else ("old" ...)` fallback chain
 * (two `%*` lines, conditionally dispatched) unjudgeable — statically you
 * cannot know which branch runs, so the shim is assumed alive.
 * `%~dp0` resolves against the shim's own directory; any other unresolved
 * `%VAR%` means the target cannot be verified statically, so the shim is
 * assumed alive. Scripts without a quoted absolute target are alive too.
 *
 * @param {string} bin - candidate shim path
 * @param {object} [options]
 * @param {boolean} [options.forceWindows] - test hook; defaults to win32
 * @returns {boolean} true only when the shim provably delegates to a
 *   missing file
 */
const SHIM_TARGET_EXT = /\.(exe|cmd|bat|com|js|mjs|cjs|ps1)$/i;

export function isDeadCmdShim(bin, { forceWindows = process.platform === 'win32' } = {}) {
  if (!forceWindows || typeof bin !== 'string') return false;
  const trimmed = stripOuterQuotes(bin).trim();
  if (!/\.(cmd|bat)$/i.test(trimmed)) return false;
  let content;
  try {
    content = readFileSync(trimmed, 'utf8');
  } catch {
    // Missing or unreadable: let the spawn produce the real error instead of
    // silently dropping the candidate.
    return false;
  }
  let quotedTarget = null;
  let delegationLines = 0;
  for (const line of content.split(/\r?\n/)) {
    if (!line.includes('%*')) continue;
    // Only quoted paths with a runnable extension can be the target: an
    // extensionless one gets PATHEXT at run time (existsSync does not), and a
    // data-dir argument after the program may simply not exist yet.
    const quoted = (line.match(/"((?:[A-Za-z]:\\|%~dp0)[^"\r\n]+)"/g) || [])
      .filter((token) => SHIM_TARGET_EXT.test(token.slice(1, -1)));
    if (quoted.length === 0) continue;
    delegationLines += 1;
    if (delegationLines > 1) break; // conditional dispatch — unjudgeable
    quotedTarget = quoted[quoted.length - 1];
  }
  if (!quotedTarget || delegationLines !== 1) return false;
  const shimDir = pathWin32.dirname(trimmed);
  const target = quotedTarget.slice(1, -1).replace(/%~dp0/gi, shimDir.endsWith('\\') ? shimDir : `${shimDir}\\`);
  if (/%[^%]*%/.test(target)) return false;
  return !pathExists(target);
}

/**
 * Quote one argv token for `cmd.exe /s /c`. Doubles quotes and percents so a
 * spaced path or a `%VAR%` fragment cannot be re-parsed / expanded.
 * @param {unknown} value
 * @returns {string}
 */
export function quoteCmdArg(value) {
  return `"${String(value ?? '').replace(/%/g, '%%').replace(/"/g, '""')}"`;
}

/** JavaScript entry extensions a Node-based npm shim delegates to. */
const SHIM_JS_EXT = /\.(js|mjs|cjs)$/i;
/** Native binaries npm shims delegate to when the published bin has no shebang. */
const SHIM_NATIVE_EXT = /\.exe$/i;
/** npm's runtime assignment: `SET "_prog=<shim dir>\node.exe"` or `SET "_prog=node"`. */
const SHIM_PROG_RE = /^\s*SET\s+"?_prog=([^"\r\n]+)"?\s*$/i;
/** A delegate target is an absolute drive path or npm's `%dp0%` / legacy `%~dp0` form. */
const SHIM_TARGET_PREFIX = /^(?:[A-Za-z]:\\|%dp0%|%~dp0)/i;
/** A native delegation line is exactly `"<target>" %*` (cmd-shim, no `_prog`). */
const SHIM_NATIVE_LINE_RE = /^\s*"([^"]+)"\s+%\*\s*$/;
/** What cmd-shim 4-8 writes before `"%_prog%"` on the delegation line (cmd-shim 3 writes nothing). */
const SHIM_NODE_LINE_PREFIX = 'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & ';
/**
 * Every other line npm's cmd-shim writes (cmd-shim 3 for npm 6, cmd-shim 4-8 for
 * npm 7+). A shim with any other line is a hand-written wrapper (`set HTTPS_PROXY=...`,
 * `cd /d ...`): spawning its target directly would skip that setup, so it stays on cmd.exe.
 */
const SHIM_BOILERPLATE_LINES = [
  /^$/,
  /^@ECHO off$/i,
  /^GOTO start$/i,
  /^:start$/i,
  /^:find_dp0$/i,
  /^SET dp0=%~dp0$/i,
  /^EXIT \/b(?: %errorlevel%)?$/i,
  /^SETLOCAL$/i,
  /^ENDLOCAL$/i,
  /^CALL :find_dp0$/i,
  /^IF EXIST "[^"]+" \($/i,
  /^\) ELSE \($/i,
  /^\)$/,
  /^SET PATHEXT=%PATHEXT:;\.JS;=;%$/i,
];

/** True for a cmd-shim line: boilerplate, a `_prog` assignment, or a `%*` delegation line. */
function isCmdShimLine(line) {
  const trimmed = line.trim();
  return trimmed.includes('%*')
    || SHIM_PROG_RE.test(trimmed)
    || SHIM_BOILERPLATE_LINES.some((re) => re.test(trimmed));
}

/**
 * @typedef {{ kind: 'node', entry: string, nodeCommand: string }
 *   | { kind: 'native', file: string }} CmdShimTarget
 */

/** True when an npm shim's `_prog` runtime is Node (`node` / `node.exe`). */
function isNodeProgram(program) {
  const trimmed = program.trim().replace(/^"+|"+$/g, '');
  if (!trimmed) return false;
  return /(?:^|[\\/])node(?:\.exe)?$/i.test(trimmed);
}

/**
 * True when the shim's target is a Node entry: a `.js`/`.mjs`/`.cjs` file, or an
 * extensionless script whose shebang runs Node (npm published `bin/opencode`
 * that way up to opencode-ai 1.15.0).
 */
function isNodeEntry(entry) {
  if (SHIM_JS_EXT.test(entry)) return true;
  try {
    const firstLine = readFileSync(entry, 'utf8').split(/\r?\n/, 1)[0] || '';
    return /^#!.*\bnode(?:\.exe)?\b/i.test(firstLine) && !/\bbun\b/i.test(firstLine);
  } catch {
    return false;
  }
}

/** Split a cmd command tail into quoted/unquoted tokens. */
function tokenizeCmdLine(text) {
  return text.match(/"[^"]*"|\S+/g) || [];
}

/**
 * Expand `%dp0%` / `%~dp0` in a shim token and normalize separators.
 *
 * npm writes `%dp0%\node_modules\...` while `dp0` already ends in a separator, so
 * the raw expansion contains a doubled separator.
 *
 * @param {string} raw shim token
 * @param {string} shimPath shim path, whose directory replaces `dp0`
 * @returns {string|null} normalized absolute path, or null when another `%VAR%` remains
 */
function expandShimPath(raw, shimPath) {
  const shimDir = pathWin32.dirname(shimPath);
  const shimDirWithSlash = shimDir.endsWith('\\') ? shimDir : `${shimDir}\\`;
  const expanded = raw
    .replace(/%~dp0/gi, shimDirWithSlash)
    .replace(/%dp0%/gi, shimDirWithSlash);
  if (/%[^%]*%/.test(expanded)) return null;
  return pathWin32.normalize(expanded);
}

/**
 * The runtime the shim would use: `<shim dir>\node.exe` when npm copied one next
 * to the shim, otherwise bare `node` from PATH.
 *
 * The caller prepends the shim directory to PATH, matching the cmd path, so a
 * bare `node` resolves to the same runtime the shim would pick. Using the
 * plugin's own Node here would break CLIs installed under a different major
 * version (Pi declares `engines.node >= 20.6.0`).
 */
function resolveNodeCommand(programs, shimPath) {
  for (const program of programs) {
    const expanded = expandShimPath(program.trim().replace(/^"+|"+$/g, ''), shimPath);
    if (expanded && /(?:^|[\\/])node\.exe$/i.test(expanded) && existsSync(expanded)) {
      return expanded;
    }
  }
  return 'node';
}

/** Extract the single `"%_prog%" "<target>" %*` delegation target. */
function nodeDelegationTarget(lines) {
  const progToken = '"%_prog%"';
  let target = null;
  let delegationLines = 0;
  for (const line of lines) {
    if (!line.includes('%*')) continue;
    const progIndex = line.indexOf(progToken);
    // Every `%*` line must be the cmd-shim runtime call; anything in front of
    // `"%_prog%"` other than cmd-shim's own prefix is a command we would skip.
    if (progIndex < 0) return null;
    const lead = line.slice(0, progIndex).trimStart();
    if (lead && lead !== SHIM_NODE_LINE_PREFIX) return null;
    const tokens = tokenizeCmdLine(line.slice(progIndex + progToken.length));
    // Exactly `<quoted target> %*`: a flag between the runtime and the target
    // (`"%_prog%" --no-warnings "entry" %*`) cannot be reproduced here.
    if (tokens.length !== 2 || tokens[1] !== '%*') return null;
    const quotedTarget = tokens[0];
    if (!quotedTarget.startsWith('"') || !quotedTarget.endsWith('"')) return null;
    if (!SHIM_TARGET_PREFIX.test(quotedTarget.slice(1, -1))) return null;
    delegationLines += 1;
    if (delegationLines > 1) return null;
    target = quotedTarget.slice(1, -1);
  }
  return delegationLines === 1 ? target : null;
}

/**
 * Resolve what a Windows npm-style `.cmd`/`.bat` shim delegates to, so a caller
 * can spawn it directly instead of building a `cmd.exe` command line.
 *
 * cmd.exe receives one command-line string and a line break inside it ends the
 * command, so a multi-line prompt passed as an argument is silently truncated
 * at the first newline (the cmd path in `resolveCliSpawn` cannot carry it).
 *
 * Two shapes follow what npm's cmd-shim actually writes (npm 11 / cmd-shim 8):
 * - a Node bin: `SET "_prog=%dp0%\node.exe"` / `SET "_prog=node"` plus
 *   `"%_prog%"  "%dp0%\node_modules\...\bin\entry" %*`;
 * - a native bin with no shebang: `"%dp0%\node_modules\...\bin\tool.exe"   %*`
 *   (opencode-ai >= 1.15.1 publishes such a binary).
 *
 * Everything is rejected unless the shape is unambiguous — a relative shim
 * path, any line cmd-shim does not write (a user wrapper's own setup), a non-Node
 * runtime (bun/deno), a shebang flag between the runtime and the target,
 * conditional dispatch, an unresolved `%VAR%`, or a target that is neither a
 * Node script nor an `.exe`.
 *
 * @param {string} bin - shim path (quotes already stripped)
 * @returns {CmdShimTarget|null} delegate descriptor, or null when unresolved
 */
export function resolveCmdShimTarget(bin) {
  if (typeof bin !== 'string' || !/\.(cmd|bat)$/i.test(bin.trim())) return null;
  const shimPath = bin.trim();
  // A bare `tool.cmd` is found via the child's cwd/PATH, not this process's cwd.
  if (!pathWin32.isAbsolute(shimPath)) return null;
  let content;
  try {
    content = readFileSync(shimPath, 'utf8');
  } catch {
    return null;
  }
  const lines = content.split(/\r?\n/);
  if (!lines.every(isCmdShimLine)) return null;
  const programs = lines
    .map((line) => SHIM_PROG_RE.exec(line))
    .filter((match) => match !== null)
    .map((match) => match[1]);

  if (programs.length > 0) {
    // npm sets the runtime in an IF/ELSE pair; every assignment must point at
    // Node, otherwise the fast path would run a bun/deno entry under Node.
    if (!programs.every(isNodeProgram)) return null;
    const target = nodeDelegationTarget(lines);
    if (!target) return null;
    const entry = expandShimPath(target, shimPath);
    if (!entry || !existsSync(entry) || !isNodeEntry(entry)) return null;
    return { kind: 'node', entry, nodeCommand: resolveNodeCommand(programs, shimPath) };
  }

  // Native shim: no runtime is selected; cmd-shim emits one `"<exe>" %*` line.
  const delegationLines = lines.filter((line) => line.includes('%*'));
  if (delegationLines.length !== 1) return null;
  const nativeLine = SHIM_NATIVE_LINE_RE.exec(delegationLines[0]);
  if (!nativeLine) return null;
  const rawTarget = nativeLine[1];
  if (!SHIM_TARGET_PREFIX.test(rawTarget)) return null;
  const file = expandShimPath(rawTarget, shimPath);
  if (!file || !SHIM_NATIVE_EXT.test(file) || !existsSync(file)) return null;
  return { kind: 'native', file };
}

function prependPathDir(env, dir) {
  if (!dir || dir === '.') return env;
  const current = env.PATH || env.Path || '';
  const parts = current ? current.split(';') : [];
  if (!parts.includes(dir)) parts.unshift(dir);
  const merged = parts.join(';');
  env.PATH = merged;
  env.Path = merged;
  return env;
}

/**
 * Build a spawn/spawnSync invocation that can run Windows npm `.cmd`/`.bat`
 * shims without `shell: true`.
 *
 * Node's `shell: true` concatenates `file + ' ' + args` and does **not** quote
 * `file`. A shim under npm's default prefix (`C:\Program Files\nodejs\opencode.cmd`)
 * is then re-parsed by cmd as `'C:\Program'` (exit code 1). Passing a
 * pre-quoted file into `shell: true` is also fragile: Node wraps the whole
 * command again (`cmd /s /c "…"`), and a second quote pair becomes `""C:\Program`.
 *
 * Instead, launch `cmd.exe /d /s /c` ourselves with `windowsVerbatimArguments`
 * and invoke the shim by its **quoted full path** after prepending its
 * directory to PATH. The full path is required, not cosmetic: a batch executed
 * via a PATH lookup by bare name receives `%0` as typed, so `%~dp0` inside the
 * script expands to the child process's CWD instead of the script's own
 * directory — every `%~dp0`-based launcher (npm shims, the mcode release
 * manager reading `<"%~dp0current"`) then reads its sibling files from the
 * wrong place and dies with cmd's localized "file not found" + exit 1.
 * `/s` strips exactly the outer quote pair, so the quoted single token
 * survives spaces and parentheses in the path.
 *
 * @param {string} bin
 * @param {string[]} [args]
 * @param {import('child_process').SpawnOptions & { redirectTo?: string }} [extraOptions]
 * @param {boolean} [forceWindows] - test hook; defaults to process.platform === 'win32'
 * @returns {{ file: string, args: string[], options: object }}
 */
export function resolveCliSpawn(
  bin,
  args = [],
  extraOptions = {},
  forceWindows = process.platform === 'win32',
) {
  const { redirectTo, ...options } = extraOptions || {};
  const normalized = stripOuterQuotes(bin);
  const isShim = forceWindows && /\.(cmd|bat)$/i.test(normalized);
  // `.cmd`/`.bat` must go through cmd (CVE-2024-27980). File-redirect
  // recovery for Bun-on-Windows also needs cmd, including `.exe` paths.
  const needsCmd = isShim || (forceWindows && Boolean(redirectTo));

  if (needsCmd) {
    // cmd.exe ends the command at an embedded line break, so a multi-line prompt
    // reaches the CLI truncated at its first newline — OpenCode and Pi pass the
    // prompt as an argument. Spawn the shim's delegate directly instead:
    // CreateProcess passes argv with newlines intact. A redirected command must
    // stay on cmd.exe — the redirect lives in that line.
    if (!redirectTo && isShim && args.some((arg) => typeof arg === 'string' && /[\r\n]/.test(arg))) {
      const shimTarget = resolveCmdShimTarget(normalized);
      if (shimTarget) {
        // Same PATH as the cmd path below: the shim directory leads, so a bare
        // `node` resolves to the runtime the shim itself would pick.
        const env = prependPathDir(
          { ...(options.env || process.env) },
          pathWin32.dirname(normalized),
        );
        const direct = shimTarget.kind === 'node'
          ? { file: shimTarget.nodeCommand, args: [shimTarget.entry, ...args] }
          : { file: shimTarget.file, args };
        return {
          ...direct,
          options: {
            ...options,
            env,
            shell: false,
            windowsHide: options.windowsHide !== false,
          },
        };
      }
    }
    const looksLikePath = pathWin32.isAbsolute(normalized) || /[\\/]/.test(normalized);
    const env = prependPathDir(
      { ...(options.env || process.env) },
      looksLikePath ? pathWin32.dirname(normalized) : '',
    );
    // See the doc block: the shim MUST be invoked by its quoted full path —
    // a bare-name PATH lookup leaves %~dp0 pointing at the child's CWD.
    let command = [normalized, ...args].map(quoteCmdArg).join(' ');
    if (redirectTo) command += ` > ${quoteCmdArg(redirectTo)}`;
    return {
      file: env.ComSpec || env.COMSPEC || process.env.ComSpec || 'cmd.exe',
      args: ['/d', '/s', '/c', `"${command}"`],
      options: {
        ...options,
        env,
        shell: false,
        windowsVerbatimArguments: true,
        windowsHide: options.windowsHide !== false,
      },
    };
  }

  return {
    file: normalized,
    args,
    options: {
      ...options,
      ...(forceWindows ? { windowsHide: options.windowsHide !== false } : {}),
    },
  };
}

/**
 * Decode CLI stdout/stderr. Windows `cmd` often emits GBK/CP936, which Node
 * turns into U+FFFD replacement characters when forced to UTF-8.
 *
 * The GBK retry is win32-only: a U+FFFD elsewhere is genuine broken output
 * (binary, truncation), and re-decoding it as GBK garbles correct UTF-8. It
 * also must only run on a COMPLETE buffer — a multi-byte character split
 * across stream chunk boundaries makes every chunk contain U+FFFD, so the
 * per-chunk retry would mis-decode healthy UTF-8 streams (see runCliStreaming,
 * which feeds the decoder whole tails, not chunks).
 *
 * @param {string|Buffer|null|undefined} value
 * @param {object} [options]
 * @param {boolean} [options.forceWindows] - test hook; defaults to win32
 * @returns {string}
 */
export function decodeCliOutput(value, { forceWindows = process.platform === 'win32' } = {}) {
  if (value == null) return '';
  if (typeof value === 'string') return value;
  const buf = Buffer.isBuffer(value) ? value : Buffer.from(value);
  const utf8 = buf.toString('utf8');
  if (!forceWindows || !utf8.includes('\uFFFD')) return utf8;
  for (const label of ['gbk', 'gb18030']) {
    try {
      return new TextDecoder(label).decode(buf);
    } catch {
      // Node builds without full ICU cannot decode GBK; try the next label.
    }
  }
  return utf8;
}

/**
 * Pick the best match from `where` output lines on Windows.
 * Prefer `.exe` / `.cmd` / `.bat` over extensionless npm bash shims.
 *
 * @param {string[]|null|undefined} matches
 * @returns {string|null}
 */
export function selectWindowsWhereMatch(matches) {
  const lines = (Array.isArray(matches) ? matches : [])
    .map((line) => String(line || '').trim())
    .filter(Boolean);
  if (lines.length === 0) return null;

  for (const ext of WINDOWS_SPAWNABLE_PRIORITY) {
    const hit = lines.find((line) => line.toLowerCase().endsWith(ext));
    if (hit) return hit;
  }
  return lines[0];
}

/**
 * If `bin` is an absolute/relative path without a spawnable Windows extension
 * and a sibling `.exe`/`.cmd`/`.bat` exists, return that sibling.
 *
 * Bare names (`pi`) are left unchanged so PATH+PATHEXT still apply at spawn.
 *
 * @param {string} bin
 * @param {(path: string) => boolean} [existsFn]
 * @param {boolean} [forceWindows] - test hook; defaults to process.platform === 'win32'
 * @returns {string}
 */
export function resolveWindowsSpawnableBin(
  bin,
  existsFn = pathExists,
  forceWindows = process.platform === 'win32',
) {
  if (!forceWindows || typeof bin !== 'string') return bin;
  const trimmed = bin.trim();
  if (!trimmed) return bin;
  if (WINDOWS_SPAWNABLE_EXT.test(trimmed)) return trimmed;

  // Bare command names: let PATHEXT / shell resolve; do not invent a path.
  const looksLikePath = isAbsolute(trimmed)
    || trimmed.includes('/')
    || trimmed.includes('\\')
    || /^[A-Za-z]:/.test(trimmed);
  if (!looksLikePath) return trimmed;

  for (const ext of WINDOWS_SPAWNABLE_PRIORITY) {
    const candidate = `${trimmed}${ext}`;
    if (existsFn(candidate)) return candidate;
  }
  return trimmed;
}

function firstNonEmpty(...values) {
  for (const value of values) {
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (trimmed) return trimmed;
    }
  }
  return null;
}

function pathExists(candidate) {
  try {
    return typeof candidate === 'string' && candidate.length > 0 && existsSync(candidate);
  } catch {
    return false;
  }
}

/**
 * Shells allowed for login-env probing: `$SHELL` is attacker-influenced, so only
 * standard system/Homebrew shell binaries may be invoked.
 */
export const ALLOWED_LOGIN_SHELLS = new Set([
  '/bin/zsh', '/bin/bash', '/bin/sh',
  '/usr/bin/zsh', '/usr/bin/bash', '/usr/bin/sh',
  '/usr/local/bin/zsh', '/usr/local/bin/bash',
  '/opt/homebrew/bin/zsh', '/opt/homebrew/bin/bash',
  '/usr/local/bin/fish', '/opt/homebrew/bin/fish',
]);

/**
 * Resolve a binary through the user's login shell (non-Windows only). Returns
 * an absolute path or null. The binary name is an internal constant; the result
 * is validated against the filesystem before use.
 *
 * @param {string} binaryName
 * @param {string} [shellOverride] - test hook; defaults to allowlisted $SHELL
 * @param {NodeJS.ProcessEnv} [env] - environment for $SHELL and the child probe
 * @returns {string|null}
 */
export function whichViaLoginShell(binaryName, shellOverride, env = process.env) {
  if (process.platform === 'win32') return null;
  if (!/^[a-z0-9._-]+$/i.test(String(binaryName || ''))) return null;
  let shell = shellOverride || env.SHELL || '';
  if (!ALLOWED_LOGIN_SHELLS.has(shell)) {
    shell = ['/bin/zsh', '/bin/bash', '/bin/sh'].find((candidate) => pathExists(candidate)) || '';
  }
  if (!shell) return null;
  const fish = shell.endsWith('fish');
  // -l -i: nvm/fnm/mise only export PATH from interactive login rc files.
  const args = fish
    ? ['-c', `command -v ${binaryName}`]
    : ['-l', '-i', '-c', `command -v ${binaryName}`];
  try {
    const output = execFileSync(shell, args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      env,
      timeout: 8000,
    });
    const first = String(output || '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean);
    if (first && first.startsWith('/') && pathExists(first)) return first;
    return null;
  } catch {
    return null;
  }
}

/**
 * npm global installs on Windows ship `.cmd` shims, not `.exe`.
 * @param {string} binaryName
 * @returns {string[]}
 */
function candidateExeNames(binaryName) {
  return process.platform === 'win32'
    ? [`${binaryName}.cmd`, `${binaryName}.bat`, `${binaryName}.exe`, binaryName]
    : [binaryName];
}

/**
 * Every PATH match for `binaryName` in discovery order. The whole list
 * survives: an earlier, broken install must not hide a later, working one
 * (`which -a` / `where` list both).
 *
 * @param {string} binaryName
 * @param {NodeJS.ProcessEnv} [env] - environment whose PATH drives the lookup
 * @returns {string[]}
 */
function whichAllOnPath(binaryName, env = process.env) {
  try {
    if (process.platform === 'win32') {
      let output;
      try {
        output = execFileSync('where.exe', [binaryName], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
          env,
          windowsHide: true,
        });
      } catch {
        output = execSync(`where ${binaryName}`, {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
          env,
          windowsHide: true,
        });
      }
      const lines = String(output || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
      // Keep the filesystem order stable while rating real executables first:
      // the extensionless bash shim cannot be CreateProcess'd by Node.
      const ranked = [...lines].sort((a, b) => windowsShimRank(a) - windowsShimRank(b));
      return ranked.map((line) => resolveWindowsSpawnableBin(line));
    }

    const output = execFileSync('which', ['-a', binaryName], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      env,
    });
    return String(output || '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

/** Lower rank = more spawnable on Windows; preserves relative order within a rank. */
function windowsShimRank(candidate) {
  const index = WINDOWS_SPAWNABLE_PRIORITY.findIndex((ext) => candidate.toLowerCase().endsWith(ext));
  return index === -1 ? WINDOWS_SPAWNABLE_PRIORITY.length : index;
}

/** Stable identity for a candidate: the symlink target when it resolves. */
function candidateIdentity(candidate) {
  try {
    return realpathSync(candidate);
  } catch {
    return candidate;
  }
}

/**
 * Ordered, deduplicated CLI candidates: env override, every PATH match, home
 * candidates, well-known bin dirs, then the login shell.
 *
 * Resolution must stay free of child-process probes (the CLI page owns version
 * detection), so only existing files are returned.
 *
 * @param {object} options
 * @param {string} options.binaryName
 * @param {string[]} [options.envKeys]
 * @param {string[]} [options.homeCandidates]
 * @param {NodeJS.ProcessEnv} [options.env] - environment for overrides and PATH
 *   lookup. Callers resolving on behalf of an untrusted request must pass a
 *   pristine snapshot — never the live, possibly injected, process.env.
 * @returns {string[]}
 */
export function listCliCandidates({ binaryName, envKeys = [], homeCandidates = [], env = process.env }) {
  const exeNames = candidateExeNames(binaryName);
  const seen = new Set();
  const candidates = [];
  const push = (candidate) => {
    if (typeof candidate !== 'string' || !candidate.trim()) return;
    const value = candidate.trim();
    const identity = candidateIdentity(value);
    if (seen.has(identity)) return;
    seen.add(identity);
    candidates.push(value);
  };

  const envOverride = firstNonEmpty(...envKeys.map((key) => env[key]));
  if (envOverride) {
    push(resolveWindowsSpawnableBin(envOverride));
  }

  for (const fromPath of whichAllOnPath(binaryName, env)) {
    if (pathExists(fromPath) && !isDeadCmdShim(fromPath)) push(fromPath);
  }

  const home = homedir();
  for (const template of homeCandidates) {
    for (const exeName of exeNames) {
      const resolved = template
        .replace('{home}', home)
        .replace('{localAppData}', env.LOCALAPPDATA || join(home, 'AppData', 'Local'))
        .replace('{bin}', exeName)
        .replace('{name}', binaryName);
      const spawnable = resolveWindowsSpawnableBin(resolved);
      if (pathExists(spawnable) && !isDeadCmdShim(spawnable)) push(spawnable);
    }
  }

  for (const dir of commonCliBinDirs(home, env)) {
    for (const exeName of exeNames) {
      const resolved = join(dir, exeName);
      if (pathExists(resolved) && !isDeadCmdShim(resolved)) push(resolveWindowsSpawnableBin(resolved));
    }
  }

  const fromShell = whichViaLoginShell(binaryName, undefined, env);
  if (fromShell) {
    const spawnable = resolveWindowsSpawnableBin(fromShell);
    if (!isDeadCmdShim(spawnable)) push(spawnable);
  }

  return candidates;
}

/**
 * @param {object} options
 * @param {string} options.binaryName - e.g. "grok" | "kimi" | "opencode"
 * @param {string[]} [options.envKeys] - env var names for path override
 * @param {string[]} [options.homeCandidates] - absolute-ish candidates under $HOME
 *   (use `{home}` placeholder or pass full relative segments)
 * @param {NodeJS.ProcessEnv} [options.env] - environment for overrides and PATH
 *   lookup (see listCliCandidates for why callers pass a pristine snapshot)
 * @returns {string}
 */
export function resolveCliPath({ binaryName, envKeys = [], homeCandidates = [], env = process.env }) {
  const exeNames = candidateExeNames(binaryName);

  const envOverride = firstNonEmpty(...envKeys.map((key) => env[key]));
  if (envOverride) {
    return resolveWindowsSpawnableBin(envOverride);
  }

  // `where <name>` (no extension) honors PATHEXT; we then prefer .cmd/.exe.
  // A stale shim left on PATH by a removed install (isDeadCmdShim) is skipped
  // so discovery falls through to the well-known install dirs below.
  const aliveFromPath = whichAllOnPath(binaryName, env).find((c) => pathExists(c) && !isDeadCmdShim(c));
  if (aliveFromPath) return resolveWindowsSpawnableBin(aliveFromPath);

  const home = homedir();
  for (const template of homeCandidates) {
    for (const exeName of exeNames) {
      const resolved = template
        .replace('{home}', home)
        .replace('{localAppData}', env.LOCALAPPDATA || join(home, 'AppData', 'Local'))
        .replace('{bin}', exeName)
        .replace('{name}', binaryName);
      const spawnable = resolveWindowsSpawnableBin(resolved);
      if (pathExists(spawnable) && !isDeadCmdShim(spawnable)) return spawnable;
    }
  }

  // Version managers (nvm/fnm/mise/asdf) and other well-known bin dirs. This
  // must stay in sync with the spawn PATH enrichment in commonCliBinDirs so a
  // resolved path can actually launch.
  for (const dir of commonCliBinDirs(home, env)) {
    for (const exeName of exeNames) {
      const resolved = join(dir, exeName);
      const spawnable = resolveWindowsSpawnableBin(resolved);
      if (pathExists(spawnable) && !isDeadCmdShim(spawnable)) return spawnable;
    }
  }

  // Last resort: the user's login shell. IDE/daemon processes can run with a
  // minimal PATH, so CLIs installed via nvm/fnm/mise/asdf or custom prefixes
  // only become visible once the login rc files are sourced.
  const fromShell = whichViaLoginShell(binaryName, undefined, env);
  if (fromShell) {
    const spawnable = resolveWindowsSpawnableBin(fromShell);
    if (!isDeadCmdShim(spawnable)) return spawnable;
  }

  return binaryName;
}

/**
 * Prepend extra bin dirs to PATH when missing (IDE PATH is often sparse).
 * binDirs is priority-ordered (see versionManagerBinDirs: "newest versions
 * first"), so prepend it as a block to keep that order intact. Per-dir
 * unshift would reverse it, letting the oldest nvm version's `node` shadow
 * newer ones when a `#!/usr/bin/env node` npm shim is spawned.
 * @param {NodeJS.ProcessEnv} env
 * @param {string[]} binDirs
 */
export function enrichPathWithBinDirs(env, binDirs = []) {
  const pathKey = process.platform === 'win32' ? 'Path' : 'PATH';
  const sep = process.platform === 'win32' ? ';' : ':';
  const current = env[pathKey] || env.PATH || '';
  const parts = current ? current.split(sep) : [];
  const extra = [];
  for (const dir of binDirs) {
    if (dir && !parts.includes(dir) && !extra.includes(dir)) {
      extra.push(dir);
    }
  }
  env[pathKey] = [...extra, ...parts].join(sep);
  if (pathKey !== 'PATH') {
    env.PATH = env[pathKey];
  }
}

/**
 * Spawn env for a resolved CLI binary. The binary's own dir leads PATH so a
 * `#!/usr/bin/env node` npm shim launches with the node it was installed
 * under — a stale node from an unrelated version-manager dir must not
 * shadow it (pi under Node <22.8 dies with "node:module does not provide an
 * export named 'enableCompileCache'"). Bare names add no dir.
 * @param {string} bin - resolved CLI path
 * @param {string} [home]
 * @param {NodeJS.ProcessEnv} [baseEnv]
 * @returns {NodeJS.ProcessEnv}
 */
export function buildCliSpawnEnv(bin, home = homedir(), baseEnv = process.env) {
  const env = { ...baseEnv };
  const dirs = commonCliBinDirs(home);
  const normalized = stripOuterQuotes(bin);
  if (isAbsolute(normalized)) {
    dirs.unshift(dirname(normalized));
  }
  enrichPathWithBinDirs(env, dirs);
  return env;
}

export function resolveGrokCliPath() {
  return resolveCliPath({
    binaryName: 'grok',
    envKeys: ['GROK_BIN', 'GROK_PATH', 'GROK_CLI_PATH'],
    homeCandidates: [
      '{home}/.grok/bin/{bin}',
      '{home}/.local/bin/{bin}',
    ],
  });
}

/**
 * Node version-manager global bin dirs. IDEs launched from Finder/launchd get
 * a sparse PATH, so npm CLIs installed under nvm/fnm/mise/asdf version dirs are
 * invisible unless the login shell is sourced — and the login-shell fallback is
 * fragile (slow or stdin-blocking rc files). Scan the well-known roots directly.
 *
 * Each dir also contains its own `node`, so adding these to the spawn PATH lets
 * `#!/usr/bin/env node` npm shims launch. Newest versions first.
 *
 * @param {string} [home]
 * @returns {string[]}
 */
export function versionManagerBinDirs(home = homedir()) {
  const dirs = [];
  if (!home) return dirs;
  if (process.platform === 'win32') return dirs;
  // Static single-node managers (bin dir sits next to the managed node).
  dirs.push(
    join(home, '.hermes', 'node', 'bin'),
    join(home, '.volta', 'bin'),
    join(home, '.fnm', 'aliases', 'default', 'bin'),
    join(home, '.nvmd', 'bin'),
  );
  // Per-version managers: one global bin dir per installed node version.
  const versionedRoots = [
    { root: join(home, '.nvm', 'versions', 'node'), binSub: ['bin'] },
    { root: join(home, '.local', 'share', 'fnm', 'node-versions'), binSub: ['installation', 'bin'] },
    { root: join(home, '.local', 'share', 'mise', 'installs', 'node'), binSub: ['bin'] },
    { root: join(home, '.asdf', 'installs', 'nodejs'), binSub: ['bin'] },
  ];
  for (const { root, binSub } of versionedRoots) {
    for (const version of listVersionDirsDesc(root)) {
      dirs.push(join(root, version, ...binSub));
    }
  }
  return dirs;
}

/** Directory names under `root` that look like versions, newest first. */
function listVersionDirsDesc(root) {
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
    .map((entry) => entry.name)
    .filter((name) => /\d/.test(name))
    .sort(compareVersionNamesDesc);
}

/** Numeric-descending compare for names like `v22.22.3` / `24.11.1`. */
function compareVersionNamesDesc(a, b) {
  const pa = a.split(/\D+/).filter(Boolean).map(Number);
  const pb = b.split(/\D+/).filter(Boolean).map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pb[i] || 0) - (pa[i] || 0);
    if (diff !== 0) return diff;
  }
  return a < b ? 1 : a > b ? -1 : 0;
}

/**
 * Common user-level CLI install dirs (IDE PATH is often sparse / no login shell).
 * Used both for binary resolution and spawn PATH enrichment.
 *
 * @param {string} [home]
 * @param {NodeJS.ProcessEnv} [env] - source of APPDATA/LOCALAPPDATA/ProgramFiles
 */
export function commonCliBinDirs(home = homedir(), env = process.env) {
  const dirs = [];
  if (!home) return dirs;
  dirs.push(
    join(home, '.kimi-code', 'bin'),
    join(home, '.kimi', 'bin'),
    join(home, '.moonshot', 'bin'),
    join(home, '.opencode', 'bin'),
    join(home, '.local', 'share', 'opencode', 'bin'),
    join(home, '.grok', 'bin'),
    join(home, '.pi', 'bin'),
    join(home, '.omp', 'bin'),
    join(home, '.bun', 'bin'),
    join(home, '.minimax', 'bin'),
    join(home, '.minimax-code'),
    join(home, '.claude', 'bin'),
    join(home, '.yarn', 'bin'),
    // pnpm global installs (PNPM_HOME defaults per platform)
    join(home, 'Library', 'pnpm'),
    join(home, '.local', 'share', 'pnpm'),
    join(home, '.local', 'bin'),
    join(home, '.cargo', 'bin'),
  );
  // Version-manager dirs carry both the npm-installed CLI shims and the `node`
  // those `#!/usr/bin/env node` shims need at spawn time.
  dirs.push(...versionManagerBinDirs(home));
  if (process.platform === 'win32') {
    // npm global bin dir on Windows (e.g. C:\Users\<user>\AppData\Roaming\npm).
    const appData = env.APPDATA || join(home, 'AppData', 'Roaming');
    dirs.push(join(appData, 'npm'));
    // OMP Windows native installer (e.g. C:\Users\<user>\AppData\Local\omp).
    const localAppData = env.LOCALAPPDATA || join(home, 'AppData', 'Local');
    dirs.push(join(localAppData, 'omp'));
    const programFiles = env.ProgramFiles || 'C:\\Program Files';
    dirs.push(join(programFiles, 'nodejs'));
    const programFilesX86 = env['ProgramFiles(x86)'];
    if (programFilesX86) dirs.push(join(programFilesX86, 'nodejs'));
  }
  return dirs;
}

export function resolveKimiCliPath() {
  return resolveCliPath({
    binaryName: 'kimi',
    envKeys: ['KIMI_BIN', 'KIMI_PATH', 'KIMI_CLI_PATH', 'KIMI_CODE_BIN'],
    homeCandidates: [
      // Official kimi-code install location (current)
      '{home}/.kimi-code/bin/{bin}',
      '{home}/.local/bin/{bin}',
      // Legacy install paths
      '{home}/.kimi/bin/{bin}',
      '{home}/.moonshot/bin/{bin}',
    ],
  });
}

/**
 * The npm / official installers expose `opencode`; the OpenCode desktop app
 * ships its bundled CLI as `opencode-cli` (e.g. `opencode-cli.exe` on Windows).
 * Try `opencode` first, then fall back to `opencode-cli`.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function resolveOpenCodeCliPath(env = process.env) {
  const envKeys = ['OPENCODE_BIN', 'OPENCODE_PATH', 'OPENCODE_CLI_PATH'];
  const homeCandidates = [
    '{home}/.opencode/bin/{bin}',
    '{home}/.local/bin/{bin}',
    '{home}/.local/share/opencode/bin/{bin}',
  ];
  const opencode = resolveCliPath({ binaryName: 'opencode', envKeys, env, homeCandidates });
  if (opencode !== 'opencode') {
    return opencode;
  }
  const desktopCli = resolveCliPath({ binaryName: 'opencode-cli', envKeys, env, homeCandidates });
  // resolveCliPath returns the bare name when nothing resolved; keep `opencode`
  // as the unresolved fallback so error messages stay unchanged.
  return desktopCli !== 'opencode-cli' ? desktopCli : opencode;
}

export function resolvePiCliPath() {
  return resolveCliPath({
    binaryName: 'pi',
    envKeys: ['PI_BIN', 'PI_PATH', 'PI_CLI_PATH'],
    homeCandidates: [
      '{home}/.pi/bin/{bin}',
      '{home}/.local/bin/{bin}',
    ],
  });
}

export function resolveOmpCliPath() {
  return resolveCliPath({
    binaryName: 'omp',
    envKeys: ['OMP_BIN', 'OMP_PATH', 'OMP_CLI_PATH'],
    homeCandidates: [
      '{home}/.omp/bin/{bin}',
      '{home}/.bun/bin/{bin}',
      // Windows native installer: %LOCALAPPDATA%\omp\omp.exe
      '{localAppData}/omp/{bin}',
      '{home}/.local/bin/{bin}',
    ],
  });
}

export function resolveMiniMaxCliPath() {
  // Official installer exposes `minimax`; npm global installs expose `mcode`.
  // Try the official name first, then fall back to the npm bin name.
  const envKeys = ['MINIMAX_BIN', 'MINIMAX_PATH', 'MINIMAX_CLI_PATH', 'MCODE_BIN'];
  const minimax = resolveCliPath({
    binaryName: 'minimax',
    envKeys,
    homeCandidates: [
      '{home}/.minimax/bin/{bin}',
      '{home}/.local/bin/{bin}',
    ],
  });
  if (minimax !== 'minimax') {
    return minimax;
  }
  const mcode = resolveCliPath({
    binaryName: 'mcode',
    envKeys,
    homeCandidates: [
      '{home}/.minimax-code/{bin}',
      '{home}/.minimax/bin/{bin}',
      '{home}/.local/bin/{bin}',
    ],
  });
  // resolveCliPath returns the bare name when nothing resolved; prefer mcode's
  // result (it may be a real path) and only fall back to `minimax` at the very end.
  return mcode !== 'mcode' ? mcode : minimax;
}

export function resolveGeminiCliPath() {
  const homeCandidates = ['{home}/.local/bin/{bin}'];
  if (process.platform === 'win32') {
    // Keep chat and native quota queries able to discover the standalone install without PATH.
    homeCandidates.push('{localAppData}/agy/bin/{bin}');
  }
  return resolveCliPath({
    binaryName: 'agy',
    envKeys: ['GEMINI_BIN', 'GEMINI_PATH', 'GEMINI_CLI_PATH'],
    homeCandidates,
  });
}

export function resolveDevinCliPath() {
  // The official installer links ~/.local/bin/devin; Devin Desktop bundles its own CLI.
  const homeCandidates = ['{home}/.local/bin/{bin}'];
  if (process.platform === 'darwin') {
    homeCandidates.push(
      '/Applications/Devin.app/Contents/Resources/app/extensions/windsurf/devin/bin/{bin}',
      '{home}/Applications/Devin.app/Contents/Resources/app/extensions/windsurf/devin/bin/{bin}',
    );
  } else if (process.platform === 'win32') {
    homeCandidates.push('{localAppData}/devin/bin/{bin}', '{localAppData}/Programs/devin/{bin}');
  }
  return resolveCliPath({
    binaryName: 'devin',
    envKeys: ['DEVIN_BIN', 'DEVIN_PATH', 'DEVIN_CLI_PATH'],
    homeCandidates,
  });
}
