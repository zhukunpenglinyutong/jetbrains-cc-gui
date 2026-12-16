/**
 * ZCode environment resolution: zcode.cjs location, data directory, and
 * provider credentials sourced from the ZCode desktop client's own config.
 *
 * The zcode executable on PATH may launch the desktop app rather than run under
 * Node. Locate the bundled resources/glm/zcode.cjs, with ZCODE_CLI_PATH and
 * ZCODE_PATH as overrides.
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

/** Provider id used in session/setModel for the plugin-owned personal provider rules. */
export const PLUGIN_PERSONAL_PROVIDER_ID = 'ccgui-personal';

/** Read + parse a JSON file; null on any failure. */
function readJsonFile(path) {
  try {
    if (!existsSync(path)) return null;
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

function nonBlank(v) {
  return typeof v === 'string' && v.trim().length > 0;
}

function isFile(path) {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/**
 * ZCode data root. The desktop client can relocate its data via the
 * dataBaseDir field in ~/.zcode/v2/setting.json; default is ~/.zcode.
 */
export function resolveZcodeHome(baseHome = homedir()) {
  const envHome = process.env.ZCODE_HOME;
  if (nonBlank(envHome)) return envHome.trim();

  const defaultHome = join(baseHome, '.zcode');
  const setting = readJsonFile(join(defaultHome, 'v2', 'setting.json'));
  if (setting && nonBlank(setting.dataBaseDir)) {
    return resolve(setting.dataBaseDir.trim());
  }
  return defaultHome;
}

/**
 * Locate an existing app-server entry, using the same override order as Java.
 * Return an absolute path because the child process runs in the user's workspace.
 */
export function resolveZcodeCliPath(platform = process.platform, env = process.env, fileExists = isFile) {
  const candidates = [];
  for (const key of ['ZCODE_CLI_PATH', 'ZCODE_PATH']) {
    if (nonBlank(env[key])) candidates.push(env[key].trim());
  }
  if (platform === 'darwin') {
    candidates.push('/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs');
  } else if (platform === 'win32') {
    const local = env.LOCALAPPDATA;
    const pf = env['ProgramFiles'];
    const pf86 = env['ProgramFiles(x86)'];
    if (nonBlank(local)) candidates.push(join(local, 'Programs', 'ZCode', 'resources', 'glm', 'zcode.cjs'));
    if (nonBlank(pf)) candidates.push(join(pf, 'ZCode', 'resources', 'glm', 'zcode.cjs'));
    if (nonBlank(pf86)) candidates.push(join(pf86, 'ZCode', 'resources', 'glm', 'zcode.cjs'));
  } else {
    // Match Java CliStatusDetector: prefer the Linux package layout, retaining the legacy app subdirectory.
    candidates.push('/opt/ZCode/resources/glm/zcode.cjs');
    candidates.push('/opt/ZCode/app/resources/glm/zcode.cjs');
  }

  for (const candidate of candidates) {
    if (fileExists(candidate)) return resolve(candidate);
  }
  return null;
}

/** v2 config.json (provider registry + credentials). */
export function readZcodeConfig(zcodeHome = resolveZcodeHome()) {
  return readJsonFile(join(zcodeHome, 'v2', 'config.json'));
}

/** v2 setting.json (active channel selection). */
export function readZcodeSettings(zcodeHome = resolveZcodeHome()) {
  return readJsonFile(join(zcodeHome, 'v2', 'setting.json'));
}

/**
 * Resolve the provider entry the desktop client is currently billing against.
 *
 * setting.json pins the active family (providerFamilyDomain) and the selected
 * key inside that family (modelProviderFamilySelectedKeys[domain], shaped
 * "preset:<id>" / "coding-plan:<id>" / "team-plan:<id>"). Falls back to the
 * first enabled anthropic-kind provider with a usable key.
 */
export function resolveActiveProvider(config = readZcodeConfig(), settings = readZcodeSettings()) {
  const providers = config && typeof config.provider === 'object' ? config.provider : null;
  if (!providers) return null;

  const family = settings && nonBlank(settings.providerFamilyDomain)
    ? settings.providerFamilyDomain.trim()
    : null;
  const selectedKeys = settings && typeof settings.modelProviderFamilySelectedKeys === 'object'
    ? settings.modelProviderFamilySelectedKeys
    : {};

  const selectedRaw = family ? selectedKeys[family] : null;
  if (nonBlank(selectedRaw)) {
    // Selected keys carry a "<kind>:" prefix; the provider id follows it.
    const providerId = selectedRaw.includes(':')
      ? selectedRaw.slice(selectedRaw.indexOf(':') + 1)
      : selectedRaw;
    const entry = providers[providerId];
    if (entry && entry.enabled !== false) {
      return { providerId, ...normalizeProviderEntry(entry) };
    }
  }

  // Fallback: first enabled anthropic provider that can actually authenticate.
  for (const [providerId, entry] of Object.entries(providers)) {
    if (!entry || entry.enabled === false || entry.kind !== 'anthropic') continue;
    const normalized = normalizeProviderEntry(entry);
    if (nonBlank(normalized.apiKey)) {
      return { providerId, ...normalized };
    }
  }
  return null;
}

function normalizeProviderEntry(entry) {
  const options = entry && typeof entry.options === 'object' ? entry.options : {};
  const models = entry && typeof entry.models === 'object' ? entry.models : {};
  return {
    kind: entry?.kind || '',
    name: entry?.name || '',
    baseURL: nonBlank(options.baseURL) ? options.baseURL.trim() : '',
    apiKey: nonBlank(options.apiKey) ? options.apiKey.trim() : '',
    models,
  };
}

/**
 * Models exposed by one provider entry, shaped for the model picker.
 * Captcha-gated plan gateways (zcode-plan hosts) cannot be driven headlessly.
 */
export function providerModels(entry) {
  if (!entry || !entry.models) return [];
  const out = [];
  for (const [modelId, def] of Object.entries(entry.models)) {
    const modalities = def && typeof def.modalities === 'object' ? def.modalities : {};
    const inputs = Array.isArray(modalities.input) ? modalities.input : [];
    out.push({
      id: modelId,
      label: (def && nonBlank(def.name)) ? def.name : modelId,
      description: entry.name || '',
      contextWindow: def?.limit?.context ?? null,
      maxOutput: def?.limit?.output ?? null,
      supportsImages: inputs.includes('image'),
    });
  }
  return out;
}

/**
 * Client platform segment of the desktop client's builtin-config cache layout
 * (~/.zcode/v2/runtime/provider/<platform>/<appVersion>/endpoint-<hash>/...).
 * Mirrors resolveZCodeBuiltinClientPlatform in @zcode/provider-node.
 */
export function resolveZcodeBuiltinClientPlatform(platform = process.platform, arch = process.arch) {
  const os = platform === 'win32' ? 'windows' : platform;
  const cpu = arch === 'arm64' ? 'aarch64' : arch === 'x64' ? 'x86_64' : arch;
  return `${os}-${cpu}`;
}

function newestFile(paths, pathExists) {
  let best = null;
  let bestMtime = -1;
  for (const path of paths) {
    if (!pathExists(path)) continue;
    try {
      const mtime = statSync(path).mtimeMs;
      if (mtime > bestMtime) {
        bestMtime = mtime;
        best = path;
      }
    } catch {
      /* vanished between scan and stat — skip */
    }
  }
  return best;
}

/**
 * Locate a usable zcode-builtin.json for CLI 0.18.x, which requires the env pair
 * ZCODE_BUILTIN_PROVIDER_CONFIG_FILE + ZCODE_PERSONAL_PROVIDER_CONFIG_FILE at
 * startup (missing it makes the app-server die with "无法定位 CLI ZCode Built-in
 * Provider Config" and exit code=1). The desktop client materializes its copy under
 * ~/.zcode/v2/runtime/provider/<platform>/<appVersion>/endpoint-<hash>/; scan that
 * tree (newest mtime wins) and fall back to the desktop install's bundled copy.
 */
export function resolveZcodeBuiltinProviderConfigFile(
  platform = process.platform,
  env = process.env,
  home = homedir(),
  pathExists = existsSync,
) {
  const runtimeRoot = join(
    resolveZcodeHome(home),
    'v2',
    'runtime',
    'provider',
    resolveZcodeBuiltinClientPlatform(platform),
  );
  const cached = [];
  try {
    for (const appVersion of readdirSync(runtimeRoot)) {
      const versionDir = join(runtimeRoot, appVersion);
      let endpoints;
      try {
        endpoints = readdirSync(versionDir);
      } catch {
        // stray non-directory entries (e.g. macOS .DS_Store) — skip, don't lose the scan
        continue;
      }
      for (const endpoint of endpoints) {
        if (!endpoint.startsWith('endpoint-')) continue;
        const candidate = join(versionDir, endpoint, 'zcode-builtin.json');
        try {
          if (!statSync(candidate).isFile()) continue;
        } catch {
          continue;
        }
        cached.push(candidate);
      }
    }
  } catch {
    /* no desktop runtime cache on disk */
  }
  const fromCache = newestFile(cached, pathExists);
  if (fromCache) return resolve(fromCache);

  const bundled = [];
  const local = env.LOCALAPPDATA;
  const pf = env['ProgramFiles'];
  const pf86 = env['ProgramFiles(x86)'];
  if (nonBlank(local)) bundled.push(join(local, 'Programs', 'ZCode', 'resources', 'glm', 'provider', 'zcode-builtin.json'));
  if (nonBlank(pf)) bundled.push(join(pf, 'ZCode', 'resources', 'glm', 'provider', 'zcode-builtin.json'));
  if (nonBlank(pf86)) bundled.push(join(pf86, 'ZCode', 'resources', 'glm', 'provider', 'zcode-builtin.json'));
  if (platform === 'darwin') bundled.push('/Applications/ZCode.app/Contents/Resources/glm/provider/zcode-builtin.json');
  else if (platform !== 'win32') bundled.push('/opt/ZCode/resources/glm/provider/zcode-builtin.json');
  const found = bundled.find(pathExists);
  return found ? resolve(found) : null;
}

/** Map the desktop client's provider kind to the CLI's wire api type. */
function personalApiType(kind) {
  switch (kind) {
    case 'anthropic':
      return 'anthropic-messages';
    case 'openai':
      return 'openai-responses';
    default:
      return 'openai-chat-completions';
  }
}

/**
 * Zhipu-family endpoint check by hostname (exact or subdomain), so lookalike
 * URLs like https://api.quiz.ai are not classified as coding-plan keys.
 */
export function isZhipuHostname(baseURL) {
  try {
    const host = new URL(baseURL).hostname.toLowerCase();
    return host === 'bigmodel.cn' || host.endsWith('.bigmodel.cn')
      || host === 'z.ai' || host.endsWith('.z.ai');
  } catch {
    return false;
  }
}

/**
 * Write the plugin-owned personal provider rules consumed by the CLI's personal
 * config layer (same shape as the desktop client's provider_config.json). The rule
 * carries the inline API key so the app-server needs no OAuth credential decryption.
 * Returns the written file path, or null when no usable provider is configured.
 * For Zhipu-family providers, models from the builtin catalog are merged into
 * personalModelIds/modelOrder so catalog-only models (e.g. GLM-5.4) are servable.
 * The file contains a plaintext key: written 0600 into a 0700 directory.
 */
export function writeZcodePersonalProviderConfigFile(
  active,
  filePath,
  writeFile = writeFileSync,
  mkdir = mkdirSync,
  catalogModelIds = null,
) {
  if (!active || !nonBlank(active.baseURL) || !nonBlank(active.apiKey)) return null;
  const modelIds = Object.keys(active.models || {});
  if (modelIds.length === 0) return null;
  const isZhipu = isZhipuHostname(active.baseURL);
  const merged = [...modelIds];
  if (isZhipu) {
    for (const id of Array.isArray(catalogModelIds) ? catalogModelIds : readBuiltinCatalogModelIds()) {
      if (!merged.includes(id)) merged.push(id);
    }
  }
  const rules = {
    schemaVersion: 1,
    config: {
      providerOrder: [PLUGIN_PERSONAL_PROVIDER_ID],
      providerConfigRules: {
        providerRules: [
          {
            providerId: PLUGIN_PERSONAL_PROVIDER_ID,
            providerName: nonBlank(active.name) ? active.name : 'ZCode Personal (CC GUI)',
            config: {
              group: 'standard-personal',
              access: {
                type: isZhipu ? 'zhipu-coding-plan-api-key' : 'api-key',
                apiKey: active.apiKey,
              },
              api: { type: personalApiType(active.kind), baseUrl: active.baseURL },
              personalModelIds: merged,
              modelOrder: merged,
            },
          },
        ],
      },
      modelConfigRules: { providerModelRules: [], manualProviderModelRules: [] },
    },
  };
  // The caller owns a fresh private directory. Publish only the complete file.
  mkdir(join(filePath, '..'), { recursive: true, mode: 0o700 });
  const staged = filePath + '.tmp';
  writeFile(staged, JSON.stringify(rules, null, 2), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
  renameSync(staged, filePath);
  return resolve(filePath);
}

/**
 * Credential env for the app-server child process. When the active provider
 * authenticates via oauth (no inline apiKey), nothing is injected and the
 * app-server falls back to its own credential chain under ~/.zcode.
 */
export function buildZcodeCredentialEnv(active = resolveActiveProvider()) {
  if (!active || !nonBlank(active.apiKey) || !nonBlank(active.baseURL)) {
    return {};
  }
  const modelIds = Object.keys(active.models || {});
  return {
    ZCODE_BASE_URL: active.baseURL,
    ANTHROPIC_API_KEY: active.apiKey,
    ...(modelIds.length > 0 ? { ZCODE_MODEL: modelIds[0] } : {}),
  };
}

// Only directories created by this bridge may be deleted. Never derive a
// cleanup target from an inherited or caller-supplied environment variable.
const privateConfigDirs = new Set();
const interruptSignals = process.platform === 'win32' ? [] : ['SIGTERM', 'SIGINT'];

function removeAllPrivateConfigs() {
  for (const dir of privateConfigDirs) removePrivateConfig(dir);
}

function onBridgeInterrupt(signal) {
  // Leave other providers' interrupt policies intact. With no other handler,
  // preserve the default POSIX termination signal after synchronous cleanup.
  if (!interruptSignals.includes(signal) || process.listenerCount(signal) > 1) return;
  process.off(signal, onBridgeInterrupt);
  removeAllPrivateConfigs();
  process.kill(process.pid, signal);
}

function removePrivateConfig(dir) {
  if (!privateConfigDirs.has(dir)) return;
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 2 });
    privateConfigDirs.delete(dir);
    if (privateConfigDirs.size === 0) {
      process.off('exit', removeAllPrivateConfigs);
      for (const signal of interruptSignals) process.off(signal, onBridgeInterrupt);
    }
  } catch (err) {
    console.error(`[zcode] failed to remove private provider config: ${err.code}`);
  }
}

/** Prepare one app-server launch. The caller owns dispose() until the child exits. */
export function prepareZcodeEnv(active = resolveActiveProvider()) {
  // Older releases shared one plaintext key file. Clean it even after key removal.
  try {
    rmSync(join(homedir(), '.codemoss', 'zcode', 'personal-provider-config.json'), { force: true });
  } catch (err) {
    console.error(`[zcode] failed to remove legacy provider config: ${err.code}`);
  }

  const builtinFile = resolveZcodeBuiltinProviderConfigFile();
  let dir;
  let personalFile;
  if (builtinFile && nonBlank(active?.apiKey) && nonBlank(active?.baseURL) && Object.keys(active.models || {}).length) {
    try {
      dir = mkdtempSync(join(tmpdir(), 'ccgui-zcode-'));
      privateConfigDirs.add(dir);
      if (privateConfigDirs.size === 1) {
        process.once('exit', removeAllPrivateConfigs);
        // Run before once() listeners remove themselves, to detect competing handlers.
        for (const signal of interruptSignals) process.prependListener(signal, onBridgeInterrupt);
      }
      personalFile = writeZcodePersonalProviderConfigFile(active, join(dir, 'personal-provider-config.json'));
    } catch (err) {
      removePrivateConfig(dir);
      console.error(`[zcode] failed to write personal provider config: ${err.code}`);
    }
  }
  return {
    env: buildZcodeEnv(process.env, active, { builtinFile, personalFile }),
    dispose: () => removePrivateConfig(dir),
  };
}

/**
 * Full environment for `node zcode.cjs app-server`.
 *
 * CLI 0.18.x additionally requires the Built-in/Personal provider config file pair
 * (both at once, per resolveNodeProviderRuntimePaths — one alone throws); 0.16.x
 * ignores the variables, so they are only set when both files resolve.
 */
export function buildZcodeEnv(baseEnv = process.env, active = resolveActiveProvider(), paths = {}) {
  const { builtinFile, personalFile } = paths;
  return {
    ...baseEnv,
    ...buildZcodeCredentialEnv(active),
    ...(builtinFile && personalFile
      ? {
          ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: builtinFile,
          ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: personalFile,
        }
      : {}),
  };
}

/**
 * Read the CLI 0.18.x builtin catalog's enabled models for the individual
 * coding plan (the authoritative model directory newer desktop clients ship).
 * Returns ids like ['GLM-5.4', ...]; empty when the catalog is unavailable.
 */
export function readBuiltinCatalogModelIds(
  platform = process.platform,
  env = process.env,
  home = homedir(),
  pathExists = existsSync,
) {
  const filePath = resolveZcodeBuiltinProviderConfigFile(platform, env, home, pathExists);
  if (!filePath) return [];
  const catalog = readJsonFile(filePath);
  if (!catalog?.config) return [];
  const rules = catalog.config.providerConfigRules?.providerRules;
  if (!Array.isArray(rules)) return [];
  // The per-provider plan the desktop client bills against (bigmodel or zai).
  const providerRule = rules.find((rule) => rule?.config?.access?.type === 'zhipu-account'
    && rule?.config?.access?.mode === 'individual-coding-plan');
  const providerId = providerRule?.providerId;
  const ids = providerRule?.config?.builtinModelIds;
  if (!providerId || !Array.isArray(ids)) return [];
  // Drop models the catalog explicitly disables for this provider.
  const disabled = new Set(
    (catalog.config.modelConfigRules?.builtinProviderModelRules || [])
      .filter((entry) => entry?.providerId === providerId && entry?.config?.enabled === false)
      .map((entry) => entry?.modelId),
  );
  return ids.filter((id) => nonBlank(id) && !disabled.has(id));
}

/**
 * Build the full runtimeModel carrier for session/setModel + session/send.
 *
 * The app-server's own provider registry only knows the env-injected
 * credentials (exposed as provider "anthropic"); desktop-client channels like
 * "builtin:bigmodel-coding-plan" are unknown to it until a request carries the
 * complete provider definition. Omitting limit/modalities from the model defs
 * zeroes the context window server-side (breaks autocompact), so every model
 * of the provider is embedded in full.
 */
export function buildRuntimeModel(modelId, active = resolveActiveProvider()) {
  if (!active || !nonBlank(modelId)) return null;
  const models = Object.entries(active.models || {}).map(([id, def]) => ({
    modelId: id,
    label: (def && nonBlank(def.name)) ? def.name : id,
    contextWindow: def?.limit?.context ?? undefined,
    maxOutputTokens: def?.limit?.output ?? undefined,
    supportsImages: Array.isArray(def?.modalities?.input)
      ? def.modalities.input.includes('image')
      : undefined,
  }));
  if (models.length === 0) return null;
  return {
    revision: '0',
    generatedAt: Date.now(),
    model: { providerId: active.providerId, modelId },
    provider: {
      providerId: active.providerId,
      kind: 'anthropic',
      label: active.name || active.providerId,
      source: active.providerId.startsWith('builtin:') ? 'builtin' : 'custom',
      baseURL: active.baseURL || undefined,
      ...(active.apiKey ? { apiKey: { source: 'inline', value: active.apiKey } } : {}),
      models,
    },
  };
}
