import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useCodexNativeCatalog } from './useCodexNativeCatalog';

const sendBridgeEvent = vi.hoisted(() => vi.fn());
vi.mock('../utils/bridge', () => ({ sendBridgeEvent }));

describe('useCodexNativeCatalog', () => {
  afterEach(() => { sendBridgeEvent.mockClear(); vi.useRealTimers(); });

  it('refreshes after a working directory change and ignores the retired catalog response', async () => {
    const { result, unmount } = renderHook(() => useCodexNativeCatalog('codex', '', true, 'skills'));
    const requestId = JSON.parse(sendBridgeEvent.mock.calls[0][1]).requestId;
    await act(async () => {
      window.dispatchEvent(new Event('codex-working-directory-changed'));
      await Promise.resolve();
    });
    expect(sendBridgeEvent).toHaveBeenCalledTimes(2);
    act(() => window.dispatchEvent(new CustomEvent('codex-native-data', { detail: {
      requestType: 'codex_native_list_skills', requestId, data: [{ name: 'retired' }],
    } })));
    expect(result.current.skills).toEqual([]);
    unmount();
    sendBridgeEvent.mockClear();
    await act(async () => {
      window.dispatchEvent(new Event('codex-working-directory-changed'));
      await Promise.resolve();
    });
    expect(sendBridgeEvent).not.toHaveBeenCalled();
  });

  it('ends loading with an error when the bridge rejects dispatch', () => {
    sendBridgeEvent.mockReturnValueOnce(false);
    const { result } = renderHook(() => useCodexNativeCatalog('codex', '', true, 'mcp'));
    expect(result.current.error).toMatch(/unavailable/);
    expect(result.current.loading).toBe(false);
  });

  it('reports a repeated native cursor instead of silently treating a partial catalog as complete', () => {
    const { result } = renderHook(() => useCodexNativeCatalog('codex', '', true, 'mcp'));
    const requestId = JSON.parse(sendBridgeEvent.mock.calls[0][1]).requestId;
    const deliver = () => act(() => window.dispatchEvent(new CustomEvent('codex-native-data', { detail: {
      requestType: 'codex_native_mcp_status', requestId, data: [], nextCursor: 'repeated',
    } })));
    deliver();
    expect(result.current.loading).toBe(true);
    deliver();
    expect(result.current.error).toMatch(/cursor/);
    expect(result.current.loading).toBe(false);
    expect(sendBridgeEvent).toHaveBeenCalledTimes(2);
  });

  it('requests native catalogs and ignores stale provider updates', () => {
    const { result } = renderHook(() => useCodexNativeCatalog('codex', 'C:/repo'));
    expect(sendBridgeEvent).toHaveBeenCalledWith('codex_native_list_models', expect.stringContaining('"cwd":"C:/repo"'));
    act(() => {
      window.dispatchEvent(new CustomEvent('codex-native-data', {
        detail: {
          requestType: 'codex_native_list_skills',
          requestId: JSON.parse(sendBridgeEvent.mock.calls.find(([type]) => type === 'codex_native_list_skills')![1]).requestId,
          data: [{ name: 'review', path: 'C:/repo/.agents/skills/review' }],
        },
      }));
    });
    expect(result.current.skills).toHaveLength(1);
    expect(result.current.models).toHaveLength(0);
  });

  it('reloads MCP through the independent native control command', () => {
    const { result } = renderHook(() => useCodexNativeCatalog('codex'));
    sendBridgeEvent.mockClear();
    act(() => result.current.reloadMcp());
    expect(sendBridgeEvent).toHaveBeenCalledWith('codex_native_mcp_reload', expect.stringContaining('"requestId"'));
  });

  it('requests only the selected catalog and coalesces cwd/skills invalidation', async () => {
    renderHook(() => useCodexNativeCatalog('codex', '', true, 'skills'));
    expect(sendBridgeEvent.mock.calls.map(([type]) => type)).toEqual(['codex_native_list_skills']);
    expect(JSON.parse(sendBridgeEvent.mock.calls[0][1]).params.forceReload).toBe(true);
    sendBridgeEvent.mockClear();
    await act(async () => {
      window.dispatchEvent(new Event('codex-working-directory-changed'));
      window.dispatchEvent(new CustomEvent('codex-runtime-event', { detail: { payload: { method: 'skills/changed' } } }));
      await Promise.resolve();
    });
    expect(sendBridgeEvent.mock.calls.map(([type]) => type)).toEqual(['codex_native_list_skills']);
  });

  it('ignores missing request identity instead of accepting an unscoped response', () => {
    const { result } = renderHook(() => useCodexNativeCatalog('codex', '', true, 'skills'));
    act(() => window.dispatchEvent(new CustomEvent('codex-native-data', { detail: {
      requestType: 'codex_native_list_skills', data: [{ name: 'stale', path: '/stale' }],
    } })));
    expect(result.current.skills).toEqual([]);
  });

  it('publishes valid partial skills with a warning', () => {
    const { result } = renderHook(() => useCodexNativeCatalog('codex', '', true, 'skills'));
    const reply = (data: unknown) => {
      const [, payload] = sendBridgeEvent.mock.calls.at(-1)!;
      const { requestId } = JSON.parse(payload);
      act(() => window.dispatchEvent(new CustomEvent('codex-native-data', {
        detail: { requestType: 'codex_native_list_skills', requestId, data },
      })));
    };
    reply([{ skills: [{ name: 'existing' }] }]);
    expect(result.current.skills).toEqual([{ name: 'existing' }]);
    act(() => result.current.refresh());
    reply([{ skills: [{ name: 'partial' }], errors: [{ message: 'read failed' }] }]);
    expect(result.current.loading).toBe(false);
    expect(result.current.error).toBe('read failed');
    expect(result.current.skills).toEqual([{ name: 'partial' }]);
  });

  it('keeps a forced skills request when native reload emits skills/changed', async () => {
    const { result } = renderHook(() => useCodexNativeCatalog('codex', '', true, 'skills'));
    const requestId = JSON.parse(sendBridgeEvent.mock.calls[0][1]).requestId;
    await act(async () => {
      window.dispatchEvent(new CustomEvent('codex-runtime-event', { detail: { payload: { method: 'skills/changed' } } }));
      await Promise.resolve();
    });
    expect(sendBridgeEvent).toHaveBeenCalledTimes(1);
    act(() => window.dispatchEvent(new CustomEvent('codex-native-data', { detail: {
      requestType: 'codex_native_list_skills', requestId, data: [{ name: 'enabled', path: '/skill.md', enabled: true }],
    } })));
    expect(result.current.skills[0].enabled).toBe(true);
    expect(result.current.loading).toBe(false);
    await act(async () => {
      window.dispatchEvent(new CustomEvent('codex-runtime-event', { detail: { payload: { method: 'skills/changed' } } }));
      await Promise.resolve();
    });
    expect(JSON.parse(sendBridgeEvent.mock.calls.at(-1)![1]).params.forceReload).toBe(false);
    expect(result.current.skills).toHaveLength(1);
  });

  it('ends loading when a native response never arrives and ignores its late result', () => {
    vi.useFakeTimers();
    const { result, unmount } = renderHook(() => useCodexNativeCatalog('codex', '', true, 'skills'));
    const requestId = JSON.parse(sendBridgeEvent.mock.calls[0][1]).requestId;
    act(() => vi.advanceTimersByTime(45_000));
    expect(result.current.loading).toBe(false);
    expect(result.current.error).toMatch(/timed out/);
    act(() => window.dispatchEvent(new CustomEvent('codex-native-data', { detail: {
      requestType: 'codex_native_list_skills', requestId, data: [{ name: 'late', path: '/late.md' }],
    } })));
    expect(result.current.skills).toEqual([]);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('ignores obsolete refreshes and flattens native per-cwd skills', () => {
    const { result } = renderHook(() => useCodexNativeCatalog('codex', 'C:/repo'));
    const oldRequest = JSON.parse(sendBridgeEvent.mock.calls.find(([type]) => type === 'codex_native_list_skills')![1]);
    act(() => result.current.refresh());
    const currentRequest = JSON.parse(sendBridgeEvent.mock.calls.filter(([type]) => type === 'codex_native_list_skills').at(-1)![1]);
    act(() => {
      window.dispatchEvent(new CustomEvent('codex-native-data', { detail: {
        requestType: 'codex_native_list_skills', requestId: oldRequest.requestId, data: [{ name: 'stale' }],
      } }));
    });
    expect(result.current.skills).toEqual([]);
    act(() => {
      window.dispatchEvent(new CustomEvent('codex-native-data', { detail: {
        requestType: 'codex_native_list_skills', requestId: currentRequest.requestId,
        data: [{ cwd: 'C:/repo', skills: [{ name: 'current', path: 'skill.md' }] }],
      } }));
    });
    expect(result.current.skills[0].name).toBe('current');
    expect(result.current.loading).toBe(true);
  });
});

it('retires old paths synchronously and requests skills for the new root workspace', async () => {
  sendBridgeEvent.mockClear();
  const { result, unmount } = renderHook(() => useCodexNativeCatalog('codex', '/a', true, 'skills'));
  const deliver = (data: unknown) => act(() => window.dispatchEvent(new CustomEvent('codex-native-data', { detail: {
    requestType: 'codex_native_list_skills', requestId: result.current.skillRequestId, data,
  } })));
  deliver([{ name: 'a', path: '/a/a' }]);
  await act(async () => {
    window.dispatchEvent(new CustomEvent('codex-runtime-event', { detail: {
      threadId: 't', rootThreadId: 't', payload: { method: 'thread/settings/updated', settings: { cwd: '/b' } },
    } }));
    await Promise.resolve();
  });
  expect(JSON.parse(sendBridgeEvent.mock.calls.at(-1)![1]).cwd).toBe('/b');
  expect(result.current.skills).toEqual([]);
  deliver([{ skills: [{ name: 'b', path: '/b/b' }], errors: [{ message: 'one skipped' }] }]);
  expect(result.current.skills).toEqual([{ name: 'b', path: '/b/b' }]);
  act(() => { result.current.refresh(); });
  deliver(undefined);
  expect(result.current.skills).toHaveLength(1);
  act(() => { result.current.refresh(); });
  deliver([]);
  expect(result.current.skills).toEqual([]);
  unmount();
});
