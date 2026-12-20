import { describe, it, expect, vi, beforeEach } from 'vitest';
import { sendBridgeEvent } from './bridge';
import { BRIDGE_READY_EVENT } from './bridgeStartup';

vi.mock('./bridge', () => ({ sendBridgeEvent: vi.fn() }));

const importFresh = async () => {
  // Module state (current zoom, pending save) must not leak between cases.
  vi.resetModules();
  return import('./chatZoomPreference');
};

const sentPayloads = () => vi.mocked(sendBridgeEvent).mock.calls
  .filter(([event]) => event === 'set_chat_zoom')
  .map(([, content]) => JSON.parse(content as string) as { chatZoom: number; chatZoomRequestId: string });

beforeEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
  document.querySelectorAll('[role="status"]').forEach((node) => node.remove());
});

describe('chatZoomPreference', () => {
  it('starts at 100% without pinning a preference', async () => {
    const zoom = await importFresh();

    expect(zoom.getChatZoom()).toBe(1);
    expect(localStorage.getItem('chatZoom')).toBeNull();
    expect(document.documentElement.style.getPropertyValue('--chat-zoom')).toBe('');
  });

  it('steps in 10% increments and persists each step', async () => {
    const zoom = await importFresh();

    expect(zoom.stepChatZoom(1)).toBe(1.1);
    expect(zoom.stepChatZoom(1)).toBe(1.2);

    expect(document.documentElement.style.getPropertyValue('--chat-zoom')).toBe('1.2');
    expect(localStorage.getItem('chatZoom')).toBe('1.2');
    expect(sentPayloads().map((payload) => payload.chatZoom)).toEqual([1.1, 1.2]);
    expect(new Set(sentPayloads().map((payload) => payload.chatZoomRequestId)).size).toBe(2);
  });

  it('clamps between 50% and 200% and reports the clamped value', async () => {
    const zoom = await importFresh();

    for (let step = 0; step < 10; step += 1) zoom.stepChatZoom(1);
    expect(zoom.stepChatZoom(1)).toBe(2);

    for (let step = 0; step < 15; step += 1) zoom.stepChatZoom(-1);
    expect(zoom.stepChatZoom(-1)).toBe(0.5);
  });

  it('persists only the final value of a large wheel delta and skips writes at the limit', async () => {
    const zoom = await importFresh();
    expect(zoom.stepChatZoom(3)).toBe(1.3);
    expect(zoom.stepChatZoom(100)).toBe(2);
    expect(zoom.stepChatZoom(100)).toBe(2);
    expect(zoom.stepChatZoom(-100)).toBe(0.5);
    expect(sentPayloads().map(({ chatZoom }) => chatZoom)).toEqual([1.3, 2, 0.5]);
  });

  it('resets to 100%', async () => {
    const zoom = await importFresh();
    zoom.stepChatZoom(1);
    zoom.stepChatZoom(1);

    zoom.resetChatZoom();

    expect(zoom.getChatZoom()).toBe(1);
    expect(sentPayloads().at(-1)?.chatZoom).toBe(1);
  });

  it('rejects values outside the range', async () => {
    const zoom = await importFresh();
    zoom.stepChatZoom(1);

    expect(zoom.saveChatZoom(0.1)).toBe(1.1);
    expect(zoom.saveChatZoom(3)).toBe(1.1);
    expect(zoom.saveChatZoom(Number.NaN)).toBe(1.1);
    expect(sentPayloads()).toHaveLength(1);
  });

  it('restores the backend preference without saving it again', async () => {
    const zoom = await importFresh();

    zoom.restoreChatZoom(1.4);

    expect(zoom.getChatZoom()).toBe(1.4);
    expect(document.documentElement.style.getPropertyValue('--chat-zoom')).toBe('1.4');
    expect(sendBridgeEvent).not.toHaveBeenCalled();
  });

  it('keeps a fresh selection when a late bootstrap arrives', async () => {
    const zoom = await importFresh();
    zoom.stepChatZoom(1);

    zoom.restoreChatZoom(1.5, true);

    expect(zoom.getChatZoom()).toBe(1.1);
  });

  it('retires a pending save only on its own acknowledgement', async () => {
    const zoom = await importFresh();
    zoom.stepChatZoom(1);
    const requestId = sentPayloads()[0].chatZoomRequestId;

    zoom.restoreChatZoom(1.7, false, 'stale-request');
    expect(zoom.getChatZoom()).toBe(1.1);

    zoom.restoreChatZoom(1.1, false, requestId);
    expect(zoom.getChatZoom()).toBe(1.1);
    expect(localStorage.getItem('chatZoom')).toBe('1.1');
  });

  it('migrates an explicit cached choice when the backend has no preference', async () => {
    localStorage.setItem('chatZoom', '1.3');
    const zoom = await importFresh();

    zoom.restoreChatZoom(null);

    expect(zoom.getChatZoom()).toBe(1.3);
    expect(sentPayloads()).toHaveLength(1);
  });

  it('displays the cache on a failed read and accepts a later successful read', async () => {
    localStorage.setItem('chatZoom', '1.3');
    const zoom = await importFresh();
    zoom.restoreChatZoom(undefined, true);
    expect(document.documentElement.style.getPropertyValue('--chat-zoom')).toBe('1.3');
    zoom.restoreChatZoom(1.5, true);
    expect(zoom.getChatZoom()).toBe(1.5);
    expect(sendBridgeEvent).not.toHaveBeenCalled();
  });

  it('never pins the default when nothing was ever chosen', async () => {
    const zoom = await importFresh();

    zoom.restoreChatZoom(null);
    zoom.restoreChatZoom('not-a-number');

    expect(zoom.getChatZoom()).toBe(1);
    expect(sendBridgeEvent).not.toHaveBeenCalled();
  });

  it('publishes a selection made before the bridge was ready', async () => {
    const zoom = await importFresh();
    zoom.stepChatZoom(-1);
    vi.mocked(sendBridgeEvent).mockClear();

    window.dispatchEvent(new Event(BRIDGE_READY_EVENT));

    // Every fresh import registers another bridge listener, so only the newest payload counts.
    expect(sentPayloads().at(-1)?.chatZoom).toBe(0.9);
  });

  it('notifies subscribers only when the value changes', async () => {
    const zoom = await importFresh();
    const onChange = vi.fn();
    const unsubscribe = zoom.subscribeChatZoom(onChange);

    zoom.stepChatZoom(1);
    zoom.stepChatZoom(1);
    zoom.saveChatZoom(1.2);
    unsubscribe();
    zoom.stepChatZoom(1);

    expect(onChange.mock.calls).toEqual([[1.1], [1.2]]);
  });

  it('shows the level as feedback for a gesture step', async () => {
    const zoom = await importFresh();

    zoom.stepChatZoom(1);

    const indicator = document.querySelector('[role="status"]');
    expect(indicator?.textContent).toBe('110%');
    expect(indicator?.parentElement).toBe(document.body);
  });
});
