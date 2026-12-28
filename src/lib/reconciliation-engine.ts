/**
 * Reconciliation Engine (pure + deterministic)
 * ------------------------------------------------------------------
 * Real-world flow implemented here:
 *
 *   1. Sanitise the three sources (invoices, gateway payments, bank credits).
 *   2. Detect duplicate gateway payments / bank credits (parked for review).
 *   3. Stage 1 - link gateway payments to bank credits ("receipts").
 *      A gateway payment and the bank credit that settles it are ONE receipt,
 *      so the same money can never settle two invoices.
 *   4. Stage 2 - globally assign receipts to invoices, best score first.
 *      Supports partial payments (several receipts -> one invoice) and
 *      bulk payments (one receipt -> several invoices). Allocations are
 *      capped at the invoice balance; leftover money stays on the receipt.
 *   5. Resolve outcomes: exact/fuzzy/partial/overpayment, exceptions on
 *      every side (invoices, receipts, settlements, duplicates), and
 *      preserve manual decisions from earlier runs.
 *
 * No database or network access in this file - the API route persists the
 * EngineOutput. This keeps the logic easy to unit test.
 */

export const DAY_MS = 24 * 60 * 60 * 1000;
/** Confidence at or above this (but below auto threshold) is labelled "fuzzy". */
export const FUZZY_THRESHOLD = 85;
/** Minimum score for a gateway payment <-> bank credit link to be accepted. */
export const LINK_THRESHOLD = 70;

export interface EngineSettings {
  date_tolerance_days: number;
  amount_tolerance: number;
  auto_match_threshold: number;
  review_threshold: number;
  currency: string;
}

export interface EngineInvoice {
  id: string;
  invoice_id?: string | null;
  customer_name?: string | null;
  invoice_date?: string | null;
  due_date?: string | null;
  total_amount: number;
  currency?: string | null;
  reference_number?: string | null;
  status?: string | null;
}

export interface EnginePayment {
  id: string;
  payment_id?: string | null;
  order_id?: string | null;
  customer_name?: string | null;
  payment_date?: string | null;
  amount: number;
  currency?: string | null;
  reference_number?: string | null;
  status?: string | null;
}

export interface EngineBankTransaction {
  id: string;
  transaction_id?: string | null;
  transaction_date?: string | null;
  description?: string | null;
  reference_number?: string | null;
  payer_name?: string | null;
  amount: number;
  currency?: string | null;
  transaction_type?: string | null;
  status?: string | null;
}

export interface ManualDecision {
  invoiceId: string | null;
  paymentId: string | null;
  bankId: string | null;
  /** approved | rejected | flagged */
  status: string;
  /** Sortable timestamp (ms) used to pick the most recent decision. */
  createdAt: number;
}

export interface MatchScore {
  reference: number;
  amount: number;
  customer: number;
  date: number;
  description: number;
  total: number;
}

export interface ReceiptLink {
  paymentId: string;
  bankId: string;
  score: number;
  matchScore: MatchScore;
  explanation: string;
}

export interface EngineResult {
  invoice_id: string | null;
  payment_transaction_id: string | null;
  bank_transaction_id: string | null;
  match_type: string;
  confidence_score: number;
  reference_similarity: number;
  amount_similarity: number;
  customer_similarity: number;
  date_similarity: number;
  description_similarity: number;
  status: 'approved' | 'pending' | 'flagged';
  is_manual: boolean;
  allocated_amount: number;
  ai_explanation: string;
}

export interface EngineException {
  type: string;
  priority: 'high' | 'medium' | 'low';
  amount: number;
  invoice_id: string | null;
  payment_id: string | null;
  bank_transaction_id: string | null;
  description: string;
}

export interface InvoiceUpdate {
  invoiceId: string;
  matchStatus: string;
  paidAmount: number;
  outstanding: number;
}

export interface TxnUpdate {
  id: string;
  matchStatus: string;
}

export interface EngineSummary {
  records_processed: number;
  invoices_processed: number;
  payments_processed: number;
  bank_transactions_processed: number;
  receipts_created: number;
  receipts_linked: number;
  allocations_count: number;
  /** Allocation results auto-approved (exact, full settlement). */
  matches_found: number;
  /** Allocation results awaiting / flagged for manual review. */
  review_required: number;
  /** Invoices with no allocation + receipts with no allocation. */
  unmatched_count: number;
  invoices_matched: number;
  invoices_review: number;
  invoices_partial: number;
  invoices_unmatched: number;
  exceptions_created: number;
  duplicates_found: number;
  total_results: number;
}

export interface EngineOutput {
  results: EngineResult[];
  exceptions: EngineException[];
  invoiceUpdates: InvoiceUpdate[];
  paymentUpdates: TxnUpdate[];
  bankUpdates: TxnUpdate[];
  links: ReceiptLink[];
  summary: EngineSummary;
}

/* ------------------------------------------------------------------ */
/* Normalisation & similarity helpers                                  */
/* ------------------------------------------------------------------ */

const MONTH_NAMES: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
  jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
};

function makeUtcDate(year: number, month: number, day: number): number | null {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return null;
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const ms = Date.UTC(year, month - 1, day);
  const d = new Date(ms);
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) return null;
  return ms;
}

function expandYear(year: number): number {
  if (year >= 100) return year;
  return year >= 70 ? 1900 + year : 2000 + year;
}

function monthFromName(name: string): number | null {
  return MONTH_NAMES[name.slice(0, 3).toLowerCase()] ?? null;
}

/**
 * Parse a date string into UTC midnight milliseconds. Handles the formats
 * seen in imports: ISO (YYYY-MM-DD), Indian day-first (DD-MM-YYYY, DD/MM/YYYY,
 * 04-05-2026 = 4 May 2026), 4-May-26, May 4 2026, and full timestamps.
 */
export function parseDateOnly(input?: string | null): number | null {
  if (input === null || input === undefined) return null;
  const raw = String(input).trim();
  if (!raw) return null;

  // 2026-05-04 or 2026-05-04T10:30:00Z
  let m = raw.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[T\s].*)?$/);
  if (m) return makeUtcDate(Number(m[1]), Number(m[2]), Number(m[3]));

  // 04-05-2026 / 04/05/2026 / 04.05.2026 (day-first)
  m = raw.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})$/);
  if (m) {
    let day = Number(m[1]);
    let month = Number(m[2]);
    const year = expandYear(Number(m[3]));
    if (month > 12 && day <= 12) [day, month] = [month, day];
    return makeUtcDate(year, month, day);
  }

  // 4-May-26 / 04 May 2026
  m = raw.match(/^(\d{1,2})[\s./-]*([A-Za-z]{3,9})[\s./,-]*(\d{2,4})$/);
  if (m) {
    const month = monthFromName(m[2]);
    if (month) return makeUtcDate(expandYear(Number(m[3])), month, Number(m[1]));
  }

  // May 4, 2026 / May 4 2026
  m = raw.match(/^([A-Za-z]{3,9})[\s./-]*(\d{1,2})[\s./,-]*(\d{2,4})$/);
  if (m) {
    const month = monthFromName(m[1]);
    if (month) return makeUtcDate(expandYear(Number(m[3])), month, Number(m[2]));
  }

  // Fallback for full timestamps / other parseable values
  const parsed = Date.parse(raw);
  if (!Number.isNaN(parsed)) {
    const d = new Date(parsed);
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  }
  return null;
}

function compactRef(ref: string): string {
  return String(ref || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function stripRefPrefix(compact: string): string {
  return compact.replace(/^(INVOICE|PAYMENT|TXN|INV|PAY|ORD|REF|UTR)/, '');
}

export function normalizeReference(ref: string): string {
  const compact = compactRef(ref);
  return stripRefPrefix(compact) || compact;
}

function levenshteinSimilarity(a: string, b: string): number {
  const maxLen = Math.max(a.length, b.length);
  if (maxLen === 0) return 100;
  const prev = new Array<number>(b.length + 1);
  const cur = new Array<number>(b.length + 1);
  for (let j = 0; j <= b.length; j++) prev[j] = j;
  for (let i = 1; i <= a.length; i++) {
    cur[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
    }
    for (let j = 0; j <= b.length; j++) prev[j] = cur[j];
  }
  return Math.round(((maxLen - prev[b.length]) / maxLen) * 100);
}

function referenceSimilarityCore(fullA: string, coreA: string, fullB: string, coreB: string): number {
  if (!fullA || !fullB) return 0;
  if (fullA === fullB) return 100;
  if (coreA && coreB && coreA === coreB) return 98;
  const minCore = Math.min(coreA.length, coreB.length);
  if (minCore >= 4 && (coreA.includes(coreB) || coreB.includes(coreA))) return 90;
  // Short references (e.g. "12" vs "13") are never fuzzy-matched - only exact.
  if (minCore >= 5) return levenshteinSimilarity(coreA, coreB);
  return 0;
}

export function calculateReferenceSimilarity(a: string, b: string): number {
  const fullA = compactRef(a);
  const fullB = compactRef(b);
  if (!fullA || !fullB) return 0;
  const coreA = stripRefPrefix(fullA) || fullA;
  const coreB = stripRefPrefix(fullB) || fullB;
  return referenceSimilarityCore(fullA, coreA, fullB, coreB);
}

export function normalizeName(name: string): string {
  if (!name) return '';
  return String(name)
    .toUpperCase()
    .replace(/\b(PVT|LTD|LLP|INC|CORP|LLC|PRIVATE|LIMITED|INDIA|IND|CO|COMPANY)\b\.?/g, ' ')
    .replace(/[^A-Z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function nameSimilarityNormalized(a: string, b: string): number {
  if (!a || !b) return 0;
  if (a === b) return 100;
  const minLen = Math.min(a.length, b.length);
  if (minLen < 3) return 0;
  if (minLen >= 4 && (a.includes(b) || b.includes(a))) return 90;
  return levenshteinSimilarity(a, b);
}

export function calculateCustomerSimilarity(a: string, b: string): number {
  return nameSimilarityNormalized(normalizeName(a), normalizeName(b));
}

function compactAlnum(value: string): string {
  return String(value || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

export function calculateAmountSimilarity(a: number, b: number, tolerance: number = 10): number {
  if (!(a > 0) || !(b > 0)) return 0;
  const diff = Math.abs(a - b);
  if (diff <= tolerance) return 100;
  const ratio = Math.min(a, b) / Math.max(a, b);
  return Math.max(0, Math.min(99, Math.round(ratio * 100)));
}

function dateSimilarityFromMs(a: number, b: number, toleranceDays: number): number {
  const diffDays = Math.abs(a - b) / DAY_MS;
  if (diffDays === 0) return 100;
  if (diffDays <= 1) return 95;
  if (diffDays <= Math.max(1, toleranceDays / 2)) return 85;
  if (diffDays <= toleranceDays) return 70;
  if (diffDays <= toleranceDays * 2) return 50;
  return Math.max(0, Math.round(100 - diffDays * 5));
}

export function calculateDateSimilarity(dateA: string, dateB: string, toleranceDays: number = 7): number {
  const a = parseDateOnly(dateA);
  const b = parseDateOnly(dateB);
  if (a === null || b === null) return 0;
  return dateSimilarityFromMs(a, b, toleranceDays);
}

const STOP_WORDS = new Set([
  'payment', 'payments', 'received', 'receive', 'from', 'for', 'to', 'by', 'the', 'of', 'and',
  'invoice', 'invoices', 'inv', 'bank', 'transfer', 'neft', 'rtgs', 'imps', 'upi', 'ref',
  'reference', 'txn', 'transaction', 'via', 'towards', 'against', 'credit', 'amount', 'paid',
  'pay', 'order', 'payout', 'settlement', 'settled', 'a', 'c', 'cr', 'dr', 'no',
]);

function tokenizeText(text: string): string[] {
  const out: string[] = [];
  for (const raw of String(text || '').toLowerCase().split(/[^a-z0-9]+/)) {
    if (!raw || raw.length < 2 || STOP_WORDS.has(raw)) continue;
    const stripped = raw.replace(/^(invoice|inv|ref|pay|txn|ord)(?=\d)/, '');
    const token = stripped.length >= 2 ? stripped : raw;
    if (STOP_WORDS.has(token)) continue;
    out.push(token);
  }
  return out;
}

/**
 * Token overlap between a receipt narration (typically the bank description)
 * and the invoice search text (invoice number, reference, customer name).
 */
export function calculateDescriptionSimilarity(a: string, b: string): number {
  const tokensA = [...new Set(tokenizeText(a))];
  const tokensB = [...new Set(tokenizeText(b))];
  if (tokensA.length === 0 || tokensB.length === 0) return 0;
  let matched = 0;
  for (const t of tokensA) {
    if (tokensB.includes(t)) { matched++; continue; }
    if (t.length >= 4 && tokensB.some((s) => s.length >= 4 && (s.includes(t) || t.includes(s)))) matched++;
  }
  return Math.round((matched / tokensA.length) * 100);
}

export function classifyMatch(score: number, autoThreshold: number = 95, reviewThreshold: number = 70): string {
  if (score >= autoThreshold) return 'exact';
  if (score >= FUZZY_THRESHOLD) return 'fuzzy';
  if (score >= reviewThreshold) return 'partial';
  if (score >= 50) return 'multiple_candidate';
  return 'unmatched';
}

/* ------------------------------------------------------------------ */
/* Internal prepared structures                                        */
/* ------------------------------------------------------------------ */

interface RefKey { full: string; core: string }

interface PreparedInvoice {
  index: number;
  id: string;
  invoiceId: string;
  customerName: string;
  customerNorm: string;
  customerCompact: string;
  refs: RefKey[];
  invoiceDate: number | null;
  dueDate: number | null;
  total: number;
  remaining: number;
  currency: string;
  invoiceDateLabel: string;
  searchTokens: Set<string>;
  bestCandidate: { score: number; receiptKey: string } | null;
  allocations: Allocation[];
}

interface PreparedPayment {
  p: EnginePayment;
  index: number;
  amount: number;
  currency: string;
  date: number | null;
  refs: RefKey[];
  nameNorm: string;
  nameCompact: string;
}

interface PreparedBank {
  b: EngineBankTransaction;
  index: number;
  amount: number;
  currency: string;
  date: number | null;
  refs: RefKey[];
  nameNorm: string;
  nameCompact: string;
  descAlnum: string;
}

interface PreparedReceipt {
  key: string;
  index: number;
  payment: PreparedPayment | null;
  bank: PreparedBank | null;
  amount: number;
  remaining: number;
  currency: string;
  refs: RefKey[];
  nameNorms: string[];
  nameCompacts: string[];
  descAlnum: string;
  descTokens: string[];
  primaryDate: number | null;
  allocations: Allocation[];
}

interface Allocation {
  invoice: PreparedInvoice;
  receipt: PreparedReceipt;
  amount: number;
  score: MatchScore;
  decision: ManualDecision | null;
  result: EngineResult | null;
}

function round2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

function clampScore(n: number): number {
  return Math.max(0, Math.min(100, Math.round(n)));
}

/** Settlement tolerance: absolute setting, with a 1% floor for rounding/fees. */
function toleranceFor(amount: number, settings: EngineSettings): number {
  return Math.max(0, settings.amount_tolerance || 0, Math.abs(amount) * 0.01);
}

function normalizeSettings(input: Partial<EngineSettings> | null | undefined): EngineSettings {
  return {
    date_tolerance_days: Math.max(0, Number(input?.date_tolerance_days ?? 7)),
    amount_tolerance: Math.max(0, Number(input?.amount_tolerance ?? 10)),
    auto_match_threshold: Math.min(100, Math.max(0, Number(input?.auto_match_threshold ?? 95))),
    review_threshold: Math.min(100, Math.max(0, Number(input?.review_threshold ?? 70))),
    currency: String(input?.currency || 'INR').toUpperCase(),
  };
}

function buildRefs(values: Array<string | null | undefined>): RefKey[] {
  const out: RefKey[] = [];
  for (const value of values) {
    const full = compactRef(value || '');
    if (!full) continue;
    if (out.some((r) => r.full === full)) continue;
    out.push({ full, core: stripRefPrefix(full) || full });
  }
  return out;
}

function formatNum(n: number): string {
  return n.toLocaleString('en-IN', { maximumFractionDigits: 2 });
}

function paymentLabel(payment: EnginePayment | null): string {
  if (!payment) return 'gateway payment';
  return `gateway payment ${payment.payment_id || payment.id}`;
}

function bankLabel(bank: EngineBankTransaction | null): string {
  if (!bank) return 'bank credit';
  return `bank credit ${bank.transaction_id || bank.id}`;
}

function receiptLabel(rec: PreparedReceipt): string {
  const pay = rec.payment?.p ?? null;
  const bank = rec.bank?.b ?? null;
  if (pay && bank) return `${paymentLabel(pay)} (settled by ${bankLabel(bank)})`;
  if (pay) return `${paymentLabel(pay)} (no bank settlement found)`;
  return bankLabel(bank);
}

function latestDecisionFor(
  decisions: ManualDecision[],
  invoiceId: string | null,
  paymentId: string | null,
  bankId: string | null,
): ManualDecision | null {
  let found: ManualDecision | null = null;
  for (const d of decisions) {
    if (d.invoiceId !== invoiceId) continue;
    const payMatch = !!d.paymentId && !!paymentId && d.paymentId === paymentId;
    const bankMatch = !!d.bankId && !!bankId && d.bankId === bankId;
    if (!payMatch && !bankMatch) continue;
    if (!found || d.createdAt >= found.createdAt) found = d;
  }
  return found;
}

function isUsablePayment(p: EnginePayment): boolean {
  if (!(Number(p.amount) > 0)) return false;
  const status = String(p.status ?? 'completed').trim().toLowerCase();
  return status === '' || ['completed', 'complete', 'success', 'succeeded', 'captured', 'settled', 'paid'].includes(status);
}

function isUsableBankCredit(b: EngineBankTransaction): boolean {
  if (!(Number(b.amount) > 0)) return false;
  const type = String(b.transaction_type ?? 'credit').trim().toLowerCase();
  if (type !== 'credit' && type !== 'cr' && type !== 'deposit') return false;
  const status = String(b.status ?? 'completed').trim().toLowerCase();
  return status === '' || ['completed', 'complete', 'success', 'succeeded', 'settled', 'posted'].includes(status);
}

/* ------------------------------------------------------------------ */
/* Duplicate detection                                                 */
/* ------------------------------------------------------------------ */

interface DuplicateExtra<T> {
  item: T;
  canonical: T;
}

function findDuplicateExtras<T>(items: T[], keyFn: (item: T) => string | null): Array<DuplicateExtra<T>> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const key = keyFn(item);
    if (!key) continue;
    const group = groups.get(key);
    if (group) group.push(item);
    else groups.set(key, [item]);
  }
  const extras: Array<DuplicateExtra<T>> = [];
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    for (let i = 1; i < group.length; i++) extras.push({ item: group[i], canonical: group[0] });
  }
  return extras;
}

function dateKeyLabel(date: number | null, raw?: string | null): string {
  if (date !== null) return new Date(date).toISOString().slice(0, 10);
  return String(raw || '').trim().toLowerCase();
}

/* ------------------------------------------------------------------ */
/* Scoring: stage 1 (payment <-> bank credit) & stage 2 (invoice <-> receipt) */
/* ------------------------------------------------------------------ */

function refSimPrepared(refsA: RefKey[], refsB: RefKey[]): number {
  let best = 0;
  for (const a of refsA) {
    for (const b of refsB) {
      best = Math.max(best, referenceSimilarityCore(a.full, a.core, b.full, b.core));
      if (best >= 100) return 100;
    }
  }
  return best;
}

function scoreLink(p: PreparedPayment, b: PreparedBank, settings: EngineSettings): MatchScore | null {
  if (p.currency !== b.currency) return null;
  const tolerance = Math.max(settings.amount_tolerance, Math.max(p.amount, b.amount) * 0.01);
  const diff = Math.abs(p.amount - b.amount);
  if (diff > tolerance) return null;

  const windowDays = Math.max(settings.date_tolerance_days, 14);
  let date = 0;
  if (p.date !== null && b.date !== null) {
    const diffDays = Math.abs(p.date - b.date) / DAY_MS;
    if (diffDays > windowDays) return null;
    date = dateSimilarityFromMs(p.date, b.date, windowDays);
  }

  const amount = diff === 0 ? 100 : 95;

  let reference = refSimPrepared(p.refs, b.refs);
  for (const ref of p.refs) {
    if (ref.full.length >= 4 && b.descAlnum.includes(ref.full)) reference = Math.max(reference, 90);
  }

  let customer = nameSimilarityNormalized(p.nameNorm, b.nameNorm);
  if (p.nameCompact.length >= 5 && b.descAlnum.includes(p.nameCompact)) customer = Math.max(customer, 90);

  const total = clampScore(amount * 0.5 + date * 0.2 + reference * 0.2 + customer * 0.1);
  return { reference, amount, customer, date, description: 0, total };
}

function referenceScore(inv: PreparedInvoice, rec: PreparedReceipt): number {
  let best = refSimPrepared(inv.refs, rec.refs);
  for (const ref of inv.refs) {
    if (ref.full.length >= 4 && rec.descAlnum.includes(ref.full)) best = Math.max(best, 90);
  }
  return best;
}

function customerScore(inv: PreparedInvoice, rec: PreparedReceipt): number {
  let best = 0;
  for (const name of rec.nameNorms) best = Math.max(best, nameSimilarityNormalized(inv.customerNorm, name));
  if (inv.customerCompact.length >= 5 && rec.descAlnum.includes(inv.customerCompact)) best = Math.max(best, 90);
  return best;
}

function paymentDateScore(inv: PreparedInvoice, rec: PreparedReceipt, settings: EngineSettings): number {
  const pay = rec.primaryDate;
  if (pay === null || inv.invoiceDate === null) return 0;
  const tolerance = settings.date_tolerance_days;
  if (pay < inv.invoiceDate) {
    const earlyDays = (inv.invoiceDate - pay) / DAY_MS;
    if (earlyDays <= 1) return 50;
    if (earlyDays <= tolerance) return 40;
    return 10;
  }
  // If the invoice has no due date, assume standard 30-day terms.
  const due = inv.dueDate ?? inv.invoiceDate + 30 * DAY_MS;
  if (pay <= due) return 100;
  const lateDays = (pay - due) / DAY_MS;
  if (lateDays <= tolerance) return 85;
  if (lateDays <= tolerance * 2) return 65;
  if (lateDays <= tolerance * 4) return 40;
  return Math.max(0, Math.round(30 - lateDays));
}

function descriptionScore(inv: PreparedInvoice, rec: PreparedReceipt): number {
  const unique = [...new Set(rec.descTokens)];
  if (unique.length === 0) return 0;
  let matched = 0;
  for (const token of unique) {
    if (inv.searchTokens.has(token)) { matched++; continue; }
    for (const own of inv.searchTokens) {
      if (token.length >= 4 && own.length >= 4 && (own.includes(token) || token.includes(own))) { matched++; break; }
    }
  }
  return Math.round((matched / unique.length) * 100);
}

function scoreAllocation(
  inv: PreparedInvoice,
  rec: PreparedReceipt,
  settings: EngineSettings,
  outstanding: number,
  available: number,
): MatchScore {
  const tolerance = toleranceFor(inv.total, settings);
  const reference = referenceScore(inv, rec);
  const amount = calculateAmountSimilarity(available, outstanding, tolerance);
  const customer = customerScore(inv, rec);
  const date = paymentDateScore(inv, rec, settings);
  const description = descriptionScore(inv, rec);
  const total = clampScore(
    reference * 0.35 +
    amount * 0.30 +
    customer * 0.20 +
    date * 0.10 +
    description * 0.05,
  );
  return { reference, amount, customer, date, description, total };
}

/* ------------------------------------------------------------------ */
/* Main entry point                                                    */
/* ------------------------------------------------------------------ */

export interface RunReconciliationInput {
  invoices: EngineInvoice[];
  payments: EnginePayment[];
  bankTransactions: EngineBankTransaction[];
  settings?: Partial<EngineSettings> | null;
  manualDecisions?: ManualDecision[];
}

export function runReconciliation(input: RunReconciliationInput): EngineOutput {
  const settings = normalizeSettings(input.settings);
  const decisions = [...(input.manualDecisions ?? [])].sort((a, b) => a.createdAt - b.createdAt);
  const fallbackCurrency = settings.currency;

  /* ---------- 1. sanitise & sort (deterministic ordering) ---------- */

  const rawInvoices = input.invoices
    .filter((inv) => String(inv.status ?? '').toLowerCase() !== 'cancelled')
    .slice()
    .sort((a, b) => String(a.invoice_id || a.id).localeCompare(String(b.invoice_id || b.id)) || a.id.localeCompare(b.id));

  const rawPayments = input.payments
    .filter(isUsablePayment)
    .slice()
    .sort((a, b) => String(a.payment_id || a.id).localeCompare(String(b.payment_id || b.id)) || a.id.localeCompare(b.id));

  const rawBank = input.bankTransactions
    .filter(isUsableBankCredit)
    .slice()
    .sort((a, b) => String(a.transaction_id || a.id).localeCompare(String(b.transaction_id || b.id)) || a.id.localeCompare(b.id));

  const results: EngineResult[] = [];
  const exceptions: EngineException[] = [];
  const invoiceUpdates: InvoiceUpdate[] = [];
  const paymentUpdates: TxnUpdate[] = [];
  const bankUpdates: TxnUpdate[] = [];
  const links: ReceiptLink[] = [];

  /* ---------- 2. prepare payments & bank credits, find duplicates ---------- */

  const preparedPayments: PreparedPayment[] = rawPayments.map((p, index) => ({
    p,
    index,
    amount: round2(Number(p.amount) || 0),
    currency: String(p.currency || fallbackCurrency).trim().toUpperCase() || fallbackCurrency,
    date: parseDateOnly(p.payment_date),
    refs: buildRefs([p.reference_number]),
    nameNorm: normalizeName(p.customer_name || ''),
    nameCompact: compactAlnum(p.customer_name || ''),
  }));

  const preparedBanks: PreparedBank[] = rawBank.map((b, index) => ({
    b,
    index,
    amount: round2(Number(b.amount) || 0),
    currency: String(b.currency || fallbackCurrency).trim().toUpperCase() || fallbackCurrency,
    date: parseDateOnly(b.transaction_date),
    refs: buildRefs([b.reference_number]),
    nameNorm: normalizeName(b.payer_name || ''),
    nameCompact: compactAlnum(b.payer_name || ''),
    descAlnum: compactAlnum(b.description || ''),
  }));

  const duplicatePayments = findDuplicateExtras(preparedPayments, (pp) => {
    const identity = compactRef(pp.p.reference_number || '') || compactRef(pp.p.order_id || '');
    if (!identity) return null;
    return `${identity}|${pp.amount.toFixed(2)}|${dateKeyLabel(pp.date, pp.p.payment_date)}`;
  });
  const duplicateBanks = findDuplicateExtras(preparedBanks, (pb) => {
    const identity = compactRef(pb.b.reference_number || '') || compactAlnum(pb.b.payer_name || '');
    if (!identity) return null;
    return `${identity}|${pb.amount.toFixed(2)}|${dateKeyLabel(pb.date, pb.b.transaction_date)}`;
  });

  const duplicatePaymentIds = new Set(duplicatePayments.map((d) => d.item.p.id));
  const duplicateBankIds = new Set(duplicateBanks.map((d) => d.item.b.id));

  const poolPayments = preparedPayments.filter((pp) => !duplicatePaymentIds.has(pp.p.id));
  const poolBanks = preparedBanks.filter((pb) => !duplicateBankIds.has(pb.b.id));

  /* ---------- 3. stage 1: link payments <-> bank credits into receipts ---------- */

  interface LinkCandidate {
    payment: PreparedPayment;
    bank: PreparedBank;
    score: MatchScore;
  }
  const linkCandidates: LinkCandidate[] = [];
  for (const pp of poolPayments) {
    for (const pb of poolBanks) {
      const score = scoreLink(pp, pb, settings);
      if (score && score.total >= LINK_THRESHOLD) {
        linkCandidates.push({ payment: pp, bank: pb, score });
      }
    }
  }
  linkCandidates.sort((a, b) =>
    b.score.total - a.score.total ||
    b.score.reference - a.score.reference ||
    b.score.date - a.score.date ||
    a.payment.index - b.payment.index ||
    a.bank.index - b.bank.index,
  );

  const linkedPaymentIds = new Set<string>();
  const linkedBankIds = new Set<string>();
  const acceptedLinks: Array<{ payment: PreparedPayment; bank: PreparedBank; score: MatchScore }> = [];
  for (const candidate of linkCandidates) {
    const pid = candidate.payment.p.id;
    const bid = candidate.bank.b.id;
    if (linkedPaymentIds.has(pid) || linkedBankIds.has(bid)) continue;
    linkedPaymentIds.add(pid);
    linkedBankIds.add(bid);
    acceptedLinks.push(candidate);
    links.push({
      paymentId: pid,
      bankId: bid,
      score: candidate.score.total,
      matchScore: candidate.score,
      explanation:
        `Gateway payment ${candidate.payment.p.payment_id || pid} linked to bank credit ${candidate.bank.b.transaction_id || bid} ` +
        `(amount ${formatNum(candidate.bank.amount)}, confidence ${candidate.score.total}%: ` +
        `amount ${candidate.score.amount}%, date ${candidate.score.date}%, reference ${candidate.score.reference}%, customer ${candidate.score.customer}%).`,
    });
  }

  /* ---------- 4. build receipts ---------- */

  const receipts: PreparedReceipt[] = [];
  const receiptsByPayment = new Map<string, PreparedReceipt>();
  const receiptsByBank = new Map<string, PreparedReceipt>();

  const makeReceipt = (payment: PreparedPayment | null, bank: PreparedBank | null): PreparedReceipt => {
    const amount = bank ? bank.amount : (payment ? payment.amount : 0);
    const key = `p:${payment?.p.id ?? ''}|b:${bank?.b.id ?? ''}`;
    const descText = bank?.b.description || '';
    const rec: PreparedReceipt = {
      key,
      index: receipts.length,
      payment,
      bank,
      amount,
      remaining: amount,
      currency: (bank ?? payment)!.currency,
      refs: buildRefs([
        payment?.p.reference_number,
        bank?.b.reference_number,
      ]),
      nameNorms: [payment?.nameNorm ?? '', bank?.nameNorm ?? ''].filter((n) => !!n),
      nameCompacts: [payment?.nameCompact ?? '', bank?.nameCompact ?? ''].filter((n) => !!n),
      descAlnum: bank?.descAlnum ?? '',
      descTokens: tokenizeText(descText),
      primaryDate: payment?.date ?? bank?.date ?? null,
      allocations: [],
    };
    receipts.push(rec);
    if (payment) receiptsByPayment.set(payment.p.id, rec);
    if (bank) receiptsByBank.set(bank.b.id, rec);
    return rec;
  };

  for (const link of acceptedLinks) makeReceipt(link.payment, link.bank);
  for (const pp of poolPayments) if (!linkedPaymentIds.has(pp.p.id)) makeReceipt(pp, null);
  for (const pb of poolBanks) if (!linkedBankIds.has(pb.b.id)) makeReceipt(null, pb);

  /* ---------- 5. prepare invoices ---------- */

  const preparedInvoices: PreparedInvoice[] = [];
  for (let index = 0; index < rawInvoices.length; index++) {
    const inv = rawInvoices[index];
    const total = round2(Number(inv.total_amount) || 0);
    if (!(total > 0)) {
      // Nothing to reconcile on a zero/negative invoice - treat as settled.
      invoiceUpdates.push({ invoiceId: inv.id, matchStatus: 'matched', paidAmount: 0, outstanding: 0 });
      continue;
    }
    preparedInvoices.push({
      index,
      id: inv.id,
      invoiceId: inv.invoice_id || inv.id,
      customerName: inv.customer_name || '',
      customerNorm: normalizeName(inv.customer_name || ''),
      customerCompact: compactAlnum(inv.customer_name || ''),
      refs: buildRefs([inv.reference_number, inv.invoice_id]),
      invoiceDate: parseDateOnly(inv.invoice_date),
      dueDate: parseDateOnly(inv.due_date),
      total,
      remaining: total,
      currency: String(inv.currency || fallbackCurrency).trim().toUpperCase() || fallbackCurrency,
      invoiceDateLabel: inv.invoice_date || '',
      searchTokens: new Set(tokenizeText(`${inv.invoice_id || ''} ${inv.reference_number || ''} ${inv.customer_name || ''}`)),
      bestCandidate: null,
      allocations: [],
    });
  }

  /* ---------- 6. stage 2: global best-first allocation ---------- */

  interface AllocationCandidate {
    invoice: PreparedInvoice;
    receipt: PreparedReceipt;
    score: MatchScore;
  }
  const candidates: AllocationCandidate[] = [];
  for (const inv of preparedInvoices) {
    for (const rec of receipts) {
      if (inv.currency !== rec.currency) continue;
      const latest = latestDecisionFor(
        decisions,
        inv.id,
        rec.payment?.p.id ?? null,
        rec.bank?.b.id ?? null,
      );
      if (latest?.status === 'rejected') continue;

      const score = scoreAllocation(inv, rec, settings, inv.total, rec.amount);
      if (!inv.bestCandidate || score.total > inv.bestCandidate.score) {
        inv.bestCandidate = { score: score.total, receiptKey: rec.key };
      }
      if (score.total >= settings.review_threshold) {
        candidates.push({ invoice: inv, receipt: rec, score });
      }
    }
  }

  candidates.sort((a, b) =>
    b.score.total - a.score.total ||
    b.score.reference - a.score.reference ||
    b.score.amount - a.score.amount ||
    a.invoice.index - b.invoice.index ||
    a.receipt.index - b.receipt.index,
  );

  const allocations: Allocation[] = [];
  for (const candidate of candidates) {
    const { invoice, receipt } = candidate;
    const invoiceTolerance = toleranceFor(invoice.total, settings);
    const receiptTolerance = toleranceFor(receipt.amount, settings);
    if (invoice.remaining <= invoiceTolerance) continue; // invoice settled
    if (receipt.remaining <= receiptTolerance) continue; // receipt used up

    // Re-score against the live balances: partial payments and installments
    // are scored against what is actually still outstanding/available.
    const liveScore = scoreAllocation(invoice, receipt, settings, invoice.remaining, receipt.remaining);
    if (liveScore.total < settings.review_threshold) continue;

    const amount = round2(Math.min(invoice.remaining, receipt.remaining));
    if (!(amount > 0)) continue;

    const decision = latestDecisionFor(
      decisions,
      invoice.id,
      receipt.payment?.p.id ?? null,
      receipt.bank?.b.id ?? null,
    );
    const allocation: Allocation = {
      invoice,
      receipt,
      amount,
      score: liveScore,
      decision: decision && decision.status !== 'rejected' ? decision : null,
      result: null,
    };
    invoice.remaining = round2(invoice.remaining - amount);
    receipt.remaining = round2(receipt.remaining - amount);
    invoice.allocations.push(allocation);
    receipt.allocations.push(allocation);
    allocations.push(allocation);
  }

  /* ---------- 7. invoice-side results, statuses & exceptions ---------- */

  for (const inv of preparedInvoices) {
    const tol = toleranceFor(inv.total, settings);
    const paid = round2(inv.total - inv.remaining);
    const fullySettled = inv.remaining <= tol;

    if (inv.allocations.length === 0) {
      const closest = inv.bestCandidate && inv.bestCandidate.score > 0
        ? ` Closest candidate scored ${inv.bestCandidate.score}% (below the ${settings.review_threshold}% review threshold).`
        : '';
      results.push({
        invoice_id: inv.id,
        payment_transaction_id: null,
        bank_transaction_id: null,
        match_type: 'unmatched',
        confidence_score: 0,
        reference_similarity: 0,
        amount_similarity: 0,
        customer_similarity: 0,
        date_similarity: 0,
        description_similarity: 0,
        status: 'pending',
        is_manual: false,
        allocated_amount: 0,
        ai_explanation: `No matching receipt found for invoice ${inv.invoiceId} from ${inv.customerName || 'unknown customer'} for ${formatNum(inv.total)}.${closest}`,
      });
      invoiceUpdates.push({
        invoiceId: inv.id,
        matchStatus: 'unmatched',
        paidAmount: 0,
        outstanding: round2(inv.total),
      });
      exceptions.push({
        type: 'unmatched_invoice',
        priority: inv.total > 100000 ? 'high' : 'medium',
        amount: round2(inv.total),
        invoice_id: inv.id,
        payment_id: null,
        bank_transaction_id: null,
        description: `Invoice ${inv.invoiceId} from ${inv.customerName || 'unknown customer'} for ${formatNum(inv.total)} has no matching receipt (payment or bank credit).${closest}`,
      });
      continue;
    }

    for (const allocation of inv.allocations) {
      let matchType: string;
      let status: EngineResult['status'];
      if (!fullySettled) {
        matchType = 'partial';
        status = 'pending';
      } else if (allocation.score.total >= settings.auto_match_threshold) {
        matchType = 'exact';
        status = 'approved';
      } else if (allocation.score.total >= FUZZY_THRESHOLD) {
        matchType = 'fuzzy';
        status = 'pending';
      } else {
        matchType = 'partial';
        status = 'pending';
      }

      let isManual = false;
      if (allocation.decision) {
        if (allocation.decision.status === 'approved') {
          status = 'approved';
          isManual = true;
        } else if (allocation.decision.status === 'flagged') {
          status = 'flagged';
          isManual = true;
        }
      }

      const settledAfter = round2(inv.remaining);
      const notes: string[] = [];
      if (!fullySettled) {
        notes.push(`Partial payment - ${formatNum(settledAfter)} of ${formatNum(inv.total)} remains outstanding.`);
      } else if (matchType === 'fuzzy') {
        notes.push('Details differ slightly from the invoice - confirm before approving.');
      } else if (matchType === 'exact') {
        notes.push('Full settlement.');
      } else {
        notes.push('Below the auto-approval threshold - review recommended.');
      }
      if (isManual) notes.push('Decision carried over from a previous manual review.');

      const result: EngineResult = {
        invoice_id: inv.id,
        payment_transaction_id: allocation.receipt.payment?.p.id ?? null,
        bank_transaction_id: allocation.receipt.bank?.b.id ?? null,
        match_type: matchType,
        confidence_score: allocation.score.total,
        reference_similarity: allocation.score.reference,
        amount_similarity: allocation.score.amount,
        customer_similarity: allocation.score.customer,
        date_similarity: allocation.score.date,
        description_similarity: allocation.score.description,
        status,
        is_manual: isManual,
        allocated_amount: allocation.amount,
        ai_explanation:
          `Invoice ${inv.invoiceId} (${inv.customerName || 'customer'}) matched to ${receiptLabel(allocation.receipt)} ` +
          `for ${formatNum(allocation.amount)}. Confidence ${allocation.score.total}% ` +
          `(reference ${allocation.score.reference}%, amount ${allocation.score.amount}%, customer ${allocation.score.customer}%, ` +
          `date ${allocation.score.date}%, description ${allocation.score.description}%). ${notes.join(' ')}`,
      };
      allocation.result = result;
      results.push(result);
    }

    const pendingReview = inv.allocations.some((a) => a.result!.status !== 'approved');
    const matchStatus = fullySettled ? (pendingReview ? 'review' : 'matched') : 'partial';
    invoiceUpdates.push({
      invoiceId: inv.id,
      matchStatus,
      paidAmount: Math.min(paid, inv.total),
      outstanding: Math.max(0, round2(inv.remaining)),
    });

    if (!fullySettled) {
      const outstanding = round2(inv.remaining);
      exceptions.push({
        type: 'partial_payment',
        priority: outstanding > 100000 ? 'high' : 'medium',
        amount: outstanding,
        invoice_id: inv.id,
        payment_id: null,
        bank_transaction_id: null,
        description:
          `Invoice ${inv.invoiceId} from ${inv.customerName || 'unknown customer'} is partially paid ` +
          `(${formatNum(paid)} of ${formatNum(inv.total)}); ${formatNum(outstanding)} is still outstanding.`,
      });
    }
  }

  /* ---------- 8. receipt-side outcomes: overpayments, unmatched, duplicates ---------- */

  for (const rec of receipts) {
    const payment = rec.payment?.p ?? null;
    const bank = rec.bank?.b ?? null;
    const paymentId = payment?.id ?? null;
    const bankId = bank?.id ?? null;
    const recTol = toleranceFor(rec.amount, settings);
    const leftover = round2(rec.remaining);

    if (rec.allocations.length === 0) {
      const explanation =
        payment && bank
          ? `${paymentLabel(payment)} settled by ${bankLabel(bank)} for ${formatNum(rec.amount)} could not be matched to any invoice.`
          : payment
            ? `${paymentLabel(payment)} for ${formatNum(rec.amount)} has no matching invoice and no bank settlement was found.`
            : `${bankLabel(bank)} for ${formatNum(rec.amount)} could not be matched to any invoice.`;
      results.push({
        invoice_id: null,
        payment_transaction_id: paymentId,
        bank_transaction_id: bankId,
        match_type: 'unmatched',
        confidence_score: 0,
        reference_similarity: 0,
        amount_similarity: 0,
        customer_similarity: 0,
        date_similarity: 0,
        description_similarity: 0,
        status: 'pending',
        is_manual: false,
        allocated_amount: 0,
        ai_explanation: explanation,
      });
      exceptions.push({
        type: payment ? 'unmatched_payment' : 'unmatched_bank_credit',
        priority: rec.amount > 100000 ? 'high' : 'medium',
        amount: rec.amount,
        invoice_id: null,
        payment_id: paymentId,
        bank_transaction_id: bankId,
        description: payment
          ? `${explanation}${payment && bank ? '' : ' No bank settlement was found for this gateway payment.'}`
          : explanation,
      });
      if (payment) paymentUpdates.push({ id: payment.id, matchStatus: 'unmatched' });
      if (bank) bankUpdates.push({ id: bank.id, matchStatus: 'unmatched' });
      continue;
    }

    // A receipt with allocations may still have unapplied money left over.
    if (leftover > recTol) {
      const primary = rec.allocations.reduce((best, a) =>
        a.amount > best.amount || (a.amount === best.amount && a.invoice.invoiceId < best.invoice.invoiceId) ? a : best,
      );
      const primaryInvoice = primary.invoice;
      const primaryResult = primary.result;
      if (primaryResult) {
        primaryResult.match_type = 'overpayment';
        if (!primaryResult.is_manual) primaryResult.status = 'pending';
        primaryResult.ai_explanation +=
          ` Overpayment: ${formatNum(leftover)} of the ${formatNum(rec.amount)} receipt remains unapplied.`;
      }
      exceptions.push({
        type: 'overpayment',
        priority: leftover > 100000 ? 'high' : 'medium',
        amount: leftover,
        invoice_id: primaryInvoice.id,
        payment_id: paymentId,
        bank_transaction_id: bankId,
        description:
          `Receipt of ${formatNum(rec.amount)} (${payment ? paymentLabel(payment) : bankLabel(bank)}) was only applied to ` +
          `${formatNum(round2(rec.amount - leftover))} across ${rec.allocations.length} invoice(s); ` +
          `${formatNum(leftover)} remains unapplied (primary invoice ${primaryInvoice.invoiceId}).`,
      });
    }

    const allApproved = rec.allocations.every((a) => a.result?.status === 'approved');
    const status = allApproved
      ? (leftover > recTol ? 'partial' : 'matched')
      : 'review';
    if (payment) paymentUpdates.push({ id: payment.id, matchStatus: status });
    if (bank) bankUpdates.push({ id: bank.id, matchStatus: status });
  }

  // Duplicate gateway payments: parked for review, never used as receipts.
  for (const dup of duplicatePayments) {
    const p = dup.item.p;
    // A manually dismissed duplicate stays parked (not re-flagged every run).
    if (latestDecisionFor(decisions, null, p.id, null)?.status === 'rejected') {
      paymentUpdates.push({ id: p.id, matchStatus: 'unmatched' });
      continue;
    }
    const canonical = dup.canonical.p;
    const label = p.payment_id || p.id;
    const canonicalLabel = canonical.payment_id || canonical.id;
    results.push({
      invoice_id: null,
      payment_transaction_id: p.id,
      bank_transaction_id: null,
      match_type: 'duplicate',
      confidence_score: 0,
      reference_similarity: 0,
      amount_similarity: 0,
      customer_similarity: 0,
      date_similarity: 0,
      description_similarity: 0,
      status: 'pending',
      is_manual: false,
      allocated_amount: 0,
      ai_explanation: `Gateway payment ${label} looks like a duplicate of ${canonicalLabel} (same reference, amount and date). Not used for matching until reviewed.`,
    });
    exceptions.push({
      type: 'duplicate_payment',
      priority: dup.item.amount > 100000 ? 'high' : 'medium',
      amount: dup.item.amount,
      invoice_id: null,
      payment_id: p.id,
      bank_transaction_id: null,
      description: `Potential duplicate gateway payment: ${label} (${formatNum(dup.item.amount)}) duplicates ${canonicalLabel} with the same reference and date.`,
    });
    paymentUpdates.push({ id: p.id, matchStatus: 'duplicate' });
  }

  // Duplicate bank credits: parked for review, never used as receipts.
  for (const dup of duplicateBanks) {
    const b = dup.item.b;
    // A manually dismissed duplicate stays parked (not re-flagged every run).
    if (latestDecisionFor(decisions, null, null, b.id)?.status === 'rejected') {
      bankUpdates.push({ id: b.id, matchStatus: 'unmatched' });
      continue;
    }
    const canonical = dup.canonical.b;
    const label = b.transaction_id || b.id;
    const canonicalLabel = canonical.transaction_id || canonical.id;
    results.push({
      invoice_id: null,
      payment_transaction_id: null,
      bank_transaction_id: b.id,
      match_type: 'duplicate',
      confidence_score: 0,
      reference_similarity: 0,
      amount_similarity: 0,
      customer_similarity: 0,
      date_similarity: 0,
      description_similarity: 0,
      status: 'pending',
      is_manual: false,
      allocated_amount: 0,
      ai_explanation: `Bank credit ${label} looks like a duplicate of ${canonicalLabel} (same reference/payer, amount and date). Not used for matching until reviewed.`,
    });
    exceptions.push({
      type: 'duplicate_bank_credit',
      priority: dup.item.amount > 100000 ? 'high' : 'medium',
      amount: dup.item.amount,
      invoice_id: null,
      payment_id: null,
      bank_transaction_id: b.id,
      description: `Potential duplicate bank credit: ${label} (${formatNum(dup.item.amount)}) duplicates ${canonicalLabel} with the same reference/payer, amount and date.`,
    });
    bankUpdates.push({ id: b.id, matchStatus: 'duplicate' });
  }

  // Gateway payments with no corresponding bank credit = missing settlement.
  for (const pp of poolPayments) {
    if (linkedPaymentIds.has(pp.p.id)) continue;
    const payment = pp.p;
    const rec = receiptsByPayment.get(payment.id);
    const allocatedTo = rec?.allocations[0]?.invoice ?? null;
    exceptions.push({
      type: 'missing_bank_settlement',
      priority: pp.amount > 100000 ? 'high' : 'medium',
      amount: pp.amount,
      invoice_id: allocatedTo?.id ?? null,
      payment_id: payment.id,
      bank_transaction_id: null,
      description:
        `${paymentLabel(payment)} for ${formatNum(pp.amount)} has no matching bank credit` +
        `${allocatedTo ? ` (allocated to invoice ${allocatedTo.invoiceId})` : ''}. The gateway settlement may be missing or delayed.`,
    });
  }

  /* ---------- 9. summary ---------- */

  const allocationResults = results.filter(
    (r) => r.invoice_id !== null && (r.payment_transaction_id !== null || r.bank_transaction_id !== null) && r.match_type !== 'duplicate',
  );
  const unmatchedResults = results.filter((r) => r.match_type === 'unmatched');

  const summary: EngineSummary = {
    records_processed: rawInvoices.length + rawPayments.length + rawBank.length,
    invoices_processed: rawInvoices.length,
    payments_processed: rawPayments.length,
    bank_transactions_processed: rawBank.length,
    receipts_created: receipts.length,
    receipts_linked: acceptedLinks.length,
    allocations_count: allocations.length,
    matches_found: allocationResults.filter((r) => r.status === 'approved').length,
    review_required: allocationResults.filter((r) => r.status !== 'approved').length,
    unmatched_count: unmatchedResults.length,
    invoices_matched: invoiceUpdates.filter((u) => u.matchStatus === 'matched').length,
    invoices_review: invoiceUpdates.filter((u) => u.matchStatus === 'review').length,
    invoices_partial: invoiceUpdates.filter((u) => u.matchStatus === 'partial').length,
    invoices_unmatched: invoiceUpdates.filter((u) => u.matchStatus === 'unmatched').length,
    exceptions_created: exceptions.length,
    duplicates_found: results.filter((r) => r.match_type === 'duplicate').length,
    total_results: results.length,
  };

  return { results, exceptions, invoiceUpdates, paymentUpdates, bankUpdates, links, summary };
}

export { toleranceFor };
