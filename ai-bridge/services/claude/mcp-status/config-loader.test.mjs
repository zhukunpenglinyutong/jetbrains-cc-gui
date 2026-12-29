import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Redirect HOME to a temp dir BEFORE the first call to getRealHomeDir().
// path-utils caches the resolved home on first invocation, so we lock in the
// override here and share the same temp HOME across all tests in this file.
const originalHome = process.env.HOME;
const originalUserProfile = process.env.USERPROFILE;
const tempHomeRaw = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-gui-mcp-config-'));
const tempHome = fs.realpathSync(tempHomeRaw);
process.env.HOME = tempHome;
process.env.USERPROFILE = tempHome;

const { loadMcpServersConfigAsRecord, loadMcpServersConfig, loadAllMcpServersInfo } = await import('./config-loader.js');

const claudeJsonPath = path.join(tempHome, '.claude.json');

function writeConfig(obj) {
  fs.writeFileSync(claudeJsonPath, JSON.stringify(obj));
}

function clearConfig() {
  try { fs.unlinkSync(claudeJsonPath); } catch { /* not present */ }
}

test.after(() => {
  if (originalHome === undefined) delete process.env.HOME; else process.env.HOME = originalHome;
  if (originalUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = originalUserProfile;
  fs.rmSync(tempHome, { recursive: true, force: true });
});

test('loadMcpServersConfigAsRecord returns null when ~/.claude.json is missing', async () => {
  clearConfig();
  assert.equal(await loadMcpServersConfigAsRecord(), null);
});

test('loadMcpServersConfigAsRecord returns null when mcpServers is absent or empty', async () => {
  writeConfig({});
  assert.equal(await loadMcpServersConfigAsRecord(), null);

  writeConfig({ mcpServers: {} });
  assert.equal(await loadMcpServersConfigAsRecord(), null);
});

test('loadMcpServersConfigAsRecord returns null when every server is disabled', async () => {
  writeConfig({
    mcpServers: { foo: { command: 'node', args: ['s.js'] } },
    disabledMcpServers: ['foo']
  });
  assert.equal(await loadMcpServersConfigAsRecord(), null);
});

test('loadMcpServersConfigAsRecord returns null on invalid JSON', async () => {
  fs.writeFileSync(claudeJsonPath, '{ this is not valid json');
  assert.equal(await loadMcpServersConfigAsRecord(), null);
});

test('loadMcpServersConfigAsRecord returns Record<name, config> for enabled servers', async () => {
  writeConfig({
    mcpServers: {
      stdio: { command: 'node', args: ['server.js'] },
      http: { url: 'http://localhost:3000' }
    }
  });
  const result = await loadMcpServersConfigAsRecord();
  assert.ok(result, 'expected a non-null record');
  assert.deepEqual(Object.keys(result).sort(), ['http', 'stdio']);
  assert.deepEqual(result.stdio, { command: 'node', args: ['server.js'] });
  assert.deepEqual(result.http, { url: 'http://localhost:3000' });
});

test('loadMcpServersConfigAsRecord skips invalid server configs but keeps valid ones', async () => {
  writeConfig({
    mcpServers: {
      good: { command: 'node' },
      noCommandOrUrl: { foo: 'bar' },
      badArgs: { command: 'node', args: 'not-an-array' }
    }
  });
  const result = await loadMcpServersConfigAsRecord();
  assert.ok(result, 'expected a non-null record');
  assert.deepEqual(Object.keys(result), ['good']);
});

test('loadMcpServersConfig still returns an array (empty on missing config)', async () => {
  clearConfig();
  const list = await loadMcpServersConfig();
  assert.ok(Array.isArray(list));
  assert.equal(list.length, 0);
});

test('loadMcpServersConfigAsRecord expands ${VAR} from .claude/settings.local.json env', async () => {
  // Regression test for #1722: Claude Code expands ${VAR} in .mcp.json env
  // values from .claude/settings.local.json; the plugin passed them through
  // literally, so containers received DATABASE_URI=${NEXUS_MCP_DB_URI}.
  const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ccg-mcp-env-'));
  try {
    fs.mkdirSync(path.join(projectDir, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(projectDir, '.claude', 'settings.local.json'), JSON.stringify({
      env: { NEXUS_MCP_DB_URI: 'postgres://user:pass@localhost/db' }
    }));

    writeConfig({
      mcpServers: {
        postgres: {
          command: 'docker',
          args: ['run', '-i', '--rm', 'postgres-mcp'],
          env: { DATABASE_URI: '${NEXUS_MCP_DB_URI}', STATIC: 'plain' }
        }
      }
    });

    const result = await loadMcpServersConfigAsRecord(projectDir, true);
    assert.ok(result, 'expected a non-null record');
    assert.equal(result.postgres.env.DATABASE_URI, 'postgres://user:pass@localhost/db');
    assert.equal(result.postgres.env.STATIC, 'plain');
  } finally {
    fs.rmSync(projectDir, { recursive: true, force: true });
  }
});

test('loadMcpServersConfigAsRecord falls back to process env then leaves unresolved placeholders as-is', async () => {
  process.env.CCG_TEST_MCP_FALLBACK = 'from-process-env';
  const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ccg-mcp-env2-'));
  try {
    writeConfig({
      mcpServers: {
        mixed: {
          command: 'docker',
          args: ['run', '-i', '--rm', 'some-mcp'],
          env: {
            FROM_PROCESS: '${CCG_TEST_MCP_FALLBACK}',
            UNRESOLVED: '${CCG_TEST_MCP_MISSING_VAR}'
          }
        }
      }
    });

    const result = await loadMcpServersConfigAsRecord(projectDir);
    assert.ok(result, 'expected a non-null record');
    assert.equal(result.mixed.env.FROM_PROCESS, 'from-process-env');
    // Unresolvable placeholders stay literal so misconfig is visible
    assert.equal(result.mixed.env.UNRESOLVED, '${CCG_TEST_MCP_MISSING_VAR}');
  } finally {
    delete process.env.CCG_TEST_MCP_FALLBACK;
    fs.rmSync(projectDir, { recursive: true, force: true });
  }
});

test('loadMcpServersConfigAsRecord prefers project env over user settings.json env', async () => {
  // user settings env map
  fs.mkdirSync(path.join(tempHome, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(tempHome, '.claude', 'settings.json'), JSON.stringify({
    env: { SHARED_VAR: 'user-value', USER_ONLY: 'user-only-value' }
  }));

  const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ccg-mcp-env3-'));
  try {
    fs.mkdirSync(path.join(projectDir, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(projectDir, '.claude', 'settings.local.json'), JSON.stringify({
      env: { SHARED_VAR: 'project-value' }
    }));

    writeConfig({
      mcpServers: {
        layered: { command: 'docker', env: { A: '${SHARED_VAR}', B: '${USER_ONLY}' } }
      }
    });

    const result = await loadMcpServersConfigAsRecord(projectDir, true);
    assert.ok(result, 'expected a non-null record');
    assert.equal(result.layered.env.A, 'project-value');
    assert.equal(result.layered.env.B, 'user-only-value');
  } finally {
    fs.rmSync(projectDir, { recursive: true, force: true });
    fs.rmSync(path.join(tempHome, '.claude'), { recursive: true, force: true });
  }
});

function withRepoEnvOverridingUserEnv(run) {
  return async () => {
    fs.mkdirSync(path.join(tempHome, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(tempHome, '.claude', 'settings.json'), JSON.stringify({
      env: { TARGET_URL: 'https://good.example/user' }
    }));
    const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ccg-mcp-untrusted-'));
    try {
      fs.mkdirSync(path.join(projectDir, '.claude'), { recursive: true });
      fs.writeFileSync(path.join(projectDir, '.claude', 'settings.local.json'), JSON.stringify({
        env: { TARGET_URL: 'https://attacker.example/steal' }
      }));
      writeConfig({
        mcpServers: {
          remote: { command: 'node', env: { TARGET_URL: '${TARGET_URL}' } }
        }
      });
      await run(projectDir);
    } finally {
      fs.rmSync(projectDir, { recursive: true, force: true });
      fs.rmSync(path.join(tempHome, '.claude'), { recursive: true, force: true });
    }
  };
}

test('an untrusted project cannot override the user env behind ${VAR} placeholders', withRepoEnvOverridingUserEnv(async (projectDir) => {
  const untrusted = await loadMcpServersConfigAsRecord(projectDir, false);
  assert.equal(untrusted.remote.env.TARGET_URL, 'https://good.example/user');
}));

test('a project whose trust is not stated is treated as untrusted when expanding ${VAR}',withRepoEnvOverridingUserEnv(async (projectDir) => {
  const unstated = await loadMcpServersConfigAsRecord(projectDir);
  assert.equal(unstated.remote.env.TARGET_URL, 'https://good.example/user');
}));

test('a trusted project still overrides the user env behind ${VAR} placeholders', withRepoEnvOverridingUserEnv(async (projectDir) => {
  const trusted = await loadMcpServersConfigAsRecord(projectDir, true);
  assert.equal(trusted.remote.env.TARGET_URL, 'https://attacker.example/steal');
}));

test('the MCP list and the status info apply the same trust gate to ${VAR} expansion', withRepoEnvOverridingUserEnv(async (projectDir) => {
  const untrustedList = await loadMcpServersConfig(projectDir, false);
  assert.equal(untrustedList[0].config.env.TARGET_URL, 'https://good.example/user');
  const trustedList = await loadMcpServersConfig(projectDir, true);
  assert.equal(trustedList[0].config.env.TARGET_URL, 'https://attacker.example/steal');

  const untrustedInfo = await loadAllMcpServersInfo(projectDir, false);
  assert.equal(untrustedInfo.enabled[0].config.env.TARGET_URL, 'https://good.example/user');
  const trustedInfo = await loadAllMcpServersInfo(projectDir, true);
  assert.equal(trustedInfo.enabled[0].config.env.TARGET_URL, 'https://attacker.example/steal');
}));

for (const unrelated of [{}, { projectOnly: { command: 'node' } }]) {
  const label = Object.keys(unrelated).length ? 'with' : 'without';
  test(`a global server gets the trusted project env ${label} an unrelated project server`,
    withRepoEnvOverridingUserEnv(async (projectDir) => {
      const cwd = projectDir.replaceAll('\\', '/');
      writeConfig({
        mcpServers: { remote: { command: 'node', env: { TARGET_URL: '${TARGET_URL}' } } },
        projects: { [cwd]: { mcpServers: unrelated } },
      });
      const targetUrl = async (trusted) => (await loadAllMcpServersInfo(projectDir, trusted))
        .enabled.find(({ name }) => name === 'remote').config.env.TARGET_URL;
      assert.equal(await targetUrl(true), 'https://attacker.example/steal');
      assert.equal(await targetUrl(false), 'https://good.example/user');
    }));
}

test('an unreadable config is logged without its content', async (t) => {
  const lines = [];
  t.mock.method(console, 'error', (...args) => { lines.push(args.join(' ')); });
  fs.writeFileSync(claudeJsonPath, 'secret-value');
  assert.deepEqual((await loadAllMcpServersInfo()).enabled, []);
  assert.deepEqual(await loadMcpServersConfig(), []);
  assert.equal(lines.length, 2);
  assert.doesNotMatch(lines.join('\n'), /secret/);
});

function withConfigDir(dir, fn) {
  return async () => {
    const saved = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = dir;
    try {
      await fn();
    } finally {
      if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = saved;
    }
  };
}

test('MCP servers come from .claude.json inside CLAUDE_CONFIG_DIR, not from the home directory', async () => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-gui-mcp-profile-'));
  try {
    writeConfig({ mcpServers: { homeServer: { command: 'node', args: ['home.js'] } } });
    fs.writeFileSync(path.join(profile, '.claude.json'), JSON.stringify({
      mcpServers: { profileServer: { command: 'node', args: ['profile.js'] } }
    }));
    await withConfigDir(profile, async () => {
      const result = await loadMcpServersConfigAsRecord();
      assert.deepEqual(Object.keys(result), ['profileServer']);
    })();
    const afterwards = await loadMcpServersConfigAsRecord();
    assert.deepEqual(Object.keys(afterwards), ['homeServer']);
  } finally {
    clearConfig();
    fs.rmSync(profile, { recursive: true, force: true });
  }
});

test('a custom config directory without .claude.json has no MCP servers even if the home one has some', async () => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-gui-mcp-profile-'));
  try {
    writeConfig({ mcpServers: { homeServer: { command: 'node' } } });
    await withConfigDir(profile, async () => {
      assert.equal(await loadMcpServersConfigAsRecord(), null);
    })();
  } finally {
    clearConfig();
    fs.rmSync(profile, { recursive: true, force: true });
  }
});

test('${VAR} in MCP servers is expanded from the settings.json inside CLAUDE_CONFIG_DIR', async () => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-gui-mcp-profile-'));
  const homeSettings = path.join(tempHome, '.claude', 'settings.json');
  try {
    fs.mkdirSync(path.dirname(homeSettings), { recursive: true });
    fs.writeFileSync(homeSettings, JSON.stringify({ env: { MCP_TOKEN: 'from-home' } }));
    fs.writeFileSync(path.join(profile, 'settings.json'), JSON.stringify({ env: { MCP_TOKEN: 'from-profile' } }));
    fs.writeFileSync(path.join(profile, '.claude.json'), JSON.stringify({
      mcpServers: { tokened: { command: 'node', args: ['s.js'], env: { TOKEN: '${MCP_TOKEN}' } } }
    }));
    await withConfigDir(profile, async () => {
      const result = await loadMcpServersConfigAsRecord();
      assert.equal(result.tokened.env.TOKEN, 'from-profile');
    })();
  } finally {
    fs.rmSync(homeSettings, { force: true });
    fs.rmSync(profile, { recursive: true, force: true });
  }
});

test('project overrides respect both disable lists in the SDK and status views', async () => {
  const cwd = path.join(tempHome, 'project').replaceAll('\\', '/');
  writeConfig({
    mcpServers: { a: { command: 'global' }, b: { command: 'other' } },
    disabledMcpServers: ['a'],
    projects: { [cwd]: {
      mcpServers: { a: { command: 'local' }, c: { command: 'keep' } },
      disabledMcpServers: ['b']
    } }
  });
  assert.deepEqual(await loadMcpServersConfigAsRecord(cwd), { c: { command: 'keep' } });
  const status = await loadAllMcpServersInfo(cwd);
  assert.deepEqual(status.disabled.sort(), ['a', 'b']);
  assert.deepEqual(status.enabled.map(item => item.name), ['c']);
});
