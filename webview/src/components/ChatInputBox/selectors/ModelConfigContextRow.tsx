import { PreviewTrigger } from '../../settings/preview/SettingRow';
import { useTranslation } from 'react-i18next';
import Switch from 'antd/es/switch';

interface ModelConfigContextRowProps {
  visible: boolean;
  supported: boolean;
  enabled: boolean;
  onChange?: (enabled: boolean) => void;
  onHover: () => void;
}

export const ModelConfigContextRow = ({
  visible,
  supported,
  enabled,
  onChange,
  onHover,
}: ModelConfigContextRowProps) => {
  const { t } = useTranslation();
  if (!visible) return null;
  return (
    <div
      className="selector-option"
      data-testid="model-config-option-context"
      onMouseEnter={onHover}
      style={{ justifyContent: 'space-between', cursor: 'default' }}
      title={supported
        ? t('models.longContext.tooltipEnabled')
        : t('models.longContext.tooltipDisabled')}
    >
      <PreviewTrigger id="context" label={t('modelConfig.context', { defaultValue: '1M Context' })} />
      <Switch
        aria-label={t('modelConfig.context')}
        size="small"
        checked={supported ? enabled : false}
        disabled={!supported}
        onClick={(checked, event) => {
          event.stopPropagation();
          onChange?.(checked);
        }}
      />
    </div>
  );
};
