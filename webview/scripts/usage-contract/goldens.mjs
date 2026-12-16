import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { goldensRoot } from './contract.mjs';

export const VOLATILE_PLACEHOLDERS = {
  token: '<token>',
  generated_at: '<timestamp>',
  created_at: '<timestamp>',
  as_of: '<timestamp>',
  next_allowed_at: '<timestamp>',
};

export const PRICE_DEPENDENT_PLACEHOLDERS = {
  pricing: '<pricing>',
  cost_source: '<cost-source>',
};

const COST_KEY = /_cost_usd$/;
const LOCAL_SYNC_KEPT_KEYS = new Set(['ok']);

export function goldensDir(packageSpec) {
  return path.join(goldensRoot, packageSpec.replace(/^tokentracker-cli@/, 'tokentracker-'));
}

function mask(value, placeholderFor) {
  if (Array.isArray(value)) return value.map((item) => mask(item, placeholderFor));
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, child]) => {
    const placeholder = child === null || child === undefined ? undefined : placeholderFor(key);
    return [key, placeholder ?? mask(child, placeholderFor)];
  }));
}

export function normalizeBody(requestPath, body) {
  if (requestPath.endsWith('/tokentracker-local-sync') && body && typeof body === 'object') {
    return Object.fromEntries(Object.entries(body).filter(([key]) => LOCAL_SYNC_KEPT_KEYS.has(key)));
  }
  return mask(body, (key) => VOLATILE_PLACEHOLDERS[key]);
}

export function comparableBody(requestPath, body) {
  return mask(normalizeBody(requestPath, body), (key) => (
    PRICE_DEPENDENT_PLACEHOLDERS[key] ?? (COST_KEY.test(key) ? '<usd>' : undefined)
  ));
}

export function requestKey({ method, path: requestPath, query, body }) {
  const params = new URLSearchParams(Object.entries(query ?? {}).sort(([a], [b]) => a.localeCompare(b)));
  return `${method} ${requestPath}?${params} ${body === undefined ? '' : JSON.stringify(body)}`;
}

export async function writeGoldens(dir, { meta, entries }) {
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'meta.json'), `${JSON.stringify(meta, null, 2)}\n`);
  for (const entry of entries) {
    await writeFile(path.join(dir, `${entry.id}.json`), `${JSON.stringify(entry, null, 2)}\n`);
  }
}

export async function readGoldens(dir) {
  const meta = JSON.parse(await readFile(path.join(dir, 'meta.json'), 'utf8'));
  const entries = new Map();
  for (const name of (await readdir(dir)).filter((n) => n.endsWith('.json') && n !== 'meta.json')) {
    const entry = JSON.parse(await readFile(path.join(dir, name), 'utf8'));
    entries.set(entry.id, entry);
  }
  return { meta, entries };
}

export function createGoldensBackend({ dir }) {
  let meta;
  const byRequest = new Map();
  return {
    name: 'goldens',
    async start() {
      const goldens = await readGoldens(dir);
      meta = goldens.meta;
      for (const entry of goldens.entries.values()) byRequest.set(requestKey(entry.request), entry);
    },
    projectKey(name) {
      const key = meta?.projects?.[name];
      if (!key) throw new Error(`no golden project key for ${name}`);
      return key;
    },
    async request(request) {
      const entry = byRequest.get(requestKey(request));
      if (!entry) return { status: 404, body: { error: `no golden for ${requestKey(request)}` } };
      return { status: entry.status, body: entry.body };
    },
    async stop() {},
  };
}
