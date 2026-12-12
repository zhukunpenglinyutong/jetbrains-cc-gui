// Measure a production WebView locally. No IDE, provider, or stored chats are used.
import { chromium } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { measureStress, percentile, stressOptions } from './chat-stress.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const { values, positionals } = parseArgs({
  options: { stress: { type: 'boolean' }, soak: { type: 'boolean' } }, allowPositionals: true,
});
if (positionals.length > 1 || (values.stress && values.soak)) {
  throw new Error('Usage: node scripts/benchmark-chat.mjs [dist] [--stress | --soak]');
}
const dist = resolve(positionals[0] || resolve(root, 'dist'));
const version = (await readFile(resolve(root, 'src/version/version.ts'), 'utf8'))
  .match(/APP_VERSION = '([^']+)'/)[1];
const origin = 'https://cc-gui-webview.local';
const stress = values.soak ? { ...stressOptions, updates: 1500, rounds: 1 } : values.stress ? stressOptions : null;
const { rounds, updates } = stress ?? { rounds: 5, updates: 24 };

// Run inside the page so Playwright transport and string generation aren't
// included in the callback-to-DOM timings.
function prepare({ provider, turns }) {
  const codex = provider === 'codex';
  function row(type, content, index) {
    const uuid = type + '-' + index;
    const timestamp = new Date(Date.UTC(2026, 0, 1, 0, index, type === 'user' ? 0 : 15)).toISOString();
    const raw = { type, uuid, timestamp, message: { role: type, content: [{ type: 'text', text: content }] } };
    if (codex && type === 'assistant') {
      Object.assign(raw, { codexSnapshot: true, codexThreadId: 'bench', codexTurnId: 'turn-' + index, codexItemId: uuid });
    }
    return { type, content, timestamp, raw };
  }
  // Neither the generated rows nor their serialized copy should stay alive
  // through the benchmark's heap samples.
  function makeHistory() {
    const rows = [];
    for (let i = 0; i < turns; i++) {
      rows.push(row('user', 'Explain example ' + i, i), row('assistant', 'Result for example ' + i, i));
    }
    rows.push(row('user', 'Current question ' + turns, turns));
    return JSON.stringify(rows);
  }
  const rowCount = 2 * turns + 1;
  const container = document.querySelector('.messages-container');
  let sequence = 0;
  const waitForText = (selector, marker, send) => new Promise((done, fail) => {
    const observer = new MutationObserver(() => {
      const items = container.querySelectorAll(selector);
      if (!items[items.length - 1]?.textContent.includes(marker)) return;
      observer.disconnect();
      clearTimeout(timeout);
      done(performance.now() - start);
    });
    const timeout = setTimeout(() => {
      observer.disconnect();
      fail(new Error('Did not render ' + marker));
    }, 5000);
    observer.observe(container, { subtree: true, childList: true, characterData: true });
    const start = performance.now();
    send();
  });
  const settle = () => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done())));
  let answer = '';
  function nextPart(index) {
    const marker = 'part-' + index + '.';
    answer += ' ' + marker;
    const payload = codex ? JSON.stringify([row('assistant', answer, turns)]) : null;
    const send = () => {
      if (codex) window.updateMessageTail(payload, rowCount, ++sequence);
      else window.onContentDelta(' ' + marker);
    };
    return { marker, send };
  }
  window.bench = {
    settle, nextPart,
    async restore() {
      window.clearMessages();
      window.setSessionId('bench');
      const history = makeHistory();
      await settle();
      const elapsed = await waitForText('.message.user', 'Current question ' + turns, () => {
        window.updateMessages(history, ++sequence);
        window.historyLoadComplete(rowCount);
      });
      await settle();
      return elapsed;
    },
    async start() {
      answer = '';
      window.showLoading('true');
      window.onStreamStart();
      await settle();
    },
    async stream(count) {
      const samples = [];
      for (let i = 0; i < count; i++) {
        const { marker, send } = nextPart(i);
        samples.push(await waitForText('.message.assistant', marker, send));
      }
      await settle();
      return samples;
    },
    async end(count) {
      window.onStreamEnd(++sequence);
      await settle();
      const replies = container.querySelectorAll('.message.assistant .message-content');
      const expected = Array.from({ length: count }, (_, i) => 'part-' + i + '.').join(' ');
      const text = replies[replies.length - 1]?.textContent;
      if (!text?.includes(expected)) {
        throw new Error('Final response lost or reordered streamed content');
      }
      return text;
    },
  };
}

async function measure(browser, provider, turns) {
  const page = await browser.newPage({ viewport: { width: 500, height: 850 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', route => {
    const { origin: urlOrigin, pathname } = new URL(route.request().url());
    if (urlOrigin !== origin || (pathname !== '/' && !/^\/assets\/[\w.-]+$/.test(pathname))) return route.abort();
    return route.fulfill({ path: resolve(dist, pathname === '/' ? 'index.html' : pathname.slice(1)) });
  });
  await page.addInitScript(({ version, provider }) => {
    localStorage.setItem('lastSeenChangelogVersion', version);
    localStorage.setItem('model-selection-state', JSON.stringify({ provider, codexModel: 'gpt-5.5' }));
    window.sendToJava = message => {
      if (message.startsWith('get_dependency_status:')) {
        const installed = { status: 'installed', meetsMinimumVersion: true };
        setTimeout(() => window.updateDependencyStatus(JSON.stringify({ 'claude-sdk': installed, 'codex-sdk': installed })), 0);
      }
    };
  }, { version, provider });
  await page.goto(origin);
  await page.locator('.button-area[data-provider="' + provider + '"]').first().waitFor();
  await page.evaluate(prepare, { provider, turns });
  const session = await page.context().newCDPSession(page);
  await session.send('Performance.enable');
  async function taskMs() {
    const { metrics } = await session.send('Performance.getMetrics');
    return metrics.find(metric => metric.name === 'TaskDuration').value * 1000;
  }
  const result = stress
    ? await measureStress(page, session, taskMs, turns, stress)
    : await measureSequential(page, taskMs);
  await page.close();
  if (errors.length) throw new Error(errors.join('\n'));
  return { provider, turns, ...result };
}

async function measureSequential(page, taskMs) {
  const restore = [], stream = [], busy = [];
  for (let r = 0; r <= rounds; r++) {
    const load = await page.evaluate(() => window.bench.restore());
    await page.evaluate(() => window.bench.start());
    const start = await taskMs();
    const times = await page.evaluate(n => window.bench.stream(n), updates);
    const elapsed = await taskMs() - start;
    await page.evaluate(n => window.bench.end(n), updates);
    if (r === 0) continue;
    restore.push(load);
    stream.push(...times);
    busy.push(elapsed / updates);
  }
  return { restoreMedianMs: percentile(restore), taskMsPerUpdate: percentile(busy),
    updateMedianMs: percentile(stream), updateP95Ms: percentile(stream, 0.95) };
}

const browser = await chromium.launch();
try {
  console.log(JSON.stringify({ chromium: browser.version(), rounds, updates, dist, ...(stress && { stress }) }));
  const sizes = values.soak ? [10000] : stress ? [1000, 10000] : [100, 1000];
  for (const provider of ['claude', 'codex']) {
    for (const turns of sizes) {
      console.log(JSON.stringify(await measure(browser, provider, turns)));
    }
  }
} finally {
  await browser.close();
}
