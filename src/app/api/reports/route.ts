import { NextResponse } from 'next/server';
import { query, queryOne } from '@/database/connection';
import { errorMessage } from '@/lib/api';
import { getCurrentUser } from '@/lib/auth';
import { formatCurrency } from '@/lib/format';
import type { ReconciliationRun, Settings } from '@/lib/types';

interface ReportColumn { key: string; label: string }
interface ReportTable { key: string; title: string; columns: ReportColumn[]; rows: Record<string, unknown>[] }
interface ReportSummaryItem { label: string; value: string | number }
interface ReportResult {
  type: string;
  label: string;
  generated_at: string;
  currency: string;
  summary: ReportSummaryItem[];
  tables: ReportTable[];
}

const REPORT_LABELS: Record<string, string> = {
  reconciliation_summary: 'Reconciliation Summary',
  outstanding_invoices: 'Outstanding Invoices',
  unmatched_transactions: 'Unmatched Transactions',
  exception_report: 'Exception Report',
  payment_report: 'Payment Report',
};

const REPORT_TYPES = Object.keys(REPORT_LABELS);

function escapeCsv(value: unknown): string {
  if (value === null || value === undefined) return '';
  const s = typeof value === 'object' ? JSON.stringify(value) : String(value);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function tableToCsv(table: ReportTable): string {
  const lines = [table.columns.map((c) => escapeCsv(c.label)).join(',')];
  for (const row of table.rows) {
    lines.push(table.columns.map((c) => escapeCsv(row[c.key])).join(','));
  }
  // BOM so Excel opens UTF-8 (currency symbols, names) correctly.
  return '\uFEFF' + lines.join('\r\n');
}

async function buildReport(type: string, currency: string, options: { includeSuperseded?: boolean }): Promise<ReportResult> {
  const generated_at = new Date().toISOString();
  const money = (n: number) => formatCurrency(n, currency);
  const base = { type, label: REPORT_LABELS[type], generated_at, currency };

  switch (type) {
    case 'reconciliation_summary': {
      const runs = await query<ReconciliationRun>('SELECT * FROM reconciliation_runs ORDER BY created_at DESC, id DESC LIMIT 10');
      const latestRun = runs[0] || null;
      const runCount = await queryOne<{ count: number }>('SELECT COUNT(*)::int AS count FROM reconciliation_runs');
      const matchStats = latestRun
        ? await query<{ match_type: string; status: string; count: number; avg_confidence: number }>(
          `SELECT match_type, status, COUNT(*)::int AS count, ROUND(AVG(confidence_score)::numeric, 1)::float AS avg_confidence
           FROM reconciliation_results WHERE run_id = ? GROUP BY match_type, status ORDER BY match_type, status`,
          [latestRun.id],
        )
        : [];
      return {
        ...base,
        summary: [
          { label: 'Runs recorded', value: runCount?.count ?? 0 },
          { label: 'Latest run', value: latestRun ? new Date(latestRun.created_at).toLocaleString() : 'No runs yet' },
          { label: 'Records processed', value: latestRun?.records_processed ?? 0 },
          { label: 'Matched', value: latestRun?.matches_found ?? 0 },
          { label: 'Review required', value: latestRun?.review_required ?? 0 },
          { label: 'Unmatched (invoices + receipts)', value: latestRun?.unmatched_count ?? 0 },
        ],
        tables: [
          {
            key: 'runs',
            title: 'Reconciliation runs (latest 10)',
            columns: [
              { key: 'run_date', label: 'Run Date' },
              { key: 'records_processed', label: 'Records Processed' },
              { key: 'matches_found', label: 'Matched' },
              { key: 'review_required', label: 'Review Required' },
              { key: 'unmatched_count', label: 'Unmatched' },
              { key: 'processing_time_ms', label: 'Processing Time (ms)' },
              { key: 'status', label: 'Status' },
            ],
            rows: runs as unknown as Record<string, unknown>[],
          },
          {
            key: 'match_breakdown',
            title: 'Latest run — match breakdown',
            columns: [
              { key: 'match_type', label: 'Match Type' },
              { key: 'status', label: 'Status' },
              { key: 'count', label: 'Count' },
              { key: 'avg_confidence', label: 'Avg Confidence' },
            ],
            rows: matchStats as unknown as Record<string, unknown>[],
          },
        ],
      };
    }
    case 'outstanding_invoices': {
      const invoices = await query<Record<string, unknown>>(
        `SELECT invoice_id, customer_name, invoice_date, due_date, total_amount, paid_amount, outstanding,
                currency, status, match_status, reference_number
         FROM invoices WHERE outstanding > 0.005 ORDER BY outstanding DESC, invoice_id`,
      );
      const byCustomer = await query<Record<string, unknown>>(
        `SELECT customer_name, COUNT(*)::int AS invoice_count, ROUND(SUM(outstanding)::numeric, 2)::float AS total_outstanding
         FROM invoices WHERE outstanding > 0.005
         GROUP BY customer_name ORDER BY total_outstanding DESC`,
      );
      const totalOutstanding = invoices.reduce((s, i) => s + Number(i.outstanding || 0), 0);
      return {
        ...base,
        summary: [
          { label: 'Outstanding invoices', value: invoices.length },
          { label: 'Total outstanding', value: money(totalOutstanding) },
          { label: 'Customers with balance', value: byCustomer.length },
        ],
        tables: [
          {
            key: 'invoices',
            title: 'Outstanding invoices',
            columns: [
              { key: 'invoice_id', label: 'Invoice' },
              { key: 'customer_name', label: 'Customer' },
              { key: 'invoice_date', label: 'Invoice Date' },
              { key: 'due_date', label: 'Due Date' },
              { key: 'total_amount', label: 'Total' },
              { key: 'paid_amount', label: 'Paid' },
              { key: 'outstanding', label: 'Outstanding' },
              { key: 'currency', label: 'Currency' },
              { key: 'match_status', label: 'Match Status' },
              { key: 'status', label: 'Status' },
              { key: 'reference_number', label: 'Reference' },
            ],
            rows: invoices,
          },
          {
            key: 'by_customer',
            title: 'Outstanding by customer',
            columns: [
              { key: 'customer_name', label: 'Customer' },
              { key: 'invoice_count', label: 'Invoices' },
              { key: 'total_outstanding', label: 'Total Outstanding' },
            ],
            rows: byCustomer,
          },
        ],
      };
    }
    case 'unmatched_transactions': {
      const unmatchedInvoices = await query<Record<string, unknown>>(
        `SELECT invoice_id, customer_name, invoice_date, due_date, total_amount, outstanding, currency, match_status
         FROM invoices WHERE match_status = 'unmatched' ORDER BY invoice_id`,
      );
      const unmatchedBank = await query<Record<string, unknown>>(
        `SELECT transaction_id, transaction_date, description, payer_name, reference_number, amount, currency, transaction_type, match_status
         FROM bank_transactions WHERE match_status = 'unmatched' ORDER BY transaction_date, transaction_id`,
      );
      const unmatchedPayments = await query<Record<string, unknown>>(
        `SELECT payment_id, order_id, transaction_id, customer_name, payment_date, gateway, payment_method, reference_number, amount, currency, status, match_status
         FROM payment_transactions WHERE match_status = 'unmatched' ORDER BY payment_date, payment_id`,
      );
      const sum = (rows: Record<string, unknown>[], field: string) => rows.reduce((s, r) => s + Number(r[field] || 0), 0);
      return {
        ...base,
        summary: [
          { label: 'Unmatched invoices', value: `${unmatchedInvoices.length} · ${money(sum(unmatchedInvoices, 'outstanding'))}` },
          { label: 'Unmatched bank credits', value: `${unmatchedBank.length} · ${money(sum(unmatchedBank, 'amount'))}` },
          { label: 'Unmatched gateway payments', value: `${unmatchedPayments.length} · ${money(sum(unmatchedPayments, 'amount'))}` },
        ],
        tables: [
          {
            key: 'unmatched_invoices',
            title: 'Unmatched invoices',
            columns: [
              { key: 'invoice_id', label: 'Invoice' },
              { key: 'customer_name', label: 'Customer' },
              { key: 'invoice_date', label: 'Invoice Date' },
              { key: 'due_date', label: 'Due Date' },
              { key: 'total_amount', label: 'Total' },
              { key: 'outstanding', label: 'Outstanding' },
              { key: 'currency', label: 'Currency' },
              { key: 'match_status', label: 'Match Status' },
            ],
            rows: unmatchedInvoices,
          },
          {
            key: 'unmatched_bank',
            title: 'Unmatched bank transactions',
            columns: [
              { key: 'transaction_id', label: 'Transaction ID' },
              { key: 'transaction_date', label: 'Date' },
              { key: 'description', label: 'Description' },
              { key: 'payer_name', label: 'Payer' },
              { key: 'reference_number', label: 'Reference' },
              { key: 'amount', label: 'Amount' },
              { key: 'currency', label: 'Currency' },
              { key: 'transaction_type', label: 'Type' },
              { key: 'match_status', label: 'Match Status' },
            ],
            rows: unmatchedBank,
          },
          {
            key: 'unmatched_payments',
            title: 'Unmatched gateway payments',
            columns: [
              { key: 'payment_id', label: 'Payment ID' },
              { key: 'order_id', label: 'Order ID' },
              { key: 'transaction_id', label: 'Transaction ID' },
              { key: 'customer_name', label: 'Customer' },
              { key: 'payment_date', label: 'Date' },
              { key: 'gateway', label: 'Gateway' },
              { key: 'payment_method', label: 'Method' },
              { key: 'reference_number', label: 'Reference' },
              { key: 'amount', label: 'Amount' },
              { key: 'currency', label: 'Currency' },
              { key: 'status', label: 'Payment Status' },
              { key: 'match_status', label: 'Match Status' },
            ],
            rows: unmatchedPayments,
          },
        ],
      };
    }
    case 'exception_report': {
      const where = options.includeSuperseded ? '' : "WHERE status <> 'superseded'";
      const exceptions = await query<Record<string, unknown>>(
        `SELECT type, priority, status, owner, amount, invoice_id, payment_id, bank_transaction_id, description, created_at, updated_at, run_id
         FROM exceptions ${where}
         ORDER BY CASE priority WHEN 'high' THEN 0 WHEN 'medium' THEN 1 ELSE 2 END, created_at DESC`,
      );
      const byType = await query<Record<string, unknown>>(
        `SELECT type, COUNT(*)::int AS count, ROUND(COALESCE(SUM(amount), 0)::numeric, 2)::float AS total_amount
         FROM exceptions ${where} GROUP BY type ORDER BY count DESC`,
      );
      const byStatus = await query<Record<string, unknown>>(
        `SELECT status, COUNT(*)::int AS count FROM exceptions ${where} GROUP BY status ORDER BY count DESC`,
      );
      const countStatus = (s: string) => byStatus.find((r) => r.status === s)?.count ?? 0;
      return {
        ...base,
        summary: [
          { label: 'Exceptions listed', value: exceptions.length },
          { label: 'Open', value: countStatus('open') as number },
          { label: 'Investigating / waiting', value: (countStatus('investigating') as number) + (countStatus('waiting') as number) },
          { label: 'Resolved / rejected', value: (countStatus('resolved') as number) + (countStatus('rejected') as number) },
          { label: 'High priority', value: exceptions.filter((e) => e.priority === 'high').length },
        ],
        tables: [
          {
            key: 'exceptions',
            title: options.includeSuperseded ? 'Exceptions (including superseded)' : 'Active exceptions',
            columns: [
              { key: 'type', label: 'Type' },
              { key: 'priority', label: 'Priority' },
              { key: 'status', label: 'Status' },
              { key: 'owner', label: 'Owner' },
              { key: 'amount', label: 'Amount' },
              { key: 'invoice_id', label: 'Invoice' },
              { key: 'payment_id', label: 'Payment' },
              { key: 'bank_transaction_id', label: 'Bank Txn' },
              { key: 'description', label: 'Description' },
              { key: 'created_at', label: 'Created' },
            ],
            rows: exceptions,
          },
          {
            key: 'by_type',
            title: 'Exceptions by type',
            columns: [
              { key: 'type', label: 'Type' },
              { key: 'count', label: 'Count' },
              { key: 'total_amount', label: 'Total Amount' },
            ],
            rows: byType,
          },
        ],
      };
    }
    case 'payment_report': {
      const payments = await query<Record<string, unknown>>(
        `SELECT payment_id, order_id, transaction_id, customer_name, payment_date, gateway, payment_method, reference_number,
                amount, currency, status, match_status
         FROM payment_transactions ORDER BY payment_date DESC, payment_id`,
      );
      const byGateway = await query<Record<string, unknown>>(
        'SELECT gateway, COUNT(*)::int AS count, ROUND(SUM(amount)::numeric, 2)::float AS total FROM payment_transactions GROUP BY gateway ORDER BY total DESC',
      );
      const byMethod = await query<Record<string, unknown>>(
        'SELECT payment_method, COUNT(*)::int AS count, ROUND(SUM(amount)::numeric, 2)::float AS total FROM payment_transactions GROUP BY payment_method ORDER BY total DESC',
      );
      const totalAmount = payments.reduce((s, p) => s + Number(p.amount || 0), 0);
      return {
        ...base,
        summary: [
          { label: 'Payments', value: payments.length },
          { label: 'Total amount', value: money(totalAmount) },
          { label: 'Gateways', value: byGateway.length },
          { label: 'Payment methods', value: byMethod.length },
        ],
        tables: [
          {
            key: 'payments',
            title: 'Gateway payments',
            columns: [
              { key: 'payment_id', label: 'Payment ID' },
              { key: 'order_id', label: 'Order ID' },
              { key: 'transaction_id', label: 'Transaction ID' },
              { key: 'customer_name', label: 'Customer' },
              { key: 'payment_date', label: 'Date' },
              { key: 'gateway', label: 'Gateway' },
              { key: 'payment_method', label: 'Method' },
              { key: 'reference_number', label: 'Reference' },
              { key: 'amount', label: 'Amount' },
              { key: 'currency', label: 'Currency' },
              { key: 'status', label: 'Status' },
              { key: 'match_status', label: 'Match Status' },
            ],
            rows: payments,
          },
          {
            key: 'by_gateway',
            title: 'Totals by gateway',
            columns: [
              { key: 'gateway', label: 'Gateway' },
              { key: 'count', label: 'Payments' },
              { key: 'total', label: 'Total Amount' },
            ],
            rows: byGateway,
          },
          {
            key: 'by_method',
            title: 'Totals by payment method',
            columns: [
              { key: 'payment_method', label: 'Payment Method' },
              { key: 'count', label: 'Payments' },
              { key: 'total', label: 'Total Amount' },
            ],
            rows: byMethod,
          },
        ],
      };
    }
    default:
      throw new Error('UNKNOWN_REPORT');
  }
}

export async function POST(request: Request) {
  try {
    const user = await getCurrentUser(request);
    if (!user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const body = (await request.json().catch(() => ({}))) as {
      type?: string;
      format?: string;
      table?: string;
      include_superseded?: boolean;
    };
    const type = body.type || '';
    if (!REPORT_TYPES.includes(type)) {
      return NextResponse.json({ error: `Unknown report type. Use one of: ${REPORT_TYPES.join(', ')}` }, { status: 400 });
    }
    const format = (body.format || 'json').toLowerCase();
    if (!['json', 'csv'].includes(format)) {
      return NextResponse.json({ error: 'Unsupported format. Use json or csv.' }, { status: 400 });
    }

    const settings = await queryOne<Settings>('SELECT * FROM settings LIMIT 1');
    const currency = settings?.currency || 'INR';
    const report = await buildReport(type, currency, { includeSuperseded: body.include_superseded === true });

    if (format === 'csv') {
      const table = body.table ? report.tables.find((t) => t.key === body.table) : report.tables[0];
      if (!table) {
        return NextResponse.json(
          { error: `Unknown table for this report. Use one of: ${report.tables.map((t) => t.key).join(', ')}` },
          { status: 400 },
        );
      }
      const csv = tableToCsv(table);
      const filename = `${type}-${table.key}-${new Date().toISOString().slice(0, 10)}.csv`;
      return new NextResponse(csv, {
        status: 200,
        headers: {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': `attachment; filename="${filename}"`,
          'Cache-Control': 'no-store',
        },
      });
    }

    return NextResponse.json(report);
  } catch (error: unknown) {
    if (error instanceof Error && error.message === 'UNKNOWN_REPORT') {
      return NextResponse.json({ error: 'Unknown report type' }, { status: 400 });
    }
    return NextResponse.json({ error: errorMessage(error) }, { status: 500 });
  }
}
