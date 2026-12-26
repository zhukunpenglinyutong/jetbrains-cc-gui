import { act, fireEvent, render, screen, cleanup } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ComponentProps } from 'react';
import EditToolBlock from './EditToolBlock';
import EditToolGroupBlock from './EditToolGroupBlock';
import { computeDiff } from './EditDiffView';
import { openFile, refreshFile, showDiff, showMultiEditDiff } from '../../utils/bridge';
import {
  EDIT_GROUP_COLLAPSED_KEY,
  editGroupCollapsePreference,
} from '../../utils/editGroupCollapsePreference';
import {
  BASH_GROUP_COLLAPSED_KEY,
  bashGroupCollapsePreference,
} from '../../utils/bashGroupCollapsePreference';
import {
  TOOL_ACTIVITY_EXPANDED_KEY,
  toolActivityExpandPreference,
} from '../../utils/toolActivityExpandPreference';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) => {
      if (key === 'tools.editGroupProgress') {
        return `${options?.completed}/${options?.total} finished`;
      }
      if (key === 'tools.editGroupFailed') {
        return `Failed: ${options?.count}`;
      }
      return key;
    },
  }),
}));
vi.mock('../../hooks/useIsToolDenied', () => ({ useIsToolDenied: () => false }));
vi.mock('../../hooks/useResolvedFileLinkTooltip', () => ({ useResolvedFileLinkTooltip: () => ({}) }));
vi.mock('../../utils/bridge', () => ({
  openFile: vi.fn(), refreshFile: vi.fn(), showDiff: vi.fn(), showMultiEditDiff: vi.fn(),
}));

const patch = '*** Begin Patch\n*** Add File: a.ts\n+new file\n*** Update File: b.ts\n*** Move to: moved.ts\n@@\n-old line\n+new line\n*** End Patch';
const success = { type: 'tool_result' as const, content: 'Success' };

describe('shared edit batches', () => {
  beforeEach(() => { vi.clearAllMocks(); localStorage.clear(); });
  afterEach(cleanup);

  const chunkedEdit = {
    name: 'multi_replace_file_content',
    input: { TargetFile: 'a.ts', ReplacementChunks: [
      { TargetContent: 'old first chunk', ReplacementContent: 'new first chunk' },
      { TargetContent: 'old second chunk', ReplacementContent: 'new second chunk' },
    ] },
    result: success,
    toolId: 'agy-edit',
  };

  it('shows the body of a JetBrains MCP create_new_file instead of its raw arguments', () => {
    const input = { pathInProject: 'docs/new.md', text: '# Title\nhello\n' };
    const { container } = render(<EditToolBlock items={[
      { name: 'mcp__jetbrains__create_new_file', input, result: success, toolId: 'mcp-new' },
    ]} />);
    expect(container.querySelector('.edit-stats')?.textContent).toBe('+2');
    fireEvent.click(container.querySelector('.edit-line')!);
    expect(container.querySelector('.edit-preview')?.textContent).toContain('# Title');
    expect(container.querySelector('.edit-preview')?.textContent).not.toContain('pathInProject');
  });

  it.each(['input', 'patch'])('renders a Codex MCP patch from arguments.%s with project-relative moves', field => {
    const input = { server: 'jetbrains', arguments: { [field]: patch, projectPath: '/proj' } };
    const { container } = render(<EditToolBlock items={[{ name: 'apply_patch', input, result: success }]} />);
    expect([...container.querySelectorAll('.clickable-file')].map(node => node.textContent)).toEqual(['a.ts', 'moved.ts']);
    expect(screen.getByTitle('tools.patchKind.move: /proj/b.ts → /proj/moved.ts')).toBeTruthy();
    fireEvent.click(screen.getByText('moved.ts', { selector: '.clickable-file' }));
    expect(openFile).toHaveBeenCalledWith('/proj/moved.ts', undefined, undefined);
    fireEvent.click(container.querySelectorAll('.edit-line')[1]);
    expect(screen.getByText('new line')).toBeTruthy();
    expect(refreshFile).toHaveBeenCalledWith('/proj/a.ts');
    expect(showDiff).not.toHaveBeenCalled();
  });

  it('ignores status arguments on a flat MCP patch until its receipt arrives', () => {
    const item = { name: 'mcp__jetbrains__apply_patch', toolId: 'flat', input: { patch, status: 'completed' } };
    const { container, rerender } = render(<EditToolBlock items={[item]} />);
    expect(container.querySelectorAll('.edit-line .pending')).toHaveLength(2);
    expect(refreshFile).not.toHaveBeenCalled();
    rerender(<EditToolBlock items={[{ ...item, input: { patch, status: 'failed' }, result: success }]} />);
    expect(container.querySelectorAll('.edit-line .completed')).toHaveLength(2);
    expect(refreshFile).toHaveBeenCalledTimes(2);
  });

  it.each(['next', 'first', undefined])('refreshes on a later call (%s), but not on replay', toolId => {
    const input = { server: 'jetbrains', arguments: { pathInProject: 'a.ts', projectPath: '/proj', oldText: 'a', newText: 'b' } };
    const first = { name: 'replace_text_in_file', input, toolId: toolId && 'first', result: success };
    const next = { ...first, toolId };
    const { rerender } = render(<EditToolBlock items={[first, { ...next, result: null }]} />);
    expect(refreshFile).toHaveBeenCalledExactlyOnceWith('/proj/a.ts');
    rerender(<EditToolBlock items={[first, next]} />);
    rerender(<EditToolBlock items={[first, next]} />);
    expect(refreshFile).toHaveBeenCalledTimes(2);
  });

  it('coalesces completed calls by the same path key as the edit row', () => {
    const items = ['src/a.ts', 'src\\a.ts'].map((path, index) => ({
      name: 'edit_file', input: { path, oldText: 'before', newText: 'after' }, toolId: String(index), result: success,
    }));
    const { container, rerender } = render(<EditToolBlock items={items} />);
    expect(container.querySelectorAll('.edit-line')).toHaveLength(1);
    rerender(<EditToolBlock items={[...items]} />);
    expect(refreshFile).toHaveBeenCalledTimes(1);
  });

  it('batches wrapped file tools without treating a dry run or failed patch as applied', () => {
    const wrap = (args: Record<string, unknown>) => ({ server: 'jetbrains', arguments: { projectPath: '/proj', ...args } });
    const { container } = render(<EditToolBlock items={[
      { name: 'create_new_file', input: wrap({ pathInProject: 'new.ts', text: 'created' }), result: success },
      { name: 'replace_text_in_file', input: wrap({ pathInProject: 'edit.ts', oldText: 'old', newText: 'new' }), result: success },
      { name: 'apply_patch', input: wrap({ input: patch, dryRun: true }), result: success },
      { name: 'apply_patch', input: wrap({ input: patch }), result: { ...success, is_error: true, content: 'rejected' } },
    ]} />);
    expect(container.querySelectorAll('.edit-line .completed')).toHaveLength(2);
    expect(container.querySelectorAll('.edit-line .error')).toHaveLength(2);
    expect(container.querySelectorAll('.inline-tool')).toHaveLength(1);
    expect(container.querySelector('.inline-tool .task-header')?.textContent).toContain('tools.previewOnly');
    expect(refreshFile).toHaveBeenCalledTimes(2);
    expect(refreshFile).toHaveBeenCalledWith('/proj/new.ts');
    expect(refreshFile).toHaveBeenCalledWith('/proj/edit.ts');
    fireEvent.click(container.querySelectorAll('.edit-line')[2]);
    expect(screen.getByText('rejected')).toBeTruthy();
  });

  it.each([0, 1])('excludes failed attempt %i from both totals but labels its preview', failed => {
    const items = [0, 1].map(index => ({
      name: 'apply_patch', toolId: String(index), result: index === failed ? { ...success, is_error: true, content: 'rejected' } : success,
      input: { server: 'jetbrains', arguments: { projectPath: '/proj',
        patch: '*** Begin Patch\n*** Update File: same.ts\n@@\n-a\n+b' + index + '\n*** End Patch' } },
    }));
    const { container } = render(<EditToolBlock items={items} />);
    expect([...container.querySelectorAll('.edit-stats')].map(node => node.textContent)).toEqual(['+1-1', '+1-1']);
    fireEvent.click(container.querySelector('.edit-line-toggle')!);
    expect(screen.getByText('tools.bashGroupOutputFailed')).toBeTruthy();
    expect(screen.getByText('rejected')).toBeTruthy();
    expect(refreshFile).toHaveBeenCalledExactlyOnceWith('/proj/same.ts');
  });

  it('previews every recorded chunk in a single agy edit card', () => {
    render(<EditToolBlock items={[chunkedEdit]} />);
    fireEvent.click(screen.getByTitle('tools.diffButton'));
    expect(screen.getByText('new first chunk')).toBeTruthy();
    expect(screen.getByText('new second chunk')).toBeTruthy();
    expect(showDiff).not.toHaveBeenCalled();
  });

  it('does not preview a missing Replacement as a deletion while inputs are enriched', () => {
    const partial = { name: 'edit_file', input: { Path: 'a.ts', Target: 'before' }, toolId: 'partial' };
    const { container, rerender } = render(<EditToolBlock items={[partial]} />);
    expect(container.querySelector('.edit-file-card')).toBeNull();
    rerender(<EditToolBlock items={[partial, { ...partial, toolId: 'other', input: { Path: 'b.ts', Target: 'before' } }]} />);
    expect(container.querySelector('.task-header')?.textContent).not.toContain('-1');
    expect(container.querySelector('.task-header')?.textContent).not.toContain('-2');
  });

  it('distinguishes a missing side from an explicit empty string when a replacement streams in', () => {
    const input = { file_path: 'total.ts', new_string: 'return sum;' };
    const { container, rerender } = render(<EditToolBlock items={[{ name: 'search_replace', input }]} />);
    expect(container.querySelector('.edit-stats')).toBeNull();
    rerender(<EditToolBlock items={[{ name: 'search_replace', input: { ...input, old_string: '' } }]} />);
    expect(container.querySelector('.edit-stats')?.textContent).toBe('+1');
  });

  it('shows every edit and only adds parent folders to duplicate file names', () => {
    const { container } = render(<EditToolBlock items={[
      { name: 'edit_file', input: { file_path: 'src/cart/Coupon.vue', edits: [
        { oldText: 'first', newText: 'first update' }, { oldText: 'second', newText: 'second update' },
      ] }, result: success },
      { name: 'Edit', input: { file_path: 'src/pay/Coupon.vue', old_string: 'a', new_string: 'b' }, result: success },
      { name: 'Edit', input: { file_path: 'src/pay/Total.java', old_string: 'a', new_string: 'b' }, result: success },
    ]} />);
    expect([...container.querySelectorAll('.clickable-file')].map(node => node.textContent))
      .toEqual(['cart/Coupon.vue', 'pay/Coupon.vue', 'Total.java']);
    fireEvent.click(container.querySelector('.edit-line')!);
    expect(screen.getByText('first update')).toBeTruthy();
    expect(screen.getByText('second update')).toBeTruthy();
  });

  it('keeps all chunks and failed write output available in a batch', () => {
    const { container } = render(<EditToolBlock items={[
      chunkedEdit,
      { name: 'write_file', input: { Path: 'b.ts', Content: 'new file' }, toolId: 'agy-write',
        result: { ...success, content: 'Target already exists', is_error: true } },
    ]} />);
    const rows = container.querySelectorAll('.file-list-item');
    fireEvent.click(rows[0].querySelector('button')!);
    expect(screen.getByText('new first chunk')).toBeTruthy();
    expect(screen.getByText('new second chunk')).toBeTruthy();
    fireEvent.click(rows[1].querySelector('button')!);
    expect(screen.getByText('Target already exists')).toBeTruthy();
    expect(showDiff).not.toHaveBeenCalled();
  });

  it('previews a large replacement while retaining its unchanged boundaries', () => {
    const oldLines = ['shared start', ...Array.from({ length: 2000 }, (_, index) => `old ${index}`), 'shared end'];
    const newLines = ['shared start', ...Array.from({ length: 2000 }, (_, index) => `new ${index}`), 'shared end'];
    const diff = computeDiff(oldLines, newLines);
    expect(diff).toMatchObject({ additions: 2000, deletions: 2000 });
    expect(diff.lines[0]).toEqual({ type: 'unchanged', content: 'shared start' });
    expect(diff.lines.at(-1)).toEqual({ type: 'unchanged', content: 'shared end' });
  });

  it('batches every patch file with Claude edits and previews supplied hunks', () => {
    const { container } = render(<EditToolBlock items={[
      { name: 'apply_patch', input: { patch }, result: success, toolId: 'patch' },
      { name: 'Edit', input: { file_path: 'c.ts', old_string: 'old c', new_string: 'new c' }, result: success },
    ]} />);
    expect(screen.getByText('tools.editBatchTitle')).toBeTruthy();
    expect(screen.getByText('(3)')).toBeTruthy();
    expect(screen.getByText('+3')).toBeTruthy();
    expect(screen.getByText('-2')).toBeTruthy();
    expect(container.querySelectorAll('.file-list-item')).toHaveLength(3);
    fireEvent.click(screen.getByText('moved.ts', { selector: '.clickable-file' }));
    expect(openFile).toHaveBeenCalledWith('moved.ts', undefined, undefined);
    fireEvent.click(container.querySelectorAll('.file-list-item')[1].querySelector('button')!);
    expect(screen.getByText('old line')).toBeTruthy();
    expect(screen.getByText('new line')).toBeTruthy();
    expect(showDiff).not.toHaveBeenCalled();
    expect(refreshFile).toHaveBeenCalledWith('moved.ts');
  });

  it('shows a batch for a single native change containing multiple files', () => {
    const { container } = render(<EditToolBlock items={[{ name: 'file_change', input: { status: 'completed', changes: [
      { path: 'a.ts', kind: 'add', diff: 'native a\n' }, { path: 'b.ts', kind: 'delete', diff: 'native b\n' },
    ] } }]} />);
    expect(screen.getByText('tools.editBatchTitle')).toBeTruthy();
    expect(container.querySelectorAll('.file-list-item')).toHaveLength(2);
    expect(container.querySelectorAll('.tool-status-indicator.completed')).toHaveLength(2);
  });

  it('preserves unknown and failed outcomes and the actual error in the batch', () => {
    const { container } = render(<EditToolBlock items={[
      { name: 'apply_patch', input: { patch, status: 'unknown' }, toolId: 'unknown' },
      { name: 'file_change', input: { changes: [{ path: 'failed.ts', kind: 'update', diff: '-old\n+new' }], status: 'declined' },
        result: { ...success, is_error: true, content: 'Permission declined' }, toolId: 'failed' },
    ]} />);
    expect(container.querySelectorAll('.tool-status-indicator.unknown')).toHaveLength(2);
    expect(container.querySelectorAll('.tool-status-indicator.error')).toHaveLength(1);
    expect(refreshFile).not.toHaveBeenCalled();
    fireEvent.click(container.querySelectorAll('.file-list-item')[2].querySelector('button')!);
    expect(screen.getByText('Permission declined')).toBeTruthy();
  });

  it('retains unrecognized patches next to valid batch files', () => {
    const { container } = render(<EditToolBlock items={[
      { name: 'apply_patch', input: { patch }, toolId: 'valid' },
      { name: 'file_change', input: { changes: [{ path: 'future.ts', kind: 'future' }], status: 'completed' }, toolId: 'opaque' },
    ]} />);
    expect(container.querySelectorAll('.file-list-item')).toHaveLength(2);
    expect(screen.getByText('File Change')).toBeTruthy();
    expect(container.querySelectorAll('.tool-status-indicator.completed')).toHaveLength(1);
  });

  it('keeps the inline diff preview open when streaming rebuilds the item objects', () => {
    const makeItems = (): ComponentProps<typeof EditToolGroupBlock>['items'] => [
      { name: 'apply_patch', input: { patch }, result: success, toolId: 'patch' },
    ];
    const { container, rerender } = render(<EditToolGroupBlock items={makeItems()} />);
    fireEvent.click(container.querySelectorAll('.file-list-item')[1].querySelector('button')!);
    expect(screen.getByText('old line')).toBeTruthy();
    expect(screen.getByText('new line')).toBeTruthy();
    // A streaming update re-parses the batch: new array, new item identities.
    rerender(<EditToolGroupBlock items={makeItems()} />);
    expect(screen.getByText('old line')).toBeTruthy();
    expect(screen.getByText('new line')).toBeTruthy();
  });

  it('counts denied rows as settled in the header progress', () => {
    window.__deniedToolIds = new Set(['denied-tool']);
    try {
      const { getByRole } = render(<EditToolGroupBlock items={[
        { name: 'apply_patch', input: { patch }, result: success, toolId: 'done' },
        { name: 'Edit', input: { file_path: 'c.ts', old_string: 'old c', new_string: 'new c' }, toolId: 'denied-tool' },
      ]} />);
      // 3 rows: two patch files completed + the denied edit must not pin the
      // progress below total forever, while still reporting the failure.
      expect(getByRole('status').textContent).toContain('3/3 finished');
      expect(getByRole('status').textContent).not.toContain('Failed:');
      expect(getByRole('status').textContent).not.toContain('tools.editGroupAllCompleted');
    } finally {
      delete window.__deniedToolIds;
    }
  });
});

const items: ComponentProps<typeof EditToolGroupBlock>['items'] = [
  { name: 'Edit', input: { file_path: '/project/one.ts', old_string: 'old', new_string: 'new' } },
  { name: 'Edit', input: { file_path: '/project/two.ts', old_string: 'old', new_string: 'new' } },
];

describe('EditToolGroupBlock collapse preference', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.removeItem(EDIT_GROUP_COLLAPSED_KEY);
    localStorage.removeItem(BASH_GROUP_COLLAPSED_KEY);
    localStorage.removeItem(TOOL_ACTIVITY_EXPANDED_KEY);
  });
  afterEach(cleanup);

  it('starts older batches expanded when the expand preference is on, while collapse and manual choices win', () => {
    toolActivityExpandPreference.set(true);
    const { container } = render(<EditToolGroupBlock items={items} autoOpen={false} />);
    expect(container.querySelectorAll('.file-list-item')).toHaveLength(2);
    expect(container.querySelector('.task-header')?.getAttribute('aria-expanded')).toBe('true');

    act(() => editGroupCollapsePreference.set(true));
    expect(container.querySelector('.file-list-container')).toBeNull();
    act(() => editGroupCollapsePreference.set(false));
    expect(container.querySelectorAll('.file-list-item')).toHaveLength(2);

    fireEvent.click(container.querySelector('.task-header') as HTMLElement);
    expect(container.querySelector('.file-list-container')).toBeNull();
    expect(container.querySelector('.task-header')?.getAttribute('aria-expanded')).toBe('false');

    act(() => toolActivityExpandPreference.set(false));
    expect(container.querySelector('.file-list-container')).toBeNull();
  });

  it('keeps native patch previews available after expansion without reporting unknown outcomes as successful', () => {
    editGroupCollapsePreference.set(true);
    const { container, getByRole } = render(<EditToolGroupBlock items={[
      { name: 'apply_patch', input: { patch, status: 'unknown' }, result: success, toolId: 'patch' },
    ]} />);
    expect(container.querySelector('.file-list-container')).toBeNull();
    expect(getByRole('status').textContent).not.toContain('tools.editGroupAllCompleted');
    expect(refreshFile).not.toHaveBeenCalled();
    fireEvent.click(getByRole('button', { expanded: false }));
    expect(container.querySelectorAll('.tool-status-indicator.unknown')).toHaveLength(2);
    fireEvent.click(container.querySelectorAll('.file-list-item')[1].querySelector('button')!);
    expect(screen.getByText('old line')).toBeTruthy();
    expect(screen.getByText('new line')).toBeTruthy();
    expect(showDiff).not.toHaveBeenCalled();
  });

  it('keeps the file list expanded by default regardless of the command preference', () => {
    bashGroupCollapsePreference.set(true);
    const { container } = render(<EditToolGroupBlock items={items} />);
    expect(container.querySelectorAll('.file-list-item')).toHaveLength(2);
    expect(container.querySelector('.task-header')?.getAttribute('aria-expanded')).toBe('true');
  });

  it('starts collapsed while retaining the edit count and change totals', () => {
    editGroupCollapsePreference.set(true);
    const { container } = render(<EditToolGroupBlock items={items} />);
    expect(container.querySelector('.file-list-container')).toBeNull();
    const header = container.querySelector('.task-header');
    expect(header?.getAttribute('aria-expanded')).toBe('false');
    expect(header?.textContent).toContain('(2)');
    expect(header?.textContent).toContain('+2');
    expect(header?.textContent).toContain('-2');
  });

  it('keeps pending, failed, and successful result summaries visible while collapsed', () => {
    editGroupCollapsePreference.set(true);
    const { container, getByRole, rerender } = render(<EditToolGroupBlock items={items} />);
    expect(getByRole('status').textContent).toContain('0/2 finished');

    rerender(<EditToolGroupBlock items={[
      { ...items[0], result: { type: 'tool_result', content: 'failed', is_error: true } },
      items[1],
    ]} />);
    expect(getByRole('status').textContent).toContain('1/2 finished');
    expect(getByRole('status').textContent).not.toContain('Failed:');
    expect(container.querySelector('.edit-group-progress.error')).toBeNull();
    expect(container.querySelector('.file-list-container')).toBeNull();

    rerender(<EditToolGroupBlock items={items.map(item => ({
      ...item, result: { type: 'tool_result', content: 'failed', is_error: true },
    }))} />);
    expect(getByRole('status').textContent).toContain('2/2 finished');
    expect(getByRole('status').textContent).not.toContain('Failed:');
    expect(getByRole('status').textContent).not.toContain('tools.editGroupAllCompleted');

    rerender(<EditToolGroupBlock items={items.map(item => ({
      ...item, result: { type: 'tool_result', content: 'done' },
    }))} />);
    expect(getByRole('status').textContent).toContain('tools.editGroupAllCompleted');
    expect(container.querySelector('.edit-group-progress.error')).toBeNull();
    expect(container.querySelector('.file-list-container')).toBeNull();
  });

  it('keeps denied edits out of the collapsed summary without reporting success', () => {
    editGroupCollapsePreference.set(true);
    const { getByRole, rerender } = render(<EditToolGroupBlock items={items.map((item, index) => ({
      ...item, result: { type: 'tool_result' as const, content: 'done' }, toolId: `edit-${index}`,
    }))} />);
    expect(getByRole('status').textContent).toContain('tools.editGroupAllCompleted');

    window.__deniedToolIds = new Set(['edit-0']);
    try {
      rerender(<EditToolGroupBlock items={items.map((item, index) => ({
        ...item, result: { type: 'tool_result' as const, content: 'done' }, toolId: `edit-${index}`,
      }))} />);
      expect(getByRole('status').textContent).not.toContain('Failed:');
      expect(getByRole('status').textContent).not.toContain('tools.editGroupAllCompleted');
    } finally {
      window.__deniedToolIds = undefined;
    }
  });

  it.each(['Enter', ' '])('allows keyboard expansion and collapse with %j', (key) => {
    editGroupCollapsePreference.set(true);
    const { container, getByRole } = render(<EditToolGroupBlock items={items} />);
    const header = getByRole('button', { expanded: false });
    expect(header.tabIndex).toBe(0);
    expect(fireEvent.keyDown(header, { key })).toBe(false);
    expect(header.getAttribute('aria-expanded')).toBe('true');
    expect(container.querySelectorAll('.file-list-item')).toHaveLength(2);
    expect(fireEvent.keyDown(header, { key })).toBe(false);
    expect(header.getAttribute('aria-expanded')).toBe('false');
    expect(container.querySelector('.file-list-container')).toBeNull();

    act(() => editGroupCollapsePreference.set(false));
    expect(header.getAttribute('aria-expanded')).toBe('false');
  });

  it('separates the number of files from the number of locations', () => {
    editGroupCollapsePreference.set(true);
    const repeatedEdits = [items[0], items[0], items[0]];
    const { container } = render(<EditToolGroupBlock items={repeatedEdits} />);
    expect(container.querySelector('.tool-title-summary')?.textContent).toBe('(1)');
    expect(container.querySelector('.edit-group-header .edit-locations')?.textContent).toContain('tools.editGroupEditCount');
  });

  it('merges the edits of one file into a single row and diffs them together', () => {
    const sameFileEdits: typeof items = [
      { name: 'Edit', input: { file_path: '/project/one.md', old_string: 'a', new_string: 'b' }, result: { type: 'tool_result', content: 'done' } },
      { name: 'Edit', input: { file_path: '/project/one.md', old_string: 'c', new_string: 'd' }, result: { type: 'tool_result', content: 'done' } },
      { name: 'Edit', input: { file_path: '/project/two.ts', old_string: 'old', new_string: 'new' } },
    ];
    const { container, getByRole, getAllByTitle } = render(<EditToolGroupBlock items={sameFileEdits} />);
    // Two rows for three edit operations; the header still counts operations.
    expect(container.querySelectorAll('.file-list-item')).toHaveLength(2);
    expect(container.querySelector('.tool-title-summary')?.textContent).toBe('(2)');
    expect(container.querySelector('.edit-group-header .edit-locations')?.textContent).toContain('tools.editGroupEditCount');
    const mergedRow = container.querySelectorAll('.file-list-item')[0];
    expect(mergedRow.textContent).toContain('tools.editGroupEditCount');
    expect(mergedRow.textContent).toContain('+2');
    expect(mergedRow.textContent).toContain('-2');
    // The merged row is settled only because both of its edits are.
    expect(mergedRow.querySelector('.tool-status-indicator')?.className).toContain('completed');
    expect(getByRole('status').textContent).toContain('2/3 finished');

    fireEvent.click(getAllByTitle('tools.showDiffInIdea')[0]);
    expect(showMultiEditDiff).toHaveBeenCalledExactlyOnceWith('/project/one.md', [
      { oldString: 'a', newString: 'b', replaceAll: undefined },
      { oldString: 'c', newString: 'd', replaceAll: undefined },
    ]);
    expect(showDiff).not.toHaveBeenCalled();
    // A file edited once keeps the single-edit diff.
    fireEvent.click(getAllByTitle('tools.showDiffInIdea')[1]);
    expect(showDiff).toHaveBeenCalledExactlyOnceWith('/project/two.ts', 'old', 'new', 'tools.editPrefix');
  });

  it('keeps a merged row unsettled while one of its edits is still running or failed', () => {
    const sameFileEdits: typeof items = [
      { name: 'Edit', input: { file_path: '/project/one.md', old_string: 'a', new_string: 'b' }, result: { type: 'tool_result', content: 'done' } },
      { name: 'Edit', input: { file_path: '/project/one.md', old_string: 'c', new_string: 'd' } },
    ];
    const { container, rerender } = render(<EditToolGroupBlock items={sameFileEdits} />);
    const rowStatus = () => container.querySelector('.file-list-item .tool-status-indicator')?.className;
    expect(rowStatus()).toContain('pending');

    rerender(<EditToolGroupBlock items={[
      sameFileEdits[0],
      { ...sameFileEdits[1], result: { type: 'tool_result', content: 'denied', is_error: true } },
    ]} />);
    expect(rowStatus()).toContain('error');
    expect(container.querySelectorAll('.file-list-item')).toHaveLength(1);
  });

  it('leaves still-running edits out of a merged diff', () => {
    const { getAllByTitle } = render(<EditToolGroupBlock items={[
      { name: 'Edit', input: { file_path: '/project/one.md', old_string: 'a', new_string: 'b' }, result: { type: 'tool_result', content: 'done' } },
      { name: 'Edit', input: { file_path: '/project/one.md', old_string: 'c', new_string: 'd' }, result: { type: 'tool_result', content: 'done' } },
      { name: 'Edit', input: { file_path: '/project/one.md', old_string: 'e', new_string: 'f' } },
    ]} />);
    fireEvent.click(getAllByTitle('tools.showDiffInIdea')[0]);
    expect(showMultiEditDiff).toHaveBeenCalledExactlyOnceWith('/project/one.md', [
      { oldString: 'a', newString: 'b', replaceAll: undefined },
      { oldString: 'c', newString: 'd', replaceAll: undefined },
    ]);
  });

  it('shows a denial on the merged row as soon as the group re-renders', () => {
    const sameFileEdits: typeof items = [
      { name: 'Edit', input: { file_path: '/project/one.md', old_string: 'a', new_string: 'b' }, result: { type: 'tool_result', content: 'done' }, toolId: 'first' },
      { name: 'Edit', input: { file_path: '/project/one.md', old_string: 'c', new_string: 'd' }, toolId: 'second' },
    ];
    const { container, rerender } = render(<EditToolGroupBlock items={sameFileEdits} />);
    const rowStatus = () => container.querySelector('.file-list-item .tool-status-indicator')?.className;
    expect(rowStatus()).toContain('pending');
    window.__deniedToolIds = new Set(['second']);
    try {
      // Same items: the row must re-read the denied set like the header does.
      rerender(<EditToolGroupBlock items={sameFileEdits} />);
      expect(rowStatus()).toContain('error');
      expect(container.querySelector('.edit-line .edit-stats')?.textContent).toBe('+1-1');
    } finally {
      window.__deniedToolIds = undefined;
    }
  });

  it('leaves failed edits out of a merged diff instead of hiding it behind them', () => {
    const { getAllByTitle } = render(<EditToolGroupBlock items={[
      { name: 'Edit', input: { file_path: '/project/one.md', old_string: 'a', new_string: 'b' }, result: { type: 'tool_result', content: 'done' } },
      { name: 'Edit', input: { file_path: '/project/one.md', old_string: 'c', new_string: 'd' }, result: { type: 'tool_result', content: 'failed', is_error: true } },
    ]} />);
    expect(getAllByTitle('tools.showDiffInIdea')).toHaveLength(1);
    fireEvent.click(getAllByTitle('tools.showDiffInIdea')[0]);
    // Only the applied edit remains, so it falls back to the single-edit diff.
    expect(showMultiEditDiff).not.toHaveBeenCalled();
    expect(showDiff).toHaveBeenCalledExactlyOnceWith('/project/one.md', 'a', 'b', 'tools.editPrefix');
  });

  it('previews every supplied hunk of a merged row in one place', () => {
    const { container } = render(<EditToolGroupBlock items={[
      { name: 'apply_patch', input: { patch }, result: success, toolId: 'patch' },
      { name: 'apply_patch', input: { patch }, result: success, toolId: 'patch-again' },
    ]} />);
    // a.ts and moved.ts each appear once although two patches touched them.
    expect(container.querySelectorAll('.file-list-item')).toHaveLength(2);
    expect(container.querySelector('.tool-title-summary')?.textContent).toBe('(2)');
    expect(container.querySelector('.edit-group-header .edit-locations')?.textContent).toContain('tools.editGroupEditCount');
    fireEvent.click(container.querySelectorAll('.file-list-item')[1].querySelector('button')!);
    expect(screen.getAllByText('old line')).toHaveLength(2);
    expect(screen.getAllByText('new line')).toHaveLength(2);
    expect(showDiff).not.toHaveBeenCalled();
  });

  it('applies live changes until the user manually toggles the group', () => {
    const { container } = render(<EditToolGroupBlock items={items} />);
    act(() => editGroupCollapsePreference.set(true));
    expect(container.querySelector('.file-list-container')).toBeNull();
    act(() => editGroupCollapsePreference.set(false));
    expect(container.querySelector('.file-list-container')).toBeTruthy();

    fireEvent.click(container.querySelector('.task-header') as HTMLElement);
    act(() => editGroupCollapsePreference.set(true));
    act(() => editGroupCollapsePreference.set(false));
    expect(container.querySelector('.file-list-container')).toBeNull();
  });

  it('preserves manual expansion as edits stream in and complete', () => {
    editGroupCollapsePreference.set(true);
    const { container, rerender } = render(<EditToolGroupBlock items={items} />);
    fireEvent.click(container.querySelector('.task-header') as HTMLElement);
    rerender(<EditToolGroupBlock items={[
      { ...items[0], result: { type: 'tool_result', content: 'done' } },
      items[1],
      { name: 'Edit', input: { file_path: '/project/three.ts', new_string: 'new' } },
    ]} />);
    expect(container.querySelectorAll('.file-list-item')).toHaveLength(3);
    expect(container.querySelector('.tool-status-indicator.completed')).toBeTruthy();
    act(() => editGroupCollapsePreference.set(false));
    act(() => editGroupCollapsePreference.set(true));
    expect(container.querySelectorAll('.file-list-item')).toHaveLength(3);
  });

  it('still refreshes successful edits while the list is collapsed', () => {
    editGroupCollapsePreference.set(true);
    const completedItems: typeof items = [
      { ...items[0], result: { type: 'tool_result', content: 'done' } },
      { ...items[1], result: { type: 'tool_result', content: 'failed', is_error: true } },
    ];
    const { container } = render(<EditToolGroupBlock items={completedItems} />);
    expect(container.querySelector('.file-list-container')).toBeNull();
    expect(refreshFile).toHaveBeenCalledExactlyOnceWith('/project/one.ts');
    fireEvent.click(container.querySelector('.task-header') as HTMLElement);
    expect(refreshFile).toHaveBeenCalledTimes(1);
  });

  it('keeps file opening and diff actions available after expanding', () => {
    editGroupCollapsePreference.set(true);
    const { container, getAllByTitle } = render(<EditToolGroupBlock items={items} />);
    fireEvent.click(container.querySelector('.task-header') as HTMLElement);
    fireEvent.click(container.querySelector('.clickable-file') as HTMLElement);
    expect(openFile).toHaveBeenCalledWith('/project/one.ts', undefined, undefined);
    fireEvent.click(getAllByTitle('tools.showDiffInIdea')[0]);
    expect(showDiff).toHaveBeenCalledWith('/project/one.ts', 'old', 'new', 'tools.editPrefix');
    expect(container.querySelectorAll('.file-list-item')).toHaveLength(2);
  });

  it('updates header and per-row line stats when edit_file parameters are enriched mid-stream', () => {
    editGroupCollapsePreference.set(false);
    const { container, rerender } = render(<EditToolGroupBlock items={[
      { name: 'edit_file', input: { Path: '/project/one.ts' }, toolId: 'e1' },
      { name: 'edit_file', input: { Path: '/project/two.ts' }, toolId: 'e2' },
    ]} />);

    const headerBefore = container.querySelector('.task-header')?.textContent ?? '';
    expect(headerBefore).toContain('(2)');
    expect(headerBefore).not.toMatch(/\+\d+/);
    expect(headerBefore).not.toMatch(/-\d+/);

    rerender(<EditToolGroupBlock items={[
      {
        name: 'edit_file',
        input: { Path: '/project/one.ts', Target: 'old a', Replacement: 'new a1\nnew a2' },
        result: { type: 'tool_result' as const, content: 'done' },
        toolId: 'e1',
      },
      {
        name: 'edit_file',
        input: { Path: '/project/two.ts', Target: 'old b', Replacement: 'new b' },
        result: { type: 'tool_result' as const, content: 'done' },
        toolId: 'e2',
      },
    ]} />);

    const headerAfter = container.querySelector('.task-header')?.textContent ?? '';
    expect(headerAfter).toContain('+3');
    expect(headerAfter).toContain('-2');

    const rows = container.querySelectorAll('.file-list-item');
    expect(rows).toHaveLength(2);
    expect(rows[0].textContent).toContain('+2');
    expect(rows[0].textContent).toContain('-1');
    expect(rows[1].textContent).toContain('+1');
    expect(rows[1].textContent).toContain('-1');
  });
});
