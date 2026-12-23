import type { TFunction } from 'i18next';
import type { PermissionRequest } from './PermissionDialog';

const CODEX_METHOD_TOOL_KEYS: Record<string, string> = {
  'item/commandExecution/requestApproval': 'permission.tools.codexCommandExecution',
  'item/fileChange/requestApproval': 'permission.tools.codexFileChange',
  'item/permissions/requestApproval': 'permission.tools.codexPermissions',
};

const MAX_INLINE_TARGET_CHARS = 80;
const MAX_DETAIL_TARGET_CHARS = 240;
const MAX_DETAIL_FILES = 5;

function truncateInline(value: string, maxChars: number): string {
  const normalized = value.replace(/\s+/g, ' ').trim();
  if (normalized.length <= maxChars) return normalized;
  return normalized.slice(0, maxChars - 1).trimEnd() + '…';
}

function extractProposedFilePaths(inputs: Record<string, unknown>): string[] {
  const raw = inputs.proposedChanges ?? inputs.proposed_changes
    ?? inputs.changes ?? inputs.fileChanges ?? inputs.files;
  const paths: string[] = [];
  const pushPath = (candidate: unknown) => {
    if (typeof candidate !== 'string') return;
    const trimmed = candidate.trim();
    if (trimmed && !paths.includes(trimmed)) paths.push(trimmed);
  };
  if (Array.isArray(raw)) {
    for (const entry of raw) {
      if (typeof entry === 'string') {
        pushPath(entry);
      } else if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
        const record = entry as Record<string, unknown>;
        pushPath(record.path ?? record.file_path ?? record.filePath);
      }
    }
  } else if (raw && typeof raw === 'object') {
    for (const key of Object.keys(raw as Record<string, unknown>)) {
      pushPath(key);
    }
  }
  return paths;
}

function extractCommandText(inputs: Record<string, unknown>): string {
  const cmd = inputs.command;
  if (typeof cmd === 'string') return cmd.trim();
  if (Array.isArray(cmd)) {
    return cmd.filter((part): part is string => typeof part === 'string').join(' ').trim();
  }
  return '';
}

function extractRequestedPermissionScopes(inputs: Record<string, unknown>): string[] {
  const raw = inputs.permissions ?? inputs.additionalPermissions
    ?? inputs.additional_permissions ?? inputs.requestedPermissions;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return [];
  return Object.entries(raw as Record<string, unknown>)
    .filter(([, value]) => Boolean(value))
    .map(([key]) => key);
}

/**
 * Resolve a localized display title for a tool name or Codex approval RPC method.
 * Returns `toolName` verbatim when no translation key exists.
 */
export function formatPermissionToolName(toolName: string, t: TFunction): string {
  const codexKey = CODEX_METHOD_TOOL_KEYS[toolName];
  if (codexKey) {
    return t(codexKey);
  }
  const key = `permission.tools.${toolName}`;
  const translated = t(key, { defaultValue: toolName });
  return translated === key ? toolName : translated;
}

/**
 * Extract a concise, safe subject description (file path, command, or scope list)
 * from a permission request for display in approval receipts.
 */
export function summarizePermissionTarget(
  inputs: Record<string, unknown>,
  codexMethod?: string,
): { inline: string; detail: string } {
  const proposedPaths = extractProposedFilePaths(inputs);
  if (proposedPaths.length === 1) {
    const single = truncateInline(proposedPaths[0], MAX_INLINE_TARGET_CHARS);
    return { inline: single, detail: proposedPaths[0] };
  }
  if (proposedPaths.length > 1) {
    const first = truncateInline(proposedPaths[0], MAX_INLINE_TARGET_CHARS - 8);
    const extra = proposedPaths.length - 1;
    const detailList = proposedPaths.slice(0, MAX_DETAIL_FILES).join(', ');
    const remaining = proposedPaths.length - MAX_DETAIL_FILES;
    return {
      inline: `${first} (+${extra})`,
      detail: remaining > 0 ? `${detailList} (+${remaining})` : detailList,
    };
  }

  const filePath = [inputs.file_path, inputs.filePath, inputs.path]
    .find((value): value is string => typeof value === 'string' && value.trim().length > 0);
  if (filePath) {
    const trimmed = filePath.trim();
    return { inline: truncateInline(trimmed, MAX_INLINE_TARGET_CHARS), detail: trimmed };
  }

  const command = extractCommandText(inputs);
  if (command) {
    return {
      inline: truncateInline(command, MAX_INLINE_TARGET_CHARS),
      detail: truncateInline(command, MAX_DETAIL_TARGET_CHARS),
    };
  }

  if (codexMethod === 'item/permissions/requestApproval') {
    const scopes = extractRequestedPermissionScopes(inputs);
    if (scopes.length > 0) {
      const joined = scopes.join(', ');
      return { inline: truncateInline(joined, MAX_INLINE_TARGET_CHARS), detail: joined };
    }
  }

  return { inline: '', detail: '' };
}

export interface FormattedPermissionReceipt {
  label: string;
  detail: string;
  tool: string;
  target?: string;
}

export function buildPermissionReceipt(
  request: Pick<PermissionRequest, 'toolName' | 'inputs' | 'codexMethod'>,
  decisionLabel: string,
  t: TFunction,
): FormattedPermissionReceipt {
  const tool = formatPermissionToolName(request.codexMethod || request.toolName, t);
  const target = summarizePermissionTarget(request.inputs ?? {}, request.codexMethod);
  const detail = [t('permission.dialogTitle'), target.detail || tool, decisionLabel].join(' · ');
  return {
    label: `${tool} · ${decisionLabel}`,
    detail,
    tool,
    target: target.inline || undefined,
  };
}

/**
 * Build a compact category breakdown like "Run command ×28, Edit files ×12" for a
 * collapsed permission receipt group. Shows at most 3 categories so the summary stays single-line.
 */
export function buildPermissionGroupBreakdown(
  entries: Array<{ label: string; tool?: string }>,
): string {
  const counts = new Map<string, number>();
  for (const entry of entries) {
    const category = entry.tool || entry.label;
    counts.set(category, (counts.get(category) ?? 0) + 1);
  }
  const ranked = [...counts.entries()].sort((a, b) => b[1] - a[1]);
  const visible = ranked.length <= 3 ? ranked : ranked.slice(0, 2);
  const text = visible.map(([name, count]) => `${name} ×${count}`).join(', ');
  return ranked.length > 3 ? `${text}, …` : text;
}
