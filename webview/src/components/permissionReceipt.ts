import type { TFunction } from 'i18next';
import { readCodexApprovalPermissions } from '../hooks/codexDialogResults';
import { BASH_TOOL_NAMES, FILE_MODIFY_TOOL_NAMES, READ_TOOL_NAMES } from '../utils/toolConstants';
import type { PermissionRequest } from './PermissionDialog';

const CODEX_METHOD_TOOL_KEYS = new Map<string, string>([
  ['item/commandExecution/requestApproval', 'permission.tools.codexCommandExecution'],
  ['item/fileChange/requestApproval', 'permission.tools.codexFileChange'],
  ['item/permissions/requestApproval', 'permission.tools.codexPermissions'],
]);

// Check the complete tool name. Stripping an MCP prefix would trust an arbitrary server's input schema.
const FILE_TOOLS = new Set([...READ_TOOL_NAMES, ...FILE_MODIFY_TOOL_NAMES, 'readbatch', 'item/filechange/requestapproval']);
const COMMAND_TOOLS = new Set([...BASH_TOOL_NAMES, 'shell', 'exec', 'item/commandexecution/requestapproval']);
const SAFE_EXECUTABLE_PATTERN = /^[\w.][\w.-]{0,39}$/;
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

function localPath(value: unknown): string | undefined {
  if (typeof value !== 'string') return;
  const path = value.trim();
  if (!path || /[?\r\n]/.test(path) || path.startsWith('//')) return;
  if (/^[a-z][\w+.-]*:/i.test(path) && !/^[a-z]:[\\/]/i.test(path)) return;
  return path;
}

function readMovePath(entry: Record<string, unknown>): string | undefined {
  const kind = entry.kind && typeof entry.kind === 'object' && !Array.isArray(entry.kind)
    ? entry.kind as Record<string, unknown>
    : null;
  const candidate = kind?.movePath ?? kind?.move_path
    ?? entry.movePath ?? entry.move_path ?? entry.newPath ?? entry.new_path;
  return localPath(candidate);
}

function extractProposedFileEntries(inputs: Record<string, unknown>): ProposedFileEntry[] {
  const raw = inputs.proposedChanges ?? inputs.proposed_changes
    ?? inputs.changes ?? inputs.fileChanges ?? inputs.files;
  const seen = new Set<string>();
  const entries: ProposedFileEntry[] = [];
  const pushEntry = (rawPath: unknown, rawMovePath?: string) => {
    const path = localPath(rawPath);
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
  if (!entries.length) pushEntry(inputs.file_path ?? inputs.filePath ?? inputs.path);
  return entries;
}

/**
 * Extract only a bare executable name from a command without copying arguments,
 * flags, URLs, paths, or inline environment variable assignments (which may hold secrets).
 */
export function extractSafeExecutable(command: unknown, toolName: string): string {
  if (typeof toolName !== 'string' || !COMMAND_TOOLS.has(toolName.toLowerCase())) return '';
  const first = Array.isArray(command) ? command[0]
    : typeof command === 'string' ? command.trim().split(/\s+/, 1)[0] : undefined;
  return typeof first === 'string' && SAFE_EXECUTABLE_PATTERN.test(first) ? first : '';
}

function hasStrings(value: unknown): boolean {
  return Array.isArray(value) && value.some(item => typeof item === 'string' && item.trim());
}

function extractEnabledScopeNames(permissions: Record<string, unknown>, t: TFunction): string[] {
  const scopes: string[] = [];
  const network = permissions.network;
  if (network === true || (network && typeof network === 'object' &&
      ('enabled' in network ? network.enabled === true : 'hosts' in network && hasStrings(network.hosts)))) {
    scopes.push(t('permission.scopeNetwork'));
  }
  const fileSystem = permissions.fileSystem ?? permissions.filesystem ?? permissions.file_system;
  if (fileSystem && typeof fileSystem === 'object') {
    const files = fileSystem as Record<string, unknown>;
    const hasAccess = (mode: 'read' | 'write') =>
      hasStrings(files[mode])
      || (Array.isArray(files.entries) && files.entries.some(entry => entry?.path && entry.access === mode))
      || (hasStrings(files.roots) && Array.isArray(files.access) && files.access.includes(mode));
    if (hasAccess('read')) scopes.push(t('permission.scopeRead'));
    if (hasAccess('write')) scopes.push(t('permission.scopeWrite'));
  }
  return scopes;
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
    return typeof translated === 'string' ? translated : safeName;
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
  const method = request.codexMethod || request.toolName;
  const tool = formatPermissionToolName(method, t);
  const inputs = request.inputs ?? {};
  const label = `${tool} · ${decisionLabel}`;
  const describe = (subject: string) => [t('permission.dialogTitle'), subject, decisionLabel].join(' · ');
  const name = typeof method === 'string' ? method.toLowerCase() : '';

  if (FILE_TOOLS.has(name)) {
    const files = extractProposedFileEntries(inputs);
    if (files.length) {
      const target = formatInlinePathEntry(files[0]) + (files.length > 1 ? ` (+${files.length - 1})` : '');
      // The standalone row renders its own list for multi-file decisions.
      return {
        label, tool, target,
        detail: describe(files.length === 1 ? files[0].full : tool),
        detailItems: files.map(entry => entry.full),
      };
    }
  }

  if (method === 'item/permissions/requestApproval') {
    const permissions = readCodexApprovalPermissions(inputs);
    if (permissions && ['network', 'fileSystem', 'filesystem', 'file_system'].some(key => key in permissions)) {
      const scopes = extractEnabledScopeNames(permissions, t);
      const summary = scopes.join(', ') || t('permission.scopeNone');
      const target = options.granted === false ? `${t('permission.requestedPermissions')}: ${summary}` : summary;
      return { label, tool, target, detail: describe(target) };
    }
  }

  const executable = extractSafeExecutable(inputs.command, name);
  return { label, tool, target: executable || undefined, detail: describe(executable || tool) };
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
      return { label: t('permission.denyWithNetworkRule', 'Deny with this network rule'), granted: false };
    }
    return { label: t('permission.allowWithNetworkRule', 'Allow with this network rule'), granted: true };
  }
  return { label: t('permission.allowWithRule', 'Allow with this command rule'), granted: true };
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
