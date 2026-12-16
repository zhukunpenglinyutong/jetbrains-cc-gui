import { describe, it, expect } from 'vitest';
import { groupBlocks } from './groupBlocks';
import type { ClaudeContentBlock } from '../../types';

const tool = (id: string, name: string): ClaudeContentBlock => ({ type: 'tool_use', id, name, input: {} });
const text = (value: string): ClaudeContentBlock => ({ type: 'text', text: value });

it('keeps original offsets and block identities across mixed tool runs and agent boundaries', () => {
  const blocks: ClaudeContentBlock[] = [
    tool('1', 'mcp__ide__Read'), tool('2', 'read-file'),
    tool('3', 'Search'), tool('4', 'Glob'),
    tool('5', 'functions.exec_command'), tool('6', 'shell_command'),
    tool('7', 'Search Replace'), tool('8', 'apply_patch'),
    tool('9', 'unknown'), tool('10', 'unknown'),
    tool('11', 'Agent'), tool('12', 'unknown'), tool('13', 'Read'),
    { type: 'thinking', thinking: 'plan' }, tool('14', 'Read'),
  ];
  const groups = groupBlocks(blocks);
  expect(groups.map(g => [g.type, g.type === 'single' ? g.originalIndex : g.startIndex])).toEqual([
    ['activity', 0], ['edit_group', 6],
    ['single', 8], ['single', 9], ['agent_group', 10], ['single', 13], ['activity', 14],
  ]);
  const flattened = groups.flatMap(g => g.type === 'single' ? [g.block]
    : g.type === 'agent_group' ? [g.agentBlock, ...g.followingBlocks] : g.blocks);
  expect(flattened).toHaveLength(blocks.length);
  flattened.forEach((block, index) => expect(block).toBe(blocks[index]));
});

describe('groupBlocks - Codex edits', () => {
  it('batches native changes and namespaced patches with Claude edits', () => {
    const blocks = [tool('p1', 'functions.apply_patch'), tool('p2', 'file_change'), tool('e1', 'Edit')];
    expect(groupBlocks(blocks)).toEqual([{ type: 'edit_group', blocks, startIndex: 0 }]);
  });

  it.each(['patch', 'code', 'script'])('does not count a retained exec wrapper in %s as a shell command', field => {
    const blocks: ClaudeContentBlock[] = [
      tool('preview', 'apply_patch'),
      { type: 'tool_use', id: 'wrapper', name: 'functions.exec', input: { [field]: 'await tools.apply_patch(dynamic)' } },
      { type: 'tool_use', id: 'shell', name: 'exec', input: { command: 'pwd' } },
      tool('native', 'functions.exec_command'),
    ];
    expect(groupBlocks(blocks).map(group => group.type)).toEqual(['edit_group', 'single', 'activity']);
  });

  it('keeps a dry run between the edits that surround it', () => {
    const preview: ClaudeContentBlock = { type: 'tool_use', name: 'apply_patch', id: 'preview',
      input: { server: 'jetbrains', arguments: { dryRun: true } } };
    expect(groupBlocks([tool('a', 'Edit'), preview, tool('b', 'Edit')]).map(group => group.type))
      .toEqual(['edit_group', 'single', 'edit_group']);
  });

  it('keeps visible commentary and commands as edit batch boundaries', () => {
    const blocks = [tool('p1', 'apply_patch'), text('Check the changes'), tool('p2', 'apply_patch'), tool('c1', 'bash')];
    expect(groupBlocks(blocks).map(group => group.type)).toEqual(['edit_group', 'single', 'edit_group', 'activity']);
  });
});

describe('groupBlocks - restored Codex command batches', () => {
  it('renders replayed shell commands as one inline activity group', () => {
    const blocks: ClaudeContentBlock[] = [
      {
        type: 'tool_use',
        id: 'codex_exec_call_0',
        name: 'bash',
        input: { command: 'first', description: 'Run powershell.exe' },
      },
      {
        type: 'tool_use',
        id: 'codex_exec_call_1',
        name: 'bash',
        input: { command: 'second', description: 'Run powershell.exe' },
      },
      {
        type: 'tool_use',
        id: 'codex_exec_call_2',
        name: 'bash',
        input: { command: 'third', description: 'Run powershell.exe' },
      },
    ];

    const grouped = groupBlocks(blocks);

    expect(grouped).toHaveLength(1);
    expect(grouped[0]).toMatchObject({
      type: 'activity',
      blocks,
      startIndex: 0,
    });
  });
});

describe('groupBlocks – agent group absorption', () => {
  it('absorbs following tool_use blocks into the agent group until a text boundary', () => {
    const blocks = [tool('a1', 'Task'), tool('r1', 'Read'), tool('e1', 'Edit'), text('done')];
    const grouped = groupBlocks(blocks);

    expect(grouped).toHaveLength(2);
    const agent = grouped[0];
    expect(agent.type).toBe('agent_group');
    if (agent.type === 'agent_group') {
      expect(agent.agentBlock).toBe(blocks[0]);
      expect(agent.followingBlocks).toEqual([blocks[1], blocks[2]]);
    }
    expect(grouped[1]).toMatchObject({ type: 'single' });
  });

  it('groups invoke_subagent as an agent tool and absorbs a following edit', () => {
    const blocks = [tool('s1', 'invoke_subagent'), tool('e1', 'Edit'), text('done')];
    const grouped = groupBlocks(blocks);

    expect(grouped).toHaveLength(2);
    const agent = grouped[0];
    expect(agent.type).toBe('agent_group');
    if (agent.type === 'agent_group') {
      expect(agent.agentBlock).toBe(blocks[0]);
      expect(agent.followingBlocks).toEqual([blocks[1]]);
    }
    expect(grouped[1]).toMatchObject({ type: 'single' });
  });

  it('produces identical groups for the full snapshot regardless of completion state (live vs history-reload parity)', () => {
    // groupBlocks is now a pure function of `blocks` only. The previous frozen-count
    // logic depended on streaming-observed state, so reloaded agent groups dropped all
    // their absorbed children. Re-running on the same input must be deterministic AND
    // still absorb the following tool_use blocks.
    const blocks = [tool('a1', 'Task'), tool('r1', 'Read'), tool('b1', 'Bash')];
    const first = groupBlocks(blocks);
    const second = groupBlocks(blocks);
    expect(second).toEqual(first);

    const agent = first[0];
    expect(agent.type).toBe('agent_group');
    if (agent.type === 'agent_group') {
      expect(agent.followingBlocks).toEqual([blocks[1], blocks[2]]);
    }
  });

  it('starts a new agent group when another agent tool appears', () => {
    const blocks = [tool('a1', 'Task'), tool('r1', 'Read'), tool('a2', 'Task')];
    const grouped = groupBlocks(blocks);

    expect(grouped.map((g) => g.type)).toEqual(['agent_group', 'agent_group']);
    const g0 = grouped[0];
    if (g0.type === 'agent_group') expect(g0.followingBlocks).toEqual([blocks[1]]);
    const g1 = grouped[1];
    if (g1.type === 'agent_group') expect(g1.followingBlocks).toEqual([]);
  });

  it('ends the agent group at a non-tool block and processes it normally', () => {
    const blocks = [tool('a1', 'Task'), text('hello'), tool('r1', 'Read')];
    const grouped = groupBlocks(blocks);

    expect(grouped.map((g) => g.type)).toEqual(['agent_group', 'single', 'activity']);
    const g0 = grouped[0];
    if (g0.type === 'agent_group') expect(g0.followingBlocks).toEqual([]);
  });
});
