/**
 * Prompt Enhancement Service.
 * Routes enhancement requests to Claude or Codex based on prompt enhancer config.
 *
 * Supports context information:
 * - User selected code snippets
 * - Current open file information (path, content, language type)
 * - Cursor position and surrounding code
 * - Related file information
 */

import {
  loadClaudeSdk,
  isClaudeSdkAvailable,
  getCodexCliStatus,
} from '../utils/sdk-loader.js';
import {
  setupApiKey,
  buildCliEnv,
  buildWebviewControlledSettingsOverride,
  loadClaudeSettings,
  getCliUserAgent,
} from '../config/api-config.js';
import { resolveModelFromSettings, resolveSdkModelName } from '../utils/model-utils.js';
import { askNonStreamingText, buildAskThinkingFields, createWithThinkingFallback } from '../utils/ask-thinking.js';
import { getRealHomeDir, isMainEntryModule } from '../utils/path-utils.js';
import { getClaudeCliPathOverride, claudeCliSdkOptions } from '../utils/claude-cli-path.js';
import { ensureAnthropicSdk } from './claude/message-utils.js';
import { generateCodexText } from './codex/codex-text-service.js';
import { askCliProvider, isCliAskProvider } from './cli-ask.js';

let claudeSdk = null;

// stdout protocol markers (line-oriented; keep payloads JSON-encoded for deltas)
//   [CONTENT_DELTA] <json-string>  — progressive token chunk
//   [ENHANCED]<text>               — final success (newlines as {{NEWLINE}})
//   [ENHANCED_ERROR] {"error":"<msg>"}          — final failure

/** Mirrors chat AVAILABLE_PROVIDERS / webview AiFeatureProvider. */
const AI_FEATURE_PROVIDERS = ['claude', 'codex', 'grok', 'kimi', 'opencode', 'pi', 'omp', 'minimax'];
const CLI_ONLY_PROVIDERS = new Set(['grok', 'kimi', 'opencode', 'pi', 'omp', 'minimax']);

const DEFAULT_PROMPT_ENHANCER_CONFIG = {
  provider: null,
  effectiveProvider: 'claude',
  resolutionSource: 'auto',
  models: {
    // claude-sonnet-4-6/4-7 are retired - defaults must stay on live models (#1678, #1693).
    claude: 'claude-sonnet-5-5',
    codex: 'gpt-5.5',
    grok: 'grok',
    kimi: 'auto',
    opencode: 'opencode-default',
    pi: 'auto',
    omp: 'auto',
    minimax: 'auto',
  },
  availability: {
    claude: false,
    codex: false,
    grok: false,
    kimi: false,
    opencode: false,
    pi: false,
    omp: false,
    minimax: false,
  },
};

function isAiFeatureProvider(value) {
  return typeof value === 'string' && AI_FEATURE_PROVIDERS.includes(value);
}

async function ensureClaudeSdk() {
  if (!claudeSdk) {
    if (!isClaudeSdkAvailable()) {
      const error = new Error('Claude Code SDK not installed. Please install via Settings > Dependencies.');
      error.code = 'SDK_NOT_INSTALLED';
      throw error;
    }
    claudeSdk = await loadClaudeSdk();
  }
  return claudeSdk;
}

// Context length limits (in characters) to avoid exceeding model token limits
const MAX_SELECTED_CODE_LENGTH = 2000;
const MAX_CURSOR_CONTEXT_LENGTH = 1000;
const MAX_CURRENT_FILE_LENGTH = 3000;
const MAX_RELATED_FILES_LENGTH = 2000;
const MAX_SINGLE_RELATED_FILE_LENGTH = 500;

async function readStdin() {
  return new Promise((resolve, reject) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      data += chunk;
    });
    process.stdin.on('end', () => {
      resolve(data);
    });
    process.stdin.on('error', reject);
  });
}

function truncateText(text, maxLength, fromEnd = false) {
  if (!text || text.length <= maxLength) {
    return text;
  }

  if (fromEnd) {
    return '...\n' + text.slice(-maxLength);
  }
  return text.slice(0, maxLength) + '\n...';
}

function getLanguageFromPath(filePath) {
  if (!filePath) return 'text';

  const ext = filePath.split('.').pop()?.toLowerCase();
  const langMap = {
    'js': 'javascript',
    'jsx': 'javascript',
    'ts': 'typescript',
    'tsx': 'typescript',
    'py': 'python',
    'java': 'java',
    'kt': 'kotlin',
    'kts': 'kotlin',
    'go': 'go',
    'rs': 'rust',
    'rb': 'ruby',
    'php': 'php',
    'c': 'c',
    'cpp': 'cpp',
    'cc': 'cpp',
    'h': 'c',
    'hpp': 'cpp',
    'cs': 'csharp',
    'swift': 'swift',
    'scala': 'scala',
    'vue': 'vue',
    'html': 'html',
    'css': 'css',
    'scss': 'scss',
    'less': 'less',
    'json': 'json',
    'xml': 'xml',
    'yaml': 'yaml',
    'yml': 'yaml',
    'md': 'markdown',
    'sql': 'sql',
    'sh': 'bash',
    'bash': 'bash',
    'zsh': 'bash',
  };

  return langMap[ext] || 'text';
}

export function buildFullPrompt(originalPrompt, context) {
  let fullPrompt = `Please optimize the following prompt:\n\n${originalPrompt}`;

  if (!context) {
    return fullPrompt;
  }

  const contextParts = [];

  if (context.selectedCode && context.selectedCode.trim()) {
    const truncatedCode = truncateText(context.selectedCode, MAX_SELECTED_CODE_LENGTH);
    const language = context.currentFile?.language || getLanguageFromPath(context.currentFile?.path) || 'text';
    contextParts.push(`[User Selected Code]\n\`\`\`${language}\n${truncatedCode}\n\`\`\``);
    console.log(`[PromptEnhancer] Added selected code context, length: ${context.selectedCode.length}`);
  }

  if (!context.selectedCode && context.cursorContext && context.cursorContext.trim()) {
    const truncatedContext = truncateText(context.cursorContext, MAX_CURSOR_CONTEXT_LENGTH);
    const language = context.currentFile?.language || getLanguageFromPath(context.currentFile?.path) || 'text';
    const lineInfo = context.cursorPosition ? ` (line ${context.cursorPosition.line})` : '';
    contextParts.push(`[Code Around Cursor${lineInfo}]\n\`\`\`${language}\n${truncatedContext}\n\`\`\``);
    console.log(`[PromptEnhancer] Added cursor context, length: ${context.cursorContext.length}`);
  }

  if (context.currentFile) {
    const { path, language, content } = context.currentFile;
    let fileInfo = '';

    if (path) {
      const lang = language || getLanguageFromPath(path);
      fileInfo = `[Current File] ${path}\n[Language Type] ${lang}`;

      if (!context.selectedCode && !context.cursorContext && content && content.trim()) {
        const truncatedContent = truncateText(content, MAX_CURRENT_FILE_LENGTH);
        fileInfo += `\n[File Content Preview]\n\`\`\`${lang}\n${truncatedContent}\n\`\`\``;
        console.log(`[PromptEnhancer] Added file content preview, length: ${content.length}`);
      }

      contextParts.push(fileInfo);
      console.log(`[PromptEnhancer] Added current file info: ${path}`);
    }
  }

  if (context.relatedFiles && Array.isArray(context.relatedFiles) && context.relatedFiles.length > 0) {
    let totalLength = 0;
    const relatedFilesInfo = [];

    for (const file of context.relatedFiles) {
      if (totalLength >= MAX_RELATED_FILES_LENGTH) {
        console.log('[PromptEnhancer] Related files total length reached limit, skipping remaining files');
        break;
      }

      if (file.path) {
        let fileEntry = `- ${file.path}`;
        if (file.content && file.content.trim()) {
          const remainingLength = MAX_RELATED_FILES_LENGTH - totalLength;
          const maxLength = Math.min(MAX_SINGLE_RELATED_FILE_LENGTH, remainingLength);
          const truncatedContent = truncateText(file.content, maxLength);
          const lang = getLanguageFromPath(file.path);
          fileEntry += `\n\`\`\`${lang}\n${truncatedContent}\n\`\`\``;
          totalLength += truncatedContent.length;
        }
        relatedFilesInfo.push(fileEntry);
      }
    }

    if (relatedFilesInfo.length > 0) {
      contextParts.push(`[Related Files]\n${relatedFilesInfo.join('\n')}`);
      console.log(`[PromptEnhancer] Added ${relatedFilesInfo.length} related file(s)`);
    }
  }

  if (context.projectType) {
    contextParts.push(`[Project Type] ${context.projectType}`);
    console.log(`[PromptEnhancer] Added project type: ${context.projectType}`);
  }

  if (contextParts.length > 0) {
    fullPrompt += '\n\n---\nThe following is relevant context information, please refer to it when optimizing the prompt:\n\n'
      + contextParts.join('\n\n');
  }

  return fullPrompt;
}

function normalizePromptEnhancerConfig(config) {
  if (!config || typeof config !== 'object') {
    return structuredClone(DEFAULT_PROMPT_ENHANCER_CONFIG);
  }

  const models = { ...DEFAULT_PROMPT_ENHANCER_CONFIG.models };
  const availability = { ...DEFAULT_PROMPT_ENHANCER_CONFIG.availability };
  for (const provider of AI_FEATURE_PROVIDERS) {
    if (typeof config.models?.[provider] === 'string' && config.models[provider].trim()) {
      models[provider] = config.models[provider].trim();
    }
    if (config.availability && provider in config.availability) {
      availability[provider] = Boolean(config.availability[provider]);
    }
  }

  return {
    provider: isAiFeatureProvider(config.provider) ? config.provider : null,
    effectiveProvider: isAiFeatureProvider(config.effectiveProvider) ? config.effectiveProvider : null,
    resolutionSource: typeof config.resolutionSource === 'string' ? config.resolutionSource : 'auto',
    models,
    availability,
  };
}

/**
 * In auto mode, prefer the model currently selected in the chat input when the
 * resolved enhancer provider matches the chat provider. Manual mode keeps the
 * remembered per-provider enhancer model.
 *
 * @param {object} options
 * @param {string} options.provider - resolved effective provider
 * @param {string} options.configuredModel - models[provider] from settings
 * @param {string} [options.resolutionSource]
 * @param {string} [options.chatProvider]
 * @param {string} [options.chatModel]
 * @returns {string}
 */
export function resolveAutoChatModel({
  provider,
  configuredModel,
  resolutionSource,
  chatProvider,
  chatModel,
} = {}) {
  const isAuto = resolutionSource === 'auto';
  if (!isAuto || !provider) {
    return configuredModel;
  }
  const chatProv = typeof chatProvider === 'string' ? chatProvider.trim().toLowerCase() : '';
  const chatMod = typeof chatModel === 'string' ? chatModel.trim() : '';
  if (!chatProv || !chatMod) {
    return configuredModel;
  }
  if (chatProv !== String(provider).trim().toLowerCase()) {
    return configuredModel;
  }
  return chatMod;
}

export function resolvePromptEnhancerRuntimeConfig({
  promptEnhancerConfig,
  legacyModel,
  chatProvider,
  chatModel,
} = {}) {
  if (!promptEnhancerConfig) {
    return {
      provider: 'claude',
      model: legacyModel || DEFAULT_PROMPT_ENHANCER_CONFIG.models.claude,
      resolutionSource: 'legacy',
    };
  }

  const config = normalizePromptEnhancerConfig(promptEnhancerConfig);
  const claudeSdkInstalled = isClaudeSdkAvailable();
  const codexCliInstalled = getCodexCliStatus().status === 'resolved';

  // Prefer Java-resolved effectiveProvider (includes CLI providers when available).
  if (isAiFeatureProvider(config.effectiveProvider)) {
    const provider = config.effectiveProvider;
    const configuredModel = config.models[provider] || DEFAULT_PROMPT_ENHANCER_CONFIG.models[provider];
    return {
      provider,
      model: resolveAutoChatModel({
        provider,
        configuredModel,
        resolutionSource: config.resolutionSource,
        chatProvider,
        chatModel,
      }),
      resolutionSource: config.resolutionSource,
    };
  }

  if (config.provider === 'codex') {
    if (!codexCliInstalled) {
      throw new Error('Codex prompt enhancer is unavailable because the Codex CLI is not detected. Install it and re-check Provider Management > CLI.');
    }
    throw new Error('Codex prompt enhancer is unavailable because no active Codex provider is configured.');
  }

  if (config.provider === 'claude') {
    if (!claudeSdkInstalled) {
      throw new Error('Claude Code prompt enhancer is unavailable because the Claude Code SDK is not installed. Please install it in Settings > Dependencies.');
    }
    throw new Error('Claude Code prompt enhancer is unavailable because no active Claude Code provider is configured.');
  }

  if (config.provider && CLI_ONLY_PROVIDERS.has(config.provider)) {
    throw new Error(
      `${config.provider} prompt enhancer is unavailable because the CLI is not installed or not detected. Install it and re-check Settings → Provider Management → CLI.`
    );
  }

  if (!codexCliInstalled && !claudeSdkInstalled) {
    throw new Error('No available prompt enhancer provider is configured. Install the Claude Code SDK or the Codex CLI.');
  }

  throw new Error('No available prompt enhancer provider is configured. Please configure a provider in Settings → Prompt Enhancer.');
}

export function extractAppendedDelta(previousText, nextText) {
  const previous = typeof previousText === 'string' ? previousText : '';
  const next = typeof nextText === 'string' ? nextText : '';
  if (!next.trim()) return '';
  if (!previous) return next;
  if (next === previous) return '';
  if (!next.startsWith(previous)) return next;
  return next.slice(previous.length);
}

/**
 * Whether the Anthropic messages.stream "ask" path can be used.
 * Requires a concrete API key / auth token (not CLI login / helper / Bedrock).
 */
export function canUseAnthropicAskPath(config) {
  if (!config || !config.apiKey) return false;
  return config.authType === 'api_key' || config.authType === 'auth_token';
}

/**
 * Cap output tokens based on input size so long requirements are not truncated
 * while short prompts stay cheap.
 */
export function computeMaxTokens(promptLength) {
  const len = typeof promptLength === 'number' && Number.isFinite(promptLength) && promptLength > 0
    ? promptLength
    : 0;
  return Math.min(8192, Math.max(2048, Math.ceil(len * 2)));
}

/**
 * Emit a progressive content delta marker for the Java process runner.
 * Uses stdout.write so markers stay line-atomic and unbuffered relative to logs.
 */
export function emitContentDelta(text) {
  if (typeof text !== 'string' || !text) return;
  process.stdout.write(`[CONTENT_DELTA] ${JSON.stringify(text)}\n`);
}

/**
 * Build the messages.stream() request for the Claude ask path.
 * Thinking is turned off where the model allows it, so reasoning models (e.g.
 * DeepSeek via relay) do not spend the token budget on `thinking` blocks and
 * leave the text empty (#1693). Models that reject `disabled` get the form they
 * accept (#1949), see ask-thinking.js.
 * Exposed for tests.
 */
export function buildEnhanceAskRequest(modelId, fullPrompt, systemPrompt, maxTokens) {
  const request = {
    model: modelId,
    ...buildAskThinkingFields(modelId, maxTokens),
    messages: [{ role: 'user', content: fullPrompt }],
  };
  if (systemPrompt && String(systemPrompt).trim()) {
    request.system = String(systemPrompt).trim();
  }
  return request;
}

/**
 * Stream one enhancement ask, falling back to a non-streaming call when the
 * stream carries no text (same relay quirk as commit-message.js, #1805).
 * Exposed for tests.
 * @returns {Promise<string>} the answer text, '' when both paths were empty
 */
export async function runEnhanceAsk(client, request) {
  const onRetry = (err) =>
    console.log(`[PromptEnhancer] ${request.model} rejected the thinking setting, retrying without it: ${String(err.message).slice(0, 200)}`);
  console.log('[PromptEnhancer] Streaming via Anthropic SDK messages.create({stream: true})...');

  let streamedText = '';
  // Not messages.stream(): its message accumulator assumes the official SSE shape and
  // throws "Cannot read properties of undefined (reading 'push')" when an upstream omits
  // `content` from message_start (observed on OpenCode Go behind a local proxy). Iterating
  // the raw events only needs the deltas we care about, and ignores thinking blocks.
  const stream = await createWithThinkingFallback(
    (req) => client.messages.create({ ...req, stream: true }),
    request,
    { onRetry },
  );

  for await (const event of stream) {
    if (event.type === 'content_block_delta' && event.delta && event.delta.type === 'text_delta' && event.delta.text) {
      emitContentDelta(event.delta.text);
      streamedText += event.delta.text;
    }
  }

  console.log(`[PromptEnhancer] Claude ask response length: ${streamedText.length}`);
  if (streamedText.trim()) {
    return streamedText;
  }

  console.log('[PromptEnhancer] Empty stream, retrying with non-streaming messages.create()...');
  return askNonStreamingText(
    () => createWithThinkingFallback((req) => client.messages.create(req), request, { onRetry }),
    { onAttempt: (attempt, length) => console.log(`[PromptEnhancer] Non-streaming attempt ${attempt} text length: ${length}`) },
  );
}

/**
 * Fast Claude path: Anthropic SDK messages.stream (no Agent SDK cold start).
 * Native SSE token streaming via .on('text').
 */
async function enhancePromptWithClaudeAsk(originalPrompt, systemPrompt, model, context) {
  const anthropicModule = await ensureAnthropicSdk();
  const Anthropic = anthropicModule.default || anthropicModule.Anthropic || anthropicModule;

  const config = setupApiKey();
  if (!canUseAnthropicAskPath(config)) {
    throw new Error('Anthropic ask path unavailable for current auth');
  }

  const settings = loadClaudeSettings();
  const modelId = resolveModelFromSettings(model, settings && settings.env);
  const fullPrompt = buildFullPrompt(originalPrompt, context);
  const maxTokens = computeMaxTokens(fullPrompt.length);

  console.log(`[PromptEnhancer] Claude ask path model: ${model} -> ${modelId}`);
  console.log(`[PromptEnhancer] Base URL: ${config.baseUrl || 'https://api.anthropic.com'}`);
  console.log(`[PromptEnhancer] Auth type: ${config.authType}`);
  console.log(`[PromptEnhancer] Full prompt length: ${fullPrompt.length}, max_tokens: ${maxTokens}`);

  const clientOpts = {
    baseURL: config.baseUrl || undefined,
    // Some relays (e.g. OpenCode Go reached through a local proxy) route requests by
    // session and answer 400 MissingSessionID without a session header. This call has no
    // real session to forward, and the value only has to be non-empty to satisfy them.
    defaultHeaders: {
      'x-app': 'cli',
      'User-Agent': getCliUserAgent(),
      'x-opencode-session': 'ccgui-prompt-enhancer',
    },
  };
  if (config.authType === 'auth_token') {
    clientOpts.authToken = config.apiKey;
    clientOpts.apiKey = null;
  } else {
    clientOpts.apiKey = config.apiKey;
  }
  const client = new Anthropic(clientOpts);

  const text = await runEnhanceAsk(client, buildEnhanceAskRequest(modelId, fullPrompt, systemPrompt, maxTokens));
  if (text.trim()) {
    return text.trim();
  }
  throw new Error('Claude enhancement response is empty');
}

/**
 * Fallback Claude path: Agent SDK (CLI login / apiKeyHelper / Bedrock).
 * Emits CONTENT_DELTA from stream_event text deltas when available.
 */
async function enhancePromptWithClaudeAgent(originalPrompt, systemPrompt, model, context) {
  const sdk = await ensureClaudeSdk();
  const { query } = sdk;

  const config = setupApiKey();
  console.log(`[PromptEnhancer] Auth type: ${config.authType}`);
  console.log(`[PromptEnhancer] Base URL: ${config.baseUrl || 'https://api.anthropic.com'}`);

  // Exact id, not the family alias - see resolveSdkModelName.
  const enhancerSettings = loadClaudeSettings();
  const sdkModelName = resolveSdkModelName(model, resolveModelFromSettings(model, enhancerSettings && enhancerSettings.env));
  console.log(`[PromptEnhancer] Claude Agent model mapping: ${model} -> ${sdkModelName}`);

  const workingDirectory = getRealHomeDir();
  const fullPrompt = buildFullPrompt(originalPrompt, context);
  console.log(`[PromptEnhancer] Full prompt length: ${fullPrompt.length}`);

  const claudeCliOverride = getClaudeCliPathOverride();
  const options = {
    cwd: workingDirectory,
    // Prompt enhancement only rewrites text — it must never execute tools. Use default
    // mode with a deny-all canUseTool, and do NOT load project/local settings (whose
    // permissions.allow could otherwise auto-approve a prompt-injected tool call).
    permissionMode: 'default',
    model: sdkModelName,
    maxTurns: 1,
    env: buildCliEnv(),
    // settingsEnv is deliberately omitted: this call runs maxTurns: 1 with a deny-all
    // canUseTool, so it never spawns a subagent and tier resolution cannot apply here.
    settings: buildWebviewControlledSettingsOverride(model),
    systemPrompt,
    settingSources: ['user'],
    canUseTool: async () => ({ behavior: 'deny', message: 'Prompt enhancement does not execute tools' }),
    includePartialMessages: true,
    ...claudeCliSdkOptions(claudeCliOverride),
  };

  console.log('[PromptEnhancer] Calling Claude Agent SDK...');

  const result = query({
    prompt: fullPrompt,
    options,
  });

  let responseText = '';
  let hasStreamDeltas = false;
  let messageCount = 0;

  for await (const msg of result) {
    messageCount += 1;
    console.log(`[PromptEnhancer] Claude message #${messageCount}, type: ${msg.type}`);

    if (msg.type === 'stream_event') {
      const event = msg.event;
      if (event?.type === 'content_block_delta' && event.delta?.type === 'text_delta' && event.delta.text) {
        hasStreamDeltas = true;
        emitContentDelta(event.delta.text);
        responseText += event.delta.text;
      }
      continue;
    }

    if (msg.type === 'assistant' && !hasStreamDeltas) {
      const content = msg.message?.content;
      let snapshot = '';
      if (Array.isArray(content)) {
        for (const block of content) {
          if (block.type === 'text' && block.text) {
            snapshot += block.text;
          }
        }
      } else if (typeof content === 'string') {
        snapshot = content;
      }
      if (!snapshot) continue;

      if (!responseText) {
        emitContentDelta(snapshot);
        responseText = snapshot;
      } else if (snapshot.startsWith(responseText)) {
        const delta = snapshot.slice(responseText.length);
        if (delta) {
          emitContentDelta(delta);
          responseText = snapshot;
        }
      }
    }
  }

  console.log(`[PromptEnhancer] Claude Agent response length: ${responseText.length}`);
  if (responseText.trim()) {
    return responseText.trim();
  }

  throw new Error('Claude enhancement response is empty');
}

async function enhancePromptWithClaude(originalPrompt, systemPrompt, model, context) {
  const config = setupApiKey();
  // Prefer the lightweight Anthropic messages.stream path when a real API key is present.
  // Do not fall back mid-stream: partial CONTENT_DELTA markers may already have been
  // flushed to Java, and a second path would corrupt the progressive UI.
  if (canUseAnthropicAskPath(config)) {
    console.log('[PromptEnhancer] Using Anthropic ask (messages.stream) path');
    return enhancePromptWithClaudeAsk(originalPrompt, systemPrompt, model, context);
  }
  console.log(`[PromptEnhancer] Using Agent SDK path (auth: ${config.authType || 'unknown'})`);
  return enhancePromptWithClaudeAgent(originalPrompt, systemPrompt, model, context);
}

async function enhancePromptWithCodex(originalPrompt, systemPrompt, model, context) {
  console.log(`[PromptEnhancer] Calling Codex app-server with model: ${model}`);
  return generateCodexText({
    prompt: buildFullPrompt(originalPrompt, context), model, onDelta: emitContentDelta,
    developerInstructions: [(systemPrompt || '').trim(), 'Output only the optimized prompt text with no explanation.']
      .filter(Boolean).join('\n\n'),
  });
}

/**
 * Headless CLI path (Grok / Kimi / OpenCode / PI).
 * Session-less ask — never emits chat markers; only CONTENT_DELTA via onDelta.
 */
async function enhancePromptWithCli(originalPrompt, systemPrompt, provider, model, context) {
  const systemPromptText = (systemPrompt || '').trim();
  const parts = [];
  if (systemPromptText) {
    parts.push(systemPromptText);
  }
  parts.push(buildFullPrompt(originalPrompt, context));
  parts.push('Remember: output only the optimized prompt text with no explanation. Do not run tools.');
  const fullPrompt = parts.join('\n\n');

  console.log(`[PromptEnhancer] CLI ask provider=${provider}, model=${model || '(default)'}, promptLen=${fullPrompt.length}`);

  return askCliProvider({
    provider,
    prompt: fullPrompt,
    model,
    cwd: getRealHomeDir(),
    onDelta: emitContentDelta,
  });
}

async function enhancePrompt(originalPrompt, systemPrompt, runtimeConfig, context) {
  if (runtimeConfig.provider === 'codex') {
    return enhancePromptWithCodex(originalPrompt, systemPrompt, runtimeConfig.model, context);
  }
  if (runtimeConfig.provider === 'claude') {
    return enhancePromptWithClaude(originalPrompt, systemPrompt, runtimeConfig.model, context);
  }
  if (isCliAskProvider(runtimeConfig.provider) || CLI_ONLY_PROVIDERS.has(runtimeConfig.provider)) {
    return enhancePromptWithCli(
      originalPrompt,
      systemPrompt,
      runtimeConfig.provider,
      runtimeConfig.model,
      context,
    );
  }
  return enhancePromptWithClaude(originalPrompt, systemPrompt, runtimeConfig.model, context);
}

export async function runPromptEnhancerRequest(data) {
  const {
    prompt,
    systemPrompt,
    legacyModel,
    context,
    promptEnhancerConfig,
    chatProvider,
    chatModel,
  } = data;

  if (!prompt) {
    return '';
  }

  const runtimeConfig = resolvePromptEnhancerRuntimeConfig({
    promptEnhancerConfig,
    legacyModel,
    chatProvider,
    chatModel,
  });
  console.log(`[PromptEnhancer] Resolved provider: ${runtimeConfig.provider}, model: ${runtimeConfig.model}, source: ${runtimeConfig.resolutionSource}`);

  return enhancePrompt(prompt, systemPrompt, runtimeConfig, context);
}

async function main() {
  try {
    const input = await readStdin();
    const data = JSON.parse(input);

    const { prompt, context } = data;

    if (!prompt) {
      process.stdout.write('[ENHANCED]\n', () => process.exit(0));
      return;
    }

    if (context) {
      console.log('[PromptEnhancer] Received context info:');
      if (context.selectedCode) {
        console.log(`  - Selected code: ${context.selectedCode.length} chars`);
      }
      if (context.currentFile) {
        console.log(`  - Current file: ${context.currentFile.path}`);
      }
      if (context.cursorPosition) {
        console.log(`  - Cursor position: line ${context.cursorPosition.line}`);
      }
      if (context.relatedFiles) {
        console.log(`  - Related files: ${context.relatedFiles.length}`);
      }
    } else {
      console.log('[PromptEnhancer] No context info received');
    }

    const enhancedPrompt = await runPromptEnhancerRequest(data);
    const encodedPrompt = enhancedPrompt.replace(/\r\n?|\n/g, '{{NEWLINE}}');
    process.stdout.write(`[ENHANCED]${encodedPrompt}\n`, () => process.exit(0));
  } catch (error) {
    const message = error && error.message ? error.message : String(error);
    const payload = { error: message };
    if (error?.name === 'AbortError') payload.cancelled = true;
    process.stdout.write(`[ENHANCED_ERROR] ${JSON.stringify(payload)}\n`, () => process.exit(1));
  }
}

if (isMainEntryModule(import.meta.url)) {
  main();
}
