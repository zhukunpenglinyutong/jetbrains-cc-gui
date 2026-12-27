import { expandQuoteTokens } from '../components/ChatInputBox/utils/quoteRegistry';
import type { Attachment } from '../components/ChatInputBox/types';
import { getDraftIdentity, getSessionTransitionPending } from '../utils/sessionTransitionState';

/**
 * Text draft persistence for the chat input.
 *
 * Cache Storage is shared by JCEF's file-backed documents, so it survives browser recreation.
 * Its writes are asynchronous and do not finish once the document unloads, so every write is
 * also mirrored synchronously to sessionStorage, which survives a reload of the same browser.
 * Reads take the newer of the two snapshots.
 */
const DRAFT_CACHE_NAME = 'ccgui-drafts-v1';
const DRAFT_URL_PREFIX = 'https://cc-gui-webview.local/drafts/';
const DRAFT_SESSION_PREFIX = 'ccgui-draft:';
const RELOAD_TOKEN_PREFIX = 'ccgui-draft-reload:';
const RECOVERY_MAX_AGE_MS = 60_000;
const RECOVERY_TIME_HEADER = 'X-CCGUI-Recovery-At';
// Maintenance must leave room for the actual writes within Java's three-second deadline.
const DRAFT_SCAN_TIMEOUT_MS = 250;
export const FLUSH_RECOVERY_DRAFT = 'ccgui:flush-recovery-draft';
export const DRAFT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
export const DRAFT_MAX_ENTRIES = 32;

interface DraftSnapshot {
  text: string;
  savedAt: number;
}

interface PendingHandoff {
  key: string;
  token: string;
  text?: string;
}

let draftWrites: Promise<void> = Promise.resolve();
let preparing: PendingHandoff | undefined;
let handedOff: { key: string; token: string; text: string; url: string; cache: Cache } | undefined;

export function draftCacheKey(): string | null {
  return window.__CCGUI_DRAFT_CACHE_KEY__ || null;
}

function draftUrl(key: string): string {
  return `${DRAFT_URL_PREFIX}${encodeURIComponent(key)}`;
}

function toSnapshot(value: unknown, now: number): DraftSnapshot | null {
  const candidate = value as Partial<DraftSnapshot> | null;
  if (typeof candidate?.text !== 'string' || typeof candidate.savedAt !== 'number') return null;
  if (now - candidate.savedAt > DRAFT_MAX_AGE_MS) return null;
  return { text: candidate.text, savedAt: candidate.savedAt };
}

function readSessionSnapshot(key: string, now: number): DraftSnapshot | null {
  try {
    const raw = window.sessionStorage.getItem(DRAFT_SESSION_PREFIX + key);
    return raw ? toSnapshot(JSON.parse(raw), now) : null;
  } catch {
    return null;
  }
}

/** The reload copy alone, for when Cache Storage does not answer in time. */
export function readSessionDraft(): string {
  const key = draftCacheKey();
  return key ? readSessionSnapshot(key, Date.now())?.text ?? '' : '';
}

function newestText(session: DraftSnapshot | null, cached: DraftSnapshot | null): string {
  const newest = session && (!cached || session.savedAt >= cached.savedAt) ? session : cached;
  return newest?.text ?? '';
}

/** Return the newer unexpired draft. A denied cache leaves the session copy available. */
export async function readDraft(): Promise<string> {
  const key = draftCacheKey();
  if (!key) return '';
  const now = Date.now();
  const session = readSessionSnapshot(key, now);
  const pending = draftWrites;
  try {
    const cache = await caches.open(DRAFT_CACHE_NAME);
    const url = draftUrl(key);
    const snapshot = await readEntry(cache, url, now);
    if (snapshot === null && pending === draftWrites) await queuePruning(undefined, new Request(url));
    return newestText(session, snapshot ?? null);
  } catch {
    return session?.text ?? '';
  }
}

/** A separate entry lets pagehide update the ordinary text draft without erasing the images. */
function recoveryPrefix(key: string, token: string): string {
  return draftUrl(key) + '?recovery=' + encodeURIComponent(token) + '&at=';
}

/** Put the timestamp in the URL so other windows can prune without parsing any image data. */
function expiredRecovery(url: string, now: number): boolean {
  const age = now - Number(new URL(url).searchParams.get('at'));
  return !Number.isFinite(age) || age < 0 || age > RECOVERY_MAX_AGE_MS;
}

/** A queued native replacement can lose the race with another edit or submission. */
export function invalidateRecoveryDraft(): void {
  if (preparing) {
    const { token } = preparing;
    preparing = undefined;
    cancelRecovery(token);
  }
  const previous = handedOff;
  if (!previous) return;
  handedOff = undefined;
  cancelRecovery(previous.token);
  void previous.cache.delete(previous.url).catch(() => {});
  try {
    const marker = RELOAD_TOKEN_PREFIX + previous.key;
    if (window.sessionStorage.getItem(marker) === previous.token) window.sessionStorage.setItem(marker, '');
  } catch {
    // Deleting the cache entry also retires the token.
  }
}

function cancelRecovery(token: string): void {
  try {
    window.sendToJava?.('recovery_draft_cancelled:' + token);
  } catch {
    // A disabled bridge must never prevent the edit or submission.
  }
}

export const isDraftHandedOff = () => handedOff !== undefined;

/** Only the requesting IDE page gets the handoff token. The bridge never carries the draft. */
export async function prepareRecoveryDraft(
  token: string, reload: boolean, capture: () => { text: string; attachments: Attachment[] } | null,
): Promise<void> {
  const key = draftCacheKey();
  // A second watchdog replacement cannot safely capture a still-pending handoff.
  if (!key || !token || deferredRestore) return;
  invalidateRecoveryDraft();
  const pending: PendingHandoff = { key, token };
  preparing = pending;
  const owner = getDraftIdentity();
  const current = () => preparing === pending && key === draftCacheKey()
    && owner === getDraftIdentity() && !getSessionTransitionPending();
  try {
    // An edit or submission can overtake Cache.put. Retry once with the current draft.
    for (let attempt = 0; attempt < 2 && current(); attempt++) {
      const draft = capture();
      if (!draft || !current()) break;
      const { text, attachments } = draft;
      // One timestamp lets a fresh browser find the ticket without listing every draft.
      pending.text = text;
      const snapshot = snapshotOf(text);
      await persistDraft(key, snapshot, true);
      if (!current()) break;
      const cache = await caches.open(DRAFT_CACHE_NAME);
      const url = recoveryPrefix(key, token) + snapshot.savedAt;
      await cache.put(url, new Response(JSON.stringify({ ...snapshot, attachments }), {
        headers: { [RECOVERY_TIME_HEADER]: String(snapshot.savedAt) },
      }));
      const latest = current() ? capture() : null;
      if (!latest || !current() || pending.text !== text || text !== latest.text
        || attachments.length !== latest.attachments.length
        || attachments.some((item, i) => item.id !== latest.attachments[i].id)) {
        await cache.delete(url);
        if (!latest) break;
        continue;
      }
      if (reload) window.sessionStorage.setItem(RELOAD_TOKEN_PREFIX + key, token);
      preparing = undefined;
      handedOff = { key, token, text, url, cache };
      window.sendToJava?.('recovery_draft_ready:' + token);
      return;
    }
    if (preparing === pending) invalidateRecoveryDraft();
  } catch {
    // Without an acknowledgement Java keeps the live editor and its unsaved images.
    if (preparing === pending) preparing = undefined;
  }
}

export interface InitialDraft {
  text: string;
  attachments?: unknown[];
}

/** A reload reuses the original HTML. Its fresh marker always supersedes the embedded token. */
export function recoveryDraftToken(): string | null {
  const key = draftCacheKey();
  if (!key) return null;
  try {
    const marker = window.sessionStorage.getItem(RELOAD_TOKEN_PREFIX + key);
    if (marker !== null) return marker || null;
  } catch {
    // A replacement browser can still use its injected token.
  }
  return window.__CCGUI_RECOVERY_DRAFT_TOKEN__ || null;
}

let retireSnapshot: (() => void) | undefined;
let deferredRestore: { ready: boolean } | undefined;

/** A slow Cache Storage read can outlive frontend_ready and the editor's first render. */
export function deferDraftRestore(): () => void {
  const pending = { ready: false };
  deferredRestore = pending;
  return () => {
    if (pending !== deferredRestore) return;
    deferredRestore = undefined;
    if (pending.ready) completeDraftRestore();
  };
}

/** Until frontend_ready, a failed startup may still need the same images in a new browser. */
export function completeDraftRestore(): void {
  if (deferredRestore) {
    deferredRestore.ready = true;
    return;
  }
  const key = draftCacheKey();
  const token = recoveryDraftToken();
  if (key && token) {
    try {
      window.sendToJava?.('recovery_draft_consumed:' + token);
    } catch {
      // Even if the bridge has closed, retire the local marker and cache entry.
    }
    delete window.__CCGUI_RECOVERY_DRAFT_TOKEN__;
    try {
      // Do not resurrect a consumed snapshot from the original HTML on reload.
      window.sessionStorage.setItem(RELOAD_TOKEN_PREFIX + key, '');
    } catch {
      // A consumed cache entry cannot be used again.
    }
  }
  retireSnapshot?.();
  retireSnapshot = undefined;
}

/** Bound read-only scans. A late result must not delete newer entries or hold the write queue. */
async function boundedRead<T>(read: () => Promise<T>, timeout = DRAFT_SCAN_TIMEOUT_MS): Promise<T | undefined> {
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

async function findRecovery(cache: Cache, prefix: string, pending: Promise<DraftSnapshot | null>) {
  const match = async (request: Request) => {
    const response = await cache.match(request);
    if (response) return { request, response };
  };
  const locator = await boundedRead(() => pending);
  if (locator) {
    const direct = await match(new Request(prefix + locator.savedAt));
    if (direct) return direct;
  }

  // A replacement may already have saved another edit. Use only this window's timestamp hints,
  // then require an exact ticket match before reading any attachment data.
  const candidates = await boundedRead(() => cache.matchAll(new Request(prefix), { ignoreSearch: true }));
  // An empty path also rules out older image-only tickets; no need for a global scan.
  if (locator === null && candidates?.length === 0) return;
  for (const candidate of candidates ?? []) {
    const time = Number(candidate.headers.get(RECOVERY_TIME_HEADER));
    if (!Number.isSafeInteger(time) || time <= 0 || time === locator?.savedAt) continue;
    const hinted = await match(new Request(prefix + time));
    if (hinted) return hinted;
  }

  // Older pages wrote separate timestamps and deleted the text entry for image-only drafts.
  const legacy = Promise.resolve().then(() => cache.keys())
    .then(keys => keys.find(entry => entry.url.startsWith(prefix))).catch(() => undefined);
  if (locator === undefined) {
    // Only race the two addresses. A late result cannot fetch or consume a second image.
    const first = await Promise.race([pending, legacy]);
    if (first && 'url' in first) return match(first);
    const late = await pending;
    if (late) {
      const direct = await match(new Request(prefix + late.savedAt));
      if (direct) return direct;
    }
  }
  const request = await legacy;
  return request && match(request);
}

async function readRecovery(cache: Cache, prefix: string, locator: Promise<DraftSnapshot | null>) {
  const handoff = await findRecovery(cache, prefix, locator);
  if (!handoff || expiredRecovery(handoff.request.url, Date.now())) return;
  const raw = await handoff.response.json();
  // Reading a large response can outlive its ticket. Check the payload against that exact URL.
  const now = Date.now();
  const snapshot = toSnapshot(raw, now);
  if (!snapshot || handoff.request.url !== prefix + snapshot.savedAt
    || expiredRecovery(handoff.request.url, now) || !Array.isArray(raw.attachments)) return;
  const retire = () => { void cache.delete(handoff.request).catch(() => {}); };
  return { snapshot, attachments: raw.attachments, retire };
}

export async function readInitialDraft(
  token = recoveryDraftToken(), canRestore = () => true, isLate = () => false,
): Promise<InitialDraft> {
  const key = draftCacheKey();
  if (!key) return { text: '' };
  if (!token) return { text: await readDraft() };

  // A remounted editor owns the incoming ticket. Its edits must not cancel the pending read.
  if (handedOff?.key === key && handedOff.token === token) handedOff = undefined;
  // A legacy lookup can finish after the editor opens. Keep it eligible until the ticket expires.
  let cached: DraftSnapshot | null = null;
  const recovery = await boundedRead(async () => {
    const cache = await caches.open(DRAFT_CACHE_NAME);
    const locator = readEntry(cache, new Request(draftUrl(key)), Date.now()).then(snapshot => {
      cached = snapshot ?? null;
      return cached;
    });
    const ticket = await readRecovery(cache, recoveryPrefix(key, token), locator).catch(() => undefined);
    // A stale, corrupt or removed ticket can finish before valid ordinary text.
    if (!ticket) await locator;
    return ticket;
  }, RECOVERY_MAX_AGE_MS);
  if (!canRestore() || draftCacheKey() !== key) return { text: '' };
  if (!recovery) return { text: newestText(readSessionSnapshot(key, Date.now()), cached) };
  const { snapshot, attachments, retire } = recovery;
  retireSnapshot = retire;
  if (!isLate()) {
    const current = readSessionSnapshot(key, Date.now());
    if (current && current.savedAt >= snapshot.savedAt && current.text !== snapshot.text) return { text: current.text };
    storeSessionSnapshot(key, snapshot);
  }
  return { text: snapshot.text, attachments };
}

function storeSessionSnapshot(key: string, snapshot: DraftSnapshot): void {
  try {
    window.sessionStorage.setItem(DRAFT_SESSION_PREFIX + key, JSON.stringify(snapshot));
  } catch {
    // sessionStorage can be denied or full; Cache Storage remains the primary copy.
  }
}

/** Quote chips use an in-memory registry; persist their Markdown before the document disappears. */
function snapshotOf(text: string): DraftSnapshot {
  return { text: expandQuoteTokens(text), savedAt: Date.now() };
}

/**
 * Synchronously records the draft for a reload of this browser. An empty text is kept as a
 * tombstone so an older Cache Storage entry cannot reappear after a fast reload.
 */
export function mirrorDraft(text: string): void {
  if (handedOff && handedOff.text !== text) {
    void writeDraft(text);
    return;
  }
  const key = draftCacheKey();
  if (key) storeSessionSnapshot(key, snapshotOf(text));
}

/** Mirrors the draft synchronously and queues the Cache Storage copy used after recreation. */
export function writeDraft(text: string): Promise<void> {
  const key = draftCacheKey();
  // A debounce or pagehide after capture must not replace the matching timestamp.
  const outgoing = preparing ?? handedOff;
  if (outgoing && outgoing.key === key && outgoing.text === text) return draftWrites;
  if (handedOff) invalidateRecoveryDraft();
  if (preparing) preparing.text = undefined;
  if (!key) return draftWrites;
  return persistDraft(key, snapshotOf(text), false);
}

function persistDraft(key: string, snapshot: DraftSnapshot, recovery: boolean): Promise<void> {
  storeSessionSnapshot(key, snapshot);
  const url = draftUrl(key);
  const write = draftWrites.then(async () => {
    const cache = await caches.open(DRAFT_CACHE_NAME);
    if (!snapshot.text && !recovery) {
      await cache.delete(url);
      return;
    }
    await cache.put(url, new Response(JSON.stringify(snapshot), {
      headers: { 'Content-Type': 'application/json' },
    }));
    const keys = await boundedRead(() => cache.keys());
    if (!keys) return;
    const regular = keys.filter(request => !request.url.includes('?recovery='));
    await Promise.all(regular.slice(0, -DRAFT_MAX_ENTRIES).map((request) => cache.delete(request)));
  });
  // A failed handoff must not close the live editor or prevent later ordinary saves.
  draftWrites = write.catch(() => {});
  return recovery ? write : draftWrites;
}

/**
 * The windows Java has open in one installation scope. Keys are `scope + project + window`, and a
 * window id is never reused, so a scoped draft of any other window can never be read again.
 */
export interface OpenDraftWindows {
  scope: string;
  open: string[];
  /** Older hosts do not include the time at which they started listing open windows. */
  capturedAt?: number;
}

/** Java's open-window list, or null if malformed; an empty scope would match every host's drafts. */
export function parseOpenDraftWindows(json: string): OpenDraftWindows | null {
  try {
    const value = JSON.parse(json) as Partial<OpenDraftWindows> | null;
    if (typeof value?.scope !== 'string' || !value.scope || !Array.isArray(value.open)) return null;
    const open = value.open.filter((key): key is string => typeof key === 'string');
    const { capturedAt } = value;
    if (capturedAt !== undefined && (!Number.isSafeInteger(capturedAt) || capturedAt <= 0)) return null;
    return { scope: value.scope, open, capturedAt };
  } catch {
    return null;
  }
}

/** Other hosts sharing this client's storage use other scopes and keep their drafts. */
function closedWindowMatcher(windows?: OpenDraftWindows): (url: string, savedAt: number) => boolean {
  const now = Date.now();
  // A remote host's clock may be ahead. In that case only prune by age and validity.
  if (!windows || (windows.capturedAt !== undefined && windows.capturedAt > now)) return () => false;
  const scopeUrl = draftUrl(windows.scope);
  const ownKey = draftCacheKey();
  const openUrls = new Set([...windows.open, ...(ownKey ? [ownKey] : [])].map(draftUrl));
  // With older hosts only a write after this call can be identified as new.
  const before = windows.capturedAt ?? now + 1;
  return (url, savedAt) => savedAt < before && url.startsWith(scopeUrl) && !openUrls.has(url);
}

/** Only confirmed corruption or expiry (null) authorizes deletion. A failed read proves neither. */
async function readEntry(cache: Cache, request: Request | string, now: number): Promise<DraftSnapshot | null | undefined> {
  const response = await cache.match(request).catch(() => undefined);
  if (!response) return;
  try {
    return toSnapshot(await response.json(), now);
  } catch (error) {
    return error instanceof SyntaxError ? null : undefined;
  }
}

/**
 * Drops expired or unreadable drafts and, given Java's open windows, every draft of a closed window
 * in that scope, then keeps only the newest entries.
 */
export function pruneDrafts(windows?: OpenDraftWindows): Promise<void> {
  return queuePruning(windows);
}

function queuePruning(windows?: OpenDraftWindows, only?: Request): Promise<void> {
  const isClosedWindow = closedWindowMatcher(windows);
  draftWrites = draftWrites.then(async () => {
    // Recheck stale reads within the shared scan budget. Keep deletions ordered with writes.
    const deadline = performance.now() + DRAFT_SCAN_TIMEOUT_MS;
    const scan = <T>(read: () => Promise<T>) => boundedRead(read, deadline - performance.now());
    const cache = await scan(() => caches.open(DRAFT_CACHE_NAME));
    if (!cache) return;
    const keys = only ? [only] : await scan(() => cache.keys());
    if (!keys) return;
    // A ticket may have been created by another window while keys() was in flight.
    const now = Date.now();
    const live: Array<{ request: Request; savedAt: number }> = [];
    for (const request of keys) {
      if (performance.now() >= deadline) return;
      const [owner, recovery] = request.url.split('?recovery=');
      if (recovery) {
        const savedAt = Number(new URL(request.url).searchParams.get('at'));
        if (isClosedWindow(owner, savedAt) || expiredRecovery(request.url, now)) await cache.delete(request);
        continue;
      }
      const snapshot = await scan(() => readEntry(cache, request, now));
      if (snapshot === undefined) continue;
      if (snapshot && !isClosedWindow(owner, snapshot.savedAt)) live.push({ request, savedAt: snapshot.savedAt });
      else await cache.delete(request);
    }
    const overflow = [...live]
      .sort((left, right) => right.savedAt - left.savedAt)
      .slice(DRAFT_MAX_ENTRIES);
    await Promise.all(overflow.map(({ request }) => cache.delete(request)));
  }).catch(() => {});
  return draftWrites;
}

/** Bridge entry point: Java sends its open windows when a page is ready or a window closes. */
export function pruneClosedDrafts(json: string): void {
  const windows = parseOpenDraftWindows(json);
  if (windows) void pruneDrafts(windows);
}
