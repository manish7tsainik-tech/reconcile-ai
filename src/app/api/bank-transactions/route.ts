import { NextResponse } from 'next/server';
import { insertMany, query, queryOne, transaction } from '@/database/connection';
import type { BankTransaction, BankTransactionInput, CountRow } from '@/lib/types';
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
    const page = parseInt(searchParams.get('page') || '1');
    const limit = parseInt(searchParams.get('limit') || '50');
    const offset = (page - 1) * limit;

    let where = 'WHERE 1=1';
    const params: (string | number)[] = [];

    if (search) {
      where += ` AND (transaction_id LIKE ? OR description LIKE ? OR payer_name LIKE ? OR reference_number LIKE ?)`;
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

    const total = await queryOne<CountRow>(`SELECT COUNT(*) as count FROM bank_transactions ${where}`, params);
    const transactions = await query<BankTransaction>(
      `SELECT * FROM bank_transactions ${where} ORDER BY transaction_date DESC LIMIT ? OFFSET ?`,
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

    const { transactions } = (await request.json()) as { transactions: BankTransactionInput[] };
    const { v4: uuidv4 } = await import('uuid');

    const keyed = (transactions || []).filter((txn) => !!txn.transaction_id);
    const keyless = (transactions || []).filter((txn) => !txn.transaction_id);
    const { toInsert } = await filterExisting('bank_transactions', 'transaction_id', keyed.map((txn) => txn.transaction_id));
    const toInsertSet = new Set(toInsert);
    const finalTransactions = [...keyless, ...keyed.filter((txn) => toInsertSet.has(txn.transaction_id))];
    const skipped = (transactions || []).length - finalTransactions.length;

    const rows: unknown[][] = finalTransactions.map((txn) => [
      txn.id || uuidv4(), txn.transaction_id ?? null, txn.transaction_date ?? null,
      txn.description || '', txn.reference_number || '', txn.payer_name || '',
      Number(txn.amount) || 0, txn.currency || 'INR',
      txn.transaction_type || 'credit', txn.bank_account || 'primary',
      txn.status || 'completed', 'unmatched',
    ]);

    await transaction(async (sql) => {
      await insertMany(
        sql,
        'bank_transactions',
        ['id', 'transaction_id', 'transaction_date', 'description', 'reference_number', 'payer_name', 'amount', 'currency', 'transaction_type', 'bank_account', 'status', 'match_status'],
        rows
      );
    });

    await logAudit({
      userId: user.id,
      userName: user.email,
      action: 'IMPORT',
      recordType: 'bank_transaction',
      recordId: 'batch',
      newValue: `${finalTransactions.length} imported, ${skipped} duplicate(s) skipped`,
    });

    return NextResponse.json({ success: true, imported: finalTransactions.length, skipped });
  } catch (error: unknown) {
    return NextResponse.json({ error: errorMessage(error) }, { status: 500 });
  }
}

export const maxDuration = 60;
