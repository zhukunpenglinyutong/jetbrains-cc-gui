import { describe, expect, it } from 'vitest';
import type { TFunction } from 'i18next';
import { presentCommand } from './commandPresentation';

const t = ((key: string, values?: Record<string, string>) => `${key}: ${values?.path ?? ''} ${values?.query ?? ''}`.trim()) as TFunction;

describe('command descriptions', () => {
  it.each([
    ['"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -Command "rg -n \'apply_patch\' src"', "rg -n 'apply_patch' src"],
    ['pwsh -NoProfile -NonInteractive -Command "Get-Content AGENTS.md"', 'Get-Content AGENTS.md'],
    ["/bin/bash -lc 'rg --files src'", 'rg --files src'],
    ['pwsh -Command rg --files', 'rg --files'],
    ['echo "pwsh -Command hello"', 'echo "pwsh -Command hello"'],
    ['pwsh -File script.ps1', 'pwsh -File script.ps1'],
  ])('presents shell wrappers consistently while retaining the original command', (command, displayCommand) => {
    const result = presentCommand({ command }, t);
    expect(result.command).toBe(command);
    expect(result.displayCommand).toBe(displayCommand);
    expect(result.description).toBe(displayCommand);
  });
  it('retains explicit summaries and approval reasons separately', () => {
    expect(presentCommand({ cmd: 'pwd', summary: 'Inspect the active workspace', justification: 'Access protected workspace' }, t))
      .toEqual({ command: 'pwd', displayCommand: 'pwd', description: 'Inspect the active workspace', justification: 'Access protected workspace' });
    expect(presentCommand({ command: 'pwd', description: 'Original description', summary: 'Other', approvalReason: 'Native reason' }, t).description)
      .toBe('Original description');
  });
  it('summarizes known native actions without guessing why unknown commands ran', () => {
    expect(presentCommand({ command: 'cat /file', description: 'cat /file', commandActions: [{ type: 'read', path: '/file' }] }, t).description)
      .toBe('tools.commandRead: /file');
    const bare = presentCommand({ command: 'opaque --flag', commandActions: [{ type: 'unknown' }] }, t);
    expect(bare.description).toBe('opaque --flag');
    expect(bare.justification).toBe('');
  });
  it('uses the same localized action label for recorded and live directory commands', () => {
    const live = presentCommand({ command: 'ls -la src', commandActions: [{ type: 'listFiles', path: 'src' }] }, t);
    const history = presentCommand({ command: 'ls -la src', commandActions: [{ type: 'list_files', path: 'src' }] }, t);
    expect(history.description).toBe('tools.commandList: src');
    expect(history).toEqual(live);
  });
  it('presents quoted paths, native actions and shell flags without changing user arguments', () => {
    expect(presentCommand({ command: '  pwsh -Command \'Get-Content "my file.md"\'  ' }, t).description).toBe('Get-Content "my file.md"');
    expect(presentCommand({ cmd: '"/bin/zsh" -c "printf hello"' }, t).displayCommand).toBe('printf hello');
    expect(presentCommand({ command: 'pwsh -EncodedCommand ZWNobw==' }, t).displayCommand).toBe('pwsh -EncodedCommand ZWNobw==');
    expect(presentCommand({ command: 'pwd', commandActions: [null, { type: 'listFiles', name: 'src' },
      { type: 'search', query: 'needle', path: 'src' }] }, t).description).toBe('tools.commandList: src · tools.commandSearch: src needle');
    expect(presentCommand(undefined, t)).toEqual({ command: '', displayCommand: '', description: '', justification: '' });
  });
});

describe('agy (Antigravity) run_command arguments', () => {
  it('presents CommandLine as the command and toolSummary as the description', () => {
    const input = { CommandLine: 'git status && git diff --stat', WaitMsBeforeAsync: 5000, toolSummary: 'Check git status and diff stat' };
    const result = presentCommand(input, t, 'run_command');
    expect(result.command).toBe('git status && git diff --stat');
    expect(result.displayCommand).toBe('git status && git diff --stat');
    expect(result.description).toBe('Check git status and diff stat');
  });

  it('leaves a snake_case provider command untouched when no name is given', () => {
    expect(presentCommand({ command: 'pwd' }, t).command).toBe('pwd');
  });
});
