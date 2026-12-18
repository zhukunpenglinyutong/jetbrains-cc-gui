import { afterEach, expect, it, vi } from 'vitest';
import { BRIDGE_READY_EVENT } from '../../utils/bridgeStartup';
import { cancelSettingsRequests, startInitialSettingsRequest } from './settingsBootstrap';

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
