import { NextResponse } from 'next/server';
import { query, queryOne } from '@/database/connection';
import { errorMessage } from '@/lib/api';
import { getCurrentUser } from '@/lib/auth';
import type { ReconciliationRun, Settings } from '@/lib/types';

interface ResultGroupRow {
  match_type: string;
  status: string;
  count: number;
}

/**
 * Server-side dashboard aggregate so the browser no longer downloads every
 * invoice / transaction / exception row just to compute a handful of KPIs.
 */
export async function GET(request: Request) {
  try {
    const user = await getCurrentUser(request);
    if (!user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const settings = await queryOne<Settings>('SELECT * FROM settings LIMIT 1');
    const currency = settings?.currency || 'INR';

    const [invAgg, bankAgg, payAgg, excAgg, bankCreditAgg] = await Promise.all([
      queryOne<{ count: number; total: number; outstanding: number }>(
        'SELECT COUNT(*)::int AS count, COALESCE(SUM(total_amount), 0) AS total, COALESCE(SUM(outstanding), 0) AS outstanding FROM invoices',
      ),
      queryOne<{ count: number }>('SELECT COUNT(*)::int AS count FROM bank_transactions'),
      queryOne<{ count: number; total: number }>(
        "SELECT COUNT(*)::int AS count, COALESCE(SUM(CASE WHEN status <> 'failed' THEN amount ELSE 0 END), 0) AS total FROM payment_transactions",
      ),
      queryOne<{ open: number; high_priority: number; active: number }>(
        `SELECT
           COUNT(*) FILTER (WHERE status = 'open')::int AS open,
           COUNT(*) FILTER (WHERE status = 'open' AND priority = 'high')::int AS high_priority,
           COUNT(*) FILTER (WHERE status IN ('open', 'investigating', 'waiting'))::int AS active
         FROM exceptions WHERE status <> 'superseded'`,
      ),
      queryOne<{ total: number }>(
        "SELECT COALESCE(SUM(CASE WHEN status <> 'failed' THEN amount ELSE 0 END), 0) AS total FROM bank_transactions WHERE transaction_type = 'credit'",
      ),
    ]);

    const excByType = await query<{ type: string; count: number }>(
      `SELECT type, COUNT(*)::int AS count FROM exceptions
       WHERE status IN ('open', 'investigating', 'waiting')
       GROUP BY type ORDER BY count DESC`,
    );

    const latestRun = await queryOne<ReconciliationRun>(
      'SELECT * FROM reconciliation_runs ORDER BY created_at DESC, id DESC LIMIT 1',
    );
    const runs = await query<ReconciliationRun>(
      'SELECT * FROM reconciliation_runs ORDER BY created_at DESC, id DESC LIMIT 10',
    );

    let resultGroups: ResultGroupRow[] = [];
    let recentResults: Record<string, unknown>[] = [];
    if (latestRun) {
      [resultGroups, recentResults] = await Promise.all([
        query<ResultGroupRow>(
          'SELECT match_type, status, COUNT(*)::int AS count FROM reconciliation_results WHERE run_id = ? GROUP BY match_type, status',
          [latestRun.id],
        ),
        query(
          `SELECT rr.*,
            i.invoice_id, i.customer_name as inv_customer, i.total_amount as inv_amount, i.invoice_date as inv_date,
            bt.transaction_id as bank_txn_id, bt.payer_name as bank_payer, bt.amount as bank_amount,
            pt.payment_id as pay_id, pt.customer_name as pay_customer, pt.amount as pay_amount, pt.gateway as pay_gateway
          FROM reconciliation_results rr
          LEFT JOIN invoices i ON rr.invoice_id = i.id
          LEFT JOIN bank_transactions bt ON rr.bank_transaction_id = bt.id
          LEFT JOIN payment_transactions pt ON rr.payment_transaction_id = pt.id
          WHERE rr.run_id = ?
          ORDER BY rr.confidence_score DESC, rr.id
          LIMIT 10`,
          [latestRun.id],
        ),
      ]);
    }

    const byType: Record<string, number> = {};
    const byTypePending: Record<string, number> = {};
    let total = 0;
    for (const g of resultGroups) {
      byType[g.match_type] = (byType[g.match_type] || 0) + g.count;
      total += g.count;
      if (g.status === 'pending' && g.match_type !== 'unmatched' && g.match_type !== 'duplicate') {
        byTypePending[g.match_type] = (byTypePending[g.match_type] || 0) + g.count;
      }
    }
    const exact = byType.exact || 0;
    const fuzzy = byType.fuzzy || 0;
    const partial = byType.partial || 0;
    const overpayment = byType.overpayment || 0;
    const duplicate = byType.duplicate || 0;
    const unmatched = byType.unmatched || 0;
    const settled = exact + fuzzy + partial + overpayment;
    const review = Object.values(byTypePending).reduce((s, n) => s + n, 0);
    const matchRate = total > 0 ? Number(((settled / total) * 100).toFixed(1)) : 0;

    const invoiceCount = invAgg?.count ?? 0;
    const bankCount = bankAgg?.count ?? 0;

    return NextResponse.json({
      currency,
      hasData: invoiceCount > 0 || bankCount > 0,
      counts: {
        invoices: invoiceCount,
        bankTransactions: bankCount,
        payments: payAgg?.count ?? 0,
      },
      amounts: {
        invoiceTotal: Number(invAgg?.total ?? 0),
        invoiceOutstanding: Number(invAgg?.outstanding ?? 0),
        paymentTotal: Number(payAgg?.total ?? 0),
        bankCreditTotal: Number(bankCreditAgg?.total ?? 0),
      },
      exceptions: {
        open: excAgg?.open ?? 0,
        active: excAgg?.active ?? 0,
        highPriority: excAgg?.high_priority ?? 0,
        byType: excByType,
      },
      latestRun,
      runs,
      resultStats: {
        total, exact, fuzzy, partial, overpayment, duplicate, unmatched, review,
        matched: exact + fuzzy, settled, matchRate,
      },
      recentResults,
    });
  } catch (error: unknown) {
    return NextResponse.json({ error: errorMessage(error) }, { status: 500 });
  }
}
