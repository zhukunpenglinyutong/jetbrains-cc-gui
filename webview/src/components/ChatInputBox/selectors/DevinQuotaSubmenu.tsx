import { useTranslation } from 'react-i18next';
import { useDevinPlanUsage } from '../../../hooks/useDevinPlanUsage';
import { formatPlanUsagePercent } from '../planUsageView';
import { ProviderQuotaPanel, ProviderQuotaRow, type ProviderQuotaPanelAnchor } from './ProviderQuotaPanel';

export function DevinQuotaSubmenu({ id, anchorRef }: ProviderQuotaPanelAnchor) {
  const { t, i18n } = useTranslation();
  const { status, snapshot } = useDevinPlanUsage();
  const description = snapshot?.stale ? t('config.devinQuota.startup') : snapshot?.fetchedAt
    ? t('config.providerQuota.lastUpdated', { value: new Date(snapshot.fetchedAt).toLocaleString(i18n.language) })
    : status === 'loading' ? t('config.providerQuota.loading') : t('config.devinQuota.failed');
  return (
    <ProviderQuotaPanel id={id} anchorRef={anchorRef} title={t('config.devinQuota.title')} description={description}>
      {snapshot?.windows?.map(row => {
        const period = row.label ?? t(row.id === '7d' ? 'config.devinQuota.weekly' : 'config.devinQuota.daily');
        const used = t('chat.planUsage.tooltipWindow', { period, percent: formatPlanUsagePercent(row.usedPct) });
        const left = t('config.providerQuota.windowRemainingPercent', {
          percent: formatPlanUsagePercent(100 - row.usedPct).slice(0, -1),
        });
        const reset = row.resetAt && t('config.devinQuota.reset', { value: new Date(row.resetAt).toLocaleString(i18n.language) });
        return <ProviderQuotaRow key={row.id} label={used} description={reset ? `${left} · ${reset}` : left} />;
      })}
    </ProviderQuotaPanel>
  );
}
