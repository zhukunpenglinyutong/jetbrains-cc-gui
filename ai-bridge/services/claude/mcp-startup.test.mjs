import { testHomeDir } from './testing/cli-login-home.js';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { __testing as persistent } from './persistent-query-service.js';
import { __testing as single } from './message-sender.js';

const mcpServers = { slow: { command: 'node', args: ['slow.js'] } };
process.env.CLAUDE_CONFIG_DIR = testHomeDir;
writeFileSync(join(testHomeDir, '.claude.json'), JSON.stringify({ mcpServers }));
delete process.env.CLAUDE_CODE_MCP_STARTUP_WAIT_MS;

test('a resumed chat bounds the first prompt wait without changing MCP connection timeouts', async () => {
  process.env.MCP_TIMEOUT = '45000';
  const { options } = await persistent.buildRequestContext({ cwd: process.cwd(), sessionId: 'resume' });
  assert.equal(options.env.CLAUDE_CODE_MCP_STARTUP_WAIT_MS, '1000');
  assert.equal(options.env.MCP_TIMEOUT, '45000');
  assert.deepEqual(options.mcpServers, mcpServers);
  assert.equal(process.env.CLAUDE_CODE_MCP_STARTUP_WAIT_MS, undefined);
});

test('chat respects a startup wait configured in Claude settings, including zero', async () => {
  const settings = { env: { CLAUDE_CODE_MCP_STARTUP_WAIT_MS: '0' } };
  const { options } = await persistent.buildRequestContext({ cwd: process.cwd() }, false, { settings });
  assert.equal(options.env.CLAUDE_CODE_MCP_STARTUP_WAIT_MS, '0');
});

test('single-process sends use the same default and preserve supplier overrides', () => {
  const base = { workingDirectory: process.cwd(), mcpServers };
  const childEnv = { ANTHROPIC_MODEL: 'custom' };
  const { env } = single.buildQueryOptions({ ...base, childEnv });
  assert.deepEqual(env, { ANTHROPIC_MODEL: 'custom', CLAUDE_CODE_MCP_STARTUP_WAIT_MS: '1000' });
  assert.equal(childEnv.CLAUDE_CODE_MCP_STARTUP_WAIT_MS, undefined);
  const custom = { ...childEnv, CLAUDE_CODE_MCP_STARTUP_WAIT_MS: '8000' };
  assert.deepEqual(single.buildQueryOptions({ ...base, childEnv: custom }).env, custom);
});
