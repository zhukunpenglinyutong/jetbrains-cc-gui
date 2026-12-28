import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DRAFT_MAX_AGE_MS, DRAFT_MAX_ENTRIES, completeDraftRestore, invalidateRecoveryDraft, prepareRecoveryDraft,
  pruneClosedDrafts, pruneDrafts, readDraft, readInitialDraft, writeDraft,
} from './draftStorage';

const draft = 'https://cc-gui-webview.local/drafts/';
const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

describe('draft cache maintenance during handoff', () => {
  const cache = {
    keys: vi.fn<Cache['keys']>(),
    match: vi.fn<Cache['match']>(),
    matchAll: vi.fn<Cache['matchAll']>(),
    put: vi.fn<Cache['put']>(),
    delete: vi.fn<Cache['delete']>(),
  };
  const open = vi.fn(async () => cache);

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
    cache.keys.mockResolvedValue([]);
    cache.match.mockResolvedValue(undefined);
    cache.matchAll.mockResolvedValue([]);
    cache.put.mockResolvedValue();
    cache.delete.mockResolvedValue(true);
    vi.stubGlobal('caches', { open });
    window.__CCGUI_DRAFT_CACHE_KEY__ = 'own';
    window.sendToJava = vi.fn();
  });

  afterEach(async () => {
    completeDraftRestore();
    invalidateRecoveryDraft();
    await vi.runAllTimersAsync();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.resetAllMocks();
    window.sessionStorage.clear();
    delete window.__CCGUI_DRAFT_CACHE_KEY__;
    delete window.sendToJava;
  });

  it.each(['corrupt', 'expired'])('keeps a completed edit when an earlier %s draft finishes decoding', async reason => {
    const stale = new Response();
    const old = { text: 'old', savedAt: Date.now() - DRAFT_MAX_AGE_MS - 1 };
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    vi.spyOn(stale, 'json').mockImplementation(async () => {
      await pending;
      if (reason === 'corrupt') throw new SyntaxError('invalid draft');
      return old;
    });
    let saved: Response | undefined;
    cache.match.mockResolvedValueOnce(stale).mockImplementation(async () => saved?.clone());
    cache.put.mockImplementation(async (_, response) => { saved = response; });
    cache.delete.mockImplementation(async () => {
      saved = undefined;
      return true;
    });

    const start = readInitialDraft(null);
    await vi.advanceTimersByTimeAsync(1000);
    expect(stale.json).toHaveBeenCalledOnce();
    await writeDraft('new edit');
    expect(saved).toBeDefined();
    release();
    await start;
    window.sessionStorage.clear();
    expect(await readDraft()).toBe('new edit');
    expect(cache.delete).not.toHaveBeenCalled();
  });

  it('rechecks an invalid row if another page may have replaced it before cleanup', async () => {
    cache.match.mockResolvedValueOnce(new Response('not JSON'))
      .mockResolvedValueOnce(new Response(JSON.stringify({ text: 'replacement', savedAt: Date.now() })));
    await readDraft();
    expect(cache.delete).not.toHaveBeenCalled();
    expect(cache.keys).not.toHaveBeenCalled();
  });

  it('finishes an in-flight write before checking whether the original row can be deleted', async () => {
    let row = new Response('not JSON');
    cache.match.mockImplementation(async () => row.clone());
    cache.put.mockImplementation(async (_, response) => {
      await delay(500);
      row = response;
    });
    const saving = writeDraft('pending');
    const reading = readDraft();
    await vi.advanceTimersByTimeAsync(1000);
    await Promise.all([saving, reading]);
    expect(cache.delete).not.toHaveBeenCalled();
    window.sessionStorage.clear();
    expect(await readDraft()).toBe('pending');
  });

  it('abandons an unresponsive cleanup read without deleting a subsequent write', async () => {
    cache.match.mockResolvedValueOnce(new Response('corrupt')).mockImplementationOnce(async () => {
      await delay(5000);
      return new Response('corrupt');
    });
    const done = vi.fn();
    void readDraft().then(done);
    await vi.advanceTimersByTimeAsync(50);
    const save = writeDraft('edit');
    await vi.advanceTimersByTimeAsync(1000);
    expect(done).toHaveBeenCalledOnce();
    expect(cache.put).toHaveBeenCalledOnce();
    await save;
    await vi.advanceTimersByTimeAsync(5000);
    expect(cache.delete).not.toHaveBeenCalled();
  });

  it('serializes a confirmed deletion before a subsequent write', async () => {
    const old = { text: 'old', savedAt: Date.now() - DRAFT_MAX_AGE_MS - 1 };
    cache.match.mockImplementation(async () => new Response(JSON.stringify(old)));
    cache.delete.mockImplementation(async () => { await delay(500); return true; });
    const read = readDraft();
    await vi.advanceTimersByTimeAsync(50);
    expect(cache.delete).toHaveBeenCalledOnce();
    const save = writeDraft('new');
    await vi.advanceTimersByTimeAsync(300);
    expect(cache.put).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(200);
    await Promise.all([read, save]);
    expect(cache.put).toHaveBeenCalledOnce();
  });

  it.each(['lookup', 'body', 'gone'])('retains a draft if a cache read is inconclusive: %s', async reason => {
    const key = new Request(draft + 'other');
    cache.keys.mockResolvedValueOnce([key]);
    if (reason === 'lookup') cache.match.mockRejectedValueOnce(new Error('storage busy'));
    if (reason === 'body') {
      const response = new Response();
      vi.spyOn(response, 'json').mockRejectedValue(new TypeError('body unavailable'));
      cache.match.mockResolvedValueOnce(response);
    }
    await pruneDrafts();
    expect(cache.delete).not.toHaveBeenCalled();
  });

  it('keeps drafts and images saved since the host sampled its open windows', async () => {
    const capturedAt = Date.now() - 50;
    const url = draft + encodeURIComponent('scope:new');
    const closed = draft + encodeURIComponent('scope:closed');
    const fresh = new Request(url);
    const ticket = new Request(url + '?recovery=fresh&at=' + (capturedAt + 1));
    const retired = new Request(closed);
    const old = new Request(closed + '?recovery=closed&at=' + (capturedAt - 100));
    cache.keys.mockResolvedValueOnce([fresh, ticket, retired, old]);
    cache.match.mockImplementation(async key => {
      const savedAt = key === fresh ? capturedAt : capturedAt - 100;
      return new Response(JSON.stringify({ text: 'draft', savedAt }));
    });
    pruneClosedDrafts(JSON.stringify({ scope: 'scope:', open: [], capturedAt }));
    await pruneDrafts();
    expect(cache.delete.mock.calls.map(([request]) => request)).toEqual([retired, old]);
  });

  it('does not infer closure from a host clock ahead of the page', async () => {
    const capturedAt = Date.now() + 10_000;
    const savedAt = Date.now() - 100;
    const url = draft + encodeURIComponent('scope:new');
    cache.keys.mockResolvedValueOnce([new Request(url), new Request(url + '?recovery=saved&at=' + savedAt)]);
    cache.match.mockResolvedValueOnce(new Response(JSON.stringify({ text: 'draft', savedAt })));
    pruneClosedDrafts(JSON.stringify({ scope: 'scope:', open: [], capturedAt }));
    await pruneDrafts();
    expect(cache.delete).not.toHaveBeenCalled();
  });

  it('still prunes an unreadable document after a missing key', async () => {
    const gone = new Request(draft + 'gone');
    const corrupt = new Request(draft + 'corrupt');
    cache.keys.mockResolvedValueOnce([gone, corrupt]);
    cache.match.mockImplementation(async key => key === corrupt ? new Response('not JSON') : undefined);
    await pruneDrafts();
    expect(cache.delete).toHaveBeenCalledExactlyOnceWith(corrupt);
  });

  it('leaves a live peer’s unreadable row to its owner without Web Locks', async () => {
    vi.stubGlobal('navigator', {});
    cache.keys.mockResolvedValue([new Request(draft + encodeURIComponent('scope:peer'))]);
    cache.match.mockImplementation(async () => new Response('{'));
    await pruneDrafts({ scope: 'scope:', open: ['scope:peer'] });
    expect(cache.delete).not.toHaveBeenCalled();
  });

  it.each(['expired', 'corrupt', 'closed'])('keeps another page’s replacement of a %s row', async reason => {
    const key = new Request(draft + encodeURIComponent('scope:peer'));
    const capture = Date.now() - 10;
    const stale = new Response(reason === 'corrupt' ? '{' : JSON.stringify({
      text: 'before', savedAt: reason === 'expired' ? 1 : capture - 1,
    }));
    cache.keys.mockResolvedValue([key]);
    cache.match.mockResolvedValueOnce(stale).mockImplementation(async () =>
      new Response(JSON.stringify({ text: 'after', savedAt: capture + 1 })));

    await pruneDrafts({ scope: 'scope:', open: reason === 'closed' ? [] : ['scope:peer'], capturedAt: capture });

    expect(cache.delete).not.toHaveBeenCalled();
  });

  it.each(['missing', 'failed', 'slow'])('retains the row on a %s last check within the scan budget', async reason => {
    const key = new Request(draft + 'peer');
    cache.keys.mockResolvedValueOnce([key]);
    cache.match.mockImplementationOnce(async () => { await delay(200); return new Response('{'); });
    cache.match.mockImplementationOnce(async () => {
      if (reason === 'failed') throw new Error('denied');
      if (reason === 'missing') return undefined;
      await delay(100);
      return new Response('{');
    });

    const pruning = pruneDrafts();
    const saving = writeDraft('save after cleanup');
    await vi.advanceTimersByTimeAsync(275);
    expect(cache.put).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(100);
    await Promise.all([pruning, saving]);

    expect(cache.delete).not.toHaveBeenCalled();
  });

  it('rechecks only the oldest row before pruning it by age, even if two edits share a timestamp', async () => {
    const keys = Array.from({ length: DRAFT_MAX_ENTRIES + 1 }, (_, i) => new Request(draft + i));
    cache.keys.mockResolvedValue(keys);
    let replaced = false;
    cache.match.mockImplementation(async key => {
      const index = keys.indexOf(key as Request);
      const text = replaced && index === 0 ? 'edited' : 'before';
      if (index === DRAFT_MAX_ENTRIES) replaced = true;
      return new Response(JSON.stringify({ text, savedAt: Date.now() - 500 + index }));
    });

    await pruneDrafts();

    expect(cache.match).toHaveBeenCalledTimes(keys.length + 1);
    expect(cache.delete).not.toHaveBeenCalled();
  });

  it('does not evict by age when a peer cleared another row during the scan', async () => {
    const keys = Array.from({ length: DRAFT_MAX_ENTRIES + 1 }, (_, i) => new Request(draft + i));
    const ticket = new Request(draft + 'peer?recovery=ticket&at=' + Date.now());
    cache.keys.mockResolvedValueOnce(keys).mockResolvedValue([ticket, keys[0], ...keys.slice(2)]);
    cache.match.mockImplementation(async key => new Response(JSON.stringify({
      text: 'draft', savedAt: Date.now() - 500 + keys.indexOf(key as Request),
    })));

    await pruneDrafts();

    expect(cache.delete).not.toHaveBeenCalled();
  });

  it.each([true, false])('checks insertion order again before trimming after a write, replaced=%s', async replaced => {
    const keys = Array.from({ length: DRAFT_MAX_ENTRIES + 1 }, (_, i) => new Request(draft + i));
    const ticket = new Request(draft + 'peer?recovery=ticket&at=' + Date.now());
    const latest = replaced ? [...keys.slice(1), keys[0]] : keys;
    cache.keys.mockResolvedValueOnce([ticket, ...keys]).mockResolvedValue([ticket, ...latest]);

    await writeDraft('my edit');

    expect(cache.delete).toHaveBeenCalledExactlyOnceWith(latest[0]);
    expect(cache.match).not.toHaveBeenCalled();
  });

  it('gives up trimming after a write if the second listing stalls', async () => {
    const keys = Array.from({ length: DRAFT_MAX_ENTRIES + 1 }, (_, i) => new Request(draft + i));
    cache.keys.mockImplementationOnce(async () => { await delay(200); return keys; })
      .mockImplementationOnce(async () => { await delay(100); return keys; });

    const done = vi.fn();
    void writeDraft('save').then(done);
    await vi.advanceTimersByTimeAsync(275);
    expect(done).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(100);
    expect(cache.delete).not.toHaveBeenCalled();
  });

  it('uses the same Web Lock for maintenance and saves of a given window only', async () => {
    let active = '';
    const operations: string[] = [];
    const request = async (name: string, _options: LockOptions, run: () => Promise<unknown>) => {
      active = name;
      try { return await run(); } finally { active = ''; }
    };
    vi.stubGlobal('navigator', { locks: { request } });
    cache.keys.mockResolvedValueOnce([new Request(draft + 'peer')]);
    cache.match.mockImplementation(async () => new Response('{'));
    cache.put.mockImplementation(async () => { operations.push(active); });
    cache.delete.mockImplementation(async () => { operations.push(active); return true; });

    await pruneDrafts();
    await writeDraft('own');
    window.__CCGUI_DRAFT_CACHE_KEY__ = 'peer';
    await writeDraft('new edit');

    expect(operations).toHaveLength(3);
    expect(operations).not.toContain('');
    expect(operations[0]).toBe(operations[2]);
    expect(operations[0]).not.toBe(operations[1]);
  });

  it('does not retry a failed write after acquiring a lock', async () => {
    const request = async (_name: string, _options: LockOptions, run: () => Promise<unknown>) => run();
    vi.stubGlobal('navigator', { locks: { request } });
    cache.put.mockRejectedValueOnce(new DOMException('full', 'QuotaExceededError'));

    await prepareRecoveryDraft('saved', false, () => ({ text: 'draft', attachments: [] }));

    expect(cache.put).toHaveBeenCalledOnce();
    expect(window.sendToJava).not.toHaveBeenCalled();
  });

  it('keeps another window’s ticket created while its keys were being listed', async () => {
    cache.keys.mockImplementationOnce(async () => {
      await delay(50);
      return [new Request(draft + 'other?recovery=ticket&at=' + Date.now())];
    });
    const pruning = pruneDrafts();
    await vi.advanceTimersByTimeAsync(100);
    await pruning;
    expect(cache.delete).not.toHaveBeenCalled();
  });

  it.each(['open', 'many reads'])('bounds the entire cleanup before preparing the live editor, %s', async stall => {
    if (stall === 'open') {
      open.mockImplementationOnce(async () => { await delay(7000); return cache; });
    } else {
      cache.keys.mockResolvedValueOnce(Array.from({ length: 32 }, (_, i) => new Request(draft + i)));
      cache.match.mockImplementation(async () => { await delay(200); return undefined; });
    }

    const pruning = pruneDrafts();
    const prepare = prepareRecoveryDraft('next', false, () => ({ text: 'live', attachments: [] }));
    await vi.advanceTimersByTimeAsync(2500);
    expect(window.sendToJava).toHaveBeenCalledExactlyOnceWith('recovery_draft_ready:next');
    const deletes = cache.delete.mock.calls.length;
    await vi.advanceTimersByTimeAsync(8000);
    await Promise.all([pruning, prepare]);
    expect(cache.delete).toHaveBeenCalledTimes(deletes);
  });

  it('still checks the exact ticket when a new edit overwrote the text locator before the lookup', async () => {
    const image = { id: 'pic', fileName: 's.png', mediaType: 'image/png', data: 'eA==' };
    await prepareRecoveryDraft('saved', false, () => ({ text: 'old', attachments: [image] }));
    const [url, saved] = cache.put.mock.calls[1];
    const ordinary = new Response(JSON.stringify({ text: 'edit', savedAt: Date.now() + 1 }));
    cache.keys.mockRejectedValue(new Error('unavailable'));
    const hint = new Response('metadata only', { headers: saved.headers });
    cache.matchAll.mockResolvedValue([ordinary, hint]);
    cache.match.mockImplementation(async request => {
      const key = request instanceof Request ? request.url : String(request);
      if (key === draft + 'own') return ordinary.clone();
      return key === url ? saved.clone() : undefined;
    });
    expect(await readInitialDraft('wrong')).toEqual({ text: 'edit' });
    expect(await readInitialDraft('saved', () => true, () => true))
      .toEqual({ text: 'old', attachments: [image] });
    expect(cache.matchAll).toHaveBeenCalledWith(
      expect.objectContaining({ url: draft + 'own?recovery=saved&at=' }), { ignoreSearch: true },
    );
    expect(hint.bodyUsed).toBe(false);
    expect(cache.match.mock.calls.some(([req]) => req instanceof Request && req.url === url)).toBe(true);
  });

  it.each([
    ['match', 'header'],
    ['json', 'legacy'],
    ['match', 'slow locator'],
    ['json', 'denied scan'],
  ])('keeps one exact handoff during a stalled text %s using %s', async (stage, source) => {
    const image = { id: 'pic', fileName: 's.png', mediaType: 'image/png', data: 'eA==' };
    await prepareRecoveryDraft('saved', false, () => ({ text: 'old', attachments: [image] }));
    const [, plain] = cache.put.mock.calls[0];
    const [url, ticket] = cache.put.mock.calls[1];
    window.sessionStorage.clear();
    window.__CCGUI_RECOVERY_DRAFT_TOKEN__ = 'saved';
    const readPlain = plain.json.bind(plain);
    if (stage === 'json') {
      vi.spyOn(plain, 'json').mockImplementation(async () => {
        await delay(4000);
        return readPlain();
      });
    }
    const readTicket = vi.spyOn(ticket, 'json');
    cache.match.mockImplementation(async request => {
      if (request instanceof Request && request.url === url) return ticket;
      if (stage === 'match') await delay(4000);
      return plain;
    });
    cache.matchAll.mockImplementation(async () => {
      if (source !== 'header') await delay(8000);
      return [new Response(null, { headers: ticket.headers })];
    });
    cache.keys.mockImplementation(async () => {
      if (source === 'denied scan') throw new Error('unavailable');
      if (source !== 'legacy') await delay(8000);
      return [new Request(url)];
    });

    const restored = vi.fn();
    void readInitialDraft().then(restored);
    await vi.advanceTimersByTimeAsync(source === 'header' || source === 'legacy' ? 1000 : 4500);
    expect(restored).toHaveBeenCalledExactlyOnceWith({ text: 'old', attachments: [image] });
    completeDraftRestore();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(cache.match).toHaveBeenCalledTimes(2);
    expect(readTicket).toHaveBeenCalledOnce();
    expect(cache.delete).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ url }));
    expect(window.sendToJava).toHaveBeenCalledTimes(2);
    expect(window.sendToJava).toHaveBeenLastCalledWith('recovery_draft_consumed:saved');
  });

  it('keeps waiting for an older ticket if the delayed text locator does not match', async () => {
    const savedAt = Date.now() - 200;
    const request = new Request(draft + 'own?recovery=legacy&at=' + savedAt);
    const ticket = new Response(JSON.stringify({ text: 'old', savedAt, attachments: [] }));
    cache.matchAll.mockRejectedValue(new Error('unavailable'));
    cache.keys.mockImplementation(async () => { await delay(4000); return [request]; });
    cache.match.mockImplementation(async query => {
      if (query === request) return ticket;
      if (query instanceof Request && query.url === draft + 'own') {
        await delay(1000);
        return new Response(JSON.stringify({ text: 'edited', savedAt: savedAt + 1 }));
      }
    });
    const restored = vi.fn();
    void readInitialDraft('legacy').then(restored);
    await vi.advanceTimersByTimeAsync(4500);
    expect(restored).toHaveBeenCalledExactlyOnceWith({ text: 'old', attachments: [] });
  });

  it.each(['it expires during decoding', 'the timestamp differs'])('rejects a ticket when %s', async reason => {
    const savedAt = Date.now() - (reason === 'the timestamp differs' ? 500 : 59_900);
    const plain = new Response(JSON.stringify({ text: 'plain', savedAt }));
    const ticket = new Response();
    vi.spyOn(ticket, 'json').mockImplementation(async () => {
      await delay(200);
      return { text: 'old', attachments: [], savedAt: reason === 'the timestamp differs' ? savedAt + 1 : savedAt };
    });
    cache.match.mockResolvedValueOnce(plain).mockResolvedValueOnce(ticket);
    const restore = readInitialDraft('saved');
    await vi.advanceTimersByTimeAsync(250);
    expect(await restore).toEqual({ text: 'plain' });
    expect(ticket.json).toHaveBeenCalledOnce();
  });

  it('does not wait on an unrelated window when this path has no entries', async () => {
    cache.keys.mockImplementationOnce(async () => { await delay(90_000); return []; });
    const restored = vi.fn();
    void readInitialDraft('foreign').then(restored);
    await vi.advanceTimersByTimeAsync(1000);
    expect(restored).toHaveBeenCalledExactlyOnceWith({ text: '' });
    expect(cache.keys).not.toHaveBeenCalled();
  });

  it.each(['no headers', 'unavailable'])('keeps older image-only tickets when matchAll has %s', async mode => {
    const savedAt = Date.now() - 200;
    const request = new Request(draft + 'own?recovery=legacy&at=' + savedAt);
    const image = { id: 'pic', fileName: 'legacy.png', mediaType: 'image/png', data: 'eA==' };
    const ticket = new Response(JSON.stringify({ text: '', savedAt, attachments: [image] }));
    if (mode === 'no headers') cache.matchAll.mockResolvedValue([ticket]);
    else cache.matchAll.mockRejectedValue(new Error('unavailable'));
    cache.keys.mockResolvedValue([request]);
    cache.match.mockResolvedValueOnce(undefined).mockResolvedValueOnce(ticket);
    expect(await readInitialDraft('legacy')).toEqual({ text: '', attachments: [image] });
    expect(cache.match).toHaveBeenLastCalledWith(request);
  });

  it.each(['expired', 'corrupt', 'gone'])('waits for ordinary text when a faster ticket is %s', async state => {
    const savedAt = Date.now() - (state === 'expired' ? 60_001 : 10);
    const key = new Request(draft + 'own?recovery=saved&at=' + savedAt);
    cache.keys.mockResolvedValueOnce([key]);
    cache.match.mockImplementation(async request => {
      if (request === key) return state === 'gone' ? undefined : new Response('not JSON');
      await delay(425);
      return new Response(JSON.stringify({ text: 'keep me', savedAt: Date.now() }));
    });
    const restored = vi.fn();
    void readInitialDraft('saved').then(restored);
    await vi.advanceTimersByTimeAsync(500);
    expect(restored).toHaveBeenCalledExactlyOnceWith({ text: 'keep me' });
    expect(cache.delete).not.toHaveBeenCalled();
  });

  it('uses the already read text on a ticket miss even if the next lookup would stall', async () => {
    cache.match.mockImplementation(async request => {
      const url = request instanceof Request ? request.url : String(request);
      if (url.includes('?recovery=')) return;
      if (cache.match.mock.calls.length > 1) await delay(90_000);
      return new Response(JSON.stringify({ text: 'plain', savedAt: Date.now() }));
    });
    const restore = vi.fn();
    void readInitialDraft('missing').then(restore);
    await vi.advanceTimersByTimeAsync(1000);
    expect(restore).toHaveBeenCalledExactlyOnceWith({ text: 'plain' });
  });
});
