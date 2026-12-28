import { NextResponse } from 'next/server';
import { insertMany, transaction } from '@/database/connection';
import { generateDemoData } from '@/lib/demo-data';
import { v4 as uuidv4 } from 'uuid';
import { errorMessage } from '@/lib/api';
import { requireAdmin } from '@/lib/auth';

const DEMO_TABLES = [
  'reconciliation_results',
  'reconciliation_runs',
  'exceptions',
  'ai_insights',
  'invoices',
  'bank_transactions',
  'payment_transactions',
];

export async function POST(request: Request) {
  try {
    const auth = await requireAdmin(request);
    if (auth instanceof NextResponse) return auth;
    const user = auth.user;

    const { invoices, bankTransactions, paymentTransactions } = generateDemoData();

    // Replace existing data atomically: everything runs in one transaction so a
    // failure leaves the previous data untouched.
    await transaction(async (sql) => {
      for (const table of DEMO_TABLES) {
        await sql.execute(`DELETE FROM ${table}`);
      }

      await insertMany(
        sql,
        'invoices',
        ['id', 'invoice_id', 'customer_name', 'invoice_date', 'due_date', 'invoice_amount', 'tax', 'total_amount', 'currency', 'reference_number', 'status', 'match_status', 'paid_amount', 'outstanding', 'created_at', 'updated_at'],
        invoices.map((inv) => [
          inv.id, inv.invoice_id, inv.customer_name, inv.invoice_date, inv.due_date, inv.invoice_amount, inv.tax, inv.total_amount, inv.currency, inv.reference_number ?? '', inv.status, inv.match_status, inv.paid_amount, inv.outstanding, inv.created_at, inv.updated_at,
        ])
      );

      await insertMany(
        sql,
        'bank_transactions',
        ['id', 'transaction_id', 'transaction_date', 'description', 'reference_number', 'payer_name', 'amount', 'currency', 'transaction_type', 'bank_account', 'status', 'match_status', 'created_at'],
        bankTransactions.map((txn) => [
          txn.id, txn.transaction_id, txn.transaction_date, txn.description, txn.reference_number ?? '', txn.payer_name ?? '', txn.amount, txn.currency, txn.transaction_type, txn.bank_account, txn.status, txn.match_status, txn.created_at,
        ])
      );

      await insertMany(
        sql,
        'payment_transactions',
        ['id', 'payment_id', 'order_id', 'transaction_id', 'customer_name', 'payment_date', 'amount', 'currency', 'payment_method', 'gateway', 'reference_number', 'status', 'match_status', 'created_at'],
        paymentTransactions.map((pay) => [
          pay.id, pay.payment_id, pay.order_id ?? '', pay.transaction_id, pay.customer_name ?? '', pay.payment_date, pay.amount, pay.currency, pay.payment_method, pay.gateway, pay.reference_number ?? '', pay.status, pay.match_status, pay.created_at,
        ])
      );

      await sql.execute(
        `INSERT INTO audit_logs (id, user_id, user_name, action, record_type, record_id, old_value, new_value, timestamp) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [uuidv4(), user.id, user.email, 'Load Demo Data', 'system', 'all', '', `${invoices.length} invoices, ${bankTransactions.length} bank txns, ${paymentTransactions.length} payment txns`, new Date().toISOString()]
      );
    });

    return NextResponse.json({
      success: true,
      counts: {
        invoices: invoices.length,
        bankTransactions: bankTransactions.length,
        paymentTransactions: paymentTransactions.length,
      },
    });
  } catch (error: unknown) {
    console.error('Demo data error:', error);
    return NextResponse.json({ error: errorMessage(error) }, { status: 500 });
  }
}

export const maxDuration = 60;
