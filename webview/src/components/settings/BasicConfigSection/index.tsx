import { SearchContext, SearchResults } from '../preview/SearchResults';
import { useState, useContext } from 'react';
import styles from './style.module.less';
import { useTranslation } from 'react-i18next';
import AppearanceTab, { type AppearanceTabProps } from './AppearanceTab';
import BehaviorTab, { type BehaviorTabProps } from './BehaviorTab';
import EnvironmentTab, { type EnvironmentTabProps } from './EnvironmentTab';

type BasicTab = 'appearance' | 'behavior' | 'environment';

const BASIC_TABS: { key: BasicTab; labelKey: string }[] = [
  { key: 'appearance', labelKey: 'settings.basic.tabs.appearance' },
  { key: 'behavior', labelKey: 'settings.basic.tabs.behavior' },
  { key: 'environment', labelKey: 'settings.basic.tabs.environment' },
];

type BasicConfigSectionProps = AppearanceTabProps & EnvironmentTabProps & BehaviorTabProps;

const BasicConfigSection = (props: BasicConfigSectionProps) => {
  const { t, i18n } = useTranslation();
  const search = useContext(SearchContext);
  const [activeTab, setActiveTab] = useState<BasicTab>(
    search?.destination === 'appearance' || search?.destination === 'environment' ? search.destination : 'behavior',
  );

  if (search?.query) {
    return <div className={styles.configSection}>
      <div className={styles.tabScroll}>
        <SearchResults {...search}><BehaviorTab {...props} /></SearchResults>
      </div>
    </div>;
  }

  return (
    <div className={styles.configSection}>
      <div className={styles.basicTabSelector} lang={i18n?.language} role="group" aria-label={t('settings.basic.title')}>
        {BASIC_TABS.map((tab) => (
          <button
            key={tab.key}
            data-basic-tab={tab.key}
            aria-pressed={activeTab === tab.key}
            className={`${styles.basicTabBtn} ${activeTab === tab.key ? styles.active : ''}`}
            onClick={() => setActiveTab(tab.key)}
          >
            <span>{t(tab.labelKey)}</span>
          </button>
        ))}
      </div>

      <div className={styles.tabScroll} key={activeTab}>
        {activeTab === 'appearance' && <AppearanceTab {...props} />}
        {activeTab === 'behavior' && <BehaviorTab {...props} />}
        {activeTab === 'environment' && <EnvironmentTab {...props} />}
      </div>
    </div>
  );
};

export default BasicConfigSection;
