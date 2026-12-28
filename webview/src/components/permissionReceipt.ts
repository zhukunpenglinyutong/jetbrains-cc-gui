import type { TFunction } from 'i18next';
import { readCodexApprovalPermissions } from '../hooks/codexDialogResults';
import type { PermissionRequest } from './PermissionDialog';

const CODEX_METHOD_TOOL_KEYS = new Map<string, string>([
  ['item/commandExecution/requestApproval', 'permission.tools.codexCommandExecution'],
  ['item/fileChange/requestApproval', 'permission.tools.codexFileChange'],
  ['item/permissions/requestApproval', 'permission.tools.codexPermissions'],
]);

const SAFE_EXECUTABLE_PATTERN = /^[\w.-]{1,40}$/;
const MAX_INLINE_PATH_CHARS = 72;

function truncatePathMiddle(path: string, maxChars: number): string {
  const normalized = path.replace(/\s+/g, ' ').trim();
  if (normalized.length <= maxChars) return normalized;
  // Preserve the distinguishing tail (filename + nearest parent segment) and leading root.
  const keepTail = Math.max(16, Math.floor(maxChars * 0.65));
  const keepHead = Math.max(8, maxChars - keepTail - 1);
  return `${normalized.slice(0, keepHead)}…${normalized.slice(-keepTail)}`;
}

function formatInlinePathEntry(entry: ProposedFileEntry): string {
  if (!entry.movePath) return truncatePathMiddle(entry.path, MAX_INLINE_PATH_CHARS);
  const perSide = Math.floor((MAX_INLINE_PATH_CHARS - 3) / 2);
  return `${truncatePathMiddle(entry.path, perSide)} → ${truncatePathMiddle(entry.movePath, perSide)}`;
}

interface ProposedFileEntry {
  path: string;
  movePath?: string;
  full: string;
}

function readMovePath(entry: Record<string, unknown>): string | undefined {
  const kind = entry.kind && typeof entry.kind === 'object' && !Array.isArray(entry.kind)
    ? entry.kind as Record<string, unknown>
    : null;
  const candidate = kind?.movePath ?? kind?.move_path
    ?? entry.movePath ?? entry.move_path ?? entry.newPath ?? entry.new_path;
  if (typeof candidate !== 'string') return undefined;
  const trimmed = candidate.trim();
  return trimmed || undefined;
}

function extractProposedFileEntries(inputs: Record<string, unknown>): ProposedFileEntry[] {
  const raw = inputs.proposedChanges ?? inputs.proposed_changes
    ?? inputs.changes ?? inputs.fileChanges ?? inputs.files;
  const seen = new Set<string>();
  const entries: ProposedFileEntry[] = [];
  const pushEntry = (rawPath: unknown, rawMovePath?: string) => {
    if (typeof rawPath !== 'string') return;
    const path = rawPath.trim();
    if (!path) return;
    const movePath = rawMovePath && rawMovePath !== path ? rawMovePath : undefined;
    const full = movePath ? `${path} → ${movePath}` : path;
    if (seen.has(full)) return;
    seen.add(full);
    entries.push({ path, movePath, full });
  };
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === 'string') {
        pushEntry(item);
      } else if (item && typeof item === 'object' && !Array.isArray(item)) {
        const record = item as Record<string, unknown>;
        pushEntry(record.path ?? record.file_path ?? record.filePath, readMovePath(record));
      }
    }
  } else if (raw && typeof raw === 'object') {
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
      const movePath = value && typeof value === 'object' && !Array.isArray(value)
        ? readMovePath(value as Record<string, unknown>)
        : undefined;
      pushEntry(key, movePath);
    }
  }
  return entries;
}

/**
 * Extract only a bare executable name from a command without copying arguments,
 * flags, URLs, paths, or inline environment variable assignments (which may hold secrets).
 */
export function extractSafeExecutable(command: unknown): string {
  if (typeof command === 'string') {
    const first = command.trim().match(/^([\w.-]{1,40})(?:\s|$)/)?.[1];
    return first && SAFE_EXECUTABLE_PATTERN.test(first) ? first : '';
  }
  if (Array.isArray(command)) {
    const first = command[0];
    if (typeof first !== 'string') return '';
    const trimmed = first.trim();
    if (!trimmed || trimmed.includes('=')) return '';
    const base = trimmed.split(/[\\/]/).pop() ?? '';
    return SAFE_EXECUTABLE_PATTERN.test(base) ? base : '';
  }
  return '';
}

function extractEnabledScopeNames(permissions: Record<string, unknown> | null): string[] {
  if (!permissions) return [];
  return Object.entries(permissions)
    .filter(([, value]) => Boolean(value))
    .map(([key]) => key);
}

/**
 * Resolve a localized display title for a tool name or Codex approval RPC method.
 * Safely guards against inherited `Object.prototype` keys (such as `"toString"`).
 */
export function formatPermissionToolName(toolName: string, t: TFunction): string {
  const safeName = typeof toolName === 'string' ? toolName : String(toolName ?? '');
  const codexKey = CODEX_METHOD_TOOL_KEYS.get(safeName);
  if (codexKey) {
    const translated = t(codexKey);
    return typeof translated === 'string' && translated !== codexKey ? translated : (typeof translated === 'string' ? translated : safeName);
  }
  if (!safeName || safeName in Object.prototype) {
    return safeName;
  }
  const key = `permission.tools.${safeName}`;
  const translated = t(key, { defaultValue: safeName });
  return typeof translated === 'string' && translated !== key ? translated : safeName;
}

export interface FormattedPermissionReceipt {
  label: string;
  detail: string;
  tool: string;
  target?: string;
  detailItems?: string[];
}

export function buildPermissionReceipt(
  request: Pick<PermissionRequest, 'toolName' | 'inputs' | 'codexMethod'>,
  decisionLabel: string,
  t: TFunction,
  options: { granted?: boolean } = {},
): FormattedPermissionReceipt {
  const granted = options.granted !== false;
  const tool = formatPermissionToolName(request.codexMethod || request.toolName, t);
  const inputs = request.inputs ?? {};

  const proposedFiles = extractProposedFileEntries(inputs);
  if (proposedFiles.length > 0) {
    const fullPaths = proposedFiles.map((entry) => entry.full);
    const inline = proposedFiles.length === 1
      ? formatInlinePathEntry(proposedFiles[0])
      : `${formatInlinePathEntry(proposedFiles[0])} (+${proposedFiles.length - 1})`;
    const detail = [t('permission.dialogTitle'), fullPaths.join(', '), decisionLabel].join(' · ');
    return {
      label: `${tool} · ${decisionLabel}`,
      detail,
      tool,
      target: inline,
      detailItems: fullPaths,
    };
  }

  const singleFilePath = [inputs.file_path, inputs.filePath, inputs.path]
    .find((value): value is string => typeof value === 'string' && value.trim().length > 0)
    ?.trim();
  if (singleFilePath) {
    const inline = truncatePathMiddle(singleFilePath, MAX_INLINE_PATH_CHARS);
    const detail = [t('permission.dialogTitle'), singleFilePath, decisionLabel].join(' · ');
    return {
      label: `${tool} · ${decisionLabel}`,
      detail,
      tool,
      target: inline,
      detailItems: [singleFilePath],
    };
  }

  const safeExec = extractSafeExecutable(inputs.command);
  if (safeExec) {
    const detail = [t('permission.dialogTitle'), safeExec, decisionLabel].join(' · ');
    return {
      label: `${tool} · ${decisionLabel}`,
      detail,
      tool,
      target: safeExec,
    };
  }

  if (request.codexMethod === 'item/permissions/requestApproval') {
    const approvalPermissions = readCodexApprovalPermissions(inputs);
    const requestedScopes = extractEnabledScopeNames(approvalPermissions);
    if (requestedScopes.length > 0) {
      const scopeList = requestedScopes.join(', ');
      // Distinguish requested scopes from actually submitted/granted scopes.
      const scopeText = granted
        ? scopeList
        : `${t('permission.requestedPermissions', { defaultValue: 'Requested Permissions' })}: ${scopeList}`;
      const detail = [t('permission.dialogTitle'), scopeText, decisionLabel].join(' · ');
      return {
        label: `${tool} · ${decisionLabel}`,
        detail,
        tool,
        target: scopeText,
        detailItems: [scopeText],
      };
    }
  }

  return {
    label: `${tool} · ${decisionLabel}`,
    detail: [t('permission.dialogTitle'), tool, decisionLabel].join(' · '),
    tool,
  };
}

/**
 * Resolve the receipt label and grant status for a native rule-amendment decision.
 * Inspects `choice.decision` (falling back to `choice`) so network rules and deny rules
 * are labeled accurately.
 */
export function resolveNativeDecisionReceipt(
  choice: Record<string, unknown>,
  t: TFunction,
): { label: string; granted: boolean } {
  const decisionObj = choice && typeof choice.decision === 'object' && choice.decision !== null
    ? choice.decision as Record<string, unknown>
    : choice;
  if (decisionObj && typeof decisionObj === 'object' && Object.prototype.hasOwnProperty.call(decisionObj, 'applyNetworkPolicyAmendment')) {
    const payload = decisionObj.applyNetworkPolicyAmendment as Record<string, unknown> | undefined;
    const rule = payload?.network_policy_amendment as Record<string, unknown> | undefined;
    if (rule?.action === 'deny') {
      return { label: t('permission.deny'), granted: false };
    }
    return { label: t('permission.allowWithNetworkRule'), granted: true };
  }
  return { label: t('permission.allowWithRule'), granted: true };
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
