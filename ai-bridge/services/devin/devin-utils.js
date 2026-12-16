/**
 * Pure helpers shared by the Devin live stream (message-service.js) and the
 * history replay (history-service.js): model / mode / effort resolution,
 * ACP tool call → Claude-shaped tool_use mapping, usage normalization.
 */

const MODEL_SENTINELS = new Set([
  '__config_default__',
  'auto',
  'default',
  '(default)',
  'config-default',
  'config_default',
  'devin-default',
]);

/** Plugin permission mode → Devin ACP session mode. */
const PERMISSION_MODE_TO_DEVIN = {
  default: 'accept-edits',
  acceptEdits: 'accept-edits',
  autoEdit: 'accept-edits',
  plan: 'plan',
  auto: 'smart',
  bypassPermissions: 'bypass',
  yolo: 'bypass',
};

export const DEVIN_EFFORT_LEVELS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const EFFORT_SUFFIX = new RegExp(`^(.*)-(${DEVIN_EFFORT_LEVELS.join('|')})$`);

/**
 * Fusion pairings (`fusion-<lead>-sidekick-<sidekick>`) hand work to a cheaper
 * sidekick model (SWE, GLM, ...). CC GUI never runs them: only the lead is used.
 */
export function isFusionModel(model) {
  return typeof model === 'string' && /^fusion-/i.test(model.trim());
}

/** Lead model of a Fusion pairing (`fusion-claude-opus-5-5-medium-sidekick-swe-2-high` → `claude-opus-5-5-medium`). */
export function fusionLeadModel(model) {
  const match = typeof model === 'string' ? model.trim().match(/^fusion-(.+?)-sidekick-/i) : null;
  return match ? match[1] : null;
}

/** `null` lets Devin keep its configured default model. */
export function resolveDevinModel(model) {
  if (model == null) return null;
  const trimmed = String(model).trim();
  if (!trimmed || MODEL_SENTINELS.has(trimmed.toLowerCase())) return null;
  return isFusionModel(trimmed) ? fusionLeadModel(trimmed) : trimmed;
}

export function isDevinMode(permissionMode) {
  return typeof permissionMode === 'string' && Object.hasOwn(PERMISSION_MODE_TO_DEVIN, permissionMode.trim());
}

export function resolveDevinMode(permissionMode) {
  const key = typeof permissionMode === 'string' ? permissionMode.trim() : '';
  return isDevinMode(key) ? PERMISSION_MODE_TO_DEVIN[key] : PERMISSION_MODE_TO_DEVIN.default;
}

export function resolveDevinEffort(reasoningEffort) {
  const normalized = typeof reasoningEffort === 'string' ? reasoningEffort.trim().toLowerCase() : '';
  return DEVIN_EFFORT_LEVELS.includes(normalized) ? normalized : null;
}

export function findConfigOption(configOptions, id) {
  if (!Array.isArray(configOptions)) return null;
  return configOptions.find((option) => option && option.id === id) || null;
}

/** Flattened `{ value, name, description, _meta }` choices of a select option (grouped or not). */
export function configOptionChoices(option) {
  const out = [];
  const visit = (items) => {
    if (!Array.isArray(items)) return;
    for (const item of items) {
      if (!item || typeof item !== 'object') continue;
      if (Array.isArray(item.options)) {
        visit(item.options);
      } else if (typeof item.value === 'string') {
        out.push(item);
      }
    }
  };
  visit(option?.options);
  return out;
}

export function configOptionValue(option) {
  const current = option?.currentValue;
  if (typeof current === 'string') return current;
  if (current && typeof current === 'object' && typeof current.value === 'string') return current.value;
  return null;
}

// ACP may encode the effective thought level in the model UID rather than
// returning the representative UID from the model picker.
export function confirmsModel(options, requested) {
  const current = configOptionValue(findConfigOption(options, 'model'));
  if (!requested) return !isFusionModel(current);
  if (current === requested) return true;
  const variant = current?.match(EFFORT_SUFFIX);
  if (!variant || variant[1] !== requested.match(EFFORT_SUFFIX)?.[1]) return false;
  const thought = findConfigOption(options, 'thought_level');
  return configOptionValue(thought) === variant[2]
    && configOptionChoices(thought).some(choice => choice.value === variant[2]);
}

/**
 * Non-Fusion value of the `model` option for `model`: the value itself, or the
 * offered variant of its family (a Fusion lead such as `claude-sonnet-5-5-high`
 * is offered as `claude-sonnet-5-5-medium`). `null` when neither is offered.
 */
export function offeredModelValue(option, model) {
  if (!model || isFusionModel(model)) return null;
  const values = configOptionChoices(option).map((choice) => choice.value).filter((value) => !isFusionModel(value));
  if (values.includes(model)) return model;
  const base = (model.match(EFFORT_SUFFIX) || [])[1];
  return (base && values.find((value) => (value.match(EFFORT_SUFFIX) || [])[1] === base)) || null;
}

/**
 * Effort levels a model offers, derived from `devin models list --format json`:
 * the variants of the family the model id belongs to, minus speed variants.
 *
 * @param {string} modelId ACP model value (e.g. `claude-opus-5-5-medium`)
 * @param {Array<{ variants?: Array<{ model_uid?: string }> }>} families
 * @returns {string[]|undefined}
 */
export function effortsForModel(modelId, families) {
  if (!modelId || !Array.isArray(families)) return undefined;
  const family = families.find((item) => Array.isArray(item?.variants)
    && item.variants.some((variant) => variant?.model_uid === modelId));
  if (!family) return undefined;
  const levels = new Set();
  const base = (modelId.match(EFFORT_SUFFIX) || [])[1];
  if (!base) return undefined;
  for (const variant of family.variants) {
    const uid = typeof variant?.model_uid === 'string' ? variant.model_uid : '';
    const match = uid.match(EFFORT_SUFFIX);
    if (match && match[1] === base) levels.add(match[2]);
  }
  const ordered = DEVIN_EFFORT_LEVELS.filter((level) => levels.has(level));
  return ordered.length > 1 ? ordered : undefined;
}

// ---------------------------------------------------------------------------
// Content helpers
// ---------------------------------------------------------------------------

/** Text of an ACP ContentBlock (or an array of them). */
export function contentBlockText(content) {
  if (content == null) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map(contentBlockText).join('');
  if (typeof content !== 'object') return '';
  if (content.type === 'text' && typeof content.text === 'string') return content.text;
  if (content.type === 'resource_link' && typeof content.uri === 'string') return content.name || content.uri;
  if (content.type === 'resource' && content.resource && typeof content.resource.text === 'string') {
    return content.resource.text;
  }
  return '';
}

/** Tool output text from ACP ToolCallContent items (`content` / `diff` / `terminal`). */
export function toolContentText(items) {
  if (!Array.isArray(items)) return '';
  const parts = [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    if (item.type === 'content') {
      const block = item.content;
      // The command preview Devin attaches to exec calls is not output.
      if (block?.type === 'resource' && block.resource?.uri === 'tool://preview') continue;
      const text = contentBlockText(block);
      if (text) parts.push(text);
    }
  }
  return parts.join('\n');
}

export function firstDiff(items) {
  if (!Array.isArray(items)) return null;
  return items.find((item) => item && item.type === 'diff' && typeof item.path === 'string') || null;
}

// ---------------------------------------------------------------------------
// Tool calls
// ---------------------------------------------------------------------------

function str(value) {
  return typeof value === 'string' && value ? value : undefined;
}

function pickDefined(object) {
  const out = {};
  for (const [key, value] of Object.entries(object)) {
    if (value !== undefined && value !== null && value !== '') out[key] = value;
  }
  return out;
}

/** Devin's own tool name for a call (`exec`, `read`, `edit`, ...). */
export function devinToolName(call) {
  const meta = call?._meta || {};
  return str(meta['cognition.ai/inferenceToolName']) || str(call?.toolName) || '';
}

const KIND_TO_TOOL = {
  execute: 'Bash',
  read: 'Read',
  edit: 'Edit',
  delete: 'Edit',
  move: 'Edit',
  search: 'Grep',
  fetch: 'WebFetch',
};

/**
 * Map an accumulated ACP tool call onto the Claude-shaped `{ name, input }`
 * the webview renders (Bash / Read / Edit / Write / Grep / Glob / ...).
 *
 * @param {object} call merged ToolCall + ToolCallUpdate fields
 *   (`toolCallId`, `title`, `kind`, `rawInput`, `content`, `locations`, `_meta`)
 * @returns {{ name: string, input: object }}
 */
export function mapDevinToolCall(call) {
  const raw = call?.rawInput && typeof call.rawInput === 'object' && !Array.isArray(call.rawInput)
    ? call.rawInput : {};
  const meta = call?._meta || {};
  const tool = devinToolName(call).toLowerCase();
  const title = str(call?.title);
  const location = Array.isArray(call?.locations) ? str(call.locations[0]?.path) : undefined;
  const diff = firstDiff(call?.content);
  const filePath = str(raw.file_path) || str(raw.path) || str(diff?.path) || location;

  switch (tool) {
    case 'apply_patch': {
      // ACP can send the whole multi-file patch as a string rather than an object.
      const patch = str(call.rawInput) || str(raw.patch) || str(raw.input);
      return { name: 'apply_patch', input: patch ? { patch } : { ...raw } };
    }
    case 'exec':
    case 'bash':
    case 'shell':
      return {
        name: 'Bash',
        input: pickDefined({
          command: str(raw.command) || str(meta['cognition.ai/editableCommand']) || title || '',
          description: title,
          cwd: str(raw.workdir),
        }),
      };
    case 'read':
      return { name: 'Read', input: pickDefined({ file_path: filePath, offset: raw.offset, limit: raw.limit }) };
    case 'write':
      return {
        name: 'Write',
        input: pickDefined({ file_path: filePath, content: typeof raw.content === 'string' ? raw.content : diff?.newText }),
      };
    case 'edit':
    case 'multi_edit': {
      if (Array.isArray(raw.edits)) {
        return { name: 'MultiEdit', input: pickDefined({ file_path: filePath, edits: raw.edits }) };
      }
      const oldString = typeof raw.old_string === 'string' ? raw.old_string : diff?.oldText;
      const newString = typeof raw.new_string === 'string' ? raw.new_string : diff?.newText;
      if (diff && (diff.oldText === null || diff.oldText === undefined) && typeof raw.old_string !== 'string') {
        return { name: 'Write', input: pickDefined({ file_path: filePath, content: newString }) };
      }
      return {
        name: 'Edit',
        input: pickDefined({
          file_path: filePath,
          old_string: oldString,
          new_string: newString,
          replace_all: raw.replace_all === true ? true : undefined,
        }),
      };
    }
    case 'notebook_edit':
      return { name: 'NotebookEdit', input: { ...raw } };
    case 'grep':
      return {
        name: 'Grep',
        input: pickDefined({
          pattern: str(raw.pattern) || '',
          path: str(raw.path),
          glob: str(raw.glob_pattern) || str(raw.glob),
          output_mode: str(raw.output_mode),
          '-i': raw.case_insensitive === true ? true : undefined,
        }),
      };
    case 'find_file_by_name':
    case 'glob':
      return { name: 'Glob', input: pickDefined({ pattern: str(raw.pattern) || '', path: str(raw.path) }) };
    case 'web_search':
      return { name: 'WebSearch', input: pickDefined({ query: str(raw.query) || title || '' }) };
    case 'webfetch':
    case 'web_fetch':
      return { name: 'WebFetch', input: pickDefined({ url: str(raw.url) || '' }) };
    case 'todo_write':
      return { name: 'TodoWrite', input: { todos: Array.isArray(raw.todos) ? raw.todos : [] } };
    case 'run_subagent':
      return {
        name: 'Task',
        input: pickDefined({
          description: str(raw.title) || title,
          prompt: str(raw.task) || str(raw.prompt),
          subagent_type: str(raw.profile) || 'default',
        }),
      };
    case 'exit_plan_mode':
      return { name: 'ExitPlanMode', input: pickDefined({ plan: str(raw.plan) || str(raw.summary) }) };
    case 'mcp_call_tool': {
      const server = str(raw.server_name);
      const toolName = str(raw.tool_name);
      if (server && toolName) {
        const args = raw.arguments && typeof raw.arguments === 'object' ? raw.arguments : {};
        return { name: `mcp__${server.replace(/\s+/g, '_')}__${toolName}`, input: { ...args } };
      }
      return { name: 'mcp_call_tool', input: { ...raw } };
    }
    default:
      break;
  }

  if (!tool) {
    const byKind = KIND_TO_TOOL[String(call?.kind || '').toLowerCase()];
    if (byKind === 'Bash') {
      return { name: 'Bash', input: pickDefined({ command: str(raw.command) || title || '', description: title }) };
    }
    if (byKind === 'Read' || byKind === 'Edit') {
      return mapDevinToolCall({ ...call, _meta: { ...meta, 'cognition.ai/inferenceToolName': byKind.toLowerCase() } });
    }
    if (byKind) return { name: byKind, input: { ...raw } };
  }
  const input = { ...raw };
  if (title && input.description === undefined) input.description = title;
  return { name: tool || title || 'tool', input };
}

/** File tools whose card needs the payload (content / diff) before it is shown. */
export function needsPayload({ name, input }) {
  if (name === 'apply_patch') return !input?.patch && !Array.isArray(input?.changes);
  if (name === 'Write') return typeof input?.content !== 'string';
  if (name === 'Edit') return typeof input?.new_string !== 'string';
  return false;
}

/** Keep the command card and project only file changes actually reported by ACP. */
export function completedCommandEdits(call) {
  if (call.status !== 'completed' || !firstDiff(call.content) || mapDevinToolCall(call).name !== 'Bash') return [];
  const edits = [];
  for (const item of call.content) {
    if (item?.type !== 'diff' || !str(item.path)?.trim()) continue;
    const { path, oldText, newText } = item;
    const id = `devin-diff-${call.toolCallId}-${edits.length}`;
    if (item._meta?.['cognition.ai/fileDeleted'] === true) {
      if (typeof oldText !== 'string') continue;
      edits.push({ id, name: 'file_change', input: { changes: [{ path, kind: 'delete', diff: oldText }] } });
    } else if (typeof newText === 'string' && oldText == null) {
      edits.push({ id, name: 'file_change', input: { changes: [{ path, kind: 'add', diff: newText }] } });
    } else if (typeof oldText === 'string' && typeof newText === 'string' && oldText !== newText) {
      // Only Write honors overwrite in the file ledger. An empty existing file is not a creation.
      edits.push(oldText === ''
        ? { id, name: 'Write', input: { file_path: path, old_string: '', content: newText, overwrite: true } }
        : { id, name: 'Edit', input: { file_path: path, old_string: oldText, new_string: newText } });
    }
  }
  return edits;
}

export function isTerminalStatus(status) {
  return status === 'completed' || status === 'failed';
}

/** Result text shown under a finished tool card. */
export function toolResultText(call) {
  const text = toolContentText(call?.content);
  if (text) return text;
  if (call?.rawOutput !== undefined && call.rawOutput !== null) {
    return typeof call.rawOutput === 'string' ? call.rawOutput : JSON.stringify(call.rawOutput);
  }
  const diff = firstDiff(call?.content);
  if (diff) return `Updated ${diff.path}`;
  return call?.status === 'failed' ? 'Failed' : 'Done';
}

/** Merge a ToolCall / ToolCallUpdate into the accumulated call record. */
export function mergeToolCall(previous, update) {
  const merged = { ...(previous || {}) };
  for (const key of ['toolCallId', 'toolName', 'title', 'kind', 'status', 'rawInput', 'rawOutput', 'locations']) {
    if (update[key] !== undefined && update[key] !== null) merged[key] = update[key];
  }
  if (Array.isArray(update.content) && update.content.length > 0) {
    // A final output-only snapshot can follow a multi-file diff.
    const diffs = firstDiff(update.content) ? [] : merged.content?.filter(item => item?.type === 'diff');
    merged.content = diffs?.length ? [...update.content, ...diffs] : update.content;
  }
  if (update._meta && typeof update._meta === 'object') {
    merged._meta = { ...(merged._meta || {}), ...update._meta };
  }
  return merged;
}

// ---------------------------------------------------------------------------
// Plan / usage
// ---------------------------------------------------------------------------

/** ACP `plan` entries → TodoWrite todos. */
export function planEntriesToTodos(entries) {
  if (!Array.isArray(entries)) return [];
  return entries
    .filter((entry) => entry && typeof entry.content === 'string' && entry.content.trim())
    .map((entry) => ({
      content: entry.content.trim(),
      activeForm: entry.content.trim(),
      status: entry.status === 'completed' || entry.status === 'in_progress' ? entry.status : 'pending',
    }));
}

function num(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/**
 * ACP `usage_update` → Claude-schema usage for one model step, or null.
 * Devin's input count includes cached tokens, Claude's does not.
 * Subagent steps are reported a second time with `subagent_context`; they are skipped.
 */
export function normalizeDevinUsage(update) {
  if (!update || typeof update !== 'object') return null;
  const meta = update._meta || {};
  if (meta['cognition.ai/subagent_context']) return null;
  const inputTotal = num(meta['cognition.ai/inputTokens']);
  const output = num(meta['cognition.ai/outputTokens']);
  const cacheRead = num(meta['cognition.ai/cachedReadTokens']);
  const cacheWrite = num(meta['cognition.ai/cachedWriteTokens']);
  if (!inputTotal && !output) return null;
  const usage = {
    input_tokens: Math.max(0, inputTotal - cacheRead - cacheWrite),
    output_tokens: output,
    cache_read_input_tokens: cacheRead,
    cache_creation_input_tokens: cacheWrite,
  };
  const size = num(update.size);
  if (size) usage.model_context_window = size;
  return usage;
}
