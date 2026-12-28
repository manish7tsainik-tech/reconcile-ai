import { describe, it, expect } from 'vitest';
import {
  runReconciliation,
  parseDateOnly,
  calculateReferenceSimilarity,
  calculateDateSimilarity,
  calculateAmountSimilarity,
  calculateDescriptionSimilarity,
  calculateCustomerSimilarity,
  type EngineInvoice,
  type EnginePayment,
  type EngineBankTransaction,
  type ManualDecision,
} from '@/lib/reconciliation-engine';

const SETTINGS = {
  date_tolerance_days: 7,
  amount_tolerance: 10,
  auto_match_threshold: 95,
  review_threshold: 70,
  currency: 'INR',
};

function invoice(over: Partial<EngineInvoice> & { id: string }): EngineInvoice {
  return {
    invoice_id: over.invoice_id ?? over.id.toUpperCase(),
    customer_name: 'Acme Corp',
    invoice_date: '2026-05-01',
    due_date: '2026-05-31',
    total_amount: 1000,
    currency: 'INR',
    reference_number: over.invoice_id ?? over.id.toUpperCase(),
    status: 'pending',
    ...over,
  };
}

function payment(over: Partial<EnginePayment> & { id: string }): EnginePayment {
  return {
    payment_id: over.id.toUpperCase(),
    customer_name: 'Acme Corp',
    payment_date: '2026-05-05',
    amount: 1000,
    currency: 'INR',
    reference_number: over.id.toUpperCase(),
    status: 'completed',
    ...over,
  };
}

function bank(over: Partial<EngineBankTransaction> & { id: string }): EngineBankTransaction {
  return {
    transaction_id: over.id.toUpperCase(),
    transaction_date: '2026-05-06',
    description: 'Payment received',
    reference_number: over.id.toUpperCase(),
    payer_name: 'Acme Corp',
    amount: 1000,
    currency: 'INR',
    transaction_type: 'credit',
    status: 'completed',
    ...over,
  };
}

describe('date parsing', () => {
  it('parses Indian day-first dates (DD-MM-YYYY) as day then month', () => {
    expect(parseDateOnly('04-05-2026')).toBe(Date.UTC(2026, 4, 4));
    expect(parseDateOnly('13/05/2026')).toBe(Date.UTC(2026, 4, 13));
  });

  it('parses month-name dates from OCR (4-May-26)', () => {
    expect(parseDateOnly('4-May-26')).toBe(Date.UTC(2026, 4, 4));
    expect(parseDateOnly('4 May 2026')).toBe(Date.UTC(2026, 4, 4));
  });

  it('parses ISO dates and timestamps', () => {
    expect(parseDateOnly('2026-05-04')).toBe(Date.UTC(2026, 4, 4));
    expect(parseDateOnly('2026-05-04T12:30:00Z')).toBe(Date.UTC(2026, 4, 4));
  });

  it('returns null for invalid dates', () => {
    expect(parseDateOnly('not a date')).toBeNull();
    expect(parseDateOnly('32-13-2026')).toBeNull();
    expect(parseDateOnly('')).toBeNull();
    expect(parseDateOnly(null)).toBeNull();
  });

  it('date similarity uses integer day differences', () => {
    expect(calculateDateSimilarity('04-05-2026', '2026-05-06', 7)).toBe(85);
    expect(calculateDateSimilarity('04-05-2026', '2026-05-04', 7)).toBe(100);
  });
});

describe('reference similarity', () => {
  it('treats punctuation/case variants as equal', () => {
    expect(calculateReferenceSimilarity('INV-1001', 'inv 1001')).toBe(100);
    expect(calculateReferenceSimilarity('DVH/26-27/006', 'DVH2627006')).toBe(100);
  });

  it('matches after stripping a leading type prefix', () => {
    expect(calculateReferenceSimilarity('REF-1001', 'INV-1001')).toBe(98);
  });

  it('never fuzzy-matches very short numeric references', () => {
    expect(calculateReferenceSimilarity('12', '13')).toBe(0);
  });
});

describe('amount, customer and description similarity', () => {
  it('scores within tolerance as 100 and scales partial ratios', () => {
    expect(calculateAmountSimilarity(1000, 1005, 10)).toBe(100);
    expect(calculateAmountSimilarity(500, 1000, 10)).toBe(50);
    expect(calculateAmountSimilarity(0, 1000, 10)).toBe(0);
  });

  it('compares customer names after stripping legal suffixes', () => {
    expect(calculateCustomerSimilarity('Acme Corp Pvt Ltd', 'ACME CORP')).toBe(100);
    expect(calculateCustomerSimilarity('Acme Corp', 'Zeta LLC')).toBeLessThan(50);
  });

  it('scores narration token overlap instead of comparing a string to itself', () => {
    expect(calculateDescriptionSimilarity('Payment received from Acme Corp for INV-1001', 'Acme Corp INV-1001')).toBe(100);
    expect(calculateDescriptionSimilarity('', 'Acme Corp INV-1001')).toBe(0);
  });
});

describe('stage 1 - payment/bank linking prevents double counting', () => {
  it('links a gateway payment to its bank credit and allocates the money once', () => {
    const out = runReconciliation({
      settings: SETTINGS,
      invoices: [
        invoice({ id: 'a', invoice_id: 'INV-1001', reference_number: 'INV-1001', total_amount: 5000 }),
        invoice({ id: 'b', invoice_id: 'INV-1002', reference_number: 'INV-1002', total_amount: 5000 }),
      ],
      payments: [
        payment({ id: 'p1', payment_id: 'PAY-1', reference_number: 'INV-1001', amount: 5000 }),
      ],
      bankTransactions: [
        bank({ id: 'b1', transaction_id: 'TXN-1', reference_number: 'INV-1001', amount: 5000, description: 'Payment received INV-1001 from Acme Corp' }),
      ],
    });

    expect(out.links).toHaveLength(1);
    expect(out.links[0]).toMatchObject({ paymentId: 'p1', bankId: 'b1' });
    // Only ONE allocation result across both invoices despite identical amounts/customers.
    const allocationResults = out.results.filter(
      (r) => r.invoice_id !== null && (r.payment_transaction_id !== null || r.bank_transaction_id !== null),
    );
    expect(allocationResults).toHaveLength(1);
    expect(allocationResults[0].invoice_id).toBe('a');
    expect(allocationResults[0].payment_transaction_id).toBe('p1');
    expect(allocationResults[0].bank_transaction_id).toBe('b1');
    expect(allocationResults[0].match_type).toBe('exact');
    expect(allocationResults[0].status).toBe('approved');

    const invA = out.invoiceUpdates.find((u) => u.invoiceId === 'a')!;
    const invB = out.invoiceUpdates.find((u) => u.invoiceId === 'b')!;
    expect(invA).toMatchObject({ matchStatus: 'matched', paidAmount: 5000, outstanding: 0 });
    expect(invB).toMatchObject({ matchStatus: 'unmatched', paidAmount: 0, outstanding: 5000 });

    expect(out.paymentUpdates).toEqual([{ id: 'p1', matchStatus: 'matched' }]);
    expect(out.bankUpdates).toEqual([{ id: 'b1', matchStatus: 'matched' }]);
    // Unmatched invoice B only - no unmatched receipt, no missing settlement.
    expect(out.exceptions.map((e) => e.type)).toEqual(['unmatched_invoice']);
    expect(out.summary.matches_found).toBe(1);
    expect(out.summary.review_required).toBe(0);
  });
});

describe('partial payments (multiple receipts -> one invoice)', () => {
  it('accumulates installments against the outstanding balance and settles the invoice', () => {
    const out = runReconciliation({
      settings: SETTINGS,
      invoices: [invoice({ id: 'inv1', invoice_id: 'INV-2001', reference_number: 'INV-2001', total_amount: 1000, customer_name: 'Beta Ltd' })],
      payments: [
        payment({ id: 'p1', payment_id: 'PAY-1', reference_number: 'INV-2001', amount: 400, customer_name: 'Beta Ltd', payment_date: '2026-05-05' }),
        payment({ id: 'p2', payment_id: 'PAY-2', reference_number: 'INV-2001', amount: 600, customer_name: 'Beta Ltd', payment_date: '2026-05-06' }),
      ],
      bankTransactions: [],
    });

    const allocations = out.results.filter((r) => r.invoice_id === 'inv1' && r.payment_transaction_id);
    expect(allocations).toHaveLength(2);
    expect(allocations.reduce((s, r) => s + r.allocated_amount, 0)).toBe(1000);

    const inv = out.invoiceUpdates.find((u) => u.invoiceId === 'inv1')!;
    expect(inv).toMatchObject({ matchStatus: 'review', paidAmount: 1000, outstanding: 0 });

    // First installment did not settle the invoice on its own -> partial / pending.
    expect(allocations.some((r) => r.match_type === 'partial' && r.status === 'pending')).toBe(true);
    // Second installment cleared the remaining balance with a high-confidence match -> exact/approved.
    expect(allocations.some((r) => r.match_type === 'exact' && r.status === 'approved')).toBe(true);

    // Both payments lack a bank credit -> settlement exceptions.
    const missingSettlement = out.exceptions.filter((e) => e.type === 'missing_bank_settlement');
    expect(missingSettlement).toHaveLength(2);
    // Invoice is fully paid, so no partial_payment / unmatched_invoice exception.
    expect(out.exceptions.some((e) => e.type === 'partial_payment' || e.type === 'unmatched_invoice')).toBe(false);
  });
});

describe('bulk payments (one receipt -> multiple invoices)', () => {
  it('splits a single bank credit across invoices using the narration', () => {
    const out = runReconciliation({
      settings: SETTINGS,
      invoices: [
        invoice({ id: 'a', invoice_id: 'INV-1001', reference_number: 'INV-1001', total_amount: 400, customer_name: 'Acme Corp' }),
        invoice({ id: 'b', invoice_id: 'INV-1002', reference_number: 'INV-1002', total_amount: 600, customer_name: 'Acme Corp' }),
      ],
      payments: [],
      bankTransactions: [
        bank({
          id: 'b1',
          transaction_id: 'TXN-9',
          reference_number: 'BULKREF-9',
          amount: 1000,
          payer_name: 'Acme Corp',
          description: 'Bulk payment INV-1001 and INV-1002 from Acme Corp',
        }),
      ],
    });

    const allocations = out.results.filter((r) => r.invoice_id !== null && r.bank_transaction_id === 'b1');
    expect(allocations).toHaveLength(2);
    expect(allocations.map((r) => r.invoice_id).sort()).toEqual(['a', 'b']);
    expect(allocations.reduce((s, r) => s + r.allocated_amount, 0)).toBe(1000);

    const invA = out.invoiceUpdates.find((u) => u.invoiceId === 'a')!;
    const invB = out.invoiceUpdates.find((u) => u.invoiceId === 'b')!;
    expect(invA.outstanding).toBe(0);
    expect(invB.outstanding).toBe(0);

    // No overpayment: the whole credit was applied.
    expect(out.exceptions.some((e) => e.type === 'overpayment')).toBe(false);
    // The duplicate bank update is only one row for the one transaction.
    expect(out.bankUpdates.filter((u) => u.id === 'b1')).toHaveLength(1);
  });
});

describe('overpayments and partial invoices', () => {
  it('flags unapplied receipt money as overpayment and never auto-approves it', () => {
    const out = runReconciliation({
      settings: SETTINGS,
      invoices: [invoice({ id: 'inv1', invoice_id: 'INV-3001', reference_number: 'INV-3001', total_amount: 1000, customer_name: 'Gamma Inc' })],
      payments: [],
      bankTransactions: [
        bank({
          id: 'b1',
          transaction_id: 'TXN-3',
          reference_number: 'INV-3001',
          amount: 1500,
          payer_name: 'Gamma Inc',
          description: 'Payment INV-3001 Gamma Inc',
        }),
      ],
    });

    const allocation = out.results.find((r) => r.invoice_id === 'inv1' && r.bank_transaction_id === 'b1')!;
    expect(allocation.allocated_amount).toBe(1000);
    expect(allocation.match_type).toBe('overpayment');
    expect(allocation.status).toBe('pending');

    const exc = out.exceptions.find((e) => e.type === 'overpayment')!;
    expect(exc.amount).toBe(500);
    expect(exc.invoice_id).toBe('inv1');
    expect(exc.bank_transaction_id).toBe('b1');

    expect(out.invoiceUpdates.find((u) => u.invoiceId === 'inv1')).toMatchObject({
      matchStatus: 'review',
      paidAmount: 1000,
      outstanding: 0,
    });
    expect(out.bankUpdates).toEqual([{ id: 'b1', matchStatus: 'review' }]);
  });

  it('raises partial_payment when the invoice still has an outstanding balance', () => {
    const out = runReconciliation({
      settings: SETTINGS,
      invoices: [invoice({ id: 'inv1', invoice_id: 'INV-3101', reference_number: 'INV-3101', total_amount: 1000, customer_name: 'Beta Ltd' })],
      payments: [],
      bankTransactions: [
        bank({ id: 'b1', transaction_id: 'TXN-31', reference_number: 'INV-3101', amount: 400, payer_name: 'Beta Ltd', description: 'Part payment INV-3101 Beta Ltd' }),
      ],
    });

    const allocation = out.results.find((r) => r.invoice_id === 'inv1')!;
    expect(allocation.match_type).toBe('partial');
    expect(allocation.status).toBe('pending');
    expect(allocation.allocated_amount).toBe(400);

    const exc = out.exceptions.find((e) => e.type === 'partial_payment')!;
    expect(exc.amount).toBe(600);
    expect(exc.invoice_id).toBe('inv1');
    expect(out.invoiceUpdates.find((u) => u.invoiceId === 'inv1')).toMatchObject({
      matchStatus: 'partial',
      paidAmount: 400,
      outstanding: 600,
    });
  });
});

describe('acceptance rules', () => {
  it('does not link a below-threshold candidate and reports all sides', () => {
    const out = runReconciliation({
      settings: SETTINGS,
      invoices: [invoice({ id: 'inv1', invoice_id: 'INV-9001', reference_number: 'INV-9001', total_amount: 1000, customer_name: 'Acme Corp', invoice_date: '2026-05-01', due_date: '2026-05-31' })],
      payments: [
        payment({ id: 'p1', payment_id: 'PAY-9', reference_number: 'ZZZ-999', amount: 1000, customer_name: 'Zeta LLC', payment_date: '2026-07-30' }),
      ],
      bankTransactions: [],
    });

    expect(out.results.filter((r) => r.invoice_id !== null && (r.payment_transaction_id || r.bank_transaction_id))).toHaveLength(0);
    expect(out.results.filter((r) => r.match_type === 'unmatched')).toHaveLength(2); // invoice + payment
    expect(out.invoiceUpdates.find((u) => u.invoiceId === 'inv1')).toMatchObject({
      matchStatus: 'unmatched',
      paidAmount: 0,
      outstanding: 1000,
    });
    expect(out.exceptions.map((e) => e.type).sort()).toEqual(['missing_bank_settlement', 'unmatched_invoice', 'unmatched_payment']);
    expect(out.summary).toMatchObject({ matches_found: 0, review_required: 0, unmatched_count: 2 });
  });

  it('ignores currency mismatches', () => {
    const out = runReconciliation({
      settings: SETTINGS,
      invoices: [invoice({ id: 'inv1', invoice_id: 'INV-USD', reference_number: 'INV-USD', total_amount: 1000, currency: 'USD' })],
      payments: [],
      bankTransactions: [
        bank({ id: 'b1', transaction_id: 'TXN-USD', reference_number: 'INV-USD', amount: 1000, currency: 'INR', description: 'Payment INV-USD Acme Corp' }),
      ],
    });
    expect(out.results.filter((r) => r.invoice_id === 'inv1' && r.bank_transaction_id)).toHaveLength(0);
    expect(out.invoiceUpdates.find((u) => u.invoiceId === 'inv1')?.matchStatus).toBe('unmatched');
    expect(out.exceptions.some((e) => e.type === 'unmatched_bank_credit')).toBe(true);
  });
});

describe('duplicate detection', () => {
  it('parks duplicate bank credits instead of allocating them twice', () => {
    const out = runReconciliation({
      settings: SETTINGS,
      invoices: [invoice({ id: 'inv1', invoice_id: 'INV-4001', reference_number: 'INV-4001', total_amount: 1000, customer_name: 'Delta Co' })],
      payments: [],
      bankTransactions: [
        bank({ id: 'b1', transaction_id: 'TXN-1', reference_number: 'INV-4001', payer_name: 'Delta Co', amount: 1000, description: 'Payment INV-4001 Delta Co' }),
        bank({ id: 'b2', transaction_id: 'TXN-2', reference_number: 'INV-4001', payer_name: 'Delta Co', amount: 1000, description: 'Payment INV-4001 Delta Co' }),
      ],
    });

    const allocs = out.results.filter((r) => r.invoice_id === 'inv1' && r.bank_transaction_id);
    expect(allocs).toHaveLength(1);
    expect(allocs[0].bank_transaction_id).toBe('b1');
    expect(allocs[0].allocated_amount).toBe(1000);

    const dupResult = out.results.find((r) => r.match_type === 'duplicate')!;
    expect(dupResult.bank_transaction_id).toBe('b2');
    expect(dupResult.invoice_id).toBeNull();
    expect(out.exceptions.filter((e) => e.type === 'duplicate_bank_credit')).toHaveLength(1);
    expect(out.bankUpdates).toEqual([
      { id: 'b1', matchStatus: 'matched' },
      { id: 'b2', matchStatus: 'duplicate' },
    ]);
    expect(out.invoiceUpdates.find((u) => u.invoiceId === 'inv1')).toMatchObject({ matchStatus: 'matched', paidAmount: 1000, outstanding: 0 });
    expect(out.summary.duplicates_found).toBe(1);
  });

  it('keeps a manually dismissed duplicate parked without re-flagging it', () => {
    const dismissed: ManualDecision = { invoiceId: null, paymentId: null, bankId: 'b2', status: 'rejected', createdAt: 5 };
    const out = runReconciliation({
      settings: SETTINGS,
      invoices: [invoice({ id: 'inv1', invoice_id: 'INV-4101', reference_number: 'INV-4101', total_amount: 1000, customer_name: 'Delta Co' })],
      payments: [],
      bankTransactions: [
        bank({ id: 'b1', transaction_id: 'TXN-1', reference_number: 'INV-4101', payer_name: 'Delta Co', amount: 1000, description: 'Payment INV-4101 Delta Co' }),
        bank({ id: 'b2', transaction_id: 'TXN-2', reference_number: 'INV-4101', payer_name: 'Delta Co', amount: 1000, description: 'Payment INV-4101 Delta Co' }),
      ],
      manualDecisions: [dismissed],
    });

    expect(out.results.some((r) => r.bank_transaction_id === 'b2')).toBe(false);
    expect(out.exceptions.some((e) => e.type === 'duplicate_bank_credit')).toBe(false);
    expect(out.bankUpdates).toEqual([
      { id: 'b1', matchStatus: 'matched' },
      { id: 'b2', matchStatus: 'unmatched' },
    ]);
    expect(out.summary.duplicates_found).toBe(0);
  });
});

describe('manual decisions survive re-runs', () => {
  const base = () => ({
    settings: SETTINGS,
    invoices: [invoice({ id: 'inv1', invoice_id: 'INV-5001', reference_number: 'INV-5001', total_amount: 1000, customer_name: 'Echo Ltd' })],
    payments: [],
    bankTransactions: [
      bank({ id: 'b1', transaction_id: 'TXN-5', reference_number: 'INV-5001', amount: 1000, payer_name: 'Echo Ltd', description: 'Payment INV-5001 Echo Ltd' }),
    ],
  });

  it('auto-approves a clean exact match without manual input', () => {
    const out = runReconciliation(base());
    const r = out.results.find((x) => x.invoice_id === 'inv1')!;
    expect(r.match_type).toBe('exact');
    expect(r.status).toBe('approved');
    expect(r.is_manual).toBe(false);
  });

  it('excludes a previously rejected pair from matching', () => {
    const rejected: ManualDecision = { invoiceId: 'inv1', paymentId: null, bankId: 'b1', status: 'rejected', createdAt: 1 };
    const out = runReconciliation({ ...base(), manualDecisions: [rejected] });
    expect(out.results.filter((r) => r.invoice_id === 'inv1' && r.bank_transaction_id === 'b1')).toHaveLength(0);
    expect(out.invoiceUpdates.find((u) => u.invoiceId === 'inv1')).toMatchObject({ matchStatus: 'unmatched', paidAmount: 0, outstanding: 1000 });
    expect(out.exceptions.some((e) => e.type === 'unmatched_invoice')).toBe(true);
    expect(out.exceptions.some((e) => e.type === 'unmatched_bank_credit')).toBe(true);
  });

  it('latest manual decision wins when a pair was rejected and later approved', () => {
    const decisions: ManualDecision[] = [
      { invoiceId: 'inv1', paymentId: null, bankId: 'b1', status: 'rejected', createdAt: 1 },
      { invoiceId: 'inv1', paymentId: null, bankId: 'b1', status: 'approved', createdAt: 2 },
    ];
    const out = runReconciliation({ ...base(), manualDecisions: decisions });
    const r = out.results.find((x) => x.invoice_id === 'inv1')!;
    expect(r.match_type).toBe('exact');
    expect(r.status).toBe('approved');
    expect(r.is_manual).toBe(true);
  });

  it('carries over a flagged decision as flagged without changing the score', () => {
    const decisions: ManualDecision[] = [
      { invoiceId: 'inv1', paymentId: null, bankId: 'b1', status: 'flagged', createdAt: 3 },
    ];
    const out = runReconciliation({ ...base(), manualDecisions: decisions });
    const r = out.results.find((x) => x.invoice_id === 'inv1')!;
    expect(r.status).toBe('flagged');
    expect(r.is_manual).toBe(true);
    expect(out.invoiceUpdates.find((u) => u.invoiceId === 'inv1')?.matchStatus).toBe('review');
  });
});
