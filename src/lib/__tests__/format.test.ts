import { describe, it, expect } from 'vitest';
import { currencySymbol, formatCurrency, isSupportedCurrency, normalizeCurrency, SUPPORTED_CURRENCIES } from '@/lib/format';

describe('currency helpers', () => {
  it('lists the supported currencies', () => {
    expect(SUPPORTED_CURRENCIES).toContain('INR');
    expect(SUPPORTED_CURRENCIES).toContain('USD');
    expect(SUPPORTED_CURRENCIES).toContain('EUR');
  });

  it('validates supported currency codes', () => {
    expect(isSupportedCurrency('INR')).toBe(true);
    expect(isSupportedCurrency('usd')).toBe(true);
    expect(isSupportedCurrency('XYZ')).toBe(false);
    expect(isSupportedCurrency(null)).toBe(false);
    expect(isSupportedCurrency(42)).toBe(false);
  });

  it('normalizes supported codes and falls back for unknown ones', () => {
    expect(normalizeCurrency('usd')).toBe('USD');
    expect(normalizeCurrency('XYZ')).toBe('INR');
    expect(normalizeCurrency(undefined, 'EUR')).toBe('EUR');
  });

  it('formats INR using Indian digit grouping', () => {
    expect(formatCurrency(1234567, 'INR')).toBe('₹12,34,567');
  });

  it('formats USD and EUR without forcing decimals', () => {
    expect(formatCurrency(1000, 'USD')).toBe('$1,000');
    expect(formatCurrency(1000, 'EUR')).toBe('€1,000');
  });

  it('keeps up to two fraction digits when present', () => {
    expect(formatCurrency(1234.5, 'INR')).toBe('₹1,234.5');
    expect(formatCurrency(1234.567, 'USD')).toBe('$1,234.57');
  });

  it('renders a zero amount as zero in the requested currency', () => {
    expect(formatCurrency(0, 'INR')).toBe('₹0');
    expect(formatCurrency(0, 'USD')).toBe('$0');
  });

  it('treats non-numeric input as zero instead of NaN', () => {
    expect(formatCurrency(Number.NaN, 'USD')).toBe('$0');
    expect(formatCurrency(null, 'INR')).toBe('₹0');
    expect(formatCurrency(undefined, 'INR')).toBe('₹0');
  });

  it('falls back to INR when given an unsupported currency', () => {
    expect(formatCurrency(500, 'XYZ')).toContain('500');
    expect(formatCurrency(500, 'XYZ')).toContain('₹');
  });

  it('returns currency symbols', () => {
    expect(currencySymbol('INR')).toBe('₹');
    expect(currencySymbol('USD')).toBe('$');
    expect(currencySymbol('EUR')).toBe('€');
  });
});
