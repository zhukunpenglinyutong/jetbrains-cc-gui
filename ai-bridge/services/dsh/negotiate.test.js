import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  acquireCookie,
  cookieFromCredentials,
  cookieFromLaunchLog,
  cookieMatchesAuthority,
  negotiateWire,
} from './negotiate.js';
import { DshHttpError, DshTimeoutError, DshTransportError } from './host.js';
import { authorityFromOrigin, cookieNameForAuthority } from './wire.js';

/** 32-byte base64url secret, the shape the host stores. */
const SECRET = Buffer.alloc(32, 9).toString('base64url');

function tempDshHome(secret = SECRET) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-home-'));
  writeFileSync(
    join(dir, '.credentials.yaml'),
    [
      'version: 1',
      'records:',
      '  client-connection/browser-session:',
      '    kind: grant',
      '    payload:',
      '      version: 1',
      `      secret: ${secret}`,
      '',
    ].join('\n')
  );
  return dir;
}

function rpc(value, rpcId = 'r') {
  return JSON.stringify({ type: 'server-response', rpcId, result: { ok: true, value } });
}

/** Echo the caller's rpcId the way the host does. */
function rpcIdOf(body) {
  try {
    return JSON.parse(body).rpcId;
  } catch {
    return 'r';
  }
}

/**
 * A stub host. `mode` decides what `host.describe` answers, which is exactly
 * the signal negotiation observes.
 */
async function stubHost(mode, options = {}) {
  const requests = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      const url = new URL(req.url, 'http://127.0.0.1');
      requests.push({ path: url.pathname, cookie: req.headers.cookie || '', body });
      if (url.pathname === options.partial?.path) {
        // Send real headers, then close early or leave the body unfinished.
        res.writeHead(options.partial.status, { 'content-length': 100, connection: 'close' });
        res.write('partial');
        if (options.partial.disconnect) {
          res.end();
        }
        return;
      }
      if (url.pathname === '/') {
        if (options.noLaunchCookie) {
          // A consumed one-shot token: the host answers but issues no cookie.
          res.writeHead(303, { location: '/chat' });
          res.end();
          return;
        }
        res.writeHead(303, { 'set-cookie': 'dsh-auth-stub=v1.a.b; Path=/; HttpOnly' });
        res.end();
        return;
      }
      // The legacy probe is unauthenticated, so its failure overrides run before
      // the auth fence.
      if (url.pathname === '/api/host.describe') {
        if (options.describeHangs) {
          // The host accepted the probe but never answered it (still booting).
          return;
        }
        if (options.probeStatus) {
          res.writeHead(options.probeStatus, { 'content-type': 'text/plain' });
          res.end('probe failed');
          return;
        }
        if (options.probeMalformed) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end('not json');
          return;
        }
      }
      if (mode === 'modern' && !String(req.headers.cookie || '').startsWith('dsh-auth-')) {
        res.writeHead(401, { 'content-type': 'text/plain' });
        res.end('unauthorized');
        return;
      }
      if (mode === 'modern' && options.rejectCookie) {
        res.writeHead(401, { 'content-type': 'text/plain' });
        res.end('unauthorized');
        return;
      }
      if (url.pathname === '/api/host.describe') {
        if (mode === 'legacy') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(rpc({
            version: '0.0.1',
            provider: 'deepseek-official',
            model: 'deepseek-flash',
          }, rpcIdOf(body)));
          return;
        }
        res.writeHead(404, { 'content-type': 'text/plain' });
        res.end('not found');
        return;
      }
      const isCatalog = url.pathname === '/api/models/catalog'
        || url.pathname === '/api/session/modelCatalog';
      if (isCatalog) {
        if (options.catalogHangs) {
          return;
        }
        if (
          options.fallbackCatalogHangs
          && url.pathname === '/api/session/modelCatalog'
        ) {
          return;
        }
        if (options.catalogStatus) {
          res.writeHead(options.catalogStatus, { 'content-type': 'text/plain' });
          res.end('catalog failed');
          return;
        }
        if (
          options.catalogRoute === 'session/modelCatalog'
          && url.pathname === '/api/models/catalog'
        ) {
          res.writeHead(404, { 'content-type': 'text/plain' });
          res.end('not found');
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(rpc({
          default: { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'high' },
          routableProviders: ['deepseek-official'],
          groups: [],
          failures: [],
        }, rpcIdOf(body)));
        return;
      }
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('not found');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const close = () => new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  });
  return { origin, requests, close };
}

test('a legacy host is adopted without authentication', async () => {
  const host = await stubHost('legacy');
  try {
    const { client, dialect, cookie, describe } = await negotiateWire({ origin: host.origin });
    assert.equal(dialect, 'legacy');
    assert.equal(cookie, null);
    assert.equal(client.dialect, 'legacy');
    assert.equal(client.muxUrl(), `ws://127.0.0.1:${new URL(host.origin).port}/api/events.mux`);
    assert.equal(describe.model, 'deepseek-flash');
    assert.equal(host.requests[0].cookie, '');
  } finally {
    await host.close();
  }
});

test('a 401 on host.describe marks the modern wire and mints a cookie', async () => {
  const host = await stubHost('modern');
  const dshHome = tempDshHome();
  try {
    const { client, dialect, cookie, describe } = await negotiateWire({
      origin: host.origin,
      dshHome,
    });
    assert.equal(dialect, 'modern');
    assert.equal(client.dialect, 'modern');
    assert.ok(cookieMatchesAuthority(cookie, host.origin), 'cookie must carry the authority-bound name');
    // `host.describe` is gone, so the catalog's default is the describe value.
    assert.deepEqual(describe, {
      provider: 'deepseek-official',
      model: 'deepseek-flash',
      reasoningEffort: 'high',
    });
    assert.equal(client.muxUrl(), `ws://127.0.0.1:${new URL(host.origin).port}/api/remote.mux`);
    // The unauthenticated legacy probe is what discovered the dialect; every
    // request after it must carry the minted cookie.
    assert.deepEqual(
      host.requests.map((entry) => entry.path),
      ['/api/host.describe', '/api/models/catalog']
    );
    const afterProbe = host.requests.slice(1);
    assert.ok(afterProbe.length >= 1);
    assert.ok(
      afterProbe.every((entry) => entry.cookie.startsWith('dsh-auth-')),
      `expected every post-probe request to be authenticated, got ${JSON.stringify(afterProbe)}`
    );
    assert.deepEqual(
      afterProbe.map((entry) => JSON.parse(entry.body).payload),
      [{ args: {} }]
    );
  } finally {
    await host.close();
  }
});

test('a modern host without a reachable secret fails with an actionable message', async () => {
  const host = await stubHost('modern');
  const emptyHome = mkdtempSync(join(tmpdir(), 'dsh-empty-'));
  try {
    await assert.rejects(
      () => negotiateWire({ origin: host.origin, dshHome: emptyHome }),
      (error) => {
        assert.ok(error instanceof DshTransportError);
        assert.match(error.message, /requires browser-session authentication/);
        assert.match(error.message, /DSH_HOME/);
        return true;
      }
    );
  } finally {
    await host.close();
  }
});

test('a rejected minted cookie explains the DSH_HOME mismatch', async () => {
  const host = await stubHost('modern', { rejectCookie: true });
  const dshHome = tempDshHome();
  try {
    await assert.rejects(
      () => negotiateWire({ origin: host.origin, dshHome }),
      /rejected the minted browser-session cookie/
    );
  } finally {
    await host.close();
  }
});

test('an unanswered host.describe is inconclusive and falls through to the modern wire', async () => {
  const host = await stubHost('modern', { describeHangs: true });
  const dshHome = tempDshHome();
  try {
    const { dialect, cookie, describe } = await negotiateWire({ origin: host.origin, dshHome });
    assert.equal(dialect, 'modern');
    assert.ok(cookieMatchesAuthority(cookie, host.origin));
    // The modern verification, not the silent probe, decided the dialect.
    assert.equal(describe.model, 'deepseek-flash');
  } finally {
    await host.close();
  }
});

test('a modern host that still serves session/modelCatalog negotiates and reads models', async () => {
  const host = await stubHost('modern', { catalogRoute: 'session/modelCatalog' });
  const dshHome = tempDshHome();
  try {
    const { client, dialect, describe } = await negotiateWire({ origin: host.origin, dshHome });
    assert.equal(dialect, 'modern');
    assert.equal(describe.model, 'deepseek-flash');
    assert.deepEqual(
      host.requests.map((entry) => entry.path),
      ['/api/host.describe', '/api/models/catalog', '/api/session/modelCatalog']
    );
    const catalogRequests = host.requests.slice(1);
    assert.ok(catalogRequests.every((entry) => entry.cookie.startsWith('dsh-auth-')));
    // Both catalog routes are no-argument on the modern payload.
    assert.deepEqual(
      catalogRequests.map((entry) => JSON.parse(entry.body).payload),
      [{ args: {} }, { args: {} }]
    );
    // Later model reads share the same fallback path as negotiation.
    const catalog = await client.call('llm.models', {});
    assert.equal(catalog.default.model, 'deepseek-flash');
    assert.deepEqual(
      host.requests.slice(3).map((entry) => entry.path),
      ['/api/models/catalog', '/api/session/modelCatalog']
    );
    assert.deepEqual(
      host.requests.slice(3).map((entry) => JSON.parse(entry.body).payload),
      [{ args: {} }, { args: {} }]
    );
  } finally {
    await host.close();
  }
});

for (const disconnect of [true, false]) {
  const failure = disconnect ? 'truncated' : 'stalled';
  test(`a ${failure} 404 body does not delay catalog fallback`, { timeout: 2000 }, async (t) => {
    const host = await stubHost('modern', {
      partial: { path: '/api/models/catalog', status: 404, disconnect },
    });
    t.after(host.close);
    const { describe } = await negotiateWire({ origin: host.origin, cookie: 'dsh-auth-test=1' });
    assert.equal(describe.model, 'deepseek-flash');
    assert.deepEqual(host.requests.map((entry) => entry.path), [
      '/api/host.describe', '/api/models/catalog', '/api/session/modelCatalog',
    ]);
  });
}

test('a stalled 200 probe body fails without an authenticated retry', { timeout: 6000 }, async (t) => {
  const host = await stubHost('modern', {
    partial: { path: '/api/host.describe', status: 200 },
  });
  t.after(host.close);
  await assert.rejects(
    () => negotiateWire({ origin: host.origin, cookie: 'dsh-auth-test=1' }),
    (error) => error instanceof DshTransportError && !(error instanceof DshTimeoutError)
  );
  assert.deepEqual(host.requests.map((entry) => entry.path), ['/api/host.describe']);
  assert.equal(host.requests[0].cookie, '');
});

for (const status of [401, 503]) {
  test(`an incomplete HTTP ${status} survives a probe timeout`, { timeout: 10000 }, async (t) => {
    const host = await stubHost('modern', {
      describeHangs: true,
      partial: { path: '/api/models/catalog', status, disconnect: status === 401 },
    });
    t.after(host.close);
    await assert.rejects(
      () => negotiateWire({ origin: host.origin, cookie: 'dsh-auth-test=1' }),
      (error) => status === 401
        ? /HTTP 401.*DSH_HOME/.test(error.message)
        : error instanceof DshHttpError && error.status === 503
    );
    assert.deepEqual(host.requests.map((entry) => entry.path), [
      '/api/host.describe', '/api/models/catalog',
    ]);
  });
}

test('a 403 or 500 on host.describe is fatal and never retries with a cookie', async () => {
  for (const status of [403, 500]) {
    const host = await stubHost('modern', { probeStatus: status });
    const dshHome = tempDshHome();
    try {
      await assert.rejects(
        () => negotiateWire({ origin: host.origin, dshHome }),
        (error) => {
          assert.ok(error instanceof DshHttpError);
          assert.equal(error.status, status);
          return true;
        }
      );
      assert.deepEqual(host.requests.map((entry) => entry.path), ['/api/host.describe']);
      assert.equal(host.requests[0].cookie, '');
    } finally {
      await host.close();
    }
  }
});

test('a malformed host.describe reply is fatal and never retries with a cookie', async () => {
  const host = await stubHost('modern', { probeMalformed: true });
  const dshHome = tempDshHome();
  try {
    await assert.rejects(
      () => negotiateWire({ origin: host.origin, dshHome }),
      (error) => {
        assert.ok(error instanceof DshTransportError);
        assert.ok(!(error instanceof DshTimeoutError));
        assert.match(error.message, /host\.describe envelope/);
        return true;
      }
    );
    assert.deepEqual(host.requests.map((entry) => entry.path), ['/api/host.describe']);
    assert.equal(host.requests[0].cookie, '');
  } finally {
    await host.close();
  }
});

test('a probe timeout followed by 401 surfaces the cookie hint, not the timeout', async () => {
  const host = await stubHost('modern', { describeHangs: true, rejectCookie: true });
  const dshHome = tempDshHome();
  try {
    await assert.rejects(
      () => negotiateWire({ origin: host.origin, dshHome }),
      (error) => {
        assert.ok(!(error instanceof DshTimeoutError));
        assert.match(error.message, /rejected the minted browser-session cookie/);
        assert.match(error.message, /DSH_HOME/);
        return true;
      }
    );
    assert.deepEqual(
      host.requests.map((entry) => entry.path),
      ['/api/host.describe', '/api/models/catalog']
    );
  } finally {
    await host.close();
  }
});

test('a probe timeout followed by 503 surfaces the 503, not the timeout', async () => {
  const host = await stubHost('modern', { describeHangs: true, catalogStatus: 503 });
  const dshHome = tempDshHome();
  try {
    await assert.rejects(
      () => negotiateWire({ origin: host.origin, dshHome }),
      (error) => {
        assert.ok(error instanceof DshHttpError);
        assert.equal(error.status, 503);
        assert.match(error.message, /dsh HTTP 503/);
        return true;
      }
    );
    assert.deepEqual(
      host.requests.map((entry) => entry.path),
      ['/api/host.describe', '/api/models/catalog']
    );
  } finally {
    await host.close();
  }
});

test('a probe timeout followed by another timeout restores the probe timeout', async () => {
  const host = await stubHost('modern', { describeHangs: true, catalogHangs: true });
  const dshHome = tempDshHome();
  try {
    await assert.rejects(
      () => negotiateWire({ origin: host.origin, dshHome }),
      (error) => {
        assert.ok(error instanceof DshTimeoutError);
        assert.equal(error.message, 'dsh host.describe timed out');
        return true;
      }
    );
    assert.deepEqual(
      host.requests.map((entry) => entry.path),
      ['/api/host.describe', '/api/models/catalog']
    );
  } finally {
    await host.close();
  }
});

test('a catalog timeout after a 404 reply surfaces the catalog timeout', async () => {
  const host = await stubHost('modern', {
    describeHangs: true,
    catalogRoute: 'session/modelCatalog',
    fallbackCatalogHangs: true,
  });
  const dshHome = tempDshHome();
  try {
    await assert.rejects(
      () => negotiateWire({ origin: host.origin, dshHome }),
      (error) => {
        assert.ok(error instanceof DshTimeoutError);
        assert.equal(error.message, 'dsh session/modelCatalog timed out');
        return true;
      }
    );
    assert.deepEqual(
      host.requests.map((entry) => entry.path),
      ['/api/host.describe', '/api/models/catalog', '/api/session/modelCatalog']
    );
  } finally {
    await host.close();
  }
});

test('a closed host surfaces the probe\'s transport failure', async () => {
  const host = await stubHost('modern');
  const origin = host.origin;
  const dshHome = tempDshHome();
  await host.close();
  await assert.rejects(
    () => negotiateWire({ origin, dshHome }),
    (error) => {
      assert.ok(error instanceof DshTransportError);
      // A dead socket is neither a timeout nor a missing cookie.
      assert.ok(!(error instanceof DshTimeoutError));
      assert.match(error.message, /^dsh transport: /);
      return true;
    }
  );
});

test('DSH_WIRE pins the dialect and skips observation', async () => {
  const host = await stubHost('legacy');
  try {
    const { dialect } = await negotiateWire({ origin: host.origin, dialect: 'legacy' });
    assert.equal(dialect, 'legacy');
    // Only the pinned probe ran: no attempt at the modern catalog.
    assert.deepEqual(host.requests.map((entry) => entry.path), ['/api/host.describe']);
  } finally {
    await host.close();
  }
});

test('cookieFromLaunchLog exchanges the printed launch token', async () => {
  const host = await stubHost('modern');
  const logFile = join(mkdtempSync(join(tmpdir(), 'dsh-log-')), 'dsh-web.log');
  writeFileSync(
    logFile,
    `dsh web: ${host.origin}/?token=launch-token\n`
      + 'dsh web: opening the default browser; pass --no-open to disable\n'
  );
  try {
    const cookie = await cookieFromLaunchLog(host.origin, logFile, { timeoutMs: 3_000 });
    assert.equal(cookie, 'dsh-auth-stub=v1.a.b');
    assert.equal(host.requests[0].path, '/');
  } finally {
    await host.close();
  }
});

test('cookieFromLaunchLog gives up when the log never carries a token', async () => {
  const logFile = join(mkdtempSync(join(tmpdir(), 'dsh-log-')), 'dsh-web.log');
  writeFileSync(logFile, 'dsh web: http://127.0.0.1:3080\n');
  assert.equal(
    await cookieFromLaunchLog('http://127.0.0.1:3080', logFile, { timeoutMs: 400 }),
    null
  );
});
test('cookieFromLaunchLog abandons a token whose exchange issues no cookie', async () => {
  const host = await stubHost('modern', { noLaunchCookie: true });
  const logFile = join(mkdtempSync(join(tmpdir(), 'dsh-log-')), 'dsh-web.log');
  writeFileSync(logFile, `dsh web: ${host.origin}/?token=consumed-token\n`);
  try {
    const started = Date.now();
    const cookie = await cookieFromLaunchLog(host.origin, logFile, { timeoutMs: 30_000 });
    // A dead one-shot token must fall through to the credential store at
    // once, not be re-fetched every 250ms for the whole window.
    assert.equal(cookie, null);
    assert.ok(Date.now() - started < 5_000, 'must not poll a dead token');
    assert.equal(host.requests.length, 1, 'the dead token is exchanged exactly once');
  } finally {
    await host.close();
  }
});

test('acquireCookie prefers the launch log over the credential store', async () => {
  const host = await stubHost('modern');
  const logFile = join(mkdtempSync(join(tmpdir(), 'dsh-log-')), 'dsh-web.log');
  writeFileSync(logFile, `dsh web: ${host.origin}/?token=launch-token\n`);
  try {
    const cookie = await acquireCookie({
      origin: host.origin,
      logFile,
      dshHome: tempDshHome(),
      launchTimeoutMs: 3_000,
    });
    assert.equal(cookie, 'dsh-auth-stub=v1.a.b');
  } finally {
    await host.close();
  }
});

test('cookieMatchesAuthority binds the cookie to its authority', () => {
  const home = tempDshHome();
  const cookie = cookieFromCredentials('http://127.0.0.1:3080', home);
  assert.ok(cookie);
  assert.ok(cookie.startsWith(`${cookieNameForAuthority(authorityFromOrigin('http://127.0.0.1:3080'))}=`));
  assert.equal(cookieMatchesAuthority(cookie, 'http://127.0.0.1:3081'), false);
  assert.equal(cookieMatchesAuthority(cookie, 'http://127.0.0.1:3080'), true);
});
