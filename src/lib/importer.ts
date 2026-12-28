export type FileType = 'invoices' | 'bank' | 'payments';

export const isCsv = (name: string) => /\.csv$/i.test(name);
export const isPdf = (name: string) => /\.pdf$/i.test(name);
export const isImage = (name: string) => /\.(jpe?g|png)$/i.test(name);

export const AUTO_MAP: Record<string, string> = {
  'invoice_id': 'invoice_id', 'invoice number': 'invoice_id', 'invoice no': 'invoice_id', 'inv_id': 'invoice_id',
  'inv no': 'invoice_id', 'inv no.': 'invoice_id', 'invoice': 'invoice_id', 'bill no': 'invoice_id', 'bill #': 'invoice_id',
  'customer_name': 'customer_name', 'company': 'customer_name', 'customer name': 'customer_name', 'bill to': 'customer_name',
  'biller': 'customer_name', 'client': 'customer_name', 'buyer': 'customer_name', 'party name': 'customer_name',
  'invoice_date': 'invoice_date', 'date': 'invoice_date', 'invoice date': 'invoice_date', 'inv_date': 'invoice_date',
  'issued date': 'invoice_date', 'dated': 'invoice_date', 'txn date': 'transaction_date', 'value date': 'transaction_date',
  'due_date': 'due_date', 'due date': 'due_date', 'expiry': 'due_date', 'payment due': 'due_date',
  'amount': 'invoice_amount', 'invoice_amount': 'invoice_amount', 'invoice amount': 'invoice_amount', 'total': 'total_amount',
  'total_amount': 'total_amount', 'grand total': 'total_amount', 'net amount': 'invoice_amount', 'net aggregate': 'invoice_amount',
  'tax': 'tax', 'gst': 'tax', 'vat': 'tax', 'tax amount': 'tax', 'cgst': 'tax_cgst', 'sgst': 'tax_sgst', 'igst': 'tax_igst',
  'currency': 'currency', 'curr': 'currency',
  'reference_number': 'reference_number', 'ref': 'reference_number', 'ref_no': 'reference_number', 'ref no': 'reference_number',
  'utr': 'reference_number', 'utr no': 'reference_number', 'cheque no': 'reference_number', 'cheque #': 'reference_number',
  'cheque': 'reference_number', 'transaction ref': 'reference_number', 'txn ref': 'reference_number', 'voucher no': 'reference_number',
  'status': 'status',
  'transaction_id': 'transaction_id', 'txn_id': 'transaction_id', 'txn': 'transaction_id', 'transaction id': 'transaction_id',
  'transaction_date': 'transaction_date', 'txn_date': 'transaction_date',
  'description': 'description', 'desc': 'description', 'narration': 'description', 'remarks': 'description', 'transaction details': 'description',
  'payer_name': 'payer_name', 'payer': 'payer_name', 'from': 'payer_name', 'bene name': 'payer_name', 'beneficiary': 'payer_name',
  'counterparty': 'payer_name', 'payee': 'payer_name', 'party': 'payer_name', 'other party': 'payer_name', 'to': 'payer_name',
  'transaction_type': 'transaction_type', 'type': 'transaction_type', 'debit/credit': 'transaction_type', 'dr/cr': 'transaction_type',
  'bank_account': 'bank_account', 'account': 'bank_account', 'account no': 'bank_account',
  'payment_id': 'payment_id', 'pay_id': 'payment_id', 'payment id': 'payment_id', 'gateway payment id': 'payment_id',
  'order_id': 'order_id', 'order id': 'order_id', 'order no': 'order_id',
  'customer': 'customer_name',
  'payment_date': 'payment_date', 'pay_date': 'payment_date', 'payment date': 'payment_date',
  'payment_method': 'payment_method', 'method': 'payment_method', 'payment mode': 'payment_method',
  'gateway': 'gateway', 'payment gateway': 'gateway', 'platform': 'gateway',
  'gross': 'amount', 'amount.': 'amount',
  'deposit': 'credit_amount', 'withdrawal': 'debit_amount', 'credit amount': 'credit_amount', 'debit amount': 'debit_amount',
  'inflow': 'credit_amount', 'outflow': 'debit_amount', 'dr': 'debit_amount', 'cr': 'credit_amount',
};

export function detectType(headers: string[]): FileType {
  const joined = headers.join(' ').toLowerCase();
  if (joined.includes('payment_id') || joined.includes('payment_date') || joined.includes('gateway')
    || joined.includes('payment_method') || joined.includes('order_id')) return 'payments';
  if (joined.includes('invoice') || joined.includes('invoice_amount') || joined.includes('due_date')
    || joined.includes('total_amount') || joined.includes('tax')) return 'invoices';
  return 'bank';
}

export interface ParsedCsv {
  headers: string[];
  rows: Record<string, string>[];
}

export function parseCSV(text: string): ParsedCsv {
  const lines = text.split(/\r?\n/).filter(l => l.trim());
  if (lines.length === 0) return { headers: [], rows: [] };
  const parseLine = (line: string): string[] => {
    const out: string[] = [];
    let cur = '';
    let inQ = false;
    for (let i = 0; i < line.length; i++) {
      const c = line[i];
      if (c === '"' && !inQ) { inQ = true; continue; }
      if (c === '"' && inQ) {
        if (line[i + 1] === '"') { cur += '"'; i++; continue; }
        inQ = false; continue;
      }
      if (c === ',' && !inQ) { out.push(cur.trim()); cur = ''; continue; }
      cur += c;
    }
    out.push(cur.trim());
    return out;
  };
  const headers = parseLine(lines[0]).filter((h, i, arr) => h !== '' || i === arr.length - 1);
  const rows = lines.slice(1).map(line => {
    const vals = parseLine(line);
    const obj: Record<string, string> = {};
    headers.forEach((h, i) => { if (h) obj[h] = vals[i] ?? ''; });
    return obj;
  });
  return { headers, rows };
}

export const cleanNum = (s?: string | null): number => {
  if (!s) return 0;
  const m = String(s).match(/-?[\d,]+(?:\.\d+)?/);
  if (!m) return 0;
  return parseFloat(m[0].replace(/,/g, '')) || 0;
};

const MONTHS = '(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';

export interface ParsedOcr {
  headers: string[];
  row: Record<string, string>;
}

export function parseOcrText(text: string): ParsedOcr {
  const block = text.replace(/[|]/g, ' ').replace(/\s+/g, ' ').trim();
  const grab = (re: RegExp): string | null => {
    const m = block.match(re);
    return m && m[1] ? m[1].trim() : null;
  };
  const row: Record<string, string> = {};

  const invoiceNo = grab(/(?:invoice\s*(?:no\s*\.?|number|#|id)?\s*[:.#=\u2013\u2014-]\s*|inv\s*(?:no\.?|#)?\s*[:.#=\u2013\u2014-]\s*)([A-Za-z0-9][A-Za-z0-9_\-\/\.]{2,})/i);
  if (invoiceNo) row['invoice number'] = invoiceNo;

  const grabDate = (label: string): string | null => {
    const dateAlt = `\\d{1,2}[\\/.\\-]\\d{1,2}[\\/.\\-]\\d{2,4}|\\d{4}[\\/.\\-]\\d{1,2}[\\/.\\-]\\d{1,2}|\\d{1,2}\\s*[-. ]?\\s*${MONTHS}\\s*[-. ]?\\s*,?\\s*\\d{2,4}|${MONTHS}\\s*\\d{1,2}\\s*,?\\s*\\d{2,4}`;
    const m = block.match(new RegExp(`(?:${label})\\s*[:.]?\\s*(${dateAlt})`, 'i'));
    return m ? m[1] : null;
  };
  const invDate = grabDate('invoice\\s*date|inv\\s*date|issue\\s*date|issued\\s*date|dated');
  if (invDate) row['invoice date'] = invDate;
  const dueDate = grabDate('due\\s*date|due\\s*on|payment\\s*due|valid\\s*until');
  if (dueDate) row['due date'] = dueDate;

  const customer = grab(/(?:bill\s*to|billed\s*to|customer\s*name|customer|client|consignee|buyer)(?:\s*\([^)]*\))?\s*[:.]?\s*([A-Za-z0-9&.](?:[A-Za-z0-9&.\-]+[ ]){0,2}[A-Za-z0-9&.\-]+)/i);
  if (customer) row['customer'] = customer;

  const SYM = '(?:[Rr][Ss]\\.?|\\u20B9|\\$|\\u20AC|\\u00A3|EUR|GBP|USD)\\s*';
  const NUM = '[0-9][0-9,]*(?:\\.[0-9]{1,2})?';
  const amt = (re: RegExp): string | null => {
    const m = block.match(re);
    return m ? m[1] : null;
  };
  const sub = amt(new RegExp(`(?:sub\\s*total|subtotal|net\\s*amount|invoice\\s*amount|taxable\\s*value)\\s*[:.]?\\s*(?:${SYM})?(${NUM})`, 'i'));
  // The lookbehind stops "total" from matching inside "subtotal".
  const TOTAL_LABEL = '(?<![A-Za-z])(?:grand\\s*total|total|amount\\s*due|balance\\s*due|total\\s*due)';
  const totalRe = new RegExp(`${TOTAL_LABEL}\\s*[:.]?\\s*(?:${SYM})?(${NUM})`, 'i');
  const totalSym = amt(new RegExp(`${TOTAL_LABEL}\\s*[:.]?\\s*(?:${SYM})(${NUM})`, 'i'));
  const total = totalSym || amt(totalRe);

  const sumComponents = (label: string): number => {
    const re = new RegExp(`(?:${label})\\s*[:.]?\\s*(?:\\d{1,3}\\s*%\\s*)?(?:${SYM})?(${NUM})`, 'ig');
    let total = 0;
    let m: RegExpExecArray | null;
    let guard = 0;
    while ((m = re.exec(block)) && guard++ < 100) total += cleanNum(m[1]);
    return total;
  };
  const gstTotal = sumComponents('cgst') + sumComponents('sgst') + sumComponents('igst') + sumComponents('utgst');
  const tax = gstTotal > 0
    ? String(gstTotal)
    : amt(new RegExp(`(?:tax|cgst|sgst|igst|gst|vat)\\s*[:.]?\\s*(?:${SYM})?(${NUM})`, 'i')) || '';

  // Only emit positive amounts. Garbage OCR text often matches the "total" label
  // followed by junk digits, which previously produced a bogus 0 total and made
  // every unreadable scan look like a valid "0.00" invoice.
  const subVal = cleanNum(sub);
  const taxVal = cleanNum(tax);
  const totalVal = cleanNum(total || sub);
  if (subVal > 0) row['amount'] = String(subVal);
  if (taxVal > 0) row['tax'] = String(taxVal);
  if (totalVal > 0) row['total'] = String(totalVal);
  if (!row['amount'] && row['total']) {
    // Many invoices only print "Total" and "Tax". When the taxable (pre-tax)
    // subtotal is not printed, derive it as total - tax so the stored invoice
    // amount is the base amount and total = amount + tax still holds.
    if (taxVal > 0 && totalVal > taxVal) {
      const derived = Math.round((totalVal - taxVal + Number.EPSILON) * 100) / 100;
      row['amount'] = String(derived);
    } else {
      row['amount'] = row['total'];
    }
  }

const curM = block.match(/(INR|USD|EUR|GBP|\u20B9|Rs\.?|\$)/i);
    if (curM) {
      const c = curM[1].replace(/\.+$/, '');
      row['currency'] = c === '\u20B9' || c.toLowerCase() === 'rs' || c.toLowerCase() === 'inr' ? 'INR' : c.toUpperCase();
    }

  const order = ['invoice number', 'invoice date', 'due date', 'customer', 'amount', 'tax', 'total', 'currency'];
  const headers = order.filter((h) => row[h] !== undefined && row[h] !== '');
  const cleanRow: Record<string, string> = {};
  headers.forEach((h) => { cleanRow[h] = String(row[h]); });
  return { headers, row: cleanRow };
}

export interface ColumnMapping {
  source: string;
  target: string;
}

export const NUM_TARGETS = new Set(['amount', 'invoice_amount', 'total_amount', 'tax', 'credit_amount', 'debit_amount']);

const parseNum = (v: unknown): number => cleanNum(String(v ?? ''));

export function applyMapping(row: Record<string, string>, mapping: ColumnMapping[]): Record<string, unknown> {
  const obj: Record<string, unknown> = {};
  mapping.forEach(m => {
    if (!m.target || row[m.source] === undefined) return;
    const val = row[m.source];
    obj[m.target] = NUM_TARGETS.has(m.target) ? parseNum(val) : val;
  });
  return obj;
}

const BANK_CREDIT_KEYS = ['credit', 'credit amount', 'deposit', 'inflow', 'cr', 'cr amount'];
const BANK_DEBIT_KEYS = ['debit', 'debit amount', 'withdrawal', 'outflow', 'dr', 'dr amount'];

function pickKey(raw: Record<string, string>, keys: string[]): number {
  for (const k of keys) {
    if (raw[k] !== undefined && raw[k] !== null && String(raw[k]).trim() !== '') return parseNum(raw[k]);
  }
  return 0;
}

export function resolveBankRow(raw: Record<string, string>, mapped: Record<string, unknown>): { amount: number; transaction_type: string } {
  const n = (s: unknown) => parseNum(s);
  const cVal = n(mapped.credit_amount) || pickKey(raw, BANK_CREDIT_KEYS);
  const dVal = n(mapped.debit_amount) || pickKey(raw, BANK_DEBIT_KEYS);
  if (cVal && dVal) return { amount: cVal, transaction_type: 'credit' };
  if (dVal) return { amount: dVal, transaction_type: 'debit' };
  if (cVal) return { amount: cVal, transaction_type: 'credit' };
  return { amount: n(mapped.amount), transaction_type: String(mapped.transaction_type || 'credit') };
}

export interface ImportBuildInput {
  type: FileType;
  rows: Record<string, string>[];
  mapping: ColumnMapping[];
}

export interface ImportBuildResult {
  endpoint: string;
  payload: Record<string, unknown>[];
}

function todayStr(): string {
  return new Date().toISOString().split('T')[0];
}

function makeSuffix(now: number): () => string {
  return () => `${now}-${Math.random().toString(36).slice(2, 6)}`;
}

export function buildImportPayload(input: ImportBuildInput): ImportBuildResult {
  const now = Date.now();
  const suffix = makeSuffix(now);
  const mappedRows = input.rows
    .map(r => applyMapping(r, input.mapping))
    .filter(r => Object.keys(r).length > 0);

  if (input.type === 'invoices') {
    return {
      endpoint: '/api/invoices',
      payload: mappedRows.map(r => ({
        invoice_id: r.invoice_id || `INV-${suffix()}`,
        customer_name: r.customer_name || 'Unknown',
        invoice_date: r.invoice_date || todayStr(),
        due_date: r.due_date || todayStr(),
        invoice_amount: r.invoice_amount || 0,
        tax: r.tax || 0,
        total_amount: r.total_amount || r.invoice_amount || 0,
        currency: r.currency || 'INR',
        reference_number: r.reference_number || '',
        status: r.status || 'pending',
      })),
    };
  }

  if (input.type === 'bank') {
    const rows = input.rows.map(raw => {
      const r = applyMapping(raw, input.mapping);
      const { amount, transaction_type } = resolveBankRow(raw, r);
      return {
        transaction_id: r.transaction_id || `TXN-${suffix()}`,
        transaction_date: r.transaction_date || todayStr(),
        description: r.description || '',
        reference_number: r.reference_number || '',
        payer_name: r.payer_name || '',
        amount,
        currency: r.currency || 'INR',
        transaction_type,
        bank_account: r.bank_account || 'primary',
        status: r.status || 'completed',
      };
    });
    return { endpoint: '/api/bank-transactions', payload: rows };
  }

  return {
    endpoint: '/api/payment-transactions',
    payload: mappedRows.map(r => ({
      payment_id: r.payment_id || `PAY-${suffix()}`,
      order_id: r.order_id || '',
      transaction_id: r.transaction_id || `TXN-${suffix()}`,
      customer_name: r.customer_name || 'Unknown',
      payment_date: r.payment_date || todayStr(),
      amount: r.amount || 0,
      currency: r.currency || 'INR',
      payment_method: r.payment_method || '',
      gateway: r.gateway || '',
      reference_number: r.reference_number || '',
      status: r.status || 'completed',
    })),
  };
}