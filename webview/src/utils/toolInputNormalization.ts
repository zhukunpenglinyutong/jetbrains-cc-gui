import type { ToolInput } from '../types';
import { normalizeToolName } from './toolConstants';
import { normalizeTodoStatus } from './todoShared';
import type { RawTodoItem } from './todoShared';

type ToolInputRecord = ToolInput & Record<string, unknown>;
const PAIRED_EDIT_TOOL_NAMES = new Set(['edit_file', 'replace_file_content', 'multi_replace_file_content']);

/** Missing normalized arguments are pending enrichment, not an explicit empty edit. */
export function hasIncompleteEditPair(name: string | undefined, input: ToolInput | undefined): boolean {
  return PAIRED_EDIT_TOOL_NAMES.has(normalizeToolName(name ?? ''))
    && (typeof input?.old_string !== 'string' || typeof input?.new_string !== 'string');
}

function normalizePlanEntries(input: ToolInputRecord): ToolInput {
  const plan = Array.isArray(input.plan) ? input.plan : [];
  return {
    ...input,
    plan: plan
      .map((item) => {
        if (!item || typeof item !== 'object') return null;
        const candidate = item as RawTodoItem;
        const content =
          (typeof candidate.content === 'string' && candidate.content.trim()) ? candidate.content.trim() :
          (typeof candidate.step === 'string' && candidate.step.trim()) ? candidate.step.trim() :
          (typeof candidate.title === 'string' && candidate.title.trim()) ? candidate.title.trim() :
          (typeof candidate.text === 'string' && candidate.text.trim()) ? candidate.text.trim() :
          '';
        if (!content) return null;
        return {
          ...candidate,
          content,
          step: content,
          status: normalizeTodoStatus(candidate.status),
        };
      })
      .filter((item): item is NonNullable<typeof item> => item !== null),
  };
}

function extractPromptFromItems(items: unknown): string | undefined {
  if (!Array.isArray(items)) {
    return undefined;
  }

  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const candidate = item as Record<string, unknown>;
    if (candidate.type === 'text' && typeof candidate.text === 'string' && candidate.text.trim()) {
      return candidate.text;
    }
  }

  return undefined;
}

function normalizeSpawnAgentInput(input: ToolInputRecord): ToolInput {
  const prompt =
    (typeof input.prompt === 'string' && input.prompt.trim()) ? input.prompt :
    (typeof input.message === 'string' && input.message.trim()) ? input.message :
    extractPromptFromItems(input.items);

  const subagentType =
    (typeof input.subagent_type === 'string' && input.subagent_type.trim()) ? input.subagent_type :
    (typeof input.subagentType === 'string' && input.subagentType.trim()) ? input.subagentType :
    (typeof input.agent_type === 'string' && input.agent_type.trim()) ? input.agent_type :
    (typeof input.agentType === 'string' && input.agentType.trim()) ? input.agentType :
    'default';

  return {
    ...input,
    subagent_type: subagentType,
    prompt,
    description:
      (typeof input.description === 'string' && input.description.trim()) ? input.description :
      (typeof input.message === 'string' && input.message.trim()) ? input.message :
      (typeof prompt === 'string' ? prompt : undefined),
  };
}

/** First value among the candidate keys that is a string (an empty one still wins, as before). */
function firstString(input: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = input[key];
    if (typeof value === 'string') return value;
  }
  return undefined;
}

/**
 * agy (Antigravity CLI) reports its tool arguments in Go-style PascalCase and
 * keeps them that way in both the live stream and stored conversations, so the
 * aliases below let both use the shared cards and file ledger. Keep canonical
 * arguments ahead of aliases for providers that already use them.
 */
const FILE_PATH_KEYS = ['file_path', 'filePath', 'path', 'target_file', 'targetFile', 'Path', 'TargetFile', 'AbsolutePath'] as const;
// grep_search searches `SearchDirectory`, find_by_name `SearchPath`; both are
// directories in practice and share the list/read card's path slot.
const DIRECTORY_PATH_KEYS = ['file_path', 'filePath', 'path', 'directory', 'Path', 'DirectoryPath', 'SearchPath', 'SearchDirectory'] as const;
const OLD_STRING_KEYS = ['old_string', 'oldString', 'old_str'] as const;
const NEW_STRING_KEYS = ['new_string', 'newString', 'new_str'] as const;
const CHUNK_OLD_STRING_KEYS = [...OLD_STRING_KEYS, 'oldText', 'TargetContent', 'Target'] as const;
const CHUNK_NEW_STRING_KEYS = [...NEW_STRING_KEYS, 'newText', 'ReplacementContent', 'Replacement'] as const;
const COMMAND_KEYS = ['command', 'cmd', 'CommandLine'] as const;
const DESCRIPTION_KEYS = ['description', 'summary', 'title', 'toolSummary'] as const;
// grep_search/find_by_name state the pattern as `Query`/`Pattern`; search_web
// (web search) also uses `Query`.
const PATTERN_KEYS = ['pattern', 'search_term', 'query', 'regex', 'Query', 'Pattern'] as const;

/**
 * agy states chunks of a multi-place edit in two shapes: `replace_file_content`
 * uses `ReplacementChunks[]` and `edit_file` may carry `Edits[]` instead of the
 * single `Target`/`Replacement` pair. Both become the shared `edits[]` list.
 */
function chunksToEdits(record: ToolInputRecord): Record<string, unknown>[] | undefined {
  const chunks = Array.isArray(record.ReplacementChunks)
    ? record.ReplacementChunks
    : (Array.isArray(record.Edits) ? record.Edits : undefined);
  if (!chunks || chunks.length === 0) return undefined;
  const edits: Record<string, unknown>[] = [];
  for (const chunk of chunks) {
    if (!chunk || typeof chunk !== 'object') continue;
    const item = chunk as Record<string, unknown>;
    const oldString = firstString(item, CHUNK_OLD_STRING_KEYS);
    const newString = firstString(item, CHUNK_NEW_STRING_KEYS);
    if (oldString === undefined || newString === undefined) continue;
    edits.push({
      old_string: oldString,
      new_string: newString,
      replace_all: item.replace_all ?? item.replaceAll ?? item.AllowMultiple,
    });
  }
  return edits.length > 0 ? edits : undefined;
}

function normalizeCommandInput(input: ToolInputRecord): ToolInput {
  const command = firstString(input, COMMAND_KEYS);
  const description = firstString(input, DESCRIPTION_KEYS);
  const cwd = firstString(input, ['cwd', 'Cwd']);
  return {
    ...input,
    ...(command !== undefined ? { command } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(cwd !== undefined ? { cwd } : {}),
  };
}

function normalizeSearchInput(input: ToolInputRecord): ToolInput {
  const pattern = firstString(input, PATTERN_KEYS);
  const path = firstString(input, DIRECTORY_PATH_KEYS)
    ?? (Array.isArray(input.paths) ? input.paths.find((value): value is string => typeof value === 'string') : undefined);
  return {
    ...input,
    ...(pattern !== undefined ? { pattern } : {}),
    ...(path !== undefined ? { path } : {}),
  };
}

function presentValue(primary: unknown, fallback: unknown): unknown {
  if (primary !== undefined && primary !== null) return primary;
  if (fallback !== undefined && fallback !== null) return fallback;
  return undefined;
}

export function normalizeToolInput(name: string | undefined, input: ToolInput | undefined): ToolInput | undefined {
  if (!input) return input;

  const inputRecord = input as ToolInputRecord;
  const normalizedName = normalizeToolName(name ?? '');
  // Edit / Search Replace / StrReplace style tools
  if (
    normalizedName === 'edit_file'
    || normalizedName === 'replace_file_content'
    || normalizedName === 'multi_replace_file_content'
    || normalizedName === 'search_replace'
    || normalizedName === 'searchreplace'
    || normalizedName === 'str_replace'
    || normalizedName === 'strreplace'
    || normalizedName === 'replace_string'
  ) {
    const edits = Array.isArray(inputRecord.edits) ? inputRecord.edits : undefined;
    const chunks = edits ? undefined : chunksToEdits(inputRecord);
    const first = (edits ?? chunks)?.[0];
    const firstEdit = first && typeof first === 'object' ? first as Record<string, unknown> : {};
    const replaceAll = inputRecord.replace_all ?? inputRecord.replaceAll ?? inputRecord.AllowMultiple;
    const filePath = firstString(inputRecord, FILE_PATH_KEYS);
    const isAgyEdit = normalizedName === 'replace_file_content' || normalizedName === 'multi_replace_file_content'
      || (normalizedName === 'edit_file' && (typeof inputRecord.Path === 'string' || Array.isArray(inputRecord.Edits)));
    // Shared consumers can read the first pair; chunk-aware previews and the
    // ledger use the complete edits array.
    return {
      ...inputRecord,
      ...(chunks ? { edits: chunks } : {}),
      ...(typeof replaceAll === 'boolean' ? { replace_all: replaceAll } : {}),
      ...(filePath !== undefined ? { file_path: filePath } : {}),
      old_string:
        firstString(inputRecord, OLD_STRING_KEYS) ??
        firstString(firstEdit, [...OLD_STRING_KEYS, 'oldText']) ??
        firstString(inputRecord, ['Target', 'TargetContent', 'oldText']) ?? (isAgyEdit ? undefined : ''),
      new_string:
        firstString(inputRecord, NEW_STRING_KEYS) ??
        firstString(firstEdit, [...NEW_STRING_KEYS, 'newText']) ??
        firstString(inputRecord, ['content', 'Replacement', 'ReplacementContent', 'newText']) ?? (isAgyEdit ? undefined : ''),
    };
  }

  if (normalizedName === 'write_file' || normalizedName === 'write_to_file') {
    // `write_file` has both `Overwrite` and `Append`: each one means the file may
    // already exist, so the ledger needs to see either before it calls the write
    // an "add".
    const overwrite = inputRecord.overwrite ?? inputRecord.Overwrite;
    const append = inputRecord.append ?? inputRecord.Append;
    const filePath = firstString(inputRecord, FILE_PATH_KEYS);
    const newString = firstString(inputRecord, ['new_string', 'newString', 'content', 'Content', 'CodeContent']);
    return {
      ...inputRecord,
      ...(typeof overwrite === 'boolean' ? { overwrite } : {}),
      ...(typeof append === 'boolean' ? { append } : {}),
      ...(filePath !== undefined ? { file_path: filePath } : {}),
      ...(newString !== undefined ? { new_string: newString } : {}),
    };
  }

  if (normalizedName === 'read_file' || normalizedName === 'view_file') {
    const { StartLine, EndLine, ...readInput } = inputRecord;
    const filePath = firstString(inputRecord, FILE_PATH_KEYS);
    const endLine = presentValue(inputRecord.end_line, EndLine);
    const startLine = presentValue(inputRecord.start_line, StartLine) ?? (endLine !== undefined ? 1 : undefined);
    return {
      ...readInput,
      ...(filePath !== undefined ? { file_path: filePath } : {}),
      ...(startLine !== undefined ? { start_line: startLine } : {}),
      ...(endLine !== undefined ? { end_line: endLine } : {}),
    };
  }

  if (normalizedName === 'run_command') {
    return normalizeCommandInput(inputRecord);
  }

  if (normalizedName === 'read_url' || normalizedName === 'read_url_content') {
    const url = firstString(inputRecord, ['url', 'Url']);
    return url !== undefined ? { ...inputRecord, url } : inputRecord;
  }

  if (
    normalizedName === 'grep_search'
    || normalizedName === 'find_by_name'
    || normalizedName === 'list_dir'
    // A web search only has `Query`; normalizing it keeps the search card's
    // summary showing what was searched for.
    || normalizedName === 'search_web'
  ) {
    return normalizeSearchInput(inputRecord);
  }

  if (normalizedName === 'update_plan') {
    return normalizePlanEntries(inputRecord);
  }

  if (normalizedName === 'spawn_agent') {
    return normalizeSpawnAgentInput(inputRecord);
  }

  return inputRecord;
}
