import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { amount } from './data';

// Keep the preference from the previous TokenTracker dashboard.
const storageKey = 'tt.tokenFormat';
const nextMode = { compact: 'chinese', chinese: 'full', full: 'compact' } as const;
type Mode = keyof typeof nextMode;

function normalize(value: string | null): Mode {
  return value === 'chinese' || value === 'full' ? value : 'compact';
}

function initialMode(): Mode {
  try {
    return normalize(localStorage.getItem(storageKey));
  } catch {
    return 'compact';
  }
}

export function useTokenFormat() {
  const { t, i18n } = useTranslation(undefined, { keyPrefix: 'usage' });
  const [mode, setMode] = useState(initialMode);
  useEffect(() => {
    const sync = (event: StorageEvent) => {
      if (event.key === storageKey) setMode(normalize(event.newValue));
    };
    window.addEventListener('storage', sync);
    return () => window.removeEventListener('storage', sync);
  }, []);

  function cycle() {
    const next = nextMode[mode];
    setMode(next);
    try {
      localStorage.setItem(storageKey, next);
    } catch {
      // Keep the selection in memory when the IDE blocks storage.
    }
  }

  const language = i18n.language;
  const format = useMemo(() => {
    if (mode === 'compact') return amount;
    if (mode === 'full') return new Intl.NumberFormat(language, { maximumFractionDigits: 0 }).format;
    const chinese = new Intl.NumberFormat(language === 'zh-TW' ? 'zh-TW' : 'zh', {
      notation: 'compact', maximumFractionDigits: 1, useGrouping: false,
    });
    const thousand = t('thousand', { lng: 'zh' });
    return (n: number) => {
      if (n < 1_000) return String(Math.round(n));
      // Chinese compact notation starts at 10,000. Promote 9.95 thousand before rounding.
      if (n < 9_950) return Math.round(n / 100) / 10 + thousand;
      return chinese.format(Math.max(n, 10_000));
    };
  }, [language, mode, t]);
  return { mode, format, cycle };
}
