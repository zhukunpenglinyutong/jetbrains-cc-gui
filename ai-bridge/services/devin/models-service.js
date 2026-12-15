/**
 * Devin model catalog for the model picker.
 *
 * The ACP `model` config option of a fresh session is the authoritative list of
 * values `session/set_config_option` accepts (a session is only persisted once
 * it receives a prompt, so probing one leaves nothing behind). Effort levels
 * per model come from `devin models list --format json` (variants of a family).
 */

import { spawn } from 'child_process';
import { homedir } from 'os';
import { commonCliBinDirs, enrichPathWithBinDirs, resolveCliSpawn, resolveDevinCliPath } from '../../utils/cli-path.js';
import { DevinAcpClient, initializeDevin } from './acp-client.js';
import {
  configOptionChoices,
  configOptionValue,
  effortsForModel,
  findConfigOption,
  fusionLeadModel,
  isFusionModel,
  offeredModelValue,
} from './devin-utils.js';

export const DEVIN_DEFAULT_MODEL_ID = 'auto';
const CATALOG_TIMEOUT_MS = 40_000;

function devinEnv() {
  const env = { ...process.env };
  enrichPathWithBinDirs(env, commonCliBinDirs(process.env.HOME || process.env.USERPROFILE || homedir()));
  return env;
}

/** `devin models list --format json` → families, or [] when unavailable. */
export function readModelFamilies({ bin = resolveDevinCliPath(), env = devinEnv(), cwd = homedir() } = {}) {
  return new Promise((resolve) => {
    let stdout = '';
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    let child;
    try {
      const invocation = resolveCliSpawn(bin, ['models', 'list', '--format', 'json'], {
        cwd,
        env,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      child = spawn(invocation.file, invocation.args, invocation.options);
    } catch {
      resolve([]);
      return;
    }
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* gone */ }
      finish([]);
    }, CATALOG_TIMEOUT_MS);
    child.on('error', () => finish([]));
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
    });
    child.on('close', () => {
      try {
        const start = stdout.indexOf('{');
        const parsed = start >= 0 ? JSON.parse(stdout.slice(start)) : null;
        finish(Array.isArray(parsed?.families) ? parsed.families : []);
      } catch {
        finish([]);
      }
    });
  });
}

function variantInfo(modelId, families) {
  for (const family of families) {
    const variant = Array.isArray(family?.variants)
      ? family.variants.find((item) => item?.model_uid === modelId)
      : null;
    if (variant) return { family, variant };
  }
  return null;
}

/** Model config option of a fresh ACP session: `{ option, configOptions }`. */
export async function readSessionModelOption({ cwd = homedir(), createClient } = {}) {
  const client = createClient
    ? createClient()
    : new DevinAcpClient({ bin: resolveDevinCliPath(), cwd, env: devinEnv() });
  try {
    client.start();
    await initializeDevin(client, { timeoutMs: CATALOG_TIMEOUT_MS });
    const session = await client.request('session/new', { cwd, mcpServers: [] }, { timeoutMs: CATALOG_TIMEOUT_MS });
    return { configOptions: Array.isArray(session?.configOptions) ? session.configOptions : [] };
  } finally {
    await client.close({ graceMs: 500 });
  }
}

/**
 * Build the channel payload from the session's config options and the family list.
 * Fusion pairings are left out: CC GUI only runs their lead model.
 * @returns {{ success: boolean, provider: 'devin', defaultModel: string, models: object[] }}
 */
export function buildModelCatalog(configOptions, families = []) {
  const modelOption = findConfigOption(configOptions, 'model');
  const configured = configOptionValue(modelOption);
  const current = isFusionModel(configured) ? offeredModelValue(modelOption, fusionLeadModel(configured)) : configured;
  const currentChoice = configOptionChoices(modelOption).find((choice) => choice.value === current);
  const models = [{
    id: DEVIN_DEFAULT_MODEL_ID,
    label: 'Devin Default',
    description: currentChoice
      ? `Use the model configured in Devin CLI (${currentChoice.name || current})`
      : 'Use the model configured in Devin CLI',
  }];
  const seen = new Set([DEVIN_DEFAULT_MODEL_ID]);
  for (const choice of configOptionChoices(modelOption)) {
    if (!choice.value || seen.has(choice.value) || isFusionModel(choice.value)) continue;
    seen.add(choice.value);
    const info = variantInfo(choice.value, families);
    const cost = info?.variant?.cost_summary || info?.variant?.cost_tier;
    const model = {
      id: choice.value,
      label: choice.name || choice.value,
      description: [choice.description, cost].filter(Boolean).join(' · ') || choice.value,
    };
    const efforts = effortsForModel(choice.value, families);
    if (efforts) model.supportedReasoningEfforts = efforts;
    models.push(model);
  }
  return {
    success: models.length > 1,
    provider: 'devin',
    defaultModel: DEVIN_DEFAULT_MODEL_ID,
    currentModel: current || undefined,
    models,
  };
}

/** channel-manager `devin listModels`: prints one JSON line. */
export async function listModels({ cwd } = {}) {
  const workCwd = cwd && cwd !== 'undefined' && cwd !== 'null' ? cwd : homedir();
  try {
    const [session, families] = await Promise.all([
      readSessionModelOption({ cwd: workCwd }),
      readModelFamilies({ cwd: workCwd }),
    ]);
    const catalog = buildModelCatalog(session.configOptions, families);
    if (!catalog.success) catalog.error = 'Devin returned no models';
    console.log(JSON.stringify(catalog));
  } catch (error) {
    console.log(JSON.stringify({
      success: false,
      provider: 'devin',
      error: error?.message || String(error),
      models: [{ id: DEVIN_DEFAULT_MODEL_ID, label: 'Devin Default', description: 'Use the model configured in Devin CLI' }],
    }));
  }
}
