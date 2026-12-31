import ChevronLeft from 'kubai-icons-react/line/icons/chevron-left';
import ChevronRight from 'kubai-icons-react/line/icons/chevron-right';
import SettingsIcon from 'kubai-icons-react/line/icons/settings';
import MonitorIcon from 'kubai-icons-react/line/icons/monitor';
import LayoutGridIcon from 'kubai-icons-react/line/icons/layout-grid';
import ChartColumnIncreasingIcon from 'kubai-icons-react/line/icons/chart-column-increasing';
import NotebookPenIcon from 'kubai-icons-react/line/icons/notebook-pen';
import SparklesIcon from 'kubai-icons-react/line/icons/sparkles';
import GitCommitIcon from 'kubai-icons-react/line/icons/git-commit';
import BotIcon from 'kubai-icons-react/line/icons/bot';
import BookOpenIcon from 'kubai-icons-react/line/icons/book-open';
import ServerIcon from 'kubai-icons-react/line/icons/server';
import ZapIcon from 'kubai-icons-react/line/icons/zap';
import ShieldCheckIcon from 'kubai-icons-react/line/icons/shield-check';
import MoreHorizontalIcon from 'kubai-icons-react/line/icons/more-horizontal';
import MessagesSquareIcon from 'kubai-icons-react/line/icons/messages-square';
import PawIcon from 'kubai-icons-react/line/icons/paw';
import SquareTerminalIcon from 'kubai-icons-react/line/icons/square-terminal';
import styles from './style.module.less';
import type { KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import Tooltip from 'antd/es/tooltip';

export type SettingsTab = 'basic' | 'providers' | 'dependencies' | 'usage' | 'permissions' | 'promptEnhancer' | 'commit' | 'mcp' | 'agents' | 'prompts' | 'skills' | 'hooks' | 'other' | 'community' | 'pets' | 'sshConnections';

interface SidebarItem {
  key: SettingsTab;
  icon: typeof SettingsIcon;
  labelKey: string; // Changed to i18n translation key
}

export const sidebarGroups: { key: string; items: SidebarItem[] }[] = [
  { key: 'connection', items: [
    { key: 'basic', icon: SettingsIcon, labelKey: 'settings.basic.title' },
    { key: 'providers', icon: MonitorIcon, labelKey: 'settings.providers' },
    { key: 'sshConnections', icon: SquareTerminalIcon, labelKey: 'remoteTarget.settings.title' },
    { key: 'dependencies', icon: LayoutGridIcon, labelKey: 'settings.dependencies' },
    { key: 'usage', icon: ChartColumnIncreasingIcon, labelKey: 'settings.usage' },
  ] },
  { key: 'prompts', items: [
    { key: 'prompts', icon: NotebookPenIcon, labelKey: 'settings.prompts' },
    { key: 'promptEnhancer', icon: SparklesIcon, labelKey: 'settings.promptEnhancer.title' },
    { key: 'commit', icon: GitCommitIcon, labelKey: 'settings.commit.title' },
  ] },
  { key: 'extensions', items: [
    { key: 'agents', icon: BotIcon, labelKey: 'settings.agents' },
    { key: 'skills', icon: BookOpenIcon, labelKey: 'settings.skills' },
    { key: 'mcp', icon: ServerIcon, labelKey: 'settings.mcp' },
    { key: 'hooks', icon: ZapIcon, labelKey: 'settings.hooks.title' },
    { key: 'permissions', icon: ShieldCheckIcon, labelKey: 'settings.permissions' },
  ] },
  { key: 'maintenance', items: [
    { key: 'other', icon: MoreHorizontalIcon, labelKey: 'settings.other.title' },
    { key: 'community', icon: MessagesSquareIcon, labelKey: 'settings.community' },
    { key: 'pets', icon: PawIcon, labelKey: 'preview.groups.pets' },
  ] },
];

interface SettingsSidebarProps {
  currentTab: SettingsTab;
  onTabChange: (tab: SettingsTab) => void;
  isCollapsed: boolean;
  onToggleCollapse: () => void;
  disabledTabs?: SettingsTab[];
  onDisabledTabClick?: (tab: SettingsTab) => void;
}

const SettingsSidebar = ({
  currentTab,
  onTabChange,
  isCollapsed,
  onToggleCollapse,
  disabledTabs = [],
  onDisabledTabClick,
}: SettingsSidebarProps) => {
  const { t } = useTranslation();

  const renderItem = (item: SidebarItem) => {
    const label = t(item.labelKey);
    const isDisabled = disabledTabs.includes(item.key);
    const activateItem = () => {
      if (isDisabled) {
        onDisabledTabClick?.(item.key);
        return;
      }
      onTabChange(item.key);
    };
    const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      event.preventDefault();
      activateItem();
    };
    const sidebarItem = (
      <div
        className={`${styles.sidebarItem} ${currentTab === item.key ? styles.active : ''} ${isDisabled ? styles.disabled : ''}`}
        role="button"
        tabIndex={0}
        onClick={activateItem}
        onKeyDown={handleKeyDown}
        aria-label={label}
        data-settings-tab={item.key}
        aria-current={currentTab === item.key ? 'page' : undefined}
        aria-disabled={isDisabled}
      >
        <item.icon trigger="parent" size={16} />
        <span className={styles.sidebarItemText}>{label}</span>
      </div>
    );

    return (
      <Tooltip
        key={item.key}
        title={isCollapsed ? label : null}
        trigger={['hover', 'focus']}
        placement="right"
        color="var(--dropdown-bg)"
        // antd cannot parse a CSS variable and picks white text, which vanishes on the light theme's background.
        styles={{ root: { pointerEvents: 'none' }, container: { color: 'var(--text-primary)', pointerEvents: 'none' } }}
        mouseEnterDelay={0.15}
        destroyOnHidden
      >
        {sidebarItem}
      </Tooltip>
    );
  };

  return (
    <div className={`${styles.sidebar} ${isCollapsed ? styles.collapsed : ''}`}>
      <div className={styles.sidebarItems}>
        {sidebarGroups.map((group) => (
          <div key={group.key} className={styles.sidebarGroup}>
            {group.items.map(renderItem)}
          </div>
        ))}
      </div>

      {/* Collapse toggle button */}
      <div
        className={styles.sidebarToggle}
        onClick={onToggleCollapse}
        title={isCollapsed ? t('settings.sidebar.expand') : t('settings.sidebar.collapse')}
      >
        {isCollapsed ? <ChevronRight size={16} trigger="parent" /> : <ChevronLeft size={16} trigger="parent" />}
      </div>
    </div>
  );
};

export default SettingsSidebar;
