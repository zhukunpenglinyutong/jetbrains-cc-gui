import { useTranslation } from 'react-i18next';
import Folder from 'kubai-icons-react/line/icons/folder';
import FolderGit from 'kubai-icons-react/line/icons/folder-git';
import type { SkillFilter, SkillEnabledFilter, SkillScope } from '../../types/skill';
import { ActionMenu, ListHeader, ListSearch, ListTabs } from '../settings/shared/GroupedList';
import styles from '../settings/shared/grouped-list.module.less';

interface SkillToolbarProps {
  isCodex: boolean;
  currentFilter: SkillFilter;
  enabledFilter: SkillEnabledFilter;
  totalCount: number;
  primaryCount: number;
  secondaryCount: number;
  enabledCount: number;
  disabledCount: number;
  searchQuery: string;
  loading: boolean;
  onFilterChange: (filter: SkillFilter) => void;
  onEnabledFilterChange: (filter: SkillEnabledFilter) => void;
  onSearchChange: (query: string) => void;
  onShowHelp: () => void;
  onImport: (scope: SkillScope) => void;
  onRefresh: () => void;
}

export function SkillToolbar({
  isCodex, currentFilter, enabledFilter, totalCount, primaryCount, secondaryCount, enabledCount, disabledCount,
  searchQuery, loading, onFilterChange, onEnabledFilterChange, onSearchChange, onShowHelp, onImport, onRefresh,
}: SkillToolbarProps) {
  const { t } = useTranslation();
  const primaryScope = isCodex ? 'user' : 'global';
  const secondaryScope = isCodex ? 'repo' : 'local';
  return <div className={styles.header}>
    <ListHeader title={t('settings.skills')} help={t('skills.whatIsSkills')} onHelp={onShowHelp}
      refresh={t('chat.refresh')} loading={loading} onRefresh={onRefresh}>
      <ActionMenu add label={t('settings.lists.import')} actions={[
        { label: t(isCodex ? 'skills.importUserSkill' : 'skills.importGlobalSkill'),
          icon: <Folder size={15} trigger="none" />, run: () => onImport(primaryScope) },
        { label: t(isCodex ? 'skills.importRepoSkill' : 'skills.importLocalSkill'),
          icon: <FolderGit size={15} trigger="none" />, run: () => onImport(secondaryScope) },
      ]} />
    </ListHeader>
    <ListTabs<SkillFilter> label={t('settings.hooks.scope')} value={currentFilter} onChange={onFilterChange}
      options={[
        { value: 'all', label: t('skills.all'), count: totalCount },
        { value: primaryScope, label: t(`skills.${primaryScope}`), count: primaryCount },
        { value: secondaryScope, label: t(`skills.${secondaryScope}`), count: secondaryCount },
      ]} />
    <ListSearch<SkillEnabledFilter> query={searchQuery} onQueryChange={onSearchChange}
      placeholder={t('skills.searchPlaceholder')} label={t('settings.lists.allStates')}
      options={[
        { value: 'all', label: t('settings.lists.allStates'), count: enabledCount + disabledCount },
        { value: 'enabled', label: t('skills.enabled'), count: enabledCount },
        { value: 'disabled', label: t('skills.disabled'), count: disabledCount },
      ]} value={enabledFilter} onChange={onEnabledFilterChange} />
  </div>;
}
