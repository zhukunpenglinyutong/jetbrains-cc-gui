import { createContext } from 'react';
import type { ClaudeContentBlock, ClaudeMessage, ToolResultBlock } from '../../types';
import type { BackgroundTask } from '../../utils/backgroundTasks';
import { extractResultText } from '../../utils/subagentResult';
import { agyTaskAction, agyTaskId } from '../../utils/toolConstants';
import { groupBlocks, type ToolBlock, visibleBlocks, type ActivityGroup, type EditGroup, type GroupedBlock } from './groupBlocks';

// Session-local choices survive a streaming fragment moving into a merged
// message. Only explicit user clicks write to this cache.
export const ActivityChoices = createContext<Map<string, boolean> | null>(null);

export interface AssistantLayout {
  blocks: ClaudeContentBlock[];
  visible: ClaudeContentBlock[];
  groups: GroupedBlock[];
}

type TaskStatuses = ReadonlyMap<string, BackgroundTask['status']>;

// Only suppress a receipt when the panel already shows all of it. A list
// may include finished jobs or output that the live snapshot never carries.
function repeatsLiveStatus(result: ToolResultBlock, statuses: TaskStatuses, taskId?: string): boolean {
  if (Array.isArray(result.content) && result.content.some(item => item?.type !== 'text')) return false;
  const lines = extractResultText(result)?.split('\n').map(line => line.trim()).filter(Boolean);
  if (!lines?.length) return false;
  for (let index = 0; index < lines.length; index++) {
    const named = /^Task:\s*(.+)$/i.exec(lines[index]);
    if (named && taskId && named[1] !== taskId) return false;
    const id = named?.[1] ?? taskId;
    if (named) index++;
    const status = /^(?:Status:\s*|still )?(running|waiting)$/i.exec(lines[index])?.[1];
    if (!id || !status || statuses.get(id) !== status.toLowerCase()) return false;
  }
  return true;
}

export function assistantLayout(
  blocks: ClaudeContentBlock[], streaming: boolean, provider?: string,
  resultFor?: (block: ToolBlock) => ToolResultBlock | null | undefined, taskStatuses?: TaskStatuses,
): AssistantLayout {
  let visible = visibleBlocks(blocks, streaming);
  if (provider === 'gemini') {
    visible = visible.filter(block => {
      if (block.type !== 'tool_use') return true;
      const action = agyTaskAction(provider, block.name, block.input);
      if (action === undefined || (action && action !== 'list' && action !== 'status')) return true;
      const result = resultFor?.(block);
      if (result?.is_error) return true;
      if (!result?.content?.length) return false;
      const id = agyTaskId(block.input);
      if (!taskStatuses || !action || (action === 'status' && !id)) return true;
      return !repeatsLiveStatus(result, taskStatuses, id);
    });
  }
  return { blocks, visible, groups: groupBlocks(visible, provider) };
}

function sameTurn(a: ClaudeMessage, b: ClaudeMessage): boolean {
  const left = typeof a.raw === 'object' ? a.raw : undefined;
  const right = typeof b.raw === 'object' ? b.raw : undefined;
  if (left?.codexTurnId || right?.codexTurnId) {
    return !!left?.codexThreadId && left.codexThreadId === right?.codexThreadId && left.codexTurnId === right?.codexTurnId;
  }
  // updateMessages can stamp only the last assistant fragment. The human
  // prompt still delimits the turn; two different explicit IDs never join.
  return a.__turnId == null || b.__turnId == null || a.__turnId === b.__turnId;
}

// Projection only. Never merge message identities, receipts, footers or copy targets.
// A paragraph ends the run, but does not advance the last expanded group.
export function activityTimeline(
  messages: ClaudeMessage[], offset: number,
  layoutFor: (message: ClaudeMessage, index: number) => AssistantLayout,
) {
  const layouts = new Map<number, AssistantLayout>();
  let latest: number | undefined;
  // Standalone calls may still be running even if the turn has no grouped activity.
  let turnStart: number | undefined;
  let tail: { group: ActivityGroup | EditGroup; owner: number } | undefined;
  let previous: ClaudeMessage | undefined;
  messages.forEach((message, index) => {
    const row = index + offset;
    if (message.type !== 'assistant') {
      tail = undefined;
      previous = undefined;
      turnStart = undefined;
      return;
    }
    if (previous && !sameTurn(previous, message)) {
      tail = undefined;
      turnStart = undefined;
      previous = undefined;
    }
    turnStart ??= row;
    if (!previous || message.__turnId != null) previous = message;
    const layout = layoutFor(message, row);
    layouts.set(row, layout);
    for (const group of layout.groups) {
      if (group.type === 'single' || group.type === 'agent_group') {
        tail = undefined;
        continue;
      }
      if (tail?.group.type === group.type) {
        // Copy on first extension only. Cached row layouts are immutable.
        if (!tail.group.sourceIndexes) {
          const ownerIndex = tail.owner;
          const owner = layouts.get(ownerIndex)!;
          const joined = { ...tail.group, blocks: [...tail.group.blocks],
            sourceIndexes: tail.group.blocks.map(() => ownerIndex) };
          layouts.set(ownerIndex, { ...owner, groups: [...owner.groups.slice(0, -1), joined] });
          tail.group = joined;
        }
        for (const block of group.blocks) {
          tail.group.blocks.push(block);
          tail.group.sourceIndexes!.push(row);
        }
        layouts.set(row, { ...layout, groups: layout.groups.slice(1) });
      } else {
        tail = { group, owner: row };
      }
      latest = tail.owner;
    }
  });
  return { layouts, latest, live: turnStart };
}
