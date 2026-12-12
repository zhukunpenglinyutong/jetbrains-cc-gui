import assert from 'node:assert/strict';

export const stressOptions = { rounds: 3, updates: 240, intervalMs: 20, visibleTurns: 25, scrollFrames: 90 };

export const percentile = (samples, fraction = 0.5) =>
  Number(samples.toSorted((a, b) => a - b)[Math.ceil(samples.length * fraction) - 1].toFixed(2));

export function analyzeDelivery({ sentAt, visibleAt, text }, { updates, intervalMs }) {
  const expected = Array.from({ length: updates }, (_, i) => 'part-' + i + '.');
  assert.deepEqual(text.match(/part-\d+\./g), expected, 'Unexpected final response sequence');
  for (const times of [sentAt, visibleAt]) {
    assert.ok(times.length === updates && times.every((time, i) =>
      Number.isFinite(time) && time >= sentAt[i] && (i === 0 || time >= times[i - 1])), 'Invalid timing samples');
  }
  return {
    callbackMs: visibleAt.map((time, i) => time - sentAt[i]),
    scheduledMs: visibleAt.map((time, i) => time - i * intervalMs),
    catchUpMs: visibleAt.at(-1) - sentAt.at(-1),
  };
}

// These functions run in Chromium. Exercise the normal reveal button so both
// history sizes have the same amount of rendered content and real overflow.
async function expand({ turns, visibleTurns }) {
  if (window.__lastAcceptedMessageCount !== turns * 2 + 1) throw new Error('Incomplete history');
  const container = document.querySelector('.messages-container');
  const users = () => container.querySelectorAll('.message.user').length;
  if (users() !== 5) throw new Error('Unexpected initial history window');
  while (users() < visibleTurns) {
    const before = users();
    container.querySelector('.collapsed-messages-indicator').click();
    await window.bench.settle();
    if (users() <= before) throw new Error('History reveal did not advance');
  }
  if (users() !== visibleTurns) throw new Error('Unexpected expanded history window');
}

async function scrollWindow(frames) {
  const container = document.querySelector('.messages-container');
  const range = container.scrollHeight - container.clientHeight;
  if (range < container.clientHeight) throw new Error('Not enough content to scroll');
  const wheel = deltaY => container.dispatchEvent(new WheelEvent('wheel', { deltaY }));
  wheel(-100);
  container.scrollTop = range;
  const frame = () => new Promise(resolve => requestAnimationFrame(() => resolve(performance.now())));
  let previous = await frame();
  const gaps = [];
  for (let i = 1; i <= frames; i++) {
    container.scrollTop = range * Math.abs(1 - 2 * i / frames);
    const now = await frame();
    gaps.push(now - previous);
    previous = now;
    if (i === frames / 2 && container.scrollTop > 1) throw new Error('Failed to scroll to top');
  }
  container.scrollTop = container.scrollHeight;
  wheel(100);
  await window.bench.settle();
  if (container.classList.contains('scroll-anchor-enabled')
      || container.scrollHeight - container.clientHeight - container.scrollTop >= 100) {
    throw new Error('Failed to resume following the reply');
  }
  return gaps;
}

// Schedule against absolute deadlines. A busy renderer can delay callbacks,
// so record both the intended and actual starts. Do not wait for each render.
async function streamAtRate({ updates, intervalMs }) {
  const sentAt = [], visibleAt = [];
  const container = document.querySelector('.messages-container');
  const start = performance.now();
  let invalidPrefix = false;
  const observer = new MutationObserver(() => {
    const replies = container.querySelectorAll('.message.assistant .message-content');
    const text = replies[replies.length - 1]?.textContent ?? '';
    const parts = text.match(/part-\d+\./g) ?? [];
    const elapsed = performance.now() - start;
    if (parts.length < visibleAt.length || parts.length > sentAt.length
        || parts.some((part, i) => part !== 'part-' + i + '.')) {
      invalidPrefix = true;
      return;
    }
    while (visibleAt.length < parts.length) visibleAt.push(elapsed);
  });
  observer.observe(container, { subtree: true, childList: true, characterData: true });
  try {
    for (let i = 0; i < updates && !invalidPrefix; i++) {
      const delay = start + i * intervalMs - performance.now();
      if (i > 0) await new Promise(resolve => setTimeout(resolve, Math.max(0, Math.ceil(delay))));
      const { send } = window.bench.nextPart(i);
      sentAt.push(performance.now() - start);
      send();
    }
    const deadline = performance.now() + 10_000;
    while (!invalidPrefix && visibleAt.length < updates) {
      if (performance.now() > deadline) throw new Error('Stream stalled at part ' + visibleAt.length);
      await window.bench.settle();
    }
    if (invalidPrefix) throw new Error('Invalid intermediate response sequence');
    return { sentAt, visibleAt };
  } finally {
    observer.disconnect();
  }
}

async function clearHistory() {
  // Two separate commits also retire the old tree from React's alternate.
  window.clearMessages();
  window.setSessionId('empty');
  await window.bench.settle();
  window.clearMessages();
  await window.bench.settle();
  if (document.querySelector('.messages-container .message')) throw new Error('Clear left messages behind');
}

function frameStats(samples) {
  return {
    p95Ms: percentile(samples, 0.95),
    maxMs: percentile(samples, 1),
    over50ms: samples.filter(gap => gap > 50).length,
    samples: samples.length,
  };
}

export async function measureStress(page, session, taskMs, turns, options) {
  const { rounds, visibleTurns, scrollFrames } = options;
  async function heapMiB() {
    await session.send('HeapProfiler.collectGarbage');
    const { usedSize } = await session.send('Runtime.getHeapUsage');
    return Number((usedSize / 2 ** 20).toFixed(2));
  }
  const heap = [], restore = [], busy = [], idleScroll = [], liveScroll = [];
  const callback = [], scheduled = [], catchUp = [], sendDuration = [];
  for (let round = 0; round <= rounds; round++) {
    const workload = round === 0 ? stressOptions : options;
    const { updates } = workload;
    const before = await heapMiB();
    const load = await page.evaluate(() => window.bench.restore());
    const loaded = await heapMiB();
    await page.evaluate(expand, { turns, visibleTurns });
    const idle = await page.evaluate(scrollWindow, scrollFrames);
    await page.evaluate(() => window.bench.start());
    const start = await taskMs();
    const [delivery, live] = await Promise.all([
      page.evaluate(streamAtRate, workload),
      page.evaluate(scrollWindow, scrollFrames),
    ]);
    const elapsed = await taskMs() - start;
    const text = await page.evaluate(async n => {
      const response = await window.bench.end(n);
      const container = document.querySelector('.messages-container');
      if (container.scrollHeight - container.clientHeight - container.scrollTop >= 100) {
        throw new Error('Lost the bottom of the conversation during streaming');
      }
      return response;
    }, updates);
    const times = analyzeDelivery({ ...delivery, text }, workload);
    const ended = await heapMiB();
    await page.evaluate(clearHistory);
    const cleared = await heapMiB();
    if (round === 0) continue;
    heap.push({ before, loaded, ended, cleared });
    restore.push(load);
    busy.push(elapsed / updates);
    idleScroll.push(...idle);
    liveScroll.push(...live);
    callback.push(...times.callbackMs);
    scheduled.push(...times.scheduledMs);
    sendDuration.push(delivery.sentAt.at(-1));
    catchUp.push(times.catchUpMs);
  }
  return {
    restoreMedianMs: percentile(restore), taskMsPerUpdate: percentile(busy),
    sendDurationMedianMs: percentile(sendDuration), catchUpMedianMs: percentile(catchUp),
    updateP95Ms: percentile(callback, 0.95), scheduledP95Ms: percentile(scheduled, 0.95),
    idleScroll: frameStats(idleScroll), liveScroll: frameStats(liveScroll), heapMiB: heap,
  };
}
