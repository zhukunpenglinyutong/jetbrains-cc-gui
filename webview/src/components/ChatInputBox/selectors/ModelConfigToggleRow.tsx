import { PreviewTrigger } from '../../settings/preview/SettingRow';
import Switch from 'antd/es/switch';

interface ModelConfigToggleRowProps {
  preview: 'ultra' | 'sandbox';
  visible: boolean;
  enabled: boolean;
  testId: string;
  label: string;
  description: string;
  onChange?: (enabled: boolean) => void;
  onHover: () => void;
}

/** Shared boolean switch row inside ModelConfigDropdown with keyboard accessibility. */
export function ModelConfigToggleRow({
  preview,
  visible,
  enabled,
  testId,
  label,
  description,
  onChange,
  onHover,
}: ModelConfigToggleRowProps) {
  if (!visible) return null;
  return (
    <div
      className="selector-option"
      style={{ justifyContent: 'space-between', cursor: 'default' }}
      title={description}
      onMouseEnter={onHover}
    >
      <PreviewTrigger id={preview} label={label} />
      <Switch data-testid={testId} size="small" aria-label={label} checked={enabled}
        onClick={(checked, event) => { event.stopPropagation(); onChange?.(checked); }} />
    </div>
  );
}
