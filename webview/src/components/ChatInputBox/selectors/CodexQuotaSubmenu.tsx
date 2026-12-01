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
  const { t, i18n } = useTranslation();
  const quota = useCodexSubscriptionQuota();

  // API-key providers are billed per token and have no subscription quota.
  const isApiKeyMode = quota?.reasonCode === 'api_key_mode';
  // The payload reports each window's real span, so a slot label baked into the
  // UI would mislabel windows the API resized; fall back to the slot's default.
  const windowUsageLabel = (hours: number) => {
    if (hours === 5) {
      return t('config.codexQuota.fiveHour', { defaultValue: '5h usage' });
    }
    if (hours === 168) {
      return t('config.codexQuota.weekly', { defaultValue: 'Weekly usage' });
    }
    if (hours === 720) {
      return t('config.codexQuota.monthly', { defaultValue: 'Monthly usage' });
    }
    const wholeDays = hours % 24 === 0;
    const period = new Intl.NumberFormat(i18n.language, {
      style: 'unit', unit: wholeDays ? 'day' : 'hour', unitDisplay: 'long',
    }).format(wholeDays ? hours / 24 : hours);
    return t('config.codexQuota.periodUsage', { period, defaultValue: 'Usage over {{period}}' });
  };
  const rowLabel = (entry: CodexSubscriptionQuotaWindow | undefined, defaultHours: number) => {
    const hours = entry?.windowHours;
    return windowUsageLabel(typeof hours === 'number' && Number.isFinite(hours) && hours > 0 ? hours : defaultHours);
  };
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
          <ProviderQuotaRow label={rowLabel(quota?.windows.fiveHour, 5)} description={describeWindow(quota?.windows.fiveHour)} />
          <ProviderQuotaRow label={rowLabel(quota?.windows.weekly, 168)} description={describeWindow(quota?.windows.weekly)} />
        </>
      )}
    </ProviderQuotaPanel>
  );
};

export default CodexQuotaSubmenu;
