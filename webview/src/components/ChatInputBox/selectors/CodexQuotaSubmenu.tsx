import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import { useCodexSubscriptionQuota } from '../../../hooks/useCodexPlanUsage';
import type {
  CodexSubscriptionQuotaSnapshot,
  CodexSubscriptionQuotaWindow,
} from '../../../utils/codexSubscriptionQuotaCapabilities';
import { formatQuotaRemaining, ProviderQuotaPanel, ProviderQuotaRow, type ProviderQuotaPanelAnchor } from './ProviderQuotaPanel';

/**
 * Remaining share for one window: the reported percent first, the token ratio
 * only for older payloads that never carried one.
 */
function remainingPercentOf(entry: CodexSubscriptionQuotaWindow | undefined): number | null {
  if (!entry) return null;
  const percent = entry.remainingPercent;
  if (typeof percent === 'number' && Number.isFinite(percent)) {
    return Math.max(0, Math.min(100, Math.round(percent)));
  }
  const limit = entry.limitTokens;
  const remaining = entry.remainingTokens;
  if (typeof limit === 'number' && Number.isFinite(limit) && limit > 0
    && typeof remaining === 'number' && Number.isFinite(remaining)) {
    return Math.max(0, Math.min(100, Math.round(remaining / limit * 100)));
  }
  return null;
}

/** Panel subtitle: when the numbers were read, or why there are none. */
function describeReading(quota: CodexSubscriptionQuotaSnapshot | null | undefined, t: TFunction): string {
  if (quota === undefined) {
    return t('config.providerQuota.loading', { defaultValue: 'Loading quota...' });
  }
  if (quota === null || quota.status !== 'ok') {
    return t('config.providerQuota.unavailable', { defaultValue: 'Quota unavailable' });
  }
  return t('config.providerQuota.lastUpdated', {
    value: new Date(quota.fetchedAt).toLocaleString(),
    defaultValue: 'Updated {{value}}',
  });
}

/** Codex subscription quota panel. */
export const CodexQuotaSubmenu = ({ id, anchorRef }: ProviderQuotaPanelAnchor) => {
  const { t } = useTranslation();
  const quota = useCodexSubscriptionQuota();

  // API-key providers are billed per token and have no subscription quota.
  const isApiKeyMode = quota?.reasonCode === 'api_key_mode';
  const describeWindow = (entry: CodexSubscriptionQuotaWindow | undefined) => {
    const ratio = remainingPercentOf(entry);
    if (ratio !== null) {
      return formatQuotaRemaining(t, ratio, entry?.resetsAt);
    }
    if (entry && Number.isFinite(entry.usedTokens) && entry.usedTokens > 0) {
      return t('config.providerQuota.windowUsedOnly', {
        used: Math.trunc(entry.usedTokens).toLocaleString(),
        defaultValue: '{{used}} used',
      });
    }
    return t('config.providerQuota.windowUnavailable', { defaultValue: 'Unavailable' });
  };

  const description = isApiKeyMode
    ? t('config.codexQuota.apiKeyMode', { defaultValue: 'API key mode has no subscription quota' })
    : describeReading(quota, t);

  return (
    <ProviderQuotaPanel
      id={id}
      anchorRef={anchorRef}
      title={t('config.codexQuota.title', { defaultValue: 'Codex quota' })}
      description={description}
    >
      {isApiKeyMode ? null : (
        <>
          <ProviderQuotaRow label={t('config.codexQuota.fiveHour', { defaultValue: '5h usage' })} description={describeWindow(quota?.windows.fiveHour)} />
          <ProviderQuotaRow label={t('config.codexQuota.weekly', { defaultValue: 'Weekly usage' })} description={describeWindow(quota?.windows.weekly)} />
        </>
      )}
    </ProviderQuotaPanel>
  );
};

export default CodexQuotaSubmenu;
