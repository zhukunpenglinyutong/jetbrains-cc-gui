import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AGY_DISABLE_AUTO_UPDATE_ENV,
  AGY_DISABLE_AUTO_UPDATE_VALUE,
  applyAgyNoAutoUpdate,
} from './agy-env.js';

test('applyAgyNoAutoUpdate sets AGY_CLI_DISABLE_AUTO_UPDATE=true when absent', () => {
  const source = { PATH: '/usr/bin', OTHER: 'keep' };
  const result = applyAgyNoAutoUpdate(source);

  assert.equal(result[AGY_DISABLE_AUTO_UPDATE_ENV], AGY_DISABLE_AUTO_UPDATE_VALUE);
  assert.equal(result.AGY_CLI_DISABLE_AUTO_UPDATE, 'true');
  assert.equal(result.OTHER, 'keep');
  assert.equal(source.AGY_CLI_DISABLE_AUTO_UPDATE, undefined, 'must not mutate input env');
});

test('applyAgyNoAutoUpdate normalizes case-variant keys and overrides ineffective values', () => {
  const source = {
    agy_cli_disable_auto_update: '1',
    Agy_Cli_Disable_Auto_Update: 'false',
    HOME: '/tmp/home',
  };
  const result = applyAgyNoAutoUpdate(source);

  const matchingKeys = Object.keys(result).filter((k) => /^AGY_CLI_DISABLE_AUTO_UPDATE$/i.test(k));
  assert.deepEqual(matchingKeys, ['AGY_CLI_DISABLE_AUTO_UPDATE']);
  assert.equal(result.AGY_CLI_DISABLE_AUTO_UPDATE, 'true');
  assert.equal(result.HOME, '/tmp/home');
  assert.equal(source.agy_cli_disable_auto_update, '1', 'must not mutate input env');
});
