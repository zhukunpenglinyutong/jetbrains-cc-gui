// Child process for the "steer bookkeeping fields" scenario driven by
// runtime-lifecycle.test.js.
//
// Why a separate process: this scenario calls buildRequestContext(), which
// calls setupApiKey(). setupApiKey resolves credentials ONLY from ~/.codemoss +
// ~/.claude under the real home dir and deliberately ignores env vars, and
// getRealHomeDir() caches that home path on first use. So the credential
// environment must be in place BEFORE this process starts — the parent test
// spawns this script with HOME pointed at a temp dir carrying a CLI-login
// config, mirroring runtime-lifecycle.1m-toggle.child.mjs. Without it a clean
// CI runner throws "API Key not configured" inside buildRequestContext.
//
// On success prints SCENARIO_OK and exits 0. Any assertion failure rejects the
// top-level await, so Node exits non-zero and the parent surfaces it.
import assert from 'node:assert/strict';
import { __testing } from './persistent-query-service.js';

/**
 * Create a fake SDK query whose message iterator pends until close() is called,
 * mirroring the real SDK iterator (it stays open between turns), so the
 * perpetual reader neither spins nor tears the runtime down mid-test.
 */
function createHangingQuery({ prompt, options }) {
  let closeResolve;
  const closedSignal = new Promise((resolve) => { closeResolve = resolve; });
  async function* messages() {
    await closedSignal;
  }
  const generator = messages();
  return {
    prompt,
    options,
    closed: false,
    setPermissionMode: async () => {},
    setModel: async () => {},
    setMaxThinkingTokens: async () => {},
    close() {
      this.closed = true;
      closeResolve();
    },
    next: () => generator.next(),
  };
}

__testing.setQueryFn((args) => createHangingQuery(args));

// Settings override keeps the resolved model deterministic regardless of the
// developer's real ~/.claude/settings.json.
const ctx = await __testing.buildRequestContext(
  {
    sessionId: '',
    runtimeSessionEpoch: 'epoch-steer-fields',
    cwd: process.cwd(),
    message: 'hello',
    model: 'claude-sonnet-4-6',
  },
  false,
  { settings: { env: {} } }
);

try {
  const runtime = await __testing.acquireRuntime(ctx);

  assert.ok(runtime.pendingSteers instanceof Map, 'pendingSteers must be a Map');
  assert.equal(runtime.pendingSteers.size, 0, 'pendingSteers must start empty');
  assert.equal(runtime.steerWindowOpen, false, 'steerWindowOpen must start false');
} finally {
  await __testing.resetState();
}

console.log('SCENARIO_OK');
// The perpetual reader left by acquireRuntime keeps the event loop alive even
// after resetState(); exit explicitly so execFileSync in the parent returns.
process.exit(0);
