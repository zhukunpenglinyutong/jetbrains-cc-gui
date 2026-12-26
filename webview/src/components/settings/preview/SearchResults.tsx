import { createContext, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { sidebarGroups, type SettingsTab } from '../SettingsSidebar';
import { Matches, PreviewTrigger } from './SettingRow';
import { scenarios, type Scenario, type PreviewId } from './catalog';
import styles from './rows.module.less';

export type SearchDestination = Scenario | 'environment' | 'petBubble';
type Search = {
  query: string;
  destination?: SearchDestination;
  isCodex: boolean;
  navigate: (tab: SettingsTab, destination?: SearchDestination) => void;
};
export const SearchContext = createContext<Search | null>(null);

const basicFields = {
  appearance: ['language', 'theme', 'fontSize', 'editorFont', 'codeFont', 'diffTheme', 'chatBgColor', 'chatBarColor', 'userMsgColor'],
  environment: ['nodePath', 'claudeCliPath', 'claudeConfigDir', 'workingDirectory'],
};

const destinations: Partial<Record<Scenario, SettingsTab>> = {
  skills: 'skills', hooks: 'hooks',
  cli: 'providers', mcp: 'mcp', pets: 'pets', appearance: 'basic', permissions: 'permissions',
  other: 'other', providers: 'providers', promptEnhancer: 'promptEnhancer',
};

export function SearchResults({ query, navigate, children, isCodex }: Search & { children: ReactNode }) {
  const { t } = useTranslation();
  const matches = (str: string) => str.toLowerCase().includes(query.toLowerCase());
  const results = new Set<PreviewId>();
  const other = [];
  for (const group of Object.keys(scenarios) as Scenario[]) {
    const tab = destinations[group];
    const title = t('preview.groups.' + group);
    for (const id of scenarios[group]) {
      const key = 'preview.' + id;
      if (![title, t(key + '.name'), t(key + '.keywords', { defaultValue: '' }),
        t(key + '.hint', { defaultValue: '' }), t(key + '.event', { defaultValue: '' }),
        t(key + '.note', { defaultValue: '' })].some(matches)) continue;
      results.add(id);
      if (!tab && group !== 'model') continue;
      const target = id === 'background' || id === 'bubble' ? 'petBubble' : group;
      other.push(<div key={id} className={styles.row}>
        <PreviewTrigger id={id} />
        {tab && (id !== 'scope' || isCodex) ? <button className={styles.link} onClick={() => navigate(tab, target)}>{title}</button>
          : <small>{title}</small>}
      </div>);
    }
  }
  const tabs = sidebarGroups.flatMap(group => group.items).filter(item => matches(t(item.labelKey)));
  const fields = (Object.keys(basicFields) as (keyof typeof basicFields)[]).flatMap(tab => {
    const title = t('settings.basic.tabs.' + tab);
    const labels = basicFields[tab].map(field => t('settings.basic.' + field + '.label')).filter(matches);
    if (!matches(title) && !labels.length) return [];
    return <button key={tab} className={styles.link} onClick={() => navigate('basic', tab)}>
      {title}{labels.length > 0 && ' · ' + labels.join(' / ')}
    </button>;
  });
  const count = tabs.length + results.size + fields.length;
  return <div className={styles.searchResults}>
    <h3 role="status">{count ? t('preview.results', { count }) : t('preview.empty')}</h3>
    <Matches.Provider value={results}>{children}</Matches.Provider>
    {other}
    {fields}
    {tabs.map(tab => <button className={styles.link} key={tab.key} onClick={() => navigate(tab.key)}>
      <tab.icon size={15} trigger="parent" />{t(tab.labelKey)}
    </button>)}
  </div>;
}
