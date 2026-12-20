import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BRIDGE_READY_EVENT } from '../utils/bridgeStartup';
import { useIdeBackground, useIdeBackgroundPreference } from './useIdeBackground';

const imageUrl = 'https://cc-gui-webview.local/background/73863795-7b3c-4969-b657-ea770747d031.png';

describe('IDE background', () => {
  afterEach(() => {
    cleanup();
    delete window.sendToJava;
    document.documentElement.style.removeProperty('--bg-chat');
  });

  it('waits for the bridge without persisting the default, and restores the preference without an image', () => {
    const { result } = renderHook(() => {
      useIdeBackground();
      return useIdeBackgroundPreference();
    });
    expect(result.current[0]).toBe(false);
    window.sendToJava = vi.fn();
    window.dispatchEvent(new Event(BRIDGE_READY_EVENT));
    expect(window.sendToJava).toHaveBeenCalledExactlyOnceWith('get_ide_background:');
    act(() => window.onIdeBackgroundChanged?.(true, ''));
    expect(result.current[0]).toBe(true);
    expect(document.documentElement.hasAttribute('data-ide-background')).toBe(false);
    expect(window.sendToJava).toHaveBeenCalledTimes(1);
  });

  it('applies only private plugin images and drops them on disable, wallpaper removal and unmount', () => {
    window.sendToJava = vi.fn();
    const root = document.documentElement;
    root.style.setProperty('--bg-chat', '#eeeedd');
    const { result, unmount } = renderHook(() => {
      useIdeBackground();
      return useIdeBackgroundPreference();
    });
    act(() => result.current[1](true));
    expect(window.sendToJava).toHaveBeenCalledWith('set_ide_background:true');
    const image = () => root.style.getPropertyValue('--ide-background');
    const update = (url: string) => act(() => window.onIdeBackgroundChanged?.(true, url));
    update(imageUrl);
    expect(image()).toContain(imageUrl);
    expect(root.hasAttribute('data-ide-background')).toBe(true);
    for (const invalid of ['', 'https://example.com/photo.png', imageUrl + '?external']) {
      update(invalid);
      expect(image()).toBe('');
      expect(root.hasAttribute('data-ide-background')).toBe(false);
      update(imageUrl);
    }
    act(() => result.current[1](false));
    expect(window.sendToJava).toHaveBeenCalledWith('set_ide_background:false');
    expect(image()).toBe('');
    expect(root.style.getPropertyValue('--bg-chat')).toBe('#eeeedd');
    update(imageUrl);
    unmount();
    expect(image()).toBe('');
    expect(window.onIdeBackgroundChanged).toBeUndefined();
  });

  it('retries the latest choice if the bridge was unavailable during a save', () => {
    window.sendToJava = vi.fn();
    const { result } = renderHook(() => {
      useIdeBackground();
      return useIdeBackgroundPreference();
    });
    delete window.sendToJava;
    act(() => result.current[1](true));
    act(() => result.current[1](false));
    window.sendToJava = vi.fn();
    window.dispatchEvent(new Event(BRIDGE_READY_EVENT));
    expect(window.sendToJava).toHaveBeenCalledExactlyOnceWith('set_ide_background:false');
  });
});
