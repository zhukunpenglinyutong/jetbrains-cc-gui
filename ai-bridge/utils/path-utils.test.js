import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { resolve, dirname } from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { homedir } from 'os';
import { spawnSync } from 'child_process';
import {
  selectWorkingDirectory,
  isBridgeDirectory,
  isTempDirectory,
  getTempPathPrefixes,
  normalizePathForComparison,
  getClaudeProjectKey,
  getClaudeProjectSessionFilePath,
  getClaudeProjectSessionFileCandidates,
  isMainEntryModule,
  getClaudeDir,
  getPluginClaudeSettingsPath,
  getClaudeJsonPath,
  getClaudeSettingsDisplayPath,
} from './path-utils.js';

// This test sits in <bridge>/utils/, so the bridge install dir is one level up.
// Resolve symlinks the same way path-utils.js does so equality checks stay stable.
function resolveBridgeDir() {
  const dir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  try {
    return fs.realpathSync(dir);
  } catch {
    return dir;
  }
}
const BRIDGE_DIR = resolveBridgeDir();

const samePath = (a, b) => normalizePathForComparison(a) === normalizePathForComparison(b);

/**
 * Runs `fn` with IDEA_PROJECT_PATH / PROJECT_PATH cleared, restoring them after
 * so working-directory resolution is exercised without ambient project env.
 */
function withoutProjectEnv(fn) {
  const keys = ['IDEA_PROJECT_PATH', 'PROJECT_PATH'];
  const saved = {};
  for (const k of keys) {
    saved[k] = Object.prototype.hasOwnProperty.call(process.env, k) ? process.env[k] : undefined;
    delete process.env[k];
  }
  try {
    return fn();
  } finally {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

test('isBridgeDirectory matches the ai-bridge install dir', () => {
  assert.equal(isBridgeDirectory(BRIDGE_DIR), true);
});

test('isBridgeDirectory rejects unrelated, empty, and nullish paths', () => {
  assert.equal(isBridgeDirectory(homedir()), false);
  assert.equal(isBridgeDirectory(''), false);
  assert.equal(isBridgeDirectory(null), false);
  assert.equal(isBridgeDirectory(undefined), false);
});

test('selectWorkingDirectory never resolves to the bridge dir (issue #1343)', () => {
  withoutProjectEnv(() => {
    const result = selectWorkingDirectory(BRIDGE_DIR);
    assert.ok(!samePath(result, BRIDGE_DIR), `expected a non-bridge dir, got ${result}`);
  });
});

test('selectWorkingDirectory prefers IDEA_PROJECT_PATH over a bridge-dir request', () => {
  withoutProjectEnv(() => {
    const projectPath = homedir(); // a real, existing dir that is not the bridge dir
    process.env.IDEA_PROJECT_PATH = projectPath;
    assert.ok(samePath(selectWorkingDirectory(BRIDGE_DIR), projectPath));
  });
});

test('selectWorkingDirectory returns a valid requested cwd unchanged', () => {
  withoutProjectEnv(() => {
    const home = homedir();
    assert.ok(samePath(selectWorkingDirectory(home), resolve(home)));
  });
});

test('selectWorkingDirectory rejects IDEA_PROJECT_PATH set to bridge dir (issue #1343)', () => {
  // Simulates a developer working on the bridge itself with IDEA_PROJECT_PATH
  // pointing at the bridge root — the fallback must not return the bridge dir.
  const saved = process.env.IDEA_PROJECT_PATH;
  process.env.IDEA_PROJECT_PATH = BRIDGE_DIR;
  delete process.env.PROJECT_PATH;
  try {
    const result = selectWorkingDirectory('');
    assert.ok(!samePath(result, BRIDGE_DIR), `expected non-bridge fallback, got ${result}`);
  } finally {
    if (saved === undefined) delete process.env.IDEA_PROJECT_PATH;
    else process.env.IDEA_PROJECT_PATH = saved;
  }
});

test('selectWorkingDirectory skips bridge dir when it appears as process.cwd() candidate', () => {
  // When run from the bridge dir (typical daemon startup), an empty requestedCwd
  // must not resolve to the bridge dir.
  withoutProjectEnv(() => {
    if (!samePath(process.cwd(), BRIDGE_DIR)) return; // only meaningful from bridge dir
    const result = selectWorkingDirectory('');
    assert.ok(!samePath(result, BRIDGE_DIR), `expected non-bridge dir, got ${result}`);
  });
});

test('getClaudeProjectKey matches the session writer for common paths', () => {
  assert.equal(getClaudeProjectKey('D:\\Projects\\My Project'), 'D--Projects-My-Project');
  assert.equal(getClaudeProjectKey('/Users/test/demo'), '-Users-test-demo');
});

test('getClaudeProjectKey resolves symlinked project paths like the CLI (issue #1789)', () => {
  const realDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-gui-key-real-'));
  const linkDir = `${realDir}-link`;
  try {
    let linkCreated = true;
    try {
      fs.symlinkSync(realDir, linkDir, 'dir');
    } catch {
      linkCreated = false;
    }
    if (!linkCreated) return; // platform refused to create a symlink
    // The temporary directory itself can be an alias (e.g. /var on macOS).
    const canonicalKey = fs.realpathSync(realDir).replace(/[^a-zA-Z0-9]/g, '-');
    assert.equal(getClaudeProjectKey(linkDir), canonicalKey);
    const sessionFile = getClaudeProjectSessionFilePath('session-1', linkDir);
    assert.ok(sessionFile.includes(canonicalKey));
    const candidates = getClaudeProjectSessionFileCandidates('session-1', linkDir);
    assert.equal(candidates.length, 2);
    assert.equal(candidates[0], sessionFile);
    assert.ok(candidates[1].includes(linkDir.replace(/[^a-zA-Z0-9]/g, '-')));
  } finally {
    try {
      fs.unlinkSync(linkDir);
    } catch {
      // link may not exist when creation failed
    }
    fs.rmSync(realDir, { recursive: true, force: true });
  }
});

test('getClaudeProjectKey falls back to raw encoding for nonexistent paths', () => {
  const ghost = path.join(os.tmpdir(), 'cc-gui-nonexistent-ghost');
  assert.equal(getClaudeProjectKey(ghost), ghost.replace(/[^a-zA-Z0-9]/g, '-'));
});

test('getClaudeProjectKey preserves the complete key for long paths', () => {
  const longPath = `C:\\Users\\name\\${'deep\\'.repeat(60)}project`;
  const projectKey = getClaudeProjectKey(longPath);

  assert.equal(projectKey, longPath.replace(/[^a-zA-Z0-9]/g, '-'));
  assert.ok(projectKey.length > 200);
});

test('getClaudeProjectSessionFilePath uses the shared project key', () => {
  const cwd = `C:\\Users\\name\\${'deep\\'.repeat(60)}project`;
  const sessionFile = getClaudeProjectSessionFilePath('session-1', cwd);

  assert.ok(sessionFile.includes(getClaudeProjectKey(cwd)));
  assert.ok(sessionFile.endsWith('session-1.jsonl'));
});

test('getClaudeProjectSessionFilePath rejects path-like session IDs', () => {
  assert.throws(
    () => getClaudeProjectSessionFilePath('../outside', 'C:\\project'),
    /Invalid session ID/,
  );
});

test('isMainEntryModule returns false for non-entry imports', () => {
  // Under node --test, argv[1] is this test file, so this file's own
  // import.meta.url would be the entry. Pass the URL of another loaded
  // module (path-utils.js itself) to exercise the realpath comparison
  // and prove a non-entry module is rejected.
  const nonEntryUrl = pathToFileURL(resolve(BRIDGE_DIR, 'utils', 'path-utils.js')).href;
  assert.equal(isMainEntryModule(nonEntryUrl), false);
});

test('isMainEntryModule survives a junctioned entry path', (t) => {
  // Regression: launching through a Windows junction/symlink must still count
  // as the entry script. Node realpaths the entry module's URL, so the naive
  // URL comparison fails when the launcher passes the junctioned path
  // (JetBrains configs migrated to another drive via AppData\Roaming junction).
  const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'main-entry-'));
  try {
    const realDir = path.join(fixtureDir, 'real');
    const linkDir = path.join(fixtureDir, 'link');
    fs.mkdirSync(realDir);
    const entryPath = path.join(realDir, 'entry.mjs');
    fs.writeFileSync(entryPath, [
      `import { isMainEntryModule } from ${JSON.stringify(pathToFileURL(resolve(BRIDGE_DIR, 'utils', 'path-utils.js')).href)};`,
      'console.log(isMainEntryModule(import.meta.url) ? "ENTRY" : "NOT_ENTRY");',
      '',
    ].join('\n'));
    let linkPath = null;
    try {
      fs.symlinkSync(realDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir');
      linkPath = path.join(linkDir, 'entry.mjs');
    } catch {
      t.skip('symlink/junction creation not permitted on this host');
    }
    const run = (entry) => spawnSync(process.execPath, [entry], { encoding: 'utf8' });
    assert.equal(run(entryPath).stdout.trim(), 'ENTRY');
    if (linkPath) {
      assert.equal(run(linkPath).stdout.trim(), 'ENTRY');
    }
  } finally {
    fs.rmSync(fixtureDir, { recursive: true, force: true });
  }
});

test('getClaudeDir follows CLAUDE_CONFIG_DIR like the Claude CLI and defaults to ~/.claude', () => {
  const saved = process.env.CLAUDE_CONFIG_DIR;
  try {
    delete process.env.CLAUDE_CONFIG_DIR;
    assert.equal(path.basename(getClaudeDir()), '.claude');

    const custom = path.join(os.tmpdir(), 'cfg-work');
    process.env.CLAUDE_CONFIG_DIR = custom;
    assert.equal(getClaudeDir(), path.resolve(custom));

    process.env.CLAUDE_CONFIG_DIR = '   ';
    assert.equal(path.basename(getClaudeDir()), '.claude');
  } finally {
    if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = saved;
  }
});

function withConfigDir(value, fn) {
  const saved = process.env.CLAUDE_CONFIG_DIR;
  try {
    if (value === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = value;
    fn();
  } finally {
    if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = saved;
  }
}

test('getPluginClaudeSettingsPath is settings.json inside the Claude config directory', () => {
  withConfigDir(undefined, () => {
    assert.equal(getPluginClaudeSettingsPath(), path.join(fs.realpathSync(homedir()), '.claude', 'settings.json'));
  });
  const custom = path.join(os.tmpdir(), 'cfg-work');
  withConfigDir(custom, () => {
    assert.equal(getPluginClaudeSettingsPath(), path.join(path.resolve(custom), 'settings.json'));
    assert.equal(path.dirname(getPluginClaudeSettingsPath()), getClaudeDir());
  });
  withConfigDir('   ', () => {
    assert.equal(getPluginClaudeSettingsPath(), path.join(fs.realpathSync(homedir()), '.claude', 'settings.json'));
  });
});

test('getClaudeJsonPath is ~/.claude.json by default and moves into CLAUDE_CONFIG_DIR when it is set', () => {
  withConfigDir(undefined, () => {
    assert.equal(getClaudeJsonPath(), path.join(fs.realpathSync(homedir()), '.claude.json'));
  });
  const custom = path.join(os.tmpdir(), 'cfg-work');
  withConfigDir(custom, () => {
    assert.equal(getClaudeJsonPath(), path.join(path.resolve(custom), '.claude.json'));
  });
  withConfigDir('', () => {
    assert.equal(getClaudeJsonPath(), path.join(fs.realpathSync(homedir()), '.claude.json'));
  });
});

test('getClaudeSettingsDisplayPath keeps the familiar ~/.claude path until a directory is configured', () => {
  withConfigDir(undefined, () => {
    assert.equal(getClaudeSettingsDisplayPath(), '~/.claude/settings.json');
  });
  const custom = path.join(os.tmpdir(), 'cfg-work');
  withConfigDir(custom, () => {
    assert.equal(getClaudeSettingsDisplayPath(), path.join(path.resolve(custom), 'settings.json'));
  });
});

function withEnv(overrides, fn) {
  const saved = {};
  for (const key of Object.keys(overrides)) {
    saved[key] = Object.prototype.hasOwnProperty.call(process.env, key) ? process.env[key] : undefined;
    if (overrides[key] === undefined) delete process.env[key];
    else process.env[key] = overrides[key];
  }
  try {
    return fn();
  } finally {
    for (const key of Object.keys(overrides)) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
}

test('root-only temp settings do not disqualify ordinary working directories', () => {
  const roots = process.platform === 'win32' ? ['D:\\', 'D:///', '\\\\server\\share\\'] : ['/', '///'];
  for (const root of roots) {
    withEnv({ TMPDIR: root, TEMP: root, TMP: root }, () => {
      assert.equal(isTempDirectory(path.join(root, 'workspace', 'app')), false, root);
      assert.equal(isTempDirectory(process.platform === 'win32' ? 'C:\\Temp\\app' : '/tmp/app'), true);
    });
  }
});

test('temp directory detection normalizes both the configured and requested paths', () => {
  const root = path.parse(process.cwd()).root;
  const temp = path.join(root, 'custom', 'temp');
  const configured = path.join(root, 'custom') + '//./temp/';
  withEnv({ TMPDIR: configured, TEMP: configured, TMP: configured }, () => {
    assert.equal(isTempDirectory(temp), true);
    assert.equal(isTempDirectory(temp + '/child'), true);
    assert.equal(isTempDirectory(temp + '/../sibling'), false);
    assert.equal(isTempDirectory(temp + '-project'), false);
  });
});

test('isTempDirectory enforces path segment boundaries and normalizes trailing slashes', () => {
  if (process.platform === 'win32') {
    withEnv({ TEMP: 'D:\\custom-tmp\\', TMP: undefined, LOCALAPPDATA: 'D:\\LocalAppData' }, () => {
      assert.equal(isTempDirectory('C:\\Windows\\Temp'), true);
      assert.equal(isTempDirectory('C:\\Windows\\Temp\\sub'), true);
      assert.equal(isTempDirectory('C:\\Temp\\work'), true);
      assert.equal(isTempDirectory('C:\\Templates\\app'), false);
      assert.equal(isTempDirectory('C:\\Windows\\Temp-backup\\app'), false);

      assert.equal(isTempDirectory('D:\\custom-tmp'), true);
      assert.equal(isTempDirectory('D:\\custom-tmp\\sub'), true);
      assert.equal(isTempDirectory('D:\\custom-tmp-project'), false);

      assert.equal(isTempDirectory('D:\\LocalAppData\\Temp\\sub'), true);
      assert.equal(isTempDirectory('D:\\LocalAppData\\Programs\\my-app'), false);

      const prefixes = getTempPathPrefixes();
      assert.ok(prefixes.includes('c:/windows/temp'));
      assert.ok(prefixes.includes('c:/temp'));
      assert.ok(prefixes.includes('d:/custom-tmp'));
      assert.ok(!prefixes.includes('d:/custom-tmp/'));
    });
  } else {
    withEnv({ TMPDIR: '/custom/tmp-dir//' }, () => {
      assert.equal(isTempDirectory('/tmp'), true);
      assert.equal(isTempDirectory('/tmp/'), true);
      assert.equal(isTempDirectory('/tmp/sub/dir'), true);
      assert.equal(isTempDirectory('/var/tmp/sub'), true);
      assert.equal(isTempDirectory('/private/tmp/sub'), true);

      assert.equal(isTempDirectory('/tmp-project'), false);
      assert.equal(isTempDirectory('/tmp2/workspace'), false);
      assert.equal(isTempDirectory('/var/tmpfs/app'), false);
      assert.equal(isTempDirectory('/private/tmp-data'), false);

      assert.equal(isTempDirectory('/custom/tmp-dir'), true);
      assert.equal(isTempDirectory('/custom/tmp-dir/work'), true);
      assert.equal(isTempDirectory('/custom/tmp-dir-extra'), false);

      const prefixes = getTempPathPrefixes();
      assert.ok(prefixes.includes('/custom/tmp-dir'));
      assert.ok(!prefixes.includes('/custom/tmp-dir/'));
      assert.ok(!prefixes.includes('/custom/tmp-dir//'));
    });
  }
});
