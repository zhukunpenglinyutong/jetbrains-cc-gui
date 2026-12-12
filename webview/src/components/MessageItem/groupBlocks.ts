import type { ClaudeContentBlock } from '../../types';
import {
  AGENT_TOOL_NAMES,
  BASH_TOOL_NAMES,
  EDIT_TOOL_NAMES,
  READ_TOOL_NAMES,
  SEARCH_TOOL_NAMES,
  normalizeToolName,
} from '../../utils/toolConstants';

type ToolBlock = Extract<ClaudeContentBlock, { type: 'tool_use' }>;
type BatchType = 'read_group' | 'edit_group' | 'bash_group' | 'search_group';

export type GroupedBlock =
  | { type: 'single'; block: ClaudeContentBlock; originalIndex: number }
  | { type: BatchType; blocks: ToolBlock[]; startIndex: number }
  | { type: 'agent_group'; agentBlock: ToolBlock; followingBlocks: ToolBlock[]; startIndex: number };

function batchType(name: string): BatchType | undefined {
  if (READ_TOOL_NAMES.has(name)) return 'read_group';
  if (EDIT_TOOL_NAMES.has(name)) return 'edit_group';
  if (BASH_TOOL_NAMES.has(name)) return 'bash_group';
  if (SEARCH_TOOL_NAMES.has(name)) return 'search_group';
}

// Group by adjacency alone so streaming and restored messages render identically.
export function groupBlocks(blocks: ClaudeContentBlock[]): GroupedBlock[] {
  const groups: GroupedBlock[] = [];
  blocks.forEach((block, index) => {
    if (block.type !== 'tool_use') {
      groups.push({ type: 'single', block, originalIndex: index });
      return;
    }

    const name = normalizeToolName(block.name ?? '');
    const previous = groups.at(-1);
    if (AGENT_TOOL_NAMES.has(name)) {
      groups.push({ type: 'agent_group', agentBlock: block, followingBlocks: [], startIndex: index });
    } else if (previous?.type === 'agent_group') {
      // Agents absorb every subsequent tool until another agent or a non-tool block.
      previous.followingBlocks.push(block);
    } else {
      const type = batchType(name);
      if (!type) {
        groups.push({ type: 'single', block, originalIndex: index });
      } else if (previous?.type === type) {
        previous.blocks.push(block);
      } else {
        groups.push({ type, blocks: [block], startIndex: index });
      }
    }
  });
  return groups;
}
