import { afterEach, expect, it, vi } from 'vitest';
import { BRIDGE_READY_EVENT } from '../../utils/bridgeStartup';
import { cancelSettingsRequests, drainPendingSettings, startInitialSettingsRequest, startModeRequest } from './settingsBootstrap';

afterEach(() => {
  cancelSettingsRequests();
  vi.useRealTimers();
  delete window.sendToJava;
});

it('loads settings once when JCEF arrives after the polling budget', () => {
  vi.useFakeTimers();
  delete window.sendToJava;
  startInitialSettingsRequest();
  startInitialSettingsRequest();
  vi.advanceTimersByTime(5000);
  window.sendToJava = vi.fn();
  window.dispatchEvent(new Event(BRIDGE_READY_EVENT));
  window.dispatchEvent(new Event(BRIDGE_READY_EVENT));
  expect(window.sendToJava).toHaveBeenCalledTimes(4);
});

it.each(['throw', 'refuse'])('retries only rejected settings on %s and cleans up', failure => {
  vi.useFakeTimers();
  let attempts = 0;
  const send = vi.fn((payload: string) => {
    if (payload.startsWith('get_send_shortcut:') && ++attempts === 1) {
      if (failure === 'throw') throw new Error('not ready');
      return false;
    }
    return true;
  });
  window.sendToJava = send;
  startInitialSettingsRequest();
  window.dispatchEvent(new Event(BRIDGE_READY_EVENT));
  vi.advanceTimersByTime(1000);
  expect(attempts).toBe(2);
  expect(send).toHaveBeenCalledTimes(5);
  expect(vi.getTimerCount()).toBe(0);
});

it('rechecks mode and invalid shortcut after early startup callbacks', () => {
  vi.useFakeTimers();
  window.sendToJava = vi.fn();
  Object.assign(window, { __pendingModeReceived: 'default', __pendingSendShortcut: '{"sendShortcut":"invalid"}' });
  drainPendingSettings();
  startModeRequest();
  startInitialSettingsRequest();
  vi.advanceTimersByTime(250);
  expect(window.sendToJava).toHaveBeenCalledWith('get_mode:');
  expect(window.sendToJava).toHaveBeenCalledWith('get_send_shortcut:');
});
