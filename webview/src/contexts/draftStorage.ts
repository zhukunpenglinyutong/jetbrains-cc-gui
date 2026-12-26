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
export const FLUSH_RECOVERY_DRAFT = 'ccgui:flush-recovery-draft';
export const DRAFT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
export const DRAFT_MAX_ENTRIES = 32;

interface DraftSnapshot {
  text: string;
  savedAt: number;
}

let draftWrites: Promise<void> = Promise.resolve();
let preparingToken: string | undefined;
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

async function readCacheSnapshot(key: string, now: number): Promise<DraftSnapshot | null> {
  try {
    const cache = await caches.open(DRAFT_CACHE_NAME);
    const url = draftUrl(key);
    const response = await cache.match(url);
    if (!response) return null;
    const snapshot = toSnapshot(await response.json(), now);
    if (!snapshot) await cache.delete(url);
    return snapshot;
  } catch {
    // A denied or unavailable browser cache must not disable editing.
    return null;
  }
}

/** The reload copy alone, for when Cache Storage does not answer in time. */
export function readSessionDraft(): string {
  const key = draftCacheKey();
  return key ? readSessionSnapshot(key, Date.now())?.text ?? '' : '';
}

/** Resolves the newest unexpired draft for the current window; never rejects. */
export async function readDraft(): Promise<string> {
  const key = draftCacheKey();
  if (!key) return '';
  const now = Date.now();
  const session = readSessionSnapshot(key, now);
  const cached = await readCacheSnapshot(key, now);
  const newest = session && (!cached || session.savedAt >= cached.savedAt) ? session : cached;
  return newest?.text ?? '';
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
  if (preparingToken) {
    const token = preparingToken;
    preparingToken = undefined;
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
  preparingToken = token;
  const owner = getDraftIdentity();
  const current = () => preparingToken === token && key === draftCacheKey()
    && owner === getDraftIdentity() && !getSessionTransitionPending();
  try {
    // An edit or submission can overtake Cache.put. Retry once with the current draft.
    for (let attempt = 0; attempt < 2 && current(); attempt++) {
      const draft = capture();
      if (!draft || !current()) break;
      const { text, attachments } = draft;
      const snapshot = { ...snapshotOf(text), attachments };
      await writeDraft(text);
      if (!current()) break;
      const cache = await caches.open(DRAFT_CACHE_NAME);
      const url = recoveryPrefix(key, token) + snapshot.savedAt;
      await cache.put(url, new Response(JSON.stringify(snapshot)));
      const latest = current() ? capture() : null;
      if (!latest || !current() || text !== latest.text
        || attachments.length !== latest.attachments.length
        || attachments.some((item, i) => item.id !== latest.attachments[i].id)) {
        await cache.delete(url);
        if (!latest) break;
        continue;
      }
      if (reload) window.sessionStorage.setItem(RELOAD_TOKEN_PREFIX + key, token);
      preparingToken = undefined;
      handedOff = { key, token, text, url, cache };
      window.sendToJava?.('recovery_draft_ready:' + token);
      return;
    }
    if (preparingToken === token) invalidateRecoveryDraft();
  } catch {
    // Without an acknowledgement Java keeps the live editor and its unsaved images.
    if (preparingToken === token) preparingToken = undefined;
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

export async function readInitialDraft(
  token = recoveryDraftToken(), canRestore = () => true, isLate = () => false,
): Promise<InitialDraft> {
  const key = draftCacheKey();
  if (!key) return { text: '' };
  if (token) {
    try {
      const cache = await caches.open(DRAFT_CACHE_NAME);
      const prefix = recoveryPrefix(key, token);
      const request = (await cache.keys()).find(entry => entry.url.startsWith(prefix));
      if (!request) return { text: await readDraft() };
      const response = await cache.match(request);
      if (!response || expiredRecovery(request.url, Date.now())) return { text: await readDraft() };
      const raw = await response.json();
      const now = Date.now();
      const snapshot = toSnapshot(raw, now);
      if (!snapshot || !Array.isArray(raw.attachments)) return { text: await readDraft() };
      // The mounted editor owns any merge with edits made during a slow read.
      if (!canRestore() || draftCacheKey() !== key) return { text: '' };
      retireSnapshot = () => { void cache.delete(request).catch(() => {}); };
      if (isLate()) return { text: snapshot.text, attachments: raw.attachments };
      const current = readSessionSnapshot(key, now);
      if (current && current.savedAt >= snapshot.savedAt && current.text !== snapshot.text) return { text: current.text };
      storeSessionSnapshot(key, snapshot);
      return { text: snapshot.text, attachments: raw.attachments };
    } catch {
      // Fall through to the regular, per-window restore.
    }
  }
  return { text: await readDraft() };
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
  if (handedOff && handedOff.text !== text) invalidateRecoveryDraft();
  const key = draftCacheKey();
  if (!key) return draftWrites;
  const snapshot = snapshotOf(text);
  storeSessionSnapshot(key, snapshot);
  const url = draftUrl(key);
  draftWrites = draftWrites.then(async () => {
    const cache = await caches.open(DRAFT_CACHE_NAME);
    if (!snapshot.text) {
      await cache.delete(url);
      return;
    }
    await cache.put(url, new Response(JSON.stringify(snapshot), {
      headers: { 'Content-Type': 'application/json' },
    }));
    const keys = (await cache.keys()).filter(request => !request.url.includes('?recovery='));
    await Promise.all(keys.slice(0, -DRAFT_MAX_ENTRIES).map((request) => cache.delete(request)));
  }).catch(() => {});
  return draftWrites;
}

/**
 * The windows Java has open in one installation scope. Keys are `scope + project + window`, and a
 * window id is never reused, so a scoped draft of any other window can never be read again.
 */
export interface OpenDraftWindows {
  scope: string;
  open: string[];
}

/** Java's open-window list, or null if malformed; an empty scope would match every host's drafts. */
export function parseOpenDraftWindows(json: string): OpenDraftWindows | null {
  try {
    const value = JSON.parse(json) as Partial<OpenDraftWindows> | null;
    if (typeof value?.scope !== 'string' || !value.scope || !Array.isArray(value.open)) return null;
    const open = value.open.filter((key): key is string => typeof key === 'string');
    return { scope: value.scope, open };
  } catch {
    return null;
  }
}

/** Other hosts sharing this client's storage use other scopes and keep their drafts. */
function closedWindowMatcher(windows?: OpenDraftWindows): (url: string) => boolean {
  if (!windows) return () => false;
  const scopeUrl = draftUrl(windows.scope);
  const ownKey = draftCacheKey();
  const openUrls = new Set([...windows.open, ...(ownKey ? [ownKey] : [])].map(draftUrl));
  return (url) => url.startsWith(scopeUrl) && !openUrls.has(url);
}

async function readEntry(cache: Cache, request: Request, now: number): Promise<DraftSnapshot | null> {
  try {
    const response = await cache.match(request);
    return response ? toSnapshot(await response.json(), now) : null;
  } catch {
    return null;
  }
}

/**
 * Drops expired or unreadable drafts and, given Java's open windows, every draft of a closed window
 * in that scope, then keeps only the newest entries.
 */
export function pruneDrafts(windows?: OpenDraftWindows): Promise<void> {
  const isClosedWindow = closedWindowMatcher(windows);
  draftWrites = draftWrites.then(async () => {
    const cache = await caches.open(DRAFT_CACHE_NAME);
    const now = Date.now();
    const live: Array<{ request: Request; savedAt: number }> = [];
    for (const request of await cache.keys()) {
      const [owner, recovery] = request.url.split('?recovery=');
      if (recovery) {
        if (isClosedWindow(owner) || expiredRecovery(request.url, now)) await cache.delete(request);
        continue;
      }
      const snapshot = isClosedWindow(owner) ? null : await readEntry(cache, request, now);
      if (snapshot) live.push({ request, savedAt: snapshot.savedAt });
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
