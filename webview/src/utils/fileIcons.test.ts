import { describe, expect, it } from 'vitest';
import { DEFAULT_FILE_ICON, TEST_FILE_ICON } from './fileIconMaps';
import { getFileIcon } from './fileIcons';
import { icon_gradle, icon_typescript } from './icons';

describe('getFileIcon', () => {
  it.each(['Gradlew', 'GRADLEW.BAT', 'Build.Gradle.KTS'])(
    'prefers the exact file name %s over the extension',
    (fileName) => {
      expect(getFileIcon('ts', fileName)).toBe(icon_gradle);
    },
  );

  it.each(['parser.SPEC.TS', 'Parser.test.tsx', 'parser.spec.js', 'parser.test.jsx'])(
    'recognizes a test suffix on %s before the extension',
    (fileName) => {
      expect(getFileIcon(fileName.split('.').pop(), fileName)).toBe(TEST_FILE_ICON);
    },
  );

  it('looks up the supplied extension case-insensitively', () => {
    expect(getFileIcon('TS', 'parser.ts')).toBe(icon_typescript);
  });

  it('falls back for unknown or missing extensions', () => {
    expect(getFileIcon('unlisted-extension', 'foo')).toBe(DEFAULT_FILE_ICON);
    expect(getFileIcon()).toBe(DEFAULT_FILE_ICON);
  });
});
