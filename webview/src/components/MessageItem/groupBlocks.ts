import type { ClaudeContentBlock } from '../../types';
import {
  AGENT_TOOL_NAMES, BASH_TOOL_NAMES, FILE_MODIFY_TOOL_NAMES, READ_TOOL_NAMES,
  REPORT_FINDINGS_TOOL_NAMES, SEARCH_TOOL_NAMES, normalizeToolName, isNonRenderedToolUse, agyTaskAction,
} from '../../utils/toolConstants';
import { isDryRun } from '../../utils/mcpFileToolInput';
import { shouldRevealThinking } from '../../utils/thinkingVisibility';

export type ToolBlock = Extract<ClaudeContentBlock, { type: 'tool_use' }>;
export type ActivityKind = 'command' | 'search' | 'read' | 'image';
export type ActivityGroup = {
  type: 'activity';
  blocks: ToolBlock[];
  startIndex: number;
  // Only needed when one visual group spans multiple assistant rows.
  sourceIndexes?: number[];
};

export type EditGroup = Omit<ActivityGroup, 'type'> & { type: 'edit_group' };

export type GroupedBlock =
  | { type: 'single'; block: ClaudeContentBlock; originalIndex: number; taskAction?: string }
  | ActivityGroup
  | EditGroup
  | { type: 'agent_group'; agentBlock: ToolBlock; followingBlocks: ToolBlock[]; startIndex: number };

export function groupSlotIndex(grouped: GroupedBlock): number {
  return grouped.type === 'single' ? grouped.originalIndex : grouped.startIndex;
}

export function groupToolBlocks(grouped: GroupedBlock): ToolBlock[] {
  if (grouped.type === 'single') return grouped.block.type === 'tool_use' ? [grouped.block] : [];
  if (grouped.type === 'agent_group') return [grouped.agentBlock, ...grouped.followingBlocks];
  return grouped.blocks;
}

const commands = new Set([...BASH_TOOL_NAMES, 'shell', 'exec', 'run_shell_command', 'terminal', 'execute_bash', 'execute_terminal_command']);
const searches = new Set([...SEARCH_TOOL_NAMES, 'websearch', 'web_search', 'webfetch', 'web_fetch',
  'search_text', 'search_regex', 'search_file', 'search_symbol', 'search_code', 'search_content', 'list_directory', 'ls', 'ripgrep', 'find_files']);
const reads = new Set([...READ_TOOL_NAMES, 'readfile', 'readmediafile', 'read_text_file', 'get_file_text_by_path']);
const images = new Set(['imageview', 'image_view', 'view_image', 'viewimage', 'read_image', 'open_image']);
const standalone = new Set([...REPORT_FINDINGS_TOOL_NAMES, 'codex_user_input', 'request_user_input',
  'ask_user_question', 'askuserquestion', 'ask_question', 'exitplanmode', 'enterplanmode']);

export function activityKind(name: string): ActivityKind | undefined {
  if (commands.has(name)) return 'command';
  if (searches.has(name)) return 'search';
  if (reads.has(name)) return 'read';
  if (images.has(name)) return 'image';
}

export function visibleBlocks(blocks: ClaudeContentBlock[], streaming: boolean) {
  return blocks.filter(block => shouldRevealThinking(block) && !isNonRenderedToolUse(block, streaming)
    && (block.type !== 'text' || !!block.text?.trim()));
}

// Only visible boundaries split runs. Keep specialized, interactive tools reachable.
export function groupBlocks(blocks: ClaudeContentBlock[], provider?: string): GroupedBlock[] {
  const groups: GroupedBlock[] = [];
  blocks.forEach((block, index) => {
    if (block.type !== 'tool_use') {
      groups.push({ type: 'single', block, originalIndex: index });
      return;
    }
    const name = normalizeToolName(block.name ?? '');
    const previous = groups.at(-1);
    const taskAction = agyTaskAction(provider, block.name, block.input);
    if (taskAction !== undefined) {
      // Failed actions must remain inspectable even after an agent call.
      groups.push({ type: 'single', block, originalIndex: index, taskAction });
    } else if (AGENT_TOOL_NAMES.has(name)) {
      groups.push({ type: 'agent_group', agentBlock: block, followingBlocks: [], startIndex: index });
    } else if (previous?.type === 'agent_group' && !standalone.has(name)) {
      previous.followingBlocks.push(block);
    } else if (FILE_MODIFY_TOOL_NAMES.has(name)) {
      // A preview must stay between adjacent edits, including across assistant rows.
      if (isDryRun(block.input)) {
        groups.push({ type: 'single', block, originalIndex: index });
        return;
      }
      if (previous?.type === 'edit_group') previous.blocks.push(block);
      else groups.push({ type: 'edit_group', blocks: [block], startIndex: index });
    } else if (name === 'exec' && typeof (block.input?.code ?? block.input?.patch ?? block.input?.script) === 'string') {
      // Retained Codex scripts have their own receipt, separate from any projected edits.
      groups.push({ type: 'single', block, originalIndex: index });
    } else if (activityKind(name)) {
      if (previous?.type === 'activity') previous.blocks.push(block);
      else groups.push({ type: 'activity', blocks: [block], startIndex: index });
    } else {
      groups.push({ type: 'single', block, originalIndex: index });
    }
  });
  return groups;
}
