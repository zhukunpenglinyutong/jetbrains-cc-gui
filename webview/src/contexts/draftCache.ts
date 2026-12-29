export const DRAFT_CACHE_NAME = 'ccgui-drafts-v1';
// Maintenance must leave room for the actual writes within Java's three-second deadline.
export const DRAFT_SCAN_TIMEOUT_MS = 250;
export const DRAFT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
export const DRAFT_MAX_ENTRIES = 32;

export interface DraftSnapshot {
  text: string;
  savedAt: number;
}

export function toSnapshot(value: unknown, now: number): DraftSnapshot | null {
  const candidate = value as Partial<DraftSnapshot> | null;
  if (typeof candidate?.text !== 'string' || typeof candidate.savedAt !== 'number') return null;
  if (now - candidate.savedAt > DRAFT_MAX_AGE_MS) return null;
  return { text: candidate.text, savedAt: candidate.savedAt };
}

/** Bound read-only scans. A late result must not delete newer entries or hold the write queue. */
export async function boundedRead<T>(read: () => Promise<T>, timeout = DRAFT_SCAN_TIMEOUT_MS): Promise<T | undefined> {
  if (timeout <= 0) return;
  let timer: number | undefined;
  try {
    return await Promise.race([
      read(),
      new Promise<undefined>(resolve => { timer = window.setTimeout(() => resolve(undefined), timeout); }),
    ]);
  } catch {
    return undefined;
  } finally {
    window.clearTimeout(timer);
  }
}

/** Only confirmed corruption or expiry (null) authorizes deletion. A failed read proves neither. */
export async function readEntry(cache: Cache, request: Request | string, now: number): Promise<DraftSnapshot | null | undefined> {
  const response = await cache.match(request).catch(() => undefined);
  if (!response) return;
  try {
    return toSnapshot(await response.json(), now);
  } catch (error) {
    return error instanceof SyntaxError ? null : undefined;
  }
}

/**
 * Keep each window's saves independent. Maintenance waits only within its scan budget.
 * A save must follow an in-flight deletion of the same URL, even if deletion takes longer.
 * Without Web Locks, still recheck what is in the cache before deleting.
 */
async function withDraftLock<T>(
  url: string, operation: (locked: boolean) => Promise<T>, deadline?: number,
): Promise<T | undefined> {
  let started = false;
  let signal: AbortSignal | undefined;
  try {
    if (navigator.locks) {
      if (deadline !== undefined) {
        const remaining = Math.ceil(deadline - performance.now());
        if (remaining <= 0) return;
        signal = AbortSignal.timeout(remaining);
      }
      const mode = signal ? 'exclusive' : 'shared';
      return await navigator.locks.request(DRAFT_CACHE_NAME + ':' + url, { mode, signal }, () => {
        started = true;
        return operation(true);
      });
    }
  } catch (error) {
    // An unavailable lock manager may reject even when Cache Storage works.
    if (started) throw error;
    if (signal?.aborted) return;
  }
  return operation(false);
}

/** Cache.delete uses only the URL, so the scan's Response might already have been replaced. */
export function removeUnchanged(
  cache: Cache, request: Request, previous: DraftSnapshot | null, now: number, deadline: number,
  reason: 'cleanup' | 'livePeer' | 'overflow' = 'cleanup',
): Promise<void> {
  return withDraftLock(request.url, async locked => {
    // Without mutual exclusion, leave a live peer's invalid row to its own queue or closure.
    if (!locked && reason === 'livePeer') return;
    const current = await boundedRead(() => readEntry(cache, request, now), deadline - performance.now());
    if (current === undefined || current?.savedAt !== previous?.savedAt || current?.text !== previous?.text) return;
    // A different window may have cleared its draft while we were sorting by age.
    if (reason === 'overflow' && !(await overflow(cache, deadline))?.length) return;
    if (performance.now() < deadline) await cache.delete(request);
  }, deadline);
}

export async function writeEntry(cache: Cache, url: string, snapshot: DraftSnapshot, recovery: boolean) {
  const clear = !snapshot.text && !recovery;
  await withDraftLock(url, async () => {
    if (clear) {
      await cache.delete(url);
      return;
    }
    await cache.put(url, new Response(JSON.stringify(snapshot), {
      headers: { 'Content-Type': 'application/json' },
    }));
  });
  if (!clear) await trimOldest(cache);
}

async function overflow(cache: Cache, deadline: number) {
  const keys = await boundedRead(() => cache.keys(), deadline - performance.now());
  return keys?.filter(request => !request.url.includes('?recovery=')).slice(0, -DRAFT_MAX_ENTRIES);
}

async function trimOldest(cache: Cache) {
  const deadline = performance.now() + DRAFT_SCAN_TIMEOUT_MS;
  // Cache.put moves the replaced key to the end. Lock one URL at a time and check
  // the current insertion order before acting on any earlier listing.
  let pending = await overflow(cache, deadline);
  const checked = new Set<string>();
  while (pending?.length && performance.now() < deadline) {
    const oldest = pending[0];
    if (checked.has(oldest.url)) return;
    checked.add(oldest.url);
    pending = await withDraftLock(oldest.url, async () => {
      const latest = await overflow(cache, deadline);
      if (performance.now() >= deadline) return;
      if (latest?.[0]?.url !== oldest.url) return latest;
      if (await cache.delete(oldest)) return latest.slice(1);
    }, deadline);
  }
}
