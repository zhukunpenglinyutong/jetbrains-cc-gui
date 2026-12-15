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
 * The context-bar indicator and the provider menu render one set of strings for
 * every provider, so a locale missing a leaf silently shows English next to
 * localized UI. `chat.planUsage` also once appeared twice per file, where the
 * later block shadowed the earlier one and dropped most of its strings from
 * every locale but English and Chinese; comparing parsed values against English
 * catches that.
 *
 * `config.providerQuota` holds the strings every quota panel shares. Comparing
 * it keeps the two panels from drifting apart again, and the namespace guard
 * below keeps provider-only keys from creeping back into it.
 */
const LOCALES: Record<string, Record<string, unknown>> = {
  en: en as unknown as Record<string, unknown>,
  es: es as unknown as Record<string, unknown>,
  fr: fr as unknown as Record<string, unknown>,
  hi: hi as unknown as Record<string, unknown>,
  ja: ja as unknown as Record<string, unknown>,
  ko: ko as unknown as Record<string, unknown>,
  'pt-BR': ptBR as unknown as Record<string, unknown>,
  ru: ru as unknown as Record<string, unknown>,
  'zh-TW': zhTW as unknown as Record<string, unknown>,
  zh: zh as unknown as Record<string, unknown>,
};

type Dict = Record<string, unknown>;

/** Provider namespaces whose keys stay provider-only. */
const PROVIDER_NAMESPACES = ['codexQuota', 'antigravityQuota', 'devinQuota'];

function namespaceOf(locale: Dict, path: string[]): Dict {
  return pick(locale, path) as Dict;
}

function pick(dict: Dict, path: string[]): unknown {
  return path.reduce<unknown>((cursor, segment) => (
    cursor && typeof cursor === 'object' ? (cursor as Dict)[segment] : undefined
  ), dict);
}

/** `paceColors` nests one level deeper; compare its leaves too. */
function leaves(dict: Dict): string[] {
  return Object.entries(dict).flatMap(([key, value]) => (
    value && typeof value === 'object' ? Object.keys(value as Dict).map(inner => `${key}.${inner}`) : [key]
  ));
}

function placeholdersOf(text: string): string[] {
  return (text.match(/\{\{\w+\}\}/g) ?? []).sort();
}

/** Every English leaf must exist in the locale with the same placeholders. */
function expectCarriesEveryLeaf(reference: Dict, translated: Dict, namespace: string, locale: string): void {
  for (const leaf of leaves(reference)) {
    const path = leaf.split('.');
    const value = pick(translated, path);
    expect(
      typeof value === 'string' && value.length > 0,
      `${namespace}.${leaf} must be a non-empty localized string in ${locale}.json`,
    ).toBe(true);
    expect(placeholdersOf(String(value)), `${namespace}.${leaf} placeholders in ${locale}.json`)
      .toEqual(placeholdersOf(String(pick(reference, path))));
  }
}

describe('plan usage tooltip i18n', () => {
  const reference = namespaceOf(LOCALES.en, ['chat', 'planUsage']);
  for (const [locale, dict] of Object.entries(LOCALES)) {
    it(`${locale}: carries every plan usage string with its placeholders`, () => {
      expectCarriesEveryLeaf(reference, namespaceOf(dict, ['chat', 'planUsage']), 'chat.planUsage', locale);
    });
  }

  // `formatPlanUsagePercent` already yields `96%`, so a template that adds the
  // sign of its own renders `96%%`.
  it('leaves the percent sign to the caller', () => {
    for (const [locale, dict] of Object.entries(LOCALES)) {
      const tooltipWindow = String(pick(namespaceOf(dict, ['chat', 'planUsage']), ['tooltipWindow']));
      expect(
        tooltipWindow,
        `chat.planUsage.tooltipWindow in ${locale}.json must not add a % around {{percent}}`,
      ).not.toMatch(/(\{\{percent\}\}\s*%|%\s*\{\{percent\}\})/);
    }
  });
});

describe('provider quota panel i18n', () => {
  const reference = namespaceOf(LOCALES.en, ['config', 'providerQuota']);
  for (const [locale, dict] of Object.entries(LOCALES)) {
    it(`${locale}: carries every shared and provider-specific quota string with its placeholders`, () => {
      expectCarriesEveryLeaf(reference, namespaceOf(dict, ['config', 'providerQuota']), 'config.providerQuota', locale);
      for (const provider of PROVIDER_NAMESPACES) {
        const path = ['config', provider];
        expectCarriesEveryLeaf(namespaceOf(LOCALES.en, path), namespaceOf(dict, path), path.join('.'), locale);
      }
    });
  }

  // A provider panel that re-declares `loading` or `windowRemainingPercent`
  // would silently unshare it, which is how the Codex namespace swallowed the
  // strings the Antigravity panel renders.
  it('keeps provider-only keys out of the shared namespace', () => {
    const shared = leaves(reference);
    for (const provider of PROVIDER_NAMESPACES) {
      const owned = Object.keys(namespaceOf(LOCALES.en, ['config', provider]));
      expect(
        owned.filter(key => shared.includes(key)),
        `config.${provider} must not redeclare keys shared by config.providerQuota`,
      ).toEqual([]);
    }
  });
});
