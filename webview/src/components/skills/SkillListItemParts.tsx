import Trash from 'kubai-icons-react/line/icons/trash';
import PencilLine from 'kubai-icons-react/line/icons/pencil-line';
import Download from 'kubai-icons-react/line/icons/download';
import Globe from 'kubai-icons-react/line/icons/globe';
import Loading from 'kubai-icons-react/line/icons/loader-circle';
import Ban from 'kubai-icons-react/line/icons/ban';
import Check from 'kubai-icons-react/line/icons/check';
import { PreviewTrigger } from '../settings/preview/SettingRow';
import ChevronDown from 'kubai-icons-react/line/icons/chevron-down';
import ChevronRight from 'kubai-icons-react/line/icons/chevron-right';
import Folder from 'kubai-icons-react/line/icons/folder';
import { useTranslation } from 'react-i18next';
import type { Skill } from '../../types/skill';

// Icon colors
const ICON_COLORS = [
  '#3B82F6', '#10B981', '#8B5CF6', '#F59E0B',
  '#EF4444', '#EC4899', '#06B6D4', '#6366F1',
];

function getIconColor(skillId: string): string {
  let hash = 0;
  for (let i = 0; i < skillId.length; i++) {
    hash = skillId.charCodeAt(i) + ((hash << 5) - hash);
  }
  return ICON_COLORS[Math.abs(hash) % ICON_COLORS.length];
}

function getSkillIconStyle(skillId: string, enabled: boolean): React.CSSProperties {
  return { color: enabled ? getIconColor(skillId) : 'var(--text-tertiary)' };
}

/** Colored folder icon for a skill, tinted by id hash when enabled */
export function SkillIcon({ skill }: { skill: Skill }) {
  return (
    <div className="skill-icon-wrapper" style={getSkillIconStyle(skill.id, skill.enabled)}>
      <Folder color="white" size={16} trigger="parent" />
    </div>
  );
}

interface SkillCardHeaderProps {
  skill: Skill;
  expanded: boolean;
  toggling: boolean;
  onToggleExpand: (skillId: string) => void;
  onToggle: (skill: Skill, e: React.MouseEvent) => void;
}

/** Card header row: enable toggle, icon, name, scope badge, expand indicator */
export function SkillCardHeader({
  skill,
  expanded,
  toggling,
  onToggleExpand,
  onToggle,
}: SkillCardHeaderProps) {
  const { t } = useTranslation();

  // Scope label mapping for readable badge text
  const scopeLabelMap: Record<string, string> = {
    user: t('skills.user'),
    repo: t('skills.repo'),
    global: t('chat.global'),
    local: t('chat.localProject'),
  };

  return (
    <div className="card-header" onClick={() => onToggleExpand(skill.id)}>
      {/* Enable/disable toggle */}
      <button
        className={`toggle-switch ${skill.enabled ? 'enabled' : 'disabled'} ${toggling ? 'loading' : ''}`}
        onClick={(e) => onToggle(skill, e)}
        aria-pressed={skill.enabled}
        aria-label={t('preview.skill.name') + ' · ' + skill.name}
        disabled={toggling}
        title={skill.enabled ? t('chat.clickToDisable') : t('chat.clickToEnable')}
      >
        {toggling ? (
          <Loading className="codicon-modifier-spin" size={14} trigger="parent" />
        ) : skill.enabled ? (
          <Check size={14} trigger="parent" />
        ) : (
          <Ban size={14} trigger="parent" />
        )}
      </button>

      <SkillIcon skill={skill} />

      <div className="skill-info">
        <div className="skill-header-row">
          <PreviewTrigger id="skill" label={skill.name} />
          <span className={`scope-badge ${skill.scope}`}>
            {skill.scope === 'global' || skill.scope === 'user'
              ? <Globe size={12} trigger="parent" /> : <Download size={12} trigger="parent" />}
            {scopeLabelMap[skill.scope] || skill.scope}
          </span>
          {!skill.enabled && (
            <span className="status-badge disabled">
              {t('chat.disabled')}
            </span>
          )}
        </div>
        <div className="skill-path" title={skill.path}>{skill.path}</div>
      </div>

      <button type="button" className="expand-indicator" aria-expanded={expanded} aria-label={t(expanded ? 'common.collapse' : 'common.expand') + ' · ' + skill.name}>
        {expanded ? <ChevronDown size={14} trigger="parent" /> : <ChevronRight size={14} trigger="parent" />}
      </button>
    </div>
  );
}

interface SkillExpandedContentProps {
  skill: Skill;
  onOpen: (skill: Skill) => void;
  onDelete: (skill: Skill) => void;
}

/** Expanded detail panel: description section and edit/delete actions */
export function SkillExpandedContent({ skill, onOpen, onDelete }: SkillExpandedContentProps) {
  const { t } = useTranslation();

  return (
    <div className="card-content">
      <div className="info-section">
        {skill.description ? (
          <div className="description-container">
            <div className="description-label">{t('skills.description')}:</div>
            <div className="description-content">{skill.description}</div>
          </div>
        ) : (
          <div className="description-placeholder">{t('skills.noDescription')}</div>
        )}
      </div>

      <div className="actions-section">
        <button className="action-btn edit-btn" onClick={() => onOpen(skill)}>
          <PencilLine size={14} trigger="parent" /> {t('common.edit')}
        </button>
        <button className="action-btn delete-btn" onClick={() => onDelete(skill)}>
          <Trash size={14} trigger="parent" /> {t('common.delete')}
        </button>
      </div>
    </div>
  );
}
