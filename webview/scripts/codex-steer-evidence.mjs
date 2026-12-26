import { chromium } from '@playwright/test';
import { mkdirSync } from 'node:fs';

const outDir = process.argv[2];
mkdirSync(outDir, { recursive: true });

const browser = await chromium.launch({ channel: 'chrome' });
const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });

await page.addInitScript(() => {
  localStorage.setItem('lastSeenChangelogVersion', '0.7');
  localStorage.setItem('model-selection-state', JSON.stringify({
    provider: 'codex', codexModel: 'gpt-5-codex', codexPermissionMode: 'default',
  }));
  window.__steerRequests = [];
  window.sendToJava = (message) => {
    if (message.startsWith('steerCapabilitiesRequest:')) window.__probe = message.split(':')[1];
    if (message.startsWith('steer_message:')) {
      window.__steerRequests.push(JSON.parse(message.slice('steer_message:'.length)));
    }
    if (message.startsWith('get_dependency_status:')) {
      setTimeout(() => window.updateDependencyStatus?.(JSON.stringify({
        'claude-sdk': { status: 'installed', meetsMinimumVersion: true },
        'codex-sdk': { status: 'installed', meetsMinimumVersion: true },
      })), 0);
    }
  };
});

await page.goto(process.argv[3]);
await page.waitForSelector('.input-editable');
await page.addStyleTag({ content: '#__vconsole { display: none !important; }' });

async function startTurn() {
  await page.evaluate(() => {
    window.setSessionId('codex-session');
    window.updateMessages(JSON.stringify([{ type: 'user', content: 'Question' }]));
    window.showLoading('true');
    window.onStreamStart();
    window.onSteerCapabilities(JSON.stringify({ sessionId: 'codex-session', steer: true, requestId: window.__probe, threadId: 'codex-session', turnId: 'turn', runtimeSessionEpoch: 'epoch' }));
    window.onContentDelta('Working');
  });
}
async function queue(text) {
  await page.fill('.input-editable', text);
  await page.press('.input-editable', 'Enter');
  await page.waitForSelector('.message-queue');
}
async function steer(text) {
  await page.locator('.message-queue-item').filter({ hasText: text }).locator('.message-queue-steer').click();
  return page.evaluate(() => window.__steerRequests.at(-1));
}
async function receipt(id, status, reason) {
  await page.evaluate(([steerId, st, rs]) => {
    window.onSteerReceipt(JSON.stringify({ steerId, sessionId: 'codex-session', threadId: 'codex-session', turnId: 'turn', runtimeSessionEpoch: 'epoch', status: st, atResult: false, reason: rs }));
  }, [id, status, reason ?? null]);
}

// 1) folded
await startTurn();
await queue('Use B');
const a = await steer('Use B');
await page.screenshot({ path: outDir + '/01-steer-steering.png' });
await receipt(a.steerId, 'folded');
await page.waitForSelector('.message-steer-badge-delivered');
await page.screenshot({ path: outDir + '/02-steer-folded.png' });

// 2) rejected -> row back in the queue
await page.evaluate(() => { window.clearMessages(); window.showLoading('false'); window.onStreamEnd(); });
await startTurn();
await queue('Rejected steer');
const b = await steer('Rejected steer');
await receipt(b.steerId, 'rejected', 'no_active_turn');
await page.waitForSelector('.message-queue-item');
await page.screenshot({ path: outDir + '/03-steer-rejected-requeued.png' });

// 3) turn failed -> undelivered, requeueable
await page.evaluate(() => { window.clearMessages(); window.showLoading('false'); window.onStreamEnd(); });
await startTurn();
await queue('Doomed steer');
const c = await steer('Doomed steer');
await receipt(c.steerId, 'undelivered', 'turn_failed');
await page.waitForSelector('.message-queue-requeue');
await page.screenshot({ path: outDir + '/04-steer-undelivered-requeueable.png' });

// 4) several queued messages
await page.evaluate(() => { window.clearMessages(); window.showLoading('false'); window.onStreamEnd(); });
await startTurn();
await queue('First steer');
await queue('Second steer');
await queue('Third steer');
const d1 = await steer('First steer');
const d2 = await steer('Second steer');
const d3 = await steer('Third steer');
await page.screenshot({ path: outDir + '/05-steer-three-in-flight.png' });
await receipt(d1.steerId, 'folded');
await receipt(d2.steerId, 'rejected', 'no_active_turn');
await receipt(d3.steerId, 'undelivered', 'turn_failed');
await page.waitForSelector('.message-queue-item-steered-failed');
await page.screenshot({ path: outDir + '/06-steer-three-settled.png' });

await browser.close();
console.log('screenshots written to ' + outDir);
