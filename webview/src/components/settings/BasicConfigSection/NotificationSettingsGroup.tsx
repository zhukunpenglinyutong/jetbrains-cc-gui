import Volume2Icon from 'kubai-icons-react/line/icons/volume-2';
import InfoIcon from 'kubai-icons-react/line/icons/info';
import FolderOpenIcon from 'kubai-icons-react/line/icons/folder-open';
import FileIcon from 'kubai-icons-react/line/icons/file';
import { useMemo, useContext } from 'react';
import { useTranslation } from 'react-i18next';
import styles from './style.module.less';
import { Matches, PreviewTrigger, SettingsGroup, ToggleSetting } from '../preview/SettingRow';
import { channelPairs } from '../preview/catalog';
import Check from 'kubai-icons-react/line/icons/check';
import Bell from 'kubai-icons-react/line/icons/bell';
import rows from '../preview/rows.module.less';
import { SoundSelectUpward } from './SoundSelectUpward';

export interface NotificationSettingsGroupProps {
  soundNotificationEnabled: boolean;
  onSoundNotificationEnabledChange: (enabled: boolean) => void;
  soundOnlyWhenUnfocused: boolean;
  onSoundOnlyWhenUnfocusedChange: (enabled: boolean) => void;
  selectedSound: string;
  onSelectedSoundChange: (soundId: string) => void;
  customSoundPath: string;
  onCustomSoundPathChange: (path: string) => void;
  onSaveCustomSoundPath: () => void;
  onTestSound: () => void;
  onBrowseSound: () => void;
  taskCompletionNotificationEnabled: boolean;
  onTaskCompletionNotificationEnabledChange: (enabled: boolean) => void;
  askUserQuestionNotificationEnabled: boolean;
  onAskUserQuestionNotificationEnabledChange: (enabled: boolean) => void;
  systemNotificationOnlyWhenUnfocused: boolean;
  onSystemNotificationOnlyWhenUnfocusedChange: (enabled: boolean) => void;
  askUserQuestionSoundNotificationEnabled: boolean;
  onAskUserQuestionSoundNotificationEnabledChange: (enabled: boolean) => void;
}

/** Message notification settings (grouped): system + sound toggles and their detail settings. */
export function NotificationSettingsGroup({
  soundNotificationEnabled,
  onSoundNotificationEnabledChange,
  soundOnlyWhenUnfocused,
  onSoundOnlyWhenUnfocusedChange,
  selectedSound,
  onSelectedSoundChange,
  customSoundPath,
  onCustomSoundPathChange,
  onSaveCustomSoundPath,
  onTestSound,
  onBrowseSound,
  taskCompletionNotificationEnabled,
  onTaskCompletionNotificationEnabledChange,
  askUserQuestionNotificationEnabled,
  onAskUserQuestionNotificationEnabledChange,
  systemNotificationOnlyWhenUnfocused,
  onSystemNotificationOnlyWhenUnfocusedChange,
  askUserQuestionSoundNotificationEnabled,
  onAskUserQuestionSoundNotificationEnabledChange,
}: NotificationSettingsGroupProps) {
  const { t } = useTranslation();

  const soundOptions = useMemo(() => [
    { value: 'default', label: t('settings.basic.soundNotification.soundDefault') },
    { value: 'chime', label: t('settings.basic.soundNotification.soundChime') },
    { value: 'bell', label: t('settings.basic.soundNotification.soundBell') },
    { value: 'ding', label: t('settings.basic.soundNotification.soundDing') },
    { value: 'success', label: t('settings.basic.soundNotification.soundSuccess') },
    { value: 'custom', label: t('settings.basic.soundNotification.soundCustom') },
  ], [t]);

  const channels = {
    ask: [askUserQuestionNotificationEnabled, onAskUserQuestionNotificationEnabledChange],
    askSound: [askUserQuestionSoundNotificationEnabled, onAskUserQuestionSoundNotificationEnabledChange],
    done: [taskCompletionNotificationEnabled, onTaskCompletionNotificationEnabledChange],
    doneSound: [soundNotificationEnabled, onSoundNotificationEnabledChange],
    focus: [systemNotificationOnlyWhenUnfocused, onSystemNotificationOnlyWhenUnfocusedChange],
    quiet: [soundOnlyWhenUnfocused, onSoundOnlyWhenUnfocusedChange],
  } as const;

  if (useContext(Matches)) {
    return channelPairs.flat().map(id => (
      <ToggleSetting key={id} id={id} checked={channels[id][0]} onChange={channels[id][1]} />
    ));
  }

  return (
    <SettingsGroup group="alerts" icon={Bell}>
      <table className={rows.table} aria-label={t('preview.groups.alerts')}>
        <thead><tr>
          <th scope="col">{t('preview.when')}</th>
          <th scope="col">{t('preview.notification')}</th>
          <th scope="col">{t('preview.audio')}</th>
        </tr></thead>
        <tbody>
          {channelPairs.map(pair => (
            <tr key={pair[0]}>
              <th scope="row"><PreviewTrigger id={pair[0]} label={t('preview.' + pair[0] + '.event')} /></th>
              {pair.map(id => {
                const [checked, onChange] = channels[id];
                return <td key={id} data-setting={id}>
                  <label data-kubai-trigger>
                    <input type="checkbox" checked={checked} aria-label={t('preview.' + id + '.name')}
                      onChange={e => onChange(e.target.checked)} />
                    <span><Check size={13} strokeWidth={2.7} trigger="parent" /></span>
                  </label>
                </td>;
              })}
            </tr>
          ))}
        </tbody>
      </table>
      {(soundNotificationEnabled || askUserQuestionSoundNotificationEnabled) && (
        <div className={styles.customSoundSection}>
          <div className={styles.fieldHeader}>
            <Volume2Icon size={16} trigger="parent" />
            <span className={styles.fieldLabel}>{t('settings.basic.soundNotification.selectSound')}</span>
          </div>
          <SoundSelectUpward
            label={t('settings.basic.soundNotification.selectSound')}
            value={selectedSound}
            onChange={onSelectedSoundChange}
            options={soundOptions}
            onTestSound={onTestSound}
            testSoundLabel={t('settings.basic.soundNotification.testSound')}
          />

          {selectedSound === 'custom' && (
            <div className={styles.customSoundFileSection}>
              <div className={styles.fieldHeader}>
                <FileIcon size={16} trigger="parent" />
                <span className={styles.fieldLabel}>{t('settings.basic.soundNotification.customSound')}</span>
              </div>
              <div className={styles.nodePathInputWrapper}>
                <input
                  type="text"
                  className={styles.nodePathInput}
                  placeholder={t('settings.basic.soundNotification.customSoundPlaceholder')}
                  value={customSoundPath}
                  onChange={(e) => onCustomSoundPathChange(e.target.value)}
                />
                <button
                  className={styles.saveBtn}
                  onClick={onBrowseSound}
                  title={t('settings.basic.soundNotification.browse')}
                >
                  <FolderOpenIcon size={16} trigger="parent" />
                </button>
                <button
                  className={styles.saveBtn}
                  onClick={onSaveCustomSoundPath}
                >
                  {t('common.save')}
                </button>
              </div>
              <small className={styles.formHint}>
                <InfoIcon size={16} trigger="parent" />
                <span>{t('settings.basic.soundNotification.customSoundHint')}</span>
              </small>
            </div>
          )}
        </div>
      )}
    </SettingsGroup>
  );
}
