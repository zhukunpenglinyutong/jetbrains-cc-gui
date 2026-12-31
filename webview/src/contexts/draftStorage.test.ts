import { useState } from 'react';
import { act, renderHook } from '@testing-library/react';
import { UIStateProvider, useUIState } from './UIStateContext';
import { ATTACHMENTS_DRAFT_KEY, useAttachmentPersistence } from '../components/ChatInputBox/hooks/useAttachmentPersistence';
import type { Attachment } from '../components/ChatInputBox/types';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeQuoteToken, registerQuote } from '../components/ChatInputBox/utils/quoteRegistry';
import { finishSessionTransition, prepareSessionTransition } from '../utils/sessionTransitionState';
import {
  DRAFT_MAX_AGE_MS,
  DRAFT_MAX_ENTRIES,
  FLUSH_RECOVERY_DRAFT,
  completeDraftRestore,
  invalidateRecoveryDraft,
  mirrorDraft,
  prepareRecoveryDraft,
  pruneClosedDrafts,
  pruneDrafts,
  readDraft,
  readInitialDraft,
  readSessionDraft,
  recoveryDraftToken,
  writeDraft,
} from './draftStorage';

const CACHE_NAME = 'ccgui-drafts-v1';
const urlFor = (key: string) => `https://cc-gui-webview.local/drafts/${encodeURIComponent(key)}`;

/** Minimal in-memory Cache Storage that keeps insertion order like the spec. */
function installFakeCaches() {
  const stores = new Map<string, Map<string, string>>();
  const toUrl = (request: RequestInfo | URL) => (typeof request === 'string' ? request : String((request as Request).url ?? request));
  const open = vi.fn(async (name: string) => {
    const entries = stores.get(name) ?? new Map<string, string>();
    stores.set(name, entries);
    return {
      match: async (request: RequestInfo | URL) => {
        const body = entries.get(toUrl(request));
        return body === undefined ? undefined : new Response(body);
      },
      put: async (request: RequestInfo | URL, response: Response) => {
        const url = toUrl(request);
        entries.delete(url);
        entries.set(url, await response.text());
      },
      delete: async (request: RequestInfo | URL) => entries.delete(toUrl(request)),
      keys: async () => [...entries.keys()].map((url) => ({ url }) as Request),
    };
  });
  vi.stubGlobal('caches', { open });
  const entries = () => stores.get(CACHE_NAME) ?? new Map<string, string>();
  const seed = (key: string, text: string, savedAt: number) => {
    const store = stores.get(CACHE_NAME) ?? new Map<string, string>();
    stores.set(CACHE_NAME, store);
    store.set(urlFor(key), JSON.stringify({ text, savedAt }));
  };
  return { open, entries, seed };
}

describe('draftStorage', () => {
  let fake: ReturnType<typeof installFakeCaches>;

  beforeEach(() => {
    fake = installFakeCaches();
    window.sessionStorage.clear();
    window.__CCGUI_DRAFT_CACHE_KEY__ = 'project:window-a';
  });

  afterEach(() => {
    finishSessionTransition();
    completeDraftRestore();
    invalidateRecoveryDraft();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    delete window.__CCGUI_DRAFT_CACHE_KEY__;
    delete window.__CCGUI_RECOVERY_DRAFT_TOKEN__;
    delete window.sendToJava;
  });

  const attachment = { id: 'image', fileName: 'image.png', mediaType: 'image/png', data: 'YWJj' };
  const token = '6a1a9db8-e308-4151-bb91-801282e42e12';

  it('hands off a draft only to its replacement browser and acknowledges only its token', async () => {
    window.sendToJava = vi.fn();
    await prepareRecoveryDraft(token, false, () => ({ text: 'latest keystroke', attachments: [attachment] }));
    expect(window.sendToJava).toHaveBeenCalledExactlyOnceWith('recovery_draft_ready:' + token);
    window.sessionStorage.clear();
    window.__CCGUI_DRAFT_CACHE_KEY__ = 'project:window-b';
    window.__CCGUI_RECOVERY_DRAFT_TOKEN__ = token;
    expect(await readInitialDraft()).toEqual({ text: '' });
    window.__CCGUI_DRAFT_CACHE_KEY__ = 'project:window-a';
    window.__CCGUI_RECOVERY_DRAFT_TOKEN__ = 'other-token';
    expect(await readInitialDraft()).toEqual({ text: 'latest keystroke' });
    await pruneDrafts({ scope: 'project:', open: ['project:window-a'] });
    window.__CCGUI_RECOVERY_DRAFT_TOKEN__ = token;
    expect(await readInitialDraft()).toEqual({ text: 'latest keystroke', attachments: [attachment] });
    // The first page failed before frontend_ready. Its replacement needs the same ticket.
    window.sessionStorage.clear();
    window.__CCGUI_RECOVERY_DRAFT_TOKEN__ = token;
    expect(await readInitialDraft()).toEqual({ text: 'latest keystroke', attachments: [attachment] });
    completeDraftRestore();
    window.__CCGUI_RECOVERY_DRAFT_TOKEN__ = token;
    expect(await readInitialDraft()).toEqual({ text: 'latest keystroke' });
    expect(fake.entries().size).toBe(1);
  });

  it.each(['latest', ''])('restores the exact handoff for "%s" when enumeration stalls on both pages', async text => {
    const cache = await fake.open(CACHE_NAME);
    fake.open.mockResolvedValue(cache);
    const keys = cache.keys;
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    cache.keys = async () => { await blocked; return keys(); };
    window.sendToJava = vi.fn();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const pruning = pruneDrafts();
      const capture = () => ({ text, attachments: [attachment] });
      const prepare = prepareRecoveryDraft(token, false, capture);
      // The debounced save can run while a handoff is waiting for earlier maintenance.
      setTimeout(() => { void writeDraft(text); }, 200);
      await vi.advanceTimersByTimeAsync(2500);
      expect(window.sendToJava).toHaveBeenCalledExactlyOnceWith('recovery_draft_ready:' + token);
      await Promise.all([prepare, pruning]);

      // The old page's pagehide must not rewrite the locator or start another cache operation.
      const calls = fake.open.mock.calls.length;
      const hide = writeDraft(text);
      await vi.advanceTimersByTimeAsync(500);
      expect(fake.open).toHaveBeenCalledTimes(calls);
      await hide;

      window.sessionStorage.clear();
      window.__CCGUI_RECOVERY_DRAFT_TOKEN__ = token;
      const restored = vi.fn();
      void readInitialDraft().then(restored);
      await vi.advanceTimersByTimeAsync(1000);
      expect(restored).toHaveBeenCalledExactlyOnceWith({ text, attachments: [attachment] });
      completeDraftRestore();
      expect(window.sendToJava).toHaveBeenLastCalledWith('recovery_draft_consumed:' + token);
      expect([...fake.entries().keys()].some(url => url.includes('?recovery='))).toBe(false);
    } finally {
      release();
      await vi.runAllTimersAsync();
      vi.useRealTimers();
    }
  });

  it('recovers images when the cache permits matching but rejects enumeration', async () => {
    const cache = await fake.open(CACHE_NAME);
    fake.open.mockResolvedValue({ ...cache, keys: async () => { throw new Error('denied'); } });
    window.sendToJava = vi.fn();
    await prepareRecoveryDraft(token, false, () => ({ text: 'live', attachments: [attachment] }));
    expect(window.sendToJava).toHaveBeenCalledExactlyOnceWith('recovery_draft_ready:' + token);
    window.sessionStorage.clear();
    expect(await readInitialDraft(token)).toEqual({ text: 'live', attachments: [attachment] });
  });

  it.each([true, false])('offers only a matching late legacy handoff, match=%s', async valid => {
    const now = Date.now();
    fake.seed('project:window-a', 'plain', now - 200);
    const url = urlFor('project:window-a') + '?recovery=' + token + '&at=' + (now - 500);
    fake.entries().set(url, JSON.stringify({ text: 'saved', savedAt: now - 500, attachments: [attachment] }));
    window.__CCGUI_RECOVERY_DRAFT_TOKEN__ = valid ? token : 'foreign';
    const cache = await fake.open(CACHE_NAME);
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    fake.open.mockResolvedValue({ ...cache, keys: async () => { await blocked; return cache.keys(); } });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const hook = renderHook(useUIState, { wrapper: UIStateProvider });
    try {
      await act(async () => { await vi.advanceTimersByTimeAsync(3100); });
      completeDraftRestore();
      expect(recoveryDraftToken()).toBe(valid ? token : 'foreign');
      act(() => hook.result.current.setDraftInput('new'));
      await act(async () => {
        if (valid) release();
        else await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(hook.result.current.draftInput).toBe('new');
      if (valid) act(() => hook.result.current.pendingRecovery?.restore());
      expect(hook.result.current.draftInput).toBe(valid ? 'new\n\nsaved' : 'new');
      expect(hook.result.current.pendingRecovery).toBeUndefined();
      expect(recoveryDraftToken()).toBeNull();
      expect(fake.entries().has(url)).toBe(!valid);
    } finally {
      hook.unmount();
      release();
      await vi.runAllTimersAsync();
      vi.useRealTimers();
    }
  });

  it('honors a cleared draft during handoff even if the ordinary draft still has stale text', async () => {
    await writeDraft('already sent');
    await prepareRecoveryDraft(token, false, () => ({ text: '', attachments: [] }));
    window.sessionStorage.clear();
    window.__CCGUI_RECOVERY_DRAFT_TOKEN__ = token;
    expect(await readInitialDraft()).toEqual({ text: '', attachments: [] });
    expect(await readDraft()).toBe('');
  });

  it('reloads a large image once, even after a previous browser replacement', async () => {
    const large = { ...attachment, data: 'a'.repeat(2 * 1024 * 1024 + 1) };
    await prepareRecoveryDraft(token, true, () => ({ text: 'draft', attachments: [large] }));
    window.__CCGUI_RECOVERY_DRAFT_TOKEN__ = 'consumed-token-from-original-html';
    const restored = await readInitialDraft();
    expect(restored.attachments).toEqual([large]);
    completeDraftRestore();
    expect(await readInitialDraft()).toEqual({ text: 'draft' });
  });

  it('keeps a later same-browser edit instead of restoring an outdated snapshot', async () => {
    window.sendToJava = vi.fn();
    await prepareRecoveryDraft(token, true, () => ({ text: 'older', attachments: [attachment] }));
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 500);
    mirrorDraft('edited after the request');
    expect(window.sendToJava).toHaveBeenLastCalledWith('recovery_draft_cancelled:' + token);
    expect(await readInitialDraft()).toEqual({ text: 'edited after the request' });
  });

  it('rechecks the live draft before acknowledging and never hands off a submitted image', async () => {
    window.sendToJava = vi.fn();
    const capture = vi.fn()
      .mockReturnValueOnce({ text: 'sent', attachments: [attachment] })
      .mockReturnValue({ text: 'new edit', attachments: [] });
    await prepareRecoveryDraft(token, true, capture);
    expect(window.sendToJava).toHaveBeenCalledExactlyOnceWith('recovery_draft_ready:' + token);
    expect(await readInitialDraft()).toEqual({ text: 'new edit', attachments: [] });
    completeDraftRestore();
    expect(fake.entries().size).toBe(1);
  });

  it('keeps the handoff on an unchanged pagehide but discards it on a subsequent send', async () => {
    await prepareRecoveryDraft(token, false, () => ({ text: 'submitted', attachments: [attachment] }));
    await writeDraft('submitted');
    expect(fake.entries().size).toBe(2);
    await writeDraft('');
    window.sessionStorage.clear();
    window.__CCGUI_RECOVERY_DRAFT_TOKEN__ = token;
    expect(await readInitialDraft()).toEqual({ text: '' });
    expect(fake.entries().size).toBe(0);
  });

  it('does not consume the handoff or overwrite session storage when a delayed read loses the timeout race', async () => {
    await prepareRecoveryDraft(token, false, () => ({ text: 'old', attachments: [attachment] }));
    window.sessionStorage.clear();
    let active = true;
    window.__CCGUI_RECOVERY_DRAFT_TOKEN__ = token;
    const late = readInitialDraft(token, () => active);
    active = false;
    completeDraftRestore();
    await late;
    expect(fake.entries().size).toBe(2);
    expect(readSessionDraft()).toBe('');
    // The original HTML still includes the old token on an ordinary browser reload.
    window.__CCGUI_RECOVERY_DRAFT_TOKEN__ = token;
    expect(await readInitialDraft()).toEqual({ text: 'old' });
  });

  it('flushes both pending input and pending storage before a hidden tab stops running timers', async () => {
    const key = 'host:tab:project:first';
    window.__CCGUI_DRAFT_CACHE_KEY__ = key;
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    const hook = renderHook(useUIState, { wrapper: UIStateProvider });
    const hide = () => {
      visibility.mockReturnValue('hidden');
      document.dispatchEvent(new Event('visibilitychange'));
    };
    try {
      await act(async () => {});
      act(() => hook.result.current.setDraftInput('first'));
      act(hide);
      await pruneDrafts();
      expect(JSON.parse(fake.entries().get(urlFor(key))!).text).toBe('first');
      const flush = () => hook.result.current.setDraftInput('last key');
      window.addEventListener(FLUSH_RECOVERY_DRAFT, flush, { once: true });
      act(hide);
      await pruneDrafts();
      expect(JSON.parse(fake.entries().get(urlFor(key))!).text).toBe('last key');
    } finally {
      hook.unmount();
    }
  });

  it.each(['untouched', 'edited', 'switch', 'composing'])('handles a slow cold-start draft, %s', async action => {
    window.__CCGUI_DRAFT_CACHE_KEY__ = 'host:tab:project:first';
    await writeDraft('saved');
    window.sessionStorage.clear();
    const cache = await fake.open(CACHE_NAME);
    const match = cache.match;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    cache.match = async request => { const row = await match(request); await gate; return row; };
    fake.open.mockResolvedValue(cache);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const hook = renderHook(useUIState, { wrapper: UIStateProvider });
    const busy = (event: Event) => event.preventDefault();
    try {
      await act(async () => { vi.advanceTimersByTime(1100); });
      expect(hook.result.current.draftInput).toBe('');
      if (action === 'edited') act(() => hook.result.current.setDraftInput('new'));
      if (action === 'switch') act(() => prepareSessionTransition('other', () => {}, 'switch'));
      if (action === 'composing') window.addEventListener(FLUSH_RECOVERY_DRAFT, busy);
      await act(async () => { release(); });
      expect(hook.result.current.draftInput).toBe(action === 'untouched' ? 'saved' : action === 'edited' ? 'new' : '');
    } finally {
      window.removeEventListener(FLUSH_RECOVERY_DRAFT, busy);
      release();
      hook.unmount();
      vi.useRealTimers();
    }
  });

  it.each(['untouched', 'edited', 'discard', 'switch', 'removed image'])('handles slow recovery after frontend_ready, %s', async action => {
    const large = { ...attachment, data: 'a'.repeat(2 * 1024 * 1024 + 1) };
    await prepareRecoveryDraft(token, false, () => ({ text: 'saved', attachments: [large] }));
    window.sessionStorage.clear();
    window.__CCGUI_RECOVERY_DRAFT_TOKEN__ = token;
    if (action === 'removed image') {
      window.sessionStorage.setItem(ATTACHMENTS_DRAFT_KEY, JSON.stringify([attachment]));
    }
    const cache = await fake.open(CACHE_NAME);
    const match = cache.match;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    cache.match = async request => { const row = await match(request); await gate; return row; };
    fake.open.mockResolvedValue(cache);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const hook = renderHook(() => {
      const [attachments, onRestore] = useState<Attachment[]>([]);
      useAttachmentPersistence({ attachments, isControlled: false, onRestore });
      return { ...useUIState(), attachments, onRestore };
    }, { wrapper: UIStateProvider });
    try {
      await act(async () => { vi.advanceTimersByTime(3100); });
      expect(hook.result.current.draftInput).toBe('');
      completeDraftRestore();
      expect(recoveryDraftToken()).toBe(token);
      const edited = action === 'edited' || action === 'discard';
      if (edited) act(() => hook.result.current.setDraftInput('new'));
      if (action === 'removed image') {
        expect(hook.result.current.attachments).toHaveLength(1);
        act(() => hook.result.current.onRestore([]));
      }
      if (action === 'switch') act(() => { prepareSessionTransition('other', () => {}, 'change'); });
      await act(async () => { release(); });
      if (edited || action === 'removed image') {
        expect(hook.result.current.draftInput).toBe(edited ? 'new' : '');
        expect(hook.result.current.attachments).toHaveLength(0);
        expect(hook.result.current.pendingRecovery).toBeDefined();
        act(() => action === 'edited'
          ? hook.result.current.pendingRecovery?.restore()
          : hook.result.current.pendingRecovery?.discard());
      }
      expect(hook.result.current.pendingRecovery).toBeUndefined();
      if (action !== 'edited' && action !== 'untouched') {
        expect(hook.result.current.draftInput).toBe(edited ? 'new' : '');
        expect(hook.result.current.attachments).toHaveLength(0);
        expect(recoveryDraftToken()).toBeNull();
        return;
      }
      expect(hook.result.current.draftInput).toBe(edited ? 'new\n\nsaved' : 'saved');
      expect(hook.result.current.attachments[0]?.data.length).toBe(large.data.length);
      expect(recoveryDraftToken()).toBeNull();
    } finally {
      hook.unmount();
      vi.useRealTimers();
    }
  });

  it('never resurrects an older image-only draft from the original HTML over a fresh reload', async () => {
    await prepareRecoveryDraft(token, true, () => ({ text: '', attachments: [attachment] }));
    window.__CCGUI_RECOVERY_DRAFT_TOKEN__ = 'stale';
    const old = urlFor('project:window-a') + '?recovery=stale&at=' + Date.now();
    fake.entries().set(old, JSON.stringify({ text: '', attachments: [{ ...attachment, id: 'wrong' }], savedAt: Date.now() }));
    expect(await readInitialDraft()).toEqual({ text: '', attachments: [attachment] });
    completeDraftRestore();
    window.__CCGUI_RECOVERY_DRAFT_TOKEN__ = 'stale';
    expect(await readInitialDraft()).toEqual({ text: '' });
  });

  it('does not acknowledge a pending paste, submit or session change during a cache write', async () => {
    window.sendToJava = vi.fn();
    await prepareRecoveryDraft(token, true, () => null);
    const capture = vi.fn(() => ({ text: 'unsent', attachments: [attachment] }));
    const saving = prepareRecoveryDraft('second', false, capture);
    invalidateRecoveryDraft();
    await saving;
    const switching = prepareRecoveryDraft('third', true, capture);
    prepareSessionTransition('other', () => {}, 'change');
    await switching;
    await prepareRecoveryDraft('fourth', false, capture);
    expect(capture).toHaveBeenCalledTimes(2);
    expect(window.sendToJava).toHaveBeenCalledTimes(4);
    for (const id of [token, 'second', 'third', 'fourth']) {
      expect(window.sendToJava).toHaveBeenCalledWith('recovery_draft_cancelled:' + id);
    }
    expect(fake.entries().size).toBe(1);
  });

  it('drops an expired recovery copy without removing the normal text draft', async () => {
    await prepareRecoveryDraft(token, true, () => ({ text: 'text', attachments: [attachment] }));
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 5 * 60 * 1000);
    await pruneDrafts();
    expect(fake.entries().size).toBe(1);
    expect(await readInitialDraft()).toEqual({ text: 'text' });
  });

  it('keeps the live page if the text locator cannot be saved and allows the next write', async () => {
    window.sendToJava = vi.fn();
    const cache = await fake.open(CACHE_NAME);
    vi.spyOn(cache, 'put').mockRejectedValueOnce(new DOMException('Full', 'QuotaExceededError'));
    fake.open.mockResolvedValue(cache);
    await prepareRecoveryDraft(token, false, () => ({ text: 'live', attachments: [attachment] }));
    expect(window.sendToJava).not.toHaveBeenCalledWith('recovery_draft_ready:' + token);
    expect(readSessionDraft()).toBe('live');
    await writeDraft('retry');
    window.sessionStorage.clear();
    expect(await readDraft()).toBe('retry');
  });

  it('does not acknowledge an unavailable cache', async () => {
    window.sendToJava = vi.fn();
    fake.open.mockRejectedValue(new Error('denied'));
    await prepareRecoveryDraft(token, true, () => ({ text: 'still editable', attachments: [attachment] }));
    expect(window.sendToJava).not.toHaveBeenCalled();
    expect(readSessionDraft()).toBe('still editable');
  });

  it('does nothing without a window key', async () => {
    delete window.__CCGUI_DRAFT_CACHE_KEY__;
    await writeDraft('ignored');
    expect(await readDraft()).toBe('');
    expect(fake.open).not.toHaveBeenCalled();
  });

  it('restores a written draft and stores quote chips as Markdown', async () => {
    const id = registerQuote('quoted line');
    await writeDraft(`before ${makeQuoteToken(id)} after`);
    window.sessionStorage.clear();

    const restored = await readDraft();
    expect(restored).toContain('> quoted line');
    expect(restored).not.toContain(makeQuoteToken(id));
  });

  it('keeps the latest text when a reload cuts the async cache write short', async () => {
    fake.seed('project:window-a', 'older cached text', Date.now() - 1000);
    mirrorDraft('typed just before reload');
    expect(await readDraft()).toBe('typed just before reload');
  });

  it('does not resurrect a cleared draft whose cache delete did not finish', async () => {
    fake.seed('project:window-a', 'sent message', Date.now() - 1000);
    mirrorDraft('');
    expect(await readDraft()).toBe('');
  });

  it('prefers a newer cache entry written by a replacement page', async () => {
    mirrorDraft('this tab, earlier');
    fake.seed('project:window-a', 'replacement page, later', Date.now() + 1000);
    expect(await readDraft()).toBe('replacement page, later');
  });

  it('ignores and deletes an expired draft for the current window', async () => {
    fake.seed('project:window-a', 'stale', Date.now() - DRAFT_MAX_AGE_MS - 1);
    expect(await readDraft()).toBe('');
    expect(fake.entries().has(urlFor('project:window-a'))).toBe(false);
  });

  it('prunes expired drafts of windows that will never be read again', async () => {
    const now = Date.now();
    fake.seed('project:closed-old', 'secret old draft', now - DRAFT_MAX_AGE_MS - 1);
    fake.seed('project:closed-recent', 'recent draft', now - 1000);
    fake.entries().set(urlFor('project:corrupt'), 'not json');

    await pruneDrafts();

    expect(fake.entries().has(urlFor('project:closed-old'))).toBe(false);
    expect(fake.entries().has(urlFor('project:corrupt'))).toBe(false);
    expect(fake.entries().has(urlFor('project:closed-recent'))).toBe(true);
  });

  it('caps stored drafts by age, keeping the newest entries', async () => {
    const now = Date.now();
    for (let index = 0; index < DRAFT_MAX_ENTRIES + 3; index++) {
      // Insert newest first so insertion order and age disagree.
      fake.seed(`project:w${index}`, `draft ${index}`, now - index * 1000);
    }

    await pruneDrafts();

    expect(fake.entries().size).toBe(DRAFT_MAX_ENTRIES);
    expect(fake.entries().has(urlFor('project:w0'))).toBe(true);
    expect(fake.entries().has(urlFor(`project:w${DRAFT_MAX_ENTRIES + 2}`))).toBe(false);
  });

  it('keeps restartable tabs across project startup, and retires only an explicitly closed tab', async () => {
    const first = 'host:tab:a:one';
    const second = 'host:tab:a:two';
    const other = 'host:tab:b:other';
    const savedAt = Date.now() - 100;
    for (const key of [first, second, other]) fake.seed(key, key, savedAt);
    window.__CCGUI_DRAFT_CACHE_KEY__ = other;
    const startup = { scope: 'host:', open: [other], capturedAt: Date.now() };
    pruneClosedDrafts(JSON.stringify(startup));
    await pruneDrafts();
    expect(fake.entries().size).toBe(3);

    pruneClosedDrafts(JSON.stringify({ ...startup, closed: [first] }));
    await pruneDrafts();
    expect(fake.entries().has(urlFor(first))).toBe(false);
    window.__CCGUI_DRAFT_CACHE_KEY__ = second;
    expect(await readDraft()).toBe(second);
    await writeDraft('');
    window.sessionStorage.clear();
    expect(await readDraft()).toBe('');
  });

  it('retains expiry and ignores a close message for an open or foreign restartable tab', async () => {
    const now = Date.now();
    const own = 'host:tab:a:one';
    const foreign = 'other:tab:b:two';
    fake.seed(own, 'active', now - 500);
    fake.seed(foreign, 'foreign', now - 500);
    fake.seed('host:tab:a:expired', 'expired', now - DRAFT_MAX_AGE_MS - 1);
    for (const closed of [own, foreign]) {
      pruneClosedDrafts(JSON.stringify({ scope: 'host:', open: [own], capturedAt: now, closed: [closed] }));
    }
    await pruneDrafts();
    expect([...fake.entries().keys()]).toEqual([urlFor(own), urlFor(foreign)]);
  });

  it('deletes drafts of closed windows in its own scope only', async () => {
    window.__CCGUI_DRAFT_CACHE_KEY__ = 'host-a:project:own';
    const now = Date.now();
    for (const key of ['host-a:project:own', 'host-a:project:open', 'host-a:project:closed',
      'host-a:other:closed', 'host-b:project:closed']) {
      fake.seed(key, `draft of ${key}`, now);
    }

    // The page's own window is kept even if Java's list raced with its registration.
    pruneClosedDrafts(JSON.stringify({ scope: 'host-a:', open: ['host-a:project:open', 42] }));
    await pruneDrafts();

    expect([...fake.entries().keys()].sort()).toEqual([
      urlFor('host-a:project:open'),
      urlFor('host-a:project:own'),
      urlFor('host-b:project:closed'),
    ].sort());
  });

  it('ignores a malformed open-window list instead of deleting every draft', async () => {
    fake.seed('host-a:project:closed', 'closed draft', Date.now());
    for (const json of ['not json', 'null', '{"scope":"","open":[]}', '{"scope":"host-a:"}']) {
      pruneClosedDrafts(json);
    }
    await pruneDrafts();

    expect(fake.entries().has(urlFor('host-a:project:closed'))).toBe(true);
  });

  it('reads the reload copy alone for a stalled cache', () => {
    mirrorDraft('typed before reload');
    expect(readSessionDraft()).toBe('typed before reload');
    mirrorDraft('');
    expect(readSessionDraft()).toBe('');
    delete window.__CCGUI_DRAFT_CACHE_KEY__;
    expect(readSessionDraft()).toBe('');
  });

  it('keeps working when browser storage is denied', async () => {
    vi.stubGlobal('caches', { open: vi.fn(() => Promise.reject(new DOMException('denied', 'SecurityError'))) });
    vi.spyOn(window.sessionStorage, 'setItem').mockImplementation(() => {
      throw new DOMException('denied', 'SecurityError');
    });

    await expect(writeDraft('still editable')).resolves.toBeUndefined();
    await expect(pruneDrafts()).resolves.toBeUndefined();
    expect(await readDraft()).toBe('');
  });
});
