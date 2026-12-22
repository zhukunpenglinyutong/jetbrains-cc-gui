import { createContext } from 'react';
import type { ClaudeContentBlock, ClaudeMessage } from '../../types';
import { groupBlocks, visibleBlocks, type ActivityGroup, type EditGroup, type GroupedBlock } from './groupBlocks';

// Session-local choices survive a streaming fragment moving into a merged
// message. Only explicit user clicks write to this cache.
export const ActivityChoices = createContext<Map<string, boolean> | null>(null);

export interface AssistantLayout {
  blocks: ClaudeContentBlock[];
  visible: ClaudeContentBlock[];
  groups: GroupedBlock[];
}

export interface QuestionCall {
  id: string;
  row: number;
  blockIndex: number;
}

type AskUserQuestionGroup = {
  type: 'single';
  originalIndex: number;
  block: Extract<ClaudeContentBlock, { type: 'tool_use' }> & { id: string };
};

export function isAskUserQuestionGroup(group: GroupedBlock): group is AskUserQuestionGroup {
  return group.type === 'single' && group.block.type === 'tool_use'
    && group.block.name === 'AskUserQuestion' && Boolean(group.block.id);
}

export function assistantLayout(blocks: ClaudeContentBlock[], streaming: boolean): AssistantLayout {
  const visible = visibleBlocks(blocks, streaming);
  return { blocks, visible, groups: groupBlocks(visible) };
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
  const questions: QuestionCall[] = [];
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
      if (isAskUserQuestionGroup(group)) {
        questions.push({ id: group.block.id, row, blockIndex: group.originalIndex });
      }
      if (group.type !== 'activity' && group.type !== 'edit_group') {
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
  return { layouts, latest, live: turnStart, questions };
}
