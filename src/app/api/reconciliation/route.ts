import { NextResponse } from 'next/server';
import { bulkUpdate, insertMany, query, queryOne, transaction } from '@/database/connection';
import { runReconciliation, type ManualDecision } from '@/lib/reconciliation-engine';
import { v4 as uuidv4 } from 'uuid';
import { errorMessage } from '@/lib/api';
import { getSessionUser, requireAdmin } from '@/lib/auth';
import { logAudit } from '@/lib/audit';
import type {
  Settings, Invoice, BankTransaction, PaymentTransaction, ReconciliationRun,
} from '@/lib/types';

interface ManualDecisionRow {
  invoice_id: string | null;
  payment_transaction_id: string | null;
  bank_transaction_id: string | null;
  status: string;
  created_at: string;
}

const DEFAULT_SETTINGS: Settings = {
  id: 'default',
  date_tolerance_days: 7,
  amount_tolerance: 10,
  auto_match_threshold: 95,
  review_threshold: 70,
  currency: 'INR',
  updated_at: new Date(0).toISOString(),
};

export async function POST(request: Request) {
  try {
    const auth = await requireAdmin(request);
    if (auth instanceof NextResponse) return auth;
    const user = auth.user;

    const startTime = Date.now();

    const settingsRow = await queryOne<Settings>('SELECT * FROM settings LIMIT 1');
    const settings = settingsRow || DEFAULT_SETTINGS;

    // Load the three sources. The engine itself filters out cancelled invoices,
    // failed payments and non-credit bank rows, so all rows are loaded here.
    const invoices = await query<Invoice>("SELECT * FROM invoices ORDER BY invoice_id, id");
    const bankTxns = await query<BankTransaction>('SELECT * FROM bank_transactions ORDER BY transaction_id, id');
    const payTxns = await query<PaymentTransaction>('SELECT * FROM payment_transactions ORDER BY payment_id, id');

    // Manual decisions (approve / reject / flag) from any earlier run are applied
    // to the new run. Only one decision per (invoice, payment, bank) tuple is kept:
    // the most recent one.
    const manualRows = await query<ManualDecisionRow>(
      `SELECT invoice_id, payment_transaction_id, bank_transaction_id, status, created_at
       FROM reconciliation_results
       WHERE is_manual = TRUE
       ORDER BY created_at ASC`,
    );
    const latestDecisions = new Map<string, ManualDecision>();
    for (const row of manualRows) {
      const key = `${row.invoice_id ?? ''}|${row.payment_transaction_id ?? ''}|${row.bank_transaction_id ?? ''}`;
      const createdAt = Date.parse(row.created_at) || 0;
      const previous = latestDecisions.get(key);
      if (previous && previous.createdAt > createdAt) continue;
      latestDecisions.set(key, {
        invoiceId: row.invoice_id,
        paymentId: row.payment_transaction_id,
        bankId: row.bank_transaction_id,
        status: row.status,
        createdAt,
      });
    }

    // Pure computation first - the database is only touched once we have a result.
    const output = runReconciliation({
      invoices,
      payments: payTxns,
      bankTransactions: bankTxns,
      settings,
      manualDecisions: [...latestDecisions.values()],
    });

    const summary = output.summary;
    const runId = uuidv4();
    const now = new Date().toISOString();
    const processingTime = Date.now() - startTime;

    await transaction(async (sql) => {
      await insertMany(
        sql,
        'reconciliation_runs',
        ['id', 'run_date', 'records_processed', 'matches_found', 'review_required', 'unmatched_count', 'processing_time_ms', 'status', 'created_at'],
        [[runId, now, summary.records_processed, summary.matches_found, summary.review_required, summary.unmatched_count, processingTime, 'completed', now]],
      );

      // Non-destructive: previous runs/results are kept. Open exceptions from the
      // previous run are marked superseded, while investigating/resolved ones stay.
      await sql.execute(
        "UPDATE exceptions SET status = 'superseded', updated_at = ? WHERE status = 'open'",
        [now],
      );

      // Result rows (new run; old run rows are retained for history + manual decisions).
      await insertMany(
        sql,
        'reconciliation_results',
        [
          'id', 'run_id', 'invoice_id', 'bank_transaction_id', 'payment_transaction_id', 'match_type',
          'confidence_score', 'reference_similarity', 'amount_similarity', 'customer_similarity',
          'date_similarity', 'description_similarity', 'status', 'ai_explanation', 'allocated_amount', 'is_manual',
        ],
        output.results.map((r) => [
          uuidv4(), runId, r.invoice_id, r.bank_transaction_id, r.payment_transaction_id, r.match_type,
          r.confidence_score, r.reference_similarity, r.amount_similarity, r.customer_similarity,
          r.date_similarity, r.description_similarity, r.status, r.ai_explanation, r.allocated_amount, r.is_manual,
        ]),
      );

      // Exceptions for this run.
      await insertMany(
        sql,
        'exceptions',
        ['id', 'type', 'priority', 'status', 'owner', 'amount', 'invoice_id', 'payment_id', 'bank_transaction_id', 'description', 'run_id'],
        output.exceptions.map((e) => [
          uuidv4(), e.type, e.priority, 'open', '', e.amount, e.invoice_id, e.payment_id, e.bank_transaction_id, e.description, runId,
        ]),
      );

      // Apply the recomputed state to the source tables.
      await bulkUpdate(
        sql,
        'invoices',
        ['match_status', 'paid_amount', 'outstanding'],
        'id',
        output.invoiceUpdates.map((u) => [u.matchStatus, u.paidAmount, u.outstanding, u.invoiceId]),
        { paid_amount: 'double precision', outstanding: 'double precision' },
      );
      await bulkUpdate(
        sql,
        'payment_transactions',
        ['match_status'],
        'id',
        output.paymentUpdates.map((u) => [u.matchStatus, u.id]),
      );
      await bulkUpdate(
        sql,
        'bank_transactions',
        ['match_status'],
        'id',
        output.bankUpdates.map((u) => [u.matchStatus, u.id]),
      );
    });

    await logAudit({
      userId: user.id,
      userName: user.email,
      action: 'RECONCILE_RUN',
      recordType: 'reconciliation',
      recordId: runId,
      newValue:
        `processed=${summary.records_processed} receipts=${summary.receipts_created} linked=${summary.receipts_linked} ` +
        `allocations=${summary.allocations_count} approved=${summary.matches_found} review=${summary.review_required} ` +
        `unmatched=${summary.unmatched_count} exceptions=${summary.exceptions_created} duplicates=${summary.duplicates_found}`,
    });

    return NextResponse.json({
      success: true,
      run_id: runId,
      summary: {
        records_processed: summary.records_processed,
        matches_found: summary.matches_found,
        review_required: summary.review_required,
        unmatched: summary.unmatched_count,
        total_results: summary.total_results,
        exceptions_created: summary.exceptions_created,
        processing_time_ms: processingTime,
        receipts_created: summary.receipts_created,
        receipts_linked: summary.receipts_linked,
        allocations_count: summary.allocations_count,
        invoices_matched: summary.invoices_matched,
        invoices_review: summary.invoices_review,
        invoices_partial: summary.invoices_partial,
        invoices_unmatched: summary.invoices_unmatched,
        duplicates_found: summary.duplicates_found,
      },
    });
  } catch (error: unknown) {
    console.error('Reconciliation error:', error);
    return NextResponse.json({ error: errorMessage(error) }, { status: 500 });
  }
}

export async function GET(request: Request) {
  try {
    const user = getSessionUser(request);
    if (!user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const { searchParams } = new URL(request.url);
    const runId = searchParams.get('run_id');
    const status = searchParams.get('status') || '';
    const matchType = searchParams.get('match_type') || '';
    const page = Math.max(1, parseInt(searchParams.get('page') || '1'));
    const limit = Math.min(200, Math.max(1, parseInt(searchParams.get('limit') || '50')));
    const offset = (page - 1) * limit;

    if (runId) {
      const results = await query(
        `SELECT rr.*,
          i.invoice_id, i.customer_name as inv_customer, i.total_amount as inv_amount, i.invoice_date as inv_date, i.reference_number as inv_ref,
          bt.transaction_id as bank_txn_id, bt.payer_name as bank_payer, bt.amount as bank_amount, bt.transaction_date as bank_date, bt.reference_number as bank_ref,
          pt.payment_id as pay_id, pt.customer_name as pay_customer, pt.amount as pay_amount, pt.payment_date as pay_date, pt.reference_number as pay_ref, pt.gateway as pay_gateway
        FROM reconciliation_results rr
        LEFT JOIN invoices i ON rr.invoice_id = i.id
        LEFT JOIN bank_transactions bt ON rr.bank_transaction_id = bt.id
        LEFT JOIN payment_transactions pt ON rr.payment_transaction_id = pt.id
        WHERE rr.run_id = ?
        ORDER BY rr.confidence_score DESC, rr.id`,
        [runId],
      );
      return NextResponse.json({ results });
    }

    // Latest run (by creation time, then id for deterministic ties)
    const latestRun = await queryOne<ReconciliationRun>(
      'SELECT * FROM reconciliation_runs ORDER BY created_at DESC, id DESC LIMIT 1',
    );

    let where = 'WHERE 1=1';
    const params: (string | number)[] = [];
    if (latestRun) {
      where += ' AND rr.run_id = ?';
      params.push(latestRun.id);
    }
    if (status) {
      where += ' AND rr.status = ?';
      params.push(status);
    }
    if (matchType) {
      where += ' AND rr.match_type = ?';
      params.push(matchType);
    }

    const total = await queryOne<{ count: number }>(`SELECT COUNT(*) as count FROM reconciliation_results rr ${where}`, params);
    const results = await query(
      `SELECT rr.*,
        i.invoice_id, i.customer_name as inv_customer, i.total_amount as inv_amount, i.invoice_date as inv_date, i.reference_number as inv_ref,
        bt.transaction_id as bank_txn_id, bt.payer_name as bank_payer, bt.amount as bank_amount, bt.transaction_date as bank_date, bt.reference_number as bank_ref,
        pt.payment_id as pay_id, pt.customer_name as pay_customer, pt.amount as pay_amount, pt.payment_date as pay_date, pt.reference_number as pay_ref, pt.gateway as pay_gateway
      FROM reconciliation_results rr
      LEFT JOIN invoices i ON rr.invoice_id = i.id
      LEFT JOIN bank_transactions bt ON rr.bank_transaction_id = bt.id
      LEFT JOIN payment_transactions pt ON rr.payment_transaction_id = pt.id
      ${where}
      ORDER BY rr.confidence_score DESC, rr.id
      LIMIT ? OFFSET ?`,
      [...params, limit, offset],
    );

    const runs = await query(
      'SELECT * FROM reconciliation_runs ORDER BY created_at DESC, id DESC LIMIT 10',
    );

    return NextResponse.json({ results, total: total?.count ?? 0, runs, latestRun, page, limit });
  } catch (error: unknown) {
    return NextResponse.json({ error: errorMessage(error) }, { status: 500 });
  }
}

export const maxDuration = 60;
