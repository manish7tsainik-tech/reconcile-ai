import { NextResponse } from 'next/server';
import { bulkUpdate, execute, insertMany, queryOne, transaction, type SqlExecutor } from '@/database/connection';
import type {
  Invoice, ReconciliationResult, ReconciliationRun, Settings, BankTransaction, PaymentTransaction,
} from '@/lib/types';
import { requireAdmin } from '@/lib/auth';
import { errorMessage } from '@/lib/api';
import { logAudit } from '@/lib/audit';
import { v4 as uuidv4 } from 'uuid';

export type DecisionOutcome =
  | { ok: true; status: string; oldStatus: string }
  | { ok: false; code: 'invalid' | 'not_found'; error: string };

function round2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

export function statusForAction(action: string): string | null {
  if (action === 'approve') return 'approved';
  if (action === 'reject') return 'rejected';
  if (action === 'flag') return 'flagged';
  return null;
}

export function auditActionFor(action: string): string {
  return action === 'approve' ? 'APPROVE_MATCH' : action === 'reject' ? 'REJECT_MATCH' : 'FLAG_MATCH';
}

/** Combine two allocation outcomes for the same transaction (bulk receipts). */
function mergeTxnStatus(prev: string | undefined, next: string): string {
  if (!prev) return next;
  if (prev === 'duplicate' || next === 'duplicate') return 'duplicate';
  if (prev === 'review' || next === 'review') return 'review';
  if (prev === 'matched' && next === 'matched') return 'matched';
  if (prev === 'unmatched' && next === 'unmatched') return 'unmatched';
  return 'review';
}

/**
 * Recompute the current-state tables (invoices, payments, bank transactions) from the
 * latest run's results so a rejection frees the invoice/receipt for the next run.
 * Must be called inside the same transaction that changed the result row(s).
 */
async function recomputeCurrentState(sql: SqlExecutor): Promise<void> {
  const latestRun = await sql.queryOne<ReconciliationRun>(
    'SELECT * FROM reconciliation_runs ORDER BY created_at DESC, id DESC LIMIT 1',
  );
  if (!latestRun) return;

  const runResults = await sql.query<ReconciliationResult>(
    'SELECT * FROM reconciliation_results WHERE run_id = ?',
    [latestRun.id],
  );
  if (runResults.length === 0) return;

  const settings = await sql.queryOne<Settings>('SELECT * FROM settings LIMIT 1');
  const amountTolerance = Number(settings?.amount_tolerance ?? 10);

  /* ---------- invoices ---------- */

  const invoiceIds = [...new Set(runResults.map((r) => r.invoice_id).filter((v): v is string => !!v))];
  const invoices = invoiceIds.length
    ? await sql.query<Invoice>('SELECT * FROM invoices WHERE id IN (SELECT UNNEST(?::text[]))', [invoiceIds])
    : [];
  const invoiceById = new Map(invoices.map((i) => [i.id, i]));

  // Fallback amounts for results created by older runs (allocated_amount = 0).
  const paymentIds = [...new Set(runResults.map((r) => r.payment_transaction_id).filter((v): v is string => !!v))];
  const bankIds = [...new Set(runResults.map((r) => r.bank_transaction_id).filter((v): v is string => !!v))];
  const paymentAmountById = new Map<string, number>();
  const bankAmountById = new Map<string, number>();
  if (paymentIds.length) {
    const pays = await sql.query<Pick<PaymentTransaction, 'id' | 'amount'>>(
      'SELECT id, amount FROM payment_transactions WHERE id IN (SELECT UNNEST(?::text[]))',
      [paymentIds],
    );
    for (const p of pays) paymentAmountById.set(p.id, Number(p.amount) || 0);
  }
  if (bankIds.length) {
    const banks = await sql.query<Pick<BankTransaction, 'id' | 'amount'>>(
      'SELECT id, amount FROM bank_transactions WHERE id IN (SELECT UNNEST(?::text[]))',
      [bankIds],
    );
    for (const b of banks) bankAmountById.set(b.id, Number(b.amount) || 0);
  }

  const allocatedAmountOf = (r: ReconciliationResult): number => {
    const stored = Number(r.allocated_amount) || 0;
    if (stored > 0) return stored;
    if (r.payment_transaction_id) return paymentAmountById.get(r.payment_transaction_id) ?? 0;
    if (r.bank_transaction_id) return bankAmountById.get(r.bank_transaction_id) ?? 0;
    return 0;
  };

  const allocsByInvoice = new Map<string, ReconciliationResult[]>();
  for (const r of runResults) {
    if (!r.invoice_id) continue;
    if (r.match_type === 'duplicate') continue;
    const allocs = allocsByInvoice.get(r.invoice_id) ?? [];
    allocs.push(r);
    allocsByInvoice.set(r.invoice_id, allocs);
  }

  const invoiceRows: unknown[][] = [];
  for (const id of invoiceIds) {
    const inv = invoiceById.get(id);
    if (!inv) continue;
    const total = Number(inv.total_amount) || 0;
    const all = allocsByInvoice.get(id) ?? [];
    const allocationRows = all.filter((r) => !!r.payment_transaction_id || !!r.bank_transaction_id);
    if (allocationRows.length === 0) {
      invoiceRows.push(['unmatched', 0, round2(total), id]);
      continue;
    }
    const active = allocationRows.filter((r) => r.status !== 'rejected');
    const paid = Math.min(total, round2(active.reduce((sum, r) => sum + allocatedAmountOf(r), 0)));
    const outstanding = Math.max(0, round2(total - paid));
    const tol = Math.max(amountTolerance, total * 0.01);
    let status: string;
    if (active.length === 0 || paid <= 0) status = 'unmatched';
    else if (outstanding <= tol) status = active.some((r) => r.status !== 'approved') ? 'review' : 'matched';
    else status = 'partial';
    invoiceRows.push([status, paid, outstanding, id]);
  }
  await bulkUpdate(
    sql,
    'invoices',
    ['match_status', 'paid_amount', 'outstanding'],
    'id',
    invoiceRows,
    { paid_amount: 'double precision', outstanding: 'double precision' },
  );

  /* ---------- gateway payments & bank transactions ---------- */

  const paymentStatus = new Map<string, string>();
  const bankStatus = new Map<string, string>();
  for (const r of runResults) {
    const isAllocation =
      !!r.invoice_id &&
      r.match_type !== 'duplicate' &&
      (!!r.payment_transaction_id || !!r.bank_transaction_id);

    let target: string;
    if (r.match_type === 'duplicate') target = 'duplicate';
    else if (!isAllocation) target = 'unmatched';
    else if (r.status === 'rejected') target = 'unmatched';
    else if (r.status === 'approved') target = 'matched';
    else target = 'review';

    if (r.payment_transaction_id) {
      paymentStatus.set(r.payment_transaction_id, mergeTxnStatus(paymentStatus.get(r.payment_transaction_id), target));
    }
    if (r.bank_transaction_id) {
      bankStatus.set(r.bank_transaction_id, mergeTxnStatus(bankStatus.get(r.bank_transaction_id), target));
    }
  }
  await bulkUpdate(
    sql,
    'payment_transactions',
    ['match_status'],
    'id',
    [...paymentStatus.entries()].map(([id, status]) => [status, id]),
  );
  await bulkUpdate(
    sql,
    'bank_transactions',
    ['match_status'],
    'id',
    [...bankStatus.entries()].map(([id, status]) => [status, id]),
  );
}

/**
 * Apply a manual approve/reject/flag to one reconciliation result.
 */
export async function applyReconciliationDecision(resultId: string, action: string): Promise<DecisionOutcome> {
  const newStatus = statusForAction(action);
  if (!newStatus) {
    return { ok: false, code: 'invalid', error: 'Invalid action. Use approve, reject or flag.' };
  }

  const existing = await queryOne<ReconciliationResult>('SELECT * FROM reconciliation_results WHERE id = ?', [resultId]);
  if (!existing) {
    return { ok: false, code: 'not_found', error: 'Result not found' };
  }

  await transaction(async (sql) => {
    await sql.execute('UPDATE reconciliation_results SET status = ?, is_manual = TRUE WHERE id = ?', [newStatus, resultId]);
    await recomputeCurrentState(sql);
  });

  return { ok: true, status: newStatus, oldStatus: existing.status };
}

export interface BulkDecisionOutcome {
  ok: boolean;
  status?: string;
  updated: { id: string; oldStatus: string }[];
  missing: string[];
  error?: string;
  code?: number;
}

/**
 * Apply the same manual decision to many results in one transaction, then recompute
 * current-state tables once.
 */
export async function applyBulkReconciliationDecision(resultIds: string[], action: string): Promise<BulkDecisionOutcome> {
  const newStatus = statusForAction(action);
  if (!newStatus) {
    return { ok: false, updated: [], missing: [], error: 'Invalid action. Use approve, reject or flag.', code: 400 };
  }
  const ids = [...new Set(resultIds.filter((id) => typeof id === 'string' && id.length > 0))];
  if (ids.length === 0) {
    return { ok: false, updated: [], missing: [], error: 'No result ids were provided.', code: 400 };
  }
  if (ids.length > 1000) {
    return { ok: false, updated: [], missing: [], error: 'Too many results selected (maximum 1000).', code: 400 };
  }

  const existing = await transaction(async (sql) => {
    const rows = await sql.query<Pick<ReconciliationResult, 'id' | 'status'>>(
      'SELECT id, status FROM reconciliation_results WHERE id IN (SELECT UNNEST(?::text[]))',
      [ids],
    );
    if (rows.length === 0) return rows;
    await sql.execute(
      'UPDATE reconciliation_results SET status = ?, is_manual = TRUE WHERE id IN (SELECT UNNEST(?::text[]))',
      [newStatus, rows.map((r) => r.id)],
    );
    await recomputeCurrentState(sql);
    return rows;
  });

  const found = new Set(existing.map((r) => r.id));
  const missing = ids.filter((id) => !found.has(id));
  if (existing.length === 0) {
    return { ok: false, updated: [], missing, error: 'None of the selected results were found.', code: 404 };
  }
  return { ok: true, status: newStatus, updated: existing.map((r) => ({ id: r.id, oldStatus: r.status })), missing };
}

/** Shared handler for POST /api/reconciliation/action and /approve. */
export async function handleReconciliationAction(request: Request): Promise<NextResponse> {
  try {
    const auth = await requireAdmin(request);
    if (auth instanceof NextResponse) return auth;
    const user = auth.user;

    const body = (await request.json()) as {
      result_id?: string;
      result_ids?: string[];
      action?: string;
    };
    const { action } = body;

    // Bulk mode: { result_ids: string[], action }
    if (Array.isArray(body.result_ids)) {
      if (!action) {
        return NextResponse.json({ error: 'Missing action' }, { status: 400 });
      }
      const outcome = await applyBulkReconciliationDecision(body.result_ids, action);
      if (!outcome.ok) {
        return NextResponse.json({ error: outcome.error, missing: outcome.missing }, { status: outcome.code || 400 });
      }
      const auditAction = `BULK_${auditActionFor(action)}`;
      if (outcome.updated.length > 0) {
        await insertMany(
          { execute },
          'audit_logs',
          ['id', 'user_id', 'user_name', 'action', 'record_type', 'record_id', 'old_value', 'new_value'],
          outcome.updated.map((u) => [
            uuidv4(), user.id, user.email, auditAction, 'reconciliation_result', u.id, u.oldStatus, outcome.status,
          ]),
        );
      }
      return NextResponse.json({
        success: true,
        status: outcome.status,
        updated: outcome.updated.length,
        missing: outcome.missing,
      });
    }

    const { result_id } = body;
    if (!result_id || !action) {
      return NextResponse.json({ error: 'Missing result_id or action' }, { status: 400 });
    }

    const outcome = await applyReconciliationDecision(result_id, action);
    if (!outcome.ok) {
      return NextResponse.json({ error: outcome.error }, { status: outcome.code === 'invalid' ? 400 : 404 });
    }

    await logAudit({
      userId: user.id,
      userName: user.email,
      action: auditActionFor(action),
      recordType: 'reconciliation_result',
      recordId: result_id,
      oldValue: outcome.oldStatus,
      newValue: outcome.status,
    });

    return NextResponse.json({ success: true, status: outcome.status });
  } catch (error: unknown) {
    return NextResponse.json({ error: errorMessage(error) }, { status: 500 });
  }
}
