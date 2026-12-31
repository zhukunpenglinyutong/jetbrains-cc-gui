import { useEffect, useMemo, useRef, useState } from 'react';
import type { ClaudeMessage, ClaudeContentBlock, ClaudeContentOrResultBlock, ToolResultBlock } from '../types';
import type { FileChangeSummary } from '../types/fileChanges';
import type { SubagentHistoryResponse } from '../types/subagent';
import {
  FILE_MODIFY_TOOL_NAMES,
  AGENT_TOOL_NAMES,
  isToolName,
  normalizeToolName,
} from '../utils/toolConstants';
import { indexToolCalls } from '../utils/displayToolResults';
import { normalizeToolInput } from '../utils/toolInputNormalization';
import { readPatchFiles, readPatchOutcome } from '../utils/codexPatch';
import {
  isDryRun,
  isMcpToolCall,
  patchFileInProject,
  readPathInProject,
  unwrapMcpArguments,
} from '../utils/mcpFileToolInput';
import { collectPatchLedger } from '../utils/patchLedger';
import { PATCH_TOOL_NAMES } from '../utils/toolConstants';
import { getToolLineInfo, isAbsolutePath } from '../utils/toolPresentation';
import { extractResultText } from '../utils/subagentResult';
import {
  buildSessionFileLedger,
  diffLineStats,
  isWriteTool,
  ledgerEntriesToSummaries,
  sameLedgerOps,
  type LedgerOp,
} from '../utils/sessionFileLedger';
import {
  FILE_TOUCH_TTL_MS,
  getDistinctActorsForPath,
  loadFileTouchMap,
  recordFileTouches,
  subscribeFileTouches,
  type FileTouchMap,
} from '../utils/fileTouchRegistry';

/** Cache for per-snippet diff calculations (EditToolBlock / op metadata) */
const diffCache = new Map<string, { additions: number; deletions: number }>();
const DIFF_CACHE_MAX_SIZE = 100;

/** Clear module-level diff cache (for tests). */
export function clearDiffCache(): void {
  diffCache.clear();
}

function hashString(value: string): string {
  let hash = 5381;
  for (let i = 0; i < value.length; i += 1) {
    hash = ((hash << 5) + hash) ^ value.charCodeAt(i);
  }
  return (hash >>> 0).toString(36);
}

function getDiffCacheKey(oldString: string, newString: string): string {
  return `${oldString.length}:${newString.length}:${hashString(oldString)}:${hashString(newString)}`;
}

/**
 * Content fingerprint of a single edit operation, used to recognise an operation
 * the user has already acknowledged via Keep All (see useFileChangesManagement).
 *
 * Deliberately content-based rather than position-based: a session's transcript
 * is rebuilt from the backend on every reload and is not isomorphic to the
 * live-assembled array (the reloaded history can carry messages after the one
 * that was last at Keep All time), so no message index or message identity can
 * mark "everything up to here" reliably.
 *
 * Two byte-identical operations (an agent undoing a change and redoing it)
 * share this fingerprint, so the ledger numbers repeats in transcript order
 * (`<key>#1`, `<key>#2`, ...) before matching, and a redo made after Keep All
 * stays visible. Transcript order survives a reload even where positions do not.
 */
export function editOperationKey(op: {
  filePath: string;
  toolName: string;
  oldString: string;
  newString: string;
  replaceAll?: boolean;
}): string {
  const file = op.filePath ?? '';
  const tool = op.toolName ?? '';
  const oldString = op.oldString ?? '';
  const newString = op.newString ?? '';
  return [
    file.length, hashString(file),
    tool.length, hashString(tool),
    oldString.length, hashString(oldString),
    newString.length, hashString(newString),
    op.replaceAll ? '1' : '0',
  ].join(':');
}

/**
 * Entry stored next to the edit fingerprints when Keep All acknowledges a
 * finished subagent: its sidechain transcript loads lazily (only once its card
 * is expanded), so edits it made may not be in the ledger to fingerprint yet.
 */
export function acknowledgedAgentKey(toolUseId: string): string {
  return `agent:${toolUseId}`;
}

/**
 * Compute diff statistics (additions and deletions count).
 * Small snippets use LCS; large ones use multiset estimation.
 * Used for per-operation metadata; file-level StatusPanel stats use the session ledger.
 */
export function computeDiffStats(
  oldString: string,
  newString: string,
): { additions: number; deletions: number } {
  const cacheKey = getDiffCacheKey(oldString, newString);
  const cached = diffCache.get(cacheKey);
  if (cached) {
    return cached;
  }

  const result = diffLineStats(oldString, newString);

  if (diffCache.size >= DIFF_CACHE_MAX_SIZE) {
    const firstKey = diffCache.keys().next().value;
    if (firstKey) {
      diffCache.delete(firstKey);
    }
  }
  diffCache.set(cacheKey, result);
  return result;
}

function extractFilePath(input: Record<string, unknown>): string | null {
  const pathValue = input.path;
  const filePathValue = input.file_path;
  const targetFileValue = input.target_file;
  const targetFileValue2 = input.targetFile;
  const notebookPathValue = input.notebook_path;

  return (
    (typeof filePathValue === 'string' ? filePathValue : undefined)
    ?? (typeof input.filePath === 'string' ? input.filePath : undefined)
    ?? (typeof pathValue === 'string' ? pathValue : undefined)
    ?? (typeof targetFileValue === 'string' ? targetFileValue : undefined)
    ?? (typeof targetFileValue2 === 'string' ? targetFileValue2 : undefined)
    ?? (typeof notebookPathValue === 'string' ? notebookPathValue : undefined)
    ?? readPathInProject(input)
  );
}

interface StringPair {
  oldString: string;
  newString: string;
  replaceAll?: boolean;
  filePath?: string | null;
}

function pairFromRecord(record: Record<string, unknown>): StringPair {
  const oldString =
    (typeof record.old_string === 'string' ? record.old_string : undefined)
    ?? (typeof record.oldString === 'string' ? record.oldString : undefined)
    ?? (typeof record.old_str === 'string' ? record.old_str : undefined)
    ?? (typeof record.oldText === 'string' ? record.oldText : undefined)
    ?? '';
  const newString =
    (typeof record.new_string === 'string' ? record.new_string : undefined)
    ?? (typeof record.newString === 'string' ? record.newString : undefined)
    ?? (typeof record.new_str === 'string' ? record.new_str : undefined)
    ?? (typeof record.newText === 'string' ? record.newText : undefined)
    ?? (typeof record.content === 'string' ? record.content : undefined)
    ?? '';
  const replaceAll =
    typeof record.replace_all === 'boolean'
      ? record.replace_all
      : (typeof record.replaceAll === 'boolean' ? record.replaceAll : undefined);

  return {
    oldString,
    newString,
    replaceAll,
    filePath: extractFilePath(record),
  };
}

function extractEditPairs(input: Record<string, unknown>): StringPair[] {
  const edits = input.edits;
  if (Array.isArray(edits) && edits.length > 0) {
    const pairs: StringPair[] = [];
    for (const item of edits) {
      if (!item || typeof item !== 'object') continue;
      const pair = pairFromRecord(item as Record<string, unknown>);
      if (pair.oldString === '' && pair.newString === '') continue;
      pairs.push(pair);
    }
    if (pairs.length > 0) return pairs;
  }

  return [pairFromRecord(input)];
}

function isSuccessfulResult(result?: ToolResultBlock | null): boolean {
  return result !== undefined && result !== null && result.is_error !== true;
}

function isClaudeCreateReceipt(receipt: string | undefined, filePath: string): boolean {
  const prefix = `File created successfully at: ${filePath}`;
  if (!receipt?.startsWith(prefix)) return false;
  const suffix = receipt.slice(prefix.length);
  // Without the notice, trailing spaces can be part of a different POSIX filename.
  return suffix === '' || suffix === '\n' || suffix === '\r\n'
    || suffix.trimEnd() === ' (file state is current in your context — no need to Read it back)';
}

interface FileTouchBadges {
  sessionId: string;
  multiAgentPaths: Set<string>;
  outsidePaths: Set<string>;
}

function samePaths(left: Set<string>, right: Set<string>): boolean {
  return left.size === right.size && Array.from(left).every(path => right.has(path));
}

interface FileToolInput {
  sourceId: string;
  toolUseId?: string;
  toolName: string;
  rawName?: string;
  input: Record<string, unknown>;
  result: ToolResultBlock | null | undefined;
  agentId: string;
}

/**
 * Undo of an "add" deletes the file, so only a create that refuses an existing
 * path may claim one; an overwrite names none of the content it replaced.
 */
function collectCreatedFile(params: FileToolInput, input: Record<string, unknown>, out: LedgerOp[]): void {
  const { sourceId, toolUseId, agentId } = params;
  const filePath = extractFilePath(input);
  if (!filePath) return;
  const isNewFile = input.overwrite === undefined || input.overwrite === false;
  out.push({
    sourceId,
    toolUseId,
    agentId,
    filePath,
    toolName: 'write',
    oldString: '',
    newString: typeof input.text === 'string' ? input.text : '',
    fileChangeKind: isNewFile ? 'add' : 'update',
    ...(isNewFile ? {} : { oldStringKnown: false }),
  });
}

function collectPatchOps(params: FileToolInput, input: Record<string, unknown>, out: LedgerOp[]): void {
  const { sourceId, toolUseId, agentId } = params;
  for (const file of readPatchFiles(input)) {
    out.push(...collectPatchLedger(patchFileInProject(file, input.projectPath), { sourceId, toolUseId, agentId }));
  }
}

function collectEditOps(
  params: FileToolInput,
  input: Record<string, unknown>,
  keepEmptyWrite: boolean,
  out: LedgerOp[],
  isClaude = false,
): void {
  const { sourceId, toolUseId, toolName, rawName, agentId, result } = params;
  const normalized = normalizeToolInput(rawName ?? toolName, input) as Record<string, unknown>;
  const defaultPath = extractFilePath(normalized);
  const pairs = extractEditPairs(normalized);
  const lineInfo = getToolLineInfo(normalized, undefined, result);
  const isWrite = isWriteTool(toolName);
  const claudeWrite = isClaude && toolName === 'write';
  const writeReceipt = claudeWrite ? extractResultText(result) : undefined;
  const claudeEdit = isClaude && (toolName === 'edit' || toolName === 'multiedit' || toolName === 'multi_edit');
  const agyWritePath = toolName === 'write_file' ? input.Path
    : toolName === 'write_to_file' ? input.TargetFile : undefined;
  const agyWriteContent = toolName === 'write_file' ? input.Content : input.CodeContent;
  const isAgyWrite = typeof agyWritePath === 'string';
  const agyEdit = toolName === 'replace_file_content' || toolName === 'multi_replace_file_content'
    || (toolName === 'edit_file' && (typeof input.Path === 'string' || Array.isArray(input.Edits)));
  // Missing arguments are still awaiting enrichment; only an explicit empty
  // replacement proves a deletion. Do not fabricate a reversible edit.
  if (agyEdit && (!Array.isArray(normalized.edits) || normalized.edits.length === 0)
    && (typeof normalized.old_string !== 'string' || typeof normalized.new_string !== 'string')) return;
  const rawChunks = input.ReplacementChunks ?? input.Edits;
  const incompleteChunks = agyEdit && !Array.isArray(input.edits) && Array.isArray(rawChunks)
    && (!Array.isArray(normalized.edits) || normalized.edits.length !== rawChunks.length);
  // Only an explicit `false` (or no flag) proves a plain create; Undo deletes those.
  const flagSet = (value: unknown) => value !== undefined && value !== null && value !== false;
  const mayOverwrite = isWrite && (normalized.overwrite === true || normalized.append === true
    || (isAgyWrite && (flagSet(input.Overwrite) || flagSet(input.Append))));

  for (const pair of pairs) {
    const filePath = pair.filePath || defaultPath;
    if (!filePath) continue;
    // Undo deletes an added file, so require the original agy path and contents
    // to agree with the normalized values and the write to refuse existing files.
    const agyCreate = isAgyWrite && !mayOverwrite && filePath === agyWritePath
      && typeof agyWriteContent === 'string' && pair.newString === agyWriteContent;
    // `toolName === 'write_file'` covers calls whose path arrived through a
    // canonical alias instead of `Path`, so isAgyWrite alone is not enough.
    // Claude Write can overwrite an existing file, and Edit with empty old
    // text also succeeds on existing whitespace-only files. Only the explicit
    // Write creation receipt establishes that Undo may remove the file.
    const claudeCreate = claudeWrite && !mayOverwrite && isAbsolutePath(filePath)
      && !!toolUseId && result?.tool_use_id === toolUseId && pair.oldString === '' && typeof input.content === 'string'
      && input.content === pair.newString && filePath === defaultPath
      && isClaudeCreateReceipt(writeReceipt, filePath);
    const claudeWriteMayOverwrite = claudeWrite && !claudeCreate;
    const existingContentUnknown = mayOverwrite || ((claudeWriteMayOverwrite || claudeEdit) && pair.oldString === '')
      || (!agyCreate && (isAgyWrite || toolName === 'write_file'));
    if (!pair.oldString && !pair.newString && !keepEmptyWrite && !agyCreate && !claudeCreate
      && !(existingContentUnknown && (normalized.new_string === '' || input.content === ''))) continue;
    // AllowMultiple describes the forward edit only. Matching replacement text
    // might already have existed at other positions in the file.
    const cannotLocateOriginal = agyEdit && (pair.replaceAll === true || pair.oldString === '' || incompleteChunks);
    const fileChangeKind = agyCreate || claudeCreate ? 'add'
      : existingContentUnknown || agyEdit || claudeWriteMayOverwrite ? 'update' : undefined;

    out.push({
      sourceId,
      toolUseId,
      filePath,
      toolName,
      oldString: pair.oldString,
      newString: pair.newString,
      replaceAll: pair.replaceAll,
      agentId,
      lineStart: lineInfo.start,
      lineEnd: lineInfo.end,
      fileChangeKind,
      ...(existingContentUnknown || cannotLocateOriginal ? { oldStringKnown: false } : {}),
    });
  }
}

/**
 * An MCP edit is only reversible when the call fully states its effect; every
 * other one stays listed but makes undo refuse. The kind keeps Undo and diff
 * Reject on the same validated plan, and replaceAll stays unset because
 * reversing it would also rewrite matching text that was already in the file.
 */
function toMcpEditOp(op: LedgerOp, input: Record<string, unknown>): LedgerOp {
  const statesItsEffect = normalizeToolName(op.toolName) === 'replace_text_in_file'
    && input.caseSensitive !== false && op.oldString !== '';
  return {
    ...op,
    replaceAll: undefined,
    fileChangeKind: 'update',
    ...(statesItsEffect ? {} : { oldStringKnown: false }),
  };
}

/** MCP paths start at the project root, while undo resolves relative ones against the session directory. */
function refuseRelativeMcpUndo(op: LedgerOp): LedgerOp {
  const pathsAreAbsolute = isAbsolutePath(op.filePath) && (!op.moveFrom || isAbsolutePath(op.moveFrom));
  return pathsAreAbsolute ? op : { ...op, oldStringKnown: false };
}

function collectMcpOps(params: FileToolInput, out: LedgerOp[]): void {
  const { toolName, result } = params;
  // Flat and wrapped MCP arguments can contain a status field. Only the receipt proves success.
  if (!isSuccessfulResult(result)) return;
  const input = unwrapMcpArguments(params.input);
  const ops: LedgerOp[] = [];
  if (isToolName(toolName, PATCH_TOOL_NAMES)) {
    collectPatchOps(params, input, ops);
  } else if (toolName === 'create_new_file') {
    collectCreatedFile(params, input, ops);
  } else {
    const edits: LedgerOp[] = [];
    collectEditOps(params, input, isWriteTool(toolName), edits);
    ops.push(...edits.map(op => toMcpEditOp(op, input)));
  }
  out.push(...ops.map(refuseRelativeMcpUndo));
}

function collectLedgerOpsFromToolUse(params: FileToolInput, out: LedgerOp[], isClaude: boolean): void {
  const { toolName, rawName, input, result } = params;
  if (!isToolName(toolName, FILE_MODIFY_TOOL_NAMES) || isDryRun(input)) return;
  if (isMcpToolCall(rawName ?? toolName, input)) {
    collectMcpOps(params, out);
  } else if (isToolName(toolName, PATCH_TOOL_NAMES)) {
    const outcome = readPatchOutcome(input, result);
    if (!outcome.isCompleted || outcome.isError || outcome.isUnknown) return;
    collectPatchOps(params, input, out);
  } else if (isSuccessfulResult(result)) {
    collectEditOps(params, input, false, out, isClaude);
  }
}

function getRawContentBlocks(message: unknown): unknown[] {
  if (!message || typeof message !== 'object') return [];
  const record = message as Record<string, unknown>;
  const nested = record.message;
  if (nested && typeof nested === 'object') {
    const nestedContent = (nested as Record<string, unknown>).content;
    if (Array.isArray(nestedContent)) return nestedContent;
  }
  if (Array.isArray(record.content)) return record.content;
  return [];
}

function isAssistantLike(message: unknown): boolean {
  if (!message || typeof message !== 'object') return false;
  const record = message as Record<string, unknown>;
  if (record.type === 'assistant' || record.role === 'assistant') return true;
  const nested = record.message;
  if (nested && typeof nested === 'object') {
    const role = (nested as Record<string, unknown>).role;
    if (role === 'assistant') return true;
  }
  return false;
}

/** Consume every tool frame, including non-edits that can reuse the same ID. */
function collectFileTools(
  out: FileToolInput[],
  messages: ClaudeMessage[],
  sourceId: string,
  getBlocks: UseFileChangesParams['getContentBlocks'],
  fallback?: UseFileChangesParams['findToolResult'],
  subagentId?: string,
): void {
  const calls = indexToolCalls(messages);
  const counts = new Map<string, number>();
  const last = new Map<string, FileToolInput>();
  messages.forEach((message, index) => {
    if (message.type !== 'assistant') return;
    const blocks = getBlocks(message);
    const owners = subagentId ? null : resolveAgentIdForMainStreamBlocks(blocks);
    for (const block of blocks) {
      if (block?.type !== 'tool_use') continue;
      const id = typeof block.id === 'string' ? block.id : undefined;
      const slots = id ? calls.get(id) : undefined;
      const frame = id ? counts.get(id) ?? 0 : 0;
      if (id && slots && slots.length > 1) counts.set(id, frame + 1);
      const rawName = typeof block.name === 'string' ? block.name : '';
      const toolName = normalizeToolName(rawName);
      if (!isToolName(toolName, FILE_MODIFY_TOOL_NAMES) || !block.input || typeof block.input !== 'object') continue;
      const slot = slots?.[frame];
      const agentId = subagentId ?? (id && owners?.get(id)) ?? 'main';
      const input = block.input as Record<string, unknown>;
      const previous = id ? last.get(id) : undefined;
      // A replayed frame may correct attribution without a second receipt.
      // Only update the owner, never copy a receipt to a pending operation.
      if (previous && previous.agentId !== agentId && slot && !slot.result && slot.turn === slots?.[frame - 1]?.turn
        && previous.rawName === rawName && JSON.stringify(previous.input) === JSON.stringify(input)) {
        previous.agentId = agentId;
      }
      const entry: FileToolInput = {
        // Preserve the first key across appends and the original ID for undo.
        sourceId: slot?.ordinal ? JSON.stringify([sourceId, slot.ordinal]) : sourceId,
        toolUseId: id, toolName, rawName, input, agentId,
        result: slot?.result ?? (slots && slots.length > 1 ? null : fallback?.(id, index)),
      };
      if (id && slots && slots.length > 1) last.set(id, entry);
      out.push(entry);
    }
  });
}

function collectFromSubagentHistories(
  out: FileToolInput[],
  subagentHistories: Record<string, SubagentHistoryResponse>,
  acknowledged: Set<string> | undefined,
): void {
  for (const [key, history] of Object.entries(subagentHistories)) {
    if (!history?.success || !Array.isArray(history.messages)) continue;
    if (acknowledged?.has(acknowledgedAgentKey(key))
      || (history.toolUseId && acknowledged?.has(acknowledgedAgentKey(history.toolUseId)))) continue;

    const agentId =
      (typeof history.agentId === 'string' && history.agentId)
      || (typeof history.toolUseId === 'string' && history.toolUseId)
      || key;

    const messages: ClaudeMessage[] = history.messages.map(message => ({
      type: isAssistantLike(message) ? 'assistant' : 'user',
      raw: { content: getRawContentBlocks(message) as ClaudeContentOrResultBlock[] },
    }));
    collectFileTools(out, messages, `subagent:${key}`,
      message => getRawContentBlocks(message.raw) as ClaudeContentBlock[], undefined, agentId);
  }
}

interface UseFileChangesParams {
  messages: ClaudeMessage[];
  getContentBlocks: (message: ClaudeMessage) => ClaudeContentBlock[];
  /** Optional lookup for receipts delivered separately from the transcript. */
  findToolResult?: (toolUseId?: string, messageIndex?: number) => ToolResultBlock | null;
  /** Ledger keys the user already reviewed (codex) — dropped from the ledger */
  ignoredLedgerKeys?: string[];
  /** Fingerprints of operations already acknowledged via Keep All — excluded from the ledger */
  confirmedEditKeys?: Set<string>;
  /** Background agent sidechain transcripts — their Edit/Write tools must also count */
  subagentHistories?: Record<string, SubagentHistoryResponse>;
  /** Current chat tab session id — for cross-tab multi-agent marks */
  currentSessionId?: string | null;
  currentProvider?: string;
}

/**
 * Attribute main-stream tool_use blocks the same way groupBlocks absorbs them
 * into Agent/Task groups: after an Agent/Task id, following tool_use blocks belong
 * to that agent until a non-tool boundary (text/thinking/…). Without this, every
 * Edit is labeled "main" and multi-agent badges never appear when two agents
 * both write via the main transcript (or absorbed tools after Task).
 */
function resolveAgentIdForMainStreamBlocks(
  blocks: ClaudeContentBlock[],
): Map<string, string> {
  /** tool_use id → agent key ("main" or Agent/Task tool_use id) */
  const ownerByToolId = new Map<string, string>();
  let activeAgentId = 'main';

  for (const block of blocks) {
    if (block.type !== 'tool_use') {
      // Same boundary as groupBlocks: non-tool ends agent absorption
      activeAgentId = 'main';
      continue;
    }

    const rawName = block.name ?? '';
    const toolName = normalizeToolName(rawName);
    const toolId = typeof block.id === 'string' ? block.id : undefined;

    if (isToolName(toolName, AGENT_TOOL_NAMES) && toolId) {
      activeAgentId = toolId;
      ownerByToolId.set(toolId, toolId);
      continue;
    }

    if (toolId) {
      ownerByToolId.set(toolId, activeAgentId);
    }
  }

  return ownerByToolId;
}

/**
 * Extract file changes from messages using a session ledger:
 * net diff(baseline, current) per file, multi-agent flag when ≥2 agents touch a file.
 * Rebuilds from messages so switching back from history keeps stats.
 */
export function useFileChanges({
  messages,
  getContentBlocks,
  findToolResult,
  ignoredLedgerKeys,
  confirmedEditKeys,
  subagentHistories,
  currentSessionId = null,
  currentProvider = 'claude',
}: UseFileChangesParams): FileChangeSummary[] {
  // Two-stage memo (inputs → ops → summaries) with structural caching so that
  // streaming text updates do not rebuild the ledger.
  const cache = useMemo(() => ({ inputs: [] as FileToolInput[], ops: [] as LedgerOp[] }),
    [currentSessionId]);
  const inputs = useMemo(() => {
    const collected: FileToolInput[] = [];
    collectFileTools(collected, messages, 'main', getContentBlocks, findToolResult);

    if (subagentHistories && Object.keys(subagentHistories).length > 0) {
      collectFromSubagentHistories(collected, subagentHistories, confirmedEditKeys);
    }

    const unique = new Map<string | FileToolInput, FileToolInput>();
    for (const input of collected) {
      const key = input.toolUseId ? JSON.stringify([input.sourceId, input.toolUseId]) : input;
      unique.set(key, input);
    }
    const next = [...unique.values()];
    if (cache.inputs.length !== next.length || next.some((input, index) => {
      const previous = cache.inputs[index];
      return input.sourceId !== previous.sourceId
        || input.toolUseId !== previous.toolUseId || input.agentId !== previous.agentId
        || input.toolName !== previous.toolName || input.rawName !== previous.rawName
        || input.input !== previous.input || input.result !== previous.result;
    })) {
      cache.inputs = next;
    }
    return cache.inputs;
  }, [messages, getContentBlocks, findToolResult, subagentHistories, confirmedEditKeys, cache]);

  const ops = useMemo(() => {
    const collected: LedgerOp[] = [];
    for (const input of inputs) collectLedgerOpsFromToolUse(input, collected, currentProvider === 'claude');
    const ignored = new Set(ignoredLedgerKeys);
    const next = ignored.size ? collected.filter(op => !ignored.has(JSON.stringify([op.sourceId, op.toolUseId, op.filePath]))) : collected;
    if (!sameLedgerOps(cache.ops, next)) cache.ops = next;
    return cache.ops;
  }, [inputs, cache, ignoredLedgerKeys, currentProvider]);

  const base = useMemo(() => {
    // Operations the user already acknowledged via Keep All are dropped before
    // the ledger is built, so the baseline for what remains is that moment.
    const seen = new Map<string, number>();
    const visibleOps: LedgerOp[] = [];
    for (const op of ops) {
      const key = editOperationKey(op);
      const repeat = seen.get(key) ?? 0;
      seen.set(key, repeat + 1);
      const editKey = repeat === 0 ? key : `${key}#${repeat}`;
      if (!confirmedEditKeys?.has(editKey)) visibleOps.push({ ...op, editKey });
    }
    const entries = buildSessionFileLedger(visibleOps);
    const builtSummaries = ledgerEntriesToSummaries(entries);
    // Live step indices differ from restored tool IDs. Publish the same content
    // fingerprint Keep All uses as the ledger key so diff and undo receipts stay
    // valid across a reload. Rebuilt rather than mutated: the memoized ledger is
    // shared with readers that must not observe rewritten operations.
    const summaries = currentProvider === 'gemini'
      ? builtSummaries.map((summary) => ({
        ...summary,
        operations: summary.operations.map((operation) => (
          { ...operation, ledgerKey: operation.editKey ?? operation.ledgerKey }
        )),
      }))
      : builtSummaries;
    return { summaries };
  }, [ops, confirmedEditKeys, currentProvider]);

  // Only the cross-tab metadata is asynchronous. A new render must expose its
  // own ledger immediately, including when a bridge callback reads it at commit.
  const [badges, setBadges] = useState<FileTouchBadges | null>(null);
  const recorded = useRef({
    sessionId: currentSessionId,
    assignments: new Map<string, { filePath: string; agentId: string }>(),
    map: {} as FileTouchMap,
    outsideUntil: new Map<string, number>(),
  });
  const isEmpty = messages.length === 0 && inputs.length === 0;

  useEffect(() => {
    if (recorded.current.sessionId !== currentSessionId || isEmpty) {
      recorded.current = { sessionId: currentSessionId, assignments: new Map(), map: {}, outsideUntil: new Map() };
    }
    const { summaries } = base;
    if (!currentSessionId) return;

    const rememberOutside = (map: FileTouchMap) => {
      for (const summary of summaries) {
        for (const actor of getDistinctActorsForPath(summary.filePath, map)) {
          if (actor.sessionId === currentSessionId) continue;
          recorded.current.outsideUntil.set(summary.filePath, Math.max(
            recorded.current.outsideUntil.get(summary.filePath) ?? 0,
            actor.updatedAt + FILE_TOUCH_TTL_MS + 1,
          ));
        }
      }
    };

    const agentsByPath = new Map<string, string[]>();
    const replacedOwners: Array<{ filePath: string; agentId: string }> = [];
    for (const op of ops) {
      const key = JSON.stringify([
        op.filePath, op.sourceId,
        op.toolUseId ?? [op.toolName, op.oldString, op.newString, op.replaceAll],
      ]);
      const previous = recorded.current.assignments.get(key);
      if (previous?.agentId === op.agentId) continue;
      if (previous) replacedOwners.push(previous);
      recorded.current.assignments.set(key, { filePath: op.filePath, agentId: op.agentId });
      const agents = agentsByPath.get(op.filePath) ?? [];
      if (!agents.includes(op.agentId)) agents.push(op.agentId);
      agentsByPath.set(op.filePath, agents);
    }
    if (agentsByPath.size > 0) {
      const now = Date.now();
      const priorMap = loadFileTouchMap(now);
      rememberOutside(priorMap);
      const map = { ...priorMap };
      for (const previous of replacedOwners) {
        if ([...recorded.current.assignments.values()].some((assignment) =>
          assignment.filePath === previous.filePath && assignment.agentId === previous.agentId)) continue;
        map[previous.filePath] = (map[previous.filePath] ?? []).filter((actor) =>
          actor.sessionId !== currentSessionId || actor.agentId !== previous.agentId);
      }
      recorded.current.map = recordFileTouches(
        [...agentsByPath.keys()], currentSessionId, agentsByPath, now, map,
      );
    }
    let expiryTimer: ReturnType<typeof setTimeout> | undefined;
    const refresh = (map: FileTouchMap) => {
      clearTimeout(expiryTimer);
      recorded.current.map = map;
      if (Object.keys(map).length === 0) recorded.current.outsideUntil.clear();
      rememberOutside(map);
      const now = Date.now();
      for (const [path, expiry] of recorded.current.outsideUntil) {
        if (expiry <= now) recorded.current.outsideUntil.delete(path);
      }
      let nextExpiry = Infinity;
      const multiAgentPaths = new Set<string>();
      const outsidePaths = new Set<string>();
      for (const { filePath } of summaries) {
        const outsideExpiry = recorded.current.outsideUntil.get(filePath) ?? 0;
        if (outsideExpiry > now) {
          outsidePaths.add(filePath);
          nextExpiry = Math.min(nextExpiry, outsideExpiry);
        }
        const actors = getDistinctActorsForPath(filePath, map);
        if (actors.length > 1) multiAgentPaths.add(filePath);
        for (const actor of actors) {
          nextExpiry = Math.min(nextExpiry, actor.updatedAt + FILE_TOUCH_TTL_MS + 1);
        }
      }
      setBadges(prev => {
        if (!outsidePaths.size && !multiAgentPaths.size) return null;
        if (prev?.sessionId === currentSessionId
          && samePaths(prev.multiAgentPaths, multiAgentPaths) && samePaths(prev.outsidePaths, outsidePaths)) return prev;
        return { sessionId: currentSessionId, multiAgentPaths, outsidePaths };
      });
      if (Number.isFinite(nextExpiry)) {
        expiryTimer = setTimeout(() => refresh(recorded.current.map), Math.max(1, nextExpiry - now));
      }
    };
    refresh(recorded.current.map);
    const unsubscribe = subscribeFileTouches(refresh);
    return () => {
      unsubscribe();
      clearTimeout(expiryTimer);
    };
  }, [base, ops, currentSessionId, isEmpty]);

  return useMemo(() => {
    if (!badges || badges.sessionId !== currentSessionId) return base.summaries;
    return base.summaries.map(summary => {
      const status = summary.status === 'A' && badges.outsidePaths.has(summary.filePath) ? 'M' : summary.status;
      const multiAgent = summary.multiAgent || badges.multiAgentPaths.has(summary.filePath);
      return status === summary.status && multiAgent === summary.multiAgent ? summary : { ...summary, status, multiAgent };
    });
  }, [base, badges, currentSessionId]);
}
