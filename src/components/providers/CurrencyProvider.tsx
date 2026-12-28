'use client';

import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { formatCurrency, normalizeCurrency } from '@/lib/format';

interface CurrencyContextValue {
  /** Currency configured in Settings (INR, USD, ...). */
  currency: string;
  /** Update the active currency locally (e.g. right after Settings is saved). */
  setCurrency: (currency: string) => void;
  /** Re-read the currency from /api/settings. */
  refresh: () => void;
  /** Format an amount in the configured currency, or an explicit currency for a row. */
  format: (amount: number | null | undefined, code?: string) => string;
}

const CurrencyContext = createContext<CurrencyContextValue>({
  currency: 'INR',
  setCurrency: () => {},
  refresh: () => {},
  format: (amount, code) => formatCurrency(amount, code || 'INR'),
});

export function CurrencyProvider({ children }: { children: ReactNode }) {
  const [currency, setCurrencyState] = useState('INR');

  const refresh = useCallback(() => {
    fetch('/api/settings')
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (data?.settings?.currency) setCurrencyState(normalizeCurrency(data.settings.currency));
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    refresh();
  }, [refresh]);

  const value = useMemo<CurrencyContextValue>(() => ({
    currency,
    setCurrency: (next: string) => setCurrencyState(normalizeCurrency(next)),
    refresh,
    format: (amount: number | null | undefined, code?: string) => formatCurrency(amount, code || currency),
  }), [currency, refresh]);

  return <CurrencyContext.Provider value={value}>{children}</CurrencyContext.Provider>;
}

export function useCurrency(): CurrencyContextValue {
  return useContext(CurrencyContext);
}
