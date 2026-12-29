/**
 * Tool name constants for consistent tool identification across the application.
 * Centralizes tool name definitions to prevent inconsistencies.
 */

import { isPollingOnlyScript } from './codexPollingTool';

// Keep agy file reads in the same group as other file reads.
export const READ_TOOL_NAMES = new Set(['read', 'read_file', 'read_multiple_files', 'view_file']);

export const PATCH_TOOL_NAMES = new Set(['apply_patch', 'file_change']);

// Share grouping across replacement edits and supplied patch hunks.
// `write_file` / `replace_file_content` / `multi_replace_file_content` are the
// agy (Antigravity) edit names; they carry PascalCase file arguments that
// normalizeToolInput translates into the shared snake_case shape.
export const EDIT_TOOL_NAMES = new Set([
  ...PATCH_TOOL_NAMES,
  'edit',
  'edit_file',
  'replace_file_content',
  'multi_replace_file_content',
  'replace_string',
  'write_to_file',
  'write_file',
  'multiedit',
  // Grok / Cursor-style names (UI often shows "Search Replace")
  'search_replace',
  'searchreplace',
  'str_replace',
  'strreplace',
]);

// Bash/command execution tools
export const BASH_TOOL_NAMES = new Set([
  'bash',
  'run_terminal_cmd',
  'exec_command',
  'execute_command',
  'shell_command',
  // agy (Antigravity): `run_command` takes `CommandLine` instead of `command`.
  'run_command',
]);

// Search/grep/glob tools
export const SEARCH_TOOL_NAMES = new Set([
  'grep',
  'glob',
  'search',
  'find',
  'search_files',
  // agy (Antigravity) search/list names sharing the same card.
  'grep_search',
  'find_by_name',
  'list_dir',
  // agy (Antigravity) web search: a single `Query`, no filesystem path.
  'search_web',
]);

// Agent/subagent spawning tools
export const AGENT_TOOL_NAMES = new Set(['task', 'agent', 'spawn_agent', 'invoke_subagent']);

// Structured code-review report tool. CamelCase names normalize to reportfindings;
// snake_case aliases keep custom integrations compatible with the same renderer.
export const REPORT_FINDINGS_TOOL_NAMES = new Set(['reportfindings', 'report_findings']);

// Task management tools (new structured Task API)
export const TASK_MANAGE_TOOL_NAMES = new Set(['taskcreate', 'taskupdate', 'taskget', 'tasklist']);

/**
 * Tools that only report a plan snapshot: they feed the todo panel and must not
 * leave a residual tool card. `update_steps` is the agy (Antigravity) name whose
 * `steps[]` array replaces the previous list, the same contract as `update_plan`.
 */
export function isPlanToolName(toolName: string | undefined): boolean {
  if (!toolName) return false;
  const normalized = normalizeToolName(toolName);
  return normalized === 'todowrite' || normalized === 'update_plan' || normalized === 'update_steps';
}

// Internal orchestration tools that may be useful during streaming but should
// not remain as residual tool cards after the final answer is complete.
export const TRANSIENT_INTERNAL_TOOL_NAMES = new Set([
  'list_mcp_resources',
  'list_mcp_resource_templates',
  'read_mcp_resource',
  'parallel',
  'multi_tool_use.parallel',
]);

// File modification tools (StatusPanel Edits tab / rewind — includes write + MultiEdit)
export const FILE_MODIFY_TOOL_NAMES = new Set([
  'write',
  'write_file',
  'edit',
  'edit_file',
  // agy (Antigravity) chunk-replacement edits: TargetFile + ReplacementChunks[].
  'replace_file_content',
  'multi_replace_file_content',
  'replace_string',
  'write_to_file',
  'notebookedit',
  'create_file',
  'multiedit',
  // Grok / Cursor-style names (UI often shows "Search Replace")
  'search_replace',
  'searchreplace',
  'str_replace',
  'strreplace',
  'apply_patch',
  'file_change',
  // JetBrains MCP server; its current edit tool is apply_patch above
  'create_new_file',
  'replace_text_in_file',
]);

/**
 * Normalize tool names for set membership checks.
 * - lowercases
 * - strips MCP prefix mcp__server__tool → tool
 * - spaces / hyphens → underscores ("Search Replace" → "search_replace")
 * Does NOT split camelCase (TaskCreate stays "taskcreate") so existing sets keep working.
 */
export function normalizeToolName(toolName: string): string {
  const lower = toolName.toLowerCase().trim().replace(/^(?:tools|functions|collaboration)\./, '');
  const mcpMatch = /^mcp__.+?__(.+)$/.exec(lower);
  const base = mcpMatch ? mcpMatch[1] : lower;
  return base.replace(/[\s-]+/g, '_');
}

/**
 * Check if a tool name matches a set of tool names (case-insensitive)
 */
export function isToolName(toolName: string | undefined, toolSet: Set<string>): boolean {
  return toolName !== undefined && toolSet.has(normalizeToolName(toolName));
}

export function isTransientInternalToolName(toolName: string | undefined): boolean {
  if (!toolName) return false;
  const lower = toolName.toLowerCase();
  return TRANSIENT_INTERNAL_TOOL_NAMES.has(lower) || TRANSIENT_INTERNAL_TOOL_NAMES.has(normalizeToolName(lower));
}

// Match native agy names and ACP titles before normalization strips MCP namespaces.
const AGY_TASK_CONTROL = /^manage[ _-]task$/i;

export function agyTaskAction(provider: string | undefined, name?: string, input?: Record<string, unknown>): string | undefined {
  if (provider !== 'gemini' || !name || !AGY_TASK_CONTROL.test(name) || input?.server) return undefined;
  const action = input?.Action ?? input?.action;
  return typeof action === 'string' ? action.toLowerCase() : '';
}

export function agyTaskId(input?: Record<string, unknown>): string | undefined {
  const value = input?.TaskId ?? input?.taskId ?? input?.task_id;
  return typeof value === 'string' ? value.trim() || undefined : undefined;
}

/**
 * Whether a content block is a tool_use that renders nothing in the message
 * list (plan snapshots, TaskCreate, polling, local Promise computations,
 * and transient internal tools once streaming ends). Mirrors the null-return branches in ContentBlockRenderer so
 * callers can filter such blocks before rendering - their arrival otherwise
 * re-renders the message and shifts the streaming thinking block's last-block
 * status, which flickered the thinking block. Pass the message's streaming
 * flag so the transient-internal branch matches the renderer's behavior.
 */
export function isNonRenderedToolUse(
  block: { type?: string; name?: string; input?: unknown },
  isStreaming: boolean,
): boolean {
  if (block.type !== 'tool_use') return false;
  const toolName = normalizeToolName(block.name ?? '');
  if (toolName === 'subagentactivity' || toolName === 'sub_agent_activity') return true;
  if (toolName === 'write_stdin') return true;
  // Local Promise bookkeeping has no tool action to display or include in command batches.
  if (toolName === 'promise.resolve') return true;
  if (toolName === 'exec' && block.input && typeof block.input === 'object') {
    const input = block.input as Record<string, unknown>;
    const script = input.code ?? input.patch ?? input.script;
    if (typeof script === 'string' && isPollingOnlyScript(script)) return true;
  }
  if (isPlanToolName(toolName) || TASK_MANAGE_TOOL_NAMES.has(toolName)) {
    return true;
  }
  if (!isStreaming && isTransientInternalToolName(block.name)) {
    return true;
  }
  return false;
}
