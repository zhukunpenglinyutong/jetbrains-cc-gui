export interface CodexProviderPreset {
  id: string;
  name: string;
  nameKey: string;
  configToml: string;
  authJson: string;
}

const tomlString = (value: string): string => JSON.stringify(value);

export function buildCodexProviderConfigToml(
  providerName: string,
  baseUrl: string,
  model: string,
  wireApi: 'responses' | 'chat' = 'responses',
  providerId = 'custom',
): string {
  return `model = ${tomlString(model)}
model_reasoning_effort = "high"
model_provider = ${tomlString(providerId)}

[model_providers.${providerId}]
base_url = ${tomlString(baseUrl)}
name = ${tomlString(providerName)}
requires_openai_auth = true
wire_api = ${tomlString(wireApi)}`;
}

export const DEFAULT_CODEX_AUTH_JSON = `{
  "OPENAI_API_KEY": ""
}`;

export const DEFAULT_CODEX_CONFIG_TOML = buildCodexProviderConfigToml(
  'crs',
  'https://api.example.com/v1',
  'gpt-5.1-codex',
  'responses',
  'crs',
);

export const OFFICIAL_CODEX_PROVIDER_NAME = 'OpenAI Official Direct';
export const OFFICIAL_CODEX_BASE_URL = 'https://api.openai.com/v1';
export const OFFICIAL_CODEX_CONFIG_TOML = buildCodexProviderConfigToml(
  'openai',
  OFFICIAL_CODEX_BASE_URL,
  'gpt-5.1-codex',
  'responses',
  'openai',
);

export const CODEX_PROVIDER_PRESETS: CodexProviderPreset[] = [
  {
    id: 'custom',
    name: '',
    nameKey: 'settings.provider.presets.custom',
    configToml: DEFAULT_CODEX_CONFIG_TOML,
    authJson: DEFAULT_CODEX_AUTH_JSON,
  },
  {
    id: 'zhipu',
    name: 'Zhipu GLM',
    nameKey: 'settings.provider.presets.zhipu',
    configToml: buildCodexProviderConfigToml('zhipu_glm', 'https://open.bigmodel.cn/api/coding/paas/v4', 'glm-5.2', 'chat'),
    authJson: DEFAULT_CODEX_AUTH_JSON,
  },
  {
    id: 'kimi',
    name: 'Kimi',
    nameKey: 'settings.provider.presets.kimi',
    configToml: buildCodexProviderConfigToml('kimi', 'https://api.moonshot.cn/v1', 'kimi-k3', 'chat'),
    authJson: DEFAULT_CODEX_AUTH_JSON,
  },
  {
    id: 'kimi-coding',
    name: 'Kimi Coding',
    nameKey: 'settings.provider.presets.kimiCoding',
    configToml: buildCodexProviderConfigToml('kimi_coding', 'https://api.kimi.com/coding/v1', 'kimi-k3', 'chat'),
    authJson: DEFAULT_CODEX_AUTH_JSON,
  },
  {
    id: 'deepseek',
    name: 'DeepSeek',
    nameKey: 'settings.provider.presets.deepseek',
    configToml: buildCodexProviderConfigToml('deepseek', 'https://api.deepseek.com', 'deepseek-v4-flash', 'chat'),
    authJson: DEFAULT_CODEX_AUTH_JSON,
  },
  {
    id: 'minimax',
    name: 'MiniMax',
    nameKey: 'settings.provider.presets.minimax',
    configToml: buildCodexProviderConfigToml('minimax', 'https://api.minimaxi.com/v1', 'MiniMax-M3'),
    authJson: DEFAULT_CODEX_AUTH_JSON,
  },
  {
    id: 'xiaomi',
    name: 'Xiaomi MiMo',
    nameKey: 'settings.provider.presets.xiaomi',
    configToml: buildCodexProviderConfigToml('xiaomi_mimo', 'https://api.xiaomimimo.com/v1', 'mimo-v2.5-pro'),
    authJson: DEFAULT_CODEX_AUTH_JSON,
  },
  {
    id: 'xiaomi-plan',
    name: 'Xiaomi MiMo Plan',
    nameKey: 'settings.provider.presets.xiaomiPlan',
    configToml: buildCodexProviderConfigToml('xiaomi_mimo_token_plan', 'https://token-plan-cn.xiaomimimo.com/v1', 'mimo-v2.5-pro'),
    authJson: DEFAULT_CODEX_AUTH_JSON,
  },
  {
    id: 'bailian',
    name: 'Bailian',
    nameKey: 'settings.provider.presets.bailian',
    configToml: buildCodexProviderConfigToml('bailian', 'https://dashscope.aliyuncs.com/compatible-mode/v1', 'qwen3-coder-plus'),
    authJson: DEFAULT_CODEX_AUTH_JSON,
  },
  {
    id: 'bailian-coding',
    name: 'Bailian Coding',
    nameKey: 'settings.provider.presets.bailianCoding',
    configToml: buildCodexProviderConfigToml('bailian_coding', 'https://coding.dashscope.aliyuncs.com/v1', 'qwen3-coder-plus'),
    authJson: DEFAULT_CODEX_AUTH_JSON,
  },
  {
    id: 'longcat',
    name: 'LongCat',
    nameKey: 'settings.provider.presets.longcat',
    configToml: buildCodexProviderConfigToml('longcat', 'https://api.longcat.chat/openai/v1', 'LongCat-2.0'),
    authJson: DEFAULT_CODEX_AUTH_JSON,
  },
  {
    id: 'opencode-go',
    name: 'OpenCode Go',
    nameKey: 'settings.provider.presets.opencodeGo',
    configToml: buildCodexProviderConfigToml('opencode_go', 'https://opencode.ai/zen/go/v1', 'glm-5.2', 'chat'),
    authJson: DEFAULT_CODEX_AUTH_JSON,
  },
  {
    id: 'openrouter',
    name: 'OpenRouter',
    nameKey: 'settings.provider.presets.openrouter',
    configToml: buildCodexProviderConfigToml('openrouter', 'https://openrouter.ai/api/v1', 'gpt-5.6-sol'),
    authJson: DEFAULT_CODEX_AUTH_JSON,
  },
];
