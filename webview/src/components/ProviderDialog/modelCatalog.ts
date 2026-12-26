import { sendBridgeEvent } from '../../utils/bridge';

export const DEEPSEEK = 'https://api.deepseek.com/anthropic';
export const BAILIAN = 'https://dashscope.aliyuncs.com/apps/anthropic';

export function catalogBase(base: string) {
  if (typeof base !== 'string') return undefined;
  const normalized = base.trim().replace(/\/+$/, '');
  return normalized === DEEPSEEK || normalized === BAILIAN ? normalized : undefined;
}

interface Catalog { ids: string[]; complete: boolean }

export function loadCatalog(base: string, token: string, signal: AbortSignal): Promise<Catalog> {
  const requestId = crypto.randomUUID();
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      window.removeEventListener('claude-model-catalog', receive);
      signal.removeEventListener('abort', fail);
    };
    const fail = () => {
      cleanup();
      reject(new Error('Catalog unavailable'));
    };
    const receive = (event: Event) => {
      const result = (event as CustomEvent).detail;
      if (result?.requestId !== requestId) return;
      cleanup();
      if (!Array.isArray(result.ids) || !result.ids.length) return fail();
      resolve({ ids: result.ids, complete: result.complete === true });
    };
    window.addEventListener('claude-model-catalog', receive);
    signal.addEventListener('abort', fail);
    if (signal.aborted || !sendBridgeEvent('get_claude_model_catalog', JSON.stringify({ requestId, base, token }))) {
      fail();
    }
  });
}

export function withContext(id: string, previous: string) {
  return id + (previous.match(/\[1m\]$/i)?.[0] ?? '');
}

const family = /^deepseek-(?:v\d+(?:\.\d+)*-)?(flash|pro)$/i;

export function repairMappings(json: string, ids: string[]) {
  const config = JSON.parse(json);
  const env = config.env;
  let changed = false;
  for (const tier of ['FABLE', 'SONNET', 'OPUS', 'HAIKU']) {
    const key = `ANTHROPIC_DEFAULT_${tier}_MODEL`;
    const previous = env?.[key];
    if (typeof previous !== 'string') continue;
    const base = previous.replace(/\[1m\]$/i, '');
    const kind = family.exec(base)?.[1].toLowerCase();
    if (!kind || ids.includes(base)) continue;
    const candidates = ids.filter(id => family.exec(id)?.[1].toLowerCase() === kind);
    if (candidates.length === 1) {
      env[key] = withContext(candidates[0], previous);
      changed = true;
    }
  }
  return changed ? JSON.stringify(config, null, 2) : json;
}
