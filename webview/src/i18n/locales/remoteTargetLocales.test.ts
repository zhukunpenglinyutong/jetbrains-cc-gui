import { describe, expect, it } from 'vitest';
import en from './en.json';
import es from './es.json';
import fr from './fr.json';
import hi from './hi.json';
import ja from './ja.json';
import ko from './ko.json';
import ptBR from './pt-BR.json';
import ru from './ru.json';
import zhTW from './zh-TW.json';
import zh from './zh.json';

/**
 * The "Runs on" picker and the SSH connection dialog read every string from
 * `remoteTarget`. A locale missing a leaf would show English next to localized
 * UI, and a lost `{{target}}` / `{{version}}` placeholder would hide the host or
 * the remote version.
 */
const LOCALES: Record<string, unknown> = { en, es, fr, hi, ja, ko, 'pt-BR': ptBR, ru, 'zh-TW': zhTW, zh };

type Dict = Record<string, unknown>;

function leaves(value: unknown, prefix = ''): Record<string, string> {
  if (typeof value === 'string') return { [prefix]: value };
  if (!value || typeof value !== 'object') return {};
  return Object.entries(value as Dict).reduce<Record<string, string>>((acc, [key, child]) => (
    { ...acc, ...leaves(child, prefix ? `${prefix}.${key}` : key) }
  ), {});
}

const english = leaves((en as unknown as Dict).remoteTarget);

describe('remoteTarget locales', () => {
  it.each(Object.keys(LOCALES))('%s has every remoteTarget string with its placeholders', (locale) => {
    const strings = leaves((LOCALES[locale] as Dict).remoteTarget);
    expect(Object.keys(strings).sort()).toEqual(Object.keys(english).sort());
    for (const [key, text] of Object.entries(english)) {
      const placeholders = text.match(/\{\{\w+\}\}/g) ?? [];
      for (const placeholder of placeholders) {
        expect(strings[key], `${locale} ${key}`).toContain(placeholder);
      }
      expect(strings[key].trim(), `${locale} ${key}`).not.toBe('');
    }
  });
});
