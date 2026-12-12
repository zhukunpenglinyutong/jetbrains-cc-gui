import Switch from 'antd/es/switch';

interface ModelConfigToggleRowProps {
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
      data-testid={testId}
      role="switch"
      aria-label={label}
      aria-checked={enabled}
      tabIndex={0}
      style={{ justifyContent: 'space-between', cursor: 'pointer' }}
      title={description}
      onMouseEnter={onHover}
      onClick={(event) => { event.stopPropagation(); onChange?.(!enabled); }}
      onKeyDown={(event) => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault();
        event.stopPropagation();
        onChange?.(!enabled);
      }}
    >
      <span>{label}</span>
      <Switch
        size="small"
        checked={enabled}
        tabIndex={-1}
        aria-hidden="true"
        onClick={(checked, event) => { event.stopPropagation(); onChange?.(checked); }}
      />
    </div>
  );
}
