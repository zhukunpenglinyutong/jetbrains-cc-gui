import { useTranslation } from 'react-i18next';
import { FilterEmpty, ListGroup, ListSummary } from '../settings/shared/GroupedList';
import styles from '../settings/shared/grouped-list.module.less';
import type { Skill } from '../../types/skill';
import { SkillListItem } from './SkillListItem';

interface SkillListProps {
  skills: Skill[];
  filtered: boolean;
  onReset: () => void;
  loading: boolean;
  expandedSkills: Set<string>;
  togglingSkills: Set<string>;
  onToggleExpand: (skillId: string) => void;
  onToggle: (skill: Skill, e: React.MouseEvent) => void;
  onOpen: (skill: Skill) => void;
  onDelete: (skill: Skill) => void;
}

export function SkillList({
  skills, filtered, onReset,
  loading,
  expandedSkills,
  togglingSkills,
  onToggleExpand,
  onToggle,
  onOpen,
  onDelete,
}: SkillListProps) {
  const { t } = useTranslation();

  const scopes = ['repo', 'local', 'user', 'global'] as const;
  return <>
    <div className={styles.body}>
      {scopes.map(scope => {
        const items = skills.filter(skill => skill.scope === scope);
        return items.length > 0 && (
          <ListGroup key={scope} title={t(`skills.${scope}`)} count={items.length}>
            {items.map(skill => (
              <SkillListItem key={skill.id} skill={skill}
                expanded={expandedSkills.has(skill.id)}
                toggling={togglingSkills.has(skill.id)}
                onToggleExpand={onToggleExpand} onToggle={onToggle}
                onOpen={onOpen} onDelete={onDelete} />
            ))}
          </ListGroup>
        );
      })}
      {!skills.length && (loading ? <div className={styles.empty}>{t('common.loading')}</div>
        : filtered ? <FilterEmpty onReset={onReset} />
        : <div className={styles.empty}>{t('skills.noSkills')}<p>{t('skills.importHint')}</p></div>)}
    </div>
    <ListSummary total={skills.length} active={skills.filter(skill => skill.enabled).length} />
  </>;
}
