import { useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { ActivityChoices } from '../MessageItem/activityTimeline';
import { refreshFile } from '../../utils/bridge';
import { getToolLineInfo, resolveToolTarget } from '../../utils/toolPresentation';
import { normalizeToolInput } from '../../utils/toolInputNormalization';
import { readPatchFiles, readPatchOutcome } from '../../utils/codexPatch';
import { isDryRun, isMcpToolCall, patchFileInProject, readPathInProject, unwrapMcpArguments } from '../../utils/mcpFileToolInput';
import { PATCH_TOOL_NAMES, isToolName, normalizeToolName } from '../../utils/toolConstants';
import { diffLineStats } from '../../utils/sessionFileLedger';
import { editGroupCollapsePreference as preference } from '../../utils/editGroupCollapsePreference';
import { toolActivityExpandPreference } from '../../utils/toolActivityExpandPreference';
import { computeChunkedEditDiff, type DiffResult } from './EditDiffView';
import type { EditToolItem, EditToolBlockProps } from './EditToolBlock';

export interface EditItem {
  filePath: string;
  openPath: string;
  displayPath: string;
  fileName: string;
  oldString: string;
  newString: string;
  additions: number;
  deletions: number;
  lineStart?: number;
  lineEnd?: number;
  isCompleted: boolean;
  isError: boolean;
  isUnknown?: boolean;
  toolId?: string;
  diff?: DiffResult;
  errorOutput?: unknown;
  patchKind?: 'add' | 'delete' | 'update' | 'move';
  sourcePath?: string;
  preview?: string;
  previewOnly?: boolean;
  verb?: string;
  cell?: string;
  locations?: number;
  partial?: boolean;
  /** The edit replaced every occurrence, which matters when the batch diff is rebuilt. */
  replaceAll?: boolean;
}

/** One list row: every edit of the batch that targets the same file. */
export interface EditRow {
  /** Row identity across re-parses: a merged row must not close while edits stream in. */
  key: string;
  filePath: string;
  openPath: string;
  displayPath: string;
  fileName: string;
  edits: EditItem[];
  additions: number;
  deletions: number;
  /** First location any edit of the file reported; the click-to-open target of the row. */
  lineStart?: number;
  lineEnd?: number;
  /** Settled only once every edit settled; a denied edit counts as settled. */
  isCompleted: boolean;
  isError: boolean;
  isUnknown: boolean;
  errorOutputs: unknown[];
}

const writes = new Set(['write', 'write_file', 'write_to_file', 'create_file', 'create_new_file']);
const text = (...values: unknown[]) => values.find((value): value is string => typeof value === 'string');

function parseEditItem(item: EditToolItem): EditItem | null {
  const { name, result } = item;
  const input = normalizeToolInput(name, item.input);
  if (!input) return null;
  const tool = normalizeToolName(name ?? '');
  const path = text(input.file_path, input.path, input.filePath, input.notebook_path, readPathInProject(input));
  const target = resolveToolTarget(path ? { ...input, file_path: path } : input, name);
  if (!target) return null;

  const isWrite = writes.has(tool);
  const create = isWrite && !input.append && !input.overwrite && (tool.startsWith('create_') || input.overwrite === false);
  const notebook = tool === 'notebookedit';
  const before = text(input.old_string, input.oldString, input.oldText, input.textToReplace, input.old_source);
  // JetBrains MCP create_new_file sends the body as `text`.
  const after = text(input.new_string, input.newString, input.newText, input.replacementText, input.new_source,
    isWrite ? input.content : undefined, isWrite ? input.text : undefined);
  const incomplete = (before === undefined && !create) || after === undefined;
  const oldString = before ?? '';
  const newString = after ?? '';
  const chunked = computeChunkedEditDiff(input);
  const diff = chunked ?? (incomplete ? { lines: [], additions: 0, deletions: 0 } : undefined);
  const { additions, deletions } = diff ?? diffLineStats(oldString, newString, isWrite);
  const lineInfo = getToolLineInfo(input, target, result);
  const cell = input.cell_id ?? input.cellId ?? input.cell_index;
  return {
    filePath: target.rawPath, openPath: target.openPath, displayPath: target.displayPath, fileName: target.cleanFileName,
    oldString, newString, additions, deletions, diff, toolId: item.toolId, errorOutput: result?.content,
    lineStart: lineInfo.start, lineEnd: lineInfo.end,
    isCompleted: result != null, isError: !!result?.is_error,
    locations: chunked && Array.isArray(input.edits) ? input.edits.length : 1,
    previewOnly: !!diff || notebook,
    partial: incomplete && !chunked && !notebook && !isWrite,
    preview: incomplete && !chunked
      ? (isWrite || notebook) && after !== undefined ? after : JSON.stringify(input, null, 2)
      : undefined,
    cell: notebook && cell != null ? String(cell) : undefined,
    verb: create ? 'tools.patchKind.add' : isWrite ? (input.overwrite ? 'tools.overwriteFile' : 'tools.writeFile') : undefined,
    replaceAll: typeof input.replace_all === 'boolean' ? input.replace_all
      : typeof input.replaceAll === 'boolean' ? input.replaceAll : undefined,
  };
}

function collectEditItems(items: EditToolItem[]) {
  const editItems: EditItem[] = [];
  const opaqueItems: EditToolItem[] = [];
  for (const item of items) {
    if (isDryRun(item.input)) {
      opaqueItems.push(item);
      continue;
    }
    const input = item.input && unwrapMcpArguments(item.input);
    if (!isToolName(item.name, PATCH_TOOL_NAMES)) {
      if (Array.isArray(input?.edits) && input.edits.length
          && !Array.isArray(input.ReplacementChunks) && !Array.isArray(input.Edits)) {
        const parts = input.edits.flatMap(part => {
          if (!part || typeof part !== 'object') return [];
          const parsed = parseEditItem({ ...item, input: { ...input, edits: undefined, ...part } });
          return parsed ? [parsed] : [];
        });
        if (parts.length === input.edits.length) { editItems.push(...parts); continue; }
      }
      const edit = parseEditItem({ ...item, input });
      if (edit) editItems.push(edit);
      else opaqueItems.push(item);
      continue;
    }
    const files = readPatchFiles(input);
    // Only native patches carry lifecycle status in their input.
    const nativeInput = item.input && !isMcpToolCall(item.name, item.input) ? item.input : undefined;
    const outcome = readPatchOutcome(nativeInput, item.result);
    if (!files.length) {
      opaqueItems.push({ ...item, result: item.result ?? (outcome.isCompleted ? {
        type: 'tool_result', tool_use_id: item.toolId, content: '', is_error: outcome.isError,
      } : null) });
      continue;
    }
    for (const patch of files) {
      const file = patchFileInProject(patch, input?.projectPath);
      const target = resolveToolTarget({ file_path: file.movePath ?? file.path }, 'edit');
      if (!target) continue;
      // Supplied hunks are previews, so their counts must not come from an LCS
      // over invented full-file strings or an IDE replacement diff.
      const start = file.diffText?.match(/^@@ -\d+(?:,\d+)? \+(\d+)/m)?.[1];
      editItems.push({ lineStart: start ? Number(start) : undefined, filePath: target.rawPath, openPath: target.openPath,
        displayPath: target.displayPath, fileName: target.cleanFileName,
        oldString: '', newString: '', additions: file.diff.additions, deletions: file.diff.deletions,
        diff: file.diff, toolId: item.toolId, errorOutput: item.result?.content,
        patchKind: file.movePath ? 'move' : file.kind, sourcePath: file.path, ...outcome });
    }
  }
  return { editItems, opaqueItems };
}
/** A denied tool never ran: it counts as failed, like the row status indicator shows. */
export function isDeniedEdit(item: EditItem): boolean {
  return item.toolId ? window.__deniedToolIds?.has(item.toolId) ?? false : false;
}

/** Separator-only path differences must not split one file into two rows. */
function editRowKey(item: EditItem): string {
  return item.openPath.replace(/\\/g, '/');
}

/** Supplied hunks preview inline; plain string edits open the IDEA diff instead. */
function hasHunkPreview(row: EditRow): boolean {
  return row.edits.some(edit => edit.diff || edit.previewOnly);
}

/** Failed, denied and still-running edits have not changed the file. */
export function appliedEdits(row: EditRow): EditItem[] {
  return row.edits.filter(edit => edit.isCompleted && !edit.isUnknown && !edit.isError && !isDeniedEdit(edit));
}

/**
 * A row toggles its inline preview when it has hunks, or when only failed/denied
 * edits with error output remain, so there is no applied pair to hand to the IDE.
 * The click handler, the button title and the expanded state share this check.
 */
export function canPreviewInline(row: EditRow): boolean {
  return hasHunkPreview(row) || ((row.isError || row.isUnknown) && appliedEdits(row).length === 0);
}

/** Merge every edit of one file into a single row so their changes can be diffed at once. */
function groupEditRows(editItems: EditItem[]): EditRow[] {
  const rows: EditRow[] = [];
  const rowByKey = new Map<string, EditRow>();
  for (const item of editItems) {
    const isError = item.isError || isDeniedEdit(item);
    const key = editRowKey(item);
    const existing = rowByKey.get(key);
    if (existing) {
      existing.edits.push(item);
      if (!isError) {
        existing.additions += item.additions;
        existing.deletions += item.deletions;
      }
      if (!existing.lineStart) {
        existing.lineStart = item.lineStart;
        existing.lineEnd = item.lineEnd;
      }
      existing.isCompleted = existing.isCompleted && (item.isCompleted || isError);
      existing.isError = existing.isError || isError;
      existing.isUnknown = existing.isUnknown || (!isError && !!item.isUnknown);
      if (isError && item.errorOutput != null && !existing.errorOutputs.includes(item.errorOutput)) existing.errorOutputs.push(item.errorOutput);
      continue;
    }
    const row: EditRow = {
      key,
      filePath: item.filePath,
      openPath: item.openPath,
      displayPath: item.displayPath,
      fileName: item.fileName,
      edits: [item],
      additions: isError ? 0 : item.additions,
      deletions: isError ? 0 : item.deletions,
      lineStart: item.lineStart,
      lineEnd: item.lineEnd,
      isCompleted: item.isCompleted || isError,
      isError,
      isUnknown: !isError && !!item.isUnknown,
      errorOutputs: isError && item.errorOutput != null ? [item.errorOutput] : [],
    };
    rowByKey.set(key, row);
    rows.push(row);
  }
  return rows;
}

export function useEditToolState({ items, groupKey, autoOpen = true, live = true }: EditToolBlockProps) {
  const choices = useContext(ActivityChoices);
  const collapsed = useSyncExternalStore(preference.subscribe, preference.get);
  const expandByDefault = useSyncExternalStore(toolActivityExpandPreference.subscribe, toolActivityExpandPreference.get);
  const [manual, setManual] = useState(() => groupKey ? choices?.get(groupKey) : undefined);
  const expanded = manual ?? (!collapsed && (expandByDefault || autoOpen));
  const toggleExpanded = () => {
    if (groupKey) choices?.set(groupKey, !expanded);
    setManual(!expanded);
  };
  const { editItems, opaqueItems } = useMemo(() => collectEditItems(items), [items]);
  const rows = groupEditRows(editItems);
  const single = editItems.length === 1;
  const [preview, setPreview] = useState<string | null | undefined>();
  const previewKey = preview === undefined && single && defaultDiffOpen() ? rows[0].key : preview;
  const refreshed = useRef(new Map<string, number>());
  useEffect(() => {
    // Providers may reuse or omit IDs. Count successful occurrences without replaying old receipts.
    const completed = new Map<string, number>();
    const paths = new Map<string, string>();
    for (const item of editItems) {
      if (!item.isCompleted || item.isError || item.isUnknown || isDeniedEdit(item)) continue;
      const path = editRowKey(item);
      const key = JSON.stringify([item.toolId, path]);
      const count = (completed.get(key) ?? 0) + 1;
      completed.set(key, count);
      if (count <= (refreshed.current.get(key) ?? 0)) continue;
      refreshed.current.set(key, count);
      paths.set(path, item.openPath);
    }
    for (const path of paths.values()) refreshFile(path);
  }, [editItems]);

  for (const row of rows) {
    if (!row.isCompleted && !live) row.isUnknown = true;
  }
  // Add only as many path components as needed to distinguish duplicate basenames.
  const paths = rows.map(row => row.key.split('/'));
  const siblings = new Map<string, string[][]>();
  for (const parts of paths) {
    const name = parts.at(-1)!;
    const group = siblings.get(name);
    if (group) group.push(parts);
    else siblings.set(name, [parts]);
  }
  const labels = paths.map(parts => {
    const group = siblings.get(parts.at(-1)!)!;
    let count = 1;
    while (count < parts.length && group.some(other => other !== parts
      && other.slice(-count).join('/') === parts.slice(-count).join('/'))) count++;
    return parts.slice(-count).join('/');
  });
  return { rows, labels, single, editItems, opaqueItems, expanded, toggleExpanded, previewKey,
    togglePreview: (key: string) => setPreview(key === previewKey ? null : key) };
}

function defaultDiffOpen() {
  try { return localStorage.getItem('diffExpandedByDefault') === 'true'; } catch { return false; }
}
