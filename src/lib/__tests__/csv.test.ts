import { describe, it, expect } from 'vitest';
import { toCsv } from '@/lib/csv';

describe('toCsv', () => {
  it('returns an empty string when there are no rows', () => {
    expect(toCsv([])).toBe('');
  });

  it('builds a header row from the union of keys in order of first appearance', () => {
    const csv = toCsv([
      { invoice_id: 'INV-1', amount: 100 },
      { invoice_id: 'INV-2', customer: 'Acme' },
    ]);
    expect(csv.split('\n')[0]).toBe('invoice_id,amount,customer');
    expect(csv.split('\n')[1]).toBe('INV-1,100,');
    expect(csv.split('\n')[2]).toBe('INV-2,,Acme');
  });

  it('quotes values containing commas, quotes and newlines', () => {
    const csv = toCsv([
      { name: 'Acme, Inc.', note: 'He said "hi"', multi: 'line1\nline2' },
    ]);
    const line = csv.split('\n').slice(1).join('\n');
    expect(line).toContain('"Acme, Inc."');
    expect(line).toContain('"He said ""hi"""');
    expect(line).toContain('"line1\nline2"');
  });

  it('renders null and undefined as empty cells', () => {
    const csv = toCsv([{ a: null, b: undefined, c: 0, d: false }]);
    expect(csv.split('\n')[1]).toBe(',,0,false');
  });
});
