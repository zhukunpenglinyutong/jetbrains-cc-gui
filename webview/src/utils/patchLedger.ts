import type { PatchFile } from './codexPatch';
import type { LedgerOp } from './sessionFileLedger';

const NO_NEWLINE = '\\ No newline at end of file';

/** A marker after context or on both sides leaves the final newline unchanged. */
export function finalNewlineChange(lines: string[]): 'add' | 'delete' | undefined {
  const index = lines.indexOf(NO_NEWLINE);
  if (index < 1 || index !== lines.lastIndexOf(NO_NEWLINE)) return;
  const prefix = lines[index - 1][0];
  if (prefix === '-') return 'add';
  if (prefix === '+') return 'delete';
}

/** Keep patch hunks reversible without claiming that a hunk is a whole file. */
export function collectPatchLedger(file: PatchFile, owner: Pick<LedgerOp, 'sourceId' | 'toolUseId' | 'agentId'>): LedgerOp[] {
  const common = { ...owner, filePath: file.movePath ?? file.path, fileChangeKind: file.kind,
    ...(file.movePath ? { moveFrom: file.path } : {}) };
  if (file.kind !== 'update') {
    const lines = file.diff.lines.filter(line => line.type === (file.kind === 'add' ? 'added' : 'deleted'));
    const content = file.content ?? (lines.map(line => line.content).join('\n')
      + (lines.length && !file.diffText?.split('\n').includes(NO_NEWLINE) ? '\n' : ''));
    return [{ ...common, toolName: file.kind === 'add' ? 'write' : 'edit',
      oldString: file.kind === 'delete' ? content : '', newString: file.kind === 'add' ? content : '',
      ...(file.kind === 'delete' ? { oldStringKnown: file.fullContentKnown !== false } : {}) }];
  }
  const ops: LedgerOp[] = [];
  let header = '@@';
  let before: string[] = [];
  let after: string[] = [];
  let rawBody: string[] = [];
  const flush = () => {
    const newline = finalNewlineChange(rawBody);
    // Preserve the direction of the edit in the snippets used for review fingerprints.
    const oldString = before.join('\n') + (before.length && newline === 'delete' ? '\n' : '');
    const newString = after.join('\n') + (after.length && newline === 'add' ? '\n' : '');
    if (before.length === after.length && oldString === newString) return;
    const location = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(header);
    ops.push({ ...common, toolName: 'edit', oldString, newString,
      ...(location ? { lineStart: Number(location[1]) } : {}),
      patch: [header, ...rawBody].join('\n') });
  };
  let inHunk = !/^--- .+\n\+\+\+ /m.test(file.diffText ?? '');
  for (const line of (file.diffText ?? '').split('\n')) {
    if (line.startsWith('@@')) {
      flush(); before = []; after = []; rawBody = []; header = line; inHunk = true;
    } else if (inHunk && /^[+ -]/.test(line)) {
      const content = line.slice(1);
      if (line[0] !== '+') before.push(content);
      if (line[0] !== '-') after.push(content);
      rawBody.push(line);
    } else if (inHunk && line === NO_NEWLINE) {
      rawBody.push(line);
    }
  }
  flush();
  if (!ops.length && file.movePath) ops.push({ ...common, toolName: 'edit', oldString: '', newString: '' });
  return ops.map((op, index) => index === 0 ? op : { ...op, moveFrom: undefined });
}
