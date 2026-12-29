import i18next from 'i18next';
import { beforeAll, describe, expect, it } from 'vitest';
import en from '../i18n/locales/en.json';
import { buildPermissionReceipt, extractSafeExecutable } from './permissionReceipt';

const i18n = i18next.createInstance();
beforeAll(async () => {
  await i18n.init({ lng: 'en', resources: { en: { translation: en } } });
});

describe('permission receipt targets', () => {
  const denied = (toolName: string, inputs: Record<string, unknown>) =>
    buildPermissionReceipt({ toolName, inputs }, 'Deny', i18n.t.bind(i18n), { granted: false });

  it.each(['mcp__docs__get', 'mcp__docs__read', 'mcp__docs__bash', 'Other'])(
    'does not echo untyped arguments or inferred command hints for %s', toolName => {
      const path = 'https://example.org/book?token=demo';
      const receipt = denied(toolName, {
        path, file_path: path, command: 'privateArgument', files: ['privateFile'], changes: { privateKey: {} },
      });
      expect(receipt.target).toBeUndefined();
      expect(JSON.stringify(receipt)).not.toMatch(/private|token=demo/);
      expect(extractSafeExecutable('privateArgument', toolName)).toBe('');
    },
  );

  it('restricts targets to the relevant tool fields and local file paths', () => {
    expect(denied('Edit', { changes: [{ path: 'src/C#/old.cs', movePath: 'src/C#/new.cs' }] }).target)
      .toBe('src/C#/old.cs → src/C#/new.cs');
    expect(denied('Bash', { path: 'private', command: 'git status' }).target).toBe('git');
    expect(denied('Bash', { command: ['curl https://example.org/private'] }).target).toBeUndefined();
    expect(denied('Read', { file_path: 'C:\\docs\\readme' }).target).toBe('C:\\docs\\readme');
    expect(denied('Edit', { path: 'https://example.org/?token=demo' }).target).toBeUndefined();
    const receipt = denied('item/fileChange/requestApproval', { proposedChanges: [
      { path: 'src/test.ts', movePath: 'https://example.org/?token=demo' },
      { path: 'https://example.org/?token=demo' },
    ] });
    expect(receipt.detailItems).toEqual(['src/test.ts']);
    expect(JSON.stringify(receipt)).not.toContain('token=demo');
  });
});

describe('Codex permission scopes', () => {
  const target = (permissions: Record<string, unknown>) => buildPermissionReceipt({
    toolName: 'item/permissions/requestApproval', codexMethod: 'item/permissions/requestApproval',
    inputs: { permissions },
  }, 'Allow Once', i18n.t.bind(i18n)).target;

  it.each([false, null])('omits network when enabled is %j', enabled => {
    expect(target({ network: { enabled }, fileSystem: { read: [], write: ['/tmp/example'] } }))
      .toBe('File system (write)');
  });

  it('omits empty file lists and distinguishes active read and write scopes', () => {
    expect(target({ network: { enabled: true }, fileSystem: { read: null, write: [] } })).toBe('Network');
    expect(target({ network: { enabled: false }, fileSystem: { entries: [] } })).toBe('No additional access');
    expect(target({ fileSystem: { read: ['/tmp'], entries: [
      { path: { type: 'path', path: '/tmp/test' }, access: 'write' },
    ] } })).toBe('File system (read), File system (write)');
    expect(target({ network: { hosts: ['example.org'] }, filesystem: { roots: ['src'], access: ['read'] } }))
      .toBe('Network, File system (read)');
  });
});
