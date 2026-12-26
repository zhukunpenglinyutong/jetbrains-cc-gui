import { PreviewTrigger } from '../../settings/preview/SettingRow';
import Switch from 'antd/es/switch';

interface ConfigSwitchOptionProps {
  preview: 'stream' | 'thinking';
  label: string;
  value?: boolean;
  defaultChecked: boolean;
  disabled?: boolean;
  title?: string;
  onChange?: (enabled: boolean) => void;
  onMouseEnter: () => void;
}

export const ConfigSwitchOption = ({
  preview,
  label,
  value,
  defaultChecked,
  disabled = false,
  title,
  onChange,
  onMouseEnter,
}: ConfigSwitchOptionProps) => (
  <div
    className={`selector-option${disabled ? ' disabled' : ''}`}
    aria-disabled={disabled}
    title={title}
    onMouseEnter={onMouseEnter}
    style={{ justifyContent: 'space-between', cursor: 'default' }}
  >
    <PreviewTrigger id={preview} label={label} />
    <Switch
      aria-label={label}
      size="small"
      disabled={disabled}
      checked={value ?? defaultChecked}
      onClick={(checked, e) => {
        e.stopPropagation();
        if (!disabled) onChange?.(checked);
      }}
    />
  </div>
);

export default ConfigSwitchOption;
