import { describe, it, expect } from 'vitest';
import { AUTO_MAP, applyMapping, buildImportPayload, cleanNum, detectType, parseCSV, parseOcrText, resolveBankRow } from '@/lib/importer';

describe('parseCSV', () => {
  it('parses headers and rows, handling quoted values', () => {
    const text = 'invoice_id,customer_name,amount\nINV-1,"Acme, Inc.", 100\nINV-2, Beta Ltd ,200';
    const { headers, rows } = parseCSV(text);
    expect(headers).toEqual(['invoice_id', 'customer_name', 'amount']);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toEqual({ invoice_id: 'INV-1', customer_name: 'Acme, Inc.', amount: '100' });
    expect(rows[1]).toEqual({ invoice_id: 'INV-2', customer_name: 'Beta Ltd', amount: '200' });
  });

  it('returns empty for blank input', () => {
    expect(parseCSV('   \n\n')).toEqual({ headers: [], rows: [] });
  });
});

describe('detectType', () => {
  it('detects invoices', () => {
    expect(detectType(['invoice_id', 'invoice_date', 'total_amount', 'tax'])).toBe('invoices');
  });
  it('detects payments', () => {
    expect(detectType(['payment_id', 'order_id', 'payment_date', 'gateway', 'payment_method'])).toBe('payments');
  });
  it('detects bank', () => {
    expect(detectType(['Date', 'Narration', 'Withdrawal', 'Deposit', 'Balance'])).toBe('bank');
  });
});

describe('AUTO_MAP', () => {
  it('maps common bank headers', () => {
    expect(AUTO_MAP['deposit']).toBe('credit_amount');
    expect(AUTO_MAP['withdrawal']).toBe('debit_amount');
    expect(AUTO_MAP['utr']).toBe('reference_number');
    expect(AUTO_MAP['debit/credit']).toBe('transaction_type');
  });
  it('maps common invoice headers', () => {
    expect(AUTO_MAP['invoice no']).toBe('invoice_id');
    expect(AUTO_MAP['grand total']).toBe('total_amount');
  });
});

describe('cleanNum', () => {
  it('strips currency and commas', () => {
    expect(cleanNum('Rs. 21,600.00')).toBe(21600);
    expect(cleanNum('1,234.50')).toBe(1234.5);
    expect(cleanNum('')).toBe(0);
  });
});

describe('parseOcrText - DVH invoice', () => {
  const dvh = `Wholesale on Wheels
    Bill To: Wholesale on Wheels
    Tax Invoice
    Invoice No: DVH/26-27/006
    Dated 4-May-26
    HSN 3918 20000
    CGST 9% 1,800.00
    SGST 9% 1,800.00
    TDS -2,000.00
    Total Rs. 21,600.00`;

  it('extracts invoice number and customer', () => {
    const { row, headers } = parseOcrText(dvh);
    expect(row['invoice number']).toBe('DVH/26-27/006');
    expect(row['customer']).toBe('Wholesale on Wheels');
    expect(headers).toContain('invoice number');
    expect(headers).toContain('customer');
  });

  it('extracts the total (plain Total with symbol)', () => {
    const { row } = parseOcrText(dvh);
    expect(Number(row['total'])).toBe(21600);
  });

  it('sums CGST + SGST into tax', () => {
    const { row } = parseOcrText(dvh);
    expect(Number(row['tax'])).toBe(3600);
  });

  it('parses month-name date like 4-May-26', () => {
    const { row } = parseOcrText(dvh);
    expect(row['invoice date']).toBe('4-May-26');
  });

  it('extracts currency INR', () => {
    const { row } = parseOcrText(dvh);
    expect(row['currency']).toBe('INR');
  });

  it('derives the pre-tax amount as total - tax when no subtotal is printed', () => {
    const { row } = parseOcrText(dvh);
    expect(Number(row['amount'])).toBe(18000);
    expect(Number(row['tax'])).toBe(3600);
    expect(Number(row['total'])).toBe(21600);
    expect(Number(row['amount']) + Number(row['tax'])).toBe(Number(row['total']));
  });
});

describe('parseOcrText - subtotal and tax derivation', () => {
  const SYM = 'Rs. ';

  it('prefers an explicit subtotal over deriving from total - tax', () => {
    const text = `Invoice No: AB-77\nSubtotal ${SYM}10,000.00\nCGST 9% ${SYM}900.00\nSGST 9% ${SYM}900.00\nTotal ${SYM}11,800.00`;
    const { row } = parseOcrText(text);
    expect(Number(row['amount'])).toBe(10000);
    expect(Number(row['tax'])).toBe(1800);
    expect(Number(row['total'])).toBe(11800);
  });

  it('derives the amount from total minus a single tax line', () => {
    const text = `Invoice #X-1\nTax ${SYM}360.00\nTotal ${SYM}2,360.00`;
    const { row } = parseOcrText(text);
    expect(Number(row['amount'])).toBe(2000);
    expect(Number(row['tax'])).toBe(360);
    expect(Number(row['total'])).toBe(2360);
  });

  it('falls back to the total when tax exceeds or equals the total', () => {
    const text = `Invoice #X-2\nTax ${SYM}500.00\nTotal ${SYM}500.00`;
    const { row } = parseOcrText(text);
    expect(Number(row['amount'])).toBe(500);
    expect(Number(row['tax'])).toBe(500);
    expect(Number(row['total'])).toBe(500);
  });

  it('keeps the total as the amount when no tax is present', () => {
    const { row } = parseOcrText('Invoice #X-3\nTotal Rs. 1,180.00');
    expect(Number(row['amount'])).toBe(1180);
    expect(row['tax']).toBeUndefined();
    expect(Number(row['total'])).toBe(1180);
  });

  it('handles fractional totals without floating point noise', () => {
    const text = 'Invoice #X-4\nTax 0.10\nTotal 100.10';
    const { row } = parseOcrText(text);
    expect(row['amount']).toBe('100');
    expect(Number(row['tax'])).toBe(0.1);
  });
});

describe('parseOcrText - plain total no symbol', () => {
  it('falls back to numeric total', () => {
    const text = 'Invoice #AB-123\nTotal\n450.00';
    const { row } = parseOcrText(text);
    expect(row['invoice number']).toBe('AB-123');
    expect(Number(row['amount'])).toBe(450);
  });
});

describe('parseOcrText - unreadable scan', () => {
  it('does not emit a bogus zero total when no positive amount is found', () => {
    const garbage = 'lorem ipsum dolor sit amet total 0 consectetuer';
    const { row, headers } = parseOcrText(garbage);
    expect(row['total']).toBeUndefined();
    expect(row['amount']).toBeUndefined();
    expect(headers).not.toContain('total');
    expect(headers).not.toContain('amount');
  });

  it('still emits the total when only the amount is readable', () => {
    const { row } = parseOcrText('Invoice No: AB-9\nTotal Rs. 0.00');
    expect(row['invoice number']).toBe('AB-9');
    expect(row['total']).toBeUndefined();
  });
});

describe('applyMapping', () => {
  it('parses numeric targets and passes through others', () => {
    const row = { amount: 'Rs. 21,600.00', invoice_id: 'INV-1', status: 'pending' };
    const mapping = [
      { source: 'invoice_id', target: 'invoice_id' },
      { source: 'amount', target: 'total_amount' },
      { source: 'status', target: 'status' },
    ];
    expect(applyMapping(row, mapping)).toEqual({ invoice_id: 'INV-1', total_amount: 21600, status: 'pending' });
  });
});

describe('resolveBankRow', () => {
  it('resolves credit when only deposit present', () => {
    const raw = { deposit: '5,000.00' };
    const mapped = { credit_amount: 5000 };
    expect(resolveBankRow(raw, mapped)).toEqual({ amount: 5000, transaction_type: 'credit' });
  });

  it('resolves debit when only withdrawal present', () => {
    const raw = { withdrawal: '1,200.00' };
    const mapped = { debit_amount: 1200 };
    expect(resolveBankRow(raw, mapped)).toEqual({ amount: 1200, transaction_type: 'debit' });
  });

  it('picks credit first when both present', () => {
    const raw = { deposit: '5,000.00', withdrawal: '1,200.00' };
    const mapped = { credit_amount: 5000, debit_amount: 1200 };
    expect(resolveBankRow(raw, mapped)).toEqual({ amount: 5000, transaction_type: 'credit' });
  });

  it('falls back to mapped type/amount when no split columns', () => {
    const raw = { amount: '999.00', transaction_type: 'debit' };
    const mapped = { amount: 999, transaction_type: 'debit' };
    expect(resolveBankRow(raw, mapped)).toEqual({ amount: 999, transaction_type: 'debit' });
  });
});

describe('buildImportPayload', () => {
  it('builds invoice payload with defaults', () => {
    const res = buildImportPayload({
      type: 'invoices',
      rows: [{ 'invoice number': 'INV-1', 'invoice amount': '10,000', tax: '1,800' }],
      mapping: [
        { source: 'invoice number', target: 'invoice_id' },
        { source: 'invoice amount', target: 'invoice_amount' },
        { source: 'tax', target: 'tax' },
      ],
    });
    expect(res.endpoint).toBe('/api/invoices');
    const row = res.payload[0];
    expect(row.invoice_id).toBe('INV-1');
    expect(row.invoice_amount).toBe(10000);
    expect(row.tax).toBe(1800);
    expect(row.total_amount).toBe(10000);
    expect(row.currency).toBe('INR');
    expect(row.status).toBe('pending');
  });

  it('builds bank payload using credit split column', () => {
    const res = buildImportPayload({
      type: 'bank',
      rows: [{ 'Deposit': '5,000.00', 'Withdrawal': '', 'Transaction Date': '2026-08-03' }],
      mapping: [
        { source: 'Deposit', target: 'credit_amount' },
        { source: 'Withdrawal', target: 'debit_amount' },
        { source: 'Transaction Date', target: 'transaction_date' },
      ],
    });
    expect(res.endpoint).toBe('/api/bank-transactions');
    const row = res.payload[0];
    expect(row.amount).toBe(5000);
    expect(row.transaction_type).toBe('credit');
    expect(row.transaction_date).toBe('2026-08-03');
  });

  it('builds payments payload', () => {
    const res = buildImportPayload({
      type: 'payments',
      rows: [{ payment_id: 'PAY-1', amount: '1,000', gateway: 'Razorpay' }],
      mapping: [
        { source: 'payment_id', target: 'payment_id' },
        { source: 'amount', target: 'amount' },
        { source: 'gateway', target: 'gateway' },
      ],
    });
    expect(res.endpoint).toBe('/api/payment-transactions');
    const row = res.payload[0];
    expect(row.payment_id).toBe('PAY-1');
    expect(row.amount).toBe(1000);
    expect(row.gateway).toBe('Razorpay');
  });
});