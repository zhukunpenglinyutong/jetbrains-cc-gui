import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { TFunction } from 'i18next';
import type { ClaudeMessage } from '../types';
import { assistantLayout, activityTimeline } from './MessageItem/activityTimeline';
import {
  PERMISSION_GROUP_THRESHOLD,
  RequestRecords,
  projectRequestRecords,
  type Receipt,
} from './RequestJournal';
import {
  buildPermissionGroupBreakdown,
  buildPermissionReceipt,
  formatPermissionToolName,
} from './permissionReceipt';

const MESSAGES: Record<string, string> = {
  'permission.dialogTitle': 'Permission Request',
  'permission.receiptGroup': '{{count}} permission decisions',
  'permission.tools.Edit': 'Edit file',
  'permission.tools.Bash': 'Run command',
  'permission.tools.codexCommandExecution': 'Run command',
  'permission.tools.codexFileChange': 'Edit files',
  'permission.tools.codexPermissions': 'Additional permissions',
};

const mockT = ((key: string, options?: Record<string, unknown> | string) => {
  const template = MESSAGES[key] ?? (typeof options === 'string'
    ? options
    : typeof options?.defaultValue === 'string'
      ? options.defaultValue
      : key);
  if (options && typeof options === 'object') {
    return template.replace(/\{\{(\w+)\}\}/g, (_, token: string) => String(options[token] ?? ''));
  }
  return template;
}) as unknown as TFunction;

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: mockT }),
}));

describe('permissionReceipt formatting', () => {
  it('translates Codex RPC approval methods instead of exposing raw method names', () => {
    expect(formatPermissionToolName('item/commandExecution/requestApproval', mockT)).toBe('Run command');
    expect(formatPermissionToolName('item/fileChange/requestApproval', mockT)).toBe('Edit files');
    expect(formatPermissionToolName('item/permissions/requestApproval', mockT)).toBe('Additional permissions');
    expect(formatPermissionToolName('Edit', mockT)).toBe('Edit file');
    expect(formatPermissionToolName('CustomMcpTool', mockT)).toBe('CustomMcpTool');
  });

  it('builds readable receipts with command and multi-file targets for Codex approvals', () => {
    const cmdReceipt = buildPermissionReceipt(
      {
        toolName: 'item/commandExecution/requestApproval',
        codexMethod: 'item/commandExecution/requestApproval',
        inputs: { command: ['mvn', 'test', '-Dtest=UserPullTest'] },
      },
      'Allow Once',
      mockT,
    );
    expect(cmdReceipt).toEqual({
      label: 'Run command · Allow Once',
      detail: 'Permission Request · mvn test -Dtest=UserPullTest · Allow Once',
      tool: 'Run command',
      target: 'mvn test -Dtest=UserPullTest',
    });

    const multiFileReceipt = buildPermissionReceipt(
      {
        toolName: 'item/fileChange/requestApproval',
        codexMethod: 'item/fileChange/requestApproval',
        inputs: {
          proposedChanges: [
            { path: 'src/main/resources/application.yml' },
            { path: 'src/main/java/App.java' },
            { path: 'src/test/java/AppTest.java' },
          ],
        },
      },
      'Allow Once',
      mockT,
    );
    expect(multiFileReceipt.label).toBe('Edit files · Allow Once');
    expect(multiFileReceipt.tool).toBe('Edit files');
    expect(multiFileReceipt.target).toBe('src/main/resources/application.yml (+2)');
    expect(multiFileReceipt.detail).toBe(
      'Permission Request · src/main/resources/application.yml, src/main/java/App.java, src/test/java/AppTest.java · Allow Once',
    );

    const permReceipt = buildPermissionReceipt(
      {
        toolName: 'item/permissions/requestApproval',
        codexMethod: 'item/permissions/requestApproval',
        inputs: { permissions: { network: true, fileSystem: { write: ['/tmp'] }, ignored: false } },
      },
      'Allow Once',
      mockT,
    );
    expect(permReceipt.label).toBe('Additional permissions · Allow Once');
    expect(permReceipt.target).toBe('network, fileSystem');
  });

  it('caps category breakdown to keep collapsed group summaries single-line', () => {
    expect(buildPermissionGroupBreakdown([
      { label: 'Run command · Allow Once', tool: 'Run command' },
      { label: 'Edit files · Allow Once', tool: 'Edit files' },
      { label: 'Run command · Allow Once', tool: 'Run command' },
    ])).toBe('Run command ×2, Edit files ×1');

    expect(buildPermissionGroupBreakdown([
      { label: 'A', tool: 'A' },
      { label: 'B', tool: 'B' },
      { label: 'C', tool: 'C' },
      { label: 'D', tool: 'D' },
      { label: 'A', tool: 'A' },
    ])).toBe('A ×2, B ×1, …');
  });
});

describe('RequestRecords grouping', () => {
  const makePerm = (i: number, tool = 'Run command', target = `cmd-${i}`): Receipt => ({
    id: `permission:p-${i}`,
    kind: 'permission',
    label: `${tool} · Allow Once`,
    detail: `Permission Request · ${target} · Allow Once`,
    tool,
    target,
  });

  it('keeps runs shorter than PERMISSION_GROUP_THRESHOLD ungrouped', () => {
    expect(PERMISSION_GROUP_THRESHOLD).toBe(3);
    const { container } = render(
      <RequestRecords
        records={[makePerm(1), makePerm(2)]}
        pending={false}
      />,
    );
    const details = container.querySelectorAll('.request-records details');
    expect(details).toHaveLength(2);
    expect(container.querySelector('.request-record-group')).toBeNull();
  });

  it('collapses 3+ consecutive permission receipts into one expandable summary row', () => {
    const forty: Receipt[] = [
      ...Array.from({ length: 28 }, (_, i) => makePerm(i + 1, 'Run command', `mvn test #${i + 1}`)),
      ...Array.from({ length: 12 }, (_, i) => makePerm(i + 29, 'Edit files', `src/file-${i + 1}.java`)),
    ];
    const { container } = render(<RequestRecords records={forty} pending={false} />);

    const details = container.querySelectorAll('.request-records details');
    expect(details).toHaveLength(1);
    expect(details[0].classList.contains('request-record-group')).toBe(true);
    expect(details[0].querySelector('summary')?.textContent).toContain(
      '40 permission decisions · Run command ×28, Edit files ×12',
    );
    const items = container.querySelectorAll('.request-record-item');
    expect(items).toHaveLength(40);
    expect(items[0].textContent).toContain('Run command · Allow Once');
    expect(items[0].textContent).toContain('mvn test #1');
    expect(items[28].textContent).toContain('Edit files · Allow Once');
    expect(items[28].textContent).toContain('src/file-1.java');
  });

  it('keeps non-permission receipts ungrouped and preserves chronological boundaries', () => {
    const mixed: Receipt[] = [
      makePerm(1),
      makePerm(2),
      makePerm(3),
      { id: 'question:q1', kind: 'question', label: 'Answered · Yes', detail: 'Proceed?\nYes' },
      makePerm(4),
      makePerm(5),
      { id: 'plan:a1', kind: 'plan', label: 'Plan approved' },
    ];
    const { container } = render(<RequestRecords records={mixed} pending={false} />);

    const details = Array.from(container.querySelectorAll('.request-records details'));
    // [1 group of 3 perms] + [1 question] + [2 ungrouped perms] + [1 plan] = 5 details
    expect(details).toHaveLength(5);
    expect(details[0].classList.contains('request-record-group')).toBe(true);
    expect(details[0].querySelector('summary')?.textContent).toContain('3 permission decisions');
    expect(details[1].querySelector('summary')?.textContent).toContain('Answered · Yes');
    expect(details[2].querySelector('summary')?.textContent).toContain('Run command · Allow Once');
    expect(details[3].querySelector('summary')?.textContent).toContain('Run command · Allow Once');
    expect(details[4].querySelector('summary')?.textContent).toContain('Plan approved');
  });

  it('preserves open state on a permission group when additional approvals append', () => {
    const initial = [makePerm(1), makePerm(2), makePerm(3)];
    const { container, rerender } = render(<RequestRecords records={initial} pending={false} />);
    const groupDetails = container.querySelector('details.request-record-group') as HTMLDetailsElement;
    groupDetails.open = true;

    rerender(<RequestRecords records={[...initial, makePerm(4)]} pending={false} />);
    const updatedDetails = container.querySelector('details.request-record-group') as HTMLDetailsElement;
    expect(updatedDetails).toBe(groupDetails);
    expect(updatedDetails.open).toBe(true);
    expect(screen.getByText(/4 permission decisions/)).toBeTruthy();
  });
});

describe('projectRequestRecords across elided assistant messages', () => {
  const commandAssistant = (id: string, cmd: string): ClaudeMessage => ({
    type: 'assistant',
    content: '',
    raw: {
      codexThreadId: 'thr-1',
      codexTurnId: 'turn-1',
      content: [{ type: 'tool_use', id, name: 'Bash', input: { command: cmd } }],
    },
  });

  const textAssistant = (text: string): ClaudeMessage => ({
    type: 'assistant',
    content: text,
    raw: {
      codexThreadId: 'thr-1',
      codexTurnId: 'turn-1',
      content: [{ type: 'text', text }],
    },
  });

  const permReceipt = (n: number): Receipt => ({
    id: `permission:p-${n}`,
    kind: 'permission',
    label: 'Run command · Allow Once',
    tool: 'Run command',
    target: `echo ${n}`,
  });

  it('merges receipts anchored to activityTimeline-elided assistant messages onto the preceding visible slot', () => {
    const messages: ClaudeMessage[] = [
      { type: 'user', content: 'run checks' },
      commandAssistant('t1', 'echo 1'),
      commandAssistant('t2', 'echo 2'),
      commandAssistant('t3', 'echo 3'),
      textAssistant('All done.'),
    ];
    const keys = messages.map((_, i) => `k-${i}`);
    const timeline = activityTimeline(messages, 0, (msg) => {
      const blocks = Array.isArray((msg.raw as { content?: unknown[] } | undefined)?.content)
        ? (msg.raw as { content: ClaudeMessage['raw'][] }).content
        : [];
      return assistantLayout(blocks as never, false);
    });

    // t2 and t3 were merged into t1 by activityTimeline, leaving their own groups empty.
    expect(timeline.layouts.get(1)?.groups.length).toBe(1);
    expect(timeline.layouts.get(2)?.groups.length).toBe(0);
    expect(timeline.layouts.get(3)?.groups.length).toBe(0);

    const rawRecords = new Map<string, Receipt[]>([
      ['k-1', [permReceipt(1)]],
      ['k-2', [permReceipt(2)]],
      ['k-3', [permReceipt(3)]],
      ['k-4', [permReceipt(4)]],
    ]);

    const projected = projectRequestRecords(messages, 0, keys, timeline.layouts, rawRecords, 'k-3');

    // k-2 and k-3 receipts merged onto k-1; k-4 is a visible text reply so its receipt stays on k-4.
    expect(projected.records.get('k-1')?.map(r => r.id)).toEqual([
      'permission:p-1',
      'permission:p-2',
      'permission:p-3',
    ]);
    expect(projected.records.has('k-2')).toBe(false);
    expect(projected.records.has('k-3')).toBe(false);
    expect(projected.records.get('k-4')?.map(r => r.id)).toEqual(['permission:p-4']);
    expect(projected.pendingAt).toBe('k-1');
  });

  it('does not elide an assistant message carrying durationMs', () => {
    const messages: ClaudeMessage[] = [
      commandAssistant('t1', 'echo 1'),
      { ...commandAssistant('t2', 'echo 2'), durationMs: 1200 },
    ];
    const keys = ['k-0', 'k-1'];
    const timeline = activityTimeline(messages, 0, (msg) => {
      const blocks = Array.isArray((msg.raw as { content?: unknown[] } | undefined)?.content)
        ? (msg.raw as { content: ClaudeMessage['raw'][] }).content
        : [];
      return assistantLayout(blocks as never, false);
    });
    const rawRecords = new Map<string, Receipt[]>([
      ['k-0', [permReceipt(1)]],
      ['k-1', [permReceipt(2)]],
    ]);

    const projected = projectRequestRecords(messages, 0, keys, timeline.layouts, rawRecords);
    expect(projected.records.get('k-0')?.map(r => r.id)).toEqual(['permission:p-1']);
    expect(projected.records.get('k-1')?.map(r => r.id)).toEqual(['permission:p-2']);
  });
});
