export const SUPPORTED_CURRENCIES = ['INR', 'USD', 'EUR', 'GBP', 'AED', 'SGD', 'AUD', 'CAD'] as const;
export type SupportedCurrency = (typeof SUPPORTED_CURRENCIES)[number];

export function isSupportedCurrency(value: unknown): value is SupportedCurrency {
  return typeof value === 'string' && (SUPPORTED_CURRENCIES as readonly string[]).includes(value.toUpperCase());
}

/** Coerce a stored/incoming currency code to a supported one (defaults to INR). */
export function normalizeCurrency(value: unknown, fallback: SupportedCurrency = 'INR'): SupportedCurrency {
  return isSupportedCurrency(value) ? (value.toUpperCase() as SupportedCurrency) : fallback;
}

function localeFor(currency: string): string {
  return currency.toUpperCase() === 'INR' ? 'en-IN' : 'en-US';
}

export interface FormatCurrencyOptions {
  minimumFractionDigits?: number;
  maximumFractionDigits?: number;
  compact?: boolean;
}

/**
 * Format an amount using the configured currency. Falls back to INR only when the
 * supplied code is unsupported; invalid amounts render as zero.
 */
export function formatCurrency(amount: number | null | undefined, currency: string = 'INR', options: FormatCurrencyOptions = {}): string {
  const code = normalizeCurrency(currency);
  const value = Number.isFinite(Number(amount)) ? Number(amount) : 0;
  const { minimumFractionDigits = 0, maximumFractionDigits = 2, compact = false } = options;
  try {
    return new Intl.NumberFormat(localeFor(code), {
      style: 'currency',
      currency: code,
      minimumFractionDigits,
      maximumFractionDigits: compact ? (maximumFractionDigits === 2 ? 1 : maximumFractionDigits) : maximumFractionDigits,
      notation: compact ? 'compact' : 'standard',
    }).format(value);
  } catch {
    return `${code} ${value.toFixed(2)}`;
  }
}

/** Currency symbol for a code (e.g. ₹, $, €). */
export function currencySymbol(currency: string = 'INR'): string {
  const code = normalizeCurrency(currency);
  try {
    const parts = new Intl.NumberFormat(localeFor(code), { style: 'currency', currency: code }).formatToParts(1);
    return parts.find((p) => p.type === 'currency')?.value ?? code;
  } catch {
    return code;
  }
}
