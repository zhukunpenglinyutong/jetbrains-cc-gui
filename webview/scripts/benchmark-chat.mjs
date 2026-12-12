// Measure a production WebView locally. No IDE, provider, or stored chats are used.
import { chromium } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const dist = resolve(process.argv[2] || resolve(root, 'dist'));
const version = (await readFile(resolve(root, 'src/version/version.ts'), 'utf8'))
  .match(/APP_VERSION = '([^']+)'/)[1];
const origin = 'https://cc-gui-webview.local';
const rounds = 5;
const updates = 24;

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
  const rows = [];
  for (let i = 0; i < turns; i++) {
    rows.push(row('user', 'Explain example ' + i, i), row('assistant', 'Result for example ' + i, i));
  }
  rows.push(row('user', 'Current question ' + turns, turns));
  const history = JSON.stringify(rows);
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
  window.bench = {
    async restore() {
      window.clearMessages();
      window.setSessionId('bench');
      await settle();
      const elapsed = await waitForText('.message.user', 'Current question ' + turns, () => {
        window.updateMessages(history, ++sequence);
        window.historyLoadComplete(rows.length);
      });
      await settle();
      return elapsed;
    },
    async start() {
      window.showLoading('true');
      window.onStreamStart();
      await settle();
    },
    async stream(start, count) {
      const samples = [];
      let answer = '';
      for (let i = start; i < start + count; i++) {
        const marker = 'part-' + i + '.';
        answer += ' ' + marker;
        const payload = codex ? JSON.stringify([row('assistant', answer, turns)]) : null;
        samples.push(await waitForText('.message.assistant', marker, () => {
          if (codex) window.updateMessageTail(payload, rows.length, ++sequence);
          else window.onContentDelta(' ' + marker);
        }));
      }
      await settle();
      return samples;
    },
    async end(count) {
      window.onStreamEnd(++sequence);
      await settle();
      const replies = container.querySelectorAll('.message.assistant');
      const expected = Array.from({ length: count }, (_, i) => 'part-' + i + '.').join(' ');
      if (!replies[replies.length - 1]?.textContent.includes(expected)) {
        throw new Error('Final response lost or reordered streamed content');
      }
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
  const restore = [], stream = [], busy = [];
  for (let r = 0; r <= rounds; r++) {
    const load = await page.evaluate(() => window.bench.restore());
    await page.evaluate(() => window.bench.start());
    const start = await taskMs();
    const times = await page.evaluate(n => window.bench.stream(0, n), updates);
    const elapsed = await taskMs() - start;
    await page.evaluate(n => window.bench.end(n), updates);
    if (r === 0) continue;
    restore.push(load);
    stream.push(...times);
    busy.push(elapsed / updates);
  }
  await page.close();
  if (errors.length) throw new Error(errors.join('\n'));
  const percentile = (samples, fraction = 0.5) =>
    Number(samples.toSorted((a, b) => a - b)[Math.ceil(samples.length * fraction) - 1].toFixed(2));
  return { provider, turns, restoreMedianMs: percentile(restore), taskMsPerUpdate: percentile(busy),
    updateMedianMs: percentile(stream), updateP95Ms: percentile(stream, 0.95) };
}

const browser = await chromium.launch();
try {
  console.log(JSON.stringify({ chromium: browser.version(), rounds, updates, dist }));
  for (const provider of ['claude', 'codex']) {
    for (const turns of [100, 1000]) {
      console.log(JSON.stringify(await measure(browser, provider, turns)));
    }
  }
} finally {
  await browser.close();
}
