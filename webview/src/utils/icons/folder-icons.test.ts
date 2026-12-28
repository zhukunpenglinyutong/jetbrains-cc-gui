import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { getFolderIcon } from '../fileIcons';
import * as icons from './folder-icons';

describe('folder icons', () => {
  it('preserves all exported names and the exact SVG for each one', () => {
    const names = Object.keys(icons).sort() as (keyof typeof icons)[];
    const entries = names.map((name) => [name, icons[name]]);
    expect(entries).toHaveLength(514);
    // The sorted name/value pairs pin the catalog independently of its module layout.
    expect(createHash('sha256').update(JSON.stringify(entries)).digest('hex')).toBe(
      'ac588db2e5be74aacc603d005c64d7d4dbdf2a1e9a1995786aa66cf4567d704c',
    );
  });

  it('provides a matching SVG for each expanded and collapsed folder', () => {
    const folders = Object.keys(icons).filter((name) => !name.endsWith('_open'));
    expect(folders).toHaveLength(257);
    for (const name of folders) {
      expect(icons[name as keyof typeof icons], name).toMatch(/^<svg /);
      expect(icons[(name + '_open') as keyof typeof icons], name).toMatch(/^<svg /);
    }
  });

  it('keeps named folder icons on expansion and toggles only the generic fallback', () => {
    expect(getFolderIcon('APIs', true)).toBe(icons.icon_folder_api);
    expect(getFolderIcon('android')).toBe(icons.icon_folder_android);
    expect(getFolderIcon('K8S')).toBe(icons.icon_folder_kubernetes);
    expect(getFolderIcon('components', true)).toBe(icons.icon_folder_components);
    expect(getFolderIcon('.github')).toBe(icons.icon_folder_github);
    expect(getFolderIcon('custom-unmapped-folder')).toBe(icons.icon_folder);
    expect(getFolderIcon('custom-unmapped-folder', true)).toBe(icons.icon_folder_open);
  });
});
