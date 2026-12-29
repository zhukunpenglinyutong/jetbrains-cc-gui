import { useTranslation } from 'react-i18next';
import { SettingRow, ShortcutChoice } from '../preview/SettingRow';

export interface SendShortcutSectionProps {
  id?: 'shortcut' | 'reviewKey';
  disabled?: boolean;
  sendShortcut: 'enter' | 'cmdEnter';
  onSendShortcutChange: (shortcut: 'enter' | 'cmdEnter') => void;
}

export function SendShortcutSection({
  id = 'shortcut', disabled, sendShortcut, onSendShortcutChange,
}: SendShortcutSectionProps) {
  const { t } = useTranslation();
  const modified = sendShortcut === 'cmdEnter';
  return <SettingRow id={id} modified={modified} hint={t(modified ? 'preview.enterBreak' : 'preview.shiftBreak')}>
    <ShortcutChoice label={t('preview.' + id + '.name')} disabled={disabled} modified={modified}
      onChange={value => onSendShortcutChange(value ? 'cmdEnter' : 'enter')} />
  </SettingRow>;
}
