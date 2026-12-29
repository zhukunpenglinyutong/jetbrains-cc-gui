import { useTranslation } from 'react-i18next';
import Folder from 'kubai-icons-react/line/icons/folder';
import FolderGit from 'kubai-icons-react/line/icons/folder-git';
import Pencil from 'kubai-icons-react/line/icons/pencil-line';
import Trash from 'kubai-icons-react/line/icons/trash';
import type { Skill } from '../../types/skill';
import { PreviewTrigger } from '../settings/preview/SettingRow';
import { ListEntry, ListSwitch } from '../settings/shared/GroupedList';
import styles from '../settings/shared/grouped-list.module.less';

interface SkillListItemProps {
  skill: Skill;
  expanded: boolean;
  toggling: boolean;
  onToggleExpand: (skillId: string) => void;
  onToggle: (skill: Skill, e: React.MouseEvent) => void;
  onOpen: (skill: Skill) => void;
  onDelete: (skill: Skill) => void;
}

export function SkillListItem({
  skill, expanded, toggling, onToggleExpand, onToggle, onOpen, onDelete,
}: SkillListItemProps) {
  const { t } = useTranslation();
  const Icon = skill.scope === 'local' || skill.scope === 'repo' ? FolderGit : Folder;
  return (
    <ListEntry className="skill-card" enabled={skill.enabled} expanded={expanded}
      title={skill.path} onExpand={() => onToggleExpand(skill.id)} icon={<Icon size={15} trigger="none" />}
      label={<span className={styles.name}>{skill.name}</span>}
      controls={<ListSwitch enabled={skill.enabled} label={t('preview.skill.name') + ' · ' + skill.name}
        title={t(skill.enabled ? 'chat.clickToDisable' : 'chat.clickToEnable')}
        busy={toggling} onToggle={event => onToggle(skill, event)} />}>
      {() => <>
        <p>{skill.description || t('skills.noDescription')}</p>
        <code>{skill.path}</code>
        <div className={styles.actions}>
          <PreviewTrigger id="skill" label={t('settings.lists.preview')} />
          <button type="button" onClick={() => onOpen(skill)}>
            <Pencil size={14} trigger="none" aria-hidden />{t('common.edit')}
          </button>
          <button type="button" className={styles.danger} onClick={() => onDelete(skill)}>
            <Trash size={14} trigger="none" aria-hidden />{t('common.delete')}
          </button>
        </div>
      </>}
    </ListEntry>
  );
}
