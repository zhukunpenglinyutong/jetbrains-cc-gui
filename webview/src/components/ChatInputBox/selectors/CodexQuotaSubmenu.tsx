import type { TFunction } from 'i18next';
import { useEffect, useReducer } from 'react';
import { useTranslation } from 'react-i18next';
import { useCodexSubscriptionQuota } from '../../../hooks/useCodexPlanUsage';
import type {
  CodexSubscriptionQuotaSnapshot,
  CodexSubscriptionQuotaWindow,
} from '../../../utils/codexSubscriptionQuotaCapabilities';
import { formatQuotaRemaining, ProviderQuotaPanel, ProviderQuotaRow, type ProviderQuotaPanelAnchor } from './ProviderQuotaPanel';

/** Read the remaining share, including older token-based and used-percent-only readings. */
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
  if (typeof entry.usedPercent === 'number' && Number.isFinite(entry.usedPercent)) {
    return Math.max(0, Math.min(100, Math.round(100 - entry.usedPercent)));
  }
  return null;
}

/** Panel subtitle: when the numbers were read, or why there are none. */
function describeReading(
  quota: CodexSubscriptionQuotaSnapshot | null | undefined,
  reported: number,
  visible: number,
  t: TFunction,
): string {
  if (quota === undefined) {
    return t('config.providerQuota.loading', { defaultValue: 'Loading quota...' });
  }
  if (quota === null || quota.status !== 'ok' || reported === 0) {
    return t('config.providerQuota.unavailable', { defaultValue: 'Quota unavailable' });
  }
  if (visible === 0) {
    return t('config.codexQuota.reset', { defaultValue: 'Quota reset. Reopen after the next Codex request to see updated usage.' });
  }
  return t('config.providerQuota.lastUpdated', {
    value: new Date(quota.fetchedAt).toLocaleString(),
    defaultValue: 'Updated {{value}}',
  });
}

function quotaRow(defaultHours: number, entry?: CodexSubscriptionQuotaWindow) {
  const reset = entry?.resetsAt;
  const resetsAt = typeof reset === 'number' && Number.isFinite(reset) && reset > 0 ? reset : null;
  const usedTokens = entry && Number.isFinite(entry.usedTokens) && entry.usedTokens > 0 ? entry.usedTokens : 0;
  return { defaultHours, entry, resetsAt, remainingPercent: remainingPercentOf(entry), usedTokens };
}

/** Codex subscription quota panel. */
export const CodexQuotaSubmenu = ({ id, anchorRef }: ProviderQuotaPanelAnchor) => {
  const { t, i18n } = useTranslation();
  const quota = useCodexSubscriptionQuota();
  const [, refreshRows] = useReducer((tick: number) => tick + 1, 0);
  const now = Date.now();
  const isApiKeyMode = quota?.reasonCode === 'api_key_mode';
  const slots = [quotaRow(5, quota?.windows.fiveHour), quotaRow(168, quota?.windows.weekly)];
  // Successful single-window readings still carry a placeholder for the other slot.
  const reported = quota?.status === 'ok'
    ? slots.filter(row => row.remainingPercent !== null || row.usedTokens > 0)
    : slots;
  const rows = isApiKeyMode ? [] : reported.filter(({ resetsAt }) => resetsAt === null || resetsAt > now);
  const nextReset = quota?.status === 'ok'
    ? Math.min(...rows.map(({ resetsAt }) => resetsAt ?? Infinity))
    : Infinity;

  useEffect(() => {
    if (!Number.isFinite(nextReset)) return;
    let timer: number | undefined;
    const checkReset = () => {
      const remaining = nextReset - Date.now();
      if (remaining <= 0) {
        refreshRows();
      } else {
        // Monthly windows can outlast the browser's signed 32-bit timeout.
        timer = window.setTimeout(checkReset, Math.min(remaining, 2_147_483_647));
      }
    };
    checkReset();
    return () => window.clearTimeout(timer);
  }, [nextReset]);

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
  const describeWindow = ({ remainingPercent, resetsAt, usedTokens }: ReturnType<typeof quotaRow>) => {
    if (remainingPercent !== null) {
      return formatQuotaRemaining(t, remainingPercent, resetsAt);
    }
    if (usedTokens > 0) {
      return t('config.providerQuota.windowUsedOnly', {
        used: Math.trunc(usedTokens).toLocaleString(),
        defaultValue: '{{used}} used',
      });
    }
    return t('config.providerQuota.windowUnavailable', { defaultValue: 'Unavailable' });
  };

  const description = isApiKeyMode
    ? t('config.codexQuota.apiKeyMode', { defaultValue: 'API key mode has no subscription quota' })
    : describeReading(quota, reported.length, rows.length, t);

  return (
    <ProviderQuotaPanel
      id={id}
      anchorRef={anchorRef}
      title={t('config.codexQuota.title', { defaultValue: 'Codex quota' })}
      description={description}
    >
      {rows.map(row => (
        <ProviderQuotaRow key={row.defaultHours} label={rowLabel(row.entry, row.defaultHours)} description={describeWindow(row)} />
      ))}
    </ProviderQuotaPanel>
  );
};

export default CodexQuotaSubmenu;
