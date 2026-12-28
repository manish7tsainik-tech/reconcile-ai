import { NextResponse } from 'next/server';
import { insertMany, query, queryOne, transaction } from '@/database/connection';
import type { PaymentTransaction, PaymentTransactionInput, CountRow } from '@/lib/types';
import { errorMessage } from '@/lib/api';
import { getSessionUser, requireAdmin } from '@/lib/auth';
import { filterExisting } from '@/lib/dedup';
import { logAudit } from '@/lib/audit';

export async function GET(request: Request) {
  try {
    const user = getSessionUser(request);
    if (!user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const { searchParams } = new URL(request.url);
    const search = searchParams.get('search') || '';
    const status = searchParams.get('status') || '';
    const matchStatus = searchParams.get('match_status') || '';
    const gateway = searchParams.get('gateway') || '';
    const page = parseInt(searchParams.get('page') || '1');
    const limit = parseInt(searchParams.get('limit') || '50');
    const offset = (page - 1) * limit;

    let where = 'WHERE 1=1';
    const params: (string | number)[] = [];

    if (search) {
      where += ` AND (payment_id LIKE ? OR customer_name LIKE ? OR reference_number LIKE ? OR transaction_id LIKE ?)`;
      params.push(`%${search}%`, `%${search}%`, `%${search}%`, `%${search}%`);
    }
    if (status) {
      where += ` AND status = ?`;
      params.push(status);
    }
    if (matchStatus) {
      where += ` AND match_status = ?`;
      params.push(matchStatus);
    }
    if (gateway) {
      where += ` AND gateway = ?`;
      params.push(gateway);
    }

    const total = await queryOne<CountRow>(`SELECT COUNT(*) as count FROM payment_transactions ${where}`, params);
    const transactions = await query<PaymentTransaction>(
      `SELECT * FROM payment_transactions ${where} ORDER BY payment_date DESC LIMIT ? OFFSET ?`,
      [...params, limit, offset]
    );

    return NextResponse.json({ transactions, total: total?.count ?? 0, page, limit });
  } catch (error: unknown) {
    return NextResponse.json({ error: errorMessage(error) }, { status: 500 });
  }
}

export async function POST(request: Request) {
  try {
    const auth = await requireAdmin(request);
    if (auth instanceof NextResponse) return auth;
    const user = auth.user;

    const { transactions } = (await request.json()) as { transactions: PaymentTransactionInput[] };
    const { v4: uuidv4 } = await import('uuid');

    const list = transactions || [];
    const keyed = list.filter((txn) => !!txn.payment_id);
    const keyless = list.filter((txn) => !txn.payment_id);
    const { toInsert } = await filterExisting('payment_transactions', 'payment_id', keyed.map((txn) => txn.payment_id));
    const toInsertSet = new Set(toInsert);
    const finalTransactions = [...keyless, ...keyed.filter((txn) => toInsertSet.has(txn.payment_id))];
    const skipped = list.length - finalTransactions.length;

    const rows: unknown[][] = finalTransactions.map((txn) => [
      txn.id || uuidv4(), txn.payment_id ?? null, txn.order_id || '', txn.transaction_id ?? null,
      txn.customer_name || '', txn.payment_date ?? null,
      Number(txn.amount) || 0, txn.currency || 'INR',
      txn.payment_method || '', txn.gateway || '',
      txn.reference_number || '', txn.status || 'completed', 'unmatched',
    ]);

    await transaction(async (sql) => {
      await insertMany(
        sql,
        'payment_transactions',
        ['id', 'payment_id', 'order_id', 'transaction_id', 'customer_name', 'payment_date', 'amount', 'currency', 'payment_method', 'gateway', 'reference_number', 'status', 'match_status'],
        rows
      );
    });

    await logAudit({
      userId: user.id,
      userName: user.email,
      action: 'IMPORT',
      recordType: 'payment_transaction',
      recordId: 'batch',
      newValue: `${finalTransactions.length} imported, ${skipped} duplicate(s) skipped`,
    });

    return NextResponse.json({ success: true, imported: finalTransactions.length, skipped });
  } catch (error: unknown) {
    return NextResponse.json({ error: errorMessage(error) }, { status: 500 });
  }
}

export const maxDuration = 60;
