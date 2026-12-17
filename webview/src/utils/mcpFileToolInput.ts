import type { PatchFile } from './codexPatch';
import { normalizeToolName } from './toolConstants';
import { isAbsolutePath } from './toolPresentation';

type ToolInputRecord = Record<string, unknown>;

/** Tool names only the JetBrains MCP server provides, so a bare name still means MCP. */
const JETBRAINS_ONLY_TOOL_NAMES = new Set(['create_new_file', 'replace_text_in_file']);

/** Codex projects an MCP call as `{ server, arguments }`, both live and from history. */
function isWrappedMcpInput(input: ToolInputRecord): input is ToolInputRecord & { arguments: ToolInputRecord } {
  const args = input.arguments;
  return typeof input.server === 'string' && Boolean(args) && typeof args === 'object' && !Array.isArray(args);
}

/** Grouping needs only this flag, not a copy of every argument in the patch. */
export function isDryRun(input?: ToolInputRecord): boolean {
  return input && isWrappedMcpInput(input) ? input.arguments.dryRun === true : input?.dryRun === true;
}

/** Recognizes both the wrapped Codex shape and a flat call under an `mcp__server__tool` name. */
export function isMcpToolCall(rawName: string | undefined, input: ToolInputRecord): boolean {
  const name = rawName ?? '';
  return isWrappedMcpInput(input) || /^(?:(?:tools|functions|collaboration)\.)?mcp__/i.test(name.trim())
    || JETBRAINS_ONLY_TOOL_NAMES.has(normalizeToolName(name));
}

/** Keep the same argument shape for transcript cards and the file ledger. */
export function unwrapMcpArguments(input: ToolInputRecord): ToolInputRecord {
  if (!isWrappedMcpInput(input)) return input;
  const { arguments: args, ...metadata } = input;
  return { ...metadata, ...args };
}

/**
 * Joins a project-relative tool path onto the root the call named, in the root's
 * separators, so one file keeps one ledger row however the call spelled its path.
 */
export function resolveInProject(path: string, projectPath: unknown): string {
  if (typeof projectPath !== 'string' || !projectPath.trim() || isAbsolutePath(path) || /^[a-z][a-z0-9+.-]*:\/\//i.test(path)) return path;
  const root = projectPath.trim().replace(/[\\/]+$/, '');
  const separator = root.includes('\\') ? '\\' : '/';
  const relative = path.replace(/^(?:\.[\\/]+)+/, '').replace(/[\\/]+/g, separator);
  return `${root}${separator}${relative}`;
}

/** The JetBrains MCP target of a file tool, or null when the call has none. */
export function readPathInProject(input: ToolInputRecord): string | null {
  const path = input.pathInProject;
  return typeof path === 'string' && path.trim() ? resolveInProject(path, input.projectPath) : null;
}

/** MCP patches address files from the project root, unlike native absolute changes. */
export function patchFileInProject(file: PatchFile, projectPath: unknown): PatchFile {
  return {
    ...file,
    path: resolveInProject(file.path, projectPath),
    ...(file.movePath ? { movePath: resolveInProject(file.movePath, projectPath) } : {}),
  };
}
